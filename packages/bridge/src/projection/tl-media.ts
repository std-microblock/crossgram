import type { tl } from '@mtcute/core'
import Long from 'long'
import type { CardThumbnailCache } from '../card-thumbnail.js'
export { storageFileType } from '../card-thumbnail.js'
import { isAnimatedImageMime } from '../message-search.js'
import type { IMMediaRow } from '../models.js'
import type { IMMedia, IMMediaKind, JsonValue } from '../platform.js'
import type { StagedMedia } from '../upload-manager.js'
import { exactArrayBuffer } from '../util/bytes.js'
import { decodeFileRef, encodeFileRef } from '../util/ids.js'

const TELEGRAM_DISPLAY_PHOTO_SIDE = 1280
const TELEGRAM_HIGH_QUALITY_PHOTO_SIDE = 2560
export const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024

// Telegram Desktop 遇到 date=0 的 document 会忽略所有属性并当成 0 字节普通文件处理，需固定为非零时间戳。
export const STICKER_DOCUMENT_DATE = 1_700_000_000

export type CardThumbnailFactory =
  | ((url: string | undefined, dcId: number, dimensions?: { width: number, height: number }) => tl.RawPhoto | undefined)
  | Pick<CardThumbnailCache, 'makePhoto'>

export function resolveCardThumbnail(
  resolver: CardThumbnailFactory | undefined,
  url: string | undefined,
  dcId: number,
  dimensions?: { width: number, height: number },
): tl.RawPhoto | undefined {
  if (!resolver) return undefined
  return typeof resolver === 'function' ? resolver(url, dcId, dimensions) : resolver.makePhoto(url, dcId, dimensions)
}

type MediaDimensionsSource = {
  width?: number | null
  height?: number | null
  preview?: { width: number, height: number } | null
}

type DocumentAttributeMedia = {
  kind?: IMMediaKind
  name?: string | null
  mimeType?: string | null
  width?: number | null
  height?: number | null
  duration?: number | null
  voice?: boolean | null
}

const nonZeroAccessHash = (id: Long): Long => (id.isZero() ? Long.ONE : id)
const clampSize32 = (value: number | null | undefined): number => Math.min(value ?? 0, 0x7fffffff)

function mediaDimensions(media: MediaDimensionsSource): { width: number, height: number } {
  if (media.width && media.height) return { width: media.width, height: media.height }
  if (media.preview) return { width: media.preview.width, height: media.preview.height }
  return { width: 1, height: 1 }
}

function buildPhoto(
  id: Long,
  fileReference: Uint8Array,
  date: number,
  dcId: number,
  sizes: tl.TypePhotoSize[],
): tl.RawPhoto {
  // 桌面端在 `access_hash` 为 0 时会禁用下载操作，需填充非零值。
  return { _: 'photo', id, accessHash: nonZeroAccessHash(id), fileReference, date, sizes, dcId }
}

function buildDocumentMedia(options: {
  id: Long
  fileReference: Uint8Array
  date: number
  dcId: number
  media: DocumentAttributeMedia
  dimensions: { width: number, height: number }
  size: number
  thumbs?: tl.TypePhotoSize[]
  includeVoiceFlag?: boolean
}): tl.RawMessageMediaDocument {
  const { id, fileReference, date, dcId, media, dimensions, size, thumbs, includeVoiceFlag } = options
  return {
    _: 'messageMediaDocument',
    voice: includeVoiceFlag && media.voice ? true : undefined,
    video: media.mimeType?.startsWith('video/') ? true : undefined,
    document: {
      _: 'document',
      id,
      accessHash: nonZeroAccessHash(id),
      fileReference,
      date,
      mimeType: media.mimeType ?? 'application/octet-stream',
      size,
      dcId,
      thumbs: thumbs?.length ? thumbs : undefined,
      attributes: documentAttributes(media, dimensions),
    },
  }
}

export function photoSizes(
  media: Pick<IMMediaRow, 'width' | 'height' | 'size' | 'preview' | 'strippedThumbnail'>,
): tl.TypePhotoSize[] {
  const dimensions = mediaDimensions(media)
  // 小图小于 720p 时预览图与原图尺寸相同；仅在尺寸不同时下发预览规格，避免客户端对账时把本地原图缓存误匹配到预览档位导致重新下载。
  const nativePreviewSize = projectedPhotoPreviewSize(media)
  const nativePreview = nativePreviewSize === undefined ? undefined : media.preview!
  const preview = nativePreview
    && (!(media.width && media.height)
      || nativePreview.width !== dimensions.width
      || nativePreview.height !== dimensions.height)
    ? nativePreview
    : undefined
  const sizes: tl.TypePhotoSize[] = []
  if (media.strippedThumbnail?.byteLength) {
    sizes.push({ _: 'photoStrippedSize', type: 'i', bytes: new Uint8Array(media.strippedThumbnail) })
  }
  if (preview) {
    const capped = cappedPhotoDimensions(preview.width, preview.height, TELEGRAM_DISPLAY_PHOTO_SIDE)
    sizes.push({ _: 'photoSize', type: 'm', w: capped.width, h: capped.height, size: clampSize32(nativePreviewSize) })
  }
  sizes.push(...originalPhotoSizes(dimensions, media.size, Boolean(preview)))
  return sizes
}

