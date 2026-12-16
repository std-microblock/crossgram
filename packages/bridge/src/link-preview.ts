import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { imageDimensions } from './image-dimensions.js'
import { findTextUrls } from './message-entities.js'
import type { IMMessage } from './platform.js'
import { BoundedMap, Semaphore, SingleFlight } from './util/async.js'
import { readCappedBody, sameBytes } from './util/bytes.js'
import { encodeFileRef, sha256LongPair } from './util/ids.js'
import { formatError } from './util/json.js'
import { decodeHtmlEntities, fetchPublic, type DnsLookup, type FetchPublicOptions } from './util/net.js'

const PHOTO_FILE_REFERENCE = encodeFileRef('bridge-link-preview', 'v1')
const PAGE_ID_SALT = 'link-preview:page'
const PHOTO_ID_SALT = 'link-preview:photo'
const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_MAX_HTML_BYTES = 512 * 1024
const DEFAULT_MAX_IMAGE_BYTES = 2 * 1024 * 1024
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60
const FAILED_RETRY_MS = 10 * 60_000
const MAX_TITLE_CHARS = 200
const MAX_DESCRIPTION_CHARS = 500
const MAX_ENTRY_COUNT = 2_048
const MAX_WAITERS_PER_URL = 32
const MAX_CONCURRENT_FETCHES = 4
const MAX_PHOTO_BYTES_CACHED = 16 * 1024 * 1024
const MAX_PHOTO_ENTRIES = 128
const USER_AGENT = 'Mozilla/5.0 (compatible; crossgram-link-preview/1.0; +https://github.com/std-microblock/crossgram)'
const UTF8_DECODER = new TextDecoder('utf-8')
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

export interface LinkPreviewOptions {
  ctx?: Context
  enabled?: boolean
  thumbnails?: boolean
  /** Directory of the on-disk cache; an empty value keeps everything in memory. */
  cachePath?: string
  ttlSeconds?: number
  timeoutMs?: number
  maxHtmlBytes?: number
  maxImageBytes?: number
  /** Skips SSRF host checks for loopback/private hosts (tests and intranet deployments only). */
  allowPrivateHosts?: boolean
  fetch?: typeof globalThis.fetch
  lookup?: DnsLookup
}

interface PhotoEntry {
  file?: string
  mimeType: string
  width: number
  height: number
  size: number
}

export interface LinkPreviewEntry {
  url: string
  displayUrl: string
  siteName?: string
  title?: string
  description?: string
  image?: PhotoEntry
  fetchedAt: number
  failed?: boolean
}

export interface LinkPreviewMetadata {
  title?: string
  description?: string
  siteName?: string
  displayUrl: string
  imageUrl?: string
  canonicalUrl?: string
}

/** Fetches, caches and renders link previews and their thumbnails for messages. */
export class LinkPreviewService {
  private readonly _entries = new BoundedMap<string, LinkPreviewEntry>(MAX_ENTRY_COUNT)
  private readonly _disk = new BoundedMap<string, LinkPreviewEntry>(MAX_ENTRY_COUNT)
  private readonly _photoEntries = new BoundedMap<string, PhotoEntry>(MAX_PHOTO_ENTRIES)
  private readonly _photoBytes = new Map<string, Uint8Array>()
  private _cachedPhotoBytes = 0
  private readonly _inflight = new SingleFlight<string, void>()
  private readonly _semaphore = new Semaphore(MAX_CONCURRENT_FETCHES)
  private readonly _waiters = new Map<string, Set<() => void>>()
  private readonly _abort = new AbortController()
  private readonly _enabled: boolean
  private readonly _thumbnails: boolean
  private readonly _cachePath: string
  private readonly _ttlMs: number
  private readonly _timeoutMs: number
  private readonly _maxHtmlBytes: number
  private readonly _maxImageBytes: number
  private readonly _allowPrivateHosts: boolean
  private readonly _fetch?: typeof globalThis.fetch
  private readonly _lookup?: DnsLookup
  private readonly _logger?: { warn(format: string, ...args: unknown[]): void }
  private _ready?: Promise<void>
  private _photoIndexLoaded?: Promise<void>

