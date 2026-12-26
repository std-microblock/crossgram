import type { tl } from '@mtcute/core'
import Long from 'long'
import { createHash } from 'node:crypto'
import type { LinkPreviewService } from '../link-preview.js'
import { withAutoLinkEntities } from '../message-entities.js'
import type { ProjectedMessage } from '../message-store.js'
import type { IMMediaRow, TlMessagePartRow } from '../models.js'
import {
  cardUrl, isArticleMessage, messagePartText, messageText, serviceActionMembers,
  type IMConversation, type IMConversationPermissions, type IMInlineKeyboard, type IMMessage,
  type IMMessageCard, type IMMessageServiceAction, type IMPlatform, type IMProjectableMessage,
  type IMReactionContext, type IMReactionDefinition, type IMTextEntity, type PlatformSession,
} from '../platform.js'
import type { IMSticker } from '../sticker-provider.js'
import { clampInt } from '../util/async.js'
import { peerTlSeed, stableId } from '../util/ids.js'
import type {
  MessageProjectionDraft, MessageProjectionInput, MessageProjectionPipeline,
  MessageProjectionPlan, MessageProjectionResult,
} from './pipeline.js'
import {
  makeTlMessageMedia, originalPhotoSizes, resolveCardThumbnail, TELEGRAM_PHOTO_MAX_BYTES,
  type CardThumbnailFactory,
} from './tl-media.js'
import { makeTlArticleMedia, makeTlMarkdownArticle } from './tl-rich.js'

export interface MapImEntitiesOptions {
  base?: number
  ordinal?: number
  userId: (platformUserId: string) => number
  customEmojiId?: (definition: IMReactionDefinition) => number | undefined
}

export interface ProjectTlMessageOptions {
  platformSessionId?: string
  conversation?: IMConversation
  source: IMProjectableMessage
  tlId: number
  ordinal: number
  groupedId?: string
  fromId: tl.TypePeer
  peerId?: tl.TypePeer
  media?: tl.TypeMessageMedia
  richMessage?: tl.RawRichMessage
  entities?: tl.TypeMessageEntity[]
  reactions?: tl.RawMessageReactions
  recalled?: boolean
  recalledVisible?: boolean
  replyToTlId?: number
  topicId?: number
  mentioned?: boolean
  unreadMention?: boolean
  userId?: (platformUserId: string) => number | undefined
}

type FromSource<T> = T | ((source: IMProjectableMessage) => T)

const evalSource = <T>(value: FromSource<T>, source: IMProjectableMessage): T =>
  typeof value === 'function' ? (value as (source: IMProjectableMessage) => T)(source) : value

export interface ProjectMessagePartOptions {
  pipeline?: MessageProjectionPipeline
  mode: MessageProjectionInput['mode']
  platform: IMPlatform
  session: PlatformSession
  target: MessageProjectionInput['target']
  source: IMProjectableMessage
  tlMessageId: number
  ordinal: number
  storedMessageId?: number
  dcId?: number
  conversation?: IMConversation
  peerId?: tl.TypePeer
  fromId: FromSource<tl.TypePeer>
  groupedId?: string
  topicId?: number
  media?: IMMediaRow
  mediaRows?: readonly IMMediaRow[]
  resolveMedia?: (source: IMProjectableMessage) => IMMediaRow | undefined
  resolveMediaRows?: (source: IMProjectableMessage) => readonly IMMediaRow[]
  prepareSource?: (source: IMProjectableMessage) => void | Promise<void>
  userId: (platformUserId: string) => number
  serviceUserId?: (platformUserId: string) => number | undefined
  customEmojiId?: (definition: IMReactionDefinition) => number | undefined
  makeStickerMedia?: (sticker: IMSticker) => tl.TypeMessageMedia | undefined
  makeThumbnail?: CardThumbnailFactory
  linkPreviews?: Pick<LinkPreviewService, 'previewFor'>
  onLinkPreviewReady?: (source: IMProjectableMessage) => void
  reactions?: (source: IMProjectableMessage) => tl.RawMessageReactions | undefined
  replyToTlId?: FromSource<number | undefined>
  mentioned?: boolean | ((source: IMProjectableMessage, replyToTlId: number | undefined) => boolean)
  unreadMention?: boolean
  recalled?: FromSource<boolean | undefined>
  recalledVisible?: FromSource<boolean | undefined>
}

