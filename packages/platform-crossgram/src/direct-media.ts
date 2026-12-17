import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { BoundedMap, SingleFlight, abortable, isHttpUrl, sliceStream } from '@mtproto-relay/bridge'
import type { QQMediaLocator } from './protocol.js'
import type { BoundedResponse, UpstreamBodyReader } from './upstream-timeout.js'

export interface DirectUrl {
  url: string
  expiresAt: number
  supportsRange?: boolean
}

export interface RangeDownloadOptions {
  signal?: AbortSignal
  offset?: number
  limit?: number
  onChunk?(size: number): Promise<void> | void
}

interface CachedUnrangedFile {
  path: string
  size: number
  complete: boolean
  accounted: boolean
  error?: unknown
  waiters: Set<() => void>
}

interface CachedDirectRangeBlock {
  start: number
  bytes: Uint8Array
}

interface DirectMediaHost {
  fetchDirectUrl(locator: QQMediaLocator): Promise<DirectUrl>
  openUpstream(url: string, init?: RequestInit): Promise<BoundedResponse>
}

const MAX_UNRANGED_CACHE_BYTES = 4 * 1024 * 1024 * 1024
const MAX_UNRANGED_CACHE_ENTRIES = 8
const DIRECT_RANGE_BLOCK_BYTES = 1024 * 1024
const MAX_DIRECT_RANGE_CACHE_BYTES = 64 * 1024 * 1024
// QQ 服务端会提前轮换富媒体签名密钥，未到名义 TTL 也可能返回 `-28030`。
const RETRYABLE_DIRECT_URL_RETCODE = /"retcode"\s*:\s*-28030\b/u

export function parseRangeOptions(options: RangeDownloadOptions = {}) {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0))
  const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit))
  const ranged = offset > 0 || limit !== undefined
  const rangeHeaders: Record<string, string> = ranged ? { range: `bytes=${offset}-${limit === undefined ? '' : offset + limit - 1}` } : {}
  return { offset, limit, ranged, rangeHeaders }
}

export async function* streamBoundedRange(
  bounded: BoundedResponse,
  options: RangeDownloadOptions,
  missingBodyMessage: string,
): AsyncIterable<Uint8Array> {
  const { offset, limit } = parseRangeOptions(options)
  if (limit === 0) return
  const reader = bounded.stream()
  if (!reader) throw new Error(missingBodyMessage)
  let completed = false
  async function* raw(): AsyncIterable<Uint8Array> {
    try {
      for (;;) {
        const { done, value } = await reader!.read()
        if (done) { completed = true; return }
        if (value?.length) yield value
      }
    } finally {
      if (!completed) await reader!.cancel()
      reader!.releaseLock()
    }
  }
  for await (const chunk of sliceStream(raw(), bounded.status === 206 ? 0 : offset, limit ?? Number.POSITIVE_INFINITY)) {
    await options.onChunk?.(chunk.length)
    yield chunk
  }
}

export function qqAvatarUrl(locator: QQMediaLocator): string | undefined {
  if (locator.avatarUrl && isHttpUrl(locator.avatarUrl)) return new URL(locator.avatarUrl).toString()
  const userUin = locator.avatarUin?.trim()
  if (userUin && /^\d+$/.test(userUin)) return `https://q1.qlogo.cn/g?b=qq&nk=${userUin}&s=640`
  const groupUin = locator.peerUid.trim()
  if (locator.chatType === 2 && locator.messageId.startsWith('avatar:group:') && /^\d+$/.test(groupUin)) {
    return `https://p.qlogo.cn/gh/${groupUin}/${groupUin}/640/`
  }
}

export const hasDirectUrlIdentity = (locator: QQMediaLocator): boolean => Boolean(locator.originImageUrl || locator.fileUuid)

export function directUrlIdentity(locator: QQMediaLocator): string {
  return JSON.stringify([
    locator.chatType, locator.peerUid, locator.fileUuid ?? '', locator.file10MMd5 ?? '',
    locator.fileSubId ?? '', locator.fileBizId ?? null,
    locator.videoCodecFormat ?? null, locator.originImageUrl ?? '', locator.imageSpec ?? null,
    locator.avatarUin ?? '', locator.avatarUrl ?? '',
  ])
}

export async function nativeBoundedFailure(bounded: BoundedResponse): Promise<Error> {
  try {
    const text = await bounded.text()
    return new Error(`QQNT native media ${bounded.status}: ${text || bounded.statusText}`)
  } finally {
    bounded.dispose()
  }
}

