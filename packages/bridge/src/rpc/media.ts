import type { tl } from '@mtcute/core'
import type Long from 'long'
import { RpcError } from '@mtproto-relay/mtproto'
import { probeImageDimensions } from '../image-dimensions.js'
import { isAnimatedImageMime } from '../message-search.js'
import { toUser } from '../message-store.js'
import { IMMediaUnavailableError, type IMDirectDownload, type IMMedia, type IMMediaInput, type IMMediaUploadProbe } from '../platform.js'
import {
  decodeBridgeMediaReference, inferImageMime, isBridgeReactionReference, isBridgeStickerReference,
  makeStagedMessageMedia, previewMedia, shouldServeMediaPreview, storageFileType,
} from '../projection/tl-media.js'
import type { RichMediaReference } from '../projection/tl-rich.js'
import type { IMStickerSendPlan } from '../sticker-provider.js'
import type { StagedMedia, UploadedFile } from '../upload-manager.js'
import { unixNow } from '../util/async.js'
import { bytesToHex, readStreamRange } from '../util/bytes.js'
import { stableId } from '../util/ids.js'
import { formatError } from '../util/json.js'
import { isHttpUrl } from '../util/net.js'
import { inputPeerId, toBool, type RpcState } from './state.js'

export interface PrepareMediaUploadRequest {
  peer: tl.TypeInputPeer, fileId: Long, name: string, size: Long, kind: string, mimeType: string
  md5: Uint8Array, sha1: Uint8Array, file10mMd5: Uint8Array, width: number, height: number, duration: number
}
export interface PrepareMediaUploadV2Request extends PrepareMediaUploadRequest { sha1Checkpoints: Uint8Array }
export interface PrepareMediaUploadV3Request extends PrepareMediaUploadV2Request {
  thumbnail: Uint8Array, thumbnailWidth: number, thumbnailHeight: number
}
export interface ResolvedMediaUpload { media: IMMediaInput, upload: UploadedFile }
export interface ResolvedStickerInput { sticker: IMStickerSendPlan, providerId: string, stickerId: string }

const uploadFile = (bytes: Uint8Array, type: tl.storage.TypeFileType = { _: 'storage.fileUnknown' }, mtime = unixNow()): tl.upload.RawFile =>
  ({ _: 'upload.file', type, mtime, bytes })

const requireUploads = (state: RpcState) => {
  if (!state.uploads) throw new RpcError(400, 'MEDIA_UPLOAD_UNAVAILABLE')
  return state.uploads
}

const safeOffset = (value: unknown): number => {
  const offset = typeof value === 'number' ? value
    : value && typeof value === 'object' && 'toNumber' in value ? (value as { toNumber(): number }).toNumber() : Number(value)
  if (!Number.isSafeInteger(offset)) throw new RpcError(400, 'OFFSET_INVALID')
  return offset
}

const validRefId = (ref: { id: Long, accessHash: Long }): number | undefined => {
  const id = ref.id.toNumber()
  return Number.isSafeInteger(id) && id > 0 && ref.accessHash.equals(ref.id) ? id : undefined
}

export function inputMediaForRef(ref: RichMediaReference): tl.TypeInputMedia {
  if (!ref.input) throw new RpcError(400, 'MEDIA_INVALID')
  return ref.kind === 'photo'
    ? { _: 'inputMediaPhoto', id: ref.input as tl.TypeInputPhoto }
    : { _: 'inputMediaDocument', id: ref.input as tl.TypeInputDocument }
}

export async function uploadMedia(state: RpcState, req: tl.messages.RawUploadMediaRequest): Promise<tl.TypeMessageMedia> {
  const uploads = requireUploads(state)
  const startedAt = performance.now()
  await state.hydratePeers()
  const hydrateMs = performance.now() - startedAt
  state.resolvePeer(req.peer)
  const resolveAt = performance.now()
  const staged: StagedMedia = { ...await resolveUploadedMedia(state, req.media), timestamp: unixNow(), updatedAt: Date.now() }
  uploads.stage(staged)
  const result = makeStagedMessageMedia(staged, state.dcId)
  state.traceSlowMediaRpc('uploadMedia', { hydrateMs, resolveMs: performance.now() - resolveAt, totalMs: performance.now() - startedAt })
  return result
}