export type HistoryWindow = Partial<tl.messages.RawGetHistoryRequest>
  & Pick<tl.messages.RawGetHistoryRequest, 'limit'>

export interface BuildMessageReactionsOptions {
  context: IMReactionContext | undefined
  timestamp: number
  toReaction: (definition: IMReactionDefinition) => tl.TypeReaction
  resolveUserId?: (platformUserId: string) => number | undefined
  canSeeList?: boolean
  selfUserId?: string
  omitEmptyRecent?: boolean
}

export function defaultProjectionPlan(source: IMProjectableMessage): MessageProjectionPlan {
  const media = source.content.parts.flatMap((part, index) => part.type === 'media'
    ? [{ index, kind: part.media.kind }]
    : [])
  const article = isArticleMessage(source)
  return {
    parts: article
      ? [{ mediaPartIndex: media[0]?.index }]
      : media.length
        ? media.map((item) => ({ mediaPartIndex: item.index }))
        : [{}],
    grouped: !article && media.length > 1 && new Set(media.map((item) => item.kind)).size === 1,
  }
}

const SIMPLE_ENTITY_MAP: Partial<Record<
  IMTextEntity['type'],
  'messageEntityBold' | 'messageEntityItalic' | 'messageEntityUnderline'
  | 'messageEntityStrike' | 'messageEntityCode' | 'messageEntityBlockquote'
>> = {
  bold: 'messageEntityBold',
  italic: 'messageEntityItalic',
  underline: 'messageEntityUnderline',
  strikethrough: 'messageEntityStrike',
  code: 'messageEntityCode',
  blockquote: 'messageEntityBlockquote',
}

/**
 * 将 `IMTextEntity` 映射为 Telegram 实体。
 * `IMTextEntity.offset` / `length` 按 UTF-16 码元定义，与 JS 字符串下标及 Telegram 协议一致，直接使用即可。
 */
export function mapImEntitiesToTl(
  text: string,
  entities: readonly IMTextEntity[] | undefined,
  options: MapImEntitiesOptions,
): tl.TypeMessageEntity[] {
  if ((options.ordinal !== undefined && options.ordinal !== 0) || !entities?.length) return []
  const base = options.base ?? 0
  const output: tl.TypeMessageEntity[] = []
  for (const entity of entities) {
    if (entity.offset < 0 || entity.length <= 0 || entity.offset + entity.length > text.length) continue
    const offset = base + entity.offset
    const length = entity.length
    const simple = SIMPLE_ENTITY_MAP[entity.type]
    if (simple) {
      output.push({ _: simple, offset, length })
    } else if (entity.type === 'mention') {
      output.push({ _: 'messageEntityMentionName', offset, length, userId: options.userId(entity.userId) })
    } else if (entity.type === 'text-link') {
      output.push({ _: 'messageEntityTextUrl', offset, length, url: entity.url })
    } else if (entity.type === 'pre') {
      output.push({ _: 'messageEntityPre', offset, length, language: entity.language ?? '' })
    } else if (entity.type === 'custom-emoji' && entity.definition.presentation.type === 'custom') {
      const documentId = options.customEmojiId?.(entity.definition)
      if (documentId !== undefined) {
        output.push({ _: 'messageEntityCustomEmoji', offset, length, documentId: Long.fromNumber(documentId) })
      }
    }
  }
  return output
}

export function projectMessageEntities(
  source: IMProjectableMessage,
  options: MapImEntitiesOptions,
): tl.TypeMessageEntity[] | undefined {
  if (options.ordinal !== undefined && options.ordinal !== 0) return undefined
  const output: tl.TypeMessageEntity[] = []
  const rendered = source.content.parts.flatMap((part) => {
    const text = messagePartText(part)
    return text ? [{ part, text }] : []
  })
  let base = 0
  for (const [index, { part, text }] of rendered.entries()) {
    if (part.type === 'text') output.push(...mapImEntitiesToTl(text, part.entities, { ...options, base }))
    else if (part.type === 'card') {
      const url = cardUrl(part.card)
      if (url) output.push({ _: 'messageEntityTextUrl', offset: base, length: text.length, url })
    }
    base += text.length + (index + 1 < rendered.length ? 1 : 0)
  }
  return output.length ? output : undefined
}