/** 管理 QQ 富媒体直链缓存、Range 块缓存与不支持 Range 时的临时磁盘落盘缓存。 */
export class DirectMediaStore {
  private readonly lifecycle = new AbortController()
  private readonly directUrls = new BoundedMap<string, DirectUrl>(1_024)
  private readonly directUrlRefreshes = new SingleFlight<string, DirectUrl>()
  private readonly rangeCapabilities = new BoundedMap<string, boolean>(128)
  private readonly rangeChecks = new SingleFlight<string, boolean>()
  private readonly rangeBlocks = new Map<string, CachedDirectRangeBlock>()
  private readonly rangeBlockLoads = new SingleFlight<string, CachedDirectRangeBlock>()
  private readonly unrangedFiles = new Map<string, CachedUnrangedFile>()
  private readonly unrangedLoads = new SingleFlight<string, CachedUnrangedFile>()
  private readonly activeSpools = new Set<Promise<void>>()
  private rangeBlockBytes = 0
  private unrangedFileBytes = 0
  private cacheDirCreated = false

  constructor(
    private readonly host: DirectMediaHost,
    private readonly unrangedCachePath: string,
    private readonly removeCacheDirOnClose: boolean,
  ) {}

  async close(): Promise<void> {
    if (!this.lifecycle.signal.aborted) this.lifecycle.abort(new Error('QQNT client stopped'))
    await Promise.allSettled([...this.activeSpools])
    const paths = [...this.unrangedFiles.values()].map((entry) => entry.path)
    this.unrangedFiles.clear()
    this.rangeBlocks.clear()
    this.directUrls.clear()
    this.rangeCapabilities.clear()
    this.unrangedFileBytes = 0
    this.rangeBlockBytes = 0
    if (this.cacheDirCreated) {
      if (this.removeCacheDirOnClose) await rm(this.unrangedCachePath, { recursive: true, force: true }).catch(() => {})
      else await Promise.all(paths.map((path) => rm(path, { force: true }).catch(() => {})))
    }
  }

  async resolveFileUrl(locator: QQMediaLocator, signal?: AbortSignal): Promise<DirectUrl> {
    if (signal?.aborted) throw signal.reason ?? new Error('download aborted')
    if (!hasDirectUrlIdentity(locator)) throw new Error('QQNT media locator has no remote direct-link identity')
    const key = directUrlIdentity(locator)
    const cached = this.directUrls.get(key)
    if (cached && Date.now() < cached.expiresAt) return cached
    const resolved = await this.directUrlRefreshes.run(key, async () => {
      const value = await this.host.fetchDirectUrl(locator)
      this.rememberDirectUrl(key, value)
      return value
    })
    if (signal?.aborted) throw signal.reason ?? new Error('download aborted')
    return resolved
  }

  async resolveFileUrlForDirectDownload(locator: QQMediaLocator, signal?: AbortSignal): Promise<DirectUrl & { supportsRange: boolean }> {
    const key = directUrlIdentity(locator)
    const resolved = await this.resolveFileUrl(locator, signal)
    if (resolved.supportsRange !== undefined) return resolved as DirectUrl & { supportsRange: boolean }
    const inspected = await this.inspectDirectUrl(resolved.url, resolved.expiresAt, signal)
    this.rememberDirectUrl(key, inspected)
    return inspected
  }

  async inspectDirectUrl(url: string, expiresAt: number, signal?: AbortSignal): Promise<DirectUrl & { supportsRange: boolean }> {
    const key = rangeCapabilityKey(url)
    const cached = this.rangeCapabilities.get(key)
    if (cached !== undefined) return { url, expiresAt, supportsRange: cached }
    const supportsRange = await this.rangeChecks.run(key, () => this.probeDirectRange(url, signal))
    if (!this.rangeCapabilities.has(key)) this.rangeCapabilities.set(key, supportsRange)
    return { url, expiresAt, supportsRange }
  }

  /** 发送 `bytes=0-1` 探测 QQ 表情 CDN，从 `Content-Range` 获取完整大小与 MIME 类型。 */
  async probeRemoteSticker(url: string, signal?: AbortSignal): Promise<{ size: number, mimeType?: string } | undefined> {
    let bounded: BoundedResponse | undefined
    try {
      bounded = await this.host.openUpstream(url, {
        headers: { 'accept-encoding': 'identity', range: 'bytes=0-1' },
        redirect: 'follow',
        signal,
      })
      const mimeType = bounded.header('content-type')?.split(';')[0]?.trim() || undefined
      const range = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(bounded.header('content-range') ?? '')
      const length = bounded.header('content-length')
      const size = range ? Number(range[1]) : length ? Number.parseInt(length, 10) : undefined
      return size !== undefined && Number.isSafeInteger(size) && size > 0
        ? { size, ...(mimeType ? { mimeType } : {}) }
        : undefined
    } catch {
      return undefined
    } finally {
      await bounded?.discard()
      bounded?.dispose()
    }
  }

