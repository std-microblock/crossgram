import {
  isPlainObject,
  type IMConversation, type IMConversationPermissions, type IMConversationState, type IMInlineKeyboard, type IMInlineKeyboardButton,
  type IMMedia, type IMMessage, type IMReactionContext, type IMReactionDefinition, type IMRequest,
  type IMTextEntity, type IMUser, type JsonObject,
} from '@mtproto-relay/bridge'
import { parseQQMarkdownWithKeys, qqRichMarkdown, renditionKey, type ParsedQQMarkdown } from './markdown.js'
import type {
  QQMediaLocator, WireCard, WireConversation, WireConversationStatePatch, WireMedia, WireMessage, WireMultiForwardLocator,
  WireRequest, WireRole, WireUser,
} from './protocol.js'
import type { QQOutboundMedia } from './upload.js'

const INVALID_ZERO_PEER_CONVERSATION_ID = '0'

const VIDEO_EXTENSION_MIME: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', f4v: 'video/mp4',
  avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', mkv: 'video/x-matroska',
  mov: 'video/quicktime', ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t',
  webm: 'video/webm', mpeg: 'video/mpeg', mpg: 'video/mpeg', mpe: 'video/mpeg',
  ogv: 'video/ogg', '3gp': 'video/3gpp', '3g2': 'video/3gpp2',
  flv: 'video/x-flv', asf: 'video/x-ms-asf', mod: 'video/mod',
}

const STICKER_MIME_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/apng': 'apng',
  'image/webp': 'webp', 'application/x-tgsticker': 'tgs', 'video/webm': 'webm',
}

export interface ReactionCatalogView {
  context: IMReactionContext
  byKey: ReadonlyMap<string, IMReactionDefinition>
}

export const qqUserMetadata = (user: { numericId?: string, bot?: true }): JsonObject => ({
  ...(user.numericId ? { qq: user.numericId } : {}),
  ...(user.bot ? { bot: true } : {}),
})

export function mapUser(
  user: WireUser,
  options: { username?: string, includeAbout?: boolean, includeQQName?: boolean } = {},
): IMUser<QQMediaLocator> {
  const username = options.username ?? user.numericId
  return {
    id: user.id,
    firstName: user.name,
    username,
    ...(options.includeAbout ? { about: typeof user.signature === 'string' ? user.signature : undefined } : {}),
    avatar: user.avatar ? mapMedia(user.avatar) : undefined,
    metadata: {
      ...qqUserMetadata({ numericId: options.username ?? user.numericId, bot: user.bot }),
      ...(options.includeQQName ? { qqName: user.name } : {}),
    },
  }
}

export function mapConversation(input: WireConversation): IMConversation<QQMediaLocator> {
  return {
    id: input.id,
    kind: input.kind,
    title: input.title,
    avatar: input.avatar ? mapMedia(input.avatar) : undefined,
    selfRole: input.selfRole,
    selfPermissions: input.selfRole ? permissions(input.selfRole) : undefined,
    metadata: {
      qqPeerUid: input.peerUid,
      qq: input.peerUin,
      chatType: input.chatType,
      ...(input.groupMsgMask === undefined ? {} : { qqGroupMsgMask: input.groupMsgMask }),
      ...(input.participantCount === undefined ? {} : { participantsCount: input.participantCount }),
    },
  }
}