  constructor(options: LinkPreviewOptions = {}) {
    this._enabled = options.enabled !== false
    this._thumbnails = options.thumbnails !== false
    this._cachePath = (options.cachePath ?? 'data/bridge-link-preview').trim()
    this._ttlMs = Math.max(60, options.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1_000
    this._timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this._maxHtmlBytes = Math.max(4_096, options.maxHtmlBytes ?? DEFAULT_MAX_HTML_BYTES)
    this._maxImageBytes = Math.max(4_096, options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES)
    this._allowPrivateHosts = options.allowPrivateHosts === true
    this._fetch = options.fetch
    this._lookup = options.lookup
    this._logger = options.ctx?.logger('link-preview')
    options.ctx?.effect(() => () => this.stop(), 'mtproto-bridge.link-preview')
  }

  /** Loads the on-disk cache once; projections await it before asking for media. */
  ready(): Promise<void> {
    return (this._ready ??= this._loadCache())
  }

  /** Loads `index.json` once so `getPhotoFile` can serve thumbnails persisted before restart. */
  loadIndex(): Promise<void> {
    if (!this._cachePath) return Promise.resolve()
    this._photoIndexLoaded ??= readFile(join(this._cachePath, 'index.json'), 'utf8').then((raw) => {
      const parsed = JSON.parse(raw) as Record<string, PhotoEntry>
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry?.file) this._photoEntries.set(key, entry)
      }
    }, (error: NodeJS.ErrnoException) => {
      if (error?.code !== 'ENOENT') this._logger?.warn('failed to load link preview index: %s', formatError(error))
    })
    return this._photoIndexLoaded
  }

  /** Serves a cached preview thumbnail through `upload.getFile`. */
  async getPhotoFile(
    location: tl.RawInputPhotoFileLocation,
    offset: number,
    limit: number,
  ): Promise<{ bytes: Uint8Array, mimeType: string } | undefined> {
    if (!sameBytes(location.fileReference, PHOTO_FILE_REFERENCE)) return
    const key = `${location.id}:${location.accessHash}`
    const slice = (bytes: Uint8Array, mimeType: string) => ({
      bytes: bytes.subarray(offset, Math.min(bytes.byteLength, offset + limit)),
      mimeType,
    })
    const cached = this._photoBytes.get(key)
    if (cached) {
      this._photoBytes.delete(key)
      this._photoBytes.set(key, cached)
      return slice(cached, this._photoEntries.get(key)?.mimeType ?? 'image/jpeg')
    }
    let entry = this._photoEntries.get(key)
    if (!entry && this._cachePath) {
      await this.loadIndex()
      entry = this._photoEntries.get(key)
    }
    if (!entry?.file) return
    try {
      const bytes = new Uint8Array(await readFile(entry.file))
      this._rememberPhotoBytes(key, bytes)
      return slice(bytes, entry.mimeType)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this._logger?.warn('failed to read link preview thumbnail: %s', formatError(error))
      }
      return
    }
  }

  async previewFor(
    message: IMMessage<any>,
    dcId: number,
    onReady?: () => void,
  ): Promise<tl.TypeMessageMedia | undefined> {
    if (!this._enabled || this._abort.signal.aborted) return
    const url = messageLinkPreviewUrl(message)
    if (!url) return
    await this.ready()
    const entry = this._entries.get(url) ?? this._disk.get(url)
    if (entry && !entry.failed) {
      this._remember(entry)
      if (!this._isFresh(entry)) void this._ensure(url, onReady)
      return makeLinkPreviewMedia(entry, dcId)
    }
    if (entry?.failed && Date.now() - entry.fetchedAt < FAILED_RETRY_MS) return
    void this._ensure(url, onReady)
  }

  media(message: IMMessage<any>, dcId: number): tl.TypeMessageMedia | undefined {
    if (!this._enabled) return
    const url = messageLinkPreviewUrl(message)
    if (!url) return
    const entry = this._entries.get(url)
    if (!entry || entry.failed) return
    if (entry.image) this._photoEntries.set(photoKey(url), { ...entry.image })
    return makeLinkPreviewMedia(entry, dcId)
  }

  stop(): void {
    if (!this._abort.signal.aborted) this._abort.abort(new Error('link preview service stopped'))
    this._waiters.clear()
  }

  clear(): void {
    this._entries.clear()
    this._disk.clear()
    this._photoEntries.clear()
    this._photoBytes.clear()
    this._cachedPhotoBytes = 0
    this._waiters.clear()
    this._ready = undefined
    this._photoIndexLoaded = undefined
  }

  private _isFresh(entry: LinkPreviewEntry): boolean {
    return Date.now() - entry.fetchedAt < this._ttlMs
  }

  private _ensure(url: string, onReady?: () => void): Promise<void> {
    if (onReady && !this._abort.signal.aborted) {
      const waiters = this._waiters.get(url) ?? new Set<() => void>()
      waiters.add(onReady)
      while (waiters.size > MAX_WAITERS_PER_URL) waiters.delete(waiters.values().next().value!)
      this._waiters.set(url, waiters)
    }
    return this._inflight.run(url, () => this._load(url))
  }

  private async _load(url: string): Promise<void> {
    const known = this._entries.get(url) ?? this._disk.get(url)
    if (known && this._isFresh(known) && !known.failed) {
      this._remember(known)
      this._notify(url)
      return
    }
    try {
      const { entry, thumbnailBytes } = await this._semaphore.run(() => this._fetchPreview(new URL(url)))
      if (this._abort.signal.aborted) return
      if (thumbnailBytes && entry.image) this._rememberPhotoBytes(photoKey(url), thumbnailBytes)
      await this._writeEntry(entry)
      this._remember(entry)
      this._notify(url)
    } catch (error) {
      if (this._abort.signal.aborted) return
      if (known && !known.failed) {
        this._remember(known)
        this._notify(url)
        return
      }
      this._logger?.warn('link preview fetch failed for %s: %s', url, formatError(error))
      this._remember({ url, displayUrl: displayUrlOf(new URL(url)), fetchedAt: Date.now(), failed: true })
      this._waiters.delete(url)
    }
  }

  private async _fetchPreview(url: URL): Promise<{ entry: LinkPreviewEntry, thumbnailBytes?: Uint8Array }> {
    const fetchOpts = {
      timeoutMs: this._timeoutMs,
      signal: this._abort.signal,
      allowPrivateHosts: this._allowPrivateHosts,
      fetch: this._fetch,
      lookup: this._lookup,
    }
    const { response, url: finalUrl } = await fetchPublic(url, {
      ...fetchOpts,
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'user-agent': USER_AGENT,
      },
    })
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!response.ok || (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml'))) {
      await response.body?.cancel().catch(() => {})
      throw new Error(response.ok ? 'link preview response is not HTML' : `link preview HTTP ${response.status}`)
    }
    const html = UTF8_DECODER.decode(await readCappedBody(response, this._maxHtmlBytes))
    const metadata = parsePreviewMetadata(html, finalUrl)
    const previewUrl = safeUrl(metadata.canonicalUrl) ?? finalUrl
    const entry: LinkPreviewEntry = {
      url: url.href,
      displayUrl: displayUrlOf(previewUrl),
      fetchedAt: Date.now(),
      ...(metadata.siteName ? { siteName: metadata.siteName } : {}),
      ...(metadata.title ? { title: metadata.title } : {}),
      ...(metadata.description ? { description: metadata.description } : {}),
    }
    if (!this._thumbnails || !metadata.imageUrl) return { entry }
    const imageUrl = safeUrl(metadata.imageUrl, previewUrl)
    if (!imageUrl) return { entry }
    const image = await this._fetchThumbnail(imageUrl, fetchOpts).catch(() => undefined)
    if (!image) return { entry }
    const file = this._cachePath ? await this._writeThumbnail(url.href, image) : undefined
    entry.image = {
      ...(file ? { file } : {}),
      mimeType: image.mimeType,
      width: image.width,
      height: image.height,
      size: image.bytes.byteLength,
    }
    return { entry, thumbnailBytes: image.bytes }
  }

  private async _fetchThumbnail(
    url: URL,
    fetchOpts: FetchPublicOptions,
  ): Promise<{ bytes: Uint8Array, mimeType: string, width: number, height: number } | undefined> {
    const { response } = await fetchPublic(url, {
      ...fetchOpts,
      headers: { accept: 'image/*', 'user-agent': USER_AGENT },
    })
    const mimeType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    if (!response.ok || !(mimeType in IMAGE_EXTENSIONS)) {
      await response.body?.cancel().catch(() => {})
      return
    }
    const bytes = await readCappedBody(response, this._maxImageBytes)
    const dims = imageDimensions(bytes)
    return dims ? { bytes, mimeType, width: dims.width, height: dims.height } : undefined
  }

  private async _writeThumbnail(
    url: string,
    image: { bytes: Uint8Array, mimeType: string },
  ): Promise<string | undefined> {
    const file = cacheFile(this._cachePath, url, IMAGE_EXTENSIONS[image.mimeType] ?? '.jpg')
    try {
      await mkdir(this._cachePath, { recursive: true })
      await writeFile(file, image.bytes)
      return file
    } catch (error) {
      this._logger?.warn('failed to write link preview thumbnail: %s', formatError(error))
      return undefined
    }
  }

  private _remember(entry: LinkPreviewEntry): void {
    this._entries.set(entry.url, entry)
    if (entry.image) this._photoEntries.set(photoKey(entry.url), { ...entry.image })
  }

  private _rememberPhotoBytes(key: string, bytes: Uint8Array): void {
    const previous = this._photoBytes.get(key)
    if (previous) {
      this._cachedPhotoBytes -= previous.byteLength
      this._photoBytes.delete(key)
    }
    this._photoBytes.set(key, bytes)
    this._cachedPhotoBytes += bytes.byteLength
    while (this._cachedPhotoBytes > MAX_PHOTO_BYTES_CACHED || this._photoBytes.size > MAX_PHOTO_ENTRIES) {
      const oldest = this._photoBytes.keys().next().value
      if (oldest === undefined) break
      this._cachedPhotoBytes -= this._photoBytes.get(oldest)!.byteLength
      this._photoBytes.delete(oldest)
    }
  }

  private _notify(url: string): void {
    const waiters = this._waiters.get(url)
    if (!waiters) return
    this._waiters.delete(url)
    for (const waiter of waiters) {
      try {
        waiter()
      } catch (error) {
        this._logger?.warn('link preview waiter threw: %s', formatError(error))
      }
    }
  }

  private async _loadCache(): Promise<void> {
    if (!this._cachePath) return
    this._disk.clear()
    try {
      await mkdir(this._cachePath, { recursive: true })
      for (const name of await readdir(this._cachePath)) {
        if (!name.endsWith('.json') || name === 'index.json') continue
        const file = join(this._cachePath, name)
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8')) as LinkPreviewEntry
          if (typeof parsed?.url === 'string' && parsed.fetchedAt) this._disk.set(parsed.url, parsed)
        } catch {
          await rm(file, { force: true }).catch(() => {})
        }
      }
    } catch (error) {
      this._logger?.warn('failed to initialize link preview cache: %s', formatError(error))
      return
    }
    await this._sweep()
    await this.loadIndex()
  }

  private async _sweep(): Promise<void> {
    const deadline = Date.now() - this._ttlMs * 2
    let checked = 0
    for (const [url, entry] of this._disk) {
      if (checked++ > 512) break
      if (entry.fetchedAt >= deadline) continue
      this._disk.delete(url)
      await rm(cacheFile(this._cachePath, url, '.json'), { force: true }).catch(() => {})
      if (entry.image?.file) await rm(entry.image.file, { force: true }).catch(() => {})
    }
  }

  private async _writeEntry(entry: LinkPreviewEntry): Promise<void> {
    if (!this._cachePath) return
    try {
      await mkdir(this._cachePath, { recursive: true })
      await writeFile(cacheFile(this._cachePath, entry.url, '.json'), JSON.stringify(entry), 'utf8')
      this._disk.set(entry.url, entry)
      const index: Record<string, PhotoEntry> = {}
      for (const item of this._disk.values()) {
        if (item.image?.file) index[photoKey(item.url)] = item.image
      }
      await writeFile(join(this._cachePath, 'index.json'), JSON.stringify(index), 'utf8')
    } catch (error) {
      this._logger?.warn('failed to persist link preview cache: %s', formatError(error))
    }
  }
}