  async *streamDirect(locator: QQMediaLocator, avatarUrl: string | undefined, options: RangeDownloadOptions): AsyncIterable<Uint8Array> {
    const { offset, limit, ranged, rangeHeaders } = parseRangeOptions(options)
    if (limit === 0) return
    const directKey = avatarUrl ? undefined : directUrlIdentity(locator)
    const direct = avatarUrl ? undefined : await this.resolveFileUrl(locator, options.signal)
    const directUrl = avatarUrl ?? direct!.url
    if (directKey && ranged && direct?.supportsRange === false) {
      const cached = await this.cachedUnrangedFile(locator, directKey, directUrl)
      yield* readCachedUnrangedFile(cached, offset, limit, options)
      return
    }
    if (directKey && limit !== undefined && direct?.supportsRange === true) {
      const bytes = await this.cachedDirectRange(locator, directKey, directUrl, offset, limit, options.signal)
      await options.onChunk?.(bytes.length)
      if (bytes.length) yield bytes
      return
    }
    let owned: BoundedResponse | undefined = await this.fetchWithRefresh(locator, directKey, directUrl, {
      headers: direct?.supportsRange === false ? {} : rangeHeaders,
      signal: options.signal,
    })
    try {
      if (!owned.ok) {
        const failure = await nativeBoundedFailure(owned)
        owned = undefined
        throw failure
      }
      if (!owned.response.body) throw new Error('QQNT native media response has no body')
      if (directKey && ranged && owned.status === 200) {
        const cached = await this.cacheUnrangedResponse(directKey, owned)
        owned = undefined
        this.markRangeSupport(directKey, false)
        this.rememberUnrangedFile(directKey, cached)
        yield* readCachedUnrangedFile(cached, offset, limit, options)
        return
      }
      if (directKey && owned.status === 206) this.markRangeSupport(directKey, true)
      yield* streamBoundedRange(owned, options, 'QQNT native media response has no body')
    } finally {
      owned?.dispose()
    }
  }

  private async fetchWithRefresh(
    locator: QQMediaLocator,
    identity: string | undefined,
    url: string,
    init: { headers?: Record<string, string>, signal?: AbortSignal },
  ): Promise<BoundedResponse> {
    const request = (target: string) => this.host.openUpstream(target, { headers: init.headers, signal: init.signal, redirect: 'follow' })
    let bounded = await request(url)
    if (bounded.ok || bounded.status !== 400 || !identity) return bounded
    try {
      const text = await bounded.text()
      if (!RETRYABLE_DIRECT_URL_RETCODE.test(text)) {
        throw new Error(`QQNT native media ${bounded.status}: ${text || bounded.statusText}`)
      }
    } finally {
      bounded.dispose()
    }
    this.directUrls.delete(identity)
    const fresh = await this.resolveFileUrl(locator, init.signal)
    bounded = await request(fresh.url)
    if (bounded.ok) return bounded
    if (locator.imageSpec === undefined || locator.imageSpec === 0) throw await nativeBoundedFailure(bounded)
    // 部分 720 缩略图即使刷新签名也会被 QQ DFS 拒绝，回退为原图并缓存到该缩略图键下。
    await bounded.discard()
    bounded.dispose()
    const original = await this.resolveFileUrl({ ...locator, imageSpec: 0 }, init.signal)
    const fallback = await request(original.url)
    if (!fallback.ok) throw await nativeBoundedFailure(fallback)
    this.rememberDirectUrl(identity, { ...original, supportsRange: fresh.supportsRange })
    return fallback
  }

  private rememberDirectUrl(key: string, value: DirectUrl): void {
    if (!value.url) throw new Error('QQNT bridge returned an empty direct URL')
    if (Number.isFinite(value.expiresAt) && value.expiresAt > Date.now()) this.directUrls.set(key, value)
    else this.directUrls.delete(key)
  }

  private markRangeSupport(key: string, supportsRange: boolean): void {
    const resolved = this.directUrls.get(key)
    if (resolved) this.rememberDirectUrl(key, { ...resolved, supportsRange })
  }

  private async probeDirectRange(url: string, signal?: AbortSignal): Promise<boolean> {
    let bounded: BoundedResponse | undefined
    try {
      // 部分 QQ CDN 对 0-0 单字节探测返回空体 200，故探测 2 字节。
      bounded = await this.host.openUpstream(url, {
        headers: { 'accept-encoding': 'identity', range: 'bytes=0-1' },
        signal,
        redirect: 'follow',
      })
      return bounded.status === 206 && /^bytes\s+0-1\//i.test(bounded.header('content-range') ?? '')
    } catch {
      return false
    } finally {
      await bounded?.discard()
      bounded?.dispose()
    }
  }