export function makeTlPhoto(media: IMMediaRow, timestamp: number, dcId = 1): tl.RawPhoto {
  return buildPhoto(Long.fromNumber(media.id), encodeFileRef('bridge-media', String(media.id)), timestamp, dcId, photoSizes(media))
}

export function makeTlMessageMedia(media: IMMediaRow, timestamp: number, dcId = 1): tl.TypeMessageMedia {
  if (media.kind === 'image' && !isAnimatedImageMime(media.mimeType) && !requiresImageDocument(media)) {
    return { _: 'messageMediaPhoto', photo: makeTlPhoto(media, timestamp, dcId) }
  }
  const preview = isDownloadablePreview(media.preview) ? media.preview : undefined
  const thumbs: tl.TypePhotoSize[] = []
  if (media.strippedThumbnail?.byteLength) {
    thumbs.push({ _: 'photoStrippedSize', type: 'i', bytes: new Uint8Array(media.strippedThumbnail) })
  }
  if (preview) {
    thumbs.push({ _: 'photoSize', type: 'm', w: preview.width, h: preview.height, size: clampSize32(preview.size) })
  }
  // 语音无客户端可直连的 URL，使用专用前缀让打补丁客户端跳过 `crossgram.getFileUrl` 直接走 `upload.getFile`。
  return buildDocumentMedia({
    id: Long.fromNumber(media.id),
    fileReference: encodeFileRef(media.voice ? 'bridge-voice-media' : 'bridge-media', String(media.id)),
    date: timestamp,
    dcId,
    media,
    dimensions: mediaDimensions(media),
    size: media.size ?? 0,
    thumbs,
    includeVoiceFlag: true,
  })
}

export function transientMediaRow(media: IMMedia, id: number, partIndex = 0): IMMediaRow {
  return {
    id,
    messageId: 0,
    ordinal: 0,
    partIndex,
    platformMediaId: media.id,
    kind: media.kind,
    name: media.name ?? null,
    mimeType: media.mimeType ?? null,
    size: media.size ?? null,
    width: media.width ?? null,
    height: media.height ?? null,
    duration: media.duration ?? null,
    voice: media.voice,
    preview: media.preview ? { ...media.preview, locator: media.preview.locator as JsonValue } : null,
    strippedThumbnail: media.strippedThumbnail ? exactArrayBuffer(media.strippedThumbnail) : null,
    locator: null,
  }
}

export function makeTlTransientMessageMedia(
  media: IMMedia,
  id: number,
  timestamp: number,
  dcId = 1,
): tl.TypeMessageMedia {
  return makeTlMessageMedia(transientMediaRow(media, id), timestamp, dcId)
}

export function makeStagedMessageMedia(staged: StagedMedia, dcId: number): tl.TypeMessageMedia {
  const id = Long.fromString(staged.upload.fileId)
  const fileReference = encodeFileRef('bridge-staged', staged.upload.fileId)
  const size = staged.media.size ?? staged.upload.source.size ?? 0
  const dimensions = mediaDimensions(staged.media)
  if (staged.media.kind === 'image' && !isAnimatedImageMime(staged.media.mimeType)) {
    return {
      _: 'messageMediaPhoto',
      photo: buildPhoto(id, fileReference, staged.timestamp, dcId, [{
        _: 'photoSize', type: 'x', w: dimensions.width, h: dimensions.height, size: clampSize32(size),
      }]),
    }
  }
  return buildDocumentMedia({ id, fileReference, date: staged.timestamp, dcId, media: staged.media, dimensions, size })
}

export function documentAttributes(
  media: DocumentAttributeMedia,
  dimensions?: { width: number, height: number },
): tl.TypeDocumentAttribute[] {
  const dims = dimensions ?? mediaDimensions(media)
  const attributes: tl.TypeDocumentAttribute[] = [
    { _: 'documentAttributeFilename', fileName: media.name ?? 'file' },
  ]
  if ((media.kind === 'image' || isAnimatedImageMime(media.mimeType)) && dims.width > 0 && dims.height > 0) {
    attributes.push({ _: 'documentAttributeImageSize', w: dims.width, h: dims.height })
  }
  if (media.voice) {
    attributes.push({ _: 'documentAttributeAudio', voice: true, duration: media.duration ?? 0 })
  } else if (media.mimeType?.startsWith('audio/')) {
    attributes.push({ _: 'documentAttributeAudio', duration: media.duration ?? 0 })
  } else if (media.mimeType?.startsWith('video/')) {
    attributes.push({
      _: 'documentAttributeVideo',
      nosound: media.mimeType === 'video/webm' ? true : undefined,
      supportsStreaming: true,
      duration: media.duration ?? 0,
      w: dims.width,
      h: dims.height,
    })
  }
  return attributes
}