export const prepareMediaUpload = (state: RpcState, req: PrepareMediaUploadRequest): Promise<tl.TlObject> =>
  prepareMediaUploadV2(state, { ...req, sha1Checkpoints: new Uint8Array() })
export const prepareMediaUploadV2 = (state: RpcState, req: PrepareMediaUploadV2Request): Promise<tl.TlObject> =>
  prepareMediaUploadV3(state, { ...req, thumbnail: new Uint8Array(), thumbnailWidth: 0, thumbnailHeight: 0 })

export async function prepareMediaUploadV3(state: RpcState, req: PrepareMediaUploadV3Request): Promise<tl.TlObject> {
  if (!state.uploads || (!state.platform.prepareMediaUpload && !state.systemPeers)) return toBool(false)
  const fileId = req.fileId.toString(), size = req.size.toNumber()
  const kind = req.kind === 'image' ? 'image' : req.kind === 'file' || req.kind === 'video' ? 'file' : undefined
  const hasThumb = req.thumbnail.length > 0
  if (!fileId || !Number.isSafeInteger(size) || size <= 0 || !req.name || !kind
    || req.md5.length !== 16 || req.sha1.length !== 20 || req.file10mMd5.length !== 16 || req.sha1Checkpoints.length % 20 !== 0
    || hasThumb !== (req.thumbnailWidth > 0 && req.thumbnailHeight > 0)
    || (hasThumb && (req.kind !== 'video' || req.thumbnail.length > 1024 * 1024))) return toBool(false)
  const sha1Checkpoints = Array.from({ length: req.sha1Checkpoints.length / 20 }, (_, i) => bytesToHex(req.sha1Checkpoints.subarray(i * 20, i * 20 + 20)))
  if ((req.kind === 'video' || req.mimeType.toLowerCase().startsWith('video/')) && sha1Checkpoints.length !== Math.ceil(size / (1024 * 1024))) return toBool(false)
  await state.hydratePeers()
  const conversationId = state.resolveMessageTarget(req.peer)
  state.assertWritableConversation(conversationId)
  const systemPeer = await state.systemPeers?.resolve(state.session, conversationId)
  if (systemPeer ? !systemPeer.provider.prepareMediaUpload : !state.platform.prepareMediaUpload) return toBool(false)
  const hashes = { size, md5: bytesToHex(req.md5), sha1: bytesToHex(req.sha1), ...(sha1Checkpoints.length ? { sha1Checkpoints } : {}), file10MMd5: bytesToHex(req.file10mMd5) }
  const probe: IMMediaUploadProbe = {
    kind, name: req.name, mimeType: req.mimeType || undefined, size, hashes,
    width: req.width > 0 ? req.width : undefined, height: req.height > 0 ? req.height : undefined, duration: req.duration > 0 ? req.duration : undefined,
    thumbnail: hasThumb ? { bytes: req.thumbnail.slice(), width: req.thumbnailWidth, height: req.thumbnailHeight } : undefined,
  }
  const preparation = await Promise.resolve(systemPeer
    ? systemPeer.provider.prepareMediaUpload!(state.session, systemPeer.peer, probe, state.systemPeers!)
    : state.platform.prepareMediaUpload!(state.session, { id: conversationId }, probe)).catch(() => undefined)
  if (!preparation) return toBool(false)
  return toBool((await state.uploads.prepare(state.sid, fileId, hashes, preparation).catch(() => undefined)) === 'ready')
}