  private async cachedDirectRange(
    locator: QQMediaLocator, identity: string, url: string, offset: number, limit: number, signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const blockStart = Math.floor(offset / DIRECT_RANGE_BLOCK_BYTES) * DIRECT_RANGE_BLOCK_BYTES
    const blockSize = Math.ceil((offset - blockStart + limit) / DIRECT_RANGE_BLOCK_BYTES) * DIRECT_RANGE_BLOCK_BYTES
    const cacheKey = `${identity}\0${blockStart}\0${blockSize}`
    let block = this.rangeBlocks.get(cacheKey)
    if (block) {
      this.rangeBlocks.delete(cacheKey)
      this.rangeBlocks.set(cacheKey, block)
    } else {
      block = await this.rangeBlockLoads.run(cacheKey, () => this.fetchRangeBlock(locator, identity, url, blockStart, blockSize, signal))
      if (!this.rangeBlocks.has(cacheKey)) {
        this.rangeBlocks.set(cacheKey, block)
        this.rangeBlockBytes += block.bytes.length
        while (this.rangeBlockBytes > MAX_DIRECT_RANGE_CACHE_BYTES && this.rangeBlocks.size > 1) {
          const oldestKey = this.rangeBlocks.keys().next().value!
          this.rangeBlockBytes -= this.rangeBlocks.get(oldestKey)!.bytes.length
          this.rangeBlocks.delete(oldestKey)
        }
      }
    }
    const relative = offset - block.start
    return relative < 0 || relative >= block.bytes.length
      ? new Uint8Array()
      : block.bytes.subarray(relative, Math.min(block.bytes.length, relative + limit))
  }

  private async fetchRangeBlock(
    locator: QQMediaLocator, identity: string, url: string, start: number, size: number, signal?: AbortSignal,
  ): Promise<CachedDirectRangeBlock> {
    const bounded = await this.fetchWithRefresh(locator, identity, url, {
      headers: { 'accept-encoding': 'identity', range: `bytes=${start}-${start + size - 1}` },
      signal,
    })
    try {
      const contentRange = bounded.header('content-range') ?? ''
      if (bounded.status === 416) {
        const match = /^bytes\s+\*\/(\d+)$/i.exec(contentRange)
        if (match && Number.isSafeInteger(Number(match[1])) && start >= Number(match[1])) {
          return { start, bytes: new Uint8Array() }
        }
      }
      if (!bounded.ok) throw await nativeBoundedFailure(bounded)
      if (bounded.status !== 206) throw new Error('QQNT direct media origin stopped honoring byte ranges')
      if (!new RegExp(`^bytes\\s+${start}-`, 'i').test(contentRange)) {
        throw new Error('QQNT direct media origin returned a mismatched byte range')
      }
      return { start, bytes: await bounded.bytes() }
    } finally {
      await bounded.discard()
      bounded.dispose()
    }
  }

  private async cachedUnrangedFile(locator: QQMediaLocator, key: string, url: string): Promise<CachedUnrangedFile> {
    const cached = this.unrangedFiles.get(key)
    if (cached) {
      this.unrangedFiles.delete(key)
      this.unrangedFiles.set(key, cached)
      return cached
    }
    const entry = await this.unrangedLoads.run(key, async () => {
      const bounded = await this.fetchWithRefresh(locator, key, url, {
        headers: { 'accept-encoding': 'identity' },
        signal: this.lifecycle.signal,
      })
      if (!bounded.ok) throw await nativeBoundedFailure(bounded)
      return this.cacheUnrangedResponse(key, bounded)
    })
    this.rememberUnrangedFile(key, entry)
    return entry
  }

  private async cacheUnrangedResponse(key: string, bounded: BoundedResponse): Promise<CachedUnrangedFile> {
    if (!bounded.response.body) throw new Error('QQNT native media response has no body')
    await mkdir(this.unrangedCachePath, { recursive: true })
    this.cacheDirCreated = true
    const path = join(this.unrangedCachePath, createHash('sha256').update(key).digest('hex'))
    await rm(path, { force: true })
    const file = await open(path, 'wx')
    const cached: CachedUnrangedFile = { path, size: 0, complete: false, accounted: false, waiters: new Set() }
    const spool = this.populateUnrangedFile(key, cached, bounded, file)
    this.activeSpools.add(spool)
    void spool.finally(() => this.activeSpools.delete(spool))
    return cached
  }

