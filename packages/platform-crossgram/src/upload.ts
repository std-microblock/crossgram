import { createHash } from 'node:crypto'
import { isPlainObject, type IMMediaInput, type IMMediaSource, type IMMediaUploadHashes, type IMMediaUploadPreparation, type IMMediaUploadProbe, type IMTransferOptions } from '@mtproto-relay/bridge'
import type { Dispatcher } from 'undici'
import { QQHighwayUploadWriter, uploadHighway } from './highway.js'
import type {
  QQMediaLocator, QQMediaUploadPlan, WireFlashTransferManifest, WireFlashTransferResult,
  WireMessage, WireSendOptions, WireSendPart, WireTextPart, WireUploadMedia,
} from './protocol.js'
import { Sha1CompressionState } from './sha1-state.js'
import type { GeneratedVideoThumbnail, VideoThumbnailGenerator } from './video-frame.js'

const QQ_FAST_UPLOAD = Symbol('qq-fast-upload')
const SHA1_CHECKPOINT_BYTES = 1024 * 1024
const FIRST_10M_BYTES = 10 * 1024 * 1024
const MAX_VIDEO_THUMBNAIL_BYTES = 2 * 1024 * 1024

interface HashedVideoThumbnail extends GeneratedVideoThumbnail {
  bytes: Buffer
  size: number
  md5: string
  sha1: string
}

interface QQFastUploadSource extends IMMediaSource {
  [QQ_FAST_UPLOAD]: { hashes: IMMediaUploadHashes, plan: QQMediaUploadPlan, uploaded: boolean }
}

export class QQNTMessageSendRejectedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'QQNTMessageSendRejectedError'
  }
}

export interface QQOutboundMedia {
  kind: 'image' | 'file'
  voice?: boolean
  name: string
  mimeType?: string
  width?: number
  height?: number
  duration?: number
  source: IMMediaSource
}

export type QQSendPart = WireTextPart | { type: 'media', media: QQOutboundMedia }

export interface UploadHost {
  readonly endpoint: string
  readonly fetchImpl: typeof globalThis.fetch
  readonly videoThumbnail: VideoThumbnailGenerator
  headers(extra?: Record<string, string>): Record<string, string>
  highwayDispatcher(): Dispatcher | undefined
  prepareMediaUpload(conversationId: string, media: WireUploadMedia, signal?: AbortSignal): Promise<QQMediaUploadPlan>
}

export function bridgeErrorDetail(status: number, statusText: string, text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown }
    return typeof body.error === 'string' ? body.error : text || statusText
  } catch {
    return text || statusText
  }
}

export function bridgeErrorText(status: number, statusText: string, text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown }
    return `QQNT bridge ${status}: ${typeof body.error === 'string' ? body.error : text}`
  } catch {
    return `QQNT bridge ${status}: ${text || statusText}`
  }
}

async function parseSendResponse<T>(response: Response, reject422: boolean): Promise<T> {
  if (reject422 && response.status === 422) {
    throw new QQNTMessageSendRejectedError(bridgeErrorDetail(response.status, response.statusText, await response.text()))
  }
  if (!response.ok) throw new Error(bridgeErrorText(response.status, response.statusText, await response.text()))
  return await response.json() as T
}

