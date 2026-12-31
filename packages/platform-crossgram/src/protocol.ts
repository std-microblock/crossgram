import type { JsonValue } from '@mtproto-relay/bridge'

/** 1 私聊，2 群聊，8 电脑数据线，134 手机数据线。 */
export type QQChatType = 1 | 2 | 8 | 134
export type WireRole = 'owner' | 'administrator' | 'member'

export interface BridgeStatus {
  protocolVersion: number
  ready: boolean
  selfUin?: string
  selfUid?: string
}

export interface QQMediaLocator {
  messageId: string
  elementId: string
  chatType: QQChatType
  peerUid: string
  kind: 'image' | 'file' | 'voice'
  fileName: string
  fileSize?: string
  sourcePath?: string
  sourceSize?: number
  sourceMtimeMs?: number
  filePath?: string
  fileUuid?: string
  fileSubId?: string
  fileBizId?: number
  md5?: string
  sha?: string
  sha3?: string
  file10MMd5?: string
  originImageUrl?: string
  /** QQ 图片 CDN 规格：0 原图，198/720 缩略图。 */
  imageSpec?: 0 | 198 | 720
  /** 仅原生视频元素存在：0 H.264，1 H.265。 */
  videoCodecFormat?: number
  avatarUin?: string
  avatarUrl?: string
}

export interface WireMediaPreview {
  mimeType?: string
  size: number
  width: number
  height: number
  locator: QQMediaLocator
}

export interface WireMedia {
  id: string
  kind: 'image' | 'file'
  name?: string
  mimeType?: string
  size?: number
  width?: number
  height?: number
  duration?: number
  voice?: boolean
  transcript?: string
  preview?: WireMediaPreview
  locator: QQMediaLocator
}

export interface WireUser {
  id: string
  numericId?: string
  name: string
  alias?: string
  signature?: string
  avatarUrl?: string
  avatar?: WireMedia
  bot?: true
}

export type WireFlashTransferFile =
  | { source: 'upload', name: string, size: number }
  | { source: 'uploaded', name: string, size: number, md5: string, sha1: string }
  | { source: 'qq-media', name: string, size: number, locator: QQMediaLocator }

export interface WireFlashTransferManifest {
  name?: string
  files: WireFlashTransferFile[]
  framing: 'length-prefixed-v1'
}

export interface WireFlashTransferResult {
  fileSetId: string
  shareLink: string
  expiresAt?: number
}

export interface WireGroupFile {
  type: 'file'
  id: string
  parentId: string
  name: string
  size: number
  uploadTime: number
  modifyTime: number
  expiresAt?: number
  downloadCount: number
  uploaderId: string
  uploaderName: string
  busId: number
  media: WireMedia
}

export interface WireGroupFileFolder {
  type: 'folder'
  id: string
  parentId: string
  name: string
  createTime: number
  modifyTime: number
  creatorId: string
  creatorName: string
  fileCount: number
}

export interface WireGroupFilePage {
  items: Array<WireGroupFile | WireGroupFileFolder>
  nextCursor?: string
  total?: number
}

export type QQStickerReference =
  | {
      kind: 'sysface'
      faceId: string
      faceType: number
      name: string
      packId?: string
      stickerId?: string
      sourceType?: number
      stickerType?: number
      resultId?: string
      imageType?: number
      width?: number
      height?: number
      animated: true
      url?: string
    }
  | {
      kind: 'market'
      packageId: string
      stickerId: string
      name: string
      key: string
      width: number
      height: number
      animated: boolean
      mimeType?: 'image/gif' | 'image/apng' | 'image/png'
      staticPath?: string
      staticSize?: number
      dynamicPath?: string
      favoriteResId?: string
    }
  | {
      kind: 'favorite'
      resId: string
      path: string
      name: string
      md5?: string
      size?: number
      width?: number
      height?: number
      animated: boolean
      mimeType?: 'image/gif' | 'image/apng' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/bmp'
      url?: string
      locator?: QQMediaLocator
    }

export interface WireSticker {
  stickerId: string
  packId?: string
  title?: string
  format: 'static' | 'animated'
  mimeType: string
  width?: number
  height?: number
  size?: number
  version?: number
  reference: QQStickerReference
}

export interface WireStickerPackSummary {
  packId: string
  title: string
  count?: number
  version?: number
}

export interface WireStickerPack extends WireStickerPackSummary {
  stickers: WireSticker[]
}

export interface WireServiceMember {
  id: string
  name?: string
}

export type WireServiceAction =
  | { type: 'custom', text: string }
  | { type: 'phone-call' }
  | { type: 'members-joined', text: string, members: WireServiceMember[], actor?: WireServiceMember, viaInviteLink?: true }

export interface WireInlineKeyboardButton {
  id: string
  label: string
  visitedLabel: string
  style: number
  type: number
  clickLimit: number
  unsupportTips: string
  data: string
  atBotShowChannelList: boolean
  permissionType: number
  specifyRoleIds: string[]
  specifyTinyids: string[]
}

