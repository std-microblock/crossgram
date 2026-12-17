import { watch } from 'chokidar'
import { Context, Service, type Fiber, type Logger, type Plugin } from 'cordis'
import type {} from '@cordisjs/plugin-timer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import z from 'schemastery'
import { tsImport } from 'tsx/esm/api'

export const name = 'debug-scripts'

export interface Config {
  root?: string
  results?: string
  debounce?: number
  ttl?: number
  maxFiles?: number
  maxFileBytes?: number
  maxResults?: number
  maxResultBytes?: number
}

export const Config = z.object({
  root: z.string().default('./data/debug-scripts'),
  results: z.string().default('./data/debug-results'),
  debounce: z.natural().role('ms').default(150),
  ttl: z.natural().role('ms').default(30 * 60 * 1000),
  maxFiles: z.natural().default(32),
  maxFileBytes: z.natural().default(256 * 1024),
  maxResults: z.natural().default(100),
  maxResultBytes: z.natural().default(1024 * 1024),
})

export interface DebugScriptResult {
  id: number
  timestamp: number
  value: unknown
}

export type DebugScriptState = 'loading' | 'active' | 'failed' | 'unloaded' | 'expired'

export interface DebugScriptStatus {
  script: string
  state: DebugScriptState
  generation: number
  activeGeneration?: number
  updatedAt: number
  loadedAt?: number
  expiresAt?: number
  error?: string
  results: DebugScriptResult[]
}

export interface DebugScriptSession {
  readonly name: string
  readonly generation: number
  publish(value: unknown): Promise<void>
}

declare module 'cordis' {
  interface Context {
    debugScripts: DebugScripts
    debugScript: DebugScriptSession
  }
}

interface LoadedScript {
  module: Plugin
  fiber: Fiber
  generation: number
}

interface ScriptRecord {
  status: DebugScriptStatus
  loaded?: LoadedScript
  cancelTimer?: () => void
}

type ImportScript = (filename: string) => Promise<Record<string, unknown>>

const formatError = (error: unknown): string => error instanceof Error ? error.stack || error.message : String(error)

class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue(key: string, task: () => Promise<void>, onError: (error: unknown) => void): void {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(task, task).catch(onError).finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key)
    })
    this.tails.set(key, next)
  }

  async drain(): Promise<void> {
    while (this.tails.size) await Promise.allSettled([...this.tails.values()])
  }
}

const defaultImport: ImportScript = async (filename) => {
  const temporary = resolve(dirname(filename), `.${basename(filename)}.${randomUUID()}.mts`)
  try {
    await writeFile(temporary, await readFile(filename), { mode: 0o600 })
    return (await tsImport(pathToFileURL(temporary).href, import.meta.url)) as Record<string, unknown>
  } finally {
    await rm(temporary, { force: true })
  }
}

export function resolveConfiguredPath(baseUrl: string | undefined, value: string): string {
  if (isAbsolute(value)) return resolve(value)
  return baseUrl ? fileURLToPath(new URL(value, baseUrl)) : resolve(value)
}

export function normalizeScriptName(value: string): string {
  const normalized = value.replaceAll('\\', '/')
  const parts = normalized.split('/')
  if (
    !normalized.endsWith('.ts') || normalized.endsWith('.d.ts') ||
    normalized.startsWith('/') || normalized.includes('\0') ||
    parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))
  ) {
    throw new Error(`Invalid debug script path: ${value}`)
  }
  return normalized
}

export function serializeResult(value: unknown, maxBytes: number): unknown {
  const seen = new WeakSet<object>()
  const json = JSON.stringify(value, (_key, current) => {
    if (typeof current === 'bigint') return `${current}n`
    if (current instanceof Error) return { name: current.name, message: current.message, stack: current.stack }
    if (current instanceof Uint8Array) {
      return {
        type: 'bytes',
        length: current.length,
        base64: Buffer.from(current.buffer, current.byteOffset, current.byteLength).toString('base64'),
      }
    }
    if (current && typeof current === 'object') {
      if (seen.has(current)) return '[Circular]'
      seen.add(current)
    }
    return current
  })
  if (json === undefined) return null
  if (Buffer.byteLength(json) > maxBytes) throw new Error(`Debug script result exceeds ${maxBytes} bytes`)
  return JSON.parse(json)
}

export class DebugScripts extends Service {
  static inject = ['timer']
  static Config = Config