export async function projectMessagePart(options: ProjectMessagePartOptions): Promise<MessageProjectionResult> {
  const dcId = options.dcId ?? 1
  const draft: MessageProjectionDraft = { source: options.source, chats: [] }
  const fallback = async (): Promise<MessageProjectionResult> => {
    const source = draft.source
    if (options.prepareSource) await options.prepareSource(source)
    const richMessage = draft.richMessage
      ?? (isArticleMessage(source)
        ? makeTlArticleMedia(
            source,
            options.resolveMediaRows ? options.resolveMediaRows(source) : (options.mediaRows ?? []),
            dcId,
            { userId: options.userId, customEmojiId: options.customEmojiId },
          )
        : undefined)
      ?? makeTlMarkdownArticle(source, dcId, options.makeThumbnail)

    let media = draft.media
    if (!richMessage && !media) {
      const row = options.resolveMedia ? options.resolveMedia(source) : options.media
      if (row) {
        media = makeTlMessageMedia(row, source.timestamp, dcId)
      } else {
        const sticker = source.content.parts.find((part) => part.type === 'sticker')
        const card = source.content.parts.find((part) => part.type === 'card')
        if (sticker?.type === 'sticker') {
          const stickerMedia = options.makeStickerMedia?.(sticker.sticker)
          media = stickerSharesMessage(source)
            ? demoteStickerMedia(stickerMedia, companionStickerFileName(sticker.sticker))
            : stickerMedia
        } else if (card?.type === 'card') {
          media = makeTlCardPreview(card.card, dcId, options.makeThumbnail)
        } else if (options.ordinal === 0 && options.linkPreviews) {
          media = await options.linkPreviews.previewFor(
            source as IMMessage,
            dcId,
            options.onLinkPreviewReady ? () => options.onLinkPreviewReady!(source) : undefined,
          )
        }
      }
    }

    const replyToTlId = options.replyToTlId === undefined ? undefined : evalSource(options.replyToTlId, source)
    const mentioned = typeof options.mentioned === 'function'
      ? options.mentioned(source, replyToTlId)
      : options.mentioned
    return {
      message: projectTlMessage({
        platformSessionId: options.session.platformSessionId,
        conversation: options.conversation ?? options.target.conversation,
        source,
        tlId: options.tlMessageId,
        ordinal: options.ordinal,
        groupedId: options.groupedId,
        fromId: evalSource(options.fromId, source),
        peerId: options.peerId ?? options.target.peer,
        media: richMessage ? undefined : media,
        richMessage,
        entities: draft.entities ?? (options.ordinal === 0
          ? projectMessageEntities(source, {
              userId: options.userId,
              customEmojiId: options.customEmojiId,
              ordinal: options.ordinal,
            })
          : undefined),
        reactions: source.reactionContext?.reactions.length ? options.reactions?.(source) : undefined,
        replyToTlId,
        topicId: options.topicId,
        mentioned,
        unreadMention: options.unreadMention,
        recalled: options.recalled === undefined ? undefined : evalSource(options.recalled, source),
        recalledVisible: options.recalledVisible === undefined ? undefined : evalSource(options.recalledVisible, source),
        userId: options.serviceUserId,
      }),
      chats: draft.chats,
    }
  }
  if (!options.pipeline) return fallback()
  return options.pipeline.project({
    mode: options.mode,
    platform: options.platform,
    session: options.session,
    target: options.target,
    tlMessageId: options.tlMessageId,
    ordinal: options.ordinal,
    storedMessageId: options.storedMessageId,
    draft,
  }, fallback)
}

export function makeTlCardPreview(
  card: IMMessageCard,
  dcId = 1,
  makeThumbnail?: CardThumbnailFactory,
): tl.TypeMessageMedia {
  if (card.location) {
    return {
      _: 'messageMediaVenue',
      geo: { _: 'geoPoint', lat: card.location.lat, long: card.location.lng, accessHash: Long.ZERO },
      title: card.title,
      address: card.description ?? '',
      provider: card.source ?? '',
      venueId: '',
      venueType: '',
    }
  }
  const url = cardUrl(card) ?? ''
  let displayUrl = card.source || card.title
  if (url) {
    try { displayUrl = new URL(url).hostname || displayUrl } catch {}
  }
  return {
    _: 'messageMediaWebPage',
    manual: true,
    safe: true,
    webpage: {
      _: 'webPage',
      id: Long.fromNumber(stableId(`card-preview:${JSON.stringify(card)}`)),
      url,
      displayUrl,
      hash: 0,
      type: card.kind === 'mini-app' ? 'app' : card.kind === 'music' ? 'audio' : 'article',
      siteName: card.source || undefined,
      title: card.title,
      description: card.description,
      photo: resolveCardThumbnail(makeThumbnail, card.thumbnailUrl, dcId),
    },
  }
}