export async function getFile(state: RpcState, req: tl.upload.RawGetFileRequest): Promise<tl.upload.TypeFile> {
  const offset = safeOffset(req.offset)
  if (offset < 0 || req.limit <= 0) throw new RpcError(400, 'OFFSET_INVALID')
  const loc = req.location
  if (loc._ === 'inputStickerSetThumb') {
    const bytes = await state.stickers?.getSetThumb(loc.stickerset, offset, req.limit)
    if (!bytes) throw new RpcError(400, 'LOCATION_INVALID')
    return uploadFile(bytes, { _: 'storage.fileWebp' })
  }
  if (loc._ === 'inputPeerPhotoFileLocation') {
    const media = await resolveAvatarMedia(state, loc.peer, loc.photoId) ?? state.index.avatarMedia.get(loc.photoId.toString())
    if (!media || !state.platform.downloadMedia) throw new RpcError(400, 'LOCATION_INVALID')
    return uploadFile(await downloadMediaRange(state, media, offset, req.limit))
  }
  if (loc._ !== 'inputDocumentFileLocation' && loc._ !== 'inputPhotoFileLocation') throw new RpcError(400, 'LOCATION_INVALID')
  if (loc._ === 'inputPhotoFileLocation') {
    const thumb = await state.cardThumbnails.getFile(loc, offset, req.limit) ?? await state.options.linkPreviews?.getPhotoFile(loc, offset, req.limit)
    if (thumb) return uploadFile(thumb.bytes, storageFileType(thumb.mimeType))
    if (isBridgeStickerReference(loc.fileReference)) {
      const sticker = await state.stickers?.getFileAsset(loc.id.toNumber(), offset, req.limit, loc.fileReference)
      if (sticker) return uploadFile(sticker.bytes, storageFileType(sticker.mimeType))
    }
  } else {
    const official = await state.options.resources?.getFile(loc.id)
    if (official) return uploadFile(official.bytes.subarray(offset, offset + req.limit), { _: official.mimeType === 'application/x-tgsticker' ? 'storage.fileUnknown' : 'storage.fileWebp' })
    const reaction = await state.reactions?.getFile(loc.id.toNumber(), offset, req.limit)
    if (reaction) return uploadFile(reaction.bytes, { _: reaction.mimeType === 'image/webp' ? 'storage.fileWebp' : 'storage.fileUnknown' })
    const sticker = await state.stickers?.getFile(loc.id.toNumber(), offset, req.limit, loc.fileReference, loc.thumbSize)
    if (sticker) return uploadFile(sticker, { _: loc.thumbSize ? 'storage.fileWebp' : 'storage.fileUnknown' })
  }
  const transient = state.options.messageProjection?.resolveMedia(state.session, loc.id.toNumber())
  if (transient && state.platform.downloadMedia) return serveMedia(state, loc, transient.media, transient.timestamp, offset, req.limit)
  if (!state.uploads || !state.platform.downloadMedia) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
  const staged = state.uploads.getStaged(state.sid, loc.id.toString())
  if (staged) return uploadFile(await readStreamRange(staged.media.source.stream(), offset, req.limit), { _: 'storage.fileUnknown' }, staged.timestamp)
  const stored = await state.store.getMedia(state.sid, loc.id.toNumber())
  if (!stored) throw new RpcError(400, 'FILE_ID_INVALID')
  return serveMedia(state, loc, stored.media, stored.timestamp, offset, req.limit)
}

async function serveMedia(
  state: RpcState, loc: tl.RawInputDocumentFileLocation | tl.RawInputPhotoFileLocation, source: IMMedia<any>, mtime: number, offset: number, limit: number,
): Promise<tl.upload.RawFile> {
  const media = shouldServeMediaPreview(loc, source) ? previewMedia(source) : source
  if (!media.locator) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
  return uploadFile(await downloadMediaRange(state, media, offset, limit), storageFileType(media.mimeType ?? 'application/octet-stream'), mtime)
}