export async function createFlashTransfer(
  host: UploadHost,
  media: readonly IMMediaInput[],
  options: { name?: string, signal?: AbortSignal } = {},
): Promise<WireFlashTransferResult> {
  if (!media.length) throw new Error('QQ Flash Transfer requires at least one file')
  const uploads: IMMediaSource[] = []
  const manifest: WireFlashTransferManifest = {
    name: options.name,
    framing: 'length-prefixed-v1',
    files: media.map((item) => {
      const size = item.source.size ?? item.size
      if (!Number.isSafeInteger(size) || size! < 0) {
        throw new Error(`QQ Flash Transfer requires a known size for ${item.name || 'file'}`)
      }
      const locator = qqMediaOriginLocator(item.origin)
      if (locator) return { source: 'qq-media', name: item.name || 'file', size: size!, locator }
      const prepared = fastUpload(item.source)
      if (prepared?.uploaded && prepared.plan.prepared.kind === 'file') {
        return { source: 'uploaded', name: item.name || 'file', size: size!, md5: prepared.hashes.md5, sha1: prepared.hashes.sha1 }
      }
      uploads.push(item.source)
      return { source: 'upload', name: item.name || 'file', size: size! }
    }),
  }
  const response = await host.fetchImpl(`${host.endpoint}/flash-transfers`, {
    method: 'POST',
    headers: host.headers({ 'x-qqnt-flash-manifest': encodeManifest(manifest) }),
    body: toReadableStream(framedSources(uploads, options.signal)),
    signal: options.signal,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  return parseSendResponse(response, false)
}

export async function prepareFastUpload(
  host: UploadHost,
  conversationId: string,
  media: IMMediaUploadProbe,
  signal?: AbortSignal,
  kindOverride?: 'image' | 'video' | 'file',
): Promise<IMMediaUploadPreparation> {
  const kind = kindOverride ?? outboundMediaKind({ ...media, name: media.name ?? 'upload' })
  const thumbnail = kind === 'video' ? hashVideoThumbnail(media.thumbnail) : undefined
  const plan = await host.prepareMediaUpload(conversationId, sendMediaSpec(
    { ...media, name: media.name ?? 'upload' }, kind, media.hashes, thumbnail,
  ), signal)
  validateUploadPlan(plan, kind, media.hashes, true)
  const dispatcher = host.highwayDispatcher()
  const source: QQFastUploadSource = {
    size: media.hashes.size,
    async *stream() { throw new Error('QQ fast-upload source must not be read') },
    [QQ_FAST_UPLOAD]: { hashes: media.hashes, plan, uploaded: true },
  }
  const { hashes: _hashes, ...metadata } = media
  const input: IMMediaInput = { ...metadata, source }
  if (!plan.highway) {
    await uploadAuxiliaries(host.fetchImpl, plan, thumbnail, signal, dispatcher)
    return { media: input }
  }
  const writer = new QQHighwayUploadWriter(plan.highway, host.fetchImpl, { signal, dispatcher })
  return {
    media: input,
    sink: {
      write: (bytes) => writer.write(bytes),
      complete: async () => {
        await writer.complete()
        await uploadAuxiliaries(host.fetchImpl, plan, thumbnail, signal, dispatcher)
      },
      abort: (reason) => writer.abort(reason),
    },
  }
}

export async function sendClientMessage(
  host: UploadHost,
  conversationId: string,
  parts: readonly QQSendPart[],
  options: IMTransferOptions = {},
  transfer: WireSendOptions = {},
): Promise<WireMessage> {
  const { originRequestId, sticker, replyToId, replyToSequence } = transfer
  const textParts = parts.filter((part): part is WireTextPart => part.type === 'text')
  const mediaParts = parts.flatMap((part) => part.type === 'media' ? [part.media] : [])
  const text = textParts.length ? textParts.map((part) => part.text).join('\n') : undefined
  const voice = mediaParts.find((item) => item.voice)
  if (voice) {
    if (mediaParts.length !== 1 || text || sticker || replyToSequence) {
      throw new Error('QQNT voice messages must contain exactly one voice item')
    }
    const manifest = {
      conversationId, replyToId, replyToSequence, originRequestId,
      media: [{ kind: 'voice', name: voice.name, mimeType: voice.mimeType, duration: voice.duration }],
    }
    const response = await host.fetchImpl(`${host.endpoint}/messages`, {
      method: 'POST',
      headers: host.headers({ 'x-qqnt-manifest': encodeManifest(manifest) }),
      body: toReadableStream(abortCheckedStream(voice.source, options.signal)),
      signal: options.signal,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    return parseSendResponse(response, true)
  }

  const prepared = await Promise.all(mediaParts.map(async (item) => {
    const kind = outboundMediaKind(item)
    const fast = fastUpload(item.source)
    if (fast) {
      if (fast.plan.prepared.kind !== kind) throw new Error('QQ fast-upload media kind changed')
      return { item, kind, hashes: fast.hashes, thumbnail: undefined, plan: fast.plan, uploaded: fast.uploaded }
    }
    const [hashes, thumbnail] = await Promise.all([
      hashMediaSource(item.source, options.signal, kind === 'video'),
      kind === 'video' ? host.videoThumbnail(item.source, options.signal).then(hashVideoThumbnail) : undefined,
    ])
    return { item, kind, hashes, thumbnail, plan: undefined, uploaded: false }
  }))
  const specs = prepared.map(({ item, kind, hashes, thumbnail }) => sendMediaSpec(item, kind, hashes, thumbnail))
  const dispatcher = host.highwayDispatcher()
  const uploadedMedia = await Promise.all(prepared.map(async ({ item, kind, hashes, thumbnail, plan: fastPlan, uploaded }, mediaIndex) => {
    const plan = fastPlan ?? await host.prepareMediaUpload(conversationId, specs[mediaIndex]!, options.signal)
    validateUploadPlan(plan, kind, hashes, !uploaded)
    if (plan.highway && !uploaded) {
      await uploadHighway(plan.highway, item.source.stream({ signal: options.signal }), host.fetchImpl, {
        signal: options.signal,
        dispatcher,
        onProgress: (transferredBytes) => options.onProgress?.({ phase: 'upload', mediaIndex, transferredBytes, totalBytes: hashes.size }),
      })
    }
    if (!uploaded) await uploadAuxiliaries(host.fetchImpl, plan, thumbnail, options.signal, dispatcher)
    if (!plan.highway || uploaded) {
      await options.onProgress?.({ phase: 'upload', mediaIndex, transferredBytes: hashes.size, totalBytes: hashes.size })
    }
    return plan.prepared
  }))

  let mediaIndex = 0
  const wireParts: WireSendPart[] = parts.map((part) => part.type === 'text'
    ? { type: 'text', text: part.text, entities: part.entities }
    : { type: 'media', media: specs[mediaIndex]!, prepared: uploadedMedia[mediaIndex++] })
  const manifest = { conversationId, replyToId, replyToSequence, originRequestId, sticker, parts: wireParts }
  const response = await host.fetchImpl(`${host.endpoint}/messages`, {
    method: 'POST',
    headers: host.headers({ 'x-qqnt-manifest': encodeManifest(manifest) }),
    body: new Uint8Array(),
    signal: options.signal,
  })
  return parseSendResponse(response, true)
}

function validateUploadPlan(
  plan: QQMediaUploadPlan,
  kind: 'image' | 'video' | 'file',
  hashes: { size: number, md5: string },
  checkHighway: boolean,
): void {
  if (plan.prepared.kind !== kind) throw new Error('QQNT bridge returned the wrong prepared media kind')
  if (checkHighway && plan.highway
    && (plan.highway.fileSize !== hashes.size || plan.highway.fileMd5.toLowerCase() !== hashes.md5.toLowerCase())) {
    throw new Error('QQNT bridge returned mismatched Highway file metadata')
  }
}

async function uploadAuxiliaries(
  fetchImpl: typeof globalThis.fetch,
  plan: QQMediaUploadPlan,
  thumbnail: HashedVideoThumbnail | undefined,
  signal: AbortSignal | undefined,
  dispatcher: Dispatcher | undefined,
): Promise<void> {
  for (const auxiliary of plan.auxiliaryHighways ?? []) {
    const inline = auxiliary.bytes ? Buffer.from(auxiliary.bytes, 'base64url') : undefined
    const targetMd5 = auxiliary.highway.fileMd5.toLowerCase()
    const bytes = [thumbnail?.bytes, inline].find((candidate): candidate is Buffer =>
      Boolean(candidate && candidate.length === auxiliary.highway.fileSize && createHash('md5').update(candidate).digest('hex') === targetMd5))
    if (!bytes) throw new Error(`QQNT bridge returned no usable ${auxiliary.role} bytes`)
    await uploadHighway(auxiliary.highway, [bytes], fetchImpl, { signal, dispatcher })
  }
}

function outboundMediaKind(item: { kind: 'image' | 'file', name: string, mimeType?: string }): 'image' | 'video' | 'file' {
  if (item.kind === 'image') return 'image'
  if (item.mimeType?.toLowerCase().startsWith('video/')) return 'video'
  return /\.(?:asf|avi|m2ts|mkv|mod|mov|mp4|mts|rm|rmvb|ts|webm|wmv)$/i.test(item.name) ? 'video' : 'file'
}

function hashVideoThumbnail(value: GeneratedVideoThumbnail | undefined): HashedVideoThumbnail | undefined {
  if (!value) return
  const bytes = Buffer.from(value.bytes)
  if (!bytes.length || bytes.length > MAX_VIDEO_THUMBNAIL_BYTES) throw new Error('generated video thumbnail has an invalid size')
  if (!Number.isSafeInteger(value.width) || value.width <= 0 || !Number.isSafeInteger(value.height) || value.height <= 0) {
    throw new Error('generated video thumbnail has invalid dimensions')
  }
  return {
    bytes, size: bytes.length,
    md5: createHash('md5').update(bytes).digest('hex'),
    sha1: createHash('sha1').update(bytes).digest('hex'),
    width: value.width, height: value.height,
  }
}

function sendMediaSpec(
  item: { name: string, mimeType?: string, width?: number, height?: number, duration?: number },
  kind: 'image' | 'video' | 'file',
  hashes: IMMediaUploadHashes,
  thumbnail: HashedVideoThumbnail | undefined,
): WireUploadMedia {
  return {
    kind, name: item.name, mimeType: item.mimeType, size: hashes.size,
    md5: hashes.md5, sha1: hashes.sha1, sha1Checkpoints: hashes.sha1Checkpoints, file10MMd5: hashes.file10MMd5,
    width: item.width, height: item.height, duration: item.duration,
    ...(thumbnail ? { thumbnail: { size: thumbnail.size, md5: thumbnail.md5, sha1: thumbnail.sha1, width: thumbnail.width, height: thumbnail.height } } : {}),
  }
}

async function hashMediaSource(source: IMMediaSource, signal?: AbortSignal, cumulativeSha1 = false): Promise<IMMediaUploadHashes> {
  const md5 = createHash('md5')
  const sha1 = createHash('sha1')
  const first10M = createHash('md5')
  const sha1Checkpoints = cumulativeSha1 ? [] as string[] : undefined
  const sha1State = cumulativeSha1 ? new Sha1CompressionState() : undefined
  let size = 0
  let sha1Bytes = 0
  let first10MSize = 0
  for await (const chunk of source.stream({ signal })) {
    if (signal?.aborted) throw signal.reason ?? new Error('upload aborted')
    size += chunk.length
    md5.update(chunk)
    sha1.update(chunk)
    if (sha1Checkpoints && sha1State) {
      for (let offset = 0; offset < chunk.length;) {
        const length = Math.min(chunk.length - offset, SHA1_CHECKPOINT_BYTES - sha1Bytes)
        sha1State.update(chunk.subarray(offset, offset + length))
        offset += length
        sha1Bytes += length
        if (sha1Bytes === SHA1_CHECKPOINT_BYTES) {
          sha1Checkpoints.push(sha1State.stateLittleEndian().toString('hex'))
          sha1Bytes = 0
        }
      }
    }
    if (first10MSize < FIRST_10M_BYTES) {
      const accepted = chunk.subarray(0, Math.min(chunk.length, FIRST_10M_BYTES - first10MSize))
      first10M.update(accepted)
      first10MSize += accepted.length
    }
  }
  if (source.size !== undefined && size !== source.size) {
    throw new Error(`incomplete media source: expected ${source.size} bytes, streamed ${size}`)
  }
  const sha1Digest = sha1.digest('hex')
  // 最后一个分片固定为整文件 SHA-1 摘要；文件大小恰好是分片整数倍时覆盖最后一个中间状态。
  if (sha1Checkpoints && sha1Bytes > 0) sha1Checkpoints.push(sha1Digest)
  else if (sha1Checkpoints?.length) sha1Checkpoints[sha1Checkpoints.length - 1] = sha1Digest
  return {
    size, md5: md5.digest('hex'), sha1: sha1Digest,
    ...(sha1Checkpoints ? { sha1Checkpoints } : {}),
    file10MMd5: first10M.digest('hex'),
  }
}

function qqMediaOriginLocator(origin: IMMediaInput['origin']): QQMediaLocator | undefined {
  const value = origin?.locator
  if (!isPlainObject(value)) return
  if (typeof value.messageId !== 'string' || typeof value.elementId !== 'string'
    || (value.chatType !== 1 && value.chatType !== 2 && value.chatType !== 8 && value.chatType !== 134)
    || typeof value.peerUid !== 'string'
    || (value.kind !== 'image' && value.kind !== 'file' && value.kind !== 'voice')
    || typeof value.fileName !== 'string') return
  return value as unknown as QQMediaLocator
}

const fastUpload = (source: IMMediaSource) => (source as Partial<QQFastUploadSource>)[QQ_FAST_UPLOAD]
const encodeManifest = (manifest: unknown) => Buffer.from(JSON.stringify(manifest)).toString('base64url')
const toReadableStream = (source: AsyncIterable<Uint8Array>) =>
  (ReadableStream as unknown as { from<T>(src: AsyncIterable<T>): ReadableStream<T> }).from(source)

async function* abortCheckedStream(source: IMMediaSource, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  if (signal?.aborted) throw signal.reason ?? new Error('upload aborted')
  for await (const chunk of source.stream({ signal })) {
    if (signal?.aborted) throw signal.reason ?? new Error('upload aborted')
    yield chunk
  }
}

async function* framedSources(sources: readonly IMMediaSource[], signal?: AbortSignal): AsyncIterable<Uint8Array> {
  for (const source of sources) {
    for await (const chunk of source.stream({ signal })) {
      for (let offset = 0; offset < chunk.length; offset += SHA1_CHECKPOINT_BYTES) {
        const frame = chunk.subarray(offset, offset + SHA1_CHECKPOINT_BYTES)
        const header = Buffer.allocUnsafe(4)
        header.writeUInt32BE(frame.length)
        yield header
        yield frame
      }
    }
    yield new Uint8Array(4)
  }
}