const STATIC_COMPANION_PHOTO_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
const ANIMATED_COMPANION_MIMES = new Set(['image/gif', 'image/apng'])
const CLIENT_FORCED_STICKER_MIMES = new Set(['video/webm', 'application/x-tgsticker'])

const STICKER_MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/apng': 'apng',
  'video/webm': 'webm',
  'application/x-tgsticker': 'tgs',
}

function companionStickerFileName(sticker: IMSticker): string {
  if (sticker.title) return sticker.title
  const ext = STICKER_MIME_EXTENSIONS[sticker.mimeType.toLowerCase()] ?? 'png'
  return `${sticker.stickerId}.${ext}`
}

/**
 * 为降级后的伴随贴纸派生独立 ID。
 * Telegram Desktop 按全局 `document.id` 缓存 `DocumentData`，且 `setattributes` 不会把已缓存的
 * `StickerDocument` 重置回 `FileDocument`；若复用原贴纸 ID，只要该贴纸曾单独出现或载入贴纸包，
 * 降级消息仍会被渲染成贴纸并吞掉正文 caption。
 */
export function demotedStickerMediaId(id: Long | number): Long {
  const hash = createHash('sha256').update(`demoted-sticker-media:${Long.fromValue(id).toString()}`).digest()
  return Long.fromNumber(1 + hash.readUInt32BE(0) * 0x10_0000 + (hash.readUInt32BE(4) & 0x0f_ffff))
}

/**
 * Telegram 客户端不会在贴纸消息上绘制正文 caption；当贴纸与文本或其它分段共存时，
 * 使用独立媒体 ID 降级为普通照片、动图或文档以保留正文，独立贴纸保持不变。
 */
export function demoteStickerMedia(
  media: tl.TypeMessageMedia | undefined,
  fileName?: string,
): tl.TypeMessageMedia | undefined {
  if (media?._ !== 'messageMediaDocument' || media.document?._ !== 'document') return media
  const { document } = media
  const attributes = document.attributes ?? []
  if (!attributes.some((attribute) => attribute._ === 'documentAttributeSticker')) return media

  const id = demotedStickerMediaId(document.id)
  const mimeType = document.mimeType.toLowerCase()
  const imageSize = attributes.find((attribute): attribute is tl.RawDocumentAttributeImageSize =>
    attribute._ === 'documentAttributeImageSize')
  const isVideoOrAnimated = attributes.some((attribute) =>
    attribute._ === 'documentAttributeVideo' || attribute._ === 'documentAttributeAnimated')

  if (STATIC_COMPANION_PHOTO_MIMES.has(mimeType)
    && !isVideoOrAnimated
    && document.size <= TELEGRAM_PHOTO_MAX_BYTES) {
    const dimensions = imageSize && imageSize.w > 0 && imageSize.h > 0
      ? { width: imageSize.w, height: imageSize.h }
      : { width: 512, height: 512 }
    return {
      _: 'messageMediaPhoto',
      photo: {
        _: 'photo',
        id,
        accessHash: id,
        fileReference: document.fileReference,
        date: document.date,
        sizes: originalPhotoSizes(dimensions, document.size, false),
        dcId: document.dcId,
      },
    }
  }

  const demoted = attributes.filter((attribute) => attribute._ !== 'documentAttributeSticker')
  if (ANIMATED_COMPANION_MIMES.has(mimeType)
    && !demoted.some((attribute) => attribute._ === 'documentAttributeAnimated')) {
    demoted.push({ _: 'documentAttributeAnimated' })
  }
  if (fileName && !demoted.some((attribute) => attribute._ === 'documentAttributeFilename')) {
    demoted.push({ _: 'documentAttributeFilename', fileName })
  }
  const thumbs = document.thumbs?.filter((thumb) => thumb._ !== 'photoPathSize')
  return {
    ...media,
    document: {
      ...document,
      id,
      accessHash: id,
      // Desktop 对 video/webm 与 application/x-tgsticker、Android 对带缩略图的 tgs 都会无视属性强制识别为贴纸。
      mimeType: CLIENT_FORCED_STICKER_MIMES.has(mimeType) ? 'application/octet-stream' : document.mimeType,
      thumbs: thumbs?.length ? thumbs : undefined,
      attributes: demoted,
    },
  }
}