export function mapConversationState(
  input: Pick<WireConversation | WireConversationStatePatch, 'groupMsgMask' | 'muted' | 'pinned' | 'pinnedAt' | 'unreadMark' | 'unreadMentions' | 'draft'>,
  kind: 'direct' | 'group',
): IMConversationState | undefined {
  let mute: IMConversationState['mute']
  let archived: boolean | undefined
  let remoteShield: boolean | undefined
  if (kind === 'group' && input.groupMsgMask !== undefined) {
    if (input.groupMsgMask === 1) {
      mute = { muted: false }
      archived = false
    } else if (input.groupMsgMask === 2) {
      mute = { muted: true }
      archived = true
    } else if (input.groupMsgMask === 3) {
      mute = { muted: true }
      archived = true
      remoteShield = true
    } else if (input.groupMsgMask === 4) {
      mute = { muted: true }
      archived = false
    }
  } else if (kind === 'direct' && input.muted !== undefined) {
    mute = { muted: input.muted }
  }
  const draft = input.draft === undefined
    ? undefined
    : input.draft === null
      ? null
      : {
          text: input.draft.text,
          ...(input.draft.replyToSeq ? { replyToNativeSequence: input.draft.replyToSeq } : {}),
          date: input.draft.date,
        }
  const hasAny = mute !== undefined || archived !== undefined || remoteShield !== undefined
    || input.pinned !== undefined || input.pinnedAt !== undefined
    || input.unreadMark !== undefined || input.unreadMentions !== undefined || draft !== undefined
  if (!hasAny) return undefined
  return {
    ...(mute !== undefined ? { mute } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(remoteShield !== undefined ? { remoteShield } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.pinnedAt !== undefined ? { pinnedAt: input.pinnedAt } : {}),
    ...(input.unreadMark !== undefined ? { unreadMark: input.unreadMark } : {}),
    ...(input.unreadMentions !== undefined ? { unreadMentions: input.unreadMentions } : {}),
    ...(draft !== undefined ? { draft } : {}),
  }
}

function qqLevelBadge(level: number): string {
  if (!Number.isInteger(level) || level <= 0) return ''
  return ([[64, '👑'], [16, '☀️'], [4, '🌙'], [1, '⭐']] as const)
    .map(([unit, icon], i) => icon.repeat(i === 0 ? Math.floor(level / unit) : Math.floor((level % (unit * 4)) / unit)))
    .join('')
}

export function mapRequest(input: WireRequest): IMRequest<QQMediaLocator> {
  const details: string[] = []
  if (typeof input.requester.level === 'number') {
    const badge = qqLevelBadge(input.requester.level)
    details.push(`QQ 等级：${input.requester.level}${badge ? `（${badge}）` : ''}`)
  }
  if (input.source === 'doubt') {
    details.push('QQ 已过滤')
    if (input.reason?.trim()) details.push(`风险提示：${input.reason}`)
  }
  return {
    id: input.id,
    kind: input.kind,
    state: input.status,
    requester: {
      id: input.requester.id,
      firstName: input.requester.name ?? input.requester.id,
      ...(input.requester.uin && /^\d+$/u.test(input.requester.uin) ? { displayId: input.requester.uin } : {}),
      ...(input.requester.uin ? { metadata: qqUserMetadata({ numericId: input.requester.uin }) } : {}),
    },
    ...(details.length ? { details } : {}),
    group: input.group ? { id: input.group.id, kind: 'group', title: input.group.name ?? input.group.id } : undefined,
    message: input.message,
    createdAt: input.timestamp,
  }
}

export function mapMedia(input: WireMedia): IMMedia<QQMediaLocator> {
  return {
    id: `${input.id}:original-v1`,
    kind: input.kind,
    name: input.name,
    mimeType: input.mimeType ?? (input.kind === 'file' ? fileVideoMimeType(input.name) : undefined),
    size: input.size,
    width: input.width,
    height: input.height,
    duration: input.duration,
    voice: input.voice,
    transcript: input.transcript,
    preview: input.preview,
    locator: input.locator,
  }
}

export function mapMessage(
  input: WireMessage,
  catalog?: ReactionCatalogView,
  stickerProviderId = 'qqnt:stickers',
  projectMedia?: (media: IMMedia<QQMediaLocator>) => IMMedia<QQMediaLocator>,
): IMMessage<QQMediaLocator> {
  const hasMetadata = Boolean(input.msgSeq || input.originRequestId || input.telegramMessageId || input.telegramReplyToMessageId)
  return {
    id: input.id,
    sourceIds: input.sourceIds,
    conversationId: input.conversationId,
    senderId: input.senderId,
    sender: input.sender ? mapUser(input.sender, { includeQQName: true }) : undefined,
    senderTitle: input.sender?.alias?.trim() || undefined,
    timestamp: input.timestamp,
    nativeSequence: input.msgSeq,
    replyToNativeSequence: input.telegramReplyToMessageId !== undefined ? String(input.telegramReplyToMessageId) : undefined,
    outgoing: input.outgoing,
    replyToId: input.replyToId,
    metadata: hasMetadata ? {
      ...(input.msgSeq ? { qqMsgSeq: input.msgSeq } : {}),
      ...(input.telegramMessageId ? { telegramMessageId: input.telegramMessageId } : {}),
      ...(input.telegramReplyToMessageId ? {
        telegramReplyToMessageId: input.telegramReplyToMessageId,
        qqReplyToMsgSeq: String(input.telegramReplyToMessageId),
      } : {}),
      ...(input.originRequestId ? { qqOriginRequestId: input.originRequestId } : {}),
    } : undefined,
    reactionContext: input.reactionContext ? {
      available: catalog?.context.available ?? [],
      reactions: input.reactionContext.reactions,
      maxSelected: input.reactionContext.maxSelected,
    } : undefined,
    content: {
      serviceAction: input.serviceAction,
      parts: mapParts(input, stickerProviderId, catalog?.byKey, projectMedia),
      inlineKeyboard: mapInlineKeyboard(input),
      richMarkdown: qqRichMarkdown(input),
    },
  }
}

function mapParts(
  input: WireMessage,
  stickerProviderId: string,
  reactionByKey?: ReadonlyMap<string, IMReactionDefinition>,
  projectMedia?: (media: IMMedia<QQMediaLocator>) => IMMedia<QQMediaLocator>,
): IMMessage<QQMediaLocator>['content']['parts'] {
  const parsedMarkdown = new Map<number, ParsedQQMarkdown>()
  const mdKeys: string[] = []
  const mdKeysNoImages: string[] = []
  for (const [index, part] of input.parts.entries()) {
    if (part.type !== 'markdown') continue
    const parsed = parseQQMarkdownWithKeys(part.content)
    parsedMarkdown.set(index, parsed)
    mdKeys.push(parsed.key)
    mdKeysNoImages.push(parsed.keyWithoutImages)
  }
  const markdownKey = mdKeys.join('')
  const markdownKeyWithoutImages = mdKeysNoImages.join('')

  const parts: IMMessage<QQMediaLocator>['content']['parts'] = []
  for (const [index, part] of input.parts.entries()) {
    if (part.type === 'text') {
      if ((markdownKey || markdownKeyWithoutImages) && !part.entities?.length) {
        const textKey = renditionKey(part.text)
        if (textKey && (markdownKey.includes(textKey) || markdownKeyWithoutImages.includes(textKey))) continue
      }
      const normalized = normalizeTextPart(part, reactionByKey)
      const previous = parts.at(-1)
      if (previous?.type === 'text') {
        const offset = previous.text.length
        previous.text += normalized.text
        previous.entities = [
          ...(previous.entities ?? []),
          ...(normalized.entities ?? []).map((entity) => ({ ...entity, offset: entity.offset + offset })),
        ]
      } else {
        parts.push(normalized)
      }
    } else if (part.type === 'markdown') {
      const normalized = parsedMarkdown.get(index)!.part
      if (normalized.text) parts.push(normalized)
    } else if (part.type === 'inline-keyboard') {
      continue
    } else if (part.type === 'multi-forward') {
      parts.push({
        type: 'message-bundle',
        bundle: {
          id: multiForwardBundleId(part.locator),
          title: part.title || '聊天记录',
          preview: part.preview && isDetailedMultiForwardPreview(part.preview) ? part.preview : undefined,
          locator: { ...part.locator },
        },
      })
    } else if (part.type === 'sticker') {
      const { reference, ...rest } = part.sticker
      parts.push({ type: 'sticker', sticker: { providerId: stickerProviderId, ...rest, locator: reference as never } })
    } else if (part.type === 'card') {
      parts.push({
        type: 'card',
        card: { ...part.card, source: part.card.source || (part.card.kind === 'mini-app' ? 'QQ 小程序' : 'QQ') },
      })
    } else {
      const media = mapMedia(part.media)
      parts.push({ type: 'media', media: projectMedia?.(media) ?? media })
    }
  }
  return parts
}

function mapInlineKeyboard(input: WireMessage): IMInlineKeyboard | undefined {
  const keyboard = input.parts.find((part) => part.type === 'inline-keyboard')
  if (!keyboard || keyboard.type !== 'inline-keyboard') {
    const invite = input.parts.find((part): part is { type: 'card', card: WireCard } => part.type === 'card')?.card.groupInvite
    if (!invite) return
    return {
      rows: [{ buttons: [{ type: 'callback', text: '同意加群', data: `group-invite:${invite.groupCode}:${invite.msgSeq}`, style: 'success' }] }],
    }
  }
  const rows = keyboard.keyboard.rows.map((row) => {
    const buttons: IMInlineKeyboardButton[] = []
    for (const button of row.buttons) {
      const style = button.style === 1 ? 'primary' as const : button.style === 2 ? 'danger' as const : undefined
      if (button.type === 0 || button.type === 3) {
        buttons.push({ type: 'url', text: button.label, url: button.data, style })
      } else if (button.type === 1) {
        buttons.push({
          type: 'callback', text: button.label, data: button.data, style,
          metadata: { qqnt: { id: button.id, botAppid: keyboard.keyboard.botAppid } },
        })
      }
    }
    return { buttons }
  }).filter((row) => row.buttons.length)
  return rows.length ? { rows } : undefined
}

function normalizeTextPart(
  part: Extract<WireMessage['parts'][number], { type: 'text' }>,
  reactionByKey?: ReadonlyMap<string, IMReactionDefinition>,
): Extract<IMMessage<QQMediaLocator>['content']['parts'][number], { type: 'text' }> {
  const sourceFaces = part.entities?.filter((entity) => entity.type === 'qq-face') ?? []
  const mentions = part.entities?.filter((entity) => entity.type === 'mention' || entity.type === 'mention-all') ?? []
  if (!sourceFaces.length) {
    return { type: 'text', text: part.text, entities: mentions.length ? mentions.map((entity) => ({ ...entity })) : undefined }
  }
  const faces = [...sourceFaces].sort((a, b) => a.offset - b.offset)
  const replacements: Array<{ end: number, delta: number }> = []
  const customEmojis: IMTextEntity[] = []
  let output = ''
  let cursor = 0
  for (const face of faces) {
    if (face.offset < cursor || face.offset < 0 || face.length <= 0 || face.offset + face.length > part.text.length) continue
    output += part.text.slice(cursor, face.offset)
    const outputOffset = output.length
    const definition = reactionByKey?.get(`1:${face.faceId}`)
    const sourceText = part.text.slice(face.offset, face.offset + face.length)
    let replacement = sourceText
    if (definition?.presentation.type === 'emoji') {
      replacement = definition.presentation.emoticon
    } else if (definition?.presentation.type === 'custom') {
      replacement = definition.presentation.alt
      customEmojis.push({ type: 'custom-emoji', offset: outputOffset, length: replacement.length, definition })
    } else if (sourceText.startsWith('/')) {
      // 未收录的系统表情以 `/xxx` 占位，替换为默认 emoji 以免被客户端当成斜杠命令。
      replacement = '🙂'
    }
    output += replacement
    replacements.push({ end: face.offset + face.length, delta: replacement.length - face.length })
    cursor = face.offset + face.length
  }
  output += part.text.slice(cursor)
  const mappedMentions = mentions.map((mention) => {
    let offset = mention.offset
    for (const r of replacements) if (r.end <= mention.offset) offset += r.delta
    return { ...mention, offset }
  })
  const entities = [...mappedMentions, ...customEmojis].sort((a, b) => a.offset - b.offset)
  return { type: 'text', text: output, entities: entities.length ? entities : undefined }
}

export function permissions(role: WireRole): IMConversationPermissions {
  const admin = role === 'owner' || role === 'administrator'
  return {
    manageConversation: admin, manageMembers: admin, deleteAnyMessage: admin,
    editAnyMessage: admin, pinMessages: admin, inviteMembers: true,
    manageAdministrators: role === 'owner',
  }
}

export const isVideoMime = (mimeType: string | undefined): boolean => mimeType?.toLowerCase().startsWith('video/') === true
export const isVideoFramePreviewCandidate = (media: IMMedia<QQMediaLocator>): boolean =>
  media.kind === 'file' && !media.preview && !media.voice && isVideoMime(media.mimeType) && Boolean(media.locator?.fileUuid)
export const fileVideoMimeType = (name: string | undefined): string | undefined =>
  VIDEO_EXTENSION_MIME[/(?:^|\.)([^./\\]+)$/.exec(name ?? '')?.[1]?.toLowerCase() ?? '']
export const stickerExtension = (mimeType: string, format: string): string =>
  STICKER_MIME_EXT[mimeType.toLowerCase()] ?? (format === 'video' ? 'webm' : 'png')
export const isOrdinaryQQFile = (media: Pick<QQOutboundMedia, 'kind' | 'name' | 'mimeType'>): boolean =>
  media.kind === 'file' && !isVideoMime(media.mimeType) && !fileVideoMimeType(media.name)
export const isInvalidZeroPeerConversationId = (value: string): boolean => value === INVALID_ZERO_PEER_CONVERSATION_ID
export const isDeviceConversation = (conversation: WireConversation): boolean => conversation.chatType === 8 || conversation.chatType === 134
export const wireMessageHasQQFace = (message: WireMessage | undefined): boolean =>
  Boolean(message?.parts.some((part) => part.type === 'text' && part.entities?.some((entity) => entity.type === 'qq-face')))
export const numericSequence = (value: string | undefined): bigint | undefined => value && /^\d+$/.test(value) ? BigInt(value) : undefined
export const multiForwardBundleId = (locator: WireMultiForwardLocator): string =>
  `qqnt-message-bundle:${JSON.stringify([locator.conversationId, locator.rootMessageId, locator.parentMessageId ?? ''])}`

export function isDetailedMultiForwardPreview(value: string): boolean {
  const compact = value.replace(/\s+/g, '')
  return !(/^(?:点击)?查看(?:[xX×\d]+条)?(?:消息的)?(?:合并)?转发(?:消息)?$/.test(compact)
    || /^(?:共)?[xX×\d]+条消息的合并转发$/.test(compact)
    || /^(?:合并转发|聊天记录)$/.test(compact))
}

export function isRemoteQQMediaLocator(value: unknown): value is QQMediaLocator {
  return isPlainObject(value)
    && typeof value.messageId === 'string' && typeof value.elementId === 'string'
    && (value.chatType === 1 || value.chatType === 2)
    && typeof value.peerUid === 'string'
    && (value.kind === 'image' || value.kind === 'file')
    && typeof value.fileName === 'string'
    && Boolean(value.originImageUrl || value.fileUuid || value.avatarUin)
}

export function rangedSize(size: number | undefined, offset = 0, limit?: number): number | undefined {
  if (size === undefined) return limit
  const available = Math.max(0, size - Math.max(0, Math.trunc(offset)))
  return limit === undefined ? available : Math.min(available, Math.max(0, Math.trunc(limit)))
}

export function compareMessagesChronologically(left: IMMessage, right: IMMessage): number {
  if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp
  if (/^\d+$/.test(left.id) && /^\d+$/.test(right.id)) {
    const a = BigInt(left.id), b = BigInt(right.id)
    return a < b ? -1 : a > b ? 1 : 0
  }
  return left.id.localeCompare(right.id)
}

export function isQQNTDownloadPastEnd(error: unknown): boolean {
  return error instanceof Error && (
    /"retcode"\s*:\s*-5503008/u.test(error.message)
    || /download range out of filesize/iu.test(error.message)
    || /^QQNT (?:bridge|native media) 416: Range Not Satisfiable$/iu.test(error.message)
  )
}

export function isQQNTMediaUnavailable(error: unknown): boolean {
  return error instanceof Error && (
    /"retcode"\s*:\s*-(?:5503001|5503042)\b/u.test(error.message)
    || /\b(?:illegal request|file has expired)\b/iu.test(error.message)
    || /QQNT media locator has no remote direct-link identity/iu.test(error.message)
    || /^QQNT native media 404: Not Found$/iu.test(error.message)
  )
}

export const needsUserAvatarRefresh = (media: IMMedia<QQMediaLocator>, locator: QQMediaLocator): boolean =>
  media.id.startsWith('avatar:') && locator.chatType === 1
  && !locator.avatarUrl && !locator.filePath && !locator.fileUuid && !locator.originImageUrl && !locator.avatarUin
