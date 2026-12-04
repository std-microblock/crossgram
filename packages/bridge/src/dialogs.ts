import type { tl } from '@mtcute/core'
import Long from 'long'
import { RpcError, type ServerConnection } from '@mtproto-relay/mtproto'
import {
  cardUrl, IMMediaUnavailableError, IMMessageSendRejectedError, IMMessageTargetUnavailableError,
  isArticleMessage, isServiceMessage, messageMentionsUser, messagePartText, messageText, serviceActionMembers,
  serviceActionText, sessionNumericUserId, telegramMessageId, telegramReplyToMessageId,
  type IMConversation, type IMConversationMember, type IMConversationPermissions, type IMDialog, type IMDialogPage,
  type IMMedia, type IMMediaInput, type IMMediaUploadProbe,
  type IMEvent, type IMMessage, type IMMessageInput, type IMMessageServiceAction, type IMPlatform, type IMReactionActor, type IMReactionContext,
  type IMReactionDefinition, type IMReactionSummary, type IMServiceMember, type IMTextEntity, type IMTransferProgress, type IMUser,
  type IMProjectableMessage, type IMConversationMemberModeration, type JsonValue, type PlatformSession,
} from './platform.js'
import { qqMessageSequenceFromMetadata, qqReplySequenceFromMetadata } from './message-id.js'
import { jsonEquals } from './stable-json.js'
import {
  MessageActionUnavailableError, PlatformMessageActions, messageRuleAllows,
  type MessageEditResult,
} from './message-actions.js'
import { isLocalOnlyConversation, isRequestInboxConversation } from './request-inbox.js'
import { RecentPromiseCache } from './recent-promise-cache.js'
import { BoundedMap } from './bounded-map.js'
import { makeUser } from './synthetic.js'
import {
  toUser, type MessageStore, type ProjectedMessage, type SearchedMessage, type SearchPartIndexEntry,
} from './message-store.js'
import {
  filterSearchKinds, messageSearchKinds, messageSearchText, normalizeSearchTerms, partMatchesSearchKinds,
} from './message-search.js'
import { PlatformDataService } from './platform-manager.js'
import type { PlatformEventDeliveryOptions, PlatformEventPublishResult } from './platform-manager.js'
import type { IMMediaRow, IMUserRow, TlMessagePartRow } from './models.js'
import type { StagedMedia, UploadedFile, UploadManager } from './upload-manager.js'
import type { StickerRpc } from './sticker-rpc.js'
import type { ReactionRpc } from './reaction-rpc.js'
import type { TelegramResourceService } from './resource-provider.js'
import { probeImageDimensions } from './image-dimensions.js'
import { withAutoLinkEntities } from './message-entities.js'
import { getCardThumbnailFile, makeCardThumbnailPhoto, storageFileType } from './card-thumbnail.js'
import { getLinkPreviewPhotoFile, linkPreviewEditEventId, type LinkPreviewService } from './link-preview.js'
import type { DraftStore, StoredDraft } from './draft-store.js'
import type { ScheduledMessage, ScheduledMessageStore } from './scheduled-messages.js'
import { MUTE_FOREVER, type NotificationSettingsStore, type NotificationTarget } from './notification-settings.js'
import type { BlockedPeerChange, BlockedPeerStore } from './blocked-peers.js'
import { displayGroupConversationId, type ConversationMemberStore } from './conversation-members.js'
import { SystemPeerCallbackError, type SystemPeerResolution, type SystemPeerService } from './system-peer.js'
import {
  decodeDialogFilterTitle, encodeDialogFilterTitle,
  type DialogFolderStore, type StoredDialogFilter,
} from './dialog-folders.js'
import type { MessageProjectionPipeline } from './message-projection.js'
import type { SendEchoes } from './send-echoes.js'
import type { SpeechPipeline } from './speech.js'
import type { VirtualForwardContent, VirtualForwardResolver } from './virtual-forward.js'
import { convertRichMessage, markdownRichMessage, type RichMediaReference, type ResolvedRichMedia } from './rich-message.js'

type GetDialogsRequest = tl.messages.RawGetDialogsRequest
type GetPeerDialogsRequest = tl.messages.RawGetPeerDialogsRequest
type GetHistoryRequest = tl.messages.RawGetHistoryRequest
type GetMessagesRequest = tl.messages.RawGetMessagesRequest
type GetChannelMessagesRequest = Omit<tl.channels.RawGetMessagesRequest, 'id'> & {
  /** 官方 Telegram Android 的 `#93d7b347` 请求使用 `Vector<int>`。 */
  id: Array<tl.TypeInputMessage | number>
}
type SendMessageRequest = tl.messages.RawSendMessageRequest
type SendMediaRequest = tl.messages.RawSendMediaRequest
type SendMultiMediaRequest = tl.messages.RawSendMultiMediaRequest
type UploadMediaRequest = tl.messages.RawUploadMediaRequest
export interface PrepareMediaUploadRequest {
  peer: tl.TypeInputPeer
  fileId: Long
  name: string
  size: Long
  kind: string
  mimeType: string
  md5: Uint8Array
  sha1: Uint8Array
  file10mMd5: Uint8Array
  width: number
  height: number
  duration: number
}
export interface PrepareMediaUploadV2Request extends PrepareMediaUploadRequest {
  sha1Checkpoints: Uint8Array
}
export interface PrepareMediaUploadV3Request extends PrepareMediaUploadV2Request {
  thumbnail: Uint8Array
  thumbnailWidth: number
  thumbnailHeight: number
}
type HistoryWindow = Partial<GetHistoryRequest> & Pick<GetHistoryRequest, 'limit'>
type MentionReadPublisher = (
  session: PlatformSession,
  conversation: IMConversation,
  tlMessageIds: readonly number[],
  topMsgId: number | undefined,
  excludeConnection?: ServerConnection,
) => Promise<{ pts: number, ptsCount: number }>

// 客户端将 `updateMessageID(id=0)` 视为取消对应 `randomId` 占位消息的确认信号（合法消息 ID 均大于 0）。
export const CANCELLED_MESSAGE_ID = 0

/** 单设备消息 ID 索引上限（每条消息最多占 3 个 `_messageToTl` 键及各 1 个反向索引项，总内存约 60–70 MiB）。 */
const MAX_CACHED_MESSAGE_INDEX_ENTRIES = 200_000


interface MessageRef {
  peerId: string
  platformMessageId: string
  ordinal: number
  nativeSequence?: string
  /** 标记系统提示（QQ 回复灰条时需重解析到同序号的正文消息）。 */
  service?: boolean
}

interface MaterializedMessage {
  source: IMMessage
  tlId: number
  ordinal: number
  /** 持久化 `mtproto_im_message` 行 ID。 */
  storedMessageId?: number
  groupedId?: string
  media?: IMMediaRow
  mediaRows?: IMMediaRow[]
  unreadMention?: boolean
}

interface LocalSearchOptions {
  /** 限定的平台会话 ID；缺省时跨全部会话。 */
  conversationIds?: string[]
  q: string
  filter: tl.TypeMessagesFilter
  fromId?: tl.TypeInputPeer
  minDate: number
  maxDate: number
  offsetId: number
  /** 全局搜索时 `offsetId` 所属的会话。 */
  anchorPeerId?: string
  /** 全局搜索的 `offsetRate`（上一页最后一条的时间戳）。 */
  offsetRate?: number
  addOffset: number
  limit: number
  maxId: number
  minId: number
  /** 计算精确总数（需扫完整个范围），否则返回下界估计。 */
  exactCount: boolean
}

interface LocalSearchResult {
  page: MaterializedMessage[]
  count: number
  exact: boolean
  hasMore: boolean
  sliced: boolean
  /** 当前页在完整搜索结果中的偏移，供共享媒体客户端判断两端边界。 */
  offsetIdOffset?: number
}

/** 单次搜索最多向数据库取几批，防止极稀疏的过滤条件扫完整个账号。 */
const SEARCH_SCAN_ROUNDS = 10
const SEARCH_BATCH_MIN = 20
const SEARCH_BATCH_MAX = 100
const CALENDAR_PERIOD_LIMIT = 100
const POSITIONS_LIMIT = 1_000
/** 日历按 UTC+8 的自然日分组：QQ 用户几乎都在该时区，客户端按本地日期摆放时不会把同一天拆成两格。 */
const CALENDAR_UTC_OFFSET_SECONDS = 8 * 60 * 60

interface ResolvedMediaUpload {
  media: IMMediaInput
  upload: UploadedFile
}

interface ResolvedStickerInput {
  sticker: import('./sticker-provider.js').IMStickerSendPlan
  providerId: string
  stickerId: string
}

interface QQGroupMsgMaskPolicy {
  muteUntil: 0 | typeof MUTE_FOREVER
  folderId: 0 | 1
}

/** `dialogFilter` 里按会话类型筛选的四个勾选项（`bots` 属于联系人维度的一个特例）。 */
interface DialogFilterKinds {
  contacts: boolean
  nonContacts: boolean
  groups: boolean
  broadcasts: boolean
  bots: boolean
}

/** 自定义文件夹的成员判定；`unreadCount` 用于 `excludeRead`，非会话场景传 0 即视为已读。 */
type DialogFilterMatcher = (
  conversation: IMConversation,
  unreadCount: number,
) => boolean | Promise<boolean>

/** 保留 `metadata` 使内置系统 bot 在加载后仍具备 `bot` 标记与用户名。 */
function directConversationUser(conversation: IMConversation): IMUser {
  return {
    id: conversation.id,
    firstName: conversation.title,
    avatar: conversation.avatar,
    username: typeof conversation.metadata?.username === 'string' ? conversation.metadata.username : undefined,
    metadata: conversation.metadata,
  }
}

function boolObject(value: boolean): tl.TlObject {
  return { _: value ? 'boolTrue' : 'boolFalse' } as unknown as tl.TlObject
}

const QQ_GROUP_MSG_MASK = {
  UNSPECIFIED: 0,
  NOTIFY: 1,
  ASSISTANT: 2,
  SHIELD: 3,
  RECEIVE: 4,
} as const

/** QQ 群消息提醒策略映射：`NOTIFY` 留主列表，`ASSISTANT` 进归档，`RECEIVE` 留主列表且静音；其余保持本地状态。 */
const QQ_GROUP_MSG_MASK_POLICIES: Readonly<Record<number, QQGroupMsgMaskPolicy>> = {
  [QQ_GROUP_MSG_MASK.NOTIFY]: { muteUntil: 0, folderId: 0 },
  [QQ_GROUP_MSG_MASK.ASSISTANT]: { muteUntil: MUTE_FOREVER, folderId: 1 },
  [QQ_GROUP_MSG_MASK.RECEIVE]: { muteUntil: MUTE_FOREVER, folderId: 0 },
}

interface MemberPageState {
  members: IMConversationMember<any>[]
  nextCursor?: string
  total?: number
  complete: boolean
  seenCursors: Set<string>
}

export interface LegacyGetForumTopicsRequest {
  _: 'channels.getForumTopics'
  channel: tl.TypeInputChannel
  q?: string
  offsetDate: number
  offsetId: number
  offsetTopic: number
  limit: number
}

export interface LegacyGetForumTopicsByIdRequest {
  _: 'channels.getForumTopicsByID'
  channel: tl.TypeInputChannel
  topics: number[]
}

export interface BlockedPeerRpcChange extends BlockedPeerChange {
  userId: number
}

export interface GetFeaturesRequest {
  peer: tl.TypeInputPeer
}

export interface SendPokeRequest {
  peer: tl.TypeInputPeer
  userId: tl.TypeInputUser
  count: number
}

export interface CrossgramFeatures {
  /** 当前会话若支持原生戳一戳则返回该字段，缺省时客户端隐藏入口。 */
  poke?: {
    maxCount: number
  }
}

/** 单个授权会话的对话与历史消息 RPC 处理器，负责 Telegram 数字 ID 与平台字符串 ID 的双向映射。 */
export interface DialogRpcOptions {
  uploads?: UploadManager
  onTransferProgress?: (session: PlatformSession, progress: IMTransferProgress) => void | Promise<void>
  dcId?: number
  stickers?: StickerRpc
  reactions?: ReactionRpc
  resources?: TelegramResourceService
  onLocalEvent?: (
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ) => Promise<PlatformEventPublishResult>
  authKeyId?: string
  onTrace?: (format: string, ...args: unknown[]) => void
  drafts?: DraftStore
  onDraftUpdate?: (
    session: PlatformSession,
    update: tl.RawUpdateDraftMessage,
    excludeAuthKeyId?: string,
  ) => Promise<void>
  notificationSettings?: NotificationSettingsStore
  authenticatedSelfId?: number
  blockedPeers?: BlockedPeerStore
  dialogFolders?: DialogFolderStore
  systemPeers?: SystemPeerService
  messageProjection?: MessageProjectionPipeline
  sendEchoes?: SendEchoes
  scheduled?: ScheduledMessageStore
  onScheduledChange?: () => void
  conversationMembers?: ConversationMemberStore
  /** Builds Telegram link previews for messages whose text carries a bare URL. */
  linkPreviews?: LinkPreviewService
  /** Content of peers the relay projects instead of storing, e.g. merged-forward transcripts. */
  virtualForward?: VirtualForwardResolver
}

export class DialogRpc {
  private static readonly PEER_HYDRATION_TTL_MS = 5_000
  private static readonly CONTACTS_SEARCH_CACHE_TTL_MS = 60_000
  private static readonly REACTION_REFRESH_FAILURE_COOLDOWN_MS = 30_000
  private readonly _peerToTl = new Map<string, number>()
  private readonly _tlToPeer = new Map<number, string>()
  private readonly _userToTl = new Map<string, number>()
  private readonly _tlToUser = new Map<number, string>()
  private readonly _messageToTl: BoundedMap<string, number>
  private readonly _tlToMessage: BoundedMap<number, MessageRef>
  private readonly _messageOutgoingByTl: BoundedMap<number, boolean>
  private readonly _memoryMentionStates = new Map<string, Map<number, boolean>>()
  private _nextMessageId = 1
  private _pts = 1
  private readonly _sentByRandomId = new RecentPromiseCache<tl.TypeUpdates>(1_024)
  private readonly _sentMediaByRandomId = new RecentPromiseCache<tl.TypeUpdates>(1_024)
  private readonly _forwardedByRandomId = new RecentPromiseCache<tl.TypeUpdates>(1_024)
  private _selfId = 0
  private _selfUser?: IMUser
  private readonly _data?: PlatformDataService
  private readonly _store?: MessageStore
  private readonly _readInboxMaxMessageIds = new Map<string, string>()
  private readonly _conversations = new Map<string, import('./platform.js').IMConversation>()
  private readonly _peerUsers = new Map<string, tl.RawUser>()
  private readonly _pendingPeerUsers = new Map<string, Promise<tl.RawUser>>()
  private readonly _usernameByPeer = new Map<string, string>()
  private readonly _peersByUsername = new Map<string, Set<string>>()
  private readonly _pendingConversationBackfills = new Map<
    string,
    Promise<import('./platform.js').IMConversation | null>
  >()
  private readonly _storedUsers = new Map<string, IMUser<any>>()
  private readonly _platformUsers = new Map<string, IMUser<any>>()
  private readonly _pendingPlatformUsers = new Map<string, Promise<IMUser<any> | null>>()
  private readonly _contactUserIds = new Set<string>()
  private _contactsHydrated = false
  private _contactsHydration?: Promise<void>
  private _contactsCache?: { value: tl.contacts.RawContacts, at: number }
  private _contactsPending?: Promise<tl.contacts.RawContacts>
  private readonly _topicToConversation = new Map<number, string>()
  private readonly _conversationToTopic = new Map<string, number>()
  private readonly _avatarMedia = new Map<string, IMMedia<any>>()
  private readonly _memberPages = new Map<string, MemberPageState>()
  private readonly _pendingMemberPages = new Map<string, Promise<void>>()
  private readonly _reactionRefreshFailures = new Map<string, number>()
  private _folderEditQueue = Promise.resolve()
  private readonly _actions: PlatformMessageActions
  private _peersHydratedAt = 0
  private _peersHydratedPeerRevision = -1
  private _peerHydration?: Promise<void>
  private _userHydration?: Promise<void>
  private readonly _uploads?: UploadManager
  private readonly _onTransferProgress?: (session: PlatformSession, progress: IMTransferProgress) => void | Promise<void>
  private readonly _dcId: number = 1
  private readonly _stickers?: StickerRpc
  private readonly _reactions?: ReactionRpc
  private readonly _resources?: TelegramResourceService
  private readonly _onLocalEvent?: DialogRpcOptions['onLocalEvent']
  private readonly _authKeyId?: string
  private readonly _onTrace?: DialogRpcOptions['onTrace']
  private readonly _drafts?: DraftStore
  private readonly _onDraftUpdate?: DialogRpcOptions['onDraftUpdate']
  private readonly _notificationSettings?: NotificationSettingsStore
  private readonly _authenticatedSelfId?: number
  private readonly _blockedPeers?: BlockedPeerStore
  private readonly _dialogFolders?: DialogFolderStore
  private readonly _systemPeers?: SystemPeerService
  private readonly _messageProjection?: MessageProjectionPipeline
  private readonly _sendEchoes?: SendEchoes
  private readonly _scheduled?: ScheduledMessageStore
  private readonly _onScheduledChange?: () => void
  private readonly _conversationMembers?: ConversationMemberStore
  private readonly _linkPreviews?: LinkPreviewService
  private readonly _virtualForward?: VirtualForwardResolver

  constructor(
    private readonly _platform: IMPlatform<any>,
    private readonly _session: PlatformSession,
    store?: MessageStore,
    options: DialogRpcOptions = {},
  ) {
    const {
      uploads, onTransferProgress, dcId = 1, stickers, reactions, resources,
      onLocalEvent, authKeyId, onTrace, drafts, onDraftUpdate,
      notificationSettings, authenticatedSelfId, blockedPeers, dialogFolders,
      systemPeers, messageProjection, sendEchoes, scheduled, onScheduledChange,
      conversationMembers, linkPreviews, virtualForward,
    } = options
    this._uploads = uploads
    this._onTransferProgress = onTransferProgress
    this._dcId = dcId
    this._stickers = stickers
    this._reactions = reactions
    this._resources = resources
    this._onLocalEvent = onLocalEvent
    this._authKeyId = authKeyId
    this._onTrace = onTrace
    this._drafts = drafts
    this._onDraftUpdate = onDraftUpdate
    this._notificationSettings = notificationSettings
    this._authenticatedSelfId = authenticatedSelfId
    this._blockedPeers = blockedPeers
    this._dialogFolders = dialogFolders
    this._systemPeers = systemPeers
    this._messageProjection = messageProjection
    this._sendEchoes = sendEchoes
    this._scheduled = scheduled
    this._onScheduledChange = onScheduledChange
    this._conversationMembers = conversationMembers
    this._linkPreviews = linkPreviews
    this._virtualForward = virtualForward
    this._actions = new PlatformMessageActions(_platform, _session)
    // 有 `MessageStore` 时淘汰旧条目并由数据库兜底；无存储模式不可淘汰，避免重用已分配的 ID。
    const messageIndexLimit = store ? MAX_CACHED_MESSAGE_INDEX_ENTRIES : Number.POSITIVE_INFINITY
    this._messageToTl = new BoundedMap(messageIndexLimit)
    this._tlToMessage = new BoundedMap(messageIndexLimit)
    this._messageOutgoingByTl = new BoundedMap(messageIndexLimit)
    if (store) {
      this._store = store
      this._data = new PlatformDataService(
        _platform, _session, store, onTrace, undefined,
        onLocalEvent ? (event, options) => onLocalEvent(_session, event, options) : undefined,
      )
    }
  }

  async getDialogs(req: GetDialogsRequest): Promise<tl.messages.TypeDialogs> {
    const startedAt = performance.now()
    await this._hydrateUsers()
    // 客户端按随对话返回的 `user.contact` 评估分组过滤规则，且 Android 构建分组时未必先调 `contacts.getContacts`。
    await this._ensureContactsHydrated()
    const hydrateMs = performance.now() - startedAt
    const requestedOffsetPeer = req.offsetPeer._ === 'inputPeerEmpty'
      ? undefined
      : this._resolveKnownInputPeer(req.offsetPeer)
    const requestedFolderId = req.folderId
    if (requestedFolderId !== undefined && requestedFolderId < 0) {
      throw new RpcError(400, 'FOLDER_ID_INVALID')
    }
    const archivedPeerIds = await this._dialogFolders?.archivedPeerIds(
      this._session.platformSessionId,
    ) ?? new Set<string>()
    // `folder_id > 1` 是客户端建的自定义文件夹：它由 `messages.dialogFilters` 下发，
    // 成员按定义里的包含/排除规则求值；没有对应定义时与官方一致地报错。
    const customFolderMatches = requestedFolderId !== undefined && requestedFolderId > 1
      ? await this._customFolderMatcher(requestedFolderId, archivedPeerIds)
      : undefined
    const folderId = customFolderMatches
      ? undefined
      : requestedFolderId as 0 | 1 | undefined
    // 置顶会话不混入分页流（首屏前置返回或由 getPinnedDialogs 单独拉取）；按置顶数多拉一些，
    // 剔除后仍凑满一页，否则 Android 把短页当作到底、Desktop 遇到全是置顶的空页会停止翻页
    const pinnedPeerIds = new Set(await this._dialogFolders?.pinnedPeerIds(
      this._session.platformSessionId,
    ) ?? [])
    const loadAt = performance.now()
    const query = {
      limit: clampLimit(req.limit) + pinnedPeerIds.size + 1,
      afterId: requestedOffsetPeer,
    }
    // Android 拉取全局对话列表时不传 `folder_id`，并期望归档会话带 `dialog.folder_id=1` 一并返回；
    // 若过滤掉会导致单页不满，被客户端误判为已到底而不再翻页。显式传 0/1 时才按文件夹过滤。
    const unscoped = folderId === undefined && !customFolderMatches
      ? await this._loadDialogPage(query)
      : undefined
    // QQ 群消息屏蔽可将群移入归档，需始终按实际文件夹扫描；其他平台在无归档覆盖时直接走原生分页。
    const initialMain = !unscoped && !customFolderMatches
      && this._platform.platformKind !== 'qq' && folderId === 0 && !archivedPeerIds.size
      ? await this._loadDialogPage(query)
      : undefined
    const needsFolderFiltering = initialMain?.dialogs.some((dialog) =>
      this._effectiveFolderId(dialog.conversation, archivedPeerIds) !== 0)
    const loaded = unscoped ?? (initialMain && !needsFolderFiltering
      ? initialMain
      : customFolderMatches
        ? await this._loadMatchingDialogPage(query, customFolderMatches)
        : await this._loadDialogFolderPage(query, folderId as 0 | 1, archivedPeerIds))
    const loadMs = performance.now() - loadAt
    // 保持上游顺序以免末尾 offsetPeer 错位
    const folderPinned = pinnedPeerIds.size
      ? await this._pinnedDialogs(folderId, archivedPeerIds, loaded.dialogs, customFolderMatches)
      : []
    const firstPage = req.offsetPeer._ === 'inputPeerEmpty' && !req.offsetId && !req.offsetDate
    const leadingPinned = firstPage && !req.excludePinned ? folderPinned : []
    const all = [
      ...leadingPinned,
      ...loaded.dialogs.filter((dialog) => !pinnedPeerIds.has(dialog.conversation.id)),
    ]
    const usersAt = performance.now()
    await this._persistUsers(all
      .filter((dialog) => dialog.conversation.kind === 'direct')
      .map((dialog) => directConversationUser(dialog.conversation)))
    await this._syncStoredUsers(all.flatMap((dialog) => [
      ...(dialog.conversation.kind === 'direct' ? [dialog.conversation.id] : []),
      ...[dialog.lastMessage, dialog.readInboxMaxMessage]
        .flatMap((message) => message ? messageReferencedUserIds(message) : []),
    ]))
    const usersMs = performance.now() - usersAt
    for (const dialog of all) {
      this._conversations.set(dialog.conversation.id, dialog.conversation)
      this._peerId(dialog.conversation.id)
    }

    // 有存储时 `PlatformDataService` 已持久化会话预览，不可再向上游并发拉取历史消息；无存储模式仍需从历史按序分配 ID。
    if (!this._store) await Promise.all(all.map((dialog) => this._loadHistory(dialog.conversation.id)))
    const projectionsAt = performance.now()
    const dialogProjections = new Map<string, MaterializedMessage[]>()
    if (this._store) {
      const targets = all.flatMap((dialog) => [dialog.lastMessage, dialog.readInboxMaxMessage]
        .flatMap((message) => message ? [{
          conversationId: dialog.conversation.id,
          platformMessageId: message.id,
        }] : []))
      const projected = await this._store.readProjectedByPlatformIds(
        this._session.platformSessionId, targets,
      )
      // 数据库中的消息发送者可能与上游最新预览不同，需在投影前同步其持久化的用户映射。
      await this._syncStoredUsers(projected.flatMap(({ source }) => messageReferencedUserIds(source)))
      for (const stored of projected) {
        const materialized = stored.parts.map((part): MaterializedMessage => ({
          source: stored.source,
          tlId: part.tlMessageId,
          ordinal: part.ordinal,
          storedMessageId: part.messageId,
          groupedId: part.groupedId ?? undefined,
          media: stored.media.find((entry) => entry.id === part.mediaId),
          mediaRows: stored.media,
        })).sort((left, right) => right.tlId - left.tlId)
        const existing = dialogProjections.get(stored.source.conversationId) ?? []
        dialogProjections.set(stored.source.conversationId, [...existing, ...materialized])
        for (const item of materialized) this._rememberMessage(item)
      }
      await this._rememberReplyTargets(
        all.flatMap((dialog) => dialog.lastMessage ? [dialog.lastMessage] : []), false,
      )
    }
    const projectionsMs = performance.now() - projectionsAt
    const materializeAt = performance.now()
    const drafts = await this._mainDrafts()
    const unreadMentionCounts = await this._preloadUnreadMentionCounts(all.map((dialog) => dialog.conversation.id))
    const materialized = await Promise.all(all.map((dialog) =>
      this._materializeDialog(
        dialog, drafts.get(dialog.conversation.id),
        this._effectiveFolderId(dialog.conversation, archivedPeerIds) || undefined,
        dialogProjections.get(dialog.conversation.id),
        unreadMentionCounts,
      )))
    for (const item of materialized) {
      if (pinnedPeerIds.has(item.source.conversation.id)) item.dialog.pinned = true
    }
    const materializeMs = performance.now() - materializeAt
    let start = 0
    if (req.offsetPeer._ !== 'inputPeerEmpty') {
      const offsetPeer = this._resolveKnownInputPeer(req.offsetPeer)
      const index = offsetPeer === undefined ? -1 : materialized.findIndex((item) => item.source.conversation.id === offsetPeer)
      if (index >= 0) start = index + 1
    } else if (req.offsetId > 0 || req.offsetDate > 0) {
      const index = materialized.findIndex((item) =>
        item.dialog.topMessage === req.offsetId
        || item.source.lastMessage?.timestamp === req.offsetDate,
      )
      if (index >= 0) start = index + 1
    }

    // 前置的置顶会话计入 limit，页长仍能表示是否还有下一页；其后至少保留一条普通会话，
    // 因为客户端以末条会话为 offset 翻页，若末条是置顶会话会跳过上游排在它前面的会话
    const requestedLimit = clampLimit(req.limit)
    const limit = leadingPinned.length
      ? leadingPinned.length + Math.max(1, requestedLimit - leadingPinned.length)
      : requestedLimit
    const page = materialized.slice(start, start + limit)
    // 上游 total 含本文件夹的置顶会话，仅非 exclude_pinned 的首屏才返回它们
    const total = loaded.total !== undefined
      ? loaded.total - folderPinned.length + leadingPinned.length
      : loaded.nextCursor ? all.length + 1 : all.length
    const sliced = start > 0 || page.length < total
    const result = {
      _: sliced ? 'messages.dialogsSlice' : 'messages.dialogs',
      ...(sliced ? { count: total } : {}),
      dialogs: page.map((item) => item.dialog),
      messages: page.flatMap((item) => item.message ? [item.message] : []),
      chats: uniqueChats(page.flatMap((item) => item.chat ? [item.chat] : [])),
      users: uniqueUsers(page.flatMap((item) => item.users)),
    }
    const totalMs = performance.now() - startedAt
    this._onTrace?.(
      `${totalMs > 100 ? 'slow ' : ''}dialogs rpc profile loaded=%d returned=%d hydrateMs=%d loadMs=%d usersMs=%d projectionsMs=%d materializeMs=%d totalMs=%d`,
      all.length, page.length, profileMilliseconds(hydrateMs), profileMilliseconds(loadMs),
      profileMilliseconds(usersMs), profileMilliseconds(projectionsMs), profileMilliseconds(materializeMs),
      profileMilliseconds(totalMs),
    )
    return result as unknown as tl.messages.TypeDialogs
  }

  async readStoredMessage(storedMessageId: number): Promise<IMMessage | undefined> {
    return this._store?.readMessageByRowId(this._session.platformSessionId, storedMessageId)
  }

  async getPeerDialogs(req: GetPeerDialogsRequest): Promise<tl.messages.RawPeerDialogs> {
    await this._hydratePeers()
    const includesFolder = req.peers.some((peer) => peer._ === 'inputDialogPeerFolder')
    const requestedPeerIds = req.peers.flatMap((requested) => {
      if (requested._ === 'inputDialogPeerFolder' || requested._ === 'inputDialogPeerCommunity') return []
      const peerId = this._resolveKnownInputPeer(requested.peer)
      return peerId === undefined ? [] : [peerId]
    })
    const loaded = includesFolder ? await this._loadAllDialogs() : []
    const additions = requestedPeerIds.length
      ? this._store
        ? await this._store.readDialogs(this._session.platformSessionId, requestedPeerIds)
        : await this._loadDialogs({ limit: Math.max(100, req.peers.length) })
      : []
    const byId = new Map([...loaded, ...additions].map((dialog) => {
      this._peerId(dialog.conversation.id)
      return [dialog.conversation.id, dialog]
    }))
    const archive = req.peers.some((peer) => peer._ === 'inputDialogPeerFolder' && peer.folderId === 1)
      ? await this._archiveFolderDialog(loaded, true) : undefined
    const selected: IMDialog[] = []
    const seen = new Set<string>()
    const archivedPeerIds = await this._dialogFolders?.archivedPeerIds(
      this._session.platformSessionId,
    ) ?? new Set<string>()

    for (const requested of req.peers) {
      if (requested._ === 'inputDialogPeerFolder') {
        if (requested.folderId === 0) {
          for (const dialog of loaded) {
            if (this._effectiveFolderId(dialog.conversation, archivedPeerIds) !== requested.folderId) continue
            if (!seen.has(dialog.conversation.id)) selected.push(dialog)
            seen.add(dialog.conversation.id)
          }
        } else if (requested.folderId > 1) {
          // 自定义文件夹：按定义求值后返回成员，上限一条普通会话页，避免一次灌进整份列表。
          const matches = await this._customFolderMatcher(requested.folderId, archivedPeerIds)
          for (const dialog of loaded) {
            if (selected.length >= 100) break
            if (seen.has(dialog.conversation.id)) continue
            if (!await matches(dialog.conversation, dialog.unreadCount)) continue
            selected.push(dialog)
            seen.add(dialog.conversation.id)
          }
        }
        continue
      }
      if (requested._ === 'inputDialogPeerCommunity') continue
      const peerId = this._resolvePeer(requested.peer)
      const dialog = byId.get(peerId)
      if (!dialog || seen.has(peerId)) continue
      selected.push(dialog)
      seen.add(peerId)
    }

    const pinnedPeerIds = new Set(await this._dialogFolders?.pinnedPeerIds(
      this._session.platformSessionId,
    ) ?? [])
    const materialized = await this._materializePeerDialogs(selected, archivedPeerIds, pinnedPeerIds)
    return this._peerDialogsResult(materialized, archive)
  }

  /**
   * 客户端落后到无法连续补齐频道更新时，按 `updates.channelDifferenceTooLong` 的契约让它重建该频道。
   *
   * 官方服务端对「从该 pts 起的更新已被删除」的回答就是这一条：客户端收到后清空本地频道消息、
   * 用返回的 dialog（含最新 pts、top message、未读与已读边界）覆盖本地状态，再按历史重新加载。
   * 相比把几千条陈旧更新逐页灌进去，这既不会丢消息，也不会让用户翻历史时被反复拉到底部。
   */
  async channelDifferenceTooLong(
    channelId: number,
    latestPts?: number,
  ): Promise<tl.updates.RawChannelDifferenceTooLong | undefined> {
    const peerId = this._tlToPeer.get(channelId)
    if (!peerId) return undefined
    const [stored] = this._store
      ? await this._store.readDialogs(this._session.platformSessionId, [peerId])
      : []
    const dialog = stored
      ?? (await this._loadDialogs({ limit: 100 })).find((item) => item.conversation.id === peerId)
    if (!dialog) return undefined
    const materialized = await this._materializeDialog(dialog)
    const pts = latestPts ?? materialized.dialog.pts
    // 没有 pts 的对话（非频道）无法用它重置状态，交回 RPC 层按旧行为处理。
    if (pts === undefined) return undefined
    return {
      _: 'updates.channelDifferenceTooLong',
      final: true,
      dialog: { ...materialized.dialog, pts },
      messages: materialized.message ? [materialized.message] : [],
      chats: materialized.chat ? [materialized.chat] : [],
      users: materialized.users,
    }
  }

  private async _materializePeerDialogs(
    selected: readonly IMDialog[],
    archivedPeerIds: ReadonlySet<string>,
    pinnedPeerIds: ReadonlySet<string>,
  ) {
    if (!this._store) await Promise.all(selected.map((dialog) => this._loadHistory(dialog.conversation.id)))
    await this._syncStoredUsers(selected.flatMap((dialog) => [
      ...(dialog.conversation.kind === 'direct' ? [dialog.conversation.id] : []),
      ...[dialog.lastMessage, dialog.readInboxMaxMessage]
        .flatMap((message) => message ? messageReferencedUserIds(message) : []),
    ]))
    const drafts = await this._mainDrafts()
    const unreadMentionCounts = await this._preloadUnreadMentionCounts(selected.map((dialog) => dialog.conversation.id))
    const materialized = await Promise.all(selected.map((dialog) =>
      this._materializeDialog(
        dialog, drafts.get(dialog.conversation.id),
        this._effectiveFolderId(dialog.conversation, archivedPeerIds) || undefined,
        undefined,
        unreadMentionCounts,
      )))
    for (const item of materialized) {
      if (pinnedPeerIds.has(item.source.conversation.id)) item.dialog.pinned = true
    }
    return materialized
  }

  private async _peerDialogsResult(
    materialized: Awaited<ReturnType<DialogRpc['_materializePeerDialogs']>>,
    archive?: Awaited<ReturnType<DialogRpc['_archiveFolderDialog']>>,
  ): Promise<tl.messages.RawPeerDialogs> {
    const state = await this._store?.getUpdateState(this._session.platformSessionId)
    return {
      _: 'messages.peerDialogs',
      dialogs: [...(archive ? [archive.dialog] : []), ...materialized.map((item) => item.dialog)],
      messages: [...(archive?.messages ?? []), ...materialized.flatMap((item) => item.message ? [item.message] : [])],
      chats: uniqueChats([...(archive?.chats ?? []), ...materialized.flatMap((item) => item.chat ? [item.chat] : [])]),
      users: uniqueUsers([...(archive?.users ?? []), ...materialized.flatMap((item) => item.users)]),
      state: {
        _: 'updates.state', pts: state?.pts ?? this._pts, qts: state?.qts ?? 0,
        date: state?.date ?? Math.floor(Date.now() / 1000), seq: state?.seq ?? 0, unreadCount: 0,
      },
    }
  }

  async getDialogFilters(): Promise<tl.messages.RawDialogFilters> {
    await this._hydratePeers()
    const filters = await this._dialogFolders?.listFilters(this._session.platformSessionId)
      ?? [{ filterId: 0 }]
    return {
      _: 'messages.dialogFilters',
      filters: filters.map((entry): tl.TypeDialogFilter => entry.filter
        ? this._makeDialogFilter(entry.filterId, entry.filter)
        : { _: 'dialogFilterDefault' }),
    }
  }

  async updateDialogFilter(
    req: tl.messages.RawUpdateDialogFilterRequest,
  ): Promise<tl.RawUpdateDialogFilter> {
    if (!this._dialogFolders) throw new RpcError(500, 'FOLDER_STORE_UNAVAILABLE')
    await this._hydratePeers()
    validateCustomFilterId(req.id)
    if (!req.filter) {
      await this._dialogFolders.removeFilter(this._session.platformSessionId, req.id)
      return { _: 'updateDialogFilter', id: req.id }
    }
    if (req.filter._ === 'dialogFilterDefault' || req.filter.id !== req.id) {
      throw new RpcError(400, 'FILTER_ID_INVALID')
    }
    const stored = this._storeDialogFilter(req.filter)
    await this._dialogFolders.putFilter(this._session.platformSessionId, req.id, stored)
    return { _: 'updateDialogFilter', id: req.id, filter: this._makeDialogFilter(req.id, stored) }
  }

  async updateDialogFiltersOrder(
    req: tl.messages.RawUpdateDialogFiltersOrderRequest,
  ): Promise<tl.RawUpdateDialogFilterOrder> {
    if (!this._dialogFolders) throw new RpcError(500, 'FOLDER_STORE_UNAVAILABLE')
    const order = await this._dialogFolders.reorderFilters(this._session.platformSessionId, req.order)
    return { _: 'updateDialogFilterOrder', order }
  }

  async editPeerFolders(req: tl.folders.RawEditPeerFoldersRequest): Promise<tl.RawUpdates> {
    const pending = this._folderEditQueue.then(() => this._editPeerFolders(req))
    this._folderEditQueue = pending.then(() => undefined, () => undefined)
    return pending
  }

  private async _editPeerFolders(req: tl.folders.RawEditPeerFoldersRequest): Promise<tl.RawUpdates> {
    if (!this._dialogFolders) throw new RpcError(500, 'FOLDER_STORE_UNAVAILABLE')
    await this._hydratePeers()
    const peers = req.folderPeers.map((entry) => {
      if (entry.folderId !== 0 && entry.folderId !== 1) throw new RpcError(400, 'FOLDER_ID_INVALID')
      const peerId = this._resolveFolderInputPeer(entry.peer)
      if (peerId === '\u0000self') throw new RpcError(400, 'PEER_ID_INVALID')
      return { peerId, folderId: entry.folderId as 0 | 1 }
    })
    const changed = await this._dialogFolders.setPeerFolders(this._session.platformSessionId, peers)
    for (const [peerId, folderId] of new Map(peers.map((peer) => [peer.peerId, peer.folderId]))) {
      if (this._platform.platformKind !== 'qq') continue
      const conversation = this._conversations.get(peerId)
      if (conversation?.kind !== 'group') continue
      if (typeof conversation.metadata?.qqGroupMsgMask !== 'number') continue
      if (!this._platform.setConversationNotificationMask) continue
      const mask = folderId === 1 ? QQ_GROUP_MSG_MASK.ASSISTANT : QQ_GROUP_MSG_MASK.NOTIFY
      if (!changed.has(peerId) && conversation.metadata.qqGroupMsgMask === mask) continue
      try {
        await this._platform.setConversationNotificationMask(this._session, peerId, mask)
        this._conversations.set(peerId, {
          ...conversation,
          metadata: { ...conversation.metadata, qqGroupMsgMask: mask },
        })
      } catch (error) {
        this._onTrace?.('qq group mask sync failed: peer=%s mask=%d error=%s', peerId, mask, String(error))
      }
    }
    const date = Math.floor(Date.now() / 1000)
    const state = await this._store?.getUpdateState(this._session.platformSessionId)
    const pts = changed.size
      ? await this._reservePts(changed.size, date)
      : state?.pts ?? this._pts
    return {
      _: 'updates',
      updates: [{
        _: 'updateFolderPeers',
        folderPeers: peers.map((entry) => ({
          _: 'folderPeer', peer: this._conversationPeer(this._conversation(entry.peerId)),
          folderId: entry.folderId,
        })),
        pts, ptsCount: changed.size,
      }],
      users: [], chats: [], date, seq: state?.seq ?? 0,
    }
  }

  async saveDraft(req: tl.messages.RawSaveDraftRequest): Promise<tl.TlObject> {
    if (!this._drafts) throw new RpcError(500, 'DRAFT_STORE_UNAVAILABLE')
    await this._hydratePeers()
    const scope = await this._resolveDraftScope(req.peer, req.replyTo)
    this._assertWritableConversation(scope.conversationId)
    const date = Math.floor(Date.now() / 1000)
    if (hasDraftContent(req)) {
      let message = req.message
      let entities = req.entities
      let richMessage: tl.RawRichMessage | undefined
      if (req.richMessage) {
        // 图文草稿保留结构供编辑器重新打开；读取时若暂存媒体已失效会自动剔除。
        const conversion = await convertRichMessage(
          req.richMessage,
          (reference) => this._resolveDraftMedia(reference),
        )
        richMessage = {
          _: 'richMessage',
          blocks: conversion?.blocks ?? [],
          photos: conversion?.photos ?? [],
          documents: conversion?.documents ?? [],
        }
        message = conversion?.text ?? ''
        entities = undefined
      }
      const draft: tl.RawDraftMessage = {
        _: 'draftMessage',
        noWebpage: req.noWebpage,
        invertMedia: req.invertMedia,
        replyTo: req.replyTo,
        message,
        entities,
        media: richMessage ? undefined : req.media,
        richMessage,
        date,
        effect: req.effect,
        suggestedPost: req.suggestedPost,
      }
      await this._drafts.save(
        this._session.platformSessionId, scope.conversationId, scope.topMsgId, draft,
      )
      await this._publishDraft(scope.conversationId, scope.topMsgId, this._servableDraft(draft))
    } else {
      await this._drafts.remove(
        this._session.platformSessionId, scope.conversationId, scope.topMsgId,
      )
      await this._publishDraft(scope.conversationId, scope.topMsgId, {
        _: 'draftMessageEmpty', date,
      })
    }
    return { _: 'boolTrue' } as unknown as tl.TlObject
  }

  async getAllDrafts(): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const drafts = await this._drafts?.list(this._session.platformSessionId) ?? []
    const state = await this._store?.getUpdateState(this._session.platformSessionId)
    const servable = drafts.map((stored) => ({
      ...stored,
      draft: this._servableDraft(stored.draft as tl.RawDraftMessage),
    }))
    return {
      _: 'updates',
      updates: servable.map((stored) => this._makeDraftUpdate(stored)),
      users: [], chats: [],
      date: state?.date ?? Math.floor(Date.now() / 1000),
      seq: state?.seq ?? 0,
    }
  }

  async getHistory(req: GetHistoryRequest): Promise<tl.messages.TypeMessages> {
    const startedAt = performance.now()
    this._onTrace?.(
      'history rpc profile stage=start offsetId=%d addOffset=%d limit=%d',
      req.offsetId, req.addOffset, req.limit,
    )
    await this._hydratePeers()
    const hydrateMs = performance.now() - startedAt
    const peerId = this._resolvePeer(req.peer)
    return this._getHistoryForConversation(
      req, this._conversation(peerId), startedAt, hydrateMs,
    )
  }

  private async _getHistoryForConversation(
    req: GetHistoryRequest,
    conversation: IMConversation,
    startedAt: number,
    hydrateMs: number,
  ): Promise<tl.messages.TypeMessages> {
    const peerId = conversation.id
    const loadAt = performance.now()
    const all = await this._loadHistory(peerId, req)
    const loadMs = performance.now() - loadAt
    const selectAt = performance.now()
    const visible = await this._visibleMessages(all)
    const { filtered, start, page } = selectHistoryWindow(visible, req)
    const selectMs = performance.now() - selectAt
    const sendersAt = performance.now()
    const senders = await this._messageSenders(page.map((item) => item.source))
    const peerUser = conversation.kind === 'direct'
      ? [await this._getPeerUser(peerId, conversation.title)]
      : []
    const sendersMs = performance.now() - sendersAt
    const projectAt = performance.now()
    const projected = await this._projectMessages(page)
    const result = {
      _: page.length < filtered.length || start > 0 ? 'messages.messagesSlice' : 'messages.messages',
      ...(page.length < filtered.length || start > 0 ? { count: filtered.length } : {}),
      messages: projected.messages,
      topics: [],
      chats: uniqueChats([
        ...(conversation.kind === 'direct' ? [] : [this._makeChat(conversation)]),
        ...projected.chats,
      ]),
      users: uniqueUsers([...peerUser, ...senders, this._makeSelfUser()]),
    } as unknown as tl.messages.TypeMessages
    const projectMs = performance.now() - projectAt
    this._onTrace?.(
      'history rpc profile peer=%s offsetId=%d addOffset=%d limit=%d loaded=%d filtered=%d returned=%d hydrateMs=%d loadMs=%d selectMs=%d sendersMs=%d projectMs=%d totalMs=%d',
      peerId, req.offsetId, req.addOffset, req.limit, all.length, filtered.length, page.length,
      profileMilliseconds(hydrateMs), profileMilliseconds(loadMs), profileMilliseconds(selectMs),
      profileMilliseconds(sendersMs), profileMilliseconds(projectMs),
      profileMilliseconds(performance.now() - startedAt),
    )
    return result
  }

  async resolveInputConversation(peer: tl.TypeInputPeer): Promise<IMConversation> {
    await this._hydratePeers()
    return this._conversation(this._resolvePeer(peer))
  }

  /**
   * `messages.search`：只在本地投影过的消息中搜索，不再请求上游平台。
   * 支持关键词（多词 AND）、`fromId`、`minDate`/`maxDate`、`offsetId`/`addOffset`/`maxId`/`minId`、
   * 各类共享媒体过滤、`MyMentions`，以及空 peer + `PhoneCalls` 的通话记录。
   */
  async search(req: tl.messages.RawSearchRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    if (req.peer._ === 'inputPeerEmpty') {
      const result = await this._localSearch({
        q: req.q, filter: req.filter, fromId: req.fromId,
        minDate: req.minDate, maxDate: req.maxDate,
        offsetId: req.offsetId, addOffset: req.addOffset, limit: req.limit,
        maxId: req.maxId, minId: req.minId, exactCount: false,
      })
      return this._searchResponse(result, [])
    }
    const peerId = req.topMsgId
      ? await this._resolveMentionConversation(req.peer, req.topMsgId)
      : this._resolvePeer(req.peer)
    const conversation = this._conversation(peerId)
    if (!this._store) return this._searchLoadedHistory(req, peerId, conversation)
    const result = await this._localSearch({
      conversationIds: [peerId],
      q: req.q, filter: req.filter, fromId: req.fromId,
      minDate: req.minDate, maxDate: req.maxDate,
      offsetId: req.offsetId, addOffset: req.addOffset, limit: req.limit,
      maxId: req.maxId, minId: req.minId,
      exactCount: req.offsetId === 0 && req.addOffset <= 0 && req.maxId === 0,
    })
    return this._searchResponse(result, [conversation])
  }

  /** `messages.searchGlobal`：跨会话搜索，`offsetRate` 是上一页最后一条的时间戳。 */
  async searchGlobal(req: tl.messages.RawSearchGlobalRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    if (!this._store) return { _: 'messages.messages', messages: [], topics: [], chats: [], users: [this._makeSelfUser()] }
    const kindFilter = req.groupsOnly || req.usersOnly || req.broadcastsOnly
    const conversationIds = kindFilter
      ? (await this._store.listConversations(this._session.platformSessionId))
          .filter((conversation) => {
            const kind = this._conversationSearchKind(conversation)
            return (req.groupsOnly && kind === 'group')
              || (req.usersOnly && kind === 'user')
              || (req.broadcastsOnly && kind === 'broadcast')
          })
          .map((conversation) => conversation.id)
      : undefined
    let anchorPeerId: string | undefined
    if (req.offsetId > 0 && req.offsetPeer._ !== 'inputPeerEmpty') {
      try {
        anchorPeerId = this._resolvePeer(req.offsetPeer)
      } catch {
        anchorPeerId = undefined
      }
    }
    const result = await this._localSearch({
      conversationIds,
      q: req.q, filter: req.filter,
      minDate: req.minDate ?? 0,
      // offsetRate 由上一页最后一条消息的时间戳给出；没有可用锚点时退化为时间上界。
      maxDate: req.maxDate ?? 0,
      offsetId: req.offsetId, anchorPeerId, offsetRate: req.offsetRate,
      addOffset: 0, limit: req.limit, maxId: 0, minId: 0, exactCount: false,
    })
    return this._searchResponse(result, [], true)
  }

  /** `messages.searchSentMedia`：自己发过的媒体（发送面板「最近发送」）。 */
  async searchSentMedia(req: tl.messages.RawSearchSentMediaRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    if (!this._store) return { _: 'messages.messages', messages: [], topics: [], chats: [], users: [this._makeSelfUser()] }
    const result = await this._localSearch({
      q: req.q, filter: req.filter, fromId: { _: 'inputPeerSelf' },
      minDate: 0, maxDate: 0, offsetId: 0, addOffset: 0, limit: req.limit,
      maxId: 0, minId: 0, exactCount: false,
    })
    return this._searchResponse({ ...result, sliced: false }, [])
  }

  async getSearchCounters(
    req: tl.messages.RawGetSearchCountersRequest,
  ): Promise<tl.messages.RawSearchCounter[]> {
    await this._hydratePeers()
    if (!this._store || req.peer._ === 'inputPeerEmpty') {
      return req.filters.map((filter) => ({ _: 'messages.searchCounter', filter, count: 0 }))
    }
    const peerId = req.topMsgId
      ? await this._resolveMentionConversation(req.peer, req.topMsgId)
      : this._resolvePeer(req.peer)
    // 客户端一次会问 9 个过滤器的条数：把掩码并成一次聚合查询（PostgreSQL 用单条 GROUP BY 只取回
    // 几十行汇总，SQLite 复用一次分片索引扫描）再按过滤器裁剪，避免大群反复全量拉取数万条分片。
    const kindsList = req.filters.map((filter) => filterSearchKinds(filter))
    const masks = [...new Set(kindsList.filter((kinds): kinds is number => kinds !== null))]
    const needsMissedCallFilter = req.filters.some(
      (filter) => filter._ === 'inputMessagesFilterPhoneCalls' && filter.missed === true,
    )
    if (!needsMissedCallFilter) {
      const counts = masks.length
        ? await this._store.countSearchPartsMany(this._session.platformSessionId, {
            platformConversationIds: [peerId], terms: [],
          }, masks)
        : []
      const countByKinds = new Map(masks.map((mask, index) => [mask, counts[index] ?? 0]))
      return req.filters.map((filter, position) => {
        const kinds = kindsList[position]
        return { _: 'messages.searchCounter', filter, count: kinds === null ? 0 : (countByKinds.get(kinds) ?? 0) }
      })
    }
    const indexes = masks.length
      ? await this._store.searchPartIndexMany(this._session.platformSessionId, {
          platformConversationIds: [peerId], terms: [],
        }, masks)
      : []
    const entriesByKinds = new Map(masks.map((mask, index) => [mask, indexes[index]]))
    const counters: tl.messages.RawSearchCounter[] = []
    for (const [position, filter] of req.filters.entries()) {
      const kinds = kindsList[position]
      const entries = kinds === null ? undefined : entriesByKinds.get(kinds)
      const filtered = entries ? await this._filterMissedCalls(entries, filter) : undefined
      counters.push({ _: 'messages.searchCounter', filter, count: filtered?.length ?? 0 })
    }
    return counters
  }

  /**
   * `messages.getSearchResultsCalendar`：按天汇总共享媒体，供客户端日历视图使用。
   * 从 `offsetId`（或 `offsetDate`）往更早方向返回最多 100 天，每天附带当天最新的一条消息。
   */
  async getSearchResultsCalendar(
    req: tl.messages.RawGetSearchResultsCalendarRequest,
  ): Promise<tl.messages.RawSearchResultsCalendar> {
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    const conversation = this._conversation(peerId)
    const index = (await this._searchIndex(peerId, req.filter)) ?? []
    const startIndex = calendarStartIndex(index, req.offsetId, req.offsetDate)
    const periods: tl.RawSearchResultsCalendarPeriod[] = []
    const representatives: SearchPartIndexEntry[] = []
    let current: { day: number, period: tl.RawSearchResultsCalendarPeriod } | undefined
    for (const entry of index.slice(startIndex)) {
      const day = calendarDayStart(entry.timestamp)
      if (current?.day !== day) {
        if (periods.length >= CALENDAR_PERIOD_LIMIT) break
        current = {
          day,
          period: {
            _: 'searchResultsCalendarPeriod', date: day,
            minMsgId: entry.tlMessageId, maxMsgId: entry.tlMessageId, count: 0,
          },
        }
        periods.push(current.period)
        representatives.push(entry)
      }
      current.period.count++
      current.period.minMsgId = Math.min(current.period.minMsgId, entry.tlMessageId)
      current.period.maxMsgId = Math.max(current.period.maxMsgId, entry.tlMessageId)
    }
    const oldest = index.at(-1)
    const page = await this._materializeIndexEntries(representatives, req.filter)
    const users = await this._messageSenders(page.map((item) => item.source))
    const projected = await this._projectMessages(page)
    return {
      _: 'messages.searchResultsCalendar',
      count: index.length,
      minDate: oldest?.timestamp ?? 0,
      minMsgId: oldest?.tlMessageId ?? 0,
      ...(startIndex > 0 ? { offsetIdOffset: startIndex } : {}),
      periods,
      messages: projected.messages,
      chats: uniqueChats([
        ...(conversation.kind === 'direct' ? [] : [this._makeChat(conversation)]),
        ...projected.chats,
      ]),
      users: uniqueUsers([...users, this._makeSelfUser()]),
    }
  }

  /** `messages.getSearchResultsPositions`：共享媒体滚动条用的「消息 ID → 序号」映射。 */
  async getSearchResultsPositions(
    req: tl.messages.RawGetSearchResultsPositionsRequest,
  ): Promise<tl.messages.RawSearchResultsPositions> {
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    const index = (await this._searchIndex(peerId, req.filter)) ?? []
    const start = req.offsetId > 0
      ? index.findIndex((entry) => entry.tlMessageId < req.offsetId)
      : 0
    const positions = start < 0
      ? []
      : index.slice(start, start + Math.max(0, Math.min(req.limit, POSITIONS_LIMIT))).map((entry, offset) => ({
          _: 'searchResultPosition' as const,
          msgId: entry.tlMessageId,
          date: entry.timestamp,
          offset: start + offset,
        }))
    return { _: 'messages.searchResultsPositions', count: index.length, positions }
  }

  /** 共享媒体类过滤器的完整分片索引；`undefined` 表示该过滤器本地无结果。 */
  private async _searchIndex(
    peerId: string,
    filter: tl.TypeMessagesFilter,
  ): Promise<SearchPartIndexEntry[] | undefined> {
    if (!this._store) return
    const kinds = filterSearchKinds(filter)
    if (kinds === null) return
    const entries = await this._store.searchPartIndex(this._session.platformSessionId, {
      platformConversationIds: [peerId], terms: [], kinds: kinds || undefined,
    })
    return this._filterMissedCalls(entries, filter)
  }

  /** 通话记录过滤器可以只要未接来电：先取到候选分片，再按投影内容筛掉已接的。 */
  private async _filterMissedCalls(
    entries: readonly SearchPartIndexEntry[],
    filter: tl.TypeMessagesFilter,
  ): Promise<SearchPartIndexEntry[]> {
    if (filter._ !== 'inputMessagesFilterPhoneCalls' || !filter.missed || !this._store) return [...entries]
    const missed = new Set((await this._store.readProjectedByMessageIds(
      this._session.platformSessionId, entries.map((entry) => entry.messageId),
    )).filter(({ source }) => isMissedCall(source)).map(({ parts }) => parts[0]?.messageId))
    return entries.filter((entry) => missed.has(entry.messageId))
  }

  private async _materializeIndexEntries(
    entries: readonly SearchPartIndexEntry[],
    filter: tl.TypeMessagesFilter,
  ): Promise<MaterializedMessage[]> {
    if (!this._store || !entries.length) return []
    const projected = await this._store.readProjectedByMessageIds(
      this._session.platformSessionId, entries.map((entry) => entry.messageId),
    )
    const wanted = new Set(entries.map((entry) => entry.tlMessageId))
    const items = await this._materializeProjected(projected, (part) => wanted.has(part.tlMessageId))
    return items.filter((item) => wanted.has(item.tlId) && (filter._ !== 'inputMessagesFilterEmpty' || item.ordinal === 0))
  }

  private async _localSearch(options: LocalSearchOptions): Promise<LocalSearchResult> {
    const empty: LocalSearchResult = { page: [], count: 0, sliced: false, exact: true, hasMore: false }
    if (!this._store) return empty
    const kinds = filterSearchKinds(options.filter)
    if (kinds === null) return empty
    const missedCallsOnly = options.filter._ === 'inputMessagesFilterPhoneCalls' && options.filter.missed === true
    let senderUserId: number | undefined
    if (options.fromId) {
      senderUserId = this._searchSenderUserId(options.fromId)
      if (senderUserId === undefined) return empty
    }
    const query = {
      platformConversationIds: options.conversationIds,
      terms: normalizeSearchTerms(options.q),
      senderUserId,
      minTimestamp: options.minDate > 0 ? options.minDate : undefined,
      maxTimestamp: options.maxDate > 0 ? options.maxDate : undefined,
      kinds: kinds || undefined,
    }
    const singleConversation = options.conversationIds?.length === 1 ? options.conversationIds[0] : undefined
    // 共享媒体的计数/位置请求已建立同一份分片索引，直接按索引取窗口，既复用扫描，
    // 也能保留 offsetId 两侧的结果。负 addOffset 不能退化成只向旧消息扫描。
    if (singleConversation && (kinds || options.addOffset < 0)) {
      let offsetId = options.offsetId
      // 抓包中的客户端用旧的 30 位上界表示共享媒体列表起点；本项目的合法 ID 可超过它。
      // 仅在它不是实际消息锚点时兼容，不能把真实锚点或显式 maxId 一起放宽。
      if (kinds && offsetId === 0x3fffffff && !await this._store.findProjectedByTlId(
        this._session.platformSessionId, offsetId, singleConversation,
      )) offsetId = 0
      const index = (await this._filterMissedCalls(
        await this._store.searchPartIndex(this._session.platformSessionId, query), options.filter,
      )).filter((entry) =>
        (options.maxId <= 0 || entry.tlMessageId < options.maxId)
        && (options.minId <= 0 || entry.tlMessageId > options.minId))
      // offsetId 本身不包含在向旧方向的页中；负偏移从这个插入位置往更新方向移动。
      const olderIndex = offsetId > 0 ? index.findIndex((entry) => entry.tlMessageId < offsetId) : 0
      const anchor = olderIndex < 0 ? index.length : olderIndex
      const start = Math.max(0, anchor + options.addOffset)
      const limit = clampLimit(options.limit)
      const page = await this._visibleMessages(await this._materializeIndexEntries(
        index.slice(start, start + limit), options.filter,
      ))
      return {
        page, count: index.length, exact: true,
        hasMore: start + limit < index.length,
        sliced: limit === 0 || start > 0 || index.length > page.length || options.offsetId > 0,
        offsetIdOffset: Math.min(start, index.length),
      }
    }
    // Telegram 消息 ID 只在单个会话内有序，`offsetId`/`maxId`/`minId` 只用于会话内搜索。
    const upperTlId = singleConversation
      ? Math.min(...[options.offsetId, options.maxId].filter((id) => id > 0), Number.POSITIVE_INFINITY)
      : Number.POSITIVE_INFINITY
    const lowerTlId = singleConversation && options.minId > 0 ? options.minId : 0
    let before: { timestamp: number, messageId: number } | undefined
    const anchorConversation = singleConversation ?? options.anchorPeerId
    if (options.offsetId > 0 && anchorConversation) {
      const anchor = await this._store.findProjectedByTlId(
        this._session.platformSessionId, options.offsetId, anchorConversation,
      )
      const anchorMessageId = anchor?.parts[0]?.messageId
      if (anchor && anchorMessageId !== undefined) {
        // 会话内搜索把锚点消息本身也纳入扫描，由分片 ID 过滤剔除，避免相册剩余分片被跳过。
        before = {
          timestamp: anchor.source.timestamp,
          messageId: singleConversation ? anchorMessageId + 1 : anchorMessageId,
        }
      }
    }
    if (!before && !singleConversation && options.offsetRate && options.offsetRate > 0) {
      before = { timestamp: options.offsetRate + 1, messageId: 0 }
    }
    const limit = clampLimit(options.limit)
    const start = Math.max(0, options.addOffset)
    const needed = start + limit
    const collected: MaterializedMessage[] = []
    let cursor = before
    let hasMore = limit > 0
    for (let round = 0; round < SEARCH_SCAN_ROUNDS && hasMore && collected.length < needed; round++) {
      const batch = Math.min(SEARCH_BATCH_MAX, Math.max(SEARCH_BATCH_MIN, needed - collected.length + 1))
      const result = await this._store.searchMessages(this._session.platformSessionId, {
        ...query, before: cursor, limit: batch,
      })
      hasMore = result.hasMore
      const last = result.messages.at(-1)
      if (last) cursor = { timestamp: last.source.timestamp, messageId: last.messageId }
      const items = await this._materializeProjected(result.messages, (part, message) => {
        if (part.tlMessageId >= upperTlId || part.tlMessageId <= lowerTlId) return false
        if (missedCallsOnly && !isMissedCall(message.source)) return false
        if (!kinds) return part.ordinal === 0
        const media = part.mediaId === null ? undefined : message.media.find((entry) => entry.id === part.mediaId)
        return partMatchesSearchKinds((message as SearchedMessage).searchKinds, { ordinal: part.ordinal, media }, kinds)
      })
      collected.push(...await this._visibleMessages(items))
    }
    const page = collected.slice(start, start + limit)
    const more = collected.length > start + limit || hasMore
    let count: number
    let exact = false
    if (options.exactCount || limit === 0) {
      // 首页在无上下界裁剪且已经一次扫完（!more）的情况下，collected 已经是全量结果，
      // 无需再跑一遍 countSearchMessages / countSearchPartsMany。
      const exhaustedFullScope = limit > 0 && !more && start === 0
        && options.offsetId === 0 && options.maxId === 0 && options.minId === 0
      if (exhaustedFullScope) {
        count = page.length
      } else if (kinds) {
        count = (await this._store.countSearchPartsMany(this._session.platformSessionId, query, [kinds]))[0] ?? 0
      } else {
        count = await this._store.countSearchMessages(this._session.platformSessionId, query)
      }
      exact = true
    } else {
      count = start + page.length + (more ? 1 : 0)
    }
    return {
      page,
      count,
      exact,
      hasMore: more,
      sliced: more || start > 0 || options.offsetId > 0 || options.maxId > 0 || limit === 0 || count > page.length,
    }
  }

  /** `fromId` 对应的 `mtproto_im_user` 行号（与 Telegram 用户 ID 相同）。 */
  private _searchSenderUserId(peer: tl.TypeInputPeer): number | undefined {
    if (peer._ === 'inputPeerSelf') return this._selfId
    if (peer._ === 'inputPeerUser' || peer._ === 'inputPeerUserFromMessage') {
      return this._tlToUser.has(peer.userId) ? peer.userId : undefined
    }
    return undefined
  }

  private _conversationSearchKind(conversation: IMConversation): 'user' | 'group' | 'broadcast' {
    if (conversation.kind === 'direct') return 'user'
    return this._isTelegramChannel(conversation) && conversation.kind === 'channel' ? 'broadcast' : 'group'
  }

  private async _materializeProjected(
    projected: readonly ProjectedMessage[],
    accept: (part: TlMessagePartRow, message: ProjectedMessage) => boolean,
  ): Promise<MaterializedMessage[]> {
    const output: MaterializedMessage[] = []
    for (const message of projected) {
      const parts = message.parts.slice().sort((left, right) => right.tlMessageId - left.tlMessageId)
      for (const part of parts) {
        if (!accept(part, message)) continue
        const item: MaterializedMessage = {
          source: message.source,
          tlId: part.tlMessageId,
          ordinal: part.ordinal,
          storedMessageId: part.messageId,
          groupedId: part.groupedId ?? undefined,
          media: message.media.find((entry) => entry.id === part.mediaId),
          mediaRows: message.media,
        }
        this._rememberMessage(item)
        output.push(item)
      }
    }
    if (!output.length) return output
    // 投影消息实体与表情回应前，先将数据库中的用户映射同步到当前实例。
    await this._syncStoredUsers([
      ...new Set(output.map(({ source }) => source.conversationId)),
      ...output.flatMap(({ source }) => messageReferencedUserIds(source)),
    ])
    await this._rememberReplyTargets(output.map((item) => item.source))
    return output
  }

  private async _searchResponse(
    result: LocalSearchResult,
    baseConversations: readonly IMConversation[],
    global = false,
  ): Promise<tl.messages.TypeMessages> {
    const { page } = result
    const conversations = new Map(baseConversations.map((conversation) => [conversation.id, conversation]))
    for (const item of page) {
      if (!conversations.has(item.source.conversationId)) {
        conversations.set(item.source.conversationId, this._conversation(item.source.conversationId))
      }
    }
    const peerUsers = await Promise.all([...conversations.values()]
      .filter((conversation) => conversation.kind === 'direct')
      .map((conversation) => this._getPeerUser(conversation.id, conversation.title)))
    const senders = await this._messageSenders(page.map((item) => item.source))
    const projected = await this._projectMessages(page)
    const chats = uniqueChats([
      ...[...conversations.values()].flatMap((conversation) => {
        if (conversation.kind === 'direct') return []
        const parent = conversation.parentId ? this._conversation(conversation.parentId) : undefined
        return parent ? [this._makeChat(parent), this._makeChat(conversation)] : [this._makeChat(conversation)]
      }),
      ...projected.chats,
    ])
    const users = uniqueUsers([...peerUsers, ...senders, this._makeSelfUser()])
    if (!result.sliced) {
      return { _: 'messages.messages', messages: projected.messages, topics: [], chats, users }
    }
    const last = page.at(-1)
    return {
      _: 'messages.messagesSlice',
      ...(result.exact ? {} : { inexact: true }),
      count: result.count,
      ...(result.offsetIdOffset !== undefined ? { offsetIdOffset: result.offsetIdOffset } : {}),
      ...(global && result.hasMore && last ? { nextRate: last.source.timestamp } : {}),
      messages: projected.messages,
      topics: [],
      chats,
      users,
    } as tl.messages.RawMessagesSlice
  }

  /** 无持久化存储（纯内存模式）时退化为在已加载的历史窗口内过滤。 */
  private async _searchLoadedHistory(
    req: tl.messages.RawSearchRequest,
    peerId: string,
    conversation: IMConversation,
  ): Promise<tl.messages.TypeMessages> {
    const kinds = filterSearchKinds(req.filter)
    if (kinds === null) return this._emptyMessages(conversation)
    const requestedLimit = clampLimit(req.limit)
    const all = await this._loadHistory(peerId, {
      offsetId: req.offsetId, offsetDate: req.maxDate, addOffset: req.addOffset,
      limit: Math.max(1, requestedLimit), maxId: req.maxId, minId: req.minId,
    })
    const terms = normalizeSearchTerms(req.q)
    const visible = await this._visibleMessages(all)
    const filtered = visible.filter((item) => {
      if (req.offsetId > 0 && item.tlId >= req.offsetId) return false
      if (req.minDate > 0 && item.source.timestamp <= req.minDate) return false
      if (req.maxDate > 0 && item.source.timestamp >= req.maxDate) return false
      if (req.maxId > 0 && item.tlId >= req.maxId) return false
      if (req.minId > 0 && item.tlId <= req.minId) return false
      if (req.fromId && this._searchSenderUserId(req.fromId) !== (
        item.source.outgoing ? this._selfId : this._userToTl.get(item.source.senderId)
      )) return false
      const text = messageSearchText(item.source)
      if (!terms.every((term) => text.includes(term))) return false
      if (!kinds) return item.ordinal === 0
      return partMatchesSearchKinds(
        messageSearchKinds(item.source, {
          selfUserId: this._session.userId, conversationKind: conversation.kind,
        }),
        { ordinal: item.ordinal, media: item.media },
        kinds,
      )
    })
    const start = Math.max(0, req.addOffset)
    const page = filtered.slice(start, start + requestedLimit)
    return this._searchResponse({
      page,
      count: filtered.length,
      exact: true,
      hasMore: start + page.length < filtered.length,
      sliced: requestedLimit === 0 ? filtered.length > 0 : page.length < filtered.length || start > 0,
    }, [conversation])
  }

  async getUnreadMentions(
    req: tl.messages.RawGetUnreadMentionsRequest,
  ): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    const conversationId = await this._resolveMentionConversation(req.peer, req.topMsgId)
    const conversation = this._conversation(conversationId)
    const dialog = await this._mentionDialog(conversationId)
    const history = await this._visibleMessages(await this._loadHistory(conversationId, {
      limit: Math.max(100, Math.min(dialog?.unreadCount ?? 0, 1_000)),
    }))
    await this._syncMentionStates(conversationId, history, dialog?.unreadCount ?? 0)
    const mentioned = await this._unreadMentionMessages(conversationId)
    const visible = await this._visibleMessages(mentioned)
    const { filtered, page } = selectHistoryWindow(visible, {
      offsetId: req.offsetId,
      addOffset: req.addOffset,
      limit: req.limit,
      maxId: req.maxId,
      minId: req.minId,
    })
    const users = await this._messageSenders(page.map((item) => item.source))
    const projected = await this._projectMessages(page)
    return {
      _: page.length < filtered.length ? 'messages.messagesSlice' : 'messages.messages',
      ...(page.length < filtered.length ? { count: filtered.length } : {}),
      messages: projected.messages, topics: [],
      chats: uniqueChats([
        ...(conversation.kind === 'direct' ? [] : [this._makeChat(
          conversation.parentId ? this._conversation(conversation.parentId) : conversation,
        )]),
        ...projected.chats,
      ]),
      users: uniqueUsers([...users, this._makeSelfUser()]),
    } as unknown as tl.messages.TypeMessages
  }

  async readMentions(
    req: tl.messages.RawReadMentionsRequest,
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<tl.messages.RawAffectedHistory> {
    await this._hydratePeers()
    const conversationId = await this._resolveMentionConversation(req.peer, req.topMsgId)
    let changedIds: number[]
    if (this._store) {
      changedIds = await this._store.markMentionsRead(this._session.platformSessionId, conversationId)
    } else {
      changedIds = []
      const states = this._memoryMentionStates.get(conversationId)
      if (states) {
        for (const [id, unread] of states) {
          if (unread) changedIds.push(id)
          states.set(id, false)
        }
      }
    }
    const published = changedIds.length
      ? await this._publishMentionRead(
          conversationId, changedIds, req.topMsgId, excludeConnection, publishMentionRead,
        )
      : undefined
    const state = await this._store?.getUpdateState(this._session.platformSessionId)
    return {
      _: 'messages.affectedHistory',
      pts: published?.pts ?? state?.pts ?? this._pts,
      ptsCount: published?.ptsCount ?? 0,
      offset: 0,
    }
  }

  async readHistory(
    req: tl.messages.RawReadHistoryRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.messages.RawAffectedMessages> {
    await this._hydratePeers()
    const conversationId = this._resolvePeer(req.peer)
    const published = await this._markRead(conversationId, req.maxId, excludeConnection)
    const readUpdate = published && typeof published === 'object'
      ? published.updates.find(
          (update): update is tl.RawUpdateReadHistoryInbox => update._ === 'updateReadHistoryInbox',
        )
      : undefined
    if (readUpdate) {
      return { _: 'messages.affectedMessages', pts: readUpdate.pts, ptsCount: readUpdate.ptsCount }
    }
    const state = this._store ? await this._store.getUpdateState(this._session.platformSessionId) : undefined
    return { _: 'messages.affectedMessages', pts: state?.pts ?? this._pts, ptsCount: 0 }
  }

  async readMessageContents(
    req: tl.messages.RawReadMessageContentsRequest,
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<tl.messages.RawAffectedMessages> {
    await this._hydratePeers()
    const idsByConversation = new Map<string, number[]>()
    for (const tlMessageId of new Set(req.id)) {
      if (!Number.isSafeInteger(tlMessageId) || tlMessageId <= 0) continue
      const projected = this._store
        ? await this._store.findProjectedByTlId(this._session.platformSessionId, tlMessageId, undefined, 'direct')
        : undefined
      const fallbackPeerId = this._tlToMessage.get(tlMessageId)?.peerId
      const conversationId = projected?.source.conversationId
        ?? (fallbackPeerId && this._conversations.get(fallbackPeerId)?.kind === 'direct'
          ? fallbackPeerId
          : undefined)
      if (!conversationId) continue
      const ids = idsByConversation.get(conversationId) ?? []
      ids.push(tlMessageId)
      idsByConversation.set(conversationId, ids)
    }
    let lastPublished: { pts: number, ptsCount: number } | undefined
    let totalPtsCount = 0
    for (const [conversationId, ids] of idsByConversation) {
      const published = await this._markConversationMentionIdsRead(
        conversationId, ids, excludeConnection, publishMentionRead,
      )
      if (published && published.ptsCount > 0) {
        lastPublished = published
        totalPtsCount += published.ptsCount
      }
    }
    const state = await this._store?.getUpdateState(this._session.platformSessionId)
    return {
      _: 'messages.affectedMessages',
      pts: lastPublished?.pts ?? state?.pts ?? this._pts,
      ptsCount: totalPtsCount,
    }
  }

  async getScheduledHistory(
    req: tl.messages.RawGetScheduledHistoryRequest,
  ): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    const conversation = this._conversation(this._resolvePeer(req.peer))
    const rows = await this._scheduledMessages(conversation.id)
    return this._scheduledMessagesReply(conversation, rows)
  }

  async getScheduledMessages(
    req: tl.messages.RawGetScheduledMessagesRequest,
  ): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    const conversation = this._conversation(this._resolvePeer(req.peer))
    if (!this._scheduled) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const rows = await this._scheduled.byTlIds(
      this._session.platformSessionId, conversation.id, req.id,
    )
    return this._scheduledMessagesReply(conversation, rows)
  }

  /**
   * 立即发送定时消息。
   *
   * 每一行先经 `claimNow()` 认领再走普通发送路径，产生的消息会像正常发送一样落库和推送，
   * 之后标记为 sent 并从客户端可见列表中移除。调度器正在发送的行会被跳过，交给调度器推送删除。
   */
  async sendScheduledMessages(
    req: tl.messages.RawSendScheduledMessagesRequest,
  ): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const conversation = this._conversation(this._resolvePeer(req.peer))
    if (!this._scheduled) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const rows = await this._scheduled.byTlIds(
      this._session.platformSessionId, conversation.id, req.id,
    )
    if (!rows.length) throw new RpcError(400, 'MESSAGE_ID_INVALID')
    const updates: tl.TypeUpdate[] = []
    const removedIds: number[] = []
    const sentIds: number[] = []
    const owner = `send-now-${this._session.platformSessionId}`
    try {
      for (const row of rows) {
        const now = Math.floor(Date.now() / 1_000)
        if (!await this._scheduled.claimNow(row.id, owner, now)) continue
        let sent: tl.TypeUpdates
        try {
          sent = await this._sendMessage(this._scheduledSendRequest(row))
        } catch (error) {
          await this._scheduled.release(
            row.id, row.status === 'failed' ? 'failed' : 'pending',
            error instanceof Error ? error.message : String(error),
          )
          throw error
        }
        const sentUpdates = sent._ === 'updates' ? sent.updates : []
        // randomId 在定时创建时已经确认过，这里再带 `updateMessageID` 会被客户端套到早已删除的占位上。
        updates.push(...sentUpdates.filter((update) => update._ !== 'updateMessageID'))
        const newId = sentUpdates
          .map((update) => update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage'
            ? update.message.id
            : undefined)
          .find((id): id is number => id !== undefined)
        if (newId !== undefined) sentIds.push(newId)
        await this._scheduled.markSent(row.id, newId)
        removedIds.push(row.tlMessageId)
      }
    } finally {
      this._onScheduledChange?.()
    }
    updates.push({
      _: 'updateDeleteScheduledMessages',
      peer: this._conversationPeer(conversation),
      messages: removedIds,
      // sent_messages 必须与 messages 一一对应，有缺失时整体省略。
      sentMessages: sentIds.length && sentIds.length === removedIds.length ? sentIds : undefined,
    })
    return {
      _: 'updates', updates,
      users: [this._makeSelfUser()],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      date: Math.floor(Date.now() / 1_000), seq: 0,
    }
  }

  async deleteScheduledMessages(
    req: tl.messages.RawDeleteScheduledMessagesRequest,
  ): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const conversation = this._conversation(this._resolvePeer(req.peer))
    if (!this._scheduled) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const removed: number[] = []
    for (const tlMessageId of req.id) {
      if (await this._scheduled.cancel(
        this._session.platformSessionId, conversation.id, tlMessageId,
      )) removed.push(tlMessageId)
    }
    if (removed.length) this._onScheduledChange?.()
    return {
      _: 'updates', updates: [{
        _: 'updateDeleteScheduledMessages',
        peer: this._conversationPeer(conversation),
        messages: removed,
      }],
      users: [this._makeSelfUser()],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      date: Math.floor(Date.now() / 1_000), seq: 0,
    }
  }

  /**
   * 到时间后投递一条已存储的行（由调度器调用）。
   *
   * peer 按存储的会话 ID 重建，而不是用创建时客户端传入的 input peer，
   * 这样重启后也不会留下过期的 peer。
   */
  async deliverScheduled(message: ScheduledMessage): Promise<{
    sentTlMessageId?: number
    peer: tl.TypePeer
  }> {
    const conversationId = message.platformConversationId
    if (!this._conversations.has(conversationId)) {
      const stored = await this._store?.getConversation(
        this._session.platformSessionId, conversationId,
      )
      if (stored) this._conversations.set(conversationId, stored)
      else this._conversations.set(conversationId, {
        id: conversationId, kind: message.conversationKind, title: conversationId,
      })
    }
    const conversation = this._conversation(conversationId)
    if (conversation.kind === 'direct') await this._getPeerUser(conversationId)
    const result = await this._sendMessage(this._scheduledSendRequest(message))
    const resultUpdates = result._ === 'updates' ? result.updates : []
    const sentTlMessageId = resultUpdates
      .map((update) => update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage'
        ? update.message.id
        : undefined)
      .find((id): id is number => id !== undefined)
    return { sentTlMessageId, peer: this._conversationPeer(conversation) }
  }

  private _scheduledSendRequest(message: ScheduledMessage): SendMessageRequest {
    const conversation = this._conversation(message.platformConversationId)
    const peer: tl.TypeInputPeer = conversation.kind === 'direct'
      ? { _: 'inputPeerUser', userId: this._userId(conversation.id), accessHash: Long.ZERO }
      : { _: 'inputPeerChannel', channelId: this._peerId(conversation.id), accessHash: Long.ONE }
    return {
      _: 'messages.sendMessage',
      peer,
      message: message.text,
      randomId: Long.fromString(message.randomId),
      entities: (message.entities ?? undefined) as unknown as tl.TypeMessageEntity[] | undefined,
      replyTo: message.replyToMsgId
        ? { _: 'inputReplyToMessage', replyToMsgId: message.replyToMsgId }
        : undefined,
    }
  }

  private async _scheduleTextMessage(req: SendMessageRequest): Promise<tl.TypeUpdates> {
    if (!this._scheduled || !this._store) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    await this._hydratePeers()
    const conversationId = this._resolveMessageTarget(req.peer, req.replyTo)
    this._assertWritableConversation(conversationId)
    const conversation = this._conversation(conversationId)
    if (conversation.kind === 'channel' && conversation.parentId) {
      throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    }
    const dueAt = req.scheduleDate!
    if (!Number.isSafeInteger(dueAt) || dueAt <= 0) throw new RpcError(400, 'SCHEDULE_DATE_INVALID')
    const idScope = `scheduled:${this._session.platformSessionId}:${conversationId}`
    const [tlMessageId] = await this._store.allocateIds(idScope, 1)
    const replyToMsgId = req.replyTo?._ === 'inputReplyToMessage'
      ? req.replyTo.replyToMsgId
      : undefined
    const row = await this._scheduled.create({
      platformSessionId: this._session.platformSessionId,
      platformConversationId: conversationId,
      conversationKind: conversation.kind,
      tlMessageId,
      text: req.message,
      entities: (req.entities as unknown as JsonValue[] | undefined) ?? null,
      replyToMsgId,
      dueAt,
      randomId: req.randomId.toString(),
    })
    this._onScheduledChange?.()
    return {
      _: 'updates',
      updates: [
        // 客户端只靠 `updateMessageID` 把本地「发送中」的定时占位消息升级为服务端消息；
        // 缺了它占位会一直转圈，`getScheduledHistory` 再插入一份带对勾的副本，发送后也删不掉占位。
        { _: 'updateMessageID', id: tlMessageId, randomId: req.randomId },
        {
          _: 'updateNewScheduledMessage',
          message: this._scheduledMessageTl(row, conversation),
        },
      ],
      users: [this._makeSelfUser()],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      date: Math.floor(Date.now() / 1_000), seq: 0,
    }
  }

  private async _scheduledMessages(conversationId: string): Promise<ScheduledMessage[]> {
    if (!this._scheduled) return []
    return this._scheduled.list(this._session.platformSessionId, conversationId)
  }

  private _scheduledMessagesReply(
    conversation: import('./platform.js').IMConversation,
    rows: ScheduledMessage[],
  ): tl.messages.RawMessages {
    return {
      _: 'messages.messages',
      messages: rows
        .sort((left, right) => left.dueAt - right.dueAt)
        .map((row) => this._scheduledMessageTl(row, conversation)),
      topics: [],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      users: [this._makeSelfUser()],
    }
  }

  private _scheduledMessageTl(
    row: ScheduledMessage,
    conversation: import('./platform.js').IMConversation,
  ): tl.RawMessage {
    return {
      _: 'message',
      id: row.tlMessageId,
      peerId: this._conversationPeer(conversation),
      fromId: { _: 'peerUser', userId: this._selfId },
      date: row.dueAt,
      message: row.text,
      entities: (row.entities ?? undefined) as unknown as tl.TypeMessageEntity[] | undefined,
      out: true,
      replyTo: row.replyToMsgId
        ? { _: 'messageReplyHeader', replyToMsgId: row.replyToMsgId }
        : undefined,
    }
  }

  async getMessages(req: GetMessagesRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    return this._getMessages(req.id)
  }

  async getChannelMessages(req: GetChannelMessagesRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    await this._loadHistory(conversation.id, { limit: Math.max(1, req.id.length) })
    const ids = req.id.map(input => typeof input === 'number'
      ? { _: 'inputMessageID' as const, id: input }
      : input)
    return this._getMessages(ids, conversation.id)
  }

  private async _getMessages(
    ids: readonly tl.TypeInputMessage[],
    expectedPeerId?: string,
  ): Promise<tl.messages.TypeMessages> {
    const users = new Map<number, tl.RawUser>()
    const messages: tl.TypeMessage[] = []
    const projectionChats: tl.TypeChat[] = []

    for (const input of ids) {
      const requestedId = input._ === 'inputMessageID' || input._ === 'inputMessageReplyTo' ? input.id : 0
      let ref = this._tlToMessage.get(requestedId)
      const refConversation = ref ? this._conversations.get(ref.peerId) : undefined
      if (ref && (expectedPeerId
        ? ref.peerId !== expectedPeerId
        : refConversation?.kind !== 'direct')) {
        ref = undefined
      }
      if (!ref && this._store) {
        const projected = await this._store.findProjectedByTlId(
          this._session.platformSessionId,
          requestedId,
          expectedPeerId,
        )
        if (projected) {
          const conversation = this._conversations.get(projected.source.conversationId)
          const allowed = expectedPeerId
            ? projected.source.conversationId === expectedPeerId
            : conversation?.kind === 'direct'
          if (allowed) {
            for (const part of projected.parts) {
              this._rememberMessage({
                source: projected.source,
                tlId: part.tlMessageId,
                ordinal: part.ordinal,
                storedMessageId: part.messageId,
                groupedId: part.groupedId ?? undefined,
                media: projected.media.find((entry) => entry.id === part.mediaId),
                mediaRows: projected.media,
              })
            }
            ref = this._tlToMessage.get(requestedId)
          }
        }
      }
      if (!ref) {
        messages.push({ _: 'messageEmpty', id: requestedId } as tl.RawMessageEmpty)
        continue
      }
      await this._hydrateMessageConversation(ref.peerId)
      const projected = this._store
        ? await this._store.findProjectedByTlId(this._session.platformSessionId, requestedId, ref.peerId)
        : undefined
      const history = projected
        ? projected.parts.map((part): MaterializedMessage => ({
            source: projected.source,
            tlId: part.tlMessageId,
            ordinal: part.ordinal,
            storedMessageId: part.messageId,
            groupedId: part.groupedId ?? undefined,
            media: projected.media.find((entry) => entry.id === part.mediaId),
            mediaRows: projected.media,
          }))
        : await this._loadHistory(ref.peerId, { limit: 1 })
      const found = history.find((item) => item.tlId === requestedId)
      if (!found || await this._messageHidden(found.source)) {
        messages.push({ _: 'messageEmpty', id: requestedId } as tl.RawMessageEmpty)
        continue
      }
      const referencedUsers = await this._messageUsers(found.source)
      const rendered = await this._makeMessage(found)
      messages.push(rendered.message)
      projectionChats.push(...rendered.chats)
      for (const user of referencedUsers) users.set(user.id, user)
    }

    const self = this._makeSelfUser()
    users.set(self.id, self)
    const expectedConversation = expectedPeerId ? this._conversation(expectedPeerId) : undefined
    const channelPts = expectedConversation
      ? await this._channelPts(expectedConversation)
      : undefined
    return {
      _: expectedConversation ? 'messages.channelMessages' : 'messages.messages',
      ...(expectedConversation ? { pts: channelPts!, count: messages.length } : {}),
      messages, topics: [],
      chats: uniqueChats([
        ...(expectedConversation ? [this._makeChat(expectedConversation)] : []),
        ...projectionChats,
      ]),
      users: [...users.values()],
    } as unknown as tl.messages.TypeMessages
  }

  async getPinnedDialogs(folderId = 0): Promise<tl.messages.RawPeerDialogs> {
    await this._hydratePeers()
    const archivedPeerIds = await this._dialogFolders?.archivedPeerIds(
      this._session.platformSessionId,
    ) ?? new Set<string>()
    // 负数文件夹不存在；`folder_id > 1` 的自定义文件夹没有定义时，`_customFolderMatcher` 同样报 FOLDER_ID_INVALID。
    if (folderId < 0) throw new RpcError(400, 'FOLDER_ID_INVALID')
    const customFolderMatches = folderId > 1
      ? await this._customFolderMatcher(folderId, archivedPeerIds)
      : undefined
    const archive = folderId === 0 ? await this._archiveFolderDialog() : undefined
    const pinned = await this._pinnedDialogs(
      customFolderMatches ? undefined : folderId as 0 | 1, archivedPeerIds, [], customFolderMatches,
    )
    const materialized = await this._materializePeerDialogs(
      pinned, archivedPeerIds, new Set(pinned.map((dialog) => dialog.conversation.id)),
    )
    return this._peerDialogsResult(materialized, archive && {
      ...archive, dialog: { ...archive.dialog, pinned: true },
    })
  }

  /** 置顶或取消置顶一个会话，返回推送给其他设备的 update；状态未变时返回 undefined */
  async toggleDialogPin(
    req: tl.messages.RawToggleDialogPinRequest,
  ): Promise<tl.RawUpdateDialogPinned | undefined> {
    const pending = this._folderEditQueue.then(() => this._toggleDialogPin(req))
    this._folderEditQueue = pending.then(() => undefined, () => undefined)
    return pending
  }

  private async _toggleDialogPin(
    req: tl.messages.RawToggleDialogPinRequest,
  ): Promise<tl.RawUpdateDialogPinned | undefined> {
    if (!this._dialogFolders) throw new RpcError(500, 'FOLDER_STORE_UNAVAILABLE')
    // 归档文件夹始终置顶于主列表
    if (req.peer._ === 'inputDialogPeerFolder') return undefined
    if (req.peer._ !== 'inputDialogPeer') throw new RpcError(400, 'PEER_ID_INVALID')
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer.peer)
    const pinned = req.pinned === true
    const changed = await this._dialogFolders.setPeerPinned(this._session.platformSessionId, peerId, pinned)
    if (!changed) return undefined
    const archivedPeerIds = await this._dialogFolders.archivedPeerIds(this._session.platformSessionId)
    const folderId = this._effectiveFolderId(this._conversation(peerId), archivedPeerIds)
    return {
      _: 'updateDialogPinned', pinned, folderId: folderId || undefined,
      peer: { _: 'dialogPeer', peer: this._conversationPeer(this._conversation(peerId)) },
    }
  }

  /** 替换指定文件夹的置顶顺序，返回推送给其他设备的 update */
  async reorderPinnedDialogs(
    req: tl.messages.RawReorderPinnedDialogsRequest,
  ): Promise<tl.RawUpdatePinnedDialogs> {
    const pending = this._folderEditQueue.then(() => this._reorderPinnedDialogs(req))
    this._folderEditQueue = pending.then(() => undefined, () => undefined)
    return pending
  }

  private async _reorderPinnedDialogs(
    req: tl.messages.RawReorderPinnedDialogsRequest,
  ): Promise<tl.RawUpdatePinnedDialogs> {
    if (req.folderId < 0) throw new RpcError(400, 'FOLDER_ID_INVALID')
    // 自定义文件夹的置顶排序也要接受：客户端在该文件夹里排序时会带上它的 `folder_id`。
    const customFolderMatches = req.folderId > 1
      ? await this._customFolderMatcher(
        req.folderId,
        await this._dialogFolders?.archivedPeerIds(this._session.platformSessionId) ?? new Set<string>(),
      )
      : undefined
    const folderId = req.folderId as 0 | 1
    // 客户端同步对话时会发送此请求；无存储时没有可排序的置顶，返回错误会让 Android 无限重试
    if (!this._dialogFolders) return { _: 'updatePinnedDialogs', folderId: folderId || undefined, order: [] }
    await this._hydratePeers()
    const order = req.order.flatMap((entry) => {
      // 归档文件夹隐式置顶，不占用存储的位置
      if (entry._ === 'inputDialogPeerFolder') return []
      if (entry._ !== 'inputDialogPeer') throw new RpcError(400, 'PEER_ID_INVALID')
      return [this._resolvePeer(entry.peer)]
    })
    const archivedPeerIds = await this._dialogFolders.archivedPeerIds(this._session.platformSessionId)
    const pinned = await this._dialogFolders.pinnedPeerIds(this._session.platformSessionId)
    const previous: string[] = []
    for (const peerId of pinned) {
      const matches = customFolderMatches
        ? await customFolderMatches(this._conversation(peerId), 0)
        : this._effectiveFolderId(this._conversation(peerId), archivedPeerIds) === folderId
      if (matches) previous.push(peerId)
    }
    const next = await this._dialogFolders.reorderPinnedPeers(
      this._session.platformSessionId, order, previous, req.force === true,
    )
    return {
      _: 'updatePinnedDialogs', folderId: req.folderId || undefined,
      order: [
        ...(folderId === 0 && req.order.some((entry) => entry._ === 'inputDialogPeerFolder')
          ? [{ _: 'dialogPeerFolder' as const, folderId: 1 }]
          : []),
        ...next.map((peerId) => ({
          _: 'dialogPeer' as const, peer: this._conversationPeer(this._conversation(peerId)),
        })),
      ],
    }
  }

  /** 按置顶顺序读取指定文件夹的置顶会话（未在当前页中的会话从 MessageStore 补齐） */
  private async _pinnedDialogs(
    folderId: 0 | 1 | undefined,
    archivedPeerIds: ReadonlySet<string>,
    loaded: readonly IMDialog[] = [],
    customFolderMatches?: DialogFilterMatcher,
  ): Promise<IMDialog[]> {
    const pinnedPeerIds = await this._dialogFolders?.pinnedPeerIds(this._session.platformSessionId) ?? []
    if (!pinnedPeerIds.length) return []
    const byId = new Map(loaded.map((dialog) => [dialog.conversation.id, dialog]))
    const missing = pinnedPeerIds.filter((peerId) => !byId.has(peerId))
    if (missing.length && this._store) {
      for (const dialog of await this._store.readDialogs(this._session.platformSessionId, missing)) {
        byId.set(dialog.conversation.id, dialog)
      }
    }
    const selected: IMDialog[] = []
    for (const peerId of pinnedPeerIds) {
      const dialog = byId.get(peerId)
      if (!dialog) continue
      const matches = customFolderMatches
        ? await customFolderMatches(dialog.conversation, dialog.unreadCount)
        : folderId === undefined || this._effectiveFolderId(dialog.conversation, archivedPeerIds) === folderId
      if (!matches) continue
      this._conversations.set(peerId, dialog.conversation)
      this._peerId(peerId)
      selected.push(dialog)
    }
    return selected
  }

  async getContacts(): Promise<tl.contacts.RawContacts> {
    await this._hydrateUsers()
    const platformUsers: IMUser<any>[] = []
    if (this._platform.getContacts) {
      let cursor: string | undefined
      do {
        const page = await this._platform.getContacts(this._session, { cursor, limit: 500 })
        platformUsers.push(...page.users)
        for (const user of page.users) this._platformUsers.set(user.id, user)
        cursor = page.nextCursor
      } while (cursor && platformUsers.length < 100_000)
    }
    const contactUsers = platformUsers.filter((user) => user.id !== this._session.userId)
    let users: tl.RawUser[]
    if (this._platform.getContacts) {
      const resolvedUsers = contactUsers
        .sort((left, right) => left.firstName.localeCompare(right.firstName))
      await this._persistUsers(resolvedUsers)
      this._contactUserIds.clear()
      for (const user of resolvedUsers) {
        this._contactUserIds.add(user.id)
        // 兼容以 UID 或数字 UIN 作为会话键的 QQ 联系人识别。
        const numericId = user.metadata?.qq
        if (typeof numericId === 'string' && numericId) this._contactUserIds.add(numericId)
      }
      this._peerUsers.clear()
      users = resolvedUsers.map((user) => {
        this._conversations.set(user.id, { id: user.id, kind: 'direct', title: user.firstName })
        return this._makePeerUser(user)
      })
    } else {
      const directDialogs = (await this._loadDialogs({ limit: 500 }))
        .filter((dialog) => dialog.conversation.kind === 'direct')
        .sort((left, right) => left.conversation.title.localeCompare(right.conversation.title))
      this._contactUserIds.clear()
      for (const dialog of directDialogs) this._contactUserIds.add(dialog.conversation.id)
      this._peerUsers.clear()
      users = await Promise.all(directDialogs.map(async (dialog) => {
        const profile = await this._getPlatformUser(dialog.conversation.id)
        if (!profile) return this._getPeerUser(dialog.conversation.id, dialog.conversation.title)
        await this._persistUsers([profile])
        return this._makePeerUser(profile)
      }))
    }
    this._contactsHydrated = true
    const result: tl.contacts.RawContacts = {
      _: 'contacts.contacts',
      contacts: users.map((user) => ({ _: 'contact', userId: user.id, mutual: true })),
      savedCount: users.length,
      users: uniqueUsers(users),
    }
    this._contactsCache = { value: result, at: Date.now() }
    return result
  }

  /**
   * 供 `contacts.search` 复用的短缓存联系人列表：
   * 用户在全局搜索框连续输入时每次按键都会触发 `contacts.search`，复用近期结果并合并并发请求，
   * 避免每个按键都拉一次上游通讯录并触发整批 `upsertUsers` 写事务。
   */
  private async _getCachedContacts(): Promise<tl.contacts.RawContacts> {
    if (
      this._contactsCache
      && Date.now() - this._contactsCache.at < DialogRpc.CONTACTS_SEARCH_CACHE_TTL_MS
    ) {
      return this._contactsCache.value
    }
    if (this._contactsPending) return this._contactsPending
    const pending = this.getContacts()
    this._contactsPending = pending
    try {
      return await pending
    } finally {
      if (this._contactsPending === pending) this._contactsPending = undefined
    }
  }

  private async _ensureContactsHydrated(): Promise<void> {
    if (this._contactsHydrated || !this._platform.getContacts) return
    if (this._contactsHydration) return this._contactsHydration
    const pending = this.getContacts().then(() => undefined)
    this._contactsHydration = pending
    try {
      await pending
    } catch (error) {
      this._onTrace?.('contacts hydration failed: %s', String(error))
    } finally {
      if (this._contactsHydration === pending) this._contactsHydration = undefined
    }
  }

  async searchContacts(req: tl.contacts.RawSearchRequest): Promise<tl.contacts.RawFound> {
    await this._hydratePeers()
    const contacts = await this._getCachedContacts()
    const query = normalizePeerSearchQuery(req.q)
    const limit = clampLimit(req.limit)
    if (!query || limit === 0) {
      return { _: 'contacts.found', myResults: [], results: [], chats: [], users: [] }
    }

    type SearchCandidate = {
      peer: tl.TypePeer
      label: string
      searchText: string
      user?: tl.RawUser
      chat?: tl.TypeChat
    }
    const candidates: SearchCandidate[] = []
    const restrictedKinds = Boolean(req.broadcasts || req.bots)
    if (!restrictedKinds || req.bots) {
      for (const user of contacts.users) {
        if (user._ !== 'user' || req.bots && !user.bot) continue
        const platformUserId = this._tlToUser.get(user.id)
        const platformUser = platformUserId ? this._platformUsers.get(platformUserId) : undefined
        candidates.push({
          peer: { _: 'peerUser', userId: user.id },
          label: [user.firstName, user.lastName].filter(Boolean).join(' '),
          searchText: peerSearchText(
            user.firstName, user.lastName, user.username, platformUserId,
            platformUser?.metadata?.qq, platformUser?.metadata?.qqName,
          ),
          user,
        })
      }
    }
    if (!restrictedKinds || req.broadcasts) {
      for (const conversation of this._conversations.values()) {
        if (conversation.kind === 'direct' || this._isSubchannel(conversation)) continue
        if (req.broadcasts && conversation.metadata?.broadcast !== true) continue
        const chat = this._makeChat(conversation)
        candidates.push({
          peer: chat._ === 'channel' || chat._ === 'channelForbidden'
            ? { _: 'peerChannel', channelId: chat.id }
            : { _: 'peerChat', chatId: chat.id },
          label: conversation.title,
          searchText: peerSearchText(
            conversation.title, conversation.id,
            conversation.metadata?.qq, conversation.metadata?.qqName,
            conversation.metadata?.groupCode,
          ),
          chat,
        })
      }
    }

    const matched = candidates
      .map((candidate) => ({ candidate, rank: peerSearchRank(candidate, query) }))
      .filter((item) => item.rank !== undefined)
      .sort((left, right) => left.rank! - right.rank!
        || left.candidate.label.localeCompare(right.candidate.label))
      .slice(0, limit)
      .map((item) => item.candidate)
    return {
      _: 'contacts.found',
      myResults: matched.map((item) => item.peer),
      results: [],
      chats: uniqueChats(matched.flatMap((item) => item.chat ? [item.chat] : [])),
      users: uniqueUsers(matched.flatMap((item) => item.user ? [item.user] : [])),
    }
  }

  async blockPeer(req: tl.contacts.RawBlockRequest): Promise<BlockedPeerRpcChange | undefined> {
    if (req.myStoriesFrom) return
    if (!this._blockedPeers) throw new RpcError(500, 'BLOCKLIST_UNAVAILABLE')
    await this._hydratePeers()
    const platformUserId = this._resolveBlockedUser(req.id)
    if (this._platform.blockUser) await this._platform.blockUser(this._session, platformUserId, true)
    const change = await this._blockedPeers.block(this._session.platformSessionId, platformUserId)
    return { ...change, userId: this._userId(platformUserId) }
  }

  async unblockPeer(req: tl.contacts.RawUnblockRequest): Promise<BlockedPeerRpcChange | undefined> {
    if (req.myStoriesFrom) return
    if (!this._blockedPeers) throw new RpcError(500, 'BLOCKLIST_UNAVAILABLE')
    await this._hydratePeers()
    const platformUserId = this._resolveBlockedUser(req.id)
    if (this._platform.blockUser) await this._platform.blockUser(this._session, platformUserId, false)
    const change = await this._blockedPeers.unblock(this._session.platformSessionId, platformUserId)
    return { ...change, userId: this._userId(platformUserId) }
  }

  async getBlocked(req: tl.contacts.RawGetBlockedRequest): Promise<tl.contacts.TypeBlocked> {
    if (req.myStoriesFrom || !this._blockedPeers) {
      return { _: 'contacts.blocked', blocked: [], chats: [], users: [] }
    }
    await this._hydratePeers()
    const all = await this._blockedPeers.list(this._session.platformSessionId)
    const offset = Math.max(0, req.offset)
    const limit = Math.max(0, Math.min(req.limit, 500))
    const page = all.slice(offset, offset + limit)
    const users = await Promise.all(page.map((row) => this._getPeerUser(row.platformUserId)))
    const result = {
      blocked: page.map((row) => ({
        _: 'peerBlocked' as const,
        peerId: { _: 'peerUser' as const, userId: this._userId(row.platformUserId) },
        date: Math.floor(row.blockedAt.getTime() / 1000),
      })),
      chats: [],
      users: uniqueUsers(users),
    }
    return offset > 0 || offset + page.length < all.length
      ? { _: 'contacts.blockedSlice', count: all.length, ...result }
      : { _: 'contacts.blocked', ...result }
  }

  async resolveUsername(req: tl.contacts.RawResolveUsernameRequest): Promise<tl.contacts.RawResolvedPeer> {
    await this._hydratePeers()
    const systemPeer = await this._systemPeers?.resolveUsername(this._session, req.username)
    if (systemPeer) {
      const conversation = systemPeer.peer.conversation
      if (conversation.kind !== 'direct') throw new RpcError(400, 'USERNAME_NOT_OCCUPIED')
      this._conversations.set(conversation.id, conversation)
      const sourceUser = directConversationUser(conversation)
      await this._persistUsers([sourceUser])
      const user = this._makePeerUser(sourceUser)
      this._peerUsers.set(conversation.id, user)
      return {
        _: 'contacts.resolvedPeer',
        peer: { _: 'peerUser', userId: user.id },
        chats: [], users: [user],
      }
    }
    throw new RpcError(400, 'USERNAME_NOT_OCCUPIED')
  }

  async getUsers(req: tl.users.RawGetUsersRequest): Promise<tl.TypeUser[]> {
    await this._hydratePeers()
    return Promise.all(req.id.map((input) => this._getInputUser(input)))
  }

  async getFullUser(req: tl.users.RawGetFullUserRequest): Promise<tl.users.RawUserFull> {
    await this._hydratePeers()
    const user = await this._getInputUser(req.id)
    const peerId = req.id._ === 'inputUserSelf'
      ? this._session.userId
      : req.id._ === 'inputUser' || req.id._ === 'inputUserFromMessage'
        ? this._tlToUser.get(req.id.userId)
        : undefined
    let profile = peerId ? this._platformUsers.get(peerId) : undefined
    if (!profile && peerId && this._platform.getUser) {
      try {
        profile = await this._getPlatformUser(peerId) ?? undefined
      } catch {
      }
    }
    const about = profile?.about
    const commonChatsCount = peerId && peerId !== this._session.userId
      ? (await this._commonGroupConversations(peerId)).length
      : 0
    return {
      _: 'users.userFull',
      fullUser: {
        _: 'userFull',
        blocked: peerId
          ? this._blockedPeers?.isBlocked(this._session.platformSessionId, peerId) || undefined
          : undefined,
        id: user.id,
        ...(about !== undefined ? { about } : {}),
        settings: { _: 'peerSettings' },
        notifySettings: await this._peerNotifySettings(peerId ?? this._session.userId),
        // 缺少 `userFull.bot_info` 会使 Telegram Desktop 将 `BotInfo::inited` 保持为 false，在聊天打开期间死循环请求 `users.getFullUser` 并回滚未提交的静音设置。
        ...(user._ === 'user' && user.bot === true ? { botInfo: makeBotInfo(about) } : {}),
        commonChatsCount,
      },
      chats: [],
      users: [user],
    }
  }

  async getCommonChats(req: tl.messages.RawGetCommonChatsRequest): Promise<tl.messages.TypeChats> {
    await this._hydratePeers()
    await this._getInputUser(req.userId)
    const peerId = req.userId._ === 'inputUserSelf'
      ? this._session.userId
      : req.userId._ === 'inputUser' || req.userId._ === 'inputUserFromMessage'
        ? this._tlToUser.get(req.userId.userId)
        : undefined
    if (!peerId || peerId === this._session.userId) {
      return { _: 'messages.chats', chats: [] }
    }
    const all = await this._commonGroupConversations(peerId)
    const maxId = Number.isFinite(req.maxId) && req.maxId > 0 ? req.maxId : 0
    const limit = req.limit > 0 ? clampLimit(req.limit) : 100
    const filtered = maxId > 0
      ? all.filter((conversation) => this._peerId(conversation.id) < maxId)
      : all
    const chats = filtered.slice(0, limit).map((conversation) => this._makeChat(conversation))
    if (maxId > 0 || chats.length < all.length) {
      return { _: 'messages.chatsSlice', count: all.length, chats }
    }
    return { _: 'messages.chats', chats }
  }

  async getPeerSettings(req: tl.messages.RawGetPeerSettingsRequest): Promise<tl.messages.RawPeerSettings> {
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    const conversation = this._conversation(peerId)
    return {
      _: 'messages.peerSettings', settings: {
        _: 'peerSettings',
        blockContact: conversation.kind === 'direct'
          ? !this._blockedPeers?.isBlocked(this._session.platformSessionId, peerId) || undefined
          : undefined,
      },
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      users: conversation.kind === 'direct' ? [await this._getPeerUser(peerId)] : [],
    }
  }

  async getFullChannel(req: tl.channels.RawGetFullChannelRequest): Promise<tl.messages.RawChatFull> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    const pts = await this._channelPts(conversation)
    const reactionContext = await this._platform.getAvailableReactions?.(
      this._session, { conversationId: conversation.id },
    )
    return {
      _: 'messages.chatFull',
      fullChat: {
        _: 'channelFull', id: this._peerId(conversation.id), about: '',
        canViewParticipants: true,
        participantsCount: Number(conversation.metadata?.participantsCount ?? 0),
        readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
        chatPhoto: { _: 'photoEmpty', id: Long.ZERO },
        notifySettings: await this._peerNotifySettings(conversation.id), botInfo: [], pts,
        availableReactions: this._reactions?.chatReactions(conversation.id, reactionContext),
      },
      chats: [this._makeChat(conversation)], users: [this._makeSelfUser()],
    }
  }

  async getChannels(req: tl.channels.RawGetChannelsRequest): Promise<tl.messages.RawChats> {
    await this._hydratePeers()
    return {
      _: 'messages.chats',
      chats: uniqueChats(req.id.map((channel) => this._makeChat(this._resolveChannel(channel)))),
    }
  }

  async readChannelHistory(
    req: tl.channels.RawReadHistoryRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TlObject> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    await this._markRead(conversation.id, req.maxId, excludeConnection)
    return { _: 'boolTrue' } as unknown as tl.TlObject
  }

  async readChannelMessageContents(
    req: tl.channels.RawReadMessageContentsRequest,
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<tl.TlObject> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    await this._markMentionContentsRead(
      conversation.id, req.id, excludeConnection, publishMentionRead,
    )
    return { _: 'boolTrue' } as unknown as tl.TlObject
  }

  async getForumTopics(
    req: tl.messages.RawGetForumTopicsRequest | tl.messages.RawGetForumTopicsByIDRequest,
  ): Promise<tl.messages.RawForumTopics> {
    await this._hydratePeers()
    const parentId = this._resolvePeer(req.peer)
    const parent = this._conversation(parentId)
    if (parent.kind !== 'channel') throw new RpcError(400, 'CHANNEL_FORUM_MISSING')
    let count: number
    let page: Array<{ topic: tl.RawForumTopic, top: MaterializedMessage }>
    if (req._ === 'messages.getForumTopics' && this._platform.getSubdialogs) {
      if (req.offsetTopic && !this._topicToConversation.has(req.offsetTopic)) await this._ensureTopics(parentId)
      const afterId = req.offsetTopic ? this._topicToConversation.get(req.offsetTopic) : undefined
      const loaded = await this._loadSubdialogPage(parentId, { limit: clampLimit(req.limit), afterId })
      const children = loaded.dialogs.map((dialog) => dialog.conversation)
        .filter((child) => !req.q || child.title.toLowerCase().includes(req.q.toLowerCase()))
      page = await Promise.all(children.map((child) => this._materializeTopic(parent, child)))
      count = loaded.total ?? page.length
    } else {
      await this._ensureTopics(parentId)
      const children = this._subchannels(parentId)
      const selected = req._ === 'messages.getForumTopicsByID'
        ? children.filter((child) => req.topics.includes(this._conversationToTopic.get(child.id) ?? -1))
        : children.filter((child) => !req.q || child.title.toLowerCase().includes(req.q.toLowerCase()))
      const materialized = await Promise.all(selected.map((child) => this._materializeTopic(parent, child)))
      const offset = req._ === 'messages.getForumTopics'
        ? Math.max(0, materialized.findIndex((item) => item.topic.id === req.offsetTopic) + 1)
        : 0
      const limit = req._ === 'messages.getForumTopics' ? clampLimit(req.limit) : materialized.length
      page = materialized.slice(offset, offset + limit)
      count = materialized.length
    }
    const users = await this._messageSenders(page.map((item) => item.top.source))
    const pts = await this._channelPts(parent)
    const projected = await this._projectMessages(page.map((item) => item.top))
    return {
      _: 'messages.forumTopics', count,
      topics: page.map((item) => item.topic),
      messages: projected.messages,
      chats: uniqueChats([this._makeChat(parent), ...projected.chats]),
      users: uniqueUsers([...users, this._makeSelfUser()]), pts,
    }
  }

  async getLegacyForumTopics(
    req: LegacyGetForumTopicsRequest | LegacyGetForumTopicsByIdRequest,
  ): Promise<tl.messages.RawForumTopics> {
    if (req.channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
    const peer: tl.RawInputPeerChannel = {
      _: 'inputPeerChannel', channelId: req.channel.channelId, accessHash: req.channel.accessHash,
    }
    return this.getForumTopics(req._ === 'channels.getForumTopics'
      ? {
          _: 'messages.getForumTopics', peer, q: req.q,
          offsetDate: req.offsetDate, offsetId: req.offsetId,
          offsetTopic: req.offsetTopic, limit: req.limit,
        }
      : { _: 'messages.getForumTopicsByID', peer, topics: req.topics })
  }

  async getReplies(req: tl.messages.RawGetRepliesRequest): Promise<tl.messages.TypeMessages> {
    await this._hydratePeers()
    const parentId = this._resolvePeer(req.peer)
    await this._ensureTopics(parentId)
    const childId = this._topicToConversation.get(req.msgId)
    const child = childId ? this._conversation(childId) : undefined
    if (!child || child.parentId !== parentId) throw new RpcError(400, 'MSG_ID_INVALID')
    const all = await this._loadHistory(child.id, {
      offsetId: req.offsetId, offsetDate: req.offsetDate, addOffset: req.addOffset,
      limit: req.limit, maxId: req.maxId, minId: req.minId,
    })
    const visible = await this._visibleMessages(all)
    const filtered = visible.filter((item) => {
      if (req.offsetId > 0 && item.tlId >= req.offsetId) return false
      if (req.offsetDate > 0 && item.source.timestamp >= req.offsetDate) return false
      if (req.maxId > 0 && item.tlId >= req.maxId) return false
      if (req.minId > 0 && item.tlId <= req.minId) return false
      return true
    })
    const page = filtered.slice(Math.max(0, req.addOffset), Math.max(0, req.addOffset) + clampLimit(req.limit))
    const topic = (await this._materializeTopic(this._conversation(parentId), child)).topic
    const users = await this._messageSenders(page.map((item) => item.source))
    const pts = await this._channelPts(this._conversation(parentId))
    const projected = await this._projectMessages(page)
    return {
      _: 'messages.channelMessages', pts, count: filtered.length,
      messages: projected.messages, topics: [topic],
      chats: uniqueChats([this._makeChat(this._conversation(parentId)), ...projected.chats]),
      users: uniqueUsers([...users, this._makeSelfUser()]),
    }
  }

  async getChannelParticipant(
    req: tl.channels.RawGetParticipantRequest,
  ): Promise<tl.channels.RawChannelParticipant> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    const userId = req.participant._ === 'inputPeerSelf'
      ? this._session.userId
      : req.participant._ === 'inputPeerUser'
        ? this._tlToUser.get(req.participant.userId)
        : undefined
    const member = userId && this._platform.getConversationMember
      ? await this._platform.getConversationMember(this._session, { id: conversation.id }, userId)
      : (await this._allMembers(conversation.id)).find((item) => item.user.id === userId)
    if (!member) throw new RpcError(400, 'USER_NOT_PARTICIPANT')
    const groupId = displayGroupConversationId(conversation)
    if (groupId && this._conversationMembers) {
      await this._conversationMembers.recordMembers(
        this._session.platformSessionId, groupId, [member.user.id], 'member-list',
      )
    }
    return {
      _: 'channels.channelParticipant',
      participant: this._makeChannelParticipant(member),
      chats: [this._makeChat(conversation)], users: [this._makeMemberUser(member)],
    }
  }

  async getChannelParticipants(
    req: tl.channels.RawGetParticipantsRequest,
  ): Promise<tl.channels.RawChannelParticipants> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    const offset = Math.max(0, req.offset)
    const limit = Math.max(0, req.limit)
    const mentionQuery = req.filter._ === 'channelParticipantsMentions'
      ? req.filter.q?.trim()
      : undefined
    if (req.filter._ === 'channelParticipantsRecent'
      || (req.filter._ === 'channelParticipantsMentions' && !mentionQuery)) {
      const page = await this._memberPage(conversation.id, offset, limit)
      const count = page.total
        ?? (Number(conversation.metadata?.participantsCount ?? 0)
          || offset + page.members.length + (page.nextCursor ? 1 : 0))
      return {
        _: 'channels.channelParticipants', count,
        participants: page.members.map((member) => this._makeChannelParticipant(member)),
        chats: [this._makeChat(conversation)],
        users: page.members.map((member) => this._makeMemberUser(member)),
      }
    }
    // 平台接口不支持服务端过滤，需先扫描有界成员快照再按 `offset`/`limit` 切片。
    let members = await this._allMembers(conversation.id)
    if (req.filter._ === 'channelParticipantsAdmins') {
      members = members.filter((member) => member.role === 'owner' || member.role === 'administrator')
    } else if (req.filter._ === 'channelParticipantsSearch'
      || req.filter._ === 'channelParticipantsMentions') {
      const query = (req.filter.q ?? '').trim().replace(/^@/, '').toLocaleLowerCase()
      members = members.filter((member) => memberSearchText(member).includes(query))
    } else {
      members = []
    }
    const total = members.length
    members = members.slice(offset, offset + limit)
    return {
      _: 'channels.channelParticipants', count: total,
      participants: members.map((member) => this._makeChannelParticipant(member)),
      chats: [this._makeChat(conversation)], users: members.map((member) => this._makeMemberUser(member)),
    }
  }

  async editChannelAdmin(req: tl.channels.RawEditAdminRequest): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    if (!this._platform.setConversationMemberRole
      || this._platform.capabilities.members?.updateRoles !== true) {
      throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
    }
    const actor = await this._platform.getConversationMember?.(
      this._session, { id: conversation.id }, this._session.userId,
    )
    if (!actor || (actor.role !== 'owner' && actor.permissions.manageAdministrators !== true)) {
      throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
    }
    const targetId = req.userId._ === 'inputUserSelf'
      ? this._session.userId
      : req.userId._ === 'inputUser' || req.userId._ === 'inputUserFromMessage'
        ? this._tlToUser.get(req.userId.userId)
        : undefined
    if (!targetId || targetId === this._session.userId) throw new RpcError(400, 'USER_ID_INVALID')
    const target = this._platform.getConversationMember
      ? await this._platform.getConversationMember(this._session, { id: conversation.id }, targetId)
      : (await this._allMembers(conversation.id)).find((member) => member.user.id === targetId)
    if (!target) throw new RpcError(400, 'USER_NOT_PARTICIPANT')
    if (target.role === 'owner') throw new RpcError(400, 'USER_CREATOR')
    const role = hasAdminRights(req.adminRights) ? 'administrator' : 'member'
    await this._platform.setConversationMemberRole(
      this._session, { id: conversation.id }, targetId, role,
    )
    this._memberPages.delete(conversation.id)
    return {
      _: 'updates', updates: [], users: [this._makeMemberUser({ ...target, role })],
      chats: [this._makeChat(conversation)], date: Math.floor(Date.now() / 1_000), seq: 0,
    }
  }

  async editChannelBanned(req: tl.channels.RawEditBannedRequest): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const conversation = this._resolveChannel(req.channel)
    if (!this._platform.moderateConversationMember) throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
    const actor = await this._platform.getConversationMember?.(
      this._session, { id: conversation.id }, this._session.userId,
    )
    if (!actor || (actor.role !== 'owner' && actor.permissions.manageMembers !== true)) {
      throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
    }
    const targetId = req.participant._ === 'inputPeerUser' || req.participant._ === 'inputPeerUserFromMessage'
      ? this._tlToUser.get(req.participant.userId)
      : undefined
    if (!targetId || targetId === this._session.userId) throw new RpcError(400, 'USER_ID_INVALID')
    const target = this._platform.getConversationMember
      ? await this._platform.getConversationMember(this._session, { id: conversation.id }, targetId)
      : (await this._allMembers(conversation.id)).find((member) => member.user.id === targetId)
    if (!target) throw new RpcError(400, 'USER_NOT_PARTICIPANT')
    if (target.role === 'owner') throw new RpcError(400, 'USER_CREATOR')

    const rights = req.bannedRights
    const now = Math.floor(Date.now() / 1000)
    const action: IMConversationMemberModeration = rights.viewMessages
      ? { type: 'kick', rejectAddRequest: rights.untilDate === 0 }
      : rights.sendMessages && (rights.untilDate === 0 || rights.untilDate > now)
        ? { type: 'mute', untilDate: rights.untilDate || 0x7fff_ffff }
        : { type: 'unmute' }
    await this._platform.moderateConversationMember(
      this._session, { id: conversation.id }, targetId, action,
    )
    this._memberPages.delete(conversation.id)
    if (action.type === 'kick' && this._conversationMembers) {
      const groupId = displayGroupConversationId(conversation)
      if (groupId) {
        await this._conversationMembers.removeMember(this._session.platformSessionId, groupId, targetId)
      }
    }
    return {
      _: 'updates', updates: [], users: [this._makeMemberUser(target)],
      chats: [this._makeChat(conversation)], date: now, seq: 0,
    }
  }

  async getSendAs(req: tl.channels.RawGetSendAsRequest): Promise<tl.channels.RawSendAsPeers> {
    await this._hydratePeers()
    this._resolvePeer(req.peer)
    return {
      _: 'channels.sendAsPeers', peers: [{ _: 'sendAsPeer', peer: { _: 'peerUser', userId: this._selfId } }],
      chats: [], users: [this._makeSelfUser()],
    }
  }

  async sendMessage(req: SendMessageRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
    const randomId = req.randomId.toString()
    const existing = this._sentByRandomId.get(randomId)
    if (existing) return existing

    const draft = req.clearDraft ? await this._draftBeforeSend(req.peer, req.replyTo) : undefined
    const pending = this._sendMessage(req, excludeConnection).then(async (result) => {
      if (req.clearDraft) await this._clearDraftAfterSend(req.peer, req.replyTo, draft)
      return result
    })
    this._sentByRandomId.set(randomId, pending)
    return pending
  }

  async getBotCallbackAnswer(
    req: tl.messages.RawGetBotCallbackAnswerRequest,
  ): Promise<tl.messages.RawBotCallbackAnswer> {
    await this._hydratePeers()
    const conversationId = this._resolvePeer(req.peer)
    const data = Buffer.from(req.data ?? []).toString('utf8')
    const projected = await this._store?.findProjectedByTlId(
      this._session.platformSessionId, req.msgId, conversationId,
    )
    const systemPeer = projected && await this._systemPeers?.resolve(this._session, conversationId)
    if (systemPeer) {
      const button = projected.source.content.inlineKeyboard?.rows
        .flatMap((row) => row.buttons)
        .find((candidate) => candidate.type === 'callback' && candidate.data === data)
      // 已完结的系统会话消息会移除按钮，允许客户端重试交给 provider 校验终态；仍有键盘的消息则必须匹配按钮。
      if (!button && projected.source.content.inlineKeyboard) throw new RpcError(400, 'DATA_INVALID')
      try {
        const answer = await this._systemPeers!.callback(this._session, systemPeer, {
          message: projected.source,
          data,
        })
        if (answer) {
          return {
            _: 'messages.botCallbackAnswer',
            alert: answer.alert || undefined,
            hasUrl: Boolean(answer.url) || undefined,
            message: answer.message,
            url: answer.url,
            cacheTime: answer.cacheTime ?? 0,
          }
        }
      } catch (error) {
        if (error instanceof SystemPeerCallbackError) {
          if (isRequestInboxConversation(systemPeer.peer.conversation)) {
            let message: string | undefined
            switch (error.code) {
              case 'REQUEST_RESOLVE_FAILED':
                message = '请求处理或状态同步失败，请稍后重试或在 QQ 中确认。'
                break
              case 'REQUEST_RESOLVE_UNAVAILABLE':
                message = '暂时无法处理请求，请稍后重试或在 QQ 中处理。'
                break
              case 'REQUEST_STATE_CONFLICT':
                message = '请求状态已变更，请刷新收件箱后重试。'
                break
              case 'REQUEST_ID_INVALID':
                message = '请求已不存在，请刷新收件箱。'
                break
            }
            if (message) return { _: 'messages.botCallbackAnswer', alert: true, message, cacheTime: 0 }
          }
          throw new RpcError(400, error.code)
        }
        throw error
      }
    }
    if (!this._platform.clickInlineButton) throw new RpcError(400, 'BOT_RESPONSE_TIMEOUT')
    // 频道消息 ID 仅在频道内唯一，需限定在当前会话中解析。
    const remembered = this._tlToMessage.get(req.msgId)
    const peerProjection = remembered && this._belongsToDisplayPeer(remembered.peerId, conversationId)
      ? undefined
      : projected ?? await this._findPeerProjection(conversationId, req.msgId)
    const target: MessageRef | undefined = peerProjection ? {
      peerId: peerProjection.source.conversationId,
      platformMessageId: peerProjection.source.id,
      ordinal: 0,
      nativeSequence: qqMessageSequenceFromMetadata(peerProjection.source.metadata)?.toString(),
    } : remembered
    if (!target || !this._belongsToDisplayPeer(target.peerId, conversationId)) {
      throw new RpcError(400, 'MESSAGE_ID_INVALID')
    }
    const message = await this._platform.getMessage?.(
      this._session, { id: target.peerId }, target.platformMessageId,
    ) ?? peerProjection?.source
    const button = message?.content.inlineKeyboard?.rows
      .flatMap((row) => row.buttons)
      .find((candidate) => candidate.type === 'callback' && candidate.data === data)
    if (!button || button.type !== 'callback') throw new RpcError(400, 'DATA_INVALID')
    const answer = await this._platform.clickInlineButton(this._session, {
      conversationId: target.peerId,
      messageId: target.platformMessageId,
      nativeSequence: target.nativeSequence,
    }, button)
    if (answer.refresh && message) {
      // The platform resolved the button server-side (a group invite accepted):
      // republish the message without its keyboard so clients drop the button.
      await this._onLocalEvent?.(this._session, {
        type: 'message-edit',
        eventId: `inline-keyboard-refresh:${encodeURIComponent(conversationId)}:${encodeURIComponent(message.id)}`,
        conversation: this._conversation(message.conversationId),
        message: { ...message, content: { ...message.content, inlineKeyboard: undefined } },
      })
    }
    return {
      _: 'messages.botCallbackAnswer',
      alert: answer.alert || undefined,
      hasUrl: Boolean(answer.url) || undefined,
      message: answer.message,
      url: answer.url,
      cacheTime: 0,
    }
  }

  async sendMedia(req: SendMediaRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const draft = req.clearDraft ? await this._draftBeforeSend(req.peer, req.replyTo) : undefined
    return this._sendMediaOnce(req.randomId.toString(), async () => {
      const startedAt = performance.now()
      const resolved = await this._resolveSendMedia(req.media)
      const resolveMs = performance.now() - startedAt
      const parts: IMMessageInput['parts'] = []
      if (req.message) parts.push(this._inputTextPart(req.message, req.entities))
      if ('sticker' in resolved) {
        const sendAt = performance.now()
        parts.push({ type: 'sticker', sticker: resolved.sticker })
        const updates = await this._sendRichContent(
          req.peer, { parts }, [], [req.randomId], req.replyTo, excludeConnection,
        )
        const sendMs = performance.now() - sendAt
        await this._stickers?.markUsedByRef(resolved.providerId, resolved.stickerId)
        if (req.clearDraft) await this._clearDraftAfterSend(req.peer, req.replyTo, draft)
        this._traceSlowMediaRpc('sendMedia', {
          resolveMs, sendMs, totalMs: performance.now() - startedAt,
        })
        return updates
      }
      parts.push({ type: 'media', media: resolved.media })
      const sendAt = performance.now()
      const updates = await this._sendRichContent(
        req.peer, { parts }, [resolved.upload], [req.randomId], req.replyTo, excludeConnection,
      )
      const sendMs = performance.now() - sendAt
      if (req.clearDraft) await this._clearDraftAfterSend(req.peer, req.replyTo, draft)
      this._traceSlowMediaRpc('sendMedia', {
        resolveMs, sendMs, totalMs: performance.now() - startedAt,
      })
      return updates
    })
  }

  async sendMultiMedia(req: SendMultiMediaRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const randomId = req.multiMedia.map((item) => item.randomId.toString()).join(':')
    const draft = req.clearDraft ? await this._draftBeforeSend(req.peer, req.replyTo) : undefined
    return this._sendMediaOnce(randomId, async () => {
      if (!req.multiMedia.length) throw new RpcError(400, 'MEDIA_EMPTY')
      const resolved = await Promise.all(req.multiMedia.map((item) => this._resolveSendMedia(item.media)))
      if (resolved.some((item) => 'sticker' in item)) throw new RpcError(400, 'MEDIA_INVALID')
      const mediaResolved = resolved as ResolvedMediaUpload[]
      const parts: IMMessageInput['parts'] = []
      const captions = req.multiMedia.map((item) => item.message).filter(Boolean)
      if (captions.length) parts.push(this._multiMediaCaption(req.multiMedia))
      for (const item of mediaResolved) parts.push({ type: 'media', media: item.media })
      const updates = await this._sendRichContent(
        req.peer,
        { parts },
        mediaResolved.map((item) => item.upload),
        req.multiMedia.map((item) => item.randomId),
        req.replyTo,
        excludeConnection,
      )
      if (req.clearDraft) await this._clearDraftAfterSend(req.peer, req.replyTo, draft)
      return updates
    })
  }

  async deleteMessages(
    req: tl.messages.RawDeleteMessagesRequest | tl.channels.RawDeleteMessagesRequest,
    channel?: tl.TypeInputChannel,
  ): Promise<tl.messages.RawAffectedMessages> {
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    // Telegram Android 会定期发送空 `id` 列表的删除探测；直接返回空结果，避免全量刷新对话或预留 0 个 pts。
    if (!req.id.length) {
      return this._emptyDeleteResult(channel)
    }
    await this._hydratePeers(true)
    const expectedConversation = channel ? this._resolveChannel(channel).id : undefined
    const grouped = new Map<string, Array<{
      source: IMMessage<any>
      targetId: string
    }>>()
    for (const tlId of req.id) {
      const projected = await this._store.findProjectedByTlId(
        this._session.platformSessionId, tlId, expectedConversation,
        expectedConversation ? undefined : 'direct',
      )
      if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
      const ordinal = projected.parts.find((part) => part.tlMessageId === tlId)?.ordinal ?? 0
      const targets = grouped.get(projected.source.conversationId) ?? []
      targets.push({
        source: projected.source,
        targetId: projected.source.sourceIds?.[ordinal] ?? projected.source.id,
      })
      grouped.set(projected.source.conversationId, targets)
    }

    const affected = new Set<number>()
    for (const [conversationId, targets] of grouped) {
      this._assertWritableConversation(conversationId)
      const conversation = this._conversation(conversationId)
      const policy = this._platform.capabilities.messageActions?.delete
      const now = Math.floor(Date.now() / 1000)
      // QQ 灰条与所依附的正文消息共用 `msgSeq`，向上游转发撤回会误删正文消息，因此仅在本地移除。
      const notices = targets.filter(({ source }) => isServiceMessage(source))
      const messages = targets.filter(({ source }) => !isServiceMessage(source))
      const canDeleteAny = messages.length ? await this._canDeleteAnyMessage(conversationId) : false
      const allowed = messages.every(({ source }) => {
        const own = source.outgoing || source.senderId === this._session.userId
        // 群管理员撤回他人消息不受普通成员撤回时限约束。
        const rule = own || !canDeleteAny ? (own ? policy?.own : policy?.others) : {
          supported: policy?.others?.supported ?? false,
        }
        return messageRuleAllows(rule, source.timestamp, now)
      })
      if (!allowed) throw new RpcError(400, 'MESSAGE_DELETE_FORBIDDEN')
      if (messages.length) {
        try {
          await this._actions.delete(
            conversation,
            [...new Set(messages.map((target) => target.targetId))],
            req._ === 'channels.deleteMessages' || !!req.revoke,
          )
        } catch (error) {
          this._throwMessageAction(error, 'MESSAGE_DELETE_FORBIDDEN')
        }
        const deleted = await this._store.deleteMessages(
          this._session, conversation, [...new Set(messages.map((target) => target.source.id))],
        )
        deleted.tlMessageIds.forEach((id) => affected.add(id))
      }
      if (notices.length) {
        const messageIds = [...new Set(notices.map((target) => target.source.id))]
        // 经 update 管道删除并记入日志，确保同一账号的所有会话同步移除该提示。
        const published = this._onLocalEvent
          ? await this._onLocalEvent(this._session, {
              type: 'message-delete',
              eventId: `relay-notice-delete:${conversationId}:${messageIds.join(',')}:${Date.now()}`,
              conversation,
              messageIds,
              timestamp: now,
            }, this._localDelivery())
          : undefined
        const publishedIds = publishedDeletedTlMessageIds(published)
        if (publishedIds.length) {
          publishedIds.forEach((id) => affected.add(id))
        } else if (!this._onLocalEvent) {
          const deleted = await this._store.deleteMessages(this._session, conversation, messageIds)
          deleted.tlMessageIds.forEach((id) => affected.add(id))
        }
      }
    }
    const ptsCount = affected.size
    if (!ptsCount) return this._emptyDeleteResult(channel)
    const pts = await this._reservePts(
      ptsCount,
      Math.floor(Date.now() / 1000),
      expectedConversation ? this._conversation(expectedConversation) : undefined,
    )
    return { _: 'messages.affectedMessages', pts, ptsCount }
  }

  private async _emptyDeleteResult(channel?: tl.TypeInputChannel): Promise<tl.messages.RawAffectedMessages> {
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    const pts = channel && 'channelId' in channel
      ? (await this._store.getChannelUpdateState(this._session.platformSessionId, channel.channelId)).pts
      : (await this._store.getUpdateState(this._session.platformSessionId)).pts
    return { _: 'messages.affectedMessages', pts, ptsCount: 0 }
  }

  async editMessage(
    req: tl.messages.RawEditMessageRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    if (req.media) throw new RpcError(400, 'MESSAGE_EDIT_UNSUPPORTED')
    if (req.message === undefined && !req.richMessage) throw new RpcError(400, 'MESSAGE_EDIT_UNSUPPORTED')
    if (!req.richMessage && !req.message!.length) throw new RpcError(400, 'MESSAGE_EMPTY')
    if (!req.richMessage && Array.from(req.message!).length > this._platform.capabilities.send.maxTextLength) {
      throw new RpcError(400, 'MESSAGE_TOO_LONG')
    }
    await this._hydratePeers()
    const conversationId = this._resolvePeer(req.peer)
    this._assertWritableConversation(conversationId)
    const projected = await this._store.findProjectedByTlId(
      this._session.platformSessionId, req.id, conversationId,
    )
    if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
    const editPolicy = this._platform.capabilities.messageActions?.edit
    if (
      editPolicy?.maxAgeSeconds !== undefined
      && Math.floor(Date.now() / 1000) - projected.source.timestamp > editPolicy.maxAgeSeconds
      && !(await this._canEditAnyMessage(conversationId))
    ) {
      throw new RpcError(400, 'MESSAGE_EDIT_TIME_EXPIRED')
    }
    const ordinal = projected.parts.find((part) => part.tlMessageId === req.id)?.ordinal ?? 0
    const replyToNativeSequence = qqReplySequenceFromMetadata(projected.source.metadata)
    const editUploads: UploadedFile[] = []
    let content: IMMessageInput
    if (req.richMessage) {
      // 撤回重发一次只能替换一条上游物理消息，禁止编辑已被拆分为多条的消息。
      if ((projected.source.sourceIds?.length ?? 1) > 1) {
        throw new RpcError(400, 'MESSAGE_EDIT_UNSUPPORTED')
      }
      const rich = await this._richMessageContent(
        req.richMessage, editUploads, req.message, req.entities,
      )
      if (!rich) throw new RpcError(400, 'MESSAGE_EMPTY')
      this._assertSendableContent(rich)
      this._assertSendableMedia(
        rich.parts.flatMap((part) => part.type === 'media' ? [part.media] : []),
        [],
        rich.parts.some((part) => part.type === 'text' && part.text.length > 0),
      )
      content = rich
    } else {
      await this._hydrateMentionUsernames(req.message!, req.entities)
      content = { parts: [this._inputTextPart(req.message!, req.entities)] }
    }
    content = {
      ...content,
      ...(projected.source.replyToId !== undefined
        ? { replyToId: projected.source.replyToId }
        : {}),
      ...(replyToNativeSequence !== undefined
        ? { replyToNativeSequence: String(replyToNativeSequence) }
        : {}),
    }
    let edited: MessageEditResult
    try {
      edited = await this._actions.edit({
        conversationId, messageId: projected.source.id,
        targetId: projected.source.sourceIds?.[ordinal] ?? projected.source.id,
      }, content)
    } catch (error) {
      this._throwMessageAction(error, 'MESSAGE_EDIT_FORBIDDEN')
    }
    await Promise.all(editUploads.map((upload) => this._uploads?.complete(upload)))
    const conversation = this._conversation(conversationId)
    const source: IMMessage<any> = {
      ...(edited!.replacedMessageId
      ? { ...edited!.message, conversationId, outgoing: true }
      : {
          ...edited!.message,
          conversationId,
          senderId: projected.source.senderId,
          outgoing: projected.source.outgoing,
        }),
      ...(edited!.message.replyToId === undefined && projected.source.replyToId !== undefined
        ? { replyToId: projected.source.replyToId }
        : {}),
    }

    const now = source.timestamp || Math.floor(Date.now() / 1000)
    if (edited!.replacedMessageId && this._onLocalEvent) {
      const replacementKey = `${edited!.replacedMessageId}:${source.id}`
      const delivery = this._localDelivery(excludeConnection)
      const deleted = await this._onLocalEvent(this._session, {
        type: 'message-delete',
        eventId: `local-edit-replace:${replacementKey}`,
        conversation,
        messageIds: [edited!.replacedMessageId],
        timestamp: now,
      }, delivery)
      const replacement = await this._onLocalEvent(
        this._session,
        { type: 'message', conversation, message: source },
        delivery,
      )
      const payloads = [deleted, replacement]
        .map((published) => published as tl.RawUpdates | undefined)
        .filter((payload): payload is tl.RawUpdates => payload?._ === 'updates')
      if (payloads.length === 1) return payloads[0]
      if (payloads.length > 1) {
        const first = payloads[0]
        const last = payloads.at(-1)!
        return {
          _: 'updatesCombined',
          updates: payloads.flatMap((payload) => payload.updates),
          users: uniqueUsers(payloads.flatMap((payload) => payload.users) as tl.RawUser[]),
          chats: uniqueChats(payloads.flatMap((payload) => payload.chats)),
          date: last.date,
          seqStart: first.seq,
          seq: last.seq,
        }
      }
      return this._updates(conversation, [], now)
    }
    const updates: tl.TypeUpdate[] = []
    let ptsCount = 0
    if (edited!.replacedMessageId) {
      const deleted = await this._store.deleteMessages(
        this._session, conversation, [edited!.replacedMessageId],
      )
      ptsCount += deleted.tlMessageIds.length
      updates.push({
        _: this._isTelegramChannel(conversation) ? 'updateDeleteChannelMessages' : 'updateDeleteMessages',
        ...(this._isTelegramChannel(conversation) ? { channelId: this._peerId(conversationId) } : {}),
        messages: deleted.tlMessageIds, pts: 0, ptsCount: deleted.tlMessageIds.length,
      } as tl.TypeUpdate)
    }
    const persisted = await this._store.ingest(this._session, conversation, source)
    ptsCount += edited!.replacedMessageId ? persisted.projection.length : 1
    let pts = await this._reservePts(ptsCount, now, conversation) - ptsCount
    for (const update of updates) {
      if (update._ === 'updateDeleteMessages' || update._ === 'updateDeleteChannelMessages') {
        update.pts = pts += update.ptsCount
      }
    }
    if (edited!.replacedMessageId) {
      for (const part of persisted.projection) {
        const item = await this._projectedItem(part.tlMessageId, conversationId)
        updates.push({
          _: this._isTelegramChannel(conversation) ? 'updateNewChannelMessage' : 'updateNewMessage',
          message: await this._projectMessage(item), pts: ++pts, ptsCount: 1,
        } as tl.TypeUpdate)
      }
    } else {
      const item = await this._projectedItem(req.id, conversationId)
      updates.push({
        _: this._isTelegramChannel(conversation) ? 'updateEditChannelMessage' : 'updateEditMessage',
        message: await this._projectMessage(item), pts: ++pts, ptsCount: 1,
      } as tl.TypeUpdate)
    }
    return this._updates(conversation, updates, now)
  }

  async forwardMessages(
    req: tl.messages.RawForwardMessagesRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    if (req.id.length !== req.randomId.length) throw new RpcError(400, 'RANDOM_ID_INVALID')
    if (!req.randomId.length) return this._forwardMessages(req, excludeConnection)
    const randomKey = req.randomId.map((id) => id.toString()).join(':')
    const existing = this._forwardedByRandomId.get(randomKey)
    if (existing) return existing
    const pending = this._forwardMessages(req, excludeConnection)
    this._forwardedByRandomId.set(randomKey, pending)
    return pending
  }

  private async _forwardMessages(
    req: tl.messages.RawForwardMessagesRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    await this._hydratePeers()
    const toId = this._resolveMessageTarget(req.toPeer, req.replyTo)
    this._assertWritableConversation(toId)
    // 合成 peer（合并转发的聊天记录就是其中一种）的消息没有落库，`_resolvePeer`
    // 认不出来。先问投影它的插件要存档内容，拿到就按复制语义转发。
    const virtual = req.fromPeer._ === 'inputPeerEmpty'
      ? undefined
      : await this._virtualForward?.resolve(req.fromPeer, req.id)
    let fromId = req.fromPeer._ === 'inputPeerEmpty'
      ? undefined
      : virtual ? virtual.conversation.id : this._resolvePeer(req.fromPeer)
    const selected: Array<{ projected: ProjectedMessage, part: TlMessagePartRow }> = []
    if (virtual) {
      if (!virtual.messages.length) throw new RpcError(400, 'MSG_ID_INVALID')
    } else {
      for (const tlId of req.id) {
        const projected = await this._store.findProjectedByTlId(
          this._session.platformSessionId,
          tlId,
          fromId,
          fromId === undefined ? 'direct' : undefined,
        )
        if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
        if (fromId === undefined) {
          fromId = projected.source.conversationId
        } else if (projected.source.conversationId !== fromId) {
          throw new RpcError(400, 'MSG_ID_INVALID')
        }
        const part = projected.parts.find((candidate) => candidate.tlMessageId === tlId)
        if (!part) throw new RpcError(400, 'MSG_ID_INVALID')
        selected.push({ projected, part })
      }
    }
    if (!fromId) throw new RpcError(400, 'MSG_ID_INVALID')
    const systemPeer = await this._systemPeers?.resolve(this._session, toId)
    if (systemPeer) {
      return this._forwardToSystemPeer(
        systemPeer,
        virtual
          ? this._virtualForwardInput(virtual, Boolean(req.dropMediaCaptions))
          : this._systemPeerForwardInput(selected, Boolean(req.dropMediaCaptions)),
        req.randomId, excludeConnection,
      )
    }
    // 一条平台多图消息会被投影成多条 Telegram 相册消息；需按物理消息去重合并，避免重复转发或错误触发合并转发。
    // 合成 peer 没有平台消息可以原生转发，永远走复制。
    const { sourceIds, sourceMessages, requiresCopy } = virtual
      ? {
          sourceIds: virtual.messages.map((message) => message.sourceId),
          sourceMessages: virtual.messages.map((message) => message.source),
          requiresCopy: true,
        }
      : buildForwardTargets(selected, Boolean(req.dropMediaCaptions))
    let forwarded: IMMessage<any>[]
    try {
      forwarded = await this._actions.forward(
        { id: fromId }, sourceIds, { id: toId }, {
          dropAuthor: requiresCopy ? true : req.dropAuthor,
          sourceMessages,
        },
      )
    } catch (error) {
      this._throwMessageAction(error, 'MESSAGE_FORWARD_FORBIDDEN')
    }
    const conversation = this._conversation(toId)
    const publishedPayloads: tl.RawUpdates[] = []
    const projections = []
    await this._withSendEchoes(forwarded!, async () => {
      for (const output of forwarded!) {
        const source: IMMessage<any> = { ...output, conversationId: toId, outgoing: true }
        const published = await this._publishLocalMessage(toId, source, excludeConnection)
        if (published) {
          publishedPayloads.push(published)
          continue
        }
        const persisted = await this._store.ingest(this._session, conversation, source)
        projections.push(...persisted.projection)
      }
    })
    if (projections.length) {
      let pts = await this._reservePts(
        projections.length,
        Math.floor(Date.now() / 1000),
        conversation,
      ) - projections.length
      const updates: tl.TypeUpdate[] = []
      for (const part of projections) {
        const item = await this._projectedItem(part.tlMessageId, toId)
        updates.push({
          _: this._isTelegramChannel(conversation) ? 'updateNewChannelMessage' : 'updateNewMessage',
          message: await this._projectMessage(item), pts: ++pts, ptsCount: 1,
        } as tl.TypeUpdate)
      }
      publishedPayloads.push(
        this._updates(conversation, updates, Math.floor(Date.now() / 1000)) as tl.RawUpdates,
      )
    }
    const payload: tl.RawUpdates = publishedPayloads.length
      ? mergeForwardUpdates(publishedPayloads)
      : this._updates(conversation, [], Math.floor(Date.now() / 1000)) as tl.RawUpdates
    const projectedCount = payload.updates.filter((update) =>
      update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage').length
    const confirmed = this._withMessageIds(payload, req.randomId.slice(0, projectedCount))
    // 平台可能将多条转发合并为更少的消息；未配对的 `randomId` 标记为已取消，让客户端移除本地占位消息。
    for (const randomId of req.randomId.slice(projectedCount)) {
      confirmed.updates.push({ _: 'updateMessageID', id: CANCELLED_MESSAGE_ID, randomId })
    }
    return confirmed
  }

  private async _forwardToSystemPeer(
    resolution: SystemPeerResolution,
    input: IMMessageInput,
    randomIds: Long[],
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    const sent = this._systemPeers!.makeOutgoing(this._session, resolution, input)
    const source: IMMessage = {
      ...sent,
      conversationId: resolution.peer.id,
      outgoing: true,
    }
    const published = await this._withSendEchoes([source], () =>
      this._publishLocalMessage(resolution.peer.id, source, excludeConnection))
    await this._systemPeers!.receive(this._session, resolution, source, input)
    if (published) return this._confirmForwardRandomIds(published, randomIds)

    const conversation = await this._store!.getConversation(
      this._session.platformSessionId, resolution.peer.id,
    ) ?? resolution.peer.conversation
    const persisted = await this._store!.ingest(this._session, conversation, source)
    let pts = await this._reservePts(persisted.projection.length, source.timestamp, conversation)
      - persisted.projection.length
    const updates: tl.TypeUpdate[] = []
    for (const part of persisted.projection) {
      const item = await this._projectedItem(part.tlMessageId, resolution.peer.id)
      updates.push({
        _: 'updateNewMessage', message: await this._projectMessage(item), pts: ++pts, ptsCount: 1,
      })
    }
    return this._confirmForwardRandomIds(
      this._updates(conversation, updates, source.timestamp) as tl.RawUpdates,
      randomIds,
    )
  }

  private _systemPeerForwardInput(
    selected: readonly { projected: ProjectedMessage, part: TlMessagePartRow }[],
    dropMediaCaptions = false,
  ): IMMessageInput {
    const parts: IMMessageInput['parts'] = []
    const textSources = new Set<string>()
    const seenMedia = new Set<number>()
    for (const { projected, part } of selected) {
      const hasMedia = projected.media.length > 0
      if (part.ordinal === 0 && !textSources.has(projected.source.id) && !(dropMediaCaptions && hasMedia)) {
        textSources.add(projected.source.id)
        parts.push(...projected.source.content.parts.flatMap((item) => item.type === 'text' ? [item] : []))
      }
      if (part.mediaId === null || seenMedia.has(part.mediaId)) continue
      seenMedia.add(part.mediaId)
      const stored = projected.media.find((media) => media.id === part.mediaId)
      const sourcePart = stored && projected.source.content.parts[stored.partIndex]
      if (!stored || sourcePart?.type !== 'media') throw new RpcError(400, 'MEDIA_INVALID')
      parts.push({ type: 'media', media: this._mediaInputFromOrigin(sourcePart.media) })
    }
    return { parts }
  }

  /**
   * 合成 peer 的内容按复制语义变成一条发送内容。贴纸、卡片这类合成 peer 才有
   * 原样重发能力的部件留给适配器的复制转发去处理，这里只覆盖文本与媒体。
   */
  private _virtualForwardInput(
    content: VirtualForwardContent,
    dropMediaCaptions: boolean,
  ): IMMessageInput {
    const parts: IMMessageInput['parts'] = []
    for (const { source } of content.messages) {
      const media = source.content.parts.filter((part) => part.type === 'media')
      if (!(dropMediaCaptions && media.length)) {
        for (const part of source.content.parts) {
          // 卡片与嵌套转发只有一句可读的标题，复制成文本比丢掉更接近原意。
          if (part.type === 'card' || part.type === 'message-bundle') {
            const text = messagePartText(part)
            if (text) parts.push({ type: 'text', text })
            continue
          }
          if (part.type === 'text') parts.push({ ...part })
        }
      }
      for (const part of media) {
        if (part.type !== 'media') continue
        parts.push({ type: 'media', media: this._mediaInputFromOrigin(part.media) })
      }
    }
    if (!parts.length) throw new RpcError(400, 'MESSAGE_FORWARD_FORBIDDEN')
    return { parts }
  }

  private _confirmForwardRandomIds(payload: tl.RawUpdates, randomIds: Long[]): tl.RawUpdates {
    const projectedCount = payload.updates.filter((update) =>
      update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage').length
    const confirmed = this._withMessageIds(payload, randomIds.slice(0, projectedCount))
    for (const randomId of randomIds.slice(projectedCount)) {
      confirmed.updates.push({ _: 'updateMessageID', id: CANCELLED_MESSAGE_ID, randomId })
    }
    return confirmed
  }

  async uploadMedia(req: UploadMediaRequest): Promise<tl.TypeMessageMedia> {
    if (!this._uploads) throw new RpcError(400, 'MEDIA_UPLOAD_UNAVAILABLE')
    const startedAt = performance.now()
    await this._hydratePeers()
    const hydrateMs = performance.now() - startedAt
    this._resolvePeer(req.peer)
    const resolveAt = performance.now()
    const resolved = await this._resolveUploadedMedia(req.media)
    const resolveMs = performance.now() - resolveAt
    const staged: StagedMedia = {
      ...resolved, timestamp: Math.floor(Date.now() / 1000), updatedAt: Date.now(),
    }
    this._uploads.stage(staged)
    const result = makeStagedMessageMedia(staged, this._dcId)
    this._traceSlowMediaRpc('uploadMedia', {
      hydrateMs, resolveMs, totalMs: performance.now() - startedAt,
    })
    return result
  }

  async transcribeAudio(
    req: tl.messages.RawTranscribeAudioRequest,
    speech: SpeechPipeline,
  ): Promise<tl.messages.RawTranscribedAudio> {
    if (!this._store) throw new RpcError(400, 'VOICE_TRANSCRIPTION_FAILED')
    await this._hydratePeers()
    const conversationId = this._resolveMessageTarget(req.peer)
    const projected = await this._store.findProjectedByTlId(
      this._session.platformSessionId, req.msgId, conversationId,
    )
    if (!projected) throw new RpcError(400, 'MESSAGE_ID_INVALID')
    const part = projected.source.content.parts.find((item) => item.type === 'media' && item.media.voice)
    if (!part || part.type !== 'media') throw new RpcError(400, 'VOICE_TRANSCRIPTION_FAILED')
    const existing = part.media.transcript?.trim()
    const result = existing ? { text: existing } : await speech.transcribe({
      platform: this._platform,
      session: this._session,
      conversation: this._conversation(conversationId),
      message: projected.source,
      media: part.media,
    })
    const text = result?.text.trim()
    if (!text) throw new RpcError(400, 'VOICE_TRANSCRIPTION_FAILED')
    return {
      _: 'messages.transcribedAudio', pending: false,
      transcriptionId: Long.fromNumber(req.msgId), text,
    }
  }

  async getFile(req: tl.upload.RawGetFileRequest): Promise<tl.upload.TypeFile> {
    const offset = safeOffset(req.offset)
    if (offset < 0 || req.limit <= 0) throw new RpcError(400, 'OFFSET_INVALID')
    if (req.location._ === 'inputStickerSetThumb') {
      const bytes = await this._stickers?.getSetThumb(req.location.stickerset, offset, req.limit)
      if (!bytes) throw new RpcError(400, 'LOCATION_INVALID')
      return {
        _: 'upload.file', type: { _: 'storage.fileWebp' },
        mtime: Math.floor(Date.now() / 1000), bytes,
      }
    }
    if (req.location._ === 'inputPeerPhotoFileLocation') {
      // 持久化的头像 locator 可能已过期，优先向上游刷新 peer，失败再回退到本地缓存。
      const media = await this._resolveAvatarMedia(req.location.peer, req.location.photoId)
        ?? this._avatarMedia.get(req.location.photoId.toString())
      if (!media || !this._platform.downloadMedia) throw new RpcError(400, 'LOCATION_INVALID')
      return {
        _: 'upload.file', type: { _: 'storage.fileUnknown' }, mtime: Math.floor(Date.now() / 1000),
        bytes: await this._downloadMediaRange(media, offset, req.limit),
      }
    }
    if (req.location._ !== 'inputDocumentFileLocation' && req.location._ !== 'inputPhotoFileLocation') {
      throw new RpcError(400, 'LOCATION_INVALID')
    }
    if (req.location._ === 'inputPhotoFileLocation') {
      // 合成照片有两种来源：QQ 卡片缩略图按需回源，链接预览缩略图来自本地缓存。
      const thumbnail = await getCardThumbnailFile(req.location, offset, req.limit)
        ?? await getLinkPreviewPhotoFile(req.location, offset, req.limit)
      if (thumbnail) return {
        _: 'upload.file', type: storageFileType(thumbnail.mimeType),
        mtime: Math.floor(Date.now() / 1000), bytes: thumbnail.bytes,
      }
    }
    if (req.location._ === 'inputDocumentFileLocation') {
      // 官方资源优先：按真实 doc id 从本地 TGS 仓库回源
      const official = await this._resources?.getFile(req.location.id)
      if (official) {
        const isTgs = official.mimeType === 'application/x-tgsticker'
        return {
          _: 'upload.file',
          type: { _: isTgs ? 'storage.fileUnknown' : 'storage.fileWebp' },
          mtime: Math.floor(Date.now() / 1000),
          bytes: official.bytes.subarray(offset, offset + req.limit),
        }
      }
      const reaction = await this._reactions?.getFile(req.location.id.toNumber(), offset, req.limit)
      if (reaction) {
        return {
          _: 'upload.file',
          type: { _: reaction.mimeType === 'image/webp' ? 'storage.fileWebp' : 'storage.fileUnknown' },
          mtime: Math.floor(Date.now() / 1000), bytes: reaction.bytes,
        }
      }
      const sticker = await this._stickers?.getFile(
        req.location.id.toNumber(), offset, req.limit, req.location.fileReference, req.location.thumbSize,
      )
      if (sticker) {
        return {
          _: 'upload.file', type: { _: req.location.thumbSize ? 'storage.fileWebp' : 'storage.fileUnknown' },
          mtime: Math.floor(Date.now() / 1000), bytes: sticker,
        }
      }
    }
    const transient = this._messageProjection?.resolveMedia(
      this._session,
      req.location.id.toNumber(),
    )
    if (transient && this._platform.downloadMedia) {
      const media = shouldServeMediaPreview(req.location, transient.media)
        ? previewMedia(transient.media)
        : transient.media
      if (!media.locator) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
      return {
        _: 'upload.file', type: storageFileType(media.mimeType ?? 'application/octet-stream'),
        mtime: transient.timestamp,
        bytes: await this._downloadMediaRange(media, offset, req.limit),
      }
    }
    if (!this._uploads || !this._store || !this._platform.downloadMedia) {
      throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
    }
    const staged = this._uploads.getStaged(this._session.platformSessionId, req.location.id.toString())
    if (staged) {
      return {
        _: 'upload.file', type: { _: 'storage.fileUnknown' }, mtime: staged.timestamp,
        bytes: await readSourceRange(staged.media.source, offset, req.limit),
      }
    }
    const stored = await this._store.getMedia(this._session.platformSessionId, req.location.id.toNumber())
    if (!stored) throw new RpcError(400, 'FILE_ID_INVALID')
    const media = shouldServeMediaPreview(req.location, stored.media)
      ? previewMedia(stored.media)
      : stored.media
    if (!media.locator) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
    return {
      _: 'upload.file', type: storageFileType(media.mimeType ?? 'application/octet-stream'),
      mtime: stored.timestamp,
      bytes: await this._downloadMediaRange(media, offset, req.limit),
    }
  }

  async getFileUrl(location: tl.TypeInputFileLocation): Promise<tl.RawDataJSON> {
    if (location._ !== 'inputDocumentFileLocation' && location._ !== 'inputPhotoFileLocation') {
      throw new RpcError(400, 'LOCATION_INVALID')
    }
    const mediaId = location.id.toNumber()
    if (!Number.isSafeInteger(mediaId) || mediaId <= 0 || !location.accessHash.equals(location.id)) {
      throw new RpcError(400, 'FILE_REFERENCE_INVALID')
    }
    if (location._ === 'inputDocumentFileLocation' && !location.thumbSize) {
      let asset: import('./platform.js').IMDirectDownload | undefined
      let bridgeAsset = false
      if (isBridgeReactionReference(location.fileReference, mediaId)) {
        bridgeAsset = true
        asset = await this._reactions?.getFileUrl(mediaId).catch(() => undefined)
      } else if (isBridgeStickerReference(location.fileReference)) {
        bridgeAsset = true
        asset = await this._stickers?.getFileUrl(mediaId, location.fileReference).catch(() => undefined)
      }
      if (asset) return directDownloadJSON(asset)
      if (bridgeAsset) throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
    }
    if (decodeBridgeMediaReference(location.fileReference) !== mediaId) {
      throw new RpcError(400, 'FILE_REFERENCE_INVALID')
    }
    if (!this._platform.resolveMediaUrl) {
      throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
    }
    const transient = this._messageProjection?.resolveMedia(this._session, mediaId)
    const stored = transient ? undefined : await this._store?.getMedia(this._session.platformSessionId, mediaId)
    if (!transient && !stored) throw new RpcError(400, 'FILE_ID_INVALID')
    const source = transient?.media ?? stored!.media
    const media = shouldServeMediaPreview(location, source)
      ? previewMedia(source)
      : source
    let resolved: import('./platform.js').IMDirectDownload | undefined
    try {
      resolved = await this._platform.resolveMediaUrl(this._session, media)
    } catch {
      throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
    }
    return directDownloadJSON(resolved)
  }

  async getFeatures(req: GetFeaturesRequest): Promise<tl.RawDataJSON> {
    const features: CrossgramFeatures = {}
    const poke = this._platform.capabilities.poke
    if (poke && poke.maxCount > 0 && req.peer) {
      await this._hydratePeers()
      const conversationId = this._resolvePeer(req.peer)
      const supported = this._conversation(conversationId).kind !== 'channel'
        && !(await this._systemPeers?.resolve(this._session, conversationId))
      if (supported) features.poke = { maxCount: poke.maxCount }
    }
    return featuresJSON(features)
  }

  async sendPoke(req: SendPokeRequest): Promise<tl.TlObject> {
    const poke = this._platform.capabilities.poke
    if (!poke || poke.maxCount <= 0 || !this._platform.sendPoke) {
      throw new RpcError(400, 'POKE_NOT_SUPPORTED')
    }
    const count = Math.trunc(Number(req.count))
    if (!Number.isInteger(count) || count < 1 || count > poke.maxCount) {
      throw new RpcError(400, 'POKE_COUNT_INVALID')
    }
    await this._hydratePeers()
    const conversationId = this._resolvePeer(req.peer)
    const conversation = this._conversation(conversationId)
    if (conversation.kind === 'channel') throw new RpcError(400, 'POKE_TARGET_INVALID')
    const targetUserId = this._resolveInputUser(req.userId)
    if (conversation.kind === 'direct' && targetUserId !== conversationId) {
      throw new RpcError(400, 'POKE_TARGET_INVALID')
    }
    if (await this._systemPeers?.resolve(this._session, conversationId)) {
      throw new RpcError(400, 'POKE_TARGET_INVALID')
    }
    const notice = await this._platform.sendPoke(
      this._session, { id: conversationId }, { userId: targetUserId }, count,
    )
    if (notice) {
      await this._publishLocalMessage(conversationId, {
        ...notice,
        conversationId,
        outgoing: true,
      })
    }
    return boolObject(true)
  }

  async prepareMediaUpload(req: PrepareMediaUploadRequest): Promise<tl.TlObject> {
    return this.prepareMediaUploadV2({ ...req, sha1Checkpoints: new Uint8Array() })
  }

  async prepareMediaUploadV2(req: PrepareMediaUploadV2Request): Promise<tl.TlObject> {
    return this.prepareMediaUploadV3({
      ...req, thumbnail: new Uint8Array(), thumbnailWidth: 0, thumbnailHeight: 0,
    })
  }

  async prepareMediaUploadV3(req: PrepareMediaUploadV3Request): Promise<tl.TlObject> {
    if (!this._uploads || !this._platform.prepareMediaUpload) return boolObject(false)
    const fileId = req.fileId.toString()
    const size = req.size.toNumber()
    if (!fileId || !Number.isSafeInteger(size) || size <= 0 || !req.name) return boolObject(false)
    const kind = req.kind === 'image' ? 'image' : req.kind === 'file' || req.kind === 'video' ? 'file' : undefined
    if (!kind || req.md5.length !== 16 || req.sha1.length !== 20 || req.file10mMd5.length !== 16
      || req.sha1Checkpoints.length % 20 !== 0) {
      return boolObject(false)
    }
    const hasThumbnail = req.thumbnail.length > 0
    if (hasThumbnail !== (req.thumbnailWidth > 0 && req.thumbnailHeight > 0)
      || hasThumbnail && (req.kind !== 'video' || req.thumbnail.length > 1024 * 1024)) {
      return boolObject(false)
    }
    const sha1Checkpoints = Array.from(
      { length: req.sha1Checkpoints.length / 20 },
      (_, index) => Buffer.from(req.sha1Checkpoints.subarray(index * 20, index * 20 + 20)).toString('hex'),
    )
    const video = req.kind === 'video' || req.mimeType.toLowerCase().startsWith('video/')
    if (video && sha1Checkpoints.length !== Math.ceil(size / (1024 * 1024))) {
      return boolObject(false)
    }
    await this._hydratePeers()
    const conversationId = this._resolveMessageTarget(req.peer)
    this._assertWritableConversation(conversationId)
    const hashes = {
      size,
      md5: Buffer.from(req.md5).toString('hex'),
      sha1: Buffer.from(req.sha1).toString('hex'),
      ...(sha1Checkpoints.length ? { sha1Checkpoints } : {}),
      file10MMd5: Buffer.from(req.file10mMd5).toString('hex'),
    }
    const probe: IMMediaUploadProbe = {
      kind,
      name: req.name,
      mimeType: req.mimeType || undefined,
      size,
      width: req.width > 0 ? req.width : undefined,
      height: req.height > 0 ? req.height : undefined,
      duration: req.duration > 0 ? req.duration : undefined,
      thumbnail: hasThumbnail ? {
        bytes: req.thumbnail.slice(), width: req.thumbnailWidth, height: req.thumbnailHeight,
      } : undefined,
      hashes,
    }
    const systemPeer = await this._systemPeers?.resolve(this._session, conversationId)
    const preparation = await (systemPeer
      ? this._systemPeers!.prepareMediaUpload(this._session, systemPeer, probe)
      : this._platform.prepareMediaUpload(this._session, { id: conversationId }, probe)
    ).catch(() => undefined)
    if (!preparation) return boolObject(false)
    const status = await this._uploads.prepare(
      this._session.platformSessionId, fileId, hashes, preparation,
    ).catch(() => undefined)
    return boolObject(status === 'ready')
  }

  private async _resolveAvatarMedia(peer: tl.TypeInputPeer, photoId: Long): Promise<IMMedia<any> | undefined> {
    await this._hydratePeers()
    let media: IMMedia<any> | undefined
    if (peer._ === 'inputPeerSelf') {
      media = (await this._platform.getUser?.(this._session, this._session.userId))?.avatar
    } else if (peer._ === 'inputPeerUser') {
      let userId = this._tlToUser.get(peer.userId)
      if (!userId && this._store) {
        const row = await this._store.getUserByTlId(this._session.platformId, peer.userId)
        if (row) {
          this._registerUser(row)
          userId = row.platformUserId
        }
      }
      if (userId) {
        const upstream = await this._platform.getUser?.(this._session, userId)
        const stored = upstream ? undefined : await this._store?.getUser(this._session.platformId, userId)
        media = upstream?.avatar ?? (stored ? toUser(stored).avatar : undefined)
      }
    } else if (peer._ === 'inputPeerChat' || peer._ === 'inputPeerChannel') {
      const conversationId = this._tlToPeer.get(inputPeerId(peer))
      if (conversationId) {
        const stored = this._conversation(conversationId)
        media = stored.avatar
        if (!media && this._platform.getConversation) {
          try {
            media = (await this._backfillConversation(conversationId))?.avatar
          } catch {
          }
        }
      }
    }
    if (!media || stableId(`avatar:${media.id}`) !== photoId.toNumber()) return
    this._avatarMedia.set(photoId.toString(), media)
    return media
  }

  private async _backfillConversation(
    conversationId: string,
  ): Promise<import('./platform.js').IMConversation | undefined> {
    const existing = this._pendingConversationBackfills.get(conversationId)
    if (existing) return (await existing) ?? undefined
    const pending = (async () => {
      const upstream = await this._platform.getConversation?.(this._session, conversationId)
      if (!upstream || upstream.id !== conversationId) return null
      await this._store?.upsertConversation(this._session, upstream)
      this._conversations.set(upstream.id, upstream)
      this._peerId(upstream.id)
      return upstream
    })()
    this._pendingConversationBackfills.set(conversationId, pending)
    try {
      return (await pending) ?? undefined
    } finally {
      if (this._pendingConversationBackfills.get(conversationId) === pending) {
        this._pendingConversationBackfills.delete(conversationId)
      }
    }
  }

  private async _downloadMediaRange(media: IMMedia<any>, offset: number, limit: number): Promise<Uint8Array> {
    if (!this._platform.downloadMedia) throw new RpcError(400, 'FILE_DOWNLOAD_UNAVAILABLE')
    const chunks: Uint8Array[] = []
    let size = 0
    const stream = this._platform.downloadMedia(this._session, media, {
      offset, limit,
      onProgress: (progress) => this._onTransferProgress?.(this._session, progress),
    })
    try {
      for await (const chunk of stream) {
        const remaining = limit - size
        if (remaining <= 0) break
        const accepted = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        chunks.push(accepted)
        size += accepted.length
      }
    } catch (error) {
      // 上游（QQ CDN）已经没有这份字节了：直链过期、文件被删、locator 根本没有可下载的远端身份。
      // 这些都不是「引用过期，刷新后重试就能好」，而 crossgram 下发的 file_reference 又是恒定值，
      // 报 FILE_REFERENCE_EXPIRED 只会让客户端刷新引用后重试同一份不存在的文件（线上实测同一张图
      // 一分钟内打几十次请求）。这里直接给终止性错误，客户端会把媒体标成失败并停止重试。
      if (error instanceof IMMediaUnavailableError) throw new RpcError(400, 'MEDIA_EMPTY')
      throw error
    }
    const bytes = new Uint8Array(size)
    let position = 0
    for (const chunk of chunks) {
      bytes.set(chunk, position)
      position += chunk.length
    }
    return bytes
  }

  async getAvailableReactions(): Promise<tl.messages.RawAvailableReactions> {
    return this._resources?.availableReactions()
      ?? { _: 'messages.availableReactions', hash: 0, reactions: [] }
  }

  async getAvailableEffects(): Promise<tl.messages.RawAvailableEffects> {
    return this._resources?.availableEffects()
      ?? { _: 'messages.availableEffects', hash: 0, effects: [], documents: [] }
  }

  async getTopReactions(limit: number): Promise<tl.messages.RawReactions> {
    return await this._reactions?.topReactions(limit)
      ?? { _: 'messages.reactions', hash: Long.ZERO, reactions: [] }
  }

  async getRecentReactions(limit: number): Promise<tl.messages.RawReactions> {
    return await this._reactions?.recentReactions(limit)
      ?? { _: 'messages.reactions', hash: Long.ZERO, reactions: [] }
  }

  async clearRecentReactions(): Promise<tl.TlObject> {
    await this._reactions?.clearRecentReactions()
    return { _: 'boolTrue' } as unknown as tl.TlObject
  }

  async getEmojiStickers(): Promise<tl.messages.RawAllStickers> {
    return this._reactions?.getEmojiStickers()
      ?? { _: 'messages.allStickers', hash: Long.ZERO, sets: [] }
  }

  async getReactionStickerSet(
    req: tl.messages.RawGetStickerSetRequest,
  ): Promise<tl.messages.TypeStickerSet | undefined> {
    const ss = req.stickerset
    if (ss._ === 'inputStickerSetAnimatedEmoji') return this._resources?.stickerSet('emoji')
    if (ss._ === 'inputStickerSetAnimatedEmojiAnimations') {
      return this._resources?.stickerSet('emoji_animations')
    }
    if (ss._ === 'inputStickerSetEmojiGenericAnimations') {
      return this._resources?.stickerSet('emoji_generic')
    }
    return this._reactions?.getStickerSet(req)
  }

  getCustomEmojiDocuments(req: tl.messages.RawGetCustomEmojiDocumentsRequest) {
    return this._reactions?.getCustomEmojiDocuments(req.documentId) ?? []
  }

  async sendReaction(req: tl.messages.RawSendReactionRequest): Promise<tl.TypeUpdates> {
    if (!this._platform.capabilities.reactions?.write || !this._platform.setMessageReactions) {
      throw new RpcError(400, 'REACTION_INVALID')
    }
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    this._assertWritableConversation(peerId)
    const projected = await this._store?.findProjectedByTlId(
      this._session.platformSessionId, req.msgId, peerId,
    )
    if (!projected || await this._messageHidden(projected.source)) throw new RpcError(400, 'MSG_ID_INVALID')
    const target = {
      conversationId: peerId,
      messageId: projected.source.id,
      targetId: projected.source.sourceIds?.[0] ?? projected.source.id,
      nativeSequence: projected.parts[0]?.nativeSequence === null
        || projected.parts[0]?.nativeSequence === undefined
        ? undefined
        : String(projected.parts[0].nativeSequence),
    }
    const context = await this._platform.getAvailableReactions?.(this._session, target)
      ?? projected.source.reactionContext
      ?? { available: [], reactions: [], maxSelected: 0 }
    const selected = (req.reaction ?? []).map((reaction) =>
      this._reactions!.resolveInput(peerId, reaction, context))
    if (selected.length > context.maxSelected) throw new RpcError(400, 'REACTIONS_TOO_MANY')
    const previouslySelected = new Set(context.reactions
      .filter((reaction) => reaction.selected)
      .map((reaction) => reaction.key))
    const newlySelected = selected.filter((definition) => !previouslySelected.has(definition.key))
    const persistedSelected = projected.source.reactionContext?.reactions
      .filter((reaction) => reaction.selected) ?? []
    const selectedOrder = new Map<string, number>()
    let nextSelectedOrder = 0
    for (const [index, reaction] of persistedSelected.entries()) {
      const order = reaction.selectedOrder ?? index + 1
      selectedOrder.set(reaction.key, order)
      nextSelectedOrder = Math.max(nextSelectedOrder, order)
    }
    for (const definition of selected) {
      if (!selectedOrder.has(definition.key) && previouslySelected.has(definition.key)) {
        selectedOrder.set(definition.key, ++nextSelectedOrder)
      }
    }
    for (const definition of newlySelected) {
      selectedOrder.set(definition.key, ++nextSelectedOrder)
    }
    let updated
    try {
      updated = await this._platform.setMessageReactions(
        this._session, target, selected.map((item) => item.key),
      )
      updated = {
        ...updated,
        reactions: updated.reactions.map((summary) => selectedOrder.has(summary.key)
          ? { ...summary, selected: true, selectedOrder: selectedOrder.get(summary.key) }
          : { ...summary, selectedOrder: undefined }),
      }
    } catch (error) {
      if (error instanceof IMMessageTargetUnavailableError) {
        throw new RpcError(400, 'REACTION_INVALID')
      }
      throw error
    }
    const conversation = this._conversation(peerId)
    const result = await this._store!.setReactions(this._session, conversation, target, updated)
    // `add_to_recent` 只在用户从回应面板里主动挑选时置位；没置位（双击快速回应、气泡内联条）
    // 只刷新最近列表里已有的记录，不新增条目。
    const recentChanged = await this._reactions!.markUsed(peerId, newlySelected, {
      append: Boolean(req.addToRecent),
    })
    const update: tl.RawUpdateMessageReactions = {
      _: 'updateMessageReactions',
      peer: this._conversationPeer(conversation),
      msgId: req.msgId,
      reactions: this._reactions!.messageReactions(
        peerId,
        this._blockedPeers?.filterMessageReactions(this._session.platformSessionId, result.message)
          ?? result.message,
        (id) => this._userId(id),
      ),
    }
    const recentUpdate: tl.TypeUpdate[] = recentChanged
      ? [{ _: 'updateRecentReactions' }]
      : []
    return {
      _: 'updates', updates: [update, ...recentUpdate],
      users: [this._makeSelfUser()],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      date: Math.floor(Date.now() / 1000), seq: 0,
    }
  }

  async getMessagesReactions(req: tl.messages.RawGetMessagesReactionsRequest): Promise<tl.TypeUpdates> {
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    const conversation = this._conversation(peerId)
    const refreshed = await mapConcurrent(req.id, 4, async (id) => {
      const projected = await this._store?.findProjectedByTlId(this._session.platformSessionId, id, peerId)
      if (!projected || await this._messageHidden(projected.source)) return
      let message = projected.source
      const hasReactionCounts = message.reactionContext?.reactions.some((summary) =>
        summary.count > 0 || summary.selected) ?? false
      if (hasReactionCounts && this._platform.getMessageReactions && this._store) {
        const target = {
          conversationId: peerId,
          messageId: message.id,
          targetId: message.sourceIds?.[0] ?? message.id,
          nativeSequence: projected.parts[0]?.nativeSequence === null
            || projected.parts[0]?.nativeSequence === undefined
            ? undefined
            : String(projected.parts[0].nativeSequence),
        }
        const refreshKey = this._reactionRefreshKey(target)
        if (!this._reactionRefreshCoolingDown(refreshKey)) {
          try {
            const context = await this._platform.getMessageReactions(this._session, target)
            message = (await this._store.setReactions(this._session, conversation, target, context)).message
            this._reactionRefreshFailures.delete(refreshKey)
          } catch (error) {
            this._reactionRefreshFailures.set(refreshKey, Date.now())
            this._onTrace?.(
              'reaction preview refresh failed peer=%s message=%s error=%s',
              peerId,
              message.id,
              error instanceof Error ? error.message : String(error),
            )
          }
        }
      }
      const visible = this._blockedPeers?.filterMessageReactions(this._session.platformSessionId, message)
        ?? message
      await Promise.all([...new Set((visible.reactionContext?.reactions ?? []).flatMap((summary) =>
        (summary.recentActors ?? []).slice(0, 3).map((actor) => actor.userId)))]
        .map((id) => this._getPeerUser(id)))
      return {
        message: visible,
        update: {
        _: 'updateMessageReactions', peer: this._conversationPeer(conversation),
        msgId: id,
        reactions: this._reactions!.messageReactions(
          peerId,
          visible,
          (userId) => this._userId(userId),
        ),
        } as tl.RawUpdateMessageReactions,
      }
    })
    const entries = refreshed.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    const actorIds = [...new Set(entries.flatMap(({ message }) =>
      (message.reactionContext?.reactions ?? []).flatMap((summary) =>
        (summary.recentActors ?? []).slice(0, 3).map((actor) => actor.userId))))]
    const actorUsers = await Promise.all(actorIds.map((id) => this._getPeerUser(id)))
    return {
      _: 'updates', updates: entries.map(({ update }) => update),
      users: uniqueUsers([...actorUsers, this._makeSelfUser()]),
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      date: Math.floor(Date.now() / 1000), seq: 0,
    }
  }

  async getMessageReactionsList(
    req: tl.messages.RawGetMessageReactionsListRequest,
  ): Promise<tl.messages.RawMessageReactionsList> {
    await this._hydratePeers()
    const peerId = this._resolvePeer(req.peer)
    const projected = await this._store?.findProjectedByTlId(this._session.platformSessionId, req.id, peerId)
    if (!projected || await this._messageHidden(projected.source)) throw new RpcError(400, 'MSG_ID_INVALID')
    const target = {
      conversationId: peerId,
      messageId: projected.source.id,
      targetId: projected.source.sourceIds?.[0] ?? projected.source.id,
      nativeSequence: projected.parts[0]?.nativeSequence === null
        || projected.parts[0]?.nativeSequence === undefined
        ? undefined
        : String(projected.parts[0].nativeSequence),
    }
    const baseContext = projected.source.reactionContext
      ?? await this._platform.getAvailableReactions?.(this._session, target)
    const filter = req.reaction && baseContext
      ? this._reactions!.resolveInput(peerId, req.reaction, baseContext).key
      : undefined
    const blocked = await this._blockedPeers?.ensureLoaded(this._session.platformSessionId)
    const canPageUpstream = Boolean(this._platform.getMessageReactionActors
      && (this._blockedPeers?.mode === 'show' || !blocked?.size))
    const refreshKey = this._reactionRefreshKey(target)
    const refreshCoolingDown = this._reactionRefreshCoolingDown(refreshKey)

    let context: IMReactionContext | undefined
    let actors: Array<{ summary: IMReactionSummary, actor: IMReactionActor }> = []
    let nextOffset: string | undefined
    const useStoredActors = async (refresh: boolean) => {
      let refreshed: IMReactionContext | undefined
      if (refresh) {
        try {
          refreshed = await this._platform.getMessageReactions?.(this._session, target)
          this._reactionRefreshFailures.delete(refreshKey)
        } catch (error) {
          this._reactionRefreshFailures.set(refreshKey, Date.now())
          this._onTrace?.(
            'reaction actor fallback refresh failed peer=%s message=%s error=%s',
            peerId,
            projected.source.id,
            error instanceof Error ? error.message : String(error),
          )
        }
      }
      const unfilteredContext = refreshed
        ? (await this._store!.setReactions(
            this._session, this._conversation(peerId), target, refreshed,
          )).message.reactionContext
        : projected.source.reactionContext
      context = this._blockedPeers?.filterReactionContext(
        this._session.platformSessionId, unfilteredContext,
      ) ?? unfilteredContext
      const allActors = (context?.reactions ?? []).flatMap((summary) =>
        summary.key === filter || filter === undefined
          ? (summary.recentActors ?? []).map((actor) => ({ summary, actor }))
          : [])
      const offset = !req.offset ? 0 : /^\d+$/.test(req.offset) ? Number(req.offset) : -1
      if (!Number.isSafeInteger(offset) || offset < 0) throw new RpcError(400, 'OFFSET_INVALID')
      actors = allActors.slice(offset, offset + Math.max(0, req.limit))
      const next = offset + actors.length
      nextOffset = next < allActors.length ? String(next) : undefined
    }
    if (canPageUpstream && !refreshCoolingDown) {
      try {
        const page = await this._platform.getMessageReactionActors!(this._session, target, {
          reactionKey: filter,
          offset: req.offset || undefined,
          limit: Math.max(0, req.limit),
        })
        this._reactionRefreshFailures.delete(refreshKey)
        const preservedActors = new Map((projected.source.reactionContext?.reactions ?? [])
          .map((summary) => [summary.key, summary.recentActors]))
        const pageActors = new Map<string, IMReactionActor[]>()
        for (const item of page.actors) {
          const actors = pageActors.get(item.reactionKey) ?? []
          // 完整保留拉到的回应用户列表，避免后续刷新回退到持久化数据时被截断为 3 人预览。
          actors.push(item.actor)
          pageActors.set(item.reactionKey, actors)
        }
        const firstPage = !req.offset
        const completeFirstPage = firstPage && !page.nextOffset
        const persistedContext = {
          ...page.context,
          reactions: page.context.reactions.map((summary) => ({
            ...summary,
            recentActors: firstPage && (
              filter !== undefined
                ? summary.key === filter
                : completeFirstPage || pageActors.has(summary.key)
            )
              ? pageActors.get(summary.key) ?? []
              : preservedActors.get(summary.key),
          })),
        }
        await this._store!.setReactions(
          this._session, this._conversation(peerId), target, persistedContext,
        )
        context = page.context
        const summaries = new Map(context.reactions.map((summary) => [summary.key, summary]))
        actors = page.actors.flatMap(({ reactionKey, actor }) => {
          const summary = summaries.get(reactionKey)
          return summary ? [{ summary, actor }] : []
        })
        nextOffset = page.nextOffset
      } catch (error) {
        this._reactionRefreshFailures.set(refreshKey, Date.now())
        this._onTrace?.(
          'reaction actor page refresh failed peer=%s message=%s error=%s',
          peerId,
          projected.source.id,
          error instanceof Error ? error.message : String(error),
        )
        await useStoredActors(false)
      }
    } else {
      await useStoredActors(!canPageUpstream && !refreshCoolingDown)
    }

    const definitions = new Map((context?.available ?? []).map((item) => [item.key, item]))
    const users = await Promise.all([...new Set(actors.map(({ actor }) => actor.userId))]
      .map((id) => this._getPeerUser(id)))
    return {
      _: 'messages.messageReactionsList',
      count: (context?.reactions ?? []).reduce((count, summary) =>
        summary.key === filter || filter === undefined ? count + summary.count : count, 0),
      reactions: actors.flatMap(({ summary, actor }): tl.RawMessagePeerReaction[] => {
        const definition = definitions.get(summary.key)
        return definition ? [{
          _: 'messagePeerReaction',
          peerId: { _: 'peerUser', userId: this._userId(actor.userId) },
          date: actor.timestamp ?? projected.source.timestamp,
          reaction: this._reactions!.toTlReaction(peerId, definition),
          my: actor.userId === this._session.userId || undefined,
        }] : []
      }),
      chats: [],
      users: uniqueUsers([...users, this._makeSelfUser()]),
      nextOffset,
    }
  }

  peerTlId(peerId: string): number {
    const conversation = this._conversations.get(peerId)
    if (conversation?.kind === 'direct') return this._userId(peerId)
    if (!conversation && this._userToTl.has(peerId)) return this._userId(peerId)
    return this._peerId(peerId)
  }

  private _reactionRefreshKey(target: {
    conversationId: string
    messageId: string
    targetId: string
    nativeSequence?: string
  }): string {
    return `${target.conversationId}\0${target.targetId}\0${target.nativeSequence ?? ''}`
  }

  private _reactionRefreshCoolingDown(key: string): boolean {
    const failedAt = this._reactionRefreshFailures.get(key)
    if (failedAt === undefined) return false
    if (Date.now() - failedAt < DialogRpc.REACTION_REFRESH_FAILURE_COOLDOWN_MS) return true
    this._reactionRefreshFailures.delete(key)
    return false
  }

  async userTlId(platformUserId: string): Promise<number> {
    await this._hydrateUsers()
    const stored = await this._store?.getUser(this._session.platformId, platformUserId)
    if (stored) {
      this._registerUser(stored)
      return stored.id
    }
    if (!this._store && this._userToTl.has(platformUserId)) return this._userId(platformUserId)
    await this._getPeerUser(platformUserId)
    return this._userId(platformUserId)
  }

  private async _sendMessage(
    req: SendMessageRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    if (req.richMessage) return this._sendRichMessage(req, excludeConnection)
    if (!req.message.length) throw new RpcError(400, 'MESSAGE_EMPTY')
    if (Array.from(req.message).length > this._platform.capabilities.send.maxTextLength) {
      throw new RpcError(400, 'MESSAGE_TOO_LONG')
    }
    if (req.scheduleDate !== undefined) return this._scheduleTextMessage(req)

    await this._hydratePeers()
    const peerId = this._resolveMessageTarget(req.peer, req.replyTo)
    this._assertWritableConversation(peerId)
    const replyTarget = await this._resolveReplyTarget(peerId, req.replyTo)
    const replyToId = replyTarget?.id
    await this._hydrateMentionUsernames(req.message, req.entities)
    const inputPart = this._inputTextPart(req.message, req.entities)
    const systemPeer = await this._systemPeers?.resolve(this._session, peerId)
    if (!systemPeer && !this._platform.capabilities.send.text) {
      throw new RpcError(400, 'MESSAGE_SEND_UNAVAILABLE')
    }
    const input = { parts: [inputPart], replyToId }
    const sent = systemPeer
      ? this._systemPeers!.makeOutgoing(this._session, systemPeer, input)
      : await this._sendToPlatform(() => this._platform.sendMessage(
          this._session,
          { id: peerId },
          {
            ...input,
            replyToId,
            ...(replyTarget?.nativeSequence
              ? { replyToNativeSequence: replyTarget.nativeSequence }
              : {}),
          },
        ))
    const source: IMMessage = {
      ...sent,
      conversationId: peerId,
      outgoing: true,
      replyToId: sent.replyToId ?? replyToId,
    }
    const published = await this._withSendEchoes([source], () => this._publishLocalMessage(
      peerId, source, excludeConnection, [req.randomId], replyTopMessageId(req.replyTo),
    ))
    if (systemPeer) await this._systemPeers!.receive(this._session, systemPeer, source, input)
    if (published) {
      const update = published.updates.find((item) =>
        item._ === 'updateNewMessage' || item._ === 'updateNewChannelMessage') as
        | tl.RawUpdateNewMessage
        | tl.RawUpdateNewChannelMessage
        | undefined
      if (!update) throw new RpcError(500, 'MESSAGE_UPDATE_NOT_FOUND')
      // 始终附带 `updateMessageID`，避免桌面端分支忽略请求上下文而将回包当作第二条新消息插入。
      return this._withMessageIds(published, [req.randomId], replyTopMessageId(req.replyTo))
    }
    let persisted: Awaited<ReturnType<MessageStore['ingest']>> | undefined
    if (this._store) {
      const conversation = await this._store.getConversation(this._session.platformSessionId, peerId)
        ?? { id: peerId, kind: 'direct' as const, title: peerId }
      persisted = await this._store.ingest(this._session, conversation, source)
    }
    const id = persisted?.projection[0]?.tlMessageId ?? this._messageId(peerId, source.id)
    const item: MaterializedMessage = { source, tlId: id, ordinal: 0 }
    this._rememberMessage(item)
    const pts = await this._reservePts(1, source.timestamp)
    const target = this._conversation(peerId)
    const channel = this._isTelegramChannel(target)
    const displayTarget = channel && this._isSubchannel(target)
      ? this._conversation(target.parentId!)
      : target
    return {
      _: 'updates',
      updates: [
        { _: 'updateMessageID', id, randomId: req.randomId },
        withReplyToTopId({
          _: channel ? 'updateNewChannelMessage' : 'updateNewMessage',
          message: await this._projectMessage(item), pts, ptsCount: 1,
        } as tl.TypeUpdate, replyTopMessageId(req.replyTo)),
      ],
      users: channel
        ? [this._makeSelfUser()]
        : uniqueUsers([this._makeSelfUser(), await this._getPeerUser(peerId)]),
      chats: channel ? [this._makeChat(displayTarget)] : [],
      date: source.timestamp, seq: 0,
    }
  }

  private async _sendRichMessage(
    req: SendMessageRequest,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const uploads: UploadedFile[] = []
    const content = await this._richMessageContent(req.richMessage!, uploads, req.message, req.entities)
    if (!content) throw new RpcError(400, 'MESSAGE_EMPTY')
    return this._sendRichContent(req.peer, content, uploads, [req.randomId], req.replyTo, excludeConnection)
  }

  private async _richMessageContent(
    input: tl.TypeInputRichMessage,
    uploads: UploadedFile[],
    text?: string,
    entities?: tl.TypeMessageEntity[],
  ): Promise<IMMessageInput | undefined> {
    await this._hydratePeers()
    await this._hydrateMentionUsernames(text ?? '', entities)
    const conversion = await convertRichMessage(input, async (reference) => this._resolveRichMedia(reference, (
      resolved,
    ) => {
      uploads.push(resolved.upload)
    }))
    if (!conversion) return undefined
    return {
      parts: [
        ...(text?.length ? [this._inputTextPart(text, entities)] : []),
        ...conversion.parts.map((part) => part.type === 'text'
          ? this._inputTextPart(part.text, part.entities)
          : { type: 'media' as const, media: part.media }),
      ],
    }
  }

  private async _resolveRichMedia(
    reference: RichMediaReference,
    onResolved?: (resolved: ResolvedMediaUpload) => void,
  ): Promise<ResolvedRichMedia | undefined> {
    if (!reference.input) throw new RpcError(400, 'MEDIA_INVALID')
    const media: tl.TypeInputMedia = reference.kind === 'photo'
      ? { _: 'inputMediaPhoto', id: reference.input as tl.TypeInputPhoto }
      : { _: 'inputMediaDocument', id: reference.input as tl.TypeInputDocument }
    const resolved = await this._resolveSendMedia(media)
    if ('sticker' in resolved) throw new RpcError(400, 'MEDIA_INVALID')
    onResolved?.(resolved)
    return { media: resolved.media }
  }

  /** 解析草稿媒体引用；仅保留当前仍在暂存中的上传，避免客户端重开草稿时出现无法加载的图片。 */
  private async _resolveDraftMedia(reference: RichMediaReference): Promise<ResolvedRichMedia | undefined> {
    if (!reference.input || !this._uploads) return undefined
    let resolved: ResolvedMediaUpload | ResolvedStickerInput
    try {
      resolved = await this._resolveSendMedia(reference.kind === 'photo'
        ? { _: 'inputMediaPhoto', id: reference.input as tl.TypeInputPhoto }
        : { _: 'inputMediaDocument', id: reference.input as tl.TypeInputDocument })
    } catch {
      return undefined
    }
    if ('sticker' in resolved) return undefined
    const staged = this._uploads.getStaged(this._session.platformSessionId, String(resolved.upload.fileId))
    if (!staged) return undefined
    const media = makeStagedMessageMedia(staged, this._dcId)
    return {
      media: staged.media,
      ...(media._ === 'messageMediaPhoto' && media.photo._ === 'photo' ? { rawPhoto: media.photo } : {}),
      ...(media._ === 'messageMediaDocument' && media.document._ === 'document'
        ? { rawDocument: media.document } : {}),
    }
  }

  /** 剔除草稿中已过期的暂存媒体。 */
  private _servableDraft(draft: tl.RawDraftMessage): tl.RawDraftMessage {
    if (!draft.richMessage) return draft
    const rich = draft.richMessage
    if (!rich.photos.length && !rich.documents.length) return draft
    const servable = new Set<string>()
    for (const media of [...rich.photos, ...rich.documents]) {
      if (this._uploads?.getStaged(this._session.platformSessionId, media.id.toString())) {
        servable.add(media.id.toString())
      }
    }
    if (servable.size === rich.photos.length + rich.documents.length) return draft
    return {
      ...draft,
      richMessage: {
        ...rich,
        photos: rich.photos.filter((photo) => servable.has(photo.id.toString())),
        documents: rich.documents.filter((document) => servable.has(document.id.toString())),
        blocks: rich.blocks.filter((block) => {
          const id = mediaBlockId(block)
          return id === undefined || servable.has(id)
        }),
      },
    }
  }

  /**
   * 平台返回发送结果后，把「这些平台消息是当前 auth key 发的」记下来，再投递本地副本。
   * 平台随后回显同一条消息时，`UpdateManager` 按平台消息 id 把发送端排除掉：客户端
   * 只从 RPC 回包里拿这一条，`updateMessageID` 能原地升级，不会多出服务端副本。
   */
  private async _withSendEchoes<T>(
    sent: readonly IMMessage<any>[],
    publish: () => Promise<T>,
  ): Promise<T> {
    const ids = sent.flatMap((message) => [message.id, ...(message.sourceIds ?? [])])
    this._sendEchoes?.bind(this._session.platformSessionId, ids, this._authKeyId)
    try {
      return await publish()
    } finally {
      this._sendEchoes?.release(this._session.platformSessionId, ids)
    }
  }

  private async _sendToPlatform(send: () => Promise<IMMessage>): Promise<IMMessage> {
    try {
      return await send()
    } catch (error) {
      if (error instanceof IMMessageSendRejectedError) {
        if (error.reason === 'permission-denied') {
          throw new RpcError(403, 'CHAT_WRITE_FORBIDDEN')
        }
        throw new RpcError(400, error.message)
      }
      throw error
    }
  }

  private async _sendMediaOnce(randomId: string, send: () => Promise<tl.TypeUpdates>): Promise<tl.TypeUpdates> {
    const existing = this._sentMediaByRandomId.get(randomId)
    if (existing) return existing
    const pending = send()
    this._sentMediaByRandomId.set(randomId, pending)
    return pending
  }

  private async _resolveUploadedMedia(media: tl.TypeInputMedia): Promise<ResolvedMediaUpload> {
    if (!this._uploads) throw new RpcError(400, 'MEDIA_UPLOAD_UNAVAILABLE')
    if (media._ !== 'inputMediaUploadedPhoto' && media._ !== 'inputMediaUploadedDocument') {
      throw new RpcError(400, 'MEDIA_INVALID')
    }
    const file = media.file
    if (file._ !== 'inputFile' && file._ !== 'inputFileBig') throw new RpcError(400, 'FILE_ID_INVALID')
    // A GIF or APNG that the client sends as an animation reaches the relay as
    // an uploaded document, never as a photo, and Telegram models it as an
    // image: the relay itself projects an animated image document back as
    // `kind: 'image'` with the image mime. Sending it to the platform as a file
    // produces a plain attachment whose name the user never chose. Only a
    // document that the client marked as animated counts, so an explicit
    // "send as file" and a video never take the image path.
    const animatedImage = media._ === 'inputMediaUploadedDocument'
      && isAnimatedImageMime(media.mimeType)
      && media.attributes.some((item) => item._ === 'documentAttributeAnimated')
    const kind = media._ === 'inputMediaUploadedPhoto' || animatedImage ? 'image' : 'file'
    const attribute = media._ === 'inputMediaUploadedDocument'
      ? media.attributes.find((item) => item._ === 'documentAttributeFilename')
      : undefined
    const videoAttribute = media._ === 'inputMediaUploadedDocument'
      ? media.attributes.find((item) => item._ === 'documentAttributeVideo')
      : undefined
    const audioAttribute = media._ === 'inputMediaUploadedDocument'
      ? media.attributes.find((item) => item._ === 'documentAttributeAudio')
      : undefined
    const staged = this._uploads.getStaged(this._session.platformSessionId, file.id.toString())
    if (staged) {
      staged.media = {
        ...staged.media,
        kind,
        name: attribute?._ === 'documentAttributeFilename' ? attribute.fileName : file.name,
        mimeType: media._ === 'inputMediaUploadedDocument' ? media.mimeType : inferImageMime(file.name),
        width: staged.media.width ?? (videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.w : undefined),
        height: staged.media.height ?? (videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.h : undefined),
        duration: staged.media.duration ?? (videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.duration
          : audioAttribute?._ === 'documentAttributeAudio' ? audioAttribute.duration : undefined),
        voice: audioAttribute?._ === 'documentAttributeAudio' ? audioAttribute.voice : staged.media.voice,
      }
      return staged
    }
    const upload = await this._uploads.open(
      this._session.platformSessionId,
      file.id.toString(),
      file.parts,
    ).catch((error) => {
      throw new RpcError(400, `FILE_PARTS_INVALID: ${String(error)}`)
    })
    const detected = kind === 'image' ? await probeImageDimensions(upload.source) : undefined
    return {
      media: {
        kind,
        name: attribute?._ === 'documentAttributeFilename' ? attribute.fileName : file.name,
        mimeType: media._ === 'inputMediaUploadedDocument' ? media.mimeType : inferImageMime(file.name),
        size: upload.source.size,
        width: detected?.width ?? (videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.w : undefined),
        height: detected?.height ?? (videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.h : undefined),
        duration: videoAttribute?._ === 'documentAttributeVideo' ? videoAttribute.duration
          : audioAttribute?._ === 'documentAttributeAudio' ? audioAttribute.duration : undefined,
        voice: audioAttribute?._ === 'documentAttributeAudio' ? audioAttribute.voice : undefined,
        source: upload.source,
      },
      upload,
    }
  }

  private async _resolveSendMedia(media: tl.TypeInputMedia): Promise<ResolvedMediaUpload | ResolvedStickerInput> {
    if (media._ === 'inputMediaUploadedPhoto' || media._ === 'inputMediaUploadedDocument') {
      return this._resolveUploadedMedia(media)
    }
    if (!this._uploads) throw new RpcError(400, 'MEDIA_UPLOAD_UNAVAILABLE')
    if (media._ !== 'inputMediaPhoto' && media._ !== 'inputMediaDocument') {
      throw new RpcError(400, 'MEDIA_INVALID')
    }
    if (media.id._ !== 'inputPhoto' && media.id._ !== 'inputDocument') {
      throw new RpcError(400, 'MEDIA_INVALID')
    }
    if (media._ === 'inputMediaDocument' && media.id._ === 'inputDocument') {
      const sticker = await this._stickers?.resolveSend(media.id)
      if (sticker) {
        return {
          sticker: sticker.plan,
          providerId: sticker.providerId,
          stickerId: sticker.stickerId,
        }
      }
    }
    const nativeId = media.id.id.toNumber()
    if (Number.isSafeInteger(nativeId) && nativeId > 0
      && media.id.accessHash.equals(media.id.id)
      && decodeBridgeMediaReference(media.id.fileReference) === nativeId
      && this._store) {
      const stored = await this._store.getMedia(this._session.platformSessionId, nativeId)
      if (stored) {
        const resolved = this._mediaInputFromOrigin(stored.media)
        return {
          media: resolved,
          upload: {
            platformSessionId: this._session.platformSessionId,
            fileId: String(nativeId),
            source: resolved.source,
            native: true,
            cleanup: async () => {},
          },
        }
      }
    }
    const staged = this._uploads.getStaged(this._session.platformSessionId, media.id.id.toString())
    if (!staged) throw new RpcError(400, 'MEDIA_INVALID')
    return staged
  }

  private _mediaInputFromOrigin(media: IMMedia<any>): IMMediaInput {
    const { id: _id, locator: _locator, ...metadata } = media
    const platform = this._platform
    const session = this._session
    return {
      ...metadata,
      origin: media,
      source: {
        size: media.size,
        async *stream(options = {}) {
          if (!platform.downloadMedia) throw new Error('source platform media download is unavailable')
          yield* platform.downloadMedia(session, media, { signal: options.signal })
        },
      },
    }
  }

  private _assertSendableContent(content: IMMessageInput): void {
    const text = content.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    if (Array.from(text).length > this._platform.capabilities.send.maxTextLength) {
      throw new RpcError(400, 'MESSAGE_TOO_LONG')
    }
  }

  private _assertSendableMedia(
    media: readonly IMMediaInput[],
    stickers: readonly import('./sticker-provider.js').IMStickerSendPlan[],
    hasText: boolean,
  ): void {
    if (media.length > this._platform.capabilities.send.maxMedia) throw new RpcError(400, 'MEDIA_TOO_MANY')
    if (media.some((item) => item.kind === 'image') && !this._platform.capabilities.send.images) {
      throw new RpcError(400, 'PHOTO_SEND_UNAVAILABLE')
    }
    if (media.some((item) => item.kind === 'file') && !this._platform.capabilities.send.files) {
      throw new RpcError(400, 'FILE_SEND_UNAVAILABLE')
    }
    if (hasText && media.length && !this._platform.capabilities.send.mixed) {
      throw new RpcError(400, 'MIXED_SEND_UNAVAILABLE')
    }
    if (stickers.some((item) => item.type === 'native') && !this._platform.capabilities.stickers?.native) {
      throw new RpcError(400, 'STICKER_SEND_UNAVAILABLE')
    }
    if (stickers.some((item) => item.type === 'upload') && !this._platform.capabilities.stickers?.upload) {
      throw new RpcError(400, 'STICKER_SEND_UNAVAILABLE')
    }
  }

  private async _sendRichContent(
    inputPeer: tl.TypeInputPeer,
    content: IMMessageInput,
    uploads: UploadedFile[],
    randomIds: Long[],
    replyTo?: tl.TypeInputReplyTo,
    excludeConnection?: ServerConnection,
  ): Promise<tl.TypeUpdates> {
    const startedAt = performance.now()
    const media = content.parts.flatMap((part) => part.type === 'media' ? [part.media] : [])
    const stickers = content.parts.flatMap((part) => part.type === 'sticker' ? [part.sticker] : [])
    const text = content.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    if (stickers.length > 1) throw new RpcError(400, 'STICKERS_TOO_MUCH')
    this._assertSendableContent(content)

    await this._hydratePeers()
    const hydrateMs = performance.now() - startedAt
    const peerId = this._resolveMessageTarget(inputPeer, replyTo)
    this._assertWritableConversation(peerId)
    const replyAt = performance.now()
    const replyTarget = await this._resolveReplyTarget(peerId, replyTo)
    const replyMs = performance.now() - replyAt
    const replyToId = replyTarget?.id
    const systemPeer = await this._systemPeers?.resolve(this._session, peerId)
    if (!systemPeer) this._assertSendableMedia(media, stickers, Boolean(text))
    const resolvedContent: IMMessageInput = {
      ...content,
      replyToId,
      ...(replyTarget?.nativeSequence
        ? { replyToNativeSequence: replyTarget.nativeSequence }
        : {}),
    }
    const platformAt = performance.now()
    const sent = systemPeer
      ? this._systemPeers!.makeOutgoing(this._session, systemPeer, resolvedContent)
      : await this._sendToPlatform(() => this._platform.sendMessage(
          this._session, { id: peerId }, resolvedContent, {
            onProgress: (progress) => this._onTransferProgress?.(this._session, progress),
          }))
    const platformMs = performance.now() - platformAt
    const source: IMMessage = { ...sent, conversationId: peerId, outgoing: true }
    if (!this._store) throw new RpcError(500, 'MESSAGE_STORE_UNAVAILABLE')
    const replyToTopId = replyTopMessageId(replyTo)
    const publishAt = performance.now()
    const published = await this._withSendEchoes([source], () => this._publishLocalMessage(
      peerId, source, excludeConnection, randomIds, replyToTopId,
    ))
    const publishMs = performance.now() - publishAt
    const cleanupAt = performance.now()
    if (systemPeer) {
      try {
        await this._systemPeers!.receive(this._session, systemPeer, source, resolvedContent)
      } finally {
        await Promise.all(uploads.map((upload) => this._uploads!.complete(upload)))
      }
    } else {
      await Promise.all(uploads.map((upload) => this._uploads!.complete(upload)))
    }
    const cleanupMs = performance.now() - cleanupAt
    if (published) {
      this._traceSlowMediaRpc('sendRichContent', {
        hydrateMs, replyMs, platformMs, publishMs, cleanupMs,
        totalMs: performance.now() - startedAt,
      })
      return this._withMessageIds(published, randomIds, replyToTopId)
    }
    const conversation = await this._store.getConversation(this._session.platformSessionId, peerId)
      ?? { id: peerId, kind: 'direct' as const, title: peerId }
    const persisted = await this._store.ingest(this._session, conversation, source)

    const updates: tl.TypeUpdate[] = []
    let pts = await this._reservePts(persisted.projection.length, source.timestamp, conversation)
      - persisted.projection.length
    for (const [index, part] of persisted.projection.entries()) {
      const projected = await this._store.findProjectedByTlId(
        this._session.platformSessionId, part.tlMessageId, peerId,
      )
      if (!projected) throw new RpcError(500, 'MESSAGE_PROJECTION_NOT_FOUND')
      const item: MaterializedMessage = {
        source: projected.source,
        tlId: part.tlMessageId,
        ordinal: part.ordinal,
        storedMessageId: part.messageId,
        groupedId: part.groupedId ?? undefined,
        media: projected.media.find((entry) => entry.id === part.mediaId),
        mediaRows: projected.media,
      }
      this._rememberMessage(item)
      const randomId = randomIds[index]
      if (randomId) {
        updates.push({ _: 'updateMessageID', id: part.tlMessageId, randomId })
      }
      updates.push(withReplyToTopId({
        _: this._isTelegramChannel(conversation) ? 'updateNewChannelMessage' : 'updateNewMessage',
        message: await this._projectMessage(item), pts: ++pts, ptsCount: 1,
      } as tl.TypeUpdate, replyToTopId))
    }
    const target = this._conversation(peerId)
    const result: tl.RawUpdates = {
      _: 'updates', updates,
      users: target.kind === 'direct'
        ? uniqueUsers([this._makeSelfUser(), await this._getPeerUser(peerId)])
        : [this._makeSelfUser()],
      chats: target.kind === 'direct' ? [] : [this._makeChat(target)],
      date: source.timestamp, seq: 0,
    }
    this._traceSlowMediaRpc('sendRichContent', {
      hydrateMs, replyMs, platformMs, publishMs, cleanupMs,
      fallbackMs: performance.now() - cleanupAt - cleanupMs,
      totalMs: performance.now() - startedAt,
    })
    return result
  }

  private _traceSlowMediaRpc(operation: string, stages: Record<string, number>): void {
    if ((stages.totalMs ?? 0) < 1_000) return
    const format = `slow media rpc profile operation=%s ${Object.keys(stages).map((name) => `${name}=%d`).join(' ')}`
    this._onTrace?.(format, operation, ...Object.values(stages).map(profileMilliseconds))
  }

  private async _publishLocalMessage(
    conversationId: string,
    message: IMMessage,
    excludeConnection?: ServerConnection,
    randomIds?: readonly Long[],
    replyToTopId?: number,
  ): Promise<tl.RawUpdates | undefined> {
    if (!this._store || !this._onLocalEvent) return
    const conversation = this._conversation(conversationId)
    const published = await this._onLocalEvent(
      this._session,
      { type: 'message', conversation, message },
      // 实时连接可能在 RPC 返回前先收到推送，推送中也需携带 `random_id` 供发送端对账本地占位消息。
      {
        ...this._localDelivery(excludeConnection, true),
        forceDelivery: true,
        messageRandomIds: randomIds,
        ...(replyToTopId ? { messageReplyToTopId: replyToTopId } : {}),
      },
    ) as tl.RawUpdates | undefined
    if (published === undefined || published._ !== 'updates') return
    return published
  }

  private _withMessageIds(
    payload: tl.RawUpdates,
    randomIds: Long[],
    replyToTopId?: number,
  ): tl.RawUpdates {
    let index = 0
    const updates: tl.TypeUpdate[] = []
    const confirmed = new Set(payload.updates.flatMap((update) =>
      update._ === 'updateMessageID' ? [update.randomId.toString()] : []))
    for (const update of payload.updates) {
      if (update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage') {
        const randomId = randomIds[index++]
        if (randomId && !confirmed.has(randomId.toString())) {
          updates.push({ _: 'updateMessageID', id: update.message.id, randomId })
        }
      }
      updates.push(withReplyToTopId(update, replyToTopId))
    }
    return {
      ...payload,
      updates,
      // RPC 响应必须置 `seq=0`；若平台回显先到达客户端，复用正数 `seq` 会导致 Telegram Desktop 丢弃整个响应而无法完成 `updateMessageID` 对账。
      seq: 0,
    }
  }

  private _localDelivery(
    excludeConnection?: ServerConnection,
    excludeWholeAuthKey = false,
  ): PlatformEventDeliveryOptions {
    return {
      ...((excludeWholeAuthKey || !excludeConnection) && this._authKeyId
        ? { excludeAuthKeyId: this._authKeyId }
        : excludeConnection
          ? { excludeConnection }
          : {}),
      deliveredViaRpc: true,
    }
  }

  private async _projectedItem(tlMessageId: number, conversationId: string): Promise<MaterializedMessage> {
    const projected = await this._store?.findProjectedByTlId(
      this._session.platformSessionId, tlMessageId, conversationId,
    )
    if (!projected) throw new RpcError(500, 'MESSAGE_PROJECTION_NOT_FOUND')
    const part = projected.parts.find((entry) => entry.tlMessageId === tlMessageId)
    if (!part) throw new RpcError(500, 'MESSAGE_PROJECTION_NOT_FOUND')
    const item: MaterializedMessage = {
      source: projected.source, tlId: part.tlMessageId, ordinal: part.ordinal, storedMessageId: part.messageId,
      groupedId: part.groupedId ?? undefined,
      media: projected.media.find((entry) => entry.id === part.mediaId),
      mediaRows: projected.media,
    }
    this._rememberMessage(item)
    return item
  }

  private _updates(
    conversation: import('./platform.js').IMConversation,
    updates: tl.TypeUpdate[],
    date: number,
  ): tl.TypeUpdates {
    return {
      _: 'updates', updates, users: [this._makeSelfUser()],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)], date, seq: 0,
    }
  }

  private _throwMessageAction(error: unknown, fallback: string): never {
    if (error instanceof RpcError) throw error
    if (error instanceof MessageActionUnavailableError) throw new RpcError(400, fallback)
    throw new RpcError(400, fallback)
  }

  private async _reservePts(
    count: number,
    date: number,
    conversation?: import('./platform.js').IMConversation,
  ): Promise<number> {
    if (this._store) {
      const channelId = conversation && this._isTelegramChannel(conversation)
        ? this._peerId(conversation.id)
        : undefined
      return (await this._store.advancePts(this._session.platformSessionId, count, date, channelId)).pts
    }
    this._pts += count
    return this._pts
  }

  private async _channelPts(conversation: import('./platform.js').IMConversation): Promise<number> {
    const target = this._isSubchannel(conversation)
      ? this._conversation(conversation.parentId!)
      : conversation
    if (!this._store || !this._isTelegramChannel(target)) return this._pts
    return (await this._store.getChannelUpdateState(
      this._session.platformSessionId,
      this._peerId(target.id),
    )).pts
  }

  /** 将会话预览消息落库并解析为持久化投影，确保 `topMessage` 与后续 `messages.getMessages` 解析出相同的 ID。 */
  private async _projectDialogPreview(
    platformPeerId: string,
    conversation: IMConversation,
    message: IMMessage,
  ): Promise<MaterializedMessage[]> {
    if (!this._store) return []
    const read = async (): Promise<MaterializedMessage[]> => {
      const stored = await this._store!.findProjectedByPlatformId(
        this._session.platformSessionId, platformPeerId, message.id,
      )
      return stored?.parts.map((part): MaterializedMessage => ({
        source: stored.source,
        tlId: part.tlMessageId,
        ordinal: part.ordinal,
        storedMessageId: part.messageId,
        groupedId: part.groupedId ?? undefined,
        media: stored.media.find((entry) => entry.id === part.mediaId),
        mediaRows: stored.media,
      })).sort((left, right) => right.tlId - left.tlId) ?? []
    }
    let projected = await read()
    if (!projected.length) {
      try {
        await this._store.ingest(this._session, conversation, message)
      } catch (error) {
        this._onTrace?.(
          'dialog preview ingestion failed conversation=%s message=%s error=%s',
          platformPeerId, message.id, error instanceof Error ? error.message : String(error),
        )
        return []
      }
      projected = await read()
    }
    for (const item of projected) this._rememberMessage(item)
    return projected
  }

  private async _materializeDialog(
    source: IMDialog,
    storedDraft?: StoredDraft,
    folderId?: number,
    requestProjections: readonly MaterializedMessage[] = [],
    preloadedUnreadMentions?: ReadonlyMap<string, number>,
  ) {
    source = await this._visibleDialog(source)
    const platformPeerId = source.conversation.id
    this._conversations.set(platformPeerId, source.conversation)
    const peer = this._conversationPeer(source.conversation)
    const users = source.conversation.kind === 'direct'
      ? [this._store
          ? await this._getPeerUser(platformPeerId, source.conversation.title)
          : this._makePeerUser({
              id: platformPeerId,
              firstName: source.conversation.title,
              avatar: source.conversation.avatar,
            })]
      : source.lastMessage
        ? [
            await this._getMessageSender(source.lastMessage),
            ...await Promise.all(this._serviceMemberUsers(
              source.lastMessage, [source.lastMessage.senderId],
            ).map((member) => this._getPeerUser(member.id, member.name))),
          ]
        : []
    const chat = source.conversation.kind === 'direct' ? undefined : this._makeChat(source.conversation)
    let projected = source.lastMessage
      ? requestProjections.filter((item) =>
          item.source.id === source.lastMessage!.id || item.source.sourceIds?.includes(source.lastMessage!.id))
      : undefined
    if (source.lastMessage && !projected?.length) {
      projected = await this._projectDialogPreview(platformPeerId, source.conversation, source.lastMessage)
    }
    const top = projected?.[0]
    // 有存储时绝不可向客户端返回进程内临时分配的 `topMessage`，否则客户端缓存的预览 ID 与后续入库分配的持久化 ID 不一致；
    // 若尚无持久化投影则返回 0，让客户端自行拉取历史消息。
    const topMessage = top?.tlId ?? (source.lastMessage
      ? this._sourceMessageId(source.lastMessage)
        ?? this._storelessMessageId(platformPeerId, source.lastMessage)
        ?? 0
      : 0)
    let readInboxMaxId = source.unreadCount > 0 ? 0 : topMessage
    if (source.unreadCount > 0 && source.readInboxMaxMessage) {
      let readProjection = requestProjections.filter((item) =>
        item.source.id === source.readInboxMaxMessage!.id
        || item.source.sourceIds?.includes(source.readInboxMaxMessage!.id))
      if (!readProjection.length) {
        readProjection = await this._projectDialogPreview(
          platformPeerId, source.conversation, source.readInboxMaxMessage,
        )
      }
      readInboxMaxId = readProjection.reduce((maximum, item) => Math.max(maximum, item.tlId), 0)
        || (this._sourceMessageId(source.readInboxMaxMessage)
          ?? this._storelessMessageId(platformPeerId, source.readInboxMaxMessage)
          ?? 0)
    }
    const topItem = top ?? (source.lastMessage && topMessage > 0
      ? { source: source.lastMessage, tlId: topMessage, ordinal: 0 }
      : undefined)
    const preloadedCount = preloadedUnreadMentions?.get(platformPeerId)
    const createdUnreadMentions = topItem
      ? await this._syncMentionStates(
          platformPeerId, [topItem], source.unreadCount > 0 ? 1 : 0, preloadedCount,
        )
      : 0
    let unreadMentionsCount: number
    if (this._store) {
      unreadMentionsCount = preloadedCount === undefined
        ? await this._store.countUnreadMentions(this._session.platformSessionId, platformPeerId)
        : Math.max(0, preloadedCount + createdUnreadMentions)
    } else {
      unreadMentionsCount = [...(this._memoryMentionStates.get(platformPeerId)?.values() ?? [])]
        .filter((unread) => unread).length
    }
    const message = topItem ? await this._projectMessage(topItem) : undefined
    const pts = this._isTelegramChannel(source.conversation)
      ? await this._channelPts(source.conversation)
      : undefined
    const dialog: tl.RawDialog = {
      _: 'dialog',
      peer,
      topMessage,
      readInboxMaxId,
      readOutboxMaxId: topMessage,
      unreadCount: source.unreadCount,
      unreadMentionsCount,
      unreadReactionsCount: 0,
      unreadPollVotesCount: 0,
      notifySettings: await this._peerNotifySettings(platformPeerId),
      draft: storedDraft?.draft,
      pts,
      folderId,
    }
    return { source, dialog, message, users, chat }
  }

  private async _loadHistory(peerId: string, request: HistoryWindow = { limit: 1 }): Promise<MaterializedMessage[]> {
    const startedAt = performance.now()
    this._onTrace?.('history load profile stage=start peer=%s limit=%d', peerId, request.limit ?? 1)
    if (this._data && this._store) {
      const anchorId = request.offsetId || request.maxId || undefined
      const anchorAt = performance.now()
      let anchor = anchorId
        ? await this._store.findProjectedByTlId(this._session.platformSessionId, anchorId, peerId)
        : undefined
      // 客户端往更新方向翻页时把「本机最大消息 ID + 1」当 `offset_id`（Telegram Desktop 的
      // `loadMessagesDown`、TDLib 的 `get_next_server_message_id` 都是这么发的），这个 ID 本身
      // 不是一条消息，要还原成紧挨着它下面的那条真实消息。锚点缺失时下面会退化成一整页最新
      // 消息，客户端于是把最新一页接到本地列表末尾，中间留下永远补不上的断层。
      const synthesizedAnchor = !anchor
        && (request.addOffset ?? 0) < 0
        && (request.offsetId ?? 0) > 1
      if (synthesizedAnchor) {
        anchor = await this._store.findProjectedBeforeTlId(
          this._session.platformSessionId, peerId, request.offsetId,
        )
      }
      const anchorMs = performance.now() - anchorAt
      const fetchLimit = Math.max(1, Math.min(
        (request.limit ?? 1) + Math.abs(request.addOffset ?? 0) + 1,
        200,
      ))
      const negativeOffset = (request.addOffset ?? 0) < 0
      const readInboxMaxMessageId = this._readInboxMaxMessageIds.get(peerId)
      // 只有客户端点名要的那条消息才可能是未读边界；还原出来的锚点只是它手上最新的一条。
      const isAroundUnread = () => negativeOffset && !synthesizedAnchor && anchor && (
        anchor.source.id === readInboxMaxMessageId
        || anchor.source.sourceIds?.includes(readInboxMaxMessageId ?? '')
      )
      const syncHistoryWindow = async () => {
        if (isAroundUnread()) {
          await this._data!.syncHistory(peerId, { limit: fetchLimit })
        } else if (negativeOffset && anchor) {
          const sourceAnchor = { id: anchor.source.id, timestamp: anchor.source.timestamp }
          // 两个方向各自成功即可：一个方向到底/失败不能让另一个方向的窗口一起丢掉。
          // 还原出来的锚点来自客户端已经加载过的那一段，它更早的那半边本来就在库里，不用再拉。
          const syncs = [
            this._data!.syncHistory(peerId, { limit: fetchLimit, after: sourceAnchor }),
          ]
          if (!synthesizedAnchor) {
            syncs.push(this._data!.syncHistory(peerId, { limit: fetchLimit, before: sourceAnchor }))
          }
          const results = await Promise.allSettled(syncs)
          const rejected = results.filter((result) => result.status === 'rejected')
          if (rejected.length === results.length) throw rejected[0].reason
        } else {
          await this._data!.syncHistory(peerId, {
            limit: fetchLimit,
            before: anchor ? { id: anchor.source.id, timestamp: anchor.source.timestamp } : undefined,
            // 客户端第一次打开会话（没有锚点）要的是最新一页。不带 `latest` 时 platform-qqnt 会把
            // 「首条未读」当成隐式锚点，把未读区灌进库里；库里还没有更新的消息时客户端首屏就会停在
            // 未读区（中间隔着几千条），而不是最新消息。未读区的预热由客户端跳到未读位置那次
            // `isAroundUnread()` 请求负责。
            ...(anchor ? {} : { latest: true }),
          })
        }
      }
      const readStoredWindow = async () => {
        const projectAt = performance.now()
        const backwardPageMaxTimestamp = negativeOffset
          && request.addOffset === -1
          && !isAroundUnread()
          ? anchor?.source.timestamp
          : undefined
        const projectionQuery = {
          limit: fetchLimit,
          beforeTimestamp: request.offsetDate && request.offsetDate > 0 ? request.offsetDate : undefined,
        }
        const localOnly = isLocalOnlyConversation(this._conversation(peerId))
        let projected: ProjectedMessage[]
        if (localOnly) {
          projected = await this._store!.readAllProjectedHistory(this._session.platformSessionId, peerId)
        } else if (negativeOffset && request.addOffset !== -1 && anchor) {
          const [newer, older] = await Promise.all([
            this._store!.readProjectedHistory(this._session.platformSessionId, peerId, {
              ...projectionQuery,
              minTimestamp: anchor.source.timestamp,
              order: 'asc',
            }),
            this._store!.readProjectedHistory(this._session.platformSessionId, peerId, {
              ...projectionQuery,
              maxTimestamp: anchor.source.timestamp,
            }),
          ])
          projected = uniqueProjectedMessages([...newer, ...older])
        } else {
          projected = await this._store!.readProjectedHistory(this._session.platformSessionId, peerId, {
            ...projectionQuery,
            maxTimestamp: !negativeOffset ? anchor?.source.timestamp : backwardPageMaxTimestamp,
          })
        }
        const projectionReadMs = performance.now() - projectAt
        const usersAt = performance.now()
        await this._syncStoredUsers([
          peerId,
          ...projected.flatMap(({ source }) => messageReferencedUserIds(source)),
        ])
        const usersMs = performance.now() - usersAt
        const materializeAt = performance.now()
        const materialized = projected.flatMap(({ source, parts, media }) => parts.map((part) => {
          const item: MaterializedMessage = {
            source,
            tlId: part.tlMessageId,
            ordinal: part.ordinal,
            storedMessageId: part.messageId,
            groupedId: part.groupedId ?? undefined,
            media: media.find((entry) => entry.id === part.mediaId),
            mediaRows: media,
          }
          this._rememberMessage(item)
          return item
        }))
        const history = localOnly
          ? materialized
          : materialized.sort((a, b) => b.source.timestamp - a.source.timestamp || b.tlId - a.tlId)
        const materializeMs = performance.now() - materializeAt
        const repliesAt = performance.now()
        await this._rememberReplyTargets(history.map((item) => item.source), !localOnly)
        await this._applyUnreadMentionState(peerId, history)
        const repliesMs = performance.now() - repliesAt
        return {
          history,
          projected: projected.length,
          usersMs,
          projectionReadMs,
          materializeMs,
          repliesMs,
        }
      }

      const upstreamAt = performance.now()
      // 上游读不到这一页（例如 QQ 在历史边界上返回 kNoMoreMsg 被旧版 bridge 当成 500）时，
      // 不能连已经投影过的消息一起丢掉：整页 500 会让客户端把这个会话当成「完全没有历史」。
      // 降级成本地投影仍然能把已入库的窗口返回给客户端，用户至少能看到已有的消息。
      let upstreamError: unknown
      if (!isLocalOnlyConversation(this._conversation(peerId))) {
        try {
          await syncHistoryWindow()
        } catch (error) {
          upstreamError = error
          this._onTrace?.(
            'history upstream sync failed; serving stored window peer=%s limit=%d error=%s',
            peerId, fetchLimit, String(error),
          )
        }
      }
      const upstreamMs = performance.now() - upstreamAt
      if (anchorId && !anchor) {
        anchor = await this._store.findProjectedByTlId(
          this._session.platformSessionId, anchorId, peerId,
        )
      }
      const stored = await readStoredWindow()
      if (upstreamError && !stored.history.length) throw upstreamError
      this._onTrace?.(
        'history load profile peer=%s anchorId=%d anchorFound=%s fetchLimit=%d aroundUnread=%s projected=%d materialized=%d anchorMs=%d upstreamMs=%d usersMs=%d projectionReadMs=%d materializeMs=%d repliesMs=%d totalMs=%d',
        peerId, anchorId ?? 0, Boolean(anchor), fetchLimit, Boolean(isAroundUnread()),
        stored.projected, stored.history.length,
        profileMilliseconds(anchorMs), profileMilliseconds(upstreamMs), profileMilliseconds(stored.usersMs),
        profileMilliseconds(stored.projectionReadMs), profileMilliseconds(stored.materializeMs),
        profileMilliseconds(stored.repliesMs), profileMilliseconds(performance.now() - startedAt),
      )
      return stored.history
    }

    const history = (await this._requireHistory(this._platform.getHistory).call(
      this._platform, this._session, { id: peerId }, { limit: request.limit },
    )).messages
    const materialized = history.slice().sort((a, b) => a.timestamp - b.timestamp).map((source) => {
      const item: MaterializedMessage = {
        source, tlId: telegramMessageId(source) ?? this._messageId(peerId, source.id), ordinal: 0,
      }
      this._rememberMessage(item)
      return item
    }).sort((a, b) => b.source.timestamp - a.source.timestamp || b.tlId - a.tlId)
    await this._applyUnreadMentionState(peerId, materialized)
    this._onTrace?.(
      'history load profile peer=%s store=false fetched=%d materialized=%d totalMs=%d',
      peerId, history.length, materialized.length, profileMilliseconds(performance.now() - startedAt),
    )
    return materialized
  }

  private async _hydrateUsers(): Promise<void> {
    if (this._selfId) return
    if (this._userHydration) return this._userHydration
    const pending = (async () => {
      if (!this._store) {
        this._selfId = stableId(`self:${this._session.platformSessionId}`)
        return
      }
      let self = await this._store.getUser(this._session.platformId, this._session.userId)
      if (!self) {
        const profile = await this._platform.getUser?.(this._session, this._session.userId)
          ?? {
            id: this._session.userId,
            firstName: String(this._session.metadata.firstName ?? 'Bridge'),
            lastName: this._session.metadata.lastName as string | undefined,
            username: this._session.metadata.username as string | undefined,
            metadata: this._session.metadata,
          }
        self = await this._store.upsertUser(this._session, profile)
      }
      this._registerUser(self)
      this._selfId = self.id
    })()
    this._userHydration = pending
    try {
      await pending
    } finally {
      if (this._userHydration === pending) this._userHydration = undefined
    }
  }

  private async _syncStoredUsers(platformUserIds: readonly string[]): Promise<void> {
    if (!this._store) return
    const missing = [...new Set(platformUserIds)].filter((id) => !this._userToTl.has(id))
    if (!missing.length) return
    for (const row of await this._store.readUsers(this._session.platformId, missing)) this._registerUser(row)
  }

  private async _persistUsers(users: readonly IMUser[]): Promise<void> {
    if (!users.length) return
    if (!this._store) {
      for (const user of users) {
        this._userId(user.id)
        this._rememberUsername(user.id, user.username)
      }
      return
    }
    const unique = [...new Map(users.map((user) => [user.id, user])).values()]
    const missing = unique.filter((user) => !this._storedUsers.has(user.id)).map((user) => user.id)
    if (missing.length) {
      for (const row of await this._store.readUsers(this._session.platformId, missing)) this._registerUser(row)
    }
    const changed = unique.filter((user) => storedUserNeedsUpdate(this._storedUsers.get(user.id), user))
    if (!changed.length) return
    for (const row of await this._store.upsertUsers(this._session, changed)) this._registerUser(row)
  }

  private async _persistDirectDialogUsers(dialogs: readonly IMDialog[]): Promise<void> {
    await this._persistUsers(dialogs
      .filter((dialog) => dialog.conversation.kind === 'direct')
      .map((dialog) => directConversationUser(dialog.conversation)))
  }

  private async _hydrateMessageConversation(peerId: string): Promise<void> {
    if (!this._store || this._conversations.has(peerId)) return
    const conversation = await this._store.getConversation(this._session.platformSessionId, peerId)
    if (!conversation) {
      await this._syncStoredUsers([peerId])
      return
    }
    this._conversations.set(peerId, conversation)
    this._peerId(peerId)
    if (conversation.kind === 'direct') {
      await this._persistUsers([directConversationUser(conversation)])
    }
  }

  private _registerUser(row: IMUserRow): void {
    const existingPlatformId = this._tlToUser.get(row.id)
    if (existingPlatformId && existingPlatformId !== row.platformUserId) {
      throw new Error(`Telegram user ID ${row.id} is already mapped to ${existingPlatformId}`)
    }
    this._userToTl.set(row.platformUserId, row.id)
    this._tlToUser.set(row.id, row.platformUserId)
    const user = toUser(row)
    this._storedUsers.set(row.platformUserId, user)
    this._rememberUsername(user.id, user.username)
    if (row.platformUserId === this._session.userId) {
      this._selfId = row.id
      this._selfUser = user
    }
    if (user.avatar) {
      const photoId = Long.fromNumber(stableId(`avatar:${user.avatar.id}`))
      this._avatarMedia.set(photoId.toString(), user.avatar)
    }
  }

  private _userId(platformUserId: string): number {
    const id = this._userToTl.get(platformUserId)
    if (id !== undefined) return id
    if (!this._store) {
      const allocated = this._allocate(peerTlSeed(this._session.platformSessionId, platformUserId), this._tlToUser)
      this._userToTl.set(platformUserId, allocated)
      this._tlToUser.set(allocated, platformUserId)
      return allocated
    }
    throw new Error(`platform user was not persisted before projection: ${platformUserId}`)
  }

  private async _hydratePeers(force = false): Promise<void> {
    await this._hydrateUsers()
    await this._blockedPeers?.ensureLoaded(this._session.platformSessionId)
    if (
      !force
      && Date.now() - this._peersHydratedAt < DialogRpc.PEER_HYDRATION_TTL_MS
      && (!this._store || this._peersHydratedPeerRevision === this._store.peerRevision)
    ) return
    if (this._peerHydration) return this._peerHydration

    const pending = (async () => {
      let storedConversations = await this._store?.listConversations(this._session.platformSessionId) ?? []
      const dialogs = !this._store || force || !storedConversations.length
        ? await this._loadDialogs()
        : []
      if (this._store && dialogs.length) {
        storedConversations = await this._store.listConversations(this._session.platformSessionId)
      }
      const directUsers = dialogs
        .filter((dialog) => dialog.conversation.kind === 'direct')
        .map((dialog) => directConversationUser(dialog.conversation))
      await this._persistUsers(directUsers)
      for (const conversation of storedConversations) {
        this._conversations.set(conversation.id, conversation)
        this._peerId(conversation.id)
      }
      for (const dialog of dialogs) {
        this._conversations.set(dialog.conversation.id, dialog.conversation)
        this._peerId(dialog.conversation.id)
      }
      await this._syncStoredUsers([
        ...storedConversations,
        ...dialogs.map((dialog) => dialog.conversation),
      ].flatMap((conversation) => conversation.kind === 'direct' ? [conversation.id] : []))
      this._peersHydratedAt = Date.now()
      this._peersHydratedPeerRevision = this._store?.peerRevision ?? -1
    })()
    this._peerHydration = pending
    try {
      await pending
    } finally {
      if (this._peerHydration === pending) this._peerHydration = undefined
    }
  }

  private async _loadDialogs(query: { limit?: number, afterId?: string } = { limit: 100 }): Promise<IMDialog[]> {
    return (await this._loadDialogPage(query)).dialogs
  }

  private async _loadDialogPage(
    query: { limit?: number, afterId?: string } = { limit: 100 },
  ): Promise<IMDialogPage> {
    const page = this._data
      ? await this._data.getDialogsPage(query)
      : await this._requireHistory(this._platform.getDialogs).call(this._platform, this._session, query)
    const dialogs = page.dialogs
    for (const dialog of dialogs) {
      this._conversations.set(dialog.conversation.id, dialog.conversation)
      if (dialog.readInboxMaxMessage) {
        this._readInboxMaxMessageIds.set(dialog.conversation.id, dialog.readInboxMaxMessage.id)
      } else {
        this._readInboxMaxMessageIds.delete(dialog.conversation.id)
      }
    }
    return { ...page, dialogs: dialogs.filter((dialog) => !this._isSubchannel(dialog.conversation)) }
  }

  private _effectiveFolderId(
    conversation: import('./platform.js').IMConversation,
    archivedPeerIds: ReadonlySet<string>,
  ): 0 | 1 {
    return qqGroupMsgMaskPolicy(conversation)?.folderId
      ?? (archivedPeerIds.has(conversation.id) ? 1 : 0)
  }

  /**
   * 自定义文件夹（`messages.dialogFilter`）的成员判定。
   *
   * 规则与官方一致：`pinnedPeers`/`includePeers` 里的会话无条件属于该文件夹，`excludePeers`
   * 里的永不属；其余按勾选的联系人/非联系人/群组/频道/Bot 类型筛选，一个都没勾时文件夹只含
   * 上面两类显式列出的会话（客户端把「只选指定会话」的文件夹就是这种形态）。
   */
  private async _customFolderMatcher(
    folderId: number,
    archivedPeerIds: ReadonlySet<string>,
  ): Promise<DialogFilterMatcher> {
    const filter = await this._dialogFolders?.getFilter(this._session.platformSessionId, folderId)
    if (!filter) throw new RpcError(400, 'FOLDER_ID_INVALID')
    const included = new Set([...filter.pinnedPeerIds, ...filter.includePeerIds])
    const excluded = new Set(filter.excludePeerIds)
    const kinds: DialogFilterKinds = {
      contacts: filter.contacts === true,
      nonContacts: filter.nonContacts === true,
      groups: filter.groups === true,
      broadcasts: filter.broadcasts === true,
      bots: filter.bots === true,
    }
    const anyKind = kinds.contacts || kinds.nonContacts || kinds.groups || kinds.broadcasts || kinds.bots
    return async (conversation, unreadCount) => {
      if (excluded.has(conversation.id)) return false
      if (!included.has(conversation.id)) {
        // 一个类型都没勾时文件夹只有显式包含的会话，不能退化成「全都要」。
        if (!anyKind) return false
        if (!this._dialogFilterKindMatches(conversation, kinds)) return false
      }
      if (filter.excludeArchived === true
        && this._effectiveFolderId(conversation, archivedPeerIds) === 1) return false
      if (filter.excludeRead === true && unreadCount <= 0) return false
      if (filter.excludeMuted === true) {
        const settings = await this._peerNotifySettings(conversation.id)
        if ((settings.muteUntil ?? 0) > Math.floor(Date.now() / 1000)) return false
      }
      return true
    }
  }

  private _dialogFilterKindMatches(
    conversation: import('./platform.js').IMConversation,
    kinds: DialogFilterKinds,
  ): boolean {
    if (conversation.kind === 'direct') {
      const isBot = conversation.metadata?.bot === true
        || this._platformUsers.get(conversation.id)?.metadata?.bot === true
      if (isBot) return kinds.bots
      return this._contactUserIds.has(conversation.id) ? kinds.contacts : kinds.nonContacts
    }
    if (conversation.kind === 'channel') return conversation.parentId === undefined
      ? kinds.broadcasts : kinds.groups
    if (conversation.kind === 'group') {
      // 平台把广播频道也报成 group 时按 `metadata.broadcast` 区分。
      return conversation.metadata?.broadcast === true ? kinds.broadcasts : kinds.groups
    }
    return false
  }

  private async _loadDialogFolderPage(
    query: { limit?: number, afterId?: string },
    folderId: 0 | 1,
    archivedPeerIds: ReadonlySet<string>,
  ): Promise<IMDialogPage> {
    return this._loadMatchingDialogPage(query, (conversation) =>
      this._effectiveFolderId(conversation, archivedPeerIds) === folderId)
  }

  /** 按谓词扫描上游会话分页；`countAll` 的平台（QQ）需要数完全部会话才能给出文件夹总数。 */
  private async _loadMatchingDialogPage(
    query: { limit?: number, afterId?: string },
    matches: (conversation: import('./platform.js').IMConversation, unreadCount: number) => boolean | Promise<boolean>,
  ): Promise<IMDialogPage> {
    const limit = Math.max(1, query.limit ?? 100)
    const selected: IMDialog[] = []
    const countAll = this._platform.platformKind === 'qq'
    let matching = 0
    let afterId = query.afterId
    let scanned = 0
    let exhausted = false
    const visitedOffsets = new Set<string | undefined>()
    while ((countAll || selected.length < limit) && scanned < 100_000) {
      if (visitedOffsets.has(afterId)) break
      visitedOffsets.add(afterId)
      const batchLimit = Math.max(100, limit)
      const page = await this._loadDialogPage({ limit: batchLimit, afterId })
      if (!page.dialogs.length) {
        exhausted = true
        break
      }
      scanned += page.dialogs.length
      const matched: IMDialog[] = []
      for (const dialog of page.dialogs) {
        if (await matches(dialog.conversation, dialog.unreadCount)) matched.push(dialog)
      }
      matching += matched.length
      if (selected.length < limit) selected.push(...matched.slice(0, limit - selected.length))
      const lastId = page.dialogs.at(-1)!.conversation.id
      const hasMore = Boolean(page.nextCursor)
        || (page.total !== undefined && scanned < page.total)
        || page.dialogs.length >= batchLimit
      if (!hasMore || lastId === afterId) {
        exhausted = true
        break
      }
      afterId = lastId
    }
    return {
      dialogs: selected,
      ...(matching > limit || !exhausted
        ? { nextCursor: afterId ?? selected.at(-1)?.conversation.id }
        : {}),
      ...(exhausted && !query.afterId ? { total: matching } : {}),
    }
  }

  // 桌面端依赖 `dialogFolder` 发现归档夹并进一步请求 `folder_id=1`。
  private async _archiveFolderDialog(loaded?: readonly IMDialog[], includeEmpty = false) {
    await this._hydrateUsers()
    const archivedPeerIds = await this._dialogFolders?.archivedPeerIds(
      this._session.platformSessionId,
    ) ?? new Set<string>()
    if (!loaded && this._platform.platformKind !== 'qq' && !archivedPeerIds.size) return
    const archived = (loaded ?? await this._loadAllDialogs()).filter((dialog) =>
      this._effectiveFolderId(dialog.conversation, archivedPeerIds) === 1)
    if (!archived.length) {
      if (!includeEmpty) return
      return {
        dialog: {
          _: 'dialogFolder' as const, folder: { _: 'folder' as const, id: 1, title: 'Archived Chats' },
          peer: { _: 'peerUser' as const, userId: 0 }, topMessage: 0,
          unreadMutedPeersCount: 0, unreadUnmutedPeersCount: 0,
          unreadMutedMessagesCount: 0, unreadUnmutedMessagesCount: 0,
        },
        messages: [], chats: [], users: [],
      }
    }
    const representative = archived.reduce((latest, dialog) =>
      (dialog.lastMessage?.timestamp ?? 0) > (latest.lastMessage?.timestamp ?? 0) ? dialog : latest)
    await this._persistUsers(archived.filter((dialog) => dialog.conversation.kind === 'direct')
      .map((dialog) => directConversationUser(dialog.conversation)))
    await this._syncStoredUsers(representative.lastMessage
      ? messageReferencedUserIds(representative.lastMessage) : [])
    let unreadMutedPeersCount = 0
    let unreadUnmutedPeersCount = 0
    let unreadMutedMessagesCount = 0
    let unreadUnmutedMessagesCount = 0
    for (const source of archived) {
      this._conversations.set(source.conversation.id, source.conversation)
      if (!source.unreadCount) continue
      const settings = await this._peerNotifySettings(source.conversation.id)
      const category = source.conversation.kind === 'direct' ? 'users'
        : source.conversation.kind === 'channel' ? 'broadcasts' : 'chats'
      const defaults = settings.muteUntil === undefined
        ? await this._notificationSettings?.get(this._session.platformSessionId, { type: category })
        : undefined
      if ((settings.muteUntil ?? defaults?.muteUntil ?? 0) > Math.floor(Date.now() / 1000)) {
        unreadMutedPeersCount++
        unreadMutedMessagesCount += source.unreadCount
      } else {
        unreadUnmutedPeersCount++
        unreadUnmutedMessagesCount += source.unreadCount
      }
    }
    const item = await this._materializeDialog(representative, undefined, 1)
    const dialog: tl.RawDialogFolder = {
      _: 'dialogFolder', folder: { _: 'folder', id: 1, title: 'Archived Chats' },
      peer: item.dialog.peer, topMessage: item.dialog.topMessage,
      unreadMutedPeersCount, unreadUnmutedPeersCount,
      unreadMutedMessagesCount, unreadUnmutedMessagesCount,
    }
    return {
      dialog, messages: item.message ? [item.message] : [],
      chats: item.chat ? [item.chat] : [], users: item.users,
    }
  }

  private async _loadAllDialogs(): Promise<IMDialog[]> {
    let afterId: string | undefined
    let scanned = 0
    const dialogs: IMDialog[] = []
    const visitedOffsets = new Set<string | undefined>()
    while (scanned < 100_000) {
      if (visitedOffsets.has(afterId)) break
      visitedOffsets.add(afterId)
      const page = await this._loadDialogPage({ limit: 500, afterId })
      if (!page.dialogs.length) break
      dialogs.push(...page.dialogs)
      scanned += page.dialogs.length
      const lastId = page.dialogs.at(-1)!.conversation.id
      const hasMore = Boolean(page.nextCursor)
        || (page.total !== undefined && scanned < page.total)
        || page.dialogs.length >= 500
      if (!hasMore || lastId === afterId) break
      afterId = lastId
    }
    return dialogs
  }

  private async _loadSubdialogPage(
    parentId: string,
    query: { limit?: number, afterId?: string },
  ): Promise<IMDialogPage> {
    const load = this._platform.getSubdialogs
    if (!load) return { dialogs: [], total: 0 }
    const page = this._data
      ? await this._data.getSubdialogsPage(parentId, query)
      : await load.call(this._platform, this._session, { id: parentId }, query)
    for (const dialog of page.dialogs) {
      this._conversations.set(dialog.conversation.id, dialog.conversation)
      if (dialog.readInboxMaxMessage) {
        this._readInboxMaxMessageIds.set(dialog.conversation.id, dialog.readInboxMaxMessage.id)
      }
    }
    await this._syncStoredUsers(page.dialogs.flatMap((dialog) => [
      ...(dialog.conversation.kind === 'direct' ? [dialog.conversation.id] : []),
      ...[dialog.lastMessage, dialog.readInboxMaxMessage]
        .flatMap((message) => message ? messageReferencedUserIds(message) : []),
    ]))
    return page
  }

  private async _getInputUser(input: tl.TypeInputUser): Promise<tl.TypeUser> {
    if (input._ === 'inputUserSelf') return this._makeSelfUser()
    if (input._ !== 'inputUser' && input._ !== 'inputUserFromMessage') {
      throw new RpcError(400, 'USER_ID_INVALID')
    }
    let peerId = this._tlToUser.get(input.userId)
    if (!peerId && this._store) {
      const row = await this._store.getUserByTlId(this._session.platformId, input.userId)
      if (row) {
        this._registerUser(row)
        peerId = row.platformUserId
      }
    }
    if (!peerId) throw new RpcError(400, 'USER_ID_INVALID')
    return this._getPeerUser(peerId)
  }

  private async _messageHidden(source: IMMessage): Promise<boolean> {
    return this._blockedPeers?.hidesMessage(
      this._session.platformSessionId, source, this._store,
    ) ?? false
  }

  private async _visibleMessages(items: readonly MaterializedMessage[]): Promise<MaterializedMessage[]> {
    if (!this._blockedPeers || this._blockedPeers.mode === 'show') return [...items]
    const visibility = new Map<string, boolean>()
    const output: MaterializedMessage[] = []
    for (const item of items) {
      const key = `${item.source.conversationId}\u0000${item.source.id}`
      let hidden = visibility.get(key)
      if (hidden === undefined) {
        hidden = await this._messageHidden(item.source)
        visibility.set(key, hidden)
      }
      if (!hidden) output.push(item)
    }
    return output
  }

  private async _visibleDialog(source: IMDialog): Promise<IMDialog> {
    if (!source.lastMessage || !await this._messageHidden(source.lastMessage)) return source
    const visible = await this._visibleMessages(await this._loadHistory(source.conversation.id, { limit: 100 }))
    return {
      ...source,
      lastMessage: visible[0]?.source,
      readInboxMaxMessage: undefined,
      unreadCount: 0,
    }
  }

  private async _projectMessages(
    items: readonly MaterializedMessage[],
  ): Promise<{ messages: tl.TypeMessage[], chats: tl.TypeChat[] }> {
    const projected = await Promise.all(items.map((item) => this._makeMessage(item)))
    return {
      messages: projected.map((item) => item.message),
      chats: uniqueChats(projected.flatMap((item) => item.chats)),
    }
  }

  private async _projectMessage(item: MaterializedMessage): Promise<tl.TypeMessage> {
    return (await this._projectMessages([item])).messages[0]!
  }

  /**
   * Republishes a message once its link preview finished fetching. Nothing in
   * the message itself changed: the edit exists so every client redraws it with
   * the card Telegram would have generated on its own.
   */
  private _publishLinkPreview(source: IMMessage): void {
    const onLocalEvent = this._onLocalEvent
    if (!onLocalEvent) return
    const conversation = this._conversations.get(source.conversationId)
    if (!conversation) return
    if (this._store) {
      // 抓取期间消息可能已被撤回或删除，此时不能再把它写回来。
      void this._store.findProjectedByPlatformId(
        this._session.platformSessionId, source.conversationId, source.id,
      ).then((stored) => {
        if (stored) this._emitLinkPreviewEdit(onLocalEvent, conversation, stored.source)
      }).catch(() => undefined)
      return
    }
    this._emitLinkPreviewEdit(onLocalEvent, conversation, source)
  }

  private _emitLinkPreviewEdit(
    onLocalEvent: NonNullable<DialogRpcOptions['onLocalEvent']>,
    conversation: IMConversation,
    source: IMMessage,
  ): void {
    void onLocalEvent(
      this._session,
      {
        type: 'message-edit',
        eventId: linkPreviewEditEventId(source.conversationId, source.id),
        conversation,
        message: source,
      },
      { forceDelivery: true },
    ).catch((error: unknown) => this._onTrace?.(
      'link preview update failed conversation=%s message=%s error=%s',
      source.conversationId, source.id, String(error),
    ))
  }

  private async _makeMessage(
    item: MaterializedMessage,
  ): Promise<import('./message-projection.js').MessageProjectionResult> {
    const source = this._blockedPeers?.filterMessageReactions(
      this._session.platformSessionId, item.source,
    ) ?? item.source
    const { tlId } = item
    const conversation = this._conversation(source.conversationId)
    const draft: import('./message-projection.js').MessageProjectionDraft = {
      source,
      chats: [] as tl.TypeChat[],
    }
    // 入群系统消息涉及的成员可能从未发过言，需先落库分配 Telegram 用户 ID。
    await this._resolveServiceMembers(source)
    // 链接预览是合成媒体，不从消息里读：缓存命中时直接画卡片，否则先挂普通链接、
    // 抓取完成后用一条本地编辑事件补上（与 Telegram 服务端生成预览的时序一致）。
    const linkPreview = item.ordinal === 0
      ? await this._linkPreviews?.previewFor(source, this._dcId, () => this._publishLinkPreview(source))
      : undefined
    const fallback = () => {
      const projectedSource = draft.source as IMMessage
      const sticker = projectedSource.content.parts.find((part) => part.type === 'sticker')
      const card = projectedSource.content.parts.find((part) => part.type === 'card')
      const reply = this._messageReplyHeader(projectedSource)
      const richMessage = draft.richMessage ?? makeTlArticleMedia(
        projectedSource, item.mediaRows ?? [], this._dcId, {
          userId: this._userId.bind(this),
          customEmojiId: this._reactions ? (definition) => {
            const reaction = this._reactions!.toTlReaction(projectedSource.conversationId, definition)
            return reaction._ === 'reactionCustomEmoji' ? reaction.documentId.toNumber() : undefined
          } : undefined,
        },
      ) ?? makeTlMarkdownArticle(projectedSource, this._dcId)
      return {
        message: projectTlMessage({
          platformSessionId: this._session.platformSessionId,
          conversation,
          source: projectedSource,
          tlId,
          ordinal: item.ordinal,
          fromId: {
            _: 'peerUser',
            userId: projectedSource.outgoing ? this._selfId : this._userId(projectedSource.senderId),
          },
          peerId: this._conversationPeer(conversation),
          groupedId: item.groupedId ?? undefined,
          richMessage,
          media: richMessage ? undefined : (draft.media ?? (item.media
            ? makeTlMessageMedia(item.media, projectedSource.timestamp, this._dcId)
            : sticker?.type === 'sticker'
              ? (stickerSharesMessage(projectedSource)
                  ? demoteStickerMedia(
                      this._stickers?.makeMessageMedia(sticker.sticker),
                      sticker.sticker.title || `${sticker.sticker.stickerId}.png`,
                    )
                  : this._stickers?.makeMessageMedia(sticker.sticker))
              : card?.type === 'card'
                ? makeTlCardPreview(card.card, this._dcId)
                : linkPreview)),
          entities: draft.entities ?? (item.ordinal === 0 ? this._messageEntities(projectedSource) : undefined),
          reactions: projectedSource.reactionContext?.reactions.length
            ? this._reactions?.messageReactions(
                projectedSource.conversationId, projectedSource, (id) => this._userId(id),
              )
            : undefined,
          replyToTlId: reply?.replyToMsgId,
          topicId: this._topicReplyHeader(conversation, tlId)?.replyToTopId,
          mentioned: item.ordinal === 0 && this._messageMentioned(projectedSource, reply?.replyToMsgId),
          unreadMention: item.unreadMention,
          userId: (platformUserId) => platformUserId === this._session.userId
            ? this._selfId
            : this._userToTl.get(platformUserId),
        }),
        chats: draft.chats,
      }
    }
    if (!this._messageProjection) return fallback()
    return this._messageProjection.project({
      mode: 'history',
      platform: this._platform,
      session: this._session,
      target: {
        conversation,
        peer: this._conversationPeer(conversation),
        title: conversation.title,
      },
      tlMessageId: tlId,
      ordinal: item.ordinal,
      storedMessageId: item.storedMessageId,
      draft,
    }, fallback)
  }

  private _rememberMessage(item: MaterializedMessage): void {
    const key = `${item.source.conversationId}\u0000${item.source.id}\u0000${item.ordinal}`
    this._messageToTl.set(key, item.tlId)
    const sourceId = item.source.sourceIds?.[item.ordinal]
    if (sourceId) this._messageToTl.set(`${item.source.conversationId}\u0000${sourceId}\u00000`, item.tlId)
    const nativeSequence = qqMessageSequenceFromMetadata(item.source.metadata)
    if (nativeSequence !== undefined && item.ordinal === 0) {
      this._messageToTl.set(qqSequenceKey(item.source.conversationId, nativeSequence), item.tlId)
    }
    this._tlToMessage.set(item.tlId, {
      peerId: item.source.conversationId,
      platformMessageId: sourceId ?? item.source.id,
      ordinal: item.ordinal,
      ...(nativeSequence !== undefined && item.ordinal === 0
        ? { nativeSequence: String(nativeSequence) }
        : {}),
      ...(isServiceMessage(item.source) ? { service: true } : {}),
    })
    this._messageOutgoingByTl.set(item.tlId, item.source.outgoing === true)
  }

  private async _rememberReplyTargets(
    messages: readonly IMMessage[],
    loadMissing = true,
  ): Promise<void> {
    if (!this._store) return
    const targets = new Map<string, { conversationId: string, key: string, message: IMMessage }>()
    // QQ 回复灰条时 `replyToId` 指向灰条自身，但灰条与正文消息共用 `msgSeq`；命中系统提示时需重解析到对应正文消息。
    const sidecars: Array<{ key: string, message: IMMessage }> = []
    for (const message of messages) {
      if (message.replyToId) {
        const key = `${message.conversationId}\u0000${message.replyToId}\u00000`
        const known = this._messageToTl.get(key)
        if (known === undefined) {
          targets.set(key, { conversationId: message.conversationId, key, message })
        } else if (this._tlToMessage.get(known)?.service) {
          sidecars.push({ key, message })
        }
      }
      const qqReplySequence = qqReplySequenceFromMetadata(message.metadata)
      if (qqReplySequence !== undefined) {
        const key = qqSequenceKey(message.conversationId, qqReplySequence)
        const known = this._messageToTl.get(key)
        if (known === undefined) {
          const projected = await this._store.findProjectedByNativeSequence(
            this._session.platformSessionId, message.conversationId, qqReplySequence,
          )
          if (projected) this._rememberProjection(projected)
        } else if (this._tlToMessage.get(known)?.service) {
          sidecars.push({ key, message })
        }
        continue
      }
      if (telegramReplyToMessageId(message)) {
        const replyToTlId = telegramReplyToMessageId(message)!
        if (!this._messageOutgoingByTl.has(replyToTlId)) {
          const projected = await this._store.findProjectedByTlId(
            this._session.platformSessionId, replyToTlId, message.conversationId,
          )
          if (projected) this._rememberProjection(projected)
        }
        continue
      }
    }
    await Promise.all([...targets.values()].map(async ({ conversationId, key, message }) => {
      let projected = await this._store!.findReplyTarget(this._session.platformSessionId, message)
      if (!projected && loadMissing && this._data && message.replyToId) {
        await this._data.getMessage(conversationId, message.replyToId).catch(() => null)
        projected = await this._store!.findReplyTarget(this._session.platformSessionId, message)
      }
      if (projected) this._rememberProjection(projected, key)
    }))
    await Promise.all(sidecars.map(async ({ key, message }) => {
      const projected = await this._store!.findReplyTarget(this._session.platformSessionId, message)
      if (projected) this._rememberProjection(projected, key)
    }))
  }

  /** 缓存已解析的消息投影，并将回复键绑定到目标正文消息（含灰条重解析后的目标）。 */
  private _rememberProjection(projected: ProjectedMessage, key?: string): void {
    for (const part of projected.parts) this._rememberMessage({
      source: projected.source,
      tlId: part.tlMessageId,
      ordinal: part.ordinal,
      storedMessageId: part.messageId,
      groupedId: part.groupedId ?? undefined,
      media: projected.media.find((entry) => entry.id === part.mediaId),
      mediaRows: projected.media,
    })
    if (key === undefined) return
    const primary = projected.parts.find((part) => part.ordinal === 0) ?? projected.parts[0]
    if (primary) this._messageToTl.set(key, primary.tlMessageId)
  }

  private _messageReplyHeader(source: IMMessage): tl.RawMessageReplyHeader | undefined {
    if (source.replyToId) {
      const replyToMsgId = this._messageToTl.get(
        `${source.conversationId}\u0000${source.replyToId}\u00000`,
      )
      if (replyToMsgId) return { _: 'messageReplyHeader', replyToMsgId }
    }
    const qqReplySequence = qqReplySequenceFromMetadata(source.metadata)
    if (qqReplySequence !== undefined) {
      const replyToMsgId = this._messageToTl.get(qqSequenceKey(source.conversationId, qqReplySequence))
      if (replyToMsgId) return { _: 'messageReplyHeader', replyToMsgId }
    }
    const nativeReplyTo = qqReplySequence === undefined ? telegramReplyToMessageId(source) : undefined
    if (nativeReplyTo) return { _: 'messageReplyHeader', replyToMsgId: nativeReplyTo }
  }

  private _messageMentioned(source: IMMessage, replyToTlId?: number): boolean {
    return this._conversation(source.conversationId).kind !== 'direct'
      && source.outgoing !== true && (
      messageMentionsUser(source, this._session.userId, sessionNumericUserId(this._session))
      || (replyToTlId !== undefined && this._messageOutgoingByTl.get(replyToTlId) === true)
    )
  }

  private async _resolveMentionConversation(
    peer: tl.TypeInputPeer,
    topMsgId?: number,
  ): Promise<string> {
    const peerId = this._resolvePeer(peer)
    if (!topMsgId) return peerId
    await this._ensureTopics(peerId)
    const childId = this._topicToConversation.get(topMsgId)
    if (!childId || this._conversation(childId).parentId !== peerId) {
      throw new RpcError(400, 'MSG_ID_INVALID')
    }
    return childId
  }

  private async _mentionDialog(conversationId: string): Promise<IMDialog | undefined> {
    return (await this._store?.readDialogs(
      this._session.platformSessionId, [conversationId],
    ))?.[0]
  }

  private async _preloadUnreadMentionCounts(
    conversationIds: readonly string[],
  ): Promise<ReadonlyMap<string, number>> {
    if (!this._store || !conversationIds.length) return new Map()
    return this._store.countUnreadMentionsMany(
      this._session.platformSessionId, conversationIds,
    )
  }

  private async _syncMentionStates(
    conversationId: string,
    history: readonly MaterializedMessage[],
    unreadCount: number,
    preloadedUnreadCount?: number,
  ): Promise<number> {
    if (this._conversation(conversationId).kind === 'direct') {
      if (this._store) {
        const unreadMentions = preloadedUnreadCount ?? await this._store.countUnreadMentions(
          this._session.platformSessionId, conversationId,
        )
        for (const item of history) item.unreadMention = false
        if (!unreadMentions) return 0
        const changedIds = await this._store.markMentionsRead(
          this._session.platformSessionId, conversationId,
        )
        return -changedIds.length
      }
      const states = this._memoryMentionStates.get(conversationId)
      const unreadMentions = [...(states?.values() ?? [])].filter((unread) => unread).length
      states?.clear()
      for (const item of history) item.unreadMention = false
      return -unreadMentions
    }
    const logical = [...new Map(history
      .filter((item) => item.ordinal === 0)
      .map((item) => [item.tlId, item])).values()]
      .sort((left, right) => right.tlId - left.tlId)
    const unreadIds = new Set(logical
      .filter((item) => item.source.outgoing !== true)
      .slice(0, Math.max(0, unreadCount))
      .map((item) => item.tlId))
    let createdUnreadCount = 0
    for (const item of logical) {
      const replyToTlId = this._messageReplyHeader(item.source)?.replyToMsgId
      const mentioned = this._messageMentioned(item.source, replyToTlId)
      if (this._store) {
        if (!mentioned) continue
        const createdUnread = await this._store.setMessageMentioned(
          this._session.platformSessionId,
          conversationId,
          item.tlId,
          mentioned,
          unreadIds.has(item.tlId),
        )
        if (createdUnread) createdUnreadCount++
        continue
      }
      let states = this._memoryMentionStates.get(conversationId)
      if (!states) this._memoryMentionStates.set(conversationId, states = new Map())
      if (!mentioned) states.delete(item.tlId)
      else if (!states.has(item.tlId)) states.set(item.tlId, unreadIds.has(item.tlId))
    }
    await this._applyUnreadMentionState(conversationId, history)
    return createdUnreadCount
  }

  private async _unreadMentionMessages(conversationId: string): Promise<MaterializedMessage[]> {
    if (!this._store) {
      const unread = this._memoryMentionStates.get(conversationId)
      return (await this._loadHistory(conversationId, { limit: 1_000 }))
        .filter((item) => item.ordinal === 0 && unread?.get(item.tlId) === true)
        .sort((left, right) => right.tlId - left.tlId)
    }
    const projected = await this._store.listUnreadMentions(
      this._session.platformSessionId, conversationId,
    )
    const output = projected.flatMap(({ source, parts, media }) => parts
      .filter((part) => part.ordinal === 0)
      .map((part): MaterializedMessage => ({
        source,
        tlId: part.tlMessageId,
        ordinal: part.ordinal,
        storedMessageId: part.messageId,
        groupedId: part.groupedId ?? undefined,
        media: media.find((entry) => entry.id === part.mediaId),
        mediaRows: media,
        unreadMention: true,
      })))
      .sort((left, right) => right.tlId - left.tlId)
    for (const item of output) this._rememberMessage(item)
    await this._rememberReplyTargets(output.map((item) => item.source), false)
    return output
  }

  private async _applyUnreadMentionState(
    conversationId: string,
    history: readonly MaterializedMessage[],
  ): Promise<void> {
    const unreadIds = this._store
      ? await this._store.listUnreadMentionIds(this._session.platformSessionId, conversationId)
      : new Set([...(this._memoryMentionStates.get(conversationId)?.entries() ?? [])]
          .filter(([, unread]) => unread)
          .map(([tlMessageId]) => tlMessageId))
    for (const item of history) {
      item.unreadMention = item.ordinal === 0 && unreadIds.has(item.tlId)
    }
  }

  private _messageEntities(source: IMMessage): tl.TypeMessageEntity[] | undefined {
    const output: tl.TypeMessageEntity[] = []
    let base = 0
    const rendered = source.content.parts.flatMap((part) => {
      const text = messagePartText(part)
      return text ? [{ part, text }] : []
    })
    for (const [index, { part, text }] of rendered.entries()) {
      for (const entity of part.type === 'text' ? part.entities ?? [] : []) {
        if (entity.offset < 0 || entity.length <= 0 || entity.offset + entity.length > text.length) continue
        if (entity.type === 'mention') {
          output.push({
            _: 'messageEntityMentionName',
            offset: base + entity.offset,
            length: entity.length,
            userId: this._userId(entity.userId),
          })
        } else if (entity.type === 'text-link') {
          output.push({
            _: 'messageEntityTextUrl', offset: base + entity.offset, length: entity.length,
            url: entity.url,
          })
        } else if (entity.type === 'bold') {
          output.push({ _: 'messageEntityBold', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'italic') {
          output.push({ _: 'messageEntityItalic', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'underline') {
          output.push({ _: 'messageEntityUnderline', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'strikethrough') {
          output.push({ _: 'messageEntityStrike', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'code') {
          output.push({ _: 'messageEntityCode', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'pre') {
          output.push({
            _: 'messageEntityPre', offset: base + entity.offset, length: entity.length,
            language: entity.language ?? '',
          })
        } else if (entity.type === 'blockquote') {
          output.push({ _: 'messageEntityBlockquote', offset: base + entity.offset, length: entity.length })
        } else if (entity.type === 'custom-emoji'
          && entity.definition.presentation.type === 'custom' && this._reactions) {
          // 统一按全局 key 解析，同时保留旧版按会话分配的 ID 兼容已缓存该消息的客户端。
          const documentId = this._reactions.registerInlineCustomEmoji(
            source.conversationId, entity.definition,
          )
          if (documentId !== undefined) output.push({
            _: 'messageEntityCustomEmoji', offset: base + entity.offset, length: entity.length,
            documentId: Long.fromNumber(documentId),
          })
        }
      }
      if (part.type === 'card') {
        const url = cardUrl(part.card)
        if (url) output.push({
          _: 'messageEntityTextUrl', offset: base, length: text.length, url,
        })
      }
      base += text.length + (index + 1 < rendered.length ? 1 : 0)
    }
    return output.length ? output : undefined
  }

  private _inputTextPart(text: string, entities?: tl.TypeMessageEntity[]): IMMessageInput['parts'][number] {
    const mapped: IMTextEntity[] = []
    for (const entity of entities ?? []) {
      const input = entity as any
      if (entity._ === 'messageEntityCustomEmoji') {
        const definition = this._reactions?.resolveCustomEmoji(Number(input.documentId))
        if (definition && input.offset >= 0 && input.length > 0 && input.offset + input.length <= text.length) {
          mapped.push({ type: 'custom-emoji', offset: input.offset, length: input.length, definition })
        }
        continue
      }
      if (entity._ === 'messageEntityMention') {
        const userId = this._mentionedUserId(text, input.offset, input.length)
        if (userId) mapped.push({ type: 'mention', offset: input.offset, length: input.length, userId })
        continue
      }
      if (entity._ !== 'inputMessageEntityMentionName' && entity._ !== 'messageEntityMentionName') continue
      let userId: string | undefined
      if (input.userId?._ === 'inputUserSelf') userId = this._session.userId
      else if (input.userId?._ === 'inputUser') userId = this._tlToUser.get(Number(input.userId.userId))
      else if (input.userId !== undefined) userId = this._tlToUser.get(Number(input.userId))
      if (!userId || input.offset < 0 || input.length <= 0 || input.offset + input.length > text.length) continue
      mapped.push({ type: 'mention', offset: input.offset, length: input.length, userId })
    }
    for (const inferred of plainUsernameMentions(text)) {
      if (mapped.some((entity) => rangesOverlap(entity, inferred))) continue
      const userId = this._mentionedUserId(text, inferred.offset, inferred.length)
      if (userId) mapped.push({ ...inferred, type: 'mention', userId })
    }
    mapped.sort((left, right) => left.offset - right.offset || left.length - right.length)
    return { type: 'text', text, entities: mapped.length ? mapped : undefined }
  }

  private async _hydrateMentionUsernames(text: string, entities?: tl.TypeMessageEntity[]): Promise<void> {
    const ranges = [
      ...(entities ?? []).flatMap((entity) => entity._ === 'messageEntityMention'
        ? [{ offset: entity.offset, length: entity.length }]
        : []),
      ...plainUsernameMentions(text),
    ]
    if (!ranges.length) return
    if (ranges.some((range) => this._mentionedUserId(text, range.offset, range.length))) return
    if (this._store) {
      for (const row of await this._store.listUsers(this._session.platformId)) this._registerUser(row)
    }
    for (const user of this._storedUsers.values()) this._rememberUsername(user.id, user.username)
    if (ranges.some((range) => this._mentionedUserId(text, range.offset, range.length))) return
    await this.getContacts()
    for (const user of this._storedUsers.values()) this._rememberUsername(user.id, user.username)
  }

  private _mentionedUserId(text: string, offset: number, length: number): string | undefined {
    if (offset < 0 || length <= 1 || offset + length > text.length || text[offset] !== '@') return
    const peers = this._peersByUsername.get(normalizeUsername(text.slice(offset + 1, offset + length)))
    return peers?.size === 1 ? peers.values().next().value : undefined
  }

  private _rememberUsername(peerId: string, username: string | undefined): void {
    // 仅含标题的部分投影（如私聊会话项）不带用户名，忽略空值以免清空已有的反向索引。
    if (!username) return
    const previous = this._usernameByPeer.get(peerId)
    if (previous) {
      const peers = this._peersByUsername.get(previous)
      peers?.delete(peerId)
      if (!peers?.size) this._peersByUsername.delete(previous)
    }
    const normalized = normalizeUsername(username)
    if (!normalized) {
      this._usernameByPeer.delete(peerId)
      return
    }
    this._usernameByPeer.set(peerId, normalized)
    let peers = this._peersByUsername.get(normalized)
    if (!peers) this._peersByUsername.set(normalized, peers = new Set())
    peers.add(peerId)
  }

  private _multiMediaCaption(items: SendMultiMediaRequest['multiMedia']): IMMessageInput['parts'][number] {
    const parts = items.filter((item) => item.message).map((item) =>
      this._inputTextPart(item.message, item.entities))
    const text = parts.map((part) => part.type === 'text' ? part.text : '').join('\n')
    const entities: IMTextEntity[] = []
    let base = 0
    for (const [index, part] of parts.entries()) {
      if (part.type === 'text') {
        entities.push(...(part.entities ?? []).map((entity) => ({ ...entity, offset: entity.offset + base })))
        base += part.text.length + (index + 1 < parts.length ? 1 : 0)
      }
    }
    return { type: 'text', text, entities: entities.length ? entities : undefined }
  }

  private async _resolveReplyTarget(
    conversationId: string,
    replyTo?: tl.TypeInputReplyTo,
  ): Promise<{ id: string, nativeSequence?: string } | undefined> {
    if (replyTo?._ !== 'inputReplyToMessage') return
    const remembered = this._tlToMessage.get(replyTo.replyToMsgId)
    if (remembered?.peerId === conversationId) {
      return {
        id: remembered.platformMessageId,
        ...(remembered.nativeSequence ? { nativeSequence: remembered.nativeSequence } : {}),
      }
    }
    if (!this._store) return
    const projected = await this._store.findProjectedByTlId(
      this._session.platformSessionId, replyTo.replyToMsgId, conversationId,
    )
    if (!projected) return
    const part = projected.parts.find((item) => item.tlMessageId === replyTo.replyToMsgId)
    const ordinal = part?.ordinal ?? 0
    const nativeSequence = part?.nativeSequence ?? qqMessageSequenceFromMetadata(projected.source.metadata)
    return {
      id: projected.source.sourceIds?.[ordinal] ?? projected.source.id,
      ...(nativeSequence === null || nativeSequence === undefined
        ? {}
        : { nativeSequence: String(nativeSequence) }),
    }
  }

  private _emptyMessages(conversation: import('./platform.js').IMConversation): tl.messages.RawMessages {
    return {
      _: 'messages.messages', messages: [], topics: [],
      chats: conversation.kind === 'direct' ? [] : [this._makeChat(conversation)],
      users: [this._makeSelfUser()],
    }
  }

  private async _getPeerUser(peerId: string, fallbackName?: string): Promise<tl.RawUser> {
    if (peerId === this._session.userId) return this._makeSelfUser()
    const cached = this._peerUsers.get(peerId)
    if (cached) return cached
    const pending = this._pendingPeerUsers.get(peerId)
    if (pending) return pending
    const lookup = Promise.resolve()
      .then(async () => {
        const local = this._storedUsers.get(peerId)
          ?? await this._store?.getUser(this._session.platformId, peerId).then((row) => {
            if (!row) return
            this._registerUser(row)
            return toUser(row)
          })
        // 消息入库时可能先写入以平台 ID 为名称的占位用户，需继续向平台拉取完整资料替换。
        const stored = local && !isPlaceholderUser(local) ? local : undefined
        const upstream = stored ? undefined : await this._getPlatformUser(peerId)
        const user = stored ?? upstream ?? local ?? { id: peerId, firstName: fallbackName ?? peerId }
        if (upstream || !local) await this._persistUsers([user])
        return this._makePeerUser(user)
      })
      .then((user) => {
        this._peerUsers.set(peerId, user)
        return user
      })
      .finally(() => this._pendingPeerUsers.delete(peerId))
    this._pendingPeerUsers.set(peerId, lookup)
    return lookup
  }

  private _getPlatformUser(peerId: string): Promise<IMUser<any> | null> {
    const cached = this._platformUsers.get(peerId)
    if (cached) return Promise.resolve(cached)
    const pending = this._pendingPlatformUsers.get(peerId)
    if (pending) return pending
    const lookup = Promise.resolve()
      .then(() => this._platform.getUser?.(this._session, peerId) ?? null)
      .then((user) => {
        if (user) this._platformUsers.set(peerId, user)
        return user
      })
      .finally(() => this._pendingPlatformUsers.delete(peerId))
    this._pendingPlatformUsers.set(peerId, lookup)
    return lookup
  }

  private async _getMessageSender(message: IMMessage<any>): Promise<tl.RawUser> {
    if (message.senderId === this._session.userId) return this._makeSelfUser(message.sender?.avatar)
    if (!message.sender || (
      message.sender.firstName === message.sender.id
      && !message.sender.lastName
      && !message.sender.username
      && !message.sender.avatar
      && Object.keys(message.sender.metadata ?? {}).length === 0
    )) return this._getPeerUser(message.senderId)
    await this._persistUsers([message.sender])
    const user = this._makePeerUser(message.sender)
    this._peerUsers.set(message.senderId, user)
    return user
  }

  private async _messageSenders(messages: readonly IMMessage<any>[]): Promise<tl.RawUser[]> {
    const senders = new Map<string, IMMessage<any>>()
    for (const message of messages) senders.set(message.senderId, message)
    const resolved = await Promise.all([...senders.values()].map((message) => this._getMessageSender(message)))
    const referenced = new Map<string, IMServiceMember>()
    for (const message of messages) {
      for (const member of this._serviceMemberUsers(message, senders.keys())) {
        if (!referenced.has(member.id)) referenced.set(member.id, member)
      }
    }
    return [
      ...resolved,
      ...await Promise.all([...referenced.values()].map(
        (member) => this._getPeerUser(member.id, member.name),
      )),
    ]
  }

  private _serviceMemberUsers(
    message: IMMessage<any>,
    exclude: Iterable<string> = [],
  ): IMServiceMember[] {
    const covered = new Set(exclude)
    const members = new Map<string, IMServiceMember>()
    for (const member of serviceActionMembers(message.content.serviceAction)) {
      if (!member.id || member.id === this._session.userId || covered.has(member.id)) continue
      if (!members.has(member.id)) members.set(member.id, member)
    }
    return [...members.values()]
  }

  private async _resolveServiceMembers(message: IMMessage<any>): Promise<void> {
    const members = this._serviceMemberUsers(message)
    if (!members.length) return
    await Promise.all(members.map((member) => this._getPeerUser(member.id, member.name)))
  }

  private async _messageUsers(message: IMMessage<any>): Promise<tl.RawUser[]> {
    const users = new Map<number, tl.RawUser>()
    const sender = await this._getMessageSender(message)
    users.set(sender.id, sender)
    const noticeNames = new Map(serviceActionMembers(message.content.serviceAction)
      .map((member) => [member.id, member.name]))
    for (const platformUserId of messageReferencedUserIds(message)) {
      if (platformUserId === message.senderId) continue
      const user = platformUserId === this._session.userId
        ? this._makeSelfUser()
        : await this._getPeerUser(platformUserId, noticeNames.get(platformUserId))
      users.set(user.id, user)
    }
    return [...users.values()]
  }

  private async _allMembers(conversationId: string): Promise<IMConversationMember<any>[]> {
    if (!this._platform.capabilities.members?.list || !this._platform.getConversationMembers) return []
    const page = await this._loadMemberPage(conversationId, 10_000)
    return [...page.members]
  }

  private async _canEditAnyMessage(conversationId: string): Promise<boolean> {
    const conversation = this._conversation(conversationId)
    if (conversation.kind === 'direct') return false
    const member = this._platform.getConversationMember
      ? await this._platform.getConversationMember(
          this._session, { id: conversationId }, this._session.userId,
        )
      : (await this._allMembers(conversationId)).find((item) => item.user.id === this._session.userId)
    return member?.permissions?.editAnyMessage === true
  }

  private async _canDeleteAnyMessage(conversationId: string): Promise<boolean> {
    const conversation = this._conversation(conversationId)
    if (conversation.kind === 'direct') return false
    const member = this._platform.getConversationMember
      ? await this._platform.getConversationMember(
          this._session, { id: conversationId }, this._session.userId,
        )
      : (await this._allMembers(conversationId)).find((item) => item.user.id === this._session.userId)
    return member?.permissions?.deleteAnyMessage === true
  }

  private async _memberPage(
    conversationId: string,
    offset: number,
    limit: number,
  ): Promise<import('./platform.js').IMConversationMemberPage<any>> {
    if (!this._platform.capabilities.members?.list || !this._platform.getConversationMembers || limit <= 0) {
      return { members: [] }
    }
    const page = await this._loadMemberPage(conversationId, Math.min(10_000, offset + limit))
    const members = page.members.slice(offset, offset + limit)
    const nextOffset = offset + members.length
    return {
      members,
      total: page.total ?? (page.complete ? page.members.length : undefined),
      nextCursor: nextOffset < page.members.length || !page.complete ? String(nextOffset) : undefined,
    }
  }

  private async _loadMemberPage(conversationId: string, endOffset: number) {
    let state = this._memberPages.get(conversationId)
    if (!state) {
      state = { members: [], complete: false, seenCursors: new Set() }
      this._memberPages.set(conversationId, state)
    }
    const requestedEnd = Math.min(10_000, Math.max(0, endOffset))
    while (!state.complete && state.members.length < requestedEnd) {
      const pending = this._pendingMemberPages.get(conversationId)
      if (pending) {
        await pending
        continue
      }
      let loading!: Promise<void>
      loading = this._loadNextMemberPage(conversationId, state, requestedEnd)
        .finally(() => {
          if (this._pendingMemberPages.get(conversationId) === loading) {
            this._pendingMemberPages.delete(conversationId)
          }
        })
      this._pendingMemberPages.set(conversationId, loading)
      await loading
    }
    return state
  }

  private async _loadNextMemberPage(
    conversationId: string,
    state: MemberPageState,
    requestedEnd: number,
  ): Promise<void> {
    const cursor = state.nextCursor
    // QQNT 每次原生只返回约 30 名成员；每次至少请求 100 条并缓存多出部分，防止单页过短被 Android 误判为最后一页。
    const requestLimit = Math.min(500, Math.max(100, requestedEnd - state.members.length))
    const page = await this._platform.getConversationMembers(
      this._session, { id: conversationId }, { cursor, limit: requestLimit },
    )
    state.members.push(...page.members)
    state.total = page.total ?? state.total

    const nextCursor = page.nextCursor
    const repeatedCursor = Boolean(nextCursor && (
      nextCursor === cursor || state.seenCursors.has(nextCursor)
    ))
    if (!nextCursor || !page.members.length || repeatedCursor
      || (state.total !== undefined && state.members.length >= state.total)) {
      state.complete = true
      state.nextCursor = undefined
    } else {
      state.nextCursor = nextCursor
      state.seenCursors.add(nextCursor)
    }
    await this._persistUsers(page.members.map((member) => member.user))
    if (this._conversationMembers) {
      const groupId = displayGroupConversationId(this._conversations.get(conversationId))
      if (groupId) {
        if (state.complete && !repeatedCursor && state.members.length > 0) {
          await this._conversationMembers.reconcileConversationMembers(
            this._session.platformSessionId,
            groupId,
            state.members.map((member) => member.user.id),
          )
        } else if (page.members.length > 0) {
          await this._conversationMembers.recordMembers(
            this._session.platformSessionId,
            groupId,
            page.members.map((member) => member.user.id),
            'member-list',
          )
        }
      }
    }
  }

  private async _commonGroupConversations(peerId: string): Promise<IMConversation[]> {
    if (!peerId || peerId === this._session.userId) return []
    const candidateIds = new Set<string>()
    if (this._conversationMembers) {
      const stored = await this._conversationMembers.listUserConversations(
        this._session.platformSessionId, peerId,
      )
      for (const id of stored) candidateIds.add(id)
    }
    for (const [conversationId, state] of this._memberPages) {
      if (state.members.some((member) => member.user.id === peerId)) {
        candidateIds.add(conversationId)
      }
    }
    if (this._platform.getCommonConversations) {
      try {
        for (const id of await this._platform.getCommonConversations(this._session, peerId)) {
          candidateIds.add(id)
        }
      } catch {
      }
    }

    const resolved = new Map<string, IMConversation>()
    for (const rawId of candidateIds) {
      let conversation = this._conversations.get(rawId)
      if (!conversation && this._store) {
        conversation = await this._store.getConversation(this._session.platformSessionId, rawId)
        if (conversation) {
          this._conversations.set(conversation.id, conversation)
          this._peerId(conversation.id)
        }
      }
      if (!conversation) continue
      const groupId = displayGroupConversationId(conversation)
      if (!groupId) continue
      if (groupId !== conversation.id) {
        let parent = this._conversations.get(groupId)
        if (!parent && this._store) {
          parent = await this._store.getConversation(this._session.platformSessionId, groupId)
          if (parent) {
            this._conversations.set(parent.id, parent)
            this._peerId(parent.id)
          }
        }
        if (!parent || displayGroupConversationId(parent) !== parent.id) continue
        conversation = parent
      }
      if (this._isSubchannel(conversation)) continue
      resolved.set(conversation.id, conversation)
    }

    return [...resolved.values()].sort(
      (left, right) => this._peerId(right.id) - this._peerId(left.id),
    )
  }

  private _makeMemberUser(member: IMConversationMember<any>): tl.RawUser {
    return member.user.id === this._session.userId
      ? this._makeSelfUser(member.user.avatar)
      : this._makePeerUser(member.user)
  }

  private _makeChannelParticipant(member: IMConversationMember<any>): tl.TypeChannelParticipant {
    const self = member.user.id === this._session.userId
    const userId = self ? this._selfId : this._userId(member.user.id)
    if (member.role === 'owner') {
      return {
        _: 'channelParticipantCreator', userId,
        adminRights: makeAdminRights(member.permissions, true), rank: member.title,
      }
    }
    if (member.role === 'administrator') {
      return {
        _: 'channelParticipantAdmin', self: self || undefined, userId,
        promotedBy: this._selfId, date: member.joinedAt ?? 0,
        adminRights: makeAdminRights(member.permissions), rank: member.title,
      }
    }
    if (self) {
      return {
        _: 'channelParticipantSelf', userId, inviterId: this._selfId,
        date: member.joinedAt ?? 0, rank: member.title,
      }
    }
    return { _: 'channelParticipant', userId, date: member.joinedAt ?? 0, rank: member.title }
  }

  private _makePeerUser(user: IMUser): tl.RawUser {
    this._rememberUsername(user.id, user.username)
    const contact = this._contactUserIds.has(user.id)
    return makeUser({
      id: this._userId(user.id), bot: user.metadata?.bot === true || undefined, firstName: user.firstName,
      lastName: user.lastName, username: user.username,
      contact: contact || undefined, mutualContact: contact || undefined,
      photo: user.avatar ? this._makeAvatarPhoto(user.avatar, 'user') : undefined,
    })
  }

  private _makeSelfUser(avatar?: IMMedia<any>): tl.RawUser {
    const profile = this._selfUser
    const photo = avatar ?? profile?.avatar
    return makeUser({
      id: this._authenticatedSelfId ?? this._selfId,
      self: true,
      premium: true,
      firstName: profile?.firstName ?? String(this._session.metadata.firstName ?? 'Bridge'),
      lastName: profile?.lastName ?? this._session.metadata.lastName as string | undefined,
      username: profile?.username ?? this._session.metadata.username as string | undefined,
      phone: this._session.virtualPhone,
      photo: photo ? this._makeAvatarPhoto(photo, 'user') : undefined,
    })
  }

  private _resolvePeer(peer: tl.TypeInputPeer): string {
    if (peer._ === 'inputPeerSelf') return this._session.userId
    if (peer._ !== 'inputPeerUser' && peer._ !== 'inputPeerChannel') {
      throw new RpcError(400, 'PEER_ID_INVALID')
    }
    const tlId = inputPeerId(peer)
    let id = peer._ === 'inputPeerUser'
      ? this._tlToUser.get(tlId)
      : this._tlToPeer.get(tlId)
    if (!id) throw new RpcError(400, 'PEER_ID_INVALID')
    const conversation = this._conversation(id)
    if (peer._ === 'inputPeerUser' && conversation.kind !== 'direct') throw new RpcError(400, 'PEER_ID_INVALID')
    if (peer._ === 'inputPeerChannel' && !this._isTelegramChannel(conversation)) throw new RpcError(400, 'PEER_ID_INVALID')
    return id
  }

  private _resolveFolderInputPeer(peer: tl.TypeInputPeer): string {
    if (peer._ === 'inputPeerSelf') return '\u0000self'
    return this._resolvePeer(peer)
  }

  private _folderInputPeer(peerId: string): tl.TypeInputPeer {
    if (peerId === '\u0000self') return { _: 'inputPeerSelf' }
    const conversation = this._conversation(peerId)
    if (conversation.kind === 'direct') {
      return { _: 'inputPeerUser', userId: this._userId(peerId), accessHash: Long.ZERO }
    }
    return { _: 'inputPeerChannel', channelId: this._peerId(peerId), accessHash: Long.ONE }
  }

  private _storeDialogFilter(filter: tl.RawDialogFilter | tl.RawDialogFilterChatlist): StoredDialogFilter {
    return {
      kind: filter._,
      ...('contacts' in filter && filter.contacts ? { contacts: true } : {}),
      ...('nonContacts' in filter && filter.nonContacts ? { nonContacts: true } : {}),
      ...('groups' in filter && filter.groups ? { groups: true } : {}),
      ...('broadcasts' in filter && filter.broadcasts ? { broadcasts: true } : {}),
      ...('bots' in filter && filter.bots ? { bots: true } : {}),
      ...('excludeMuted' in filter && filter.excludeMuted ? { excludeMuted: true } : {}),
      ...('excludeRead' in filter && filter.excludeRead ? { excludeRead: true } : {}),
      ...('excludeArchived' in filter && filter.excludeArchived ? { excludeArchived: true } : {}),
      ...(filter.titleNoanimate ? { titleNoanimate: true } : {}),
      ...('hasMyInvites' in filter && filter.hasMyInvites ? { hasMyInvites: true } : {}),
      title: encodeDialogFilterTitle(filter.title),
      ...(filter.emoticon !== undefined ? { emoticon: filter.emoticon } : {}),
      ...(filter.color !== undefined ? { color: filter.color } : {}),
      pinnedPeerIds: filter.pinnedPeers.map((peer) => this._resolveFolderInputPeer(peer)),
      includePeerIds: filter.includePeers.map((peer) => this._resolveFolderInputPeer(peer)),
      excludePeerIds: 'excludePeers' in filter
        ? filter.excludePeers.map((peer) => this._resolveFolderInputPeer(peer))
        : [],
    }
  }

  private _makeDialogFilter(filterId: number, stored: StoredDialogFilter): tl.TypeDialogFilter {
    const common = {
      id: filterId,
      title: decodeDialogFilterTitle(stored.title),
      ...(stored.titleNoanimate ? { titleNoanimate: true } : {}),
      ...(stored.emoticon !== undefined ? { emoticon: stored.emoticon } : {}),
      ...(stored.color !== undefined ? { color: stored.color } : {}),
      pinnedPeers: stored.pinnedPeerIds.map((peerId) => this._folderInputPeer(peerId)),
      includePeers: stored.includePeerIds.map((peerId) => this._folderInputPeer(peerId)),
    }
    if (stored.kind === 'dialogFilterChatlist') {
      return {
        _: 'dialogFilterChatlist', ...common,
        ...(stored.hasMyInvites ? { hasMyInvites: true } : {}),
      }
    }
    return {
      _: 'dialogFilter', ...common,
      ...(stored.contacts ? { contacts: true } : {}),
      ...(stored.nonContacts ? { nonContacts: true } : {}),
      ...(stored.groups ? { groups: true } : {}),
      ...(stored.broadcasts ? { broadcasts: true } : {}),
      ...(stored.bots ? { bots: true } : {}),
      ...(stored.excludeMuted ? { excludeMuted: true } : {}),
      ...(stored.excludeRead ? { excludeRead: true } : {}),
      ...(stored.excludeArchived ? { excludeArchived: true } : {}),
      excludePeers: stored.excludePeerIds.map((peerId) => this._folderInputPeer(peerId)),
    }
  }

  private _resolveBlockedUser(peer: tl.TypeInputPeer): string {
    if (peer._ !== 'inputPeerUser') throw new RpcError(400, 'USER_ID_INVALID')
    const platformUserId = this._tlToUser.get(peer.userId)
    if (!platformUserId || platformUserId === this._session.userId) {
      throw new RpcError(400, 'USER_ID_INVALID')
    }
    return platformUserId
  }

  private _resolveInputUser(user: tl.TypeInputUser): string {
    if (user._ === 'inputUserSelf') return this._session.userId
    if (user._ !== 'inputUser' && user._ !== 'inputUserFromMessage') {
      throw new RpcError(400, 'USER_ID_INVALID')
    }
    const platformUserId = this._tlToUser.get(user.userId)
    if (!platformUserId) throw new RpcError(400, 'USER_ID_INVALID')
    return platformUserId
  }

  private _resolveChannel(channel: tl.TypeInputChannel): import('./platform.js').IMConversation {
    if (channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
    const peerId = this._tlToPeer.get(channel.channelId)
    const conversation = peerId ? this._conversation(peerId) : undefined
    if (!conversation || !this._isTelegramChannel(conversation)) throw new RpcError(400, 'CHANNEL_INVALID')
    return conversation
  }

  private _resolveMessageTarget(peer: tl.TypeInputPeer, replyTo?: tl.TypeInputReplyTo): string {
    const parentId = this._resolvePeer(peer)
    if (replyTo?._ !== 'inputReplyToMessage') return parentId
    const topicId = replyTo.topMsgId ?? replyTo.replyToMsgId
    const childId = this._topicToConversation.get(topicId)
    return childId && this._conversation(childId).parentId === parentId ? childId : parentId
  }

  private async _resolveDraftScope(
    peer: tl.TypeInputPeer,
    replyTo?: tl.TypeInputReplyTo,
  ): Promise<{ conversationId: string, topMsgId: number }> {
    const parentId = this._resolvePeer(peer)
    if (replyTo?._ !== 'inputReplyToMessage') return { conversationId: parentId, topMsgId: 0 }
    if (replyTo.topMsgId !== undefined && !this._topicToConversation.has(replyTo.topMsgId)) {
      const parent = this._conversation(parentId)
      if (parent.kind === 'channel') await this._ensureTopics(parentId)
    }
    const topMsgId = replyTo.topMsgId
      ?? (this._topicToConversation.has(replyTo.replyToMsgId) ? replyTo.replyToMsgId : 0)
    const childId = topMsgId ? this._topicToConversation.get(topMsgId) : undefined
    if (!childId || this._conversation(childId).parentId !== parentId) {
      return { conversationId: parentId, topMsgId: 0 }
    }
    return { conversationId: childId, topMsgId }
  }

  private async _mainDrafts(): Promise<Map<string, StoredDraft>> {
    const drafts = await this._drafts?.list(this._session.platformSessionId) ?? []
    const servable = drafts
      .filter((draft) => draft.topMsgId === 0)
      .map((draft) => ({
        ...draft,
        draft: this._servableDraft(draft.draft as tl.RawDraftMessage),
      }))
    return new Map(servable.map((draft) => [draft.conversationId, draft]))
  }

  private _makeDraftUpdate(stored: {
    conversationId: string
    topMsgId: number
    draft: tl.TypeDraftMessage
  }): tl.RawUpdateDraftMessage {
    const conversation = this._conversation(stored.conversationId)
    const display = stored.topMsgId && conversation.parentId
      ? this._conversation(conversation.parentId)
      : conversation
    return {
      _: 'updateDraftMessage',
      peer: this._conversationPeer(display),
      topMsgId: stored.topMsgId || undefined,
      draft: stored.draft,
    }
  }

  private async _publishDraft(
    conversationId: string,
    topMsgId: number,
    draft: tl.TypeDraftMessage,
  ): Promise<void> {
    if (!this._onDraftUpdate) return
    const update = this._makeDraftUpdate({ conversationId, topMsgId, draft })
    await this._onDraftUpdate(this._session, update, this._authKeyId)
  }

  /**
   * The draft a send is about to consume.
   *
   * The client writes the next draft as soon as the user starts typing, which
   * can happen while a slow send is still in flight. The clear that follows the
   * send only knows the draft captured here, so anything written afterwards
   * survives.
   */
  private async _draftBeforeSend(
    peer: tl.TypeInputPeer,
    replyTo?: tl.TypeInputReplyTo,
  ): Promise<StoredDraft | undefined> {
    if (!this._drafts) return
    try {
      await this._hydratePeers()
      const scope = await this._resolveDraftScope(peer, replyTo)
      return await this._drafts.get(this._session.platformSessionId, scope.conversationId, scope.topMsgId)
    } catch (error) {
      this._onTrace?.('draft snapshot before send failed: %s', String(error))
    }
  }

  /**
   * Drops the stored draft the send was based on, and only that one.
   *
   * The stored draft is compared with the snapshot taken before the send: a
   * newer one means the user already started the next message, so it stays.
   * Nothing is published either way: the sending client already cleared its
   * own composer when the send started, and an empty draft pushed now would
   * make it (or the account's other devices) re-apply a cleared draft on top
   * of whatever is being typed.
   */
  private async _clearDraftAfterSend(
    peer: tl.TypeInputPeer,
    replyTo: tl.TypeInputReplyTo | undefined,
    sentDraft: StoredDraft | undefined,
  ): Promise<void> {
    if (!this._drafts || !sentDraft) return
    try {
      const scope = await this._resolveDraftScope(peer, replyTo)
      const current = await this._drafts.get(this._session.platformSessionId, scope.conversationId, scope.topMsgId)
      if (!current) return
      if (current.draft.date !== sentDraft.draft.date || current.draft.message !== sentDraft.draft.message) return
      await this._drafts.remove(this._session.platformSessionId, scope.conversationId, scope.topMsgId)
    } catch (error) {
      this._onTrace?.('draft clear after send failed: %s', String(error))
    }
  }

  private _conversation(peerId: string): import('./platform.js').IMConversation {
    return this._conversations.get(peerId) ?? { id: peerId, kind: 'direct', title: peerId }
  }

  private _assertWritableConversation(peerId: string): void {
    if (this._conversation(peerId).metadata?.readOnly === true) {
      throw new RpcError(400, 'CHAT_WRITE_FORBIDDEN')
    }
  }

  private _conversationPeer(conversation: import('./platform.js').IMConversation): tl.TypePeer {
    const target = this._isSubchannel(conversation)
      ? this._conversation(conversation.parentId!)
      : conversation
    if (target.kind === 'direct') return { _: 'peerUser', userId: this._userId(target.id) }
    const id = this._peerId(target.id)
    if (this._isTelegramChannel(target)) return { _: 'peerChannel', channelId: id }
    return { _: 'peerUser', userId: this._userId(target.id) }
  }

  private _makeChat(conversation: import('./platform.js').IMConversation): tl.TypeChat {
    const id = this._peerId(conversation.id)
    const broadcast = conversation.metadata?.broadcast === true
    const creator = conversation.selfRole === 'owner'
    const administrator = conversation.selfRole === 'administrator'
    return {
      _: 'channel', creator: creator || undefined,
      adminRights: creator || administrator
        ? makeAdminRights(conversation.selfPermissions, creator)
        : undefined,
      defaultBannedRights: makeDefaultBannedRights(conversation.metadata?.readOnly === true),
      id, accessHash: Long.ONE, title: conversation.title,
      broadcast: broadcast || undefined, megagroup: !broadcast || undefined,
      forum: !broadcast && (
        this._subchannels(conversation.id).length > 0
        || conversation.metadata?.hasSubchannels === true
      ) || undefined,
      photo: conversation.avatar ? this._makeAvatarPhoto(conversation.avatar, 'chat') : { _: 'chatPhotoEmpty' }, date: 0,
      participantsCount: Number(conversation.metadata?.participantsCount ?? 0),
    }
  }

  private _makeAvatarPhoto(media: IMMedia<any>, kind: 'user'): tl.RawUserProfilePhoto
  private _makeAvatarPhoto(media: IMMedia<any>, kind: 'chat'): tl.RawChatPhoto
  private _makeAvatarPhoto(media: IMMedia<any>, kind: 'user' | 'chat'): tl.RawUserProfilePhoto | tl.RawChatPhoto {
    const photoId = Long.fromNumber(stableId(`avatar:${media.id}`))
    this._avatarMedia.set(photoId.toString(), media)
    return kind === 'user'
      ? { _: 'userProfilePhoto', photoId, dcId: this._dcId }
      : { _: 'chatPhoto', photoId, dcId: this._dcId }
  }

  private _isSubchannel(conversation: import('./platform.js').IMConversation): boolean {
    return conversation.kind === 'channel'
      && !!conversation.parentId
      && this._conversations.get(conversation.parentId)?.kind === 'channel'
  }

  private _isTelegramChannel(conversation: import('./platform.js').IMConversation): boolean {
    return conversation.kind === 'channel' || conversation.kind === 'group'
  }

  private _subchannels(parentId: string): import('./platform.js').IMConversation[] {
    return [...this._conversations.values()]
      .filter((conversation) => conversation.kind === 'channel' && conversation.parentId === parentId)
      .sort((left, right) => left.title.localeCompare(right.title))
  }

  private async _ensureTopics(parentId: string): Promise<void> {
    const parent = this._conversation(parentId)
    for (const child of this._subchannels(parentId)) await this._materializeTopic(parent, child)
  }

  private async _materializeTopic(
    parent: import('./platform.js').IMConversation,
    child: import('./platform.js').IMConversation,
  ): Promise<{ topic: tl.RawForumTopic, top: MaterializedMessage }> {
    const stored = await this._storedTopicSeed(child.id)
    const history = stored.length ? stored : await this._loadHistory(child.id, { limit: 100 })
    const top = history[0]
    const oldest = history.at(-1)
    if (!top || !oldest) throw new RpcError(500, 'FORUM_TOPIC_EMPTY')
    const topicId = await this._store?.getOldestTlMessageId(this._session.platformSessionId, child.id)
      ?? oldest.tlId
    this._topicToConversation.set(topicId, child.id)
    this._conversationToTopic.set(child.id, topicId)
    return {
      top,
      topic: {
        _: 'forumTopic', id: topicId, date: oldest.source.timestamp,
        peer: { _: 'peerChannel', channelId: this._peerId(parent.id) },
        title: child.title, iconColor: 0x6fb9f0, topMessage: top.tlId,
        readInboxMaxId: top.tlId, readOutboxMaxId: top.tlId,
        unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
        fromId: { _: 'peerUser', userId: this._userId(oldest.source.senderId) },
        notifySettings: await this._topicNotifySettings(parent.id, topicId),
        draft: (await this._drafts?.get(
          this._session.platformSessionId, child.id, topicId,
        ))?.draft,
      },
    }
  }

  private async _storedTopicSeed(conversationId: string): Promise<MaterializedMessage[]> {
    if (!this._store) return []
    const projected = await this._store.readProjectedHistory(
      this._session.platformSessionId, conversationId, { limit: 1 },
    )
    const history = projected.flatMap(({ source, parts, media }) => parts.map((part): MaterializedMessage => ({
      source,
      tlId: part.tlMessageId,
      ordinal: part.ordinal,
      storedMessageId: part.messageId,
      groupedId: part.groupedId ?? undefined,
      media: media.find((entry) => entry.id === part.mediaId),
      mediaRows: media,
    }))).sort((left, right) => right.source.timestamp - left.source.timestamp || right.tlId - left.tlId)
    for (const item of history) this._rememberMessage(item)
    return history
  }

  private _topicReplyHeader(
    conversation: import('./platform.js').IMConversation,
    messageId: number,
  ): tl.RawMessageReplyHeader | undefined {
    if (!this._isSubchannel(conversation)) return
    const topicId = this._conversationToTopic.get(conversation.id)
    if (!topicId || topicId === messageId) return
    return {
      _: 'messageReplyHeader', forumTopic: true,
      replyToMsgId: topicId, replyToTopId: topicId,
    }
  }

  private _peerId(peerId: string): number {
    const existing = this._peerToTl.get(peerId)
    if (existing !== undefined) return existing
    // 按 `platformSessionId` 隔离合成 peer ID，避免同平台多账号处于同一群聊时共用同一个频道 ID 导致消息序号交错。
    const id = this._allocate(peerTlSeed(this._session.platformSessionId, peerId), this._tlToPeer)
    this._peerToTl.set(peerId, id)
    this._tlToPeer.set(id, peerId)
    return id
  }

  private _resolveKnownInputPeer(peer: tl.TypeInputPeer): string | undefined {
    if (peer._ === 'inputPeerSelf') return this._session.userId
    if (peer._ === 'inputPeerUser') return this._tlToUser.get(peer.userId)
    if (peer._ === 'inputPeerChat') return this._tlToPeer.get(peer.chatId)
    if (peer._ === 'inputPeerChannel') return this._tlToPeer.get(peer.channelId)
    return undefined
  }

  async getNotifySettings(req: tl.account.RawGetNotifySettingsRequest): Promise<tl.RawPeerNotifySettings> {
    await this._hydratePeers()
    return this._effectiveNotifySettings(await this._notificationTarget(req.peer))
  }

  async updateNotifySettings(req: tl.account.RawUpdateNotifySettingsRequest): Promise<{
    settings: tl.RawPeerNotifySettings
    peer: tl.TypeNotifyPeer
  }> {
    await this._hydratePeers()
    const target = await this._notificationTarget(req.peer)
    await this._notificationSettings?.update(
      this._session.platformSessionId, target, req.settings,
    )
    // 将静音状态反向同步为 QQ 群消息提醒策略（仅写回 `NOTIFY`/`RECEIVE`，不写回 `ASSISTANT`/`SHIELD`）。
    if (target.type === 'peer') {
      await this._syncQqGroupMsgMask(target.peerId, req.settings.muteUntil)
    }
    return { settings: await this._effectiveNotifySettings(target), peer: this._notifyPeer(target) }
  }

  private async _syncQqGroupMsgMask(peerId: string, muteUntil: number | undefined): Promise<void> {
    const conversation = this._conversations.get(peerId)
    if (conversation?.kind !== 'group') return
    if (typeof conversation.metadata?.qqGroupMsgMask !== 'number') return
    if (!this._platform.setConversationNotificationMask) return
    const isMuted = muteUntil !== undefined && muteUntil !== 0
    const mask = isMuted ? QQ_GROUP_MSG_MASK.RECEIVE : QQ_GROUP_MSG_MASK.NOTIFY
    try {
      await this._platform.setConversationNotificationMask(this._session, peerId, mask)
      this._conversations.set(peerId, {
        ...conversation,
        metadata: { ...conversation.metadata, qqGroupMsgMask: mask },
      })
    } catch (error) {
      this._onTrace?.('qq group mask sync failed: peer=%s mask=%d error=%s', peerId, mask, String(error))
    }
  }

  async getNotifyExceptions(req: tl.account.RawGetNotifyExceptionsRequest): Promise<tl.RawUpdates> {
    await this._hydratePeers()
    const requested = req.peer ? await this._notificationTarget(req.peer) : undefined
    const overrides = await this._notificationSettings?.listOverrides(this._session.platformSessionId) ?? []
    const selected = overrides.filter(({ target, settings }) => {
      if (requested && !this._notificationTargetMatches(target, requested)) return false
      const soundChanged = settings.otherSound !== undefined
      const storiesChanged = settings.storiesMuted !== undefined
        || settings.storiesHideSender !== undefined
        || settings.storiesOtherSound !== undefined
      if (req.compareSound || req.compareStories) {
        return (req.compareSound && soundChanged) || (req.compareStories && storiesChanged)
      }
      return true
    })
    const users: tl.RawUser[] = []
    const chats: tl.TypeChat[] = []
    for (const { target } of selected) {
      const conversation = this._conversation(target.peerId)
      if (conversation.kind === 'direct') users.push(await this._getPeerUser(target.peerId))
      else chats.push(this._makeChat(conversation))
    }
    return {
      _: 'updates',
      updates: await Promise.all(selected.map(async ({ target }) => ({
        _: 'updateNotifySettings' as const,
        peer: this._notifyPeer(target), notifySettings: await this._effectiveNotifySettings(target),
      }))),
      users: uniqueUsers(users), chats: uniqueChats(chats),
      date: Math.floor(Date.now() / 1000), seq: 0,
    }
  }

  async resetNotifySettings(): Promise<tl.RawUpdateNotifySettings[]> {
    await this._hydratePeers()
    if (!this._notificationSettings) return []
    const overrides = await this._notificationSettings.listOverrides(this._session.platformSessionId)
    await this._notificationSettings.reset(this._session.platformSessionId)
    const targets: NotificationTarget[] = [
      { type: 'users' }, { type: 'chats' }, { type: 'broadcasts' },
      ...overrides.map(({ target }) => target),
    ]
    return Promise.all(targets.map(async (target) => ({
      _: 'updateNotifySettings' as const,
      peer: this._notifyPeer(target),
      notifySettings: await this._effectiveNotifySettings(target),
    })))
  }

  private async _notificationTarget(peer: tl.TypeInputNotifyPeer): Promise<NotificationTarget> {
    if (peer._ === 'inputNotifyUsers') return { type: 'users' }
    if (peer._ === 'inputNotifyChats') return { type: 'chats' }
    if (peer._ === 'inputNotifyBroadcasts') return { type: 'broadcasts' }
    if (peer._ === 'inputNotifyCommunity') throw new RpcError(400, 'PEER_ID_INVALID')
    const peerId = await this._resolveNotificationPeer(peer.peer)
    return peer._ === 'inputNotifyForumTopic'
      ? { type: 'topic', peerId, topMsgId: peer.topMsgId }
      : { type: 'peer', peerId }
  }

  private _notificationTargetMatches(
    target: Extract<NotificationTarget, { type: 'peer' | 'topic' }>,
    requested: NotificationTarget,
  ): boolean {
    if (requested.type === 'peer') return target.type === 'peer' && target.peerId === requested.peerId
    if (requested.type === 'topic') {
      return target.type === 'topic'
        && target.peerId === requested.peerId
        && target.topMsgId === requested.topMsgId
    }
    const conversation = this._conversation(target.peerId)
    if (requested.type === 'users') return conversation.kind === 'direct'
    const broadcast = conversation.metadata?.broadcast === true
    return requested.type === 'broadcasts' ? broadcast : conversation.kind !== 'direct' && !broadcast
  }

  /** 允许对尚未生成对话的群成员、消息发送者或联系人设置静音，从持久化用户表兜底解析。 */
  private async _resolveNotificationPeer(peer: tl.TypeInputPeer): Promise<string> {
    if (peer._ === 'inputPeerSelf') return this._session.userId
    if (peer._ !== 'inputPeerUser') return this._resolvePeer(peer)
    const tlUserId = inputPeerId(peer)
    const known = this._tlToUser.get(tlUserId)
    if (known !== undefined) {
      if (this._conversation(known).kind !== 'direct') throw new RpcError(400, 'PEER_ID_INVALID')
      return known
    }
    const row = await this._store?.getUserByTlId(this._session.platformId, tlUserId)
    if (!row) throw new RpcError(400, 'PEER_ID_INVALID')
    this._registerUser(row)
    return row.platformUserId
  }

  private _defaultNotifyTarget(peerId: string): NotificationTarget {
    const conversation = this._conversation(peerId)
    if (conversation.kind === 'direct') return { type: 'users' }
    return conversation.metadata?.broadcast === true ? { type: 'broadcasts' } : { type: 'chats' }
  }

  private _notifyPeer(target: NotificationTarget): tl.TypeNotifyPeer {
    if (target.type === 'users') return { _: 'notifyUsers' }
    if (target.type === 'chats') return { _: 'notifyChats' }
    if (target.type === 'broadcasts') return { _: 'notifyBroadcasts' }
    const peer = this._conversationPeer(this._conversation(target.peerId))
    return target.type === 'topic'
      ? { _: 'notifyForumTopic', peer, topMsgId: target.topMsgId }
      : { _: 'notifyPeer', peer }
  }

  private async _effectiveNotifySettings(target: NotificationTarget): Promise<tl.RawPeerNotifySettings> {
    const persisted = await this._notificationSettings?.get(
      this._session.platformSessionId, target,
    ) ?? { _: 'peerNotifySettings' as const }
    // Only peer settings mirror QQ, and QQ only seeds the default: a peer whose
    // mute the user changed in Telegram keeps that override. Otherwise the QQ
    // group message mask rewrites every answer and `account.updateNotifySettings`
    // is reverted on the very next read, which makes "Mute forever" a no-op.
    const policy = target.type === 'peer' && persisted.muteUntil === undefined
      ? qqGroupMsgMaskPolicy(this._conversations.get(target.peerId))
      : undefined
    const merged = policy ? { ...persisted, muteUntil: policy.muteUntil } : persisted
    if (target.type !== 'peer' || !this._notificationSettings) return merged
    // 客户端会将缺省字段视为未知并反复重拉设置，需合并所属分类的默认通知配置后返回。
    const defaults = await this._notificationSettings.get(
      this._session.platformSessionId, this._defaultNotifyTarget(target.peerId),
    )
    return { ...defaults, ...merged }
  }

  private _peerNotifySettings(peerId: string): Promise<tl.RawPeerNotifySettings> {
    return this._effectiveNotifySettings({ type: 'peer', peerId })
  }

  private _topicNotifySettings(peerId: string, topMsgId: number): Promise<tl.RawPeerNotifySettings> {
    return this._notificationSettings?.get(
      this._session.platformSessionId, { type: 'topic', peerId, topMsgId },
    ) ?? Promise.resolve({ _: 'peerNotifySettings' })
  }

  private _messageId(peerId: string, messageId: string): number {
    const key = `${peerId}\u0000${messageId}`
    const existing = this._messageToTl.get(key)
    if (existing !== undefined) return existing
    while (this._tlToMessage.has(this._nextMessageId)) this._nextMessageId++
    if (this._nextMessageId > 0x7fffffff) throw new RpcError(500, 'MESSAGE_ID_EXHAUSTED')
    const id = this._nextMessageId++
    this._messageToTl.set(key, id)
    this._tlToMessage.set(id, { peerId, platformMessageId: messageId, ordinal: 0 })
    return id
  }

  /** 仅在无存储模式下为预览消息分配进程内临时 ID；有存储时返回 `undefined` 以免污染客户端缓存。 */
  private _storelessMessageId(peerId: string, message: IMMessage): number | undefined {
    return this._store ? undefined : this._messageId(peerId, message.id)
  }

  private _sourceMessageId(message: IMMessage): number | undefined {
    const native = telegramMessageId(message)
    if (native === undefined) return undefined
    this._rememberMessage({ source: message, tlId: native, ordinal: 0 })
    return native
  }

  private _allocate(seed: string, occupied: Map<number, unknown>): number {
    let candidate = stableId(seed)
    while (candidate === this._selfId || occupied.has(candidate)) {
      candidate = candidate === 0x7fffffff ? 1 : candidate + 1
    }
    return candidate
  }

  private _requireHistory<T extends Function>(method: T | undefined): T {
    if (!this._platform.capabilities.history || !method) throw new RpcError(400, 'HISTORY_UNAVAILABLE')
    return method
  }

  private async _markRead(
    displayConversationId: string,
    tlMessageId: number,
    excludeConnection?: ServerConnection,
  ): Promise<PlatformEventPublishResult> {
    if (tlMessageId <= 0) return
    const projected = await this._findReadProjection(displayConversationId, tlMessageId)
    const ref = projected?.source ?? (() => {
      const known = this._tlToMessage.get(tlMessageId)
      if (!known) return
      return { id: known.platformMessageId, conversationId: known.peerId }
    })()
    if (!ref) return
    const target = this._conversation(ref.conversationId)
    if (target.id !== displayConversationId && target.parentId !== displayConversationId) return
    const localOnly = isLocalOnlyConversation(target)
    if (!localOnly && (!this._platform.capabilities.readState?.markRead || !this._platform.markRead)) return
    // 先发起上游已读上报但不阻塞其完成：本地 DB 与其它 Telegram 设备的已读同步必须立刻提交，
    // 防止上游超时或抖动导致发起端已消红点而服务端/其它客户端永远停留在未读。
    if (!localOnly) {
      try {
        void Promise.resolve(this._platform.markRead!(this._session, {
          conversationId: target.id,
          messageId: ref.id,
        })).catch((error) => {
          this._onTrace?.(
            'upstream mark-read failed conversation=%s message=%s error=%s',
            target.id,
            ref.id,
            error instanceof Error ? error.message : String(error),
          )
        })
      } catch (error) {
        this._onTrace?.(
          'upstream mark-read failed conversation=%s message=%s error=%s',
          target.id,
          ref.id,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return this._onLocalEvent?.(this._session, {
      type: 'read',
      conversationId: target.id,
      upToMessageId: ref.id,
    }, this._localDelivery(excludeConnection))
  }

  private async _markMentionContentsRead(
    displayConversationId: string,
    tlMessageIds: readonly number[],
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<void> {
    const idsByConversation = new Map<string, number[]>()
    for (const tlMessageId of new Set(tlMessageIds)) {
      const projected = await this._findReadProjection(displayConversationId, tlMessageId)
      const conversationId = projected?.source.conversationId
        ?? this._tlToMessage.get(tlMessageId)?.peerId
      if (!conversationId) continue
      const target = this._conversation(conversationId)
      if (target.id !== displayConversationId && target.parentId !== displayConversationId) continue
      const ids = idsByConversation.get(target.id) ?? []
      ids.push(tlMessageId)
      idsByConversation.set(target.id, ids)
    }
    for (const [conversationId, ids] of idsByConversation) {
      await this._markConversationMentionIdsRead(
        conversationId, ids, excludeConnection, publishMentionRead,
      )
    }
  }

  private async _markConversationMentionIdsRead(
    conversationId: string,
    ids: readonly number[],
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<{ pts: number, ptsCount: number } | undefined> {
    let changedIds: number[]
    if (this._store) {
      changedIds = await this._store.markMentionIdsRead(
        this._session.platformSessionId, conversationId, ids,
      )
    } else {
      changedIds = []
      const states = this._memoryMentionStates.get(conversationId)
      for (const id of ids) {
        if (states?.get(id) === true) changedIds.push(id)
        if (states?.has(id)) states.set(id, false)
      }
    }
    if (!changedIds.length) return undefined
    return this._publishMentionRead(
      conversationId, changedIds, undefined, excludeConnection, publishMentionRead,
    )
  }

  private async _publishMentionRead(
    conversationId: string,
    tlMessageIds: readonly number[],
    topMsgId: number | undefined,
    excludeConnection?: ServerConnection,
    publishMentionRead?: MentionReadPublisher,
  ): Promise<{ pts: number, ptsCount: number } | undefined> {
    if (!publishMentionRead) return
    const target = this._conversation(conversationId)
    const display = target.parentId ? this._conversation(target.parentId) : target
    return publishMentionRead(
      this._session,
      display,
      tlMessageIds,
      topMsgId ?? (target.parentId ? this._conversationToTopic.get(target.id) : undefined),
      excludeConnection,
    )
  }

  private _belongsToDisplayPeer(messagePeerId: string, displayConversationId: string): boolean {
    if (messagePeerId === displayConversationId) return true
    if (this._conversations.get(messagePeerId)?.parentId === displayConversationId) return true
    return this._conversation(displayConversationId).parentId === messagePeerId
  }

  private async _findReadProjection(
    displayConversationId: string,
    tlMessageId: number,
  ): Promise<ProjectedMessage | undefined> {
    if (!this._store) return
    const scoped = await this._findPeerProjection(displayConversationId, tlMessageId)
    if (scoped) return scoped
    // 兼容仅部分加载的父频道视图，调用方会二次校验结果是否属于当前展示会话。
    return this._store.findProjectedByTlId(this._session.platformSessionId, tlMessageId)
  }

  private async _findPeerProjection(
    displayConversationId: string,
    tlMessageId: number,
  ): Promise<ProjectedMessage | undefined> {
    if (!this._store) return
    const exact = await this._store.findProjectedByTlId(
      this._session.platformSessionId, tlMessageId, displayConversationId,
    )
    if (exact) return exact
    for (const conversation of this._conversations.values()) {
      if (conversation.parentId !== displayConversationId) continue
      const child = await this._store.findProjectedByTlId(
        this._session.platformSessionId, tlMessageId, conversation.id,
      )
      if (child) return child
    }
  }
}

function qqGroupMsgMaskPolicy(
  conversation: import('./platform.js').IMConversation | undefined,
): QQGroupMsgMaskPolicy | undefined {
  if (conversation?.kind !== 'group') return
  const mask = conversation.metadata?.qqGroupMsgMask
  return typeof mask === 'number' ? QQ_GROUP_MSG_MASK_POLICIES[mask] : undefined
}

export function makeAdminRights(
  permissions?: IMConversationPermissions,
  owner = false,
): tl.RawChatAdminRights {
  return {
    _: 'chatAdminRights',
    changeInfo: permissions?.manageConversation ?? owner,
    postMessages: permissions?.manageConversation ?? owner,
    editMessages: permissions?.editAnyMessage ?? owner,
    deleteMessages: permissions?.deleteAnyMessage ?? owner,
    banUsers: permissions?.manageMembers ?? owner,
    inviteUsers: permissions?.inviteMembers ?? owner,
    pinMessages: permissions?.pinMessages ?? owner,
    addAdmins: permissions?.manageAdministrators ?? owner,
    manageCall: permissions?.manageConversation ?? owner,
    manageTopics: permissions?.manageConversation ?? owner,
    other: permissions?.manageConversation ?? owner,
  }
}

/** 现代 Telegram 客户端要求携带 `default_banned_rights`，缺省会被视为禁止普通成员执行任何可封禁操作（含发言）。 */
export function makeDefaultBannedRights(readOnly = false): tl.RawChatBannedRights {
  return {
    _: 'chatBannedRights',
    ...(readOnly ? {
      sendMessages: true,
      sendMedia: true,
      sendStickers: true,
      sendGifs: true,
      sendGames: true,
      sendInline: true,
      embedLinks: true,
      sendPolls: true,
      sendPhotos: true,
      sendVideos: true,
      sendRoundvideos: true,
      sendAudios: true,
      sendVoices: true,
      sendDocs: true,
      sendPlain: true,
    } : {}),
    untilDate: 0,
  }
}

function hasAdminRights(rights: tl.RawChatAdminRights): boolean {
  return Object.entries(rights).some(([key, value]) => key !== '_' && value === true)
}

function clampLimit(limit: number): number {
  return Math.max(0, Math.min(Math.trunc(limit), 100))
}

function validateCustomFilterId(filterId: number): void {
  if (!Number.isInteger(filterId) || filterId < 2 || filterId > 255) {
    throw new RpcError(400, 'FILTER_ID_INVALID')
  }
}

function normalizeUsername(username: string): string {
  return username.normalize('NFKC').toLocaleLowerCase('en-US')
}

function normalizePeerSearchQuery(query: string): string {
  return query.normalize('NFKC').trim().replace(/^@/, '').toLocaleLowerCase()
}

function peerSearchText(...values: unknown[]): string {
  return values
    .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
    .flatMap((value) => {
      const normalized = String(value).normalize('NFKC').toLocaleLowerCase()
      return normalized.startsWith('@') ? [normalized, normalized.slice(1)] : [normalized]
    })
    .join(' ')
}

function peerSearchRank(candidate: { label: string, searchText: string }, query: string): number | undefined {
  const label = candidate.label.normalize('NFKC').toLocaleLowerCase()
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  if (candidate.searchText.includes(query)) return 2
  const terms = query.split(/\s+/).filter(Boolean)
  return terms.length > 1 && terms.every((term) => candidate.searchText.includes(term)) ? 3 : undefined
}

function plainUsernameMentions(text: string): Array<{ offset: number, length: number }> {
  const mentions: Array<{ offset: number, length: number }> = []
  const pattern = /@[A-Za-z0-9_]{1,32}/g
  for (const match of text.matchAll(pattern)) {
    const offset = match.index
    if (offset === undefined) continue
    const length = match[0].length
    const before = text[offset - 1]
    const after = text[offset + length]
    // 排除邮箱地址与长用户名内部的截断匹配（非 ASCII 字符可直接紧挨 `@`）。
    if (before && /[A-Za-z0-9_@]/.test(before)) continue
    if (after && /[A-Za-z0-9_]/.test(after)) continue
    mentions.push({ offset, length })
  }
  return mentions
}

function rangesOverlap(
  left: { offset: number, length: number },
  right: { offset: number, length: number },
): boolean {
  return left.offset < right.offset + right.length && right.offset < left.offset + left.length
}





function calendarDayStart(timestamp: number): number {
  const local = timestamp + CALENDAR_UTC_OFFSET_SECONDS
  return local - (((local % 86_400) + 86_400) % 86_400) - CALENDAR_UTC_OFFSET_SECONDS
}

/** 日历从 `offsetId` 之前（或 `offsetDate` 之前）的第一条开始。 */
function calendarStartIndex(
  index: readonly SearchPartIndexEntry[],
  offsetId: number,
  offsetDate: number,
): number {
  if (offsetId <= 0 && offsetDate <= 0) return 0
  const found = index.findIndex((entry) =>
    (offsetId <= 0 || entry.tlMessageId < offsetId) && (offsetDate <= 0 || entry.timestamp < offsetDate))
  return found < 0 ? index.length : found
}

function isMissedCall(message: IMMessage): boolean {
  const action = message.content.serviceAction
  return action?.type === 'phone-call' && !action.duration && message.outgoing !== true
}

export function peerTlSeed(platformSessionId: string, platformPeerId: string): string {
  return `peer:${platformSessionId}:${platformPeerId}`
}

/** 生成 `[1, 0x7fffffff - 1]` 范围内的稳定正有符号 32 位整型 ID（FNV-1a）。 */
export function stableId(value: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % 0x7ffffffe + 1
}

export function makeTlCardPreview(
  card: import('./platform.js').IMMessageCard,
  dcId = 1,
): tl.TypeMessageMedia {
  if (card.location) {
    return {
      _: 'messageMediaVenue',
      geo: {
        _: 'geoPoint', lat: card.location.lat, long: card.location.lng,
        accessHash: Long.ZERO,
      },
      title: card.title,
      address: card.description ?? '',
      provider: 'QQ',
      venueId: '', venueType: '',
    }
  }
  const url = cardUrl(card) ?? 'https://im.qq.com/'
  let displayUrl = card.source || card.title
  try {
    displayUrl = new URL(url).hostname || displayUrl
  } catch {
  }
  return {
    _: 'messageMediaWebPage', manual: true, safe: true,
    webpage: {
      _: 'webPage',
      id: Long.fromNumber(stableId(`card-preview:${JSON.stringify(card)}`)),
      url, displayUrl, hash: 0,
      type: card.kind === 'mini-app' ? 'app' : card.kind === 'music' ? 'audio' : 'article',
      siteName: card.source || (card.kind === 'mini-app' ? 'QQ 小程序' : 'QQ'),
      title: card.title,
      description: card.description,
      photo: makeCardThumbnailPhoto(card.thumbnailUrl, dcId),
    },
  }
}

/**
 * Telegram clients never lay out a caption on a sticker message: the Android
 * message cell measures a sticker's own geometry and skips the caption layout
 * entirely, so the `message` text such a record carries is never painted.
 *
 * QQ pairs a big face (`faceType` 3/4, the "大表情" family) with the rest of
 * the bubble, and the adapter hands every one of those faces over as its own
 * sticker part. A message that also carries text or another attachment is
 * therefore projected with the sticker demoted to an ordinary document, which
 * does keep its caption; a sticker that is the whole message stays a sticker.
 */
export function demoteStickerMedia(
  media: tl.TypeMessageMedia | undefined,
  fileName?: string,
): tl.TypeMessageMedia | undefined {
  if (media?._ !== 'messageMediaDocument') return media
  const document = media.document
  if (document?._ !== 'document') return media
  const attributes = document.attributes ?? []
  if (!attributes.some((attribute) => attribute._ === 'documentAttributeSticker')) return media
  const demoted = attributes.filter((attribute) => attribute._ !== 'documentAttributeSticker')
  // The sticker attribute is what makes clients skip the caption; the file
  // name only keeps the resulting document bubble readable.
  if (fileName && !demoted.some((attribute) => attribute._ === 'documentAttributeFilename')) {
    demoted.push({ _: 'documentAttributeFilename', fileName })
  }
  return { ...media, document: { ...document, attributes: demoted } }
}

/** True when a sticker part shares its message with text or another part. */
export function stickerSharesMessage(source: IMProjectableMessage): boolean {
  const parts = source.content.parts
  return parts.length > 1 && parts.some((part) => part.type === 'sticker')
}

export function projectTlMessage(options: {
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
}): tl.TypeMessage {
  const {
    platformSessionId, conversation, source, tlId, ordinal,
    groupedId, fromId, peerId, media, richMessage, entities, reactions, replyToTlId, topicId,
    mentioned, unreadMention, recalled, recalledVisible,
  } = options
  if (!peerId && !conversation) throw new TypeError('message projection requires a Telegram peer target')
  const conversationId = conversation
    ? stableId(platformSessionId ? peerTlSeed(platformSessionId, conversation.id) : `peer:${conversation.id}`)
    : undefined
  const replyTo: tl.RawMessageReplyHeader | undefined = topicId && topicId !== tlId
    ? {
        _: 'messageReplyHeader', forumTopic: true,
        replyToMsgId: replyToTlId ?? topicId, replyToTopId: topicId,
      }
    : replyToTlId
      ? { _: 'messageReplyHeader', replyToMsgId: replyToTlId }
      : undefined
  if (ordinal === 0 && source.content.serviceAction) {
    return {
      _: 'messageService', out: source.outgoing || undefined, silent: true, id: tlId,
      fromId,
      peerId: peerId ?? (conversation!.kind === 'direct'
        ? { _: 'peerUser', userId: conversationId! }
        : { _: 'peerChannel', channelId: conversationId! }),
      replyTo,
      date: source.timestamp,
      action: makeTlServiceAction(
        source.content.serviceAction, source.id, options.userId,
      ),
    } as tl.RawMessageService
  }
  const text = ordinal === 0 ? messageText(source) : ''
  return {
    _: 'message', out: source.outgoing || undefined, mentioned: mentioned || undefined,
    recalled: recalled || undefined, recalledVisible: recalledVisible || undefined,
    mediaUnread: unreadMention || undefined, id: tlId,
    fromId,
    fromRank: source.senderTitle,
    peerId: peerId ?? (conversation!.kind === 'direct'
      ? { _: 'peerUser', userId: conversationId! }
      : { _: 'peerChannel', channelId: conversationId! }),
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
function makeTlServiceAction(
  service: IMMessageServiceAction,
  messageId: string,
  userId?: (platformUserId: string) => number | undefined,
): tl.TypeMessageAction {
  if (service.type === 'phone-call') {
    return { _: 'messageActionPhoneCall', callId: Long.fromNumber(stableId('phone-call:' + messageId)) }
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

function makeTlInlineKeyboard(
  keyboard: import('./platform.js').IMInlineKeyboard | undefined,
): tl.RawReplyInlineMarkup | undefined {
  if (!keyboard?.rows.length) return
  const rows = keyboard.rows.map((row): tl.RawKeyboardInlineButtonRow => ({
    _: 'keyboardInlineButtonRow',
    buttons: row.buttons.map((button): tl.RawKeyboardInlineButton => {
      const style = button.style ? {
        _: 'keyboardButtonStyle' as const,
        bgPrimary: button.style === 'primary' || undefined,
        bgDanger: button.style === 'danger' || undefined,
        bgSuccess: button.style === 'success' || undefined,
      } : undefined
      return {
        _: 'keyboardInlineButton',
        text: button.text,
        style,
        type: button.type === 'url'
          ? { _: 'inlineButtonTypeUrl', url: button.url }
          : { _: 'inlineButtonTypeCallback', data: Buffer.from(button.data) },
      }
    }),
  }))
  return { _: 'replyInlineMarkup', rows }
}

function uniqueUsers(users: tl.RawUser[]): tl.RawUser[] {
  return [...new Map(users.map((user) => [user.id, user])).values()]
}

function uniqueProjectedMessages(messages: ProjectedMessage[]): ProjectedMessage[] {
  return [...new Map(messages.map((message) => [message.source.id, message])).values()]
}

function makeBotInfo(description: string | undefined): tl.RawBotInfo {
  return {
    _: 'botInfo',
    ...(description ? { description } : {}),
  }
}

function uniqueChats(chats: tl.TypeChat[]): tl.TypeChat[] {
  return [...new Map(chats.map((chat) => [chat.id, chat])).values()]
}

interface ForwardTargetGroup {
  targetId: string
  projected: ProjectedMessage
  selectedParts: TlMessagePartRow[]
  selectedOrdinals: Set<number>
}

function buildForwardTargets(
  selected: readonly { projected: ProjectedMessage, part: TlMessagePartRow }[],
  dropMediaCaptions: boolean,
): {
  sourceIds: string[]
  sourceMessages: IMMessage<any>[]
  requiresCopy: boolean
} {
  const groups: ForwardTargetGroup[] = []
  const byTarget = new Map<string, ForwardTargetGroup>()
  for (const { projected, part } of selected) {
    const targetId = projected.source.sourceIds?.[part.ordinal] ?? projected.source.id
    const key = `${projected.source.id}\u0000${targetId}`
    let group = byTarget.get(key)
    if (!group) {
      group = { targetId, projected, selectedParts: [], selectedOrdinals: new Set() }
      byTarget.set(key, group)
      groups.push(group)
    }
    if (!group.selectedOrdinals.has(part.ordinal)) {
      group.selectedOrdinals.add(part.ordinal)
      group.selectedParts.push(part)
    }
  }

  const sourceIds: string[] = []
  const sourceMessages: IMMessage<any>[] = []
  let requiresCopy = false

  for (const group of groups) {
    const { targetId, projected, selectedParts, selectedOrdinals } = group
    const targetParts = projected.parts.filter((candidate) =>
      (projected.source.sourceIds?.[candidate.ordinal] ?? projected.source.id) === targetId,
    )
    const isPartial = selectedParts.length < targetParts.length
    const isSplitMessage = projected.parts.length !== targetParts.length
    const article = isArticleMessage(projected.source)
    const selectedMediaPartIndices = new Set<number>()
    for (const part of selectedParts) {
      if (part.mediaId === null) continue
      const mediaRow = projected.media.find((entry) => entry.id === part.mediaId)
      if (mediaRow) selectedMediaPartIndices.add(mediaRow.partIndex)
    }
    const stripsCaption = dropMediaCaptions
      && !article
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
      if (part.type === 'text' && stripsCaption) return false
      return true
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

function mergeForwardUpdates(payloads: readonly tl.RawUpdates[]): tl.RawUpdates {
  const users = new Map<string, tl.TypeUser>()
  const chats = new Map<string, tl.TypeChat>()
  for (const payload of payloads) {
    for (const user of payload.users) users.set(`${user._}:${user.id}`, user)
    for (const chat of payload.chats) chats.set(`${chat._}:${chat.id}`, chat)
  }
  return {
    _: 'updates',
    updates: payloads.flatMap((payload) => payload.updates),
    users: [...users.values()],
    chats: [...chats.values()],
    date: Math.max(...payloads.map((payload) => payload.date)),
    seq: 0,
  }
}

function inputPeerId(peer: tl.TypeInputPeer): number {
  if (peer._ === 'inputPeerUser') return peer.userId
  if (peer._ === 'inputPeerChat') return peer.chatId
  if (peer._ === 'inputPeerChannel') return peer.channelId
  return 0
}

function replyTopMessageId(replyTo: tl.TypeInputReplyTo | undefined): number | undefined {
  return replyTo?._ === 'inputReplyToMessage' && replyTo.topMsgId && replyTo.topMsgId > 0
    ? replyTo.topMsgId
    : undefined
}

function withReplyToTopId(update: tl.TypeUpdate, replyToTopId: number | undefined): tl.TypeUpdate {
  if (!replyToTopId
    || (update._ !== 'updateNewMessage' && update._ !== 'updateNewChannelMessage')
    || update.message._ !== 'message'
    || update.message.replyTo?._ !== 'messageReplyHeader') return update
  return {
    ...update,
    message: {
      ...update.message,
      replyTo: { ...update.message.replyTo, replyToTopId },
    },
  }
}

function mediaBlockId(block: tl.TypePageBlock): string | undefined {
  if (block._ === 'pageBlockPhoto') return block.photoId.toString()
  if (block._ === 'pageBlockVideo') return block.videoId.toString()
  if (block._ === 'pageBlockAudio') return block.audioId.toString()
  if (block._ === 'pageBlockDocument') return block.documentId.toString()
  return undefined
}

function hasDraftContent(request: tl.messages.RawSaveDraftRequest): boolean {
  if (request.message.length || request.media || request.suggestedPost || request.richMessage) return true
  if (request.effect && !request.effect.isZero()) return true
  if (request.replyTo?._ === 'inputReplyToStory') return true
  if (request.replyTo?._ === 'inputReplyToMessage' && request.replyTo.replyToMsgId > 0) return true
  return false
}

function profileMilliseconds(value: number): number {
  return Math.round(value * 100) / 100
}

function storedUserNeedsUpdate(existing: IMUser | undefined, incoming: IMUser): boolean {
  if (!existing || existing.firstName !== incoming.firstName) return true
  if (incoming.lastName !== undefined && existing.lastName !== incoming.lastName) return true
  if (incoming.username !== undefined && existing.username !== incoming.username) return true
  if (incoming.avatar !== undefined && !jsonEquals(existing.avatar, incoming.avatar)) return true
  if (incoming.metadata !== undefined) {
    for (const [key, value] of Object.entries(incoming.metadata)) {
      if (!jsonEquals(existing.metadata?.[key], value)) return true
    }
  }
  return false
}


function selectHistoryWindow(
  all: readonly MaterializedMessage[],
  request: HistoryWindow,
): { filtered: MaterializedMessage[], start: number, page: MaterializedMessage[] } {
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
  return { filtered, start, page: filtered.slice(start, start + clampLimit(request.limit)) }
}

function messageReferencedUserIds(message: IMMessage): string[] {
  const ids = new Set([message.senderId])
  if (message.sender) ids.add(message.sender.id)
  for (const member of serviceActionMembers(message.content.serviceAction)) ids.add(member.id)
  for (const part of message.content.parts) {
    if (part.type !== 'text') continue
    for (const entity of part.entities ?? []) {
      if (entity.type === 'mention') ids.add(entity.userId)
    }
  }
  for (const reaction of message.reactionContext?.reactions ?? []) {
    for (const actor of reaction.recentActors ?? []) ids.add(actor.userId)
  }
  return [...ids]
}

function isPlaceholderUser(user: IMUser<any>): boolean {
  return user.firstName === user.id
    && !user.lastName
    && !user.username
    && !user.avatar
    && !user.about
    && Object.keys(user.metadata ?? {}).length === 0
}

function memberSearchText(member: IMConversationMember<any>): string {
  const metadata = member.user.metadata ?? {}
  return [
    member.user.firstName,
    member.user.lastName,
    member.user.username,
    member.title,
    metadata.qq,
    metadata.qqName,
  ].filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
    .join(' ')
    .toLocaleLowerCase()
}

export interface TlArticleProjectionOptions {
  userId?: (platformUserId: string) => number
  customEmojiId?: (definition: IMReactionDefinition) => number | undefined
  conversationLink?: (conversation: IMConversation) => string | undefined
}

/**
 * A platform message whose body is markdown as a Telegram rich message.
 *
 * Telegram draws a table only as a page block, so a body that contains one has
 * no styled-text form. Sending the whole body as a rich message also lets one
 * renderer draw quotes, lists, headings and inline markup together, which is
 * what a platform whose body arrived as markdown already had.
 *
 * This is the only projection for such a body: clients are expected to know
 * rich messages (layer 227 and later, TDLib 1.8.64 and later), and the relay
 * does not probe versions. `markdownRichMessage` swallowing a conversion
 * failure is the one fallback left — the message then goes out as its styled
 * text rather than not at all.
 */
export function makeTlMarkdownArticle(
  source: IMProjectableMessage,
  dcId = 1,
): tl.RawRichMessage | undefined {
  const markdown = source.content.richMarkdown
  if (!markdown) return undefined
  return markdownRichMessage(markdown, {
    resolveImage: (target, _alt, dimensions) => makeCardThumbnailPhoto(target, dcId, dimensions),
  })
}

export function makeTlArticleMedia(
  source: IMProjectableMessage,
  mediaRows: readonly IMMediaRow[],
  dcId = 1,
  options: TlArticleProjectionOptions = {},
): tl.RawRichMessage | undefined {
  if (!isArticleMessage(source)) return
  const photos: tl.RawPhoto[] = []
  const blocks: tl.TypePageBlock[] = []
  for (const [partIndex, part] of source.content.parts.entries()) {
    if (part.type === 'text' && part.text.trim()) {
      const quotes = validArticleEntities(part.text, part.entities).filter((entity) => entity.type === 'blockquote')
      const boundaries = [...new Set([0, part.text.length, ...quotes.flatMap((entity) => [
        entity.offset, entity.offset + entity.length,
      ])])].sort((left, right) => left - right)
      for (let index = 0; index + 1 < boundaries.length; index++) {
        const start = boundaries[index]!
        const end = boundaries[index + 1]!
        if (start === end) continue
        const text = makeTlRichText(
          part.text, part.entities, start, end, options,
        )
        blocks.push(quotes.some((entity) => entity.offset <= start && entity.offset + entity.length >= end)
          ? { _: 'pageBlockBlockquote', text, caption: { _: 'textEmpty' } }
          : { _: 'pageBlockParagraph', text })
      }
    } else if (part.type === 'media') {
      const media = mediaRows.find((row) => row.partIndex === partIndex && row.platformMediaId === part.media.id)
      if (!media) return
      const photo = makeTlPhoto(media, source.timestamp, dcId)
      photos.push(photo)
      blocks.push({
        _: 'pageBlockPhoto', photoId: photo.id,
        caption: { _: 'pageCaption', text: { _: 'textEmpty' }, credit: { _: 'textEmpty' } },
      })
    }
  }
  return { _: 'richMessage', blocks, photos, documents: [] }
}

function validArticleEntities(text: string, entities?: readonly IMTextEntity[]): IMTextEntity[] {
  return (entities ?? []).filter((entity) => Number.isInteger(entity.offset)
    && Number.isInteger(entity.length) && entity.offset >= 0 && entity.length > 0
    && entity.offset + entity.length <= text.length)
}

function makeTlRichText(
  text: string,
  entities: readonly IMTextEntity[] | undefined,
  start = 0,
  end = text.length,
  options: TlArticleProjectionOptions = {},
): tl.TypeRichText {
  const valid = validArticleEntities(text, entities).filter((entity) => entity.type !== 'blockquote'
    && entity.offset < end && entity.offset + entity.length > start)
  const boundaries = [...new Set([start, end, ...valid.flatMap((entity) => [
    Math.max(start, entity.offset), Math.min(end, entity.offset + entity.length),
  ])])].sort((left, right) => left - right)
  const segments: tl.TypeRichText[] = []
  for (let index = 0; index + 1 < boundaries.length; index++) {
    const segmentStart = boundaries[index]!
    const segmentEnd = boundaries[index + 1]!
    if (segmentStart === segmentEnd) continue
    let segment: tl.TypeRichText = { _: 'textPlain', text: text.slice(segmentStart, segmentEnd) }
    for (const entity of valid.filter((item) => item.offset <= segmentStart && item.offset + item.length >= segmentEnd)
      .sort((left, right) => right.offset - left.offset || left.length - right.length)) {
      if (entity.type === 'bold') segment = { _: 'textBold', text: segment }
      else if (entity.type === 'italic') segment = { _: 'textItalic', text: segment }
      else if (entity.type === 'underline') segment = { _: 'textUnderline', text: segment }
      else if (entity.type === 'strikethrough') segment = { _: 'textStrike', text: segment }
      else if (entity.type === 'code' || entity.type === 'pre') segment = { _: 'textFixed', text: segment }
      else if (entity.type === 'text-link') segment = { _: 'textUrl', text: segment, url: entity.url, webpageId: Long.ZERO }
      else if (entity.type === 'mention' && options.userId) {
        segment = { _: 'textMentionName', text: segment, userId: options.userId(entity.userId) }
      }
      else if (entity.type === 'custom-emoji' && entity.definition.presentation.type === 'custom') {
        const id = options.customEmojiId?.(entity.definition)
        if (id !== undefined) segment = { _: 'textCustomEmoji', documentId: Long.fromNumber(id), alt: text.slice(segmentStart, segmentEnd) }
      } else if (entity.type === 'conversation-link') {
        const url = options.conversationLink?.(entity.conversation)
        if (url) segment = { _: 'textUrl', text: segment, url, webpageId: Long.ZERO }
      }
    }
    segments.push(segment)
  }
  return segments.length === 1 ? segments[0]! : { _: 'textConcat', texts: segments }
}

function makeTlPhoto(media: IMMediaRow, timestamp: number, dcId = 1): tl.RawPhoto {
  const id = Long.fromNumber(media.id)
  // 桌面端在 `access_hash` 为 0 时会禁用下载操作，需填充非零值。
  const accessHash = Long.fromNumber(media.id)
  const fileReference = new TextEncoder().encode(`bridge-media:${media.id}`)
  const dimensions = media.width && media.height
    ? { width: media.width, height: media.height }
    : media.preview
      ? { width: media.preview.width, height: media.preview.height }
      : { width: 1, height: 1 }
  // 小图小于 720p 时 QQ 预览图与原图尺寸相同；仅在尺寸不同时下发预览规格，避免客户端对账时把本地原图缓存误匹配到预览档位导致重新下载。
  const nativePreviewSize = projectedPhotoPreviewSize(media)
  const nativePreview = nativePreviewSize === undefined ? undefined : media.preview!
  const preview = nativePreview
    && (!(media.width && media.height)
      || nativePreview.width !== dimensions.width
      || nativePreview.height !== dimensions.height)
    ? nativePreview
    : undefined
  return {
    _: 'photo', id, accessHash, fileReference, date: timestamp,
    sizes: [
      ...(media.strippedThumbnail?.byteLength ? [{
        _: 'photoStrippedSize' as const, type: 'i', bytes: new Uint8Array(media.strippedThumbnail),
      }] : []),
      ...(preview ? [photoPreviewSize(preview, nativePreviewSize!)] : []),
      ...originalPhotoSizes(dimensions, media.size, Boolean(preview)),
    ],
    dcId,
  }
}

export function makeTlMessageMedia(media: IMMediaRow, timestamp: number, dcId = 1): tl.TypeMessageMedia {
  if (media.kind === 'image' && !isAnimatedImageMime(media.mimeType) && !requiresImageDocument(media)) {
    return { _: 'messageMediaPhoto', photo: makeTlPhoto(media, timestamp, dcId) }
  }
  const id = Long.fromNumber(media.id)
  const accessHash = Long.fromNumber(media.id)
  // QQ 语音无客户端可直连的 URL，使用专用前缀让打补丁客户端跳过 `crossgram.getFileUrl` 直接走 `upload.getFile`。
  const fileReference = new TextEncoder().encode(
    `${media.voice ? 'bridge-voice-media' : 'bridge-media'}:${media.id}`,
  )
  const dimensions = media.width && media.height
    ? { width: media.width, height: media.height }
    : media.preview
      ? { width: media.preview.width, height: media.preview.height }
      : { width: 1, height: 1 }
  const preview = isDownloadablePreview(media.preview) ? media.preview : undefined
  const attributes: tl.TypeDocumentAttribute[] = [
    { _: 'documentAttributeFilename', fileName: media.name ?? 'file' },
  ]
  if (media.kind === 'image' && dimensions.width > 0 && dimensions.height > 0) attributes.push({
    _: 'documentAttributeImageSize', w: dimensions.width, h: dimensions.height,
  })
  if (media.voice) attributes.push({
    _: 'documentAttributeAudio', voice: true, duration: media.duration ?? 0,
  })
  else if (media.mimeType?.startsWith('audio/')) attributes.push({
    _: 'documentAttributeAudio', duration: media.duration ?? 0,
  })
  else if (media.mimeType?.startsWith('video/')) attributes.push({
    _: 'documentAttributeVideo',
    nosound: media.mimeType === 'video/webm' ? true : undefined,
    supportsStreaming: true,
    duration: media.duration ?? 0, w: dimensions.width, h: dimensions.height,
  })
  return {
    _: 'messageMediaDocument',
    voice: media.voice || undefined,
    video: media.mimeType?.startsWith('video/') ? true : undefined,
    document: {
      _: 'document', id, accessHash, fileReference, date: timestamp,
      mimeType: media.mimeType ?? 'application/octet-stream', size: media.size ?? 0, dcId,
      thumbs: media.strippedThumbnail?.byteLength || preview ? [
        ...(media.strippedThumbnail?.byteLength ? [{
          _: 'photoStrippedSize' as const, type: 'i', bytes: new Uint8Array(media.strippedThumbnail),
        }] : []),
        ...(preview ? [{
          _: 'photoSize' as const, type: 'm', w: preview.width, h: preview.height,
          size: Math.min(preview.size, 0x7fffffff),
        }] : []),
      ] : undefined,
      attributes,
    },
  }
}

export function makeTlTransientMessageMedia(
  media: IMMedia,
  id: number,
  timestamp: number,
  dcId = 1,
): tl.TypeMessageMedia {
  return makeTlMessageMedia({
    id,
    messageId: 0,
    ordinal: 0,
    partIndex: 0,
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
    strippedThumbnail: media.strippedThumbnail
      ? Uint8Array.from(media.strippedThumbnail).buffer as ArrayBuffer
      : null,
    locator: null,
  }, timestamp, dcId)
}

function previewMedia(media: IMMedia<any>): IMMedia<any> {
  const preview = media.preview!
  return {
    id: `${media.id}:preview`, kind: 'image', mimeType: preview.mimeType,
    size: preview.size, width: preview.width, height: preview.height, locator: preview.locator,
  }
}

function shouldServeMediaPreview(
  location: tl.RawInputDocumentFileLocation | tl.RawInputPhotoFileLocation,
  media: IMMedia<any>,
): boolean {
  if (location.thumbSize !== 'm') return false
  if (location._ === 'inputPhotoFileLocation') return projectedPhotoPreviewSize(media) !== undefined
  return isDownloadablePreview(media.preview)
}

/**
 * `m` 档位声明的字节数必须是 `getFile` 真实会发出的字节数，否则客户端按声明大小去拉，
 * 拿到短响应后会把「文件到此为止」写进缓存，再打开时又从半截处续传，永远补不齐。
 *
 * QQNT 常见 `thumbFileSize=0`（预览本身可下载但大小未知）。此时不能拿原图字节数冒充预览大小，
 * 只能不下发 `m` 档位：客户端回到 `i` 微缩图 + 原图档位，每个档位的声明大小仍然精确。
 */
function projectedPhotoPreviewSize<T extends {
  size?: number | null
  preview?: { size: number, width: number, height: number } | null
}>(media: T): number | undefined {
  const preview = media.preview
  if (!preview || !Number.isSafeInteger(preview.width) || preview.width <= 0
    || !Number.isSafeInteger(preview.height) || preview.height <= 0) return
  if (Number.isSafeInteger(preview.size) && preview.size > 0) return preview.size
}

function isDownloadablePreview<T extends { size: number }>(
  preview: T | null | undefined,
): preview is T {
  return Boolean(preview && Number.isSafeInteger(preview.size) && preview.size > 0)
}

function decodeBridgeMediaReference(bytes: Uint8Array): number | undefined {
  let value: string
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return
  }
  const match = /^bridge-media:([1-9]\d*)$/.exec(value)
  if (!match) return
  const id = Number(match[1])
  return Number.isSafeInteger(id) ? id : undefined
}

function isBridgeStickerReference(bytes: Uint8Array): boolean {
  return decodeFileReference(bytes)?.startsWith('bridge-sticker:') ?? false
}

function isBridgeReactionReference(bytes: Uint8Array, documentId: number): boolean {
  return decodeFileReference(bytes)?.startsWith(`bridge-reaction-resource:${documentId}:`) ?? false
}

function decodeFileReference(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return
  }
}

function featuresJSON(features: CrossgramFeatures): tl.RawDataJSON {
  return { _: 'dataJSON', data: JSON.stringify(features) }
}

function directDownloadJSON(
  resolved: import('./platform.js').IMDirectDownload | undefined,
): tl.RawDataJSON {
  if (!resolved || !isHttpUrl(resolved.url) || !Number.isFinite(resolved.expiresAt)
    || resolved.expiresAt <= Date.now()) {
    throw new RpcError(400, 'MEDIA_DIRECT_URL_UNAVAILABLE')
  }
  return {
    _: 'dataJSON',
    data: JSON.stringify({
      url: resolved.url,
      expiresAt: Math.trunc(resolved.expiresAt),
      supportsRange: resolved.supportsRange,
    }),
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function makeStagedMessageMedia(staged: StagedMedia, dcId: number): tl.TypeMessageMedia {
  const id = Long.fromString(staged.upload.fileId)
  const accessHash = id
  const fileReference = new TextEncoder().encode(`bridge-staged:${staged.upload.fileId}`)
  if (staged.media.kind === 'image' && !isAnimatedImageMime(staged.media.mimeType)) {
    return {
      _: 'messageMediaPhoto',
      photo: {
        _: 'photo', id, accessHash, fileReference, date: staged.timestamp,
        sizes: [{
          _: 'photoSize', type: 'x', w: staged.media.width ?? 1, h: staged.media.height ?? 1,
          size: Math.min(staged.media.size ?? staged.upload.source.size ?? 0, 0x7fffffff),
        }],
        dcId,
      },
    }
  }
  return {
    _: 'messageMediaDocument',
    video: staged.media.mimeType?.startsWith('video/') ? true : undefined,
    document: {
      _: 'document', id, accessHash, fileReference, date: staged.timestamp,
      mimeType: staged.media.mimeType ?? 'application/octet-stream',
      size: staged.media.size ?? staged.upload.source.size ?? 0,
      dcId,
      attributes: documentAttributes(staged.media),
    },
  }
}

function documentAttributes(media: Pick<IMMedia<any>, 'name' | 'mimeType' | 'width' | 'height' | 'duration' | 'voice'>): tl.TypeDocumentAttribute[] {
  const attributes: tl.TypeDocumentAttribute[] = [
    { _: 'documentAttributeFilename', fileName: media.name ?? 'file' },
  ]
  if (isAnimatedImageMime(media.mimeType)) attributes.push({
    _: 'documentAttributeImageSize', w: media.width ?? 1, h: media.height ?? 1,
  })
  if (media.voice) attributes.push({
    _: 'documentAttributeAudio', voice: true, duration: media.duration ?? 0,
  })
  else if (media.mimeType?.startsWith('audio/')) attributes.push({
    _: 'documentAttributeAudio', duration: media.duration ?? 0,
  })
  else if (media.mimeType?.startsWith('video/')) attributes.push({
    _: 'documentAttributeVideo',
    nosound: media.mimeType === 'video/webm' ? true : undefined,
    supportsStreaming: true,
    duration: media.duration ?? 0, w: media.width ?? 1, h: media.height ?? 1,
  })
  return attributes
}

function isAnimatedImageMime(mimeType: string | null | undefined): boolean {
  return mimeType === 'image/gif' || mimeType === 'image/apng'
}

const TELEGRAM_DISPLAY_PHOTO_SIDE = 1280
const TELEGRAM_HIGH_QUALITY_PHOTO_SIDE = 2560
const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024

/** 超过 10 MiB 的静态图片按文件（`document`）下发。 */
function requiresImageDocument(media: Pick<IMMediaRow, 'kind' | 'mimeType' | 'size'>): boolean {
  return media.kind === 'image' && !isAnimatedImageMime(media.mimeType)
    && Number.isSafeInteger(media.size) && media.size! > TELEGRAM_PHOTO_MAX_BYTES
}

function originalPhotoSizes(
  dimensions: { width: number, height: number },
  byteSize: number | null | undefined,
  hasNativePreview = false,
): tl.RawPhotoSize[] {
  const size = Math.min(byteSize ?? 0, 0x7fffffff)
  const maxSide = Math.max(dimensions.width, dimensions.height)
  if (maxSide <= TELEGRAM_DISPLAY_PHOTO_SIDE) {
    return [{
      _: 'photoSize', type: 'x', w: dimensions.width, h: dimensions.height, size,
    }]
  }

  if (hasNativePreview) {
    if (maxSide <= TELEGRAM_HIGH_QUALITY_PHOTO_SIDE) {
      return [{
        _: 'photoSize', type: 'y', w: dimensions.width, h: dimensions.height, size,
      }]
    }
    const highQuality = cappedPhotoDimensions(
      dimensions.width, dimensions.height, TELEGRAM_HIGH_QUALITY_PHOTO_SIDE,
    )
    return [
      { _: 'photoSize', type: 'y', w: highQuality.width, h: highQuality.height, size },
      { _: 'photoSize', type: 'w', w: dimensions.width, h: dimensions.height, size },
    ]
  }

  const scale = TELEGRAM_DISPLAY_PHOTO_SIDE / maxSide
  // Android 选取边长不超过 1280 的最大规格展示；若仅有微缩图与超尺寸原图会一直停留在模糊微缩图，需额外提供指向同一原图字节的 `y` 档位。
  return [
    {
      _: 'photoSize', type: 'y',
      w: Math.max(1, Math.round(dimensions.width * scale)),
      h: Math.max(1, Math.round(dimensions.height * scale)),
      size,
    },
    {
      _: 'photoSize', type: 'w', w: dimensions.width, h: dimensions.height, size,
    },
  ]
}

function photoPreviewSize(
  preview: NonNullable<IMMediaRow['preview']>,
  byteSize: number,
): tl.RawPhotoSize {
  const dimensions = cappedPhotoDimensions(preview.width, preview.height, TELEGRAM_DISPLAY_PHOTO_SIDE)
  return {
    _: 'photoSize', type: 'm', w: dimensions.width, h: dimensions.height,
    size: Math.min(byteSize, 0x7fffffff),
  }
}

function cappedPhotoDimensions(
  width: number,
  height: number,
  limit: number,
): { width: number, height: number } {
  const maxSide = Math.max(width, height)
  if (maxSide <= limit) return { width, height }
  const scale = limit / maxSide
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}


function qqSequenceKey(conversationId: string, sequence: number): string {
  return `${conversationId}\u0000qq-sequence:${sequence}`
}

function publishedDeletedTlMessageIds(payload: PlatformEventPublishResult): number[] {
  if (!payload || (payload._ !== 'updates' && payload._ !== 'updatesCombined')) return []
  return payload.updates.flatMap((update) => update._ === 'updateDeleteMessages'
    || update._ === 'updateDeleteChannelMessages' ? update.messages : [])
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await mapper(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}

function safeOffset(value: unknown): number {
  const offset = typeof value === 'number'
    ? value
    : value && typeof value === 'object' && 'toNumber' in value
      ? (value as { toNumber(): number }).toNumber()
      : Number(value)
  if (!Number.isSafeInteger(offset)) throw new RpcError(400, 'OFFSET_INVALID')
  return offset
}

async function readSourceRange(
  source: import('./platform.js').IMMediaSource,
  offset: number,
  limit: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let skipped = 0
  let size = 0
  for await (const chunk of source.stream()) {
    if (skipped + chunk.length <= offset) {
      skipped += chunk.length
      continue
    }
    const start = Math.max(0, offset - skipped)
    const remaining = limit - size
    if (remaining <= 0) break
    const accepted = chunk.subarray(start, start + remaining)
    chunks.push(accepted)
    size += accepted.length
    skipped += chunk.length
  }
  const result = new Uint8Array(size)
  let position = 0
  for (const chunk of chunks) {
    result.set(chunk, position)
    position += chunk.length
  }
  return result
}

function inferImageMime(name: string): string {
  const extension = name.toLowerCase().split('.').pop()
  if (extension === 'png') return 'image/png'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  return 'image/jpeg'
}
