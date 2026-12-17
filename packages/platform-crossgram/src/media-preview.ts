import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Database } from '@cordisjs/plugin-database'
import {
  BoundedMap, Semaphore, SingleFlight, canonicalJson, clampInt, exactArrayBuffer,
  stripTelegramJpegThumbnail, type IMMedia,
} from '@mtproto-relay/bridge'
import sharp from 'sharp'
import type { QQMediaLocator } from './protocol.js'
import type { RemoteVideoFrame } from './video-frame.js'

export interface QQMediaPreviewOptions {
  enabled?: boolean
  concurrency?: number
  maxInputPixels?: number
  database?: Database
  now?: () => number
}

export type VideoFrameUrlResolver = (signal?: AbortSignal) => Promise<string>
export type VideoFrameReader = (url: string, signal?: AbortSignal) => Promise<RemoteVideoFrame>

interface InlinePreview {
  bytes: Uint8Array
  width?: number
  height?: number
  duration?: number
}

const MAX_PREVIEW_SOURCE_BYTES = 64 * 1024 * 1024
export const MAX_INPUT_PIXELS = 16 * 1024 * 1024
const CACHE_LIMIT = 4_096
const FAILED_FRAME_RETRY_MS = 30 * 60 * 1_000

let nativeImageLimitsApplied = false

/** 限制当前进程内 libvips 的缓存与工作线程数。 */
export function applyNativeImageLimits(): void {
  sharp.cache({ memory: 32, files: 0, items: 32 })
  sharp.concurrency(1)
  nativeImageLimitsApplied = true
}

function ensureNativeImageLimits(): void {
  if (!nativeImageLimitsApplied) applyNativeImageLimits()
}

/** 异步生成 Telegram `photoStrippedSize` 缩略图；`project()` 仅同步读取内存缓存。 */
export class QQMediaPreviewer {
  readonly enabled: boolean
  readonly concurrency: number
  private readonly maxInputPixels: number
  private readonly active = new SingleFlight<string, InlinePreview>()
  private readonly memory = new BoundedMap<string, InlinePreview>(CACHE_LIMIT)
  private readonly failedFrames = new BoundedMap<string, number>(CACHE_LIMIT)
  private readonly slots: Semaphore
  private readonly now: () => number

  constructor(private readonly options: QQMediaPreviewOptions = {}) {
    this.enabled = options.enabled ?? false
    this.concurrency = clampInt(options.concurrency, 2, 1, 8)
    this.maxInputPixels = Math.max(1, Math.trunc(options.maxInputPixels ?? MAX_INPUT_PIXELS))
    this.slots = new Semaphore(this.concurrency)
    this.now = options.now ?? Date.now
  }

  project(media: IMMedia<QQMediaLocator>): IMMedia<QQMediaLocator> {
    if (!this.enabled || !isInlinePreviewMedia(media) || !media.locator || media.strippedThumbnail) return media
    const key = mediaPreviewKey(media.locator)
    const preview = this.memory.get(key)
    if (!preview) return media
    this.memory.set(key, preview)
    return withPreview(media, preview)
  }