export async function getFileUrl(state: RpcState, loc: tl.TypeInputFileLocation): Promise<tl.RawDataJSON> {
  if (loc._ !== 'inputDocumentFileLocation' && loc._ !== 'inputPhotoFileLocation') throw new RpcError(400, 'LOCATION_INVALID')
  const mediaId = validRefId(loc)
  if (!mediaId) throw new RpcError(400, 'FILE_REFERENCE_INVALID')
  if (loc._ === 'inputDocumentFileLocation' && !loc.thumbSize) {
    const isReaction = isBridgeReactionReference(loc.fileReference, mediaId)
    if (isReaction || isBridgeStickerReference(loc.fileReference)) {
      const asset = await (isReaction ? state.reactions?.getFileUrl(mediaId) : state.stickers?.getFileUrl(mediaId, loc.fileReference))?.catch(() => undefined)
      if (!asset) throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
      return directDownloadJSON(asset)
    }
  }
  if (loc._ === 'inputPhotoFileLocation' && isBridgeStickerReference(loc.fileReference)) {
    const asset = await state.stickers?.getFileUrl(mediaId, loc.fileReference)?.catch(() => undefined)
    if (!asset) throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
    return directDownloadJSON(asset)
  }
  if (decodeBridgeMediaReference(loc.fileReference) !== mediaId) throw new RpcError(400, 'FILE_REFERENCE_INVALID')
  if (!state.platform.resolveMediaUrl) throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
  const entry = state.options.messageProjection?.resolveMedia(state.session, mediaId) ?? await state.store.getMedia(state.sid, mediaId)
  if (!entry) throw new RpcError(400, 'FILE_ID_INVALID')
  const media = shouldServeMediaPreview(loc, entry.media) ? previewMedia(entry.media) : entry.media
  return directDownloadJSON(await state.platform.resolveMediaUrl(state.session, media).catch(() => { throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE') }))
}

export async function resolveUploadedMedia(state: RpcState, media: tl.TypeInputMedia): Promise<ResolvedMediaUpload> {
  const uploads = requireUploads(state)
  if (media._ !== 'inputMediaUploadedPhoto' && media._ !== 'inputMediaUploadedDocument') throw new RpcError(400, 'MEDIA_INVALID')
  const { file } = media
  if (file._ !== 'inputFile' && file._ !== 'inputFileBig') throw new RpcError(400, 'FILE_ID_INVALID')
  const isDoc = media._ === 'inputMediaUploadedDocument', attrs = isDoc ? media.attributes : []
  // 客户端发送的 GIF/APNG 动图以 document+documentAttributeAnimated 到达，按 image 投影避免退化成普通附件。
  const kind = !isDoc || (isAnimatedImageMime(media.mimeType) && attrs.some((a) => a._ === 'documentAttributeAnimated')) ? 'image' : 'file'
  const fileAttr = attrs.find((a): a is tl.RawDocumentAttributeFilename => a._ === 'documentAttributeFilename')
  const videoAttr = attrs.find((a): a is tl.RawDocumentAttributeVideo => a._ === 'documentAttributeVideo')
  const audioAttr = attrs.find((a): a is tl.RawDocumentAttributeAudio => a._ === 'documentAttributeAudio')
  const name = fileAttr?.fileName ?? file.name, mimeType = isDoc ? media.mimeType : inferImageMime(file.name), duration = videoAttr?.duration ?? audioAttr?.duration
  const staged = uploads.getStaged(state.sid, file.id.toString())
  if (staged) {
    staged.media = {
      ...staged.media, kind, name, mimeType,
      width: staged.media.width ?? videoAttr?.w, height: staged.media.height ?? videoAttr?.h,
      duration: staged.media.duration ?? duration, voice: audioAttr ? audioAttr.voice : staged.media.voice,
    }
    return staged
  }
  const upload = await uploads.open(state.sid, file.id.toString(), file.parts).catch((error) => { throw new RpcError(400, `FILE_PARTS_INVALID: ${formatError(error)}`) })
  const detected = kind === 'image' ? await probeImageDimensions(upload.source) : undefined
  return { media: { kind, name, mimeType, size: upload.source.size, width: detected?.width ?? videoAttr?.w, height: detected?.height ?? videoAttr?.h, duration, voice: audioAttr?.voice, source: upload.source }, upload }
}

export async function resolveSendMedia(state: RpcState, media: tl.TypeInputMedia): Promise<ResolvedMediaUpload | ResolvedStickerInput> {
  if (media._ === 'inputMediaUploadedPhoto' || media._ === 'inputMediaUploadedDocument') return resolveUploadedMedia(state, media)
  const uploads = requireUploads(state)
  if ((media._ !== 'inputMediaPhoto' && media._ !== 'inputMediaDocument') || (media.id._ !== 'inputPhoto' && media.id._ !== 'inputDocument')) {
    throw new RpcError(400, 'MEDIA_INVALID')
  }
  if (media._ === 'inputMediaDocument' && media.id._ === 'inputDocument') {
    const sticker = await state.stickers?.resolveSend(media.id)
    if (sticker) return { sticker: sticker.plan, providerId: sticker.providerId, stickerId: sticker.stickerId }
  }
  if (media._ === 'inputMediaPhoto' && media.id._ === 'inputPhoto' && isBridgeStickerReference(media.id.fileReference)) {
    const sticker = await state.stickers?.resolveSend({
      _: 'inputDocument', id: media.id.id, accessHash: media.id.accessHash, fileReference: media.id.fileReference,
    })
    if (sticker) return { sticker: sticker.plan, providerId: sticker.providerId, stickerId: sticker.stickerId }
  }
  const nativeId = validRefId(media.id)
  if (nativeId && decodeBridgeMediaReference(media.id.fileReference) === nativeId) {
    const stored = await state.store.getMedia(state.sid, nativeId)
    if (stored) {
      const resolved = mediaInputFromOrigin(state, stored.media)
      return { media: resolved, upload: { platformSessionId: state.sid, fileId: String(nativeId), source: resolved.source, native: true, cleanup: async () => {} } }
    }
  }
  const staged = uploads.getStaged(state.sid, media.id.id.toString())
  if (!staged) throw new RpcError(400, 'MEDIA_INVALID')
  return staged
}

export function mediaInputFromOrigin(state: RpcState, media: IMMedia<any>): IMMediaInput {
  const { id: _id, locator: _locator, ...metadata } = media
  const { platform, session } = state
  return {
    ...metadata, origin: media,
    source: {
      size: media.size,
      async *stream(options = {}) {
        if (!platform.downloadMedia) throw new Error('source platform media download is unavailable')
        yield* platform.downloadMedia(session, media, { signal: options.signal })
      },
    },
  }
}

async function resolveAvatarMedia(state: RpcState, peer: tl.TypeInputPeer, photoId: Long): Promise<IMMedia<any> | undefined> {
  await state.hydratePeers()
  let media: IMMedia<any> | undefined
  if (peer._ === 'inputPeerSelf') {
    media = (await state.platform.getUser?.(state.session, state.session.userId))?.avatar
  } else if (peer._ === 'inputPeerUser') {
    const userId = await state.resolveUserByTlId(peer.userId)
    if (userId) {
      const upstream = await state.platform.getUser?.(state.session, userId)
      const stored = upstream ? undefined : await state.store.getUser(state.pid, userId)
      media = upstream?.avatar ?? (stored ? toUser(stored).avatar : undefined)
    }
  } else if (peer._ === 'inputPeerChat' || peer._ === 'inputPeerChannel') {
    const cid = state.index.tlToPeer.get(inputPeerId(peer))
    if (cid) media = state.conversation(cid).avatar ?? (state.platform.getConversation ? (await state.backfillConversation(cid).catch(() => undefined))?.avatar : undefined)
  }
  if (!media || stableId(`avatar:${media.id}`) !== photoId.toNumber()) return
  state.index.avatarMedia.set(photoId.toString(), media)
  return media
}

export async function downloadMediaRange(state: RpcState, media: IMMedia<any>, offset: number, limit: number): Promise<Uint8Array> {
  if (!state.platform.downloadMedia) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
  const stream = state.platform.downloadMedia(state.session, media, { offset, limit, onProgress: (p) => state.options.onTransferProgress?.(state.session, p) })
  try { return await readStreamRange(stream, 0, limit) } catch (error) {
    // 上游字节已永久失效且 file_reference 恒定，返回 MEDIA_EMPTY 让客户端停止重复刷新重试。
    if (error instanceof IMMediaUnavailableError) throw new RpcError(400, 'MEDIA_EMPTY')
    throw error
  }
}

function directDownloadJSON(resolved: IMDirectDownload | undefined): tl.RawDataJSON {
  if (!resolved || !isHttpUrl(resolved.url) || !Number.isFinite(resolved.expiresAt) || resolved.expiresAt <= Date.now()) {
    throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
  }
  return { _: 'dataJSON', data: JSON.stringify({ url: resolved.url, expiresAt: Math.trunc(resolved.expiresAt), supportsRange: resolved.supportsRange }) }
}