/** 贴纸分段与文本或其它分段共享同一条消息时返回 `true`。 */
export function stickerSharesMessage(source: IMProjectableMessage): boolean {
  const parts = source.content.parts
  return parts.length > 1 && parts.some((part) => part.type === 'sticker')
}

export function projectTlMessage(options: ProjectTlMessageOptions): tl.TypeMessage {
  const {
    platformSessionId, conversation, source, tlId, ordinal, groupedId, fromId, peerId,
    media, richMessage, entities, reactions, replyToTlId, topicId, mentioned, unreadMention,
    recalled, recalledVisible,
  } = options
  if (!peerId && !conversation) throw new TypeError('message projection requires a Telegram peer target')
  const resolvedPeer: tl.TypePeer = peerId ?? (() => {
    const id = stableId(platformSessionId ? peerTlSeed(platformSessionId, conversation!.id) : `peer:${conversation!.id}`)
    return conversation!.kind === 'direct' ? { _: 'peerUser', userId: id } : { _: 'peerChannel', channelId: id }
  })()
  const replyTo: tl.RawMessageReplyHeader | undefined = topicId && topicId !== tlId
    ? { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: replyToTlId ?? topicId, replyToTopId: topicId }
    : replyToTlId
      ? { _: 'messageReplyHeader', replyToMsgId: replyToTlId }
      : undefined
  if (ordinal === 0 && source.content.serviceAction) {
    return {
      _: 'messageService',
      out: source.outgoing || undefined,
      silent: true,
      id: tlId,
      fromId,
      peerId: resolvedPeer,
      replyTo,
      date: source.timestamp,
      action: makeTlServiceAction(source.content.serviceAction, source.id, options.userId),
    } as tl.RawMessageService
  }
  const text = ordinal === 0 ? messageText(source) : ''
  return {
    _: 'message',
    out: source.outgoing || undefined,
    mentioned: mentioned || undefined,
    recalled: recalled || undefined,
    recalledVisible: recalledVisible || undefined,
    mediaUnread: unreadMention || undefined,
    id: tlId,
    fromId,
    fromRank: source.senderTitle,
    peerId: resolvedPeer,
    replyTo,
    date: source.timestamp,
    message: text,
    entities: ordinal === 0 ? withAutoLinkEntities(text, entities) : undefined,
    media,
    richMessage,
    groupedId: groupedId ? Long.fromString(groupedId) : undefined,
    reactions,
    replyMarkup: ordinal === 0 ? makeTlInlineKeyboard(source.content.inlineKeyboard) : undefined,
  } as tl.RawMessage
}

/** 将入群系统通知映射为原生入群 Action 以支持点击成员跳转；若无法解析全部成员 ID 则回退为自定义文本提示。 */
export function makeTlServiceAction(
  service: IMMessageServiceAction,
  messageId: string,
  userId?: (platformUserId: string) => number | undefined,
): tl.TypeMessageAction {
  if (service.type === 'phone-call') {
    return { _: 'messageActionPhoneCall', callId: Long.fromNumber(stableId(`phone-call:${messageId}`)) }
  }
  if (service.type === 'members-joined') {
    const members = service.members.map((member) => userId?.(member.id))
    const actor = service.actor ? userId?.(service.actor.id) : undefined
    if (members.length > 0 && members.every((id): id is number => id !== undefined)
      && (!service.actor || actor !== undefined)) {
      return service.viaInviteLink
        ? { _: 'messageActionChatJoinedByLink', inviterId: actor ?? 0 }
        : { _: 'messageActionChatAddUser', users: members }
    }
  }
  return { _: 'messageActionCustomAction', message: service.text ?? '' }
}