  public readonly root: string
  public readonly resultsRoot: string
  private readonly config: Required<Config>
  private readonly logger: Logger
  private readonly records = new Map<string, ScriptRecord>()
  private readonly queue = new KeyedQueue()
  private readonly importScript: ImportScript
  private writeQueue = Promise.resolve()

  constructor(ctx: Context, config: Config = {}, importScript: ImportScript = defaultImport) {
    super(ctx, 'debugScripts')
    this.config = Config(config)
    this.logger = ctx.logger('debug-scripts')
    this.root = resolveConfiguredPath(ctx.baseUrl, this.config.root)
    this.resultsRoot = resolveConfiguredPath(ctx.baseUrl, this.config.results)
    this.importScript = importScript
  }

  async *[Service.init]() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await mkdir(this.resultsRoot, { recursive: true, mode: 0o700 })
    const watcher = watch('.', {
      cwd: this.root,
      ignoreInitial: false,
      followSymlinks: false,
      ignored: (file) => relative(this.root, resolve(this.root, file)).split(/[\\/]/).some((part) => part.startsWith('.')),
      awaitWriteFinish: {
        stabilityThreshold: this.config.debounce,
        pollInterval: Math.max(25, Math.min(this.config.debounce, 100)),
      },
    })
    watcher.on('add', (path) => this.enqueue(path, () => this.load(path)))
    watcher.on('change', (path) => this.enqueue(path, () => this.load(path)))
    watcher.on('unlink', (path) => this.enqueue(path, () => this.unload(path, 'unloaded')))
    watcher.on('error', (error) => this.logger.warn(error))
    yield async () => {
      await watcher.close()
      await this.queue.drain()
      await Promise.allSettled([...this.records.keys()].map((path) => this.unload(path, 'unloaded')))
      await this.writeQueue.catch(() => {})
    }
    await new Promise<void>((resolveReady, reject) => {
      const onReady = () => { watcher.off('error', onError); resolveReady() }
      const onError = (error: unknown) => { watcher.off('ready', onReady); reject(error) }
      watcher.once('ready', onReady)
      watcher.once('error', onError)
    })
  }

  list(): DebugScriptStatus[] {
    return [...this.records.values()].map((record) => structuredClone(record.status))
  }

  get(name: string): DebugScriptStatus | undefined {
    const record = this.records.get(normalizeScriptName(name))
    return record && structuredClone(record.status)
  }

  private enqueue(path: string, task: () => Promise<void>): void {
    let key: string
    try { key = normalizeScriptName(path) } catch { return }
    this.queue.enqueue(key, task, (error) => this.logger.warn(error))
  }

  private async verifyFile(name: string): Promise<string> {
    const filename = resolve(this.root, ...name.split('/'))
    const rootPrefix = this.root.endsWith(sep) ? this.root : `${this.root}${sep}`
    if (!filename.startsWith(rootPrefix)) throw new Error(`Debug script escapes root: ${name}`)
    const info = await lstat(filename)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Debug script is not a regular file: ${name}`)
    if (info.size > this.config.maxFileBytes) {
      throw new Error(`Debug script ${name} exceeds ${this.config.maxFileBytes} bytes`)
    }
    const [actual, actualRoot] = await Promise.all([realpath(filename), realpath(this.root)])
    if (actual !== actualRoot && !actual.startsWith(`${actualRoot}${sep}`)) {
      throw new Error(`Debug script escapes root: ${name}`)
    }
    return filename
  }

  private record(name: string): ScriptRecord {
    let record = this.records.get(name)
    if (record) return record
    if (this.records.size >= this.config.maxFiles) {
      throw new Error(`Debug script limit reached (${this.config.maxFiles})`)
    }
    record = { status: { script: name, state: 'loading', generation: 0, updatedAt: Date.now(), results: [] } }
    this.records.set(name, record)
    return record
  }

  private mount(record: ScriptRecord, generation: number, plugin: Plugin): Fiber {
    const session: DebugScriptSession = {
      name: record.status.script,
      generation,
      publish: (value) => this.publish(record, generation, value),
    }
    return this.ctx.extend({ debugScript: session }).plugin(plugin)
  }

  private async load(path: string): Promise<void> {
    const name = normalizeScriptName(path)
    const record = this.record(name)
    const generation = ++record.status.generation
    record.status.state = 'loading'
    record.status.updatedAt = Date.now()
    record.status.error = undefined
    await this.persist(record)

    let candidate: Plugin
    try {
      const exports = await this.importScript(await this.verifyFile(name))
      const unwrapped = exports.default && typeof exports.default === 'object'
        ? exports.default as Record<string, unknown>
        : exports
      if (typeof unwrapped.apply !== 'function') throw new Error(`${name} must export function apply(ctx)`)
      const apply = unwrapped.apply as Plugin.Function
      candidate = {
        name: `debug-script:${name}`,
        inject: Object.entries(this.ctx.reflect.props)
          .filter(([service, prop]) => prop.type === 'service' && this.ctx.get(service, true) !== undefined)
          .map(([service]) => service),
        apply: (ctx) => apply(ctx, undefined),
      }
    } catch (error) {
      await this.fail(record, error)
      return
    }

    const previous = record.loaded
    const previousResults = record.status.results.slice()
    if (previous) await previous.fiber.dispose()

    let fiber: Fiber | undefined
    try {
      fiber = this.mount(record, generation, candidate)
      await fiber
      const now = Date.now()
      record.loaded = { module: candidate, fiber, generation }
      Object.assign(record.status, {
        state: 'active', activeGeneration: generation, loadedAt: now, updatedAt: now,
        results: record.status.results.filter((result) => result.id >= generation * 1_000_000),
      })
      this.armExpiry(name, record)
      await this.persist(record)
      this.logger.info('loaded %s generation %d', name, generation)
    } catch (error) {
      await fiber?.dispose().catch(() => {})
      record.loaded = undefined
      record.status.results = previousResults
      if (previous) {
        try {
          const rollback = this.mount(record, previous.generation, previous.module)
          await rollback
          record.loaded = { ...previous, fiber: rollback }
          record.status.state = 'active'
          record.status.activeGeneration = previous.generation
        } catch (rollbackError) {
          record.status.state = 'failed'
          record.status.error = `${formatError(error)}\nRollback failed: ${formatError(rollbackError)}`
          await this.persist(record)
          return
        }
      }
      await this.fail(record, error)
    }
  }

  private async publish(record: ScriptRecord, generation: number, value: unknown): Promise<void> {
    const normalized = serializeResult(value, this.config.maxResultBytes)
    const generationBase = generation * 1_000_000
    const ordinal = record.status.results.filter((result) => result.id >= generationBase).length + 1
    const now = Date.now()
    record.status.results.push({ id: generationBase + ordinal, timestamp: now, value: normalized })
    record.status.results = record.status.results.slice(-this.config.maxResults)
    record.status.updatedAt = now
    await this.persist(record)
  }

  private async fail(record: ScriptRecord, error: unknown): Promise<void> {
    record.status.state = record.loaded ? 'active' : 'failed'
    record.status.error = formatError(error)
    record.status.updatedAt = Date.now()
    await this.persist(record)
    this.logger.warn('%s generation %d failed: %s', record.status.script, record.status.generation, record.status.error)
  }

  private armExpiry(name: string, record: ScriptRecord): void {
    record.cancelTimer?.()
    record.cancelTimer = undefined
    if (!this.config.ttl) {
      record.status.expiresAt = undefined
      return
    }
    record.status.expiresAt = Date.now() + this.config.ttl
    record.cancelTimer = this.ctx.timeout(() => this.enqueue(name, () => this.unload(name, 'expired')), this.config.ttl)
  }

  private async unload(path: string, state: 'unloaded' | 'expired'): Promise<void> {
    const name = normalizeScriptName(path)
    const record = this.records.get(name)
    if (!record) return
    record.cancelTimer?.()
    record.cancelTimer = undefined
    await record.loaded?.fiber.dispose()
    record.loaded = undefined
    Object.assign(record.status, { state, updatedAt: Date.now(), expiresAt: undefined })
    this.records.delete(name)
    await this.persist(record)
    this.logger.info('%s %s', state, name)
  }

  private persist(record: ScriptRecord): Promise<void> {
    const filename = resolve(this.resultsRoot, ...`${record.status.script}.json`.split('/'))
    const statusJson = `${JSON.stringify(record.status, null, 2)}\n`
    const indexJson = `${JSON.stringify([...this.records.values()].map(({ status: { results, ...s } }) => ({
      ...s, resultCount: results.length,
    })), null, 2)}\n`
    this.writeQueue = this.writeQueue.catch(() => {}).then(async () => {
      await atomicWrite(filename, statusJson)
      await atomicWrite(resolve(this.resultsRoot, 'index.json'), indexJson)
    })
    return this.writeQueue
  }
}

async function atomicWrite(filename: string, content: string): Promise<void> {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, filename)
  } finally {
    await rm(temporary, { force: true })
  }
}

export default DebugScripts
