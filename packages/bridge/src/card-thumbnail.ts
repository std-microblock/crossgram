import { isIP } from 'node:net'
import { Service, type Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { readCappedBody, sameBytes } from './util/bytes.js'
import { encodeFileRef, sha256LongPair } from './util/ids.js'
import { fetchPublic, isPrivateAddress, type DnsLookup } from './util/net.js'

const FILE_REFERENCE = encodeFileRef('bridge-card-thumbnail', 'v1')
const MAX_ENTRIES = 2_048
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_CACHED_BYTES = 32 * 1024 * 1024
const MAX_REDIRECTS = 3
const TIMEOUT_MS = 15_000
const DISPLAY_PHOTO_SIDE = 1280
const STORAGE_TYPES: Record<string, tl.storage.TypeFileType> = {
  'image/jpeg': { _: 'storage.fileJpeg' },
  'image/png': { _: 'storage.filePng' },
  'image/gif': { _: 'storage.fileGif' },
  'image/webp': { _: 'storage.fileWebp' },
}

export interface CardThumbnailOptions {
  fetch?: typeof globalThis.fetch
  lookup?: DnsLookup
}

interface ThumbnailEntry {
  url: string
  loaded?: Promise<{ bytes: Uint8Array, mimeType: string }>
  size?: number
}

/** Instance-scoped LRU cache that registers and lazily fetches public card thumbnail images. */
export class CardThumbnailCache {
  private readonly entries = new Map<string, ThumbnailEntry>()
  private cachedBytes = 0
  private readonly abort = new AbortController()

  constructor(private readonly options: CardThumbnailOptions = {}) {}

  makePhoto(
    url: string | undefined,
    dcId: number,
    dimensions?: { width: number, height: number },
  ): tl.RawPhoto | undefined {
    const normalized = publicImageUrl(url)
    if (!normalized) return
    const { id, accessHash } = sha256LongPair(normalized)
    this.remember(`${id}:${accessHash}`, { url: normalized })
    return {
      _: 'photo', id, accessHash, fileReference: FILE_REFERENCE, date: 0,
      sizes: thumbnailPhotoSizes(dimensions),
      dcId,
    }
  }

  async getFile(
    location: tl.RawInputPhotoFileLocation,
    offset: number,
    limit: number,
  ): Promise<{ bytes: Uint8Array, mimeType: string } | undefined> {
    if (!sameBytes(location.fileReference, FILE_REFERENCE)) return
    const key = `${location.id}:${location.accessHash}`
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.entries.set(key, entry)
    entry.loaded ??= this.loadImage(entry.url).then((loaded) => {
      if (this.entries.get(key) === entry) {
        entry.size = loaded.bytes.byteLength
        this.cachedBytes += entry.size
        this.trimCache(key)
      }
      return loaded
    }, (error) => {
      entry.loaded = undefined
      throw error
    })
    const loaded = await entry.loaded
    return {
      mimeType: loaded.mimeType,
      bytes: loaded.bytes.subarray(offset, Math.min(loaded.bytes.length, offset + limit)),
    }
  }

  clear(): void {
    this.entries.clear()
    this.cachedBytes = 0
  }

  stop(): void {
    if (!this.abort.signal.aborted) this.abort.abort(new Error('card thumbnail cache stopped'))
    this.clear()
  }

  private remember(key: string, incoming: ThumbnailEntry): void {
    const existing = this.entries.get(key)
    if (existing?.url === incoming.url) {
      this.entries.delete(key)
      this.entries.set(key, existing)
      return
    }
    this.remove(key)
    this.entries.set(key, incoming)
    while (this.entries.size > MAX_ENTRIES) this.remove(this.entries.keys().next().value!)
  }

  private trimCache(activeKey: string): void {
    for (const [key, entry] of this.entries) {
      if (this.cachedBytes <= MAX_CACHED_BYTES) break
      if (key !== activeKey && entry.size) this.remove(key)
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key)
    if (entry?.size) this.cachedBytes -= entry.size
    this.entries.delete(key)
  }

  private async loadImage(url: string): Promise<{ bytes: Uint8Array, mimeType: string }> {
    const { response } = await fetchPublic(url, {
      timeoutMs: TIMEOUT_MS,
      maxRedirects: MAX_REDIRECTS,
      headers: { accept: 'image/*' },
      fetch: this.options.fetch,
      lookup: this.options.lookup,
      signal: this.abort.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`card thumbnail request failed with HTTP ${response.status}`)
    }
    const mimeType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    if (!mimeType.startsWith('image/')) {
      await response.body?.cancel().catch(() => {})
      throw new Error('card thumbnail response is not an image')
    }
    return { bytes: await readCappedBody(response, MAX_IMAGE_BYTES), mimeType }
  }
}

/** Cordis service wrapper owning a lifecycle-bound {@link CardThumbnailCache}. */
export class CardThumbnailService extends Service {
  readonly cache: CardThumbnailCache
  readonly makePhoto: CardThumbnailCache['makePhoto']
  readonly getFile: CardThumbnailCache['getFile']

  constructor(ctx: Context, options?: CardThumbnailOptions) {
    super(ctx, 'cardThumbnail')
    this.cache = new CardThumbnailCache(options)
    this.makePhoto = (url, dcId, dimensions) => this.cache.makePhoto(url, dcId, dimensions)
    this.getFile = (location, offset, limit) => this.cache.getFile(location, offset, limit)
    ctx.effect(() => () => this.cache.stop(), 'mtproto-bridge.card-thumbnail')
  }

  stop(): void {
    this.cache.stop()
  }
}

export function storageFileType(mimeType: string): tl.storage.TypeFileType {
  return STORAGE_TYPES[mimeType] ?? { _: 'storage.fileUnknown' }
}

function thumbnailPhotoSizes(dimensions?: { width: number, height: number }): tl.RawPhotoSize[] {
  const width = dimensions && Number.isSafeInteger(dimensions.width) && dimensions.width > 0 ? dimensions.width : 320
  const height = dimensions && Number.isSafeInteger(dimensions.height) && dimensions.height > 0 ? dimensions.height : 180
  const maxSide = Math.max(width, height)
  if (maxSide <= DISPLAY_PHOTO_SIDE) return [{ _: 'photoSize', type: 'x', w: width, h: height, size: 0 }]
  const scale = DISPLAY_PHOTO_SIDE / maxSide
  return [
    { _: 'photoSize', type: 'y', w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)), size: 0 },
    { _: 'photoSize', type: 'w', w: width, h: height, size: 0 },
  ]
}

function publicImageUrl(value: string | undefined): string | undefined {
  if (!value || /\s/u.test(value)) return
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return
    const host = url.hostname.toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '')
    if (!host || host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return
    if (isIP(host) && isPrivateAddress(host)) return
    return url.href
  } catch {
    return
  }
}