export interface WireInlineKeyboard {
  botAppid: string
  rows: Array<{ buttons: WireInlineKeyboardButton[] }>
}

export interface WireLocation {
  lat: number
  lng: number
}

export interface WireGroupInvite {
  groupCode: string
  msgSeq: string
}

export interface WireCard {
  kind: 'mini-app' | 'link' | 'music' | 'contact' | 'location' | 'application'
  title: string
  description?: string
  source?: string
  url?: string
  thumbnailUrl?: string
  groupInvite?: WireGroupInvite
  location?: WireLocation
  raw?: Record<string, unknown>
}

export interface WireMultiForwardLocator {
  conversationId: string
  rootMessageId: string
  parentMessageId?: string
}

export type WireTextEntity =
  | { type: 'mention', offset: number, length: number, userId: string, numericId?: string }
  | { type: 'mention-all', offset: number, length: number }
  | { type: 'qq-face', offset: number, length: number, faceId: string, faceType: number }

export interface WireTextPart {
  type: 'text'
  text: string
  entities?: WireTextEntity[]
}

export type WireMessagePart =
  | WireTextPart
  | { type: 'markdown', content: string }
  | { type: 'inline-keyboard', keyboard: WireInlineKeyboard }
  | { type: 'media', media: WireMedia }
  | { type: 'sticker', sticker: WireSticker }
  | { type: 'multi-forward', title: string, preview?: string, locator: WireMultiForwardLocator }
  | { type: 'card', card: WireCard }

export interface WireMessage {
  id: string
  sourceIds?: string[]
  conversationId: string
  senderId: string
  timestamp: number
  outgoing: boolean
  sender?: WireUser
  msgSeq?: string
  telegramMessageId?: number
  telegramReplyToMessageId?: number
  originRequestId?: string
  replyToId?: string
  serviceAction?: WireServiceAction
  parts: WireMessagePart[]
  reactionContext?: WireReactionState
}

export type QQPreparedMedia =
  | { kind: 'image', fileUuid: string, msgInfo: string, compatQMsg?: string }
  | { kind: 'video', fileUuid: string, msgInfo: string }
  | { kind: 'file', fileUuid: string, fileHash?: string, exists: boolean, commandId: 71 | 95 }

export interface QQHighwayUploadPlan {
  servers: Array<{ host: string, port: number }>
  ticket: string
  extendInfo: string
  selfUin: string
  commandId: number
  sequenceStart: number
  blockSize: number
  fileSize: number
  fileMd5: string
}

export interface QQMediaUploadPlan {
  prepared: QQPreparedMedia
  highway?: QQHighwayUploadPlan
  auxiliaryHighways?: Array<{ role: 'thumbnail', bytes?: string, highway: QQHighwayUploadPlan }>
}

export interface WireSendMedia {
  kind: 'image' | 'video' | 'file' | 'voice'
  name: string
  mimeType?: string
  size?: number
  md5?: string
  sha1?: string
  sha1Checkpoints?: string[]
  file10MMd5?: string
  width?: number
  height?: number
  duration?: number
  picSubType?: number
  thumbnail?: { size: number, md5: string, sha1: string, width: number, height: number }
}

export type WireUploadMedia = Omit<WireSendMedia, 'kind'> & { kind: 'image' | 'video' | 'file' }

export type WireSendPart =
  | WireTextPart
  | { type: 'media', media: WireSendMedia, prepared?: QQPreparedMedia }

export interface WireSendOptions {
  originRequestId?: string
  sticker?: QQStickerReference
  replyToId?: string
  replyToSequence?: string
}

export interface WireUnreadMentions {
  count: number
  messageSequences?: string[]
}

export interface WireDraft {
  text: string
  replyToSeq?: string
  date: number
}

export interface WireFolder {
  id: string
  title: string
  memberIds: string[]
  order: number
  system?: boolean
}

export interface WireConversationStatePatch {
  groupMsgMask?: 0 | 1 | 2 | 3 | 4
  muted?: boolean
  pinned?: boolean
  pinnedAt?: number
  unreadMark?: boolean
  unreadCount?: number
  unreadMentions?: WireUnreadMentions
  draft?: WireDraft | null
  firstUnread?: { msgSeq: string, msgTime: string } | null
}

export interface WireConversationStateUpdate {
  groupMsgMask?: 0 | 1 | 2 | 3 | 4
  muted?: boolean
  pinned?: boolean
  unreadMark?: boolean
  draft?: { text: string, replyToSeq?: string } | null
}

export interface WireMarkReadResult {
  ok: true
  unreadCount?: number
  readMessageId?: string
  firstUnread?: { msgSeq: string, msgTime: string } | null
}