/** 超过 10 MiB 的静态图片按文件（`document`）下发。 */
function requiresImageDocument(media: Pick<IMMediaRow, 'kind' | 'mimeType' | 'size'>): boolean {
  return media.kind === 'image' && !isAnimatedImageMime(media.mimeType)
    && Number.isSafeInteger(media.size) && media.size! > TELEGRAM_PHOTO_MAX_BYTES
}

export function originalPhotoSizes(
  dimensions: { width: number, height: number },
  byteSize: number | null | undefined,
  hasNativePreview = false,
): tl.RawPhotoSize[] {
  const size = clampSize32(byteSize)
  const maxSide = Math.max(dimensions.width, dimensions.height)
  if (maxSide <= TELEGRAM_DISPLAY_PHOTO_SIDE) {
    return [{ _: 'photoSize', type: 'x', w: dimensions.width, h: dimensions.height, size }]
  }
  if (hasNativePreview && maxSide <= TELEGRAM_HIGH_QUALITY_PHOTO_SIDE) {
    return [{ _: 'photoSize', type: 'y', w: dimensions.width, h: dimensions.height, size }]
  }
  // Android 选取边长不超过 1280 的最大规格展示；若无原生预览且原图超尺寸，需额外提供指向同一原图字节的 `y` 档位避免停留在模糊微缩图。
  const limit = hasNativePreview ? TELEGRAM_HIGH_QUALITY_PHOTO_SIDE : TELEGRAM_DISPLAY_PHOTO_SIDE
  const capped = cappedPhotoDimensions(dimensions.width, dimensions.height, limit)
  return [
    { _: 'photoSize', type: 'y', w: capped.width, h: capped.height, size },
    { _: 'photoSize', type: 'w', w: dimensions.width, h: dimensions.height, size },
  ]
}

export function thumbnailPhotoSizes(dimensions?: { width: number, height: number }): tl.RawPhotoSize[] {
  const width = dimensions && Number.isSafeInteger(dimensions.width) && dimensions.width > 0 ? dimensions.width : 320
  const height = dimensions && Number.isSafeInteger(dimensions.height) && dimensions.height > 0 ? dimensions.height : 180
  return originalPhotoSizes({ width, height }, 0, false)
}

export function cappedPhotoDimensions(
  width: number,
  height: number,
  limit: number,
): { width: number, height: number } {
  const maxSide = Math.max(width, height)
  if (maxSide <= limit) return { width, height }
  const scale = limit / maxSide
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

export function previewMedia(media: IMMedia<any>): IMMedia<any> {
  const preview = media.preview!
  return {
    id: `${media.id}:preview`, kind: 'image', mimeType: preview.mimeType,
    size: preview.size, width: preview.width, height: preview.height, locator: preview.locator,
  }
}

export function shouldServeMediaPreview(
  location: tl.RawInputDocumentFileLocation | tl.RawInputPhotoFileLocation,
  media: IMMedia<any>,
): boolean {
  if (location.thumbSize !== 'm') return false
  return location._ === 'inputPhotoFileLocation'
    ? projectedPhotoPreviewSize(media) !== undefined
    : isDownloadablePreview(media.preview)
}

/**
 * `m` 档位声明的字节数必须是 `getFile` 真实会发出的字节数，否则客户端拿到短响应后会把半截文件写入缓存。
 * 预览大小未知（`<= 0`）时不下发 `m` 档位，回退到 `i` 微缩图 + 原图档位。
 */
function projectedPhotoPreviewSize(media: {
  preview?: { size: number, width: number, height: number } | null
}): number | undefined {
  const preview = media.preview
  if (!preview || !Number.isSafeInteger(preview.width) || preview.width <= 0
    || !Number.isSafeInteger(preview.height) || preview.height <= 0) return
  if (Number.isSafeInteger(preview.size) && preview.size > 0) return preview.size
}

function isDownloadablePreview<T extends { size: number }>(preview: T | null | undefined): preview is T {
  return Boolean(preview && Number.isSafeInteger(preview.size) && preview.size > 0)
}

export function decodeBridgeMediaReference(bytes: Uint8Array): number | undefined {
  const raw = decodeFileRef(bytes, 'bridge-media')
  if (!raw || !/^[1-9]\d*$/.test(raw)) return
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : undefined
}

export function isBridgeStickerReference(bytes: Uint8Array): boolean {
  return decodeFileRef(bytes, 'bridge-sticker') !== undefined
}

export function isBridgeReactionReference(bytes: Uint8Array, documentId: number): boolean {
  return decodeFileRef(bytes, `bridge-reaction-resource:${documentId}`) !== undefined
}

export function inferImageMime(name: string): string {
  const extension = name.toLowerCase().split('.').pop()
  if (extension === 'png') return 'image/png'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  return 'image/jpeg'
}