  private async populateUnrangedFile(key: string, cached: CachedUnrangedFile, bounded: BoundedResponse, file: FileHandle): Promise<void> {
    let reader: UpstreamBodyReader | undefined
    let completed = false
    const onStop = () => {
      const reason = this.lifecycle.signal.reason instanceof Error ? this.lifecycle.signal.reason : new Error('QQNT client stopped')
      bounded.abort(reason)
      void reader?.cancel(reason)
    }
    this.lifecycle.signal.addEventListener('abort', onStop, { once: true })
    try {
      if (this.lifecycle.signal.aborted) throw this.lifecycle.signal.reason ?? new Error('QQNT client stopped')
      reader = bounded.stream()
      if (!reader) throw new Error('QQNT native media response has no body')
      for (;;) {
        const { done, value } = await reader.read()
        if (done) { completed = true; break }
        if (!value?.length) continue
        for (let offset = 0; offset < value.length;) {
          const { bytesWritten } = await file.write(value, offset, value.length - offset, null)
          if (!bytesWritten) throw new Error('QQNT unranged cache write made no progress')
          offset += bytesWritten
        }
        cached.size += value.length
        notifyWaiters(cached)
      }
    } catch (error) {
      cached.error = error
    } finally {
      this.lifecycle.signal.removeEventListener('abort', onStop)
      if (!completed) await reader?.cancel()
      reader?.releaseLock()
      bounded.dispose()
      await file.close().catch(() => {})
      cached.complete = true
      notifyWaiters(cached)
      if (cached.error) {
        if (this.unrangedFiles.get(key) === cached) this.unrangedFiles.delete(key)
        await rm(cached.path, { force: true }).catch(() => {})
      } else {
        this.accountCompletedUnrangedFile(key, cached)
      }
    }
  }

  private rememberUnrangedFile(key: string, cached: CachedUnrangedFile): void {
    if (cached.error) return
    const previous = this.unrangedFiles.get(key)
    if (previous === cached) {
      this.unrangedFiles.delete(key)
      this.unrangedFiles.set(key, cached)
      return
    }
    if (previous?.accounted) this.unrangedFileBytes -= previous.size
    this.unrangedFiles.delete(key)
    this.unrangedFiles.set(key, cached)
    if (previous && previous.path !== cached.path) void rm(previous.path, { force: true }).catch(() => {})
    if (cached.complete) this.accountCompletedUnrangedFile(key, cached)
  }

  private accountCompletedUnrangedFile(key: string, cached: CachedUnrangedFile): void {
    if (this.unrangedFiles.get(key) !== cached || cached.accounted) return
    cached.accounted = true
    this.unrangedFileBytes += cached.size
    while ((this.unrangedFileBytes > MAX_UNRANGED_CACHE_BYTES || this.unrangedFiles.size > MAX_UNRANGED_CACHE_ENTRIES) && this.unrangedFiles.size > 1) {
      const oldest = [...this.unrangedFiles].find(([, entry]) => entry.complete)
      if (!oldest) return
      this.unrangedFiles.delete(oldest[0])
      if (oldest[1].accounted) this.unrangedFileBytes -= oldest[1].size
      void rm(oldest[1].path, { force: true }).catch(() => {})
    }
  }
}

async function* readCachedUnrangedFile(
  cached: CachedUnrangedFile, offset: number, limit: number | undefined, options: RangeDownloadOptions,
): AsyncIterable<Uint8Array> {
  const required = limit === undefined ? Number.POSITIVE_INFINITY : offset + limit
  while (!cached.complete && cached.size < required) {
    let wake!: () => void
    const waited = new Promise<void>((resolve) => {
      wake = resolve
      cached.waiters.add(resolve)
    })
    await abortable(waited, options.signal, () => cached.waiters.delete(wake)).catch((error) => {
      throw options.signal?.reason ?? error ?? new Error('download aborted')
    })
  }
  if (cached.error) throw cached.error
  if (offset >= cached.size) return
  const end = limit === undefined ? cached.size - 1 : Math.min(cached.size - 1, offset + limit - 1)
  for await (const chunk of createReadStream(cached.path, { start: offset, end, signal: options.signal })) {
    const bytes = new Uint8Array(chunk)
    await options.onChunk?.(bytes.length)
    yield bytes
  }
}

function notifyWaiters(cached: CachedUnrangedFile): void {
  const waiters = [...cached.waiters]
  cached.waiters.clear()
  for (const wake of waiters) wake()
}

function rangeCapabilityKey(value: string): string {
  try {
    const url = new URL(value)
    return `${url.origin}${url.pathname}`
  } catch {
    return value
  }
}