export interface WireConversation {
  id: string
  kind: 'direct' | 'group'
  title: string
  peerUid: string
  peerUin: string
  chatType: QQChatType
  /** QQ 群消息提醒策略：0 未指定；1 接收并提醒；2 收进群助手；3 屏蔽；4 接收不提醒。 */
  groupMsgMask?: 0 | 1 | 2 | 3 | 4
  muted?: boolean
  pinned?: boolean
  pinnedAt?: number
  unreadMark?: boolean
  unreadMentions?: WireUnreadMentions
  draft?: WireDraft | null
  avatarUrl?: string
  avatar?: WireMedia
  participantCount?: number
  selfRole?: WireRole
  unreadCount?: number
  lastMessage?: WireMessage
  firstUnread?: { msgSeq: string, msgTime: string }
  readInboxMaxMessage?: WireMessage
}

export interface WireCallSignalEvent {
  type: 'call-signal'
  version: 1
  signal: 'incoming' | 'accept-requested' | 'refuse-requested' | 'logout-requested' | 'ended'
  media: 'voice' | 'unknown'
  callId: string
  conversation: WireConversation
  timestamp: number
}

export type WireRequestKind = 'friend' | 'group-join'
export type WireRequestStatus = 'pending' | 'accepted' | 'rejected'

export interface WireRequest {
  id: string
  kind: WireRequestKind
  status: WireRequestStatus
  requester: { id: string, name?: string, level?: number, uin?: string }
  group?: { id: string, name?: string }
  message?: string
  timestamp?: string | number
  source?: 'doubt'
  reason?: string
}

export interface WireRequestPage {
  requests: WireRequest[]
  nextCursor?: string
}

export interface WirePokeResult {
  count?: number
  message?: WireMessage
}

export interface WireReadEvent {
  type: 'read'
  conversation: WireConversation
  upToMessageId?: string
  nativeSequence?: string
  unreadCount: number
  unreadMentions?: WireUnreadMentions
  clearMentions?: boolean
  clearUnreadMark?: boolean
  timestamp: number
}

export interface WireConversationStateEvent {
  type: 'conversation-state'
  conversation: WireConversation
  patch: WireConversationStatePatch
  timestamp: number
}

export interface WireFoldersSnapshotEvent {
  type: 'folders-snapshot'
  folders: WireFolder[]
  timestamp: number
}

export interface WireBlockEvent {
  type: 'block'
  userId: string
  blocked: boolean
  timestamp: number
}

export interface WireFavoriteStickersChangedEvent {
  type: 'favorite-stickers-changed'
  packId?: string
  timestamp: number
}

export type WireEvent =
  | { type: 'message', conversation: WireConversation, message: WireMessage }
  | { type: 'message-edit', eventId: string, conversation: WireConversation, message: WireMessage }
  | { type: 'request', request: WireRequest }
  | WireCallSignalEvent
  | { type: 'voice-transcript', eventId: string, conversation: WireConversation, messageId: string, transcript: string, timestamp: number }
  | WireReadEvent
  | WireConversationStateEvent
  | WireFoldersSnapshotEvent
  | WireBlockEvent
  | WireFavoriteStickersChangedEvent
  | { type: 'message-delete', eventId: string, conversation: WireConversation, messageIds: string[], timestamp: number }
  | {
      type: 'message-reactions'
      eventId: string
      conversation: WireConversation
      target: { conversationId: string, messageId: string, targetId: string }
      context: WireReactionState
      timestamp: number
    }

const WIRE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'message', 'message-edit', 'request', 'call-signal', 'voice-transcript', 'read',
  'conversation-state', 'folders-snapshot', 'block', 'favorite-stickers-changed',
  'message-delete', 'message-reactions',
])

/** 服务端能按 `WireEvent` 处理的推送类型；更新版 bridge 新增的类型返回 `false`。 */
export function isKnownWireEventType(type: unknown): type is WireEvent['type'] {
  return typeof type === 'string' && WIRE_EVENT_TYPES.has(type)
}

export interface WireReactionDefinition {
  key: string
  title?: string
  presentation:
    | { type: 'emoji', emoticon: string }
    | {
        type: 'custom'
        alt: string
        resource: {
          version: number
          format: 'static' | 'video'
          mimeType: 'image/png' | 'video/webm'
          width: number
          height: number
          size?: number
          locator: JsonValue
        }
      }
}

export interface WireReactionAssetMeta {
  reactionKey?: string
  size: number
  version: number
  mimeType?: string
  width?: number
  height?: number
  entry?: string
  source?: 'path' | 'bundle' | 'payload'
}

export interface WireStickerAssetMeta {
  size: number
  version: number
  mimeType?: string
  width?: number
  height?: number
  source?: 'path' | 'bundle'
}

export interface WireReactionState {
  reactions: Array<{ key: string, count: number, selected?: boolean, recentActors?: Array<{ userId: string, timestamp?: number }> }>
  maxSelected: number
}

export interface WireReactionContext extends WireReactionState {
  available: WireReactionDefinition[]
}

export interface WireReactionActorPage {
  state: WireReactionState
  actors: Array<{ reactionKey: string, actor: { userId: string, timestamp?: number } }>
  nextOffset?: string
}

export interface WireMemberPage {
  members: Array<{ user: WireUser, role: WireRole }>
  total?: number
  nextCursor?: string
}