export function makeTlInlineKeyboard(
  keyboard: IMInlineKeyboard | undefined,
): tl.RawReplyInlineMarkup | undefined {
  if (!keyboard?.rows.length) return
  return {
    _: 'replyInlineMarkup',
    rows: keyboard.rows.map((row): tl.RawKeyboardInlineButtonRow => ({
      _: 'keyboardInlineButtonRow',
      buttons: row.buttons.map((button): tl.RawKeyboardInlineButton => ({
        _: 'keyboardInlineButton',
        text: button.text,
        style: button.style ? {
          _: 'keyboardButtonStyle',
          bgPrimary: button.style === 'primary' || undefined,
          bgDanger: button.style === 'danger' || undefined,
          bgSuccess: button.style === 'success' || undefined,
        } : undefined,
        type: button.type === 'url'
          ? { _: 'inlineButtonTypeUrl', url: button.url }
          : { _: 'inlineButtonTypeCallback', data: Buffer.from(button.data) },
      })),
    })),
  }
}

export function makeAdminRights(
  permissions?: IMConversationPermissions,
  owner = false,
): tl.RawChatAdminRights {
  const manage = permissions?.manageConversation ?? owner
  return {
    _: 'chatAdminRights',
    changeInfo: manage,
    postMessages: manage,
    editMessages: permissions?.editAnyMessage ?? owner,
    deleteMessages: permissions?.deleteAnyMessage ?? owner,
    banUsers: permissions?.manageMembers ?? owner,
    inviteUsers: permissions?.inviteMembers ?? owner,
    pinMessages: permissions?.pinMessages ?? owner,
    addAdmins: permissions?.manageAdministrators ?? owner,
    manageCall: manage,
    manageTopics: manage,
    other: manage,
  }
}

/** 现代 Telegram 客户端要求携带 `default_banned_rights`，缺省会被视为禁止普通成员执行任何可封禁操作（含发言）。 */
export function makeDefaultBannedRights(readOnly = false): tl.RawChatBannedRights {
  return {
    _: 'chatBannedRights',
    ...(readOnly ? {
      sendMessages: true, sendMedia: true, sendStickers: true, sendGifs: true, sendGames: true,
      sendInline: true, embedLinks: true, sendPolls: true, sendPhotos: true, sendVideos: true,
      sendRoundvideos: true, sendAudios: true, sendVoices: true, sendDocs: true, sendPlain: true,
    } : {}),
    untilDate: 0,
  }
}

export function buildForwardTargets(
  selected: readonly { projected: ProjectedMessage, part: TlMessagePartRow }[],
  dropMediaCaptions: boolean,
): { sourceIds: string[], sourceMessages: IMMessage<any>[], requiresCopy: boolean } {
  const byTarget = new Map<string, {
    targetId: string
    projected: ProjectedMessage
    selectedParts: TlMessagePartRow[]
    selectedOrdinals: Set<number>
  }>()
  for (const { projected, part } of selected) {
    const targetId = projected.source.sourceIds?.[part.ordinal] ?? projected.source.id
    const key = `${projected.source.id}\u0000${targetId}`
    let group = byTarget.get(key)
    if (!group) {
      group = { targetId, projected, selectedParts: [], selectedOrdinals: new Set() }
      byTarget.set(key, group)
    }
    if (!group.selectedOrdinals.has(part.ordinal)) {
      group.selectedOrdinals.add(part.ordinal)
      group.selectedParts.push(part)
    }
  }

  const sourceIds: string[] = []
  const sourceMessages: IMMessage<any>[] = []
  let requiresCopy = false
  for (const { targetId, projected, selectedParts, selectedOrdinals } of byTarget.values()) {
    const targetParts = projected.parts.filter((candidate) =>
      (projected.source.sourceIds?.[candidate.ordinal] ?? projected.source.id) === targetId,
    )
    const isPartial = selectedParts.length < targetParts.length
    const isSplitMessage = projected.parts.length !== targetParts.length
    const selectedMediaPartIndices = new Set<number>()
    for (const part of selectedParts) {
      if (part.mediaId === null) continue
      const mediaRow = projected.media.find((entry) => entry.id === part.mediaId)
      if (mediaRow) selectedMediaPartIndices.add(mediaRow.partIndex)
    }
    const stripsCaption = dropMediaCaptions
      && !isArticleMessage(projected.source)
      && selectedMediaPartIndices.size > 0
      && projected.source.content.parts.some((item) => item.type === 'text')
    if (isPartial || stripsCaption) requiresCopy = true
    sourceIds.push(targetId)
    if (!isPartial && !isSplitMessage && !stripsCaption) {
      sourceMessages.push(projected.source)
      continue
    }
    const slicedParts = projected.source.content.parts.filter((part, partIndex) => {
      if (part.type === 'media') return selectedMediaPartIndices.has(partIndex)
      if (!selectedOrdinals.has(0)) return false
      return !(part.type === 'text' && stripsCaption)
    })
    sourceMessages.push({
      ...projected.source,
      content: {
        ...projected.source.content,
        parts: slicedParts.length ? slicedParts : projected.source.content.parts,
      },
    })
  }
  return { sourceIds, sourceMessages, requiresCopy }
}