export function messageLinkPreviewUrl(message: IMMessage<any>): string | undefined {
  if (message.content.parts.some((part) => part.type === 'card' || part.type === 'sticker' || part.type === 'media')) {
    return
  }
  for (const part of message.content.parts) {
    if (part.type !== 'text') continue
    for (const candidate of findTextUrls(part.text, part.entities)) {
      const url = safeUrl(candidate)
      if (!url?.hostname) continue
      url.hash = ''
      return url.href
    }
  }
}

export function linkPreviewEditEventId(conversationId: string, messageId: string): string {
  return `link-preview:${encodeURIComponent(conversationId)}:${encodeURIComponent(messageId)}`
}

export function makeLinkPreviewMedia(entry: LinkPreviewEntry, dcId: number): tl.RawMessageMediaWebPage | undefined {
  if (!entry.title && !entry.description && !entry.image) return
  let photo: tl.RawPhoto | undefined
  if (entry.image) {
    const { id, accessHash } = sha256LongPair(`${PHOTO_ID_SALT}\u0000${entry.url}`)
    photo = {
      _: 'photo', id, accessHash, fileReference: PHOTO_FILE_REFERENCE,
      date: Math.floor(entry.fetchedAt / 1_000),
      sizes: [{ _: 'photoSize', type: 'x', w: entry.image.width, h: entry.image.height, size: entry.image.size }],
      dcId,
    }
  }
  return {
    _: 'messageMediaWebPage', manual: true, safe: true,
    webpage: {
      _: 'webPage',
      id: sha256LongPair(`${PAGE_ID_SALT}\u0000${entry.url}`).id,
      url: entry.url,
      displayUrl: entry.displayUrl,
      hash: 0,
      type: 'article',
      ...(entry.siteName ? { siteName: entry.siteName } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(photo ? { photo } : {}),
    },
  }
}

export function parsePreviewMetadata(html: string, url: URL): LinkPreviewMetadata {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(script|style|template|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
  const metas = new Map<string, string>()
  for (const tag of cleaned.matchAll(/<meta\b[^>]*>/giu)) {
    const attrs = parseAttributes(tag[0])
    const key = (attrs.get('property') ?? attrs.get('name') ?? attrs.get('itemprop') ?? '').trim().toLowerCase()
    const content = attrs.get('content')
    if (key && content && !metas.has(key)) metas.set(key, decodeHtmlEntities(content))
  }
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(cleaned)
  const title = firstText(
    [metas.get('og:title'), metas.get('twitter:title'), titleMatch ? decodeHtmlEntities(titleMatch[1]!) : undefined],
    MAX_TITLE_CHARS,
  )
  const description = firstText(
    [metas.get('og:description'), metas.get('description'), metas.get('twitter:description')],
    MAX_DESCRIPTION_CHARS,
  )
  const siteName = firstText([metas.get('og:site_name'), metas.get('application-name')], MAX_TITLE_CHARS)
    ?? displayUrlOf(url)
  const rawImage = firstText([
    metas.get('og:image:secure_url'), metas.get('og:image'), metas.get('og:image:url'),
    metas.get('twitter:image'), metas.get('twitter:image:src'),
  ], 2_048)
  let canonicalHref: string | undefined
  for (const tag of cleaned.matchAll(/<link\b[^>]*>/giu)) {
    const attrs = parseAttributes(tag[0])
    if (attrs.get('rel')?.toLowerCase() === 'canonical' && attrs.get('href')) {
      canonicalHref = decodeHtmlEntities(attrs.get('href')!)
      break
    }
  }
  const resolved = safeUrl(canonicalHref, url)
  const imageUrl = safeUrl(rawImage, url)?.href
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(resolved ? { canonicalUrl: resolved.href } : {}),
    displayUrl: displayUrlOf(resolved ?? url),
  }
}

export function displayUrlOf(url: URL): string {
  const host = url.hostname.replace(/^www\./u, '')
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/u, '')
  const display = `${host}${path}`
  return display.length > 120 ? display.slice(0, 120) : display
}

function parseAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>()
  for (const match of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu)) {
    const name = match[1]!.toLowerCase()
    if (!attrs.has(name)) attrs.set(name, match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attrs
}

function firstText(candidates: Array<string | undefined>, limit: number): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue
    const normalized = candidate.replace(/[\s\u00a0]+/gu, ' ').trim()
    if (!normalized) continue
    return normalized.length > limit ? `${normalized.slice(0, limit - 1).trimEnd()}…` : normalized
  }
}

function safeUrl(value: string | undefined, base?: URL): URL | undefined {
  if (!value) return
  try {
    const resolved = base ? new URL(value, base) : new URL(value)
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved : undefined
  } catch {
    return
  }
}

function photoKey(url: string): string {
  const { id, accessHash } = sha256LongPair(`${PHOTO_ID_SALT}\u0000${url}`)
  return `${id}:${accessHash}`
}

function cacheFile(dir: string, url: string, ext: string): string {
  return join(dir, `${createHash('sha256').update(url).digest('hex').slice(0, 32)}${ext}`)
}
