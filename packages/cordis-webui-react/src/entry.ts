import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DeltaState, observe } from '@cordisjs/muon'
import type { Context } from 'cordis'
import type WebUI from './index.js'
import { boundHistory } from './history.js'
import { builtinClients } from './catalogue.js'
import type { EntryFiles, EntryMeta, Snapshot, PageMeta } from './protocol.js'

export interface Chunk {
  file: string
  isEntry?: boolean
  css?: string[]
  imports?: string[]
}
interface PackageInfo {
  name: string
  webui?: { framework?: string; pages?: PageMeta[] }
}
const packages = new Map<string, Promise<PackageInfo>>()
async function packageInfo(url: string): Promise<PackageInfo> {
  let directory = dirname(fileURLToPath(url))
  const cached = packages.get(directory)
  if (cached) return cached
  const task = (async () => {
    while (true) {
      try {
        const pkg = JSON.parse(
          await readFile(resolve(directory, 'package.json'), 'utf8'),
        )
        if (typeof pkg.name === 'string')
          return { name: pkg.name, webui: pkg.cordis?.webui }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const parent = dirname(directory)
      if (parent === directory)
        throw new Error('Cannot identify WebUI entry package: ' + url)
      directory = parent
    }
  })()
  packages.set(directory, task)
  return task
}

export class Entry<T extends object = any> {
  readonly id = randomUUID()
  readonly state = new DeltaState()
  readonly ready: Promise<void>
  readonly dispose: () => void
  module = ''
  pages?: PageMeta[]
  manifest?: {
    url: string
    path: string
    chunks: Record<string, Chunk>
    assets?: string[]
  }
  private disposed = false
  private initialized = false
  constructor(
    readonly ctx: Context,
    readonly webui: WebUI,
    readonly files: EntryFiles,
    readonly data: T,
  ) {
    this.dispose = ctx.effect(
      () => () => {
        this.disposed = true
        if (!this.initialized) return
        delete webui.entries[this.id]
        for (const client of Object.values(webui.clients))
          client.subscriptions.delete(this.id)
        webui.broadcast('entry:init', {
          version: webui.version,
          entries: { [this.id]: null },
        })
      },
      'webui-react.addEntry()',
    )
    this.ready = this.initialize().catch((error) => {
      ctx.logger.error(error)
    })
  }
  private async initialize() {
    const pkg = await packageInfo(this.files.baseUrl)
    const name = pkg.name
    this.pages =
      this.files.pages ??
      (pkg.webui?.framework === 'react' ? pkg.webui.pages : undefined)
    if (
      this.pages &&
      (!Array.isArray(this.pages) ||
        this.pages.length > 128 ||
        this.pages.some(
          (page) =>
            !page ||
            typeof page.path !== 'string' ||
            !page.path.startsWith('/') ||
            typeof page.title !== 'string' ||
            typeof page.icon !== 'string',
        ))
    )
      throw new Error('Invalid WebUI page metadata')
    this.module = this.files.client ?? builtinClients[name] ?? name
    boundHistory(this.module, this.data)
    if (!Object.values(builtinClients).includes(this.module)) {
      if (
        (!this.files.client && pkg.webui?.framework !== 'react') ||
        !this.files.manifest
      )
        throw new Error(
          'A third-party WebUI entry must declare a React client and manifest: ' +
            name,
        )
      this.manifest = {
        url: new URL(this.files.manifest, this.files.baseUrl).href,
        path: this.id,
        chunks: {},
      }
      await this.refreshManifest(false)
    }
    if (this.disposed) return
    this.initialized = true
    this.webui.entries[this.id] = this
    this.webui.broadcast('entry:init', {
      version: this.webui.version,
      entries: { [this.id]: this.toJSON() },
    })
  }
  async refreshManifest(broadcast = true) {
    if (this.manifest) {
      const chunks = JSON.parse(
        await readFile(fileURLToPath(this.manifest.url), 'utf8'),
      )
      if (!chunks || typeof chunks !== 'object')
        throw new Error('Invalid WebUI client manifest')
      for (const chunk of Object.values(chunks) as Chunk[]) {
        if (!chunk || typeof chunk.file !== 'string' || !safeAsset(chunk.file))
          throw new Error('Unsafe WebUI client manifest asset')
        if (chunk.css?.some((file) => !safeAsset(file)))
          throw new Error('Unsafe WebUI client stylesheet')
      }
      if (this.disposed) return
      this.manifest.chunks = chunks
      try {
        const assets: unknown = JSON.parse(
          await readFile(
            new URL('./public-assets.json', this.manifest.url),
            'utf8',
          ),
        )
        if (
          !Array.isArray(assets) ||
          assets.some(
            (file) =>
              typeof file !== 'string' ||
              !file.startsWith('assets/') ||
              !safeAsset(file),
          )
        )
          throw new Error('Unsafe extension asset allowlist')
        this.manifest.assets = assets
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (broadcast && this.initialized && !this.disposed)
      this.webui.broadcast('entry:init', {
        version: this.webui.version,
        entries: { [this.id]: this.toJSON() },
      })
  }
  get hasSubscribers(): boolean {
    if (this.disposed) return false
    for (const id in this.webui.clients) {
      if (this.webui.clients[id].subscriptions.has(this.id)) return true
    }
    return false
  }
  mutate(fn: (data: T) => void) {
    if (this.disposed || !this.data) return
    const mutation = observe(this.data, (value) => {
      fn(value)
      boundHistory(this.module, value)
    })
    if (!mutation) return
    const delta = this.state.dump(mutation)
    if (this.initialized)
      this.webui.broadcast('entry:delta', { id: this.id, ...delta })
  }
  toJSON(): EntryMeta {
    return {
      module: this.module,
      pages: this.pages,
      routes: this.files.routes ?? this.pages?.map((page) => page.path) ?? [],
      files: this.webui.getEntryFiles(this),
      entryId: this.ctx.get('loader')?.locate(),
      methods: Object.keys(this.data ?? {}).filter(
        (key) =>
          typeof (this.data as Record<string, unknown>)[key] === 'function',
      ),
    }
  }
  snapshot(): Snapshot {
    return { id: this.id, data: this.data, cursor: this.state.snapshot() }
  }
}
export function safeAsset(file: string): boolean {
  return (
    !!file &&
    !file.startsWith('/') &&
    !file.includes('\\') &&
    !file.includes(':') &&
    !file.includes('?') &&
    !file.includes('#') &&
    file.split('/').every((part) => part !== '..' && part !== '.' && !!part)
  )
}