export function selectHistoryWindow<T extends { tlId: number, source: { timestamp: number } }>(
  all: readonly T[],
  request: HistoryWindow,
): { filtered: T[], start: number, page: T[] } {
  const offsetId = request.offsetId ?? 0
  const offsetDate = request.offsetDate ?? 0
  const addOffset = request.addOffset ?? 0
  const maxId = request.maxId ?? 0
  const minId = request.minId ?? 0
  const filtered = all.filter((item) => {
    // `add_offset < 0` 表示从 `offset_id` 往更新方向取窗口，需保留锚点两侧消息供下方切片。
    if (addOffset >= 0 && offsetId > 0 && item.tlId >= offsetId) return false
    if (offsetDate > 0 && item.source.timestamp >= offsetDate) return false
    if (maxId > 0 && item.tlId >= maxId) return false
    if (minId > 0 && item.tlId <= minId) return false
    return true
  })
  const anchorIndex = addOffset < 0 && offsetId > 0
    ? filtered.findIndex((item) => item.tlId === offsetId)
    : -1
  const offsetIndex = anchorIndex >= 0
    ? anchorIndex + 1
    : addOffset < 0 && offsetId > 0
      ? filtered.findIndex((item) => item.tlId < offsetId)
      : 0
  const start = Math.max(0, (offsetIndex < 0 ? filtered.length : offsetIndex) + addOffset)
  return { filtered, start, page: filtered.slice(start, start + clampInt(request.limit, 0, 0, 100)) }
}

export function referencedUserIds(
  message: IMProjectableMessage,
  options?: { includeSender?: boolean, includeServiceMembers?: boolean },
): Set<string> {
  const ids = new Set<string>()
  if (options?.includeSender) {
    ids.add(message.senderId)
    if (message.sender) ids.add(message.sender.id)
  }
  if (options?.includeServiceMembers) {
    for (const member of serviceActionMembers(message.content.serviceAction)) ids.add(member.id)
  }
  for (const part of message.content.parts) {
    if (part.type !== 'text') continue
    for (const entity of part.entities ?? []) {
      if (entity.type === 'mention') ids.add(entity.userId)
    }
  }
  for (const reaction of message.reactionContext?.reactions ?? []) {
    for (const actor of reaction.recentActors ?? []) ids.add(actor.userId)
  }
  return ids
}

export function buildMessageReactionsTl(options: BuildMessageReactionsOptions): tl.RawMessageReactions {
  const { context, timestamp, toReaction, resolveUserId, canSeeList, selfUserId, omitEmptyRecent } = options
  const definitions = new Map((context?.available ?? []).map((item) => [item.key, item]))
  const results: tl.RawReactionCount[] = []
  const recentReactions: tl.RawMessagePeerReaction[] = []
  for (const summary of context?.reactions ?? []) {
    const definition = definitions.get(summary.key)
    if (!definition) continue
    const reaction = toReaction(definition)
    results.push({
      _: 'reactionCount',
      reaction,
      count: summary.count,
      chosenOrder: summary.selected ? summary.selectedOrder ?? 0 : undefined,
    })
    if (!resolveUserId) continue
    for (const actor of (summary.recentActors ?? []).slice(0, 3)) {
      const userId = resolveUserId(actor.userId)
      if (userId === undefined) continue
      recentReactions.push({
        _: 'messagePeerReaction',
        my: actor.userId === selfUserId || undefined,
        peerId: { _: 'peerUser', userId },
        date: actor.timestamp ?? timestamp,
        reaction,
      })
    }
  }
  return {
    _: 'messageReactions',
    canSeeList: canSeeList || undefined,
    results,
    recentReactions: recentReactions.length ? recentReactions : omitEmptyRecent ? undefined : [],
  }
}