  async prepare(
    media: IMMedia<QQMediaLocator>,
    source: (signal?: AbortSignal) => AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<IMMedia<QQMediaLocator>> {
    if (!this.enabled || !isInlinePreviewMedia(media) || !media.locator || media.strippedThumbnail) return media
    const preview = await this.open(mediaPreviewKey(media.locator), async () => ({
      bytes: await this.create(source(signal), signal),
    }))
    return withPreview(media, preview)
  }

  /** 对无原生缩略图的视频从 CDN 抽取首帧生成内联预览，并补全缺失宽高与时长。 */
  async prepareVideoFrame(
    media: IMMedia<QQMediaLocator>,
    resolveUrl: VideoFrameUrlResolver,
    readFrame: VideoFrameReader,
    signal?: AbortSignal,
  ): Promise<IMMedia<QQMediaLocator>> {
    if (!this.enabled || !isVideoMedia(media) || !media.locator || media.strippedThumbnail) return media
    const key = mediaPreviewKey(media.locator)
    if (!this.memory.has(key) && !this.active.has(key)) {
      const failedAt = this.failedFrames.get(key)
      if (failedAt !== undefined && this.now() - failedAt < FAILED_FRAME_RETRY_MS) {
        throw new Error('video frame extraction recently failed; retry deferred')
      }
    }
    try {
      const preview = await this.open(key, async () => {
        ensureNativeImageLimits()
        const frame = await readFrame(await resolveUrl(signal), signal)
        const metadata = await sharp(frame.bytes, { limitInputPixels: this.maxInputPixels }).metadata()
        return {
          bytes: await this.create([frame.bytes], signal),
          width: positiveInteger(metadata.width),
          height: positiveInteger(metadata.height),
          duration: frame.duration === undefined ? undefined : positiveInteger(Math.round(frame.duration)),
        }
      })
      this.failedFrames.delete(key)
      return withPreview(media, preview)
    } catch (error) {
      if (!signal?.aborted) this.failedFrames.set(key, this.now())
      throw error
    }
  }

  private open(key: string, generate: () => Promise<InlinePreview>): Promise<InlinePreview> {
    const cached = this.memory.get(key)
    if (cached) {
      this.memory.set(key, cached)
      return Promise.resolve(cached)
    }
    return this.active.run(key, async () => {
      const [stored] = await this.options.database?.get('mtproto_qqnt_inline_preview', { key }) ?? []
      if (stored) {
        const preview: InlinePreview = {
          bytes: new Uint8Array(stored.bytes),
          width: stored.width ?? undefined,
          height: stored.height ?? undefined,
          duration: stored.duration ?? undefined,
        }
        this.memory.set(key, preview)
        return preview
      }
      return this.slots.run(async () => {
        const preview = await generate()
        await this.options.database?.upsert('mtproto_qqnt_inline_preview', [{
          key,
          bytes: exactArrayBuffer(preview.bytes),
          width: preview.width ?? null,
          height: preview.height ?? null,
          duration: preview.duration ?? null,
          updatedAt: new Date(),
        }], ['key'])
        this.memory.set(key, preview)
        return preview
      })
    })
  }

  private async create(source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
    ensureNativeImageLimits()
    const transformer = sharp({ limitInputPixels: this.maxInputPixels, sequentialRead: true })
      .rotate()
      .resize({ width: 40, height: 40, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 20, chromaSubsampling: '4:2:0', progressive: false, optimizeCoding: false })
    const output = transformer.toBuffer()
    output.catch(() => {})
    await pipeline(Readable.from(limitedSource(source, signal)), transformer, { signal })
    return stripTelegramJpegThumbnail(await output)
  }
}

export function mediaPreviewKey(locator: QQMediaLocator): string {
  const identity = locator.sha3
    ? `sha3:${locator.sha3.toLowerCase()}`
    : locator.sha
      ? `sha:${locator.sha.toLowerCase()}`
      : locator.md5
        ? `md5:${locator.md5.toLowerCase()}`
        : `locator:${canonicalJson(locator)}`
  return createHash('sha256').update(`qq-inline-preview-v1\0${identity}`).digest('hex')
}

const isVideoMedia = (media: Pick<IMMedia, 'mimeType'>) => media.mimeType?.toLowerCase().startsWith('video/') === true
const isInlinePreviewMedia = (media: Pick<IMMedia, 'kind' | 'mimeType'>) => media.kind === 'image' || isVideoMedia(media)
const positiveInteger = (value: number | undefined) => value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined

function withPreview(media: IMMedia<QQMediaLocator>, preview: InlinePreview): IMMedia<QQMediaLocator> {
  const fillDimensions = !(media.width && media.height) && preview.width && preview.height
  return {
    ...media,
    strippedThumbnail: preview.bytes,
    ...(fillDimensions ? { width: preview.width, height: preview.height } : {}),
    ...(!media.duration && preview.duration ? { duration: preview.duration } : {}),
  }
}

async function* limitedSource(
  source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  let total = 0
  for await (const chunk of source) {
    if (signal?.aborted) throw signal.reason ?? new Error('inline preview generation aborted')
    total += chunk.byteLength
    if (total > MAX_PREVIEW_SOURCE_BYTES) {
      throw new Error(`QQ inline preview source exceeds ${MAX_PREVIEW_SOURCE_BYTES} bytes`)
    }
    yield chunk
  }
}
