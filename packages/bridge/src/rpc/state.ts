import type { tl } from '@mtcute/core'
import Long from 'long'
import { RpcError, type ServerConnection } from '@mtproto-relay/mtproto'
import type { BlockedPeerStore } from '../blocked-peers.js'
import { CardThumbnailCache } from '../card-thumbnail.js'
import type { ConversationMemberStore } from '../conversation-members.js'
import type { DialogFolderStore } from '../dialog-folders.js'
import type { DraftStore } from '../draft-store.js'
import { linkPreviewEditEventId, type LinkPreviewService } from '../link-preview.js'
import { messageNativeSequence, messageReplyNativeSequence } from '../message-id.js'
import { isPlaceholderUser, toUser, type MessageStore, type ProjectedMessage } from '../message-store.js'
import type { IMMediaRow, IMUserRow, TlMessagePartRow } from '../models.js'
import type { NotificationSettingsStore } from '../notification-settings.js'
import { PlatformDataService } from '../platform-data.js'
import type { PlatformEventDeliveryOptions, PlatformEventPublishResult } from '../platform-subscriptions.js'
import {
  isServiceMessage, messageMentionsUser, serviceActionMembers, sessionNumericUserId, telegramReplyToMessageId,
  type IMConversation, type IMConversationMember, type IMDialog, type IMDialogPage, type IMEvent, type IMMedia,
  type IMMessage, type IMMessageInput, type IMPlatform, type IMServiceMember, type IMTextEntity,
  type IMTransferProgress, type IMUser, type PlatformSession,
} from '../platform.js'
import type { MessageProjectionPipeline, MessageProjectionResult } from '../projection/pipeline.js'
import { makeAdminRights, makeDefaultBannedRights, projectMessagePart, referencedUserIds } from '../projection/tl-message.js'
import type { ReactionRpc } from '../reaction-rpc.js'
import type { TelegramResourceService } from '../resource-provider.js'
import type { ScheduledMessageStore } from '../scheduled-messages.js'
import type { SendEchoes } from '../send-echoes.js'
import type { SpeechTranscriptionInput, SpeechTranscriptionResult } from '../speech.js'
import type { StickerRpc } from '../sticker-rpc.js'
import type { SyncEngine } from '../sync-engine.js'
import { makeUser } from '../synthetic.js'
import type { SystemPeerResolution, SystemPeerService } from '../system-peer.js'
import type { UploadedFile, UploadManager } from '../upload-manager.js'
import type { VirtualForwardResolver } from '../virtual-forward.js'
import { BoundedMap, KeyedQueue, RecentPromiseCache, SingleFlight, boolTl, clampInt, nextBackoffMs, profileMs, unixNow } from '../util/async.js'
import { peerTlSeed, stableId } from '../util/ids.js'
import { formatError, jsonEquals } from '../util/json.js'

// 客户端将 `updateMessageID(id=0)` 视为取消对应 `randomId` 占位消息的确认信号（合法消息 ID 均大于 0）。
export const CANCELLED_MESSAGE_ID = 0
export const MAX_CACHED_MESSAGE_INDEX_ENTRIES = 200_000
export const MAX_CACHED_PEER_INDEX_ENTRIES = 100_000
const PEER_HYDRATION_TTL_MS = 5_000
const REACTION_REFRESH_FAILURE_COOLDOWN_MS = 30_000
const CONTACTS_RECHECK_TTL_MS = 60_000
const CONTACTS_RETRY_BASE_MS = 10_000
const CONTACTS_RETRY_MAX_MS = 5 * 60_000

export type MentionReadPublisher = (
  session: PlatformSession, conversation: IMConversation, tlMessageIds: readonly number[],
  topMsgId: number | undefined, excludeConnection?: ServerConnection,
) => Promise<{ pts: number, ptsCount: number }>
export type SpeechTranscriber = (input: SpeechTranscriptionInput) => Promise<SpeechTranscriptionResult | undefined>
/** `service` 标记系统提示（回复灰条时需重解析到同序号的正文消息）。 */
export interface MessageRef { peerId: string, platformMessageId: string, ordinal: number, nativeSequence?: string, service?: boolean }
export interface MaterializedMessage {
  source: IMMessage, tlId: number, ordinal: number, storedMessageId?: number
  groupedId?: string, media?: IMMediaRow, mediaRows?: IMMediaRow[], unreadMention?: boolean
}
export interface MemberPageState {
  members: IMConversationMember<any>[], nextCursor?: string, total?: number, complete: boolean, seenCursors: Set<string>
}

export interface DialogRpcOptions {
  uploads?: UploadManager
  onTransferProgress?: (session: PlatformSession, progress: IMTransferProgress) => void | Promise<void>
  dcId?: number
  stickers?: StickerRpc
  reactions?: ReactionRpc
  resources?: TelegramResourceService
  onLocalEvent?: (session: PlatformSession, event: IMEvent, options?: PlatformEventDeliveryOptions) => Promise<PlatformEventPublishResult>
  authKeyId?: string
  onTrace?: (format: string, ...args: unknown[]) => void
  drafts?: DraftStore
  onDraftUpdate?: (session: PlatformSession, update: tl.RawUpdateDraftMessage, excludeAuthKeyId?: string) => Promise<void>
  notificationSettings?: NotificationSettingsStore
  authenticatedSelfId?: number
  blockedPeers?: BlockedPeerStore
  dialogFolders?: DialogFolderStore
  systemPeers?: SystemPeerService
  messageProjection?: MessageProjectionPipeline
  /** Content of peers the relay projects instead of storing, e.g. merged-forward transcripts. */
  virtualForward?: VirtualForwardResolver
  sendEchoes?: SendEchoes
  scheduled?: ScheduledMessageStore
  onScheduledChange?: () => void
  conversationMembers?: ConversationMemberStore
  linkPreviews?: LinkPreviewService
  cardThumbnails?: CardThumbnailCache
  sharedState?: SessionIndex
  transcribeSpeech?: SpeechTranscriber
  calendarUtcOffsetSeconds?: number
  sync?: SyncEngine
  publishFolderPeers?: (
    session: PlatformSession,
    folderPeers: tl.RawFolderPeer[],
    ptsCount: number,
    options?: { excludeAuthKeyId?: string, deliveredViaRpc?: boolean, date?: number },
  ) => Promise<tl.RawUpdates>
}

export interface DispatchedSendResult {
  peerId: string
  source: IMMessage
  input: IMMessageInput
  topId?: number
  systemPeer?: SystemPeerResolution
  uploads: UploadedFile[]
  stickerRef?: { providerId: string, stickerId: string }
  systemPeerReceived?: boolean
}

export interface DispatchedForwardResult {
  toId: string
  forwarded: IMMessage<any>[]
}

/** 同一 `platformSessionId` 下多设备（`authKeyId`）可共享的有界 peer/user/message 索引与会话缓存。 */
export class SessionIndex {
  readonly peerToTl = new BoundedMap<string, number>(MAX_CACHED_PEER_INDEX_ENTRIES)
  readonly tlToPeer = new BoundedMap<number, string>(MAX_CACHED_PEER_INDEX_ENTRIES)
  readonly userToTl = new BoundedMap<string, number>(MAX_CACHED_PEER_INDEX_ENTRIES)
  readonly tlToUser = new BoundedMap<number, string>(MAX_CACHED_PEER_INDEX_ENTRIES)
  readonly messageToTl = new BoundedMap<string, number>(MAX_CACHED_MESSAGE_INDEX_ENTRIES)
  readonly tlToMessage = new BoundedMap<number, MessageRef>(MAX_CACHED_MESSAGE_INDEX_ENTRIES)
  readonly messageOutgoingByTl = new BoundedMap<number, boolean>(MAX_CACHED_MESSAGE_INDEX_ENTRIES)
  readonly readInboxMaxMessageIds = new Map<string, string>()
  readonly conversations = new Map<string, IMConversation>()
  readonly peerUsers = new Map<string, tl.RawUser>()
  readonly pendingPeerUsers = new SingleFlight<string, tl.RawUser>()
  readonly usernameByPeer = new Map<string, string>()
  readonly peersByUsername = new Map<string, Set<string>>()
  readonly pendingConversationBackfills = new SingleFlight<string, IMConversation | undefined>()
  readonly storedUsers = new Map<string, IMUser<any>>()
  readonly platformUsers = new Map<string, IMUser<any>>()
  readonly pendingPlatformUsers = new SingleFlight<string, IMUser<any> | null>()
  readonly contactUserIds = new Set<string>()
  readonly contactsHydration = new SingleFlight<string, void>()
  readonly contactsPending = new SingleFlight<string, tl.contacts.RawContacts>()
  readonly topicToConversation = new Map<number, string>()
  readonly conversationToTopic = new Map<string, number>()
  readonly avatarMedia = new Map<string, IMMedia<any>>()
  readonly memberPages = new Map<string, MemberPageState>()
  readonly pendingMemberPages = new SingleFlight<string, void>()
  readonly reactionRefreshFailures = new Map<string, number>()
  readonly folderEditQueue = new KeyedQueue()
  readonly peerHydration = new SingleFlight<string, void>()
  readonly userHydration = new SingleFlight<string, void>()
  readonly sentByRandomId = new RecentPromiseCache<string, tl.TypeUpdates>(1_024)
  readonly sentMediaByRandomId = new RecentPromiseCache<string, tl.TypeUpdates>(1_024)
  readonly forwardedByRandomId = new RecentPromiseCache<string, tl.TypeUpdates>(1_024)
  readonly dispatchedSends = new BoundedMap<string, DispatchedSendResult>(1_024)
  readonly dispatchedForwards = new BoundedMap<string, DispatchedForwardResult>(1_024)
  contactsHydrated = false
  contactsHydratedAt = 0
  contactsFailureCount = 0
  contactsRetryAt = 0
  contactsCache?: { value: tl.contacts.RawContacts, at: number }
  selfId = 0
  selfUser?: IMUser
  peersHydratedAt = 0
  peersHydratedPeerRevision = -1

  invalidateContacts(): void {
    this.contactsHydrated = false
    this.contactsHydratedAt = 0
    this.contactsFailureCount = 0
    this.contactsRetryAt = 0
    this.contactsCache = undefined
  }

  clearMessages(): void {
    this.messageToTl.clear()
    this.tlToMessage.clear()
    this.messageOutgoingByTl.clear()
  }
}

export const isContactUser = (
  contactUserIds: ReadonlySet<string>,
  user: Pick<IMUser, 'id' | 'displayId' | 'metadata'>,
): boolean => {
  if (contactUserIds.has(user.id)) return true
  if (user.displayId && contactUserIds.has(user.displayId)) return true
  const qq = typeof user.metadata?.qq === 'string' ? user.metadata.qq : undefined
  if (qq && contactUserIds.has(qq)) return true
  const qqPeerUid = typeof user.metadata?.qqPeerUid === 'string' ? user.metadata.qqPeerUid : undefined
  return Boolean(qqPeerUid && contactUserIds.has(qqPeerUid))
}

export function recordContactUsers(
  index: SessionIndex,
  users: readonly Pick<IMUser, 'id' | 'displayId' | 'metadata'>[],
  selfUserId: string,
): void {
  index.contactUserIds.clear()
  for (const user of users) {
    if (user.id === selfUserId) continue
    index.contactUserIds.add(user.id)
    const alias = user.displayId ?? (typeof user.metadata?.qq === 'string' ? user.metadata.qq : undefined)
    if (alias) index.contactUserIds.add(alias)
    const qqPeerUid = typeof user.metadata?.qqPeerUid === 'string' ? user.metadata.qqPeerUid : undefined
    if (qqPeerUid) index.contactUserIds.add(qqPeerUid)
  }
  index.peerUsers.clear()
  index.contactsHydrated = true
  index.contactsHydratedAt = Date.now()
  index.contactsFailureCount = 0
  index.contactsRetryAt = 0
}

export function noteContactsFailure(
  index: SessionIndex,
  onTrace: ((format: string, ...args: unknown[]) => void) | undefined,
  error: unknown,
): void {
  index.contactsFailureCount += 1
  const delayMs = nextBackoffMs(index.contactsFailureCount, CONTACTS_RETRY_BASE_MS, CONTACTS_RETRY_MAX_MS)
  index.contactsRetryAt = Date.now() + delayMs
  onTrace?.('contacts hydration failed; retry in %dms: %s', delayMs, formatError(error))
}

export async function ensureSessionContacts(
  platform: IMPlatform<any> | undefined,
  session: PlatformSession,
  index: SessionIndex,
  options?: { checkPeerId?: string, onTrace?: (format: string, ...args: unknown[]) => void },
): Promise<boolean> {
  if (!platform?.getContacts) return index.contactsHydrated
  const needsRecheck = Boolean(
    options?.checkPeerId
    && options.checkPeerId !== session.userId
    && !index.contactUserIds.has(options.checkPeerId)
    && Date.now() - index.contactsHydratedAt >= CONTACTS_RECHECK_TTL_MS,
  )
  if (index.contactsHydrated && !needsRecheck) return true
  // 连续失败时退避，避免消息发布、difference 与对话 RPC 每次都重新拉取完整通讯录。
  if (Date.now() < index.contactsRetryAt) return index.contactsHydrated
  try {
    await index.contactsHydration.run('hydrate', async () => {
      try {
        const platformUsers: IMUser<any>[] = []
        let cursor: string | undefined
        do {
          const page = await platform.getContacts!(session, { cursor, limit: 500 })
          platformUsers.push(...page.users)
          cursor = page.nextCursor
        } while (cursor && platformUsers.length < 100_000)
        recordContactUsers(index, platformUsers, session.userId)
      } catch (error) {
        noteContactsFailure(index, options?.onTrace, error)
        throw error
      }
    })
  } catch {
    // 上面已经记录失败与退避；调用方只看当前是否已有可用的联系人缓存。
  }
  return index.contactsHydrated
}

export const toBool = (value = true): tl.TlObject => boolTl(value) as unknown as tl.TlObject
export const clampPageLimit = (limit: number): number => clampInt(limit, 0, 0, 100)
export const msgKey = (peerId: string, id: string, ordinal = 0): string => `${peerId}\0${id}\0${ordinal}`
export const seqKey = (peerId: string, sequence: number): string => `${peerId}\0seq:${sequence}`
export const normalizeUsername = (username: string): string => username.normalize('NFKC').toLocaleLowerCase('en-US')
export const uniqueBy = <T, K>(items: readonly T[], key: (item: T) => K): T[] =>
  [...new Map(items.map((item) => [key(item), item])).values()]
export const uniqueById = <T extends { id: number }>(items: readonly T[]): T[] => uniqueBy(items, (item) => item.id)
export const isNewMessageUpdate = (u: tl.TypeUpdate): u is tl.RawUpdateNewMessage | tl.RawUpdateNewChannelMessage =>
  u._ === 'updateNewMessage' || u._ === 'updateNewChannelMessage'
export const firstNewMessageId = (updates: readonly tl.TypeUpdate[]): number | undefined => updates.find(isNewMessageUpdate)?.message.id
export const newMessageUpdate = (isChannel: boolean, message: tl.TypeMessage, pts: number, edit = false): tl.TypeUpdate => ({
  _: edit ? (isChannel ? 'updateEditChannelMessage' : 'updateEditMessage') : (isChannel ? 'updateNewChannelMessage' : 'updateNewMessage'),
  message, pts, ptsCount: 1,
}) as tl.TypeUpdate

export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

export function recentPromise<K, V>(cache: RecentPromiseCache<K, V>, key: K, fn: () => Promise<V>): Promise<V> {
  const existing = cache.get(key)
  if (existing) return existing
  const pending = fn()
  cache.set(key, pending)
  return pending
}

export function inputPeerId(peer: tl.TypeInputPeer): number {
  if (peer._ === 'inputPeerUser') return peer.userId
  if (peer._ === 'inputPeerChat') return peer.chatId
  return peer._ === 'inputPeerChannel' ? peer.channelId : 0
}

/** 保留 `metadata` 使内置系统 bot 在加载后仍具备 `bot` 标记与用户名。 */
export const directConversationUser = (c: IMConversation): IMUser => ({
  id: c.id, firstName: c.title, avatar: c.avatar,
  username: typeof c.metadata?.username === 'string' ? c.metadata.username : undefined, metadata: c.metadata,
})

export const messageReferencedUserIds = (message: IMMessage): string[] =>
  [...referencedUserIds(message, { includeSender: true, includeServiceMembers: true })]

export const dialogReferencedUserIds = (d: IMDialog): string[] => [
  ...(d.conversation.kind === 'direct' ? [d.conversation.id] : []),
  ...[d.lastMessage, d.readInboxMaxMessage].flatMap((m) => m ? messageReferencedUserIds(m) : []),
]

export const materializePart = (projected: ProjectedMessage, part: TlMessagePartRow, unreadMention?: boolean): MaterializedMessage => ({
  source: projected.source, tlId: part.tlMessageId, ordinal: part.ordinal, storedMessageId: part.messageId,
  groupedId: part.groupedId ?? undefined,
  media: part.mediaId === null ? undefined : projected.media.find((e) => e.id === part.mediaId),
  mediaRows: projected.media,
  ...(unreadMention !== undefined ? { unreadMention } : {}),
})

export function materializeProjected(projected: ProjectedMessage, sortDesc = false): MaterializedMessage[] {
  const items = projected.parts.map((part) => materializePart(projected, part))
  return sortDesc ? items.sort((a, b) => b.tlId - a.tlId) : items
}

export const replyTopMessageId = (replyTo?: tl.TypeInputReplyTo): number | undefined =>
  replyTo?._ === 'inputReplyToMessage' && replyTo.topMsgId && replyTo.topMsgId > 0 ? replyTo.topMsgId : undefined

export function withReplyToTopId(update: tl.TypeUpdate, replyToTopId: number | undefined): tl.TypeUpdate {
  if (!replyToTopId || !isNewMessageUpdate(update) || update.message._ !== 'message' || update.message.replyTo?._ !== 'messageReplyHeader') {
    return update
  }
  return { ...update, message: { ...update.message, replyTo: { ...update.message.replyTo, replyToTopId } } }
}

export function plainUsernameMentions(text: string): Array<{ offset: number, length: number }> {
  const mentions: Array<{ offset: number, length: number }> = []
  for (const match of text.matchAll(/@[A-Za-z0-9_]{1,32}/g)) {
    const offset = match.index
    if (offset === undefined) continue
    const length = match[0].length
    const before = text[offset - 1]
    const after = text[offset + length]
    if ((before && /[A-Za-z0-9_@]/.test(before)) || (after && /[A-Za-z0-9_]/.test(after))) continue
    mentions.push({ offset, length })
  }
  return mentions
}

function evictIfFull<A, B>(fwd: BoundedMap<A, B>, rev: BoundedMap<B, A>, key: A): void {
  if (fwd.has(key) || fwd.size < fwd.maxSize) return
  const oldest = fwd.keys().next().value!
  rev.delete(fwd.get(oldest)!)
  fwd.delete(oldest)
}

function setBoundedBi<A, B>(fwd: BoundedMap<A, B>, rev: BoundedMap<B, A>, a: A, b: B): void {
  const prevB = fwd.get(a)
  if (prevB !== undefined && prevB !== b) rev.delete(prevB)
  const prevA = rev.get(b)
  if (prevA !== undefined && prevA !== a) fwd.delete(prevA)
  evictIfFull(fwd, rev, a)
  evictIfFull(rev, fwd, b)
  fwd.set(a, b)
  rev.set(b, a)
}

function storedUserNeedsUpdate(existing: IMUser | undefined, incoming: IMUser): boolean {
  if (!existing || existing.firstName !== incoming.firstName) return true
  if (incoming.lastName !== undefined && existing.lastName !== incoming.lastName) return true
  if (incoming.username !== undefined && existing.username !== incoming.username) return true
  if (incoming.avatar !== undefined && !jsonEquals(existing.avatar, incoming.avatar)) return true
  return incoming.metadata !== undefined
    && Object.entries(incoming.metadata).some(([k, v]) => !jsonEquals(existing.metadata?.[k], v))
}

export class RpcState {
  readonly index: SessionIndex
  readonly data: PlatformDataService
  readonly dcId: number
  readonly cardThumbnails: CardThumbnailCache

  constructor(
    readonly platform: IMPlatform<any>,
    readonly session: PlatformSession,
    readonly store: MessageStore,
    readonly options: DialogRpcOptions = {},
  ) {
    this.index = options.sharedState ?? new SessionIndex()
    this.dcId = options.dcId ?? 1
    this.cardThumbnails = options.cardThumbnails ?? new CardThumbnailCache()
    const { onTrace, onLocalEvent, sync } = options
    this.data = new PlatformDataService(platform, session, store, onTrace, onLocalEvent ? (e, o) => onLocalEvent(session, e, o) : undefined, sync)
  }

  get sentByRandomId() { return this.index.sentByRandomId }
  get sentMediaByRandomId() { return this.index.sentMediaByRandomId }
  get forwardedByRandomId() { return this.index.forwardedByRandomId }
  randomIdKey(key: string): string { return `${this.options.authKeyId ?? ''}\0${key}` }

  get sid() { return this.session.platformSessionId }
  get pid() { return this.session.platformId }
  get uploads() { return this.options.uploads }
  get systemPeers() { return this.options.systemPeers }
  get reactions() { return this.options.reactions }
  get stickers() { return this.options.stickers }
  get sync() { return this.options.sync }

  async hydrateUsers(): Promise<void> {
    if (this.index.selfId) return
    return this.index.userHydration.run('self', async () => {
      if (this.index.selfId) return
      let self = await this.store.getUser(this.pid, this.session.userId)
      if (!self) {
        const md = this.session.metadata
        const profile = await this.platform.getUser?.(this.session, this.session.userId) ?? {
          id: this.session.userId, firstName: String(md.firstName ?? 'Bridge'),
          lastName: md.lastName as string | undefined, username: md.username as string | undefined, metadata: md,
        }
        self = await this.store.upsertUser(this.session, profile)
      }
      this.registerUser(self)
      this.index.selfId = self.id
    })
  }

  async hydratePeers(force = false): Promise<void> {
    await this.hydrateUsers()
    await this.options.blockedPeers?.ensureLoaded(this.sid)
    if (!force && Date.now() - this.index.peersHydratedAt < PEER_HYDRATION_TTL_MS
      && this.index.peersHydratedPeerRevision === this.store.peerRevision) return
    return this.index.peerHydration.run('peers', async () => {
      let stored = await this.store.listConversations(this.sid)
      const dialogs = force || !stored.length ? (await this.loadDialogPage()).dialogs : []
      if (dialogs.length) stored = await this.store.listConversations(this.sid)
      await this.persistDirectUsers(dialogs.map((d) => d.conversation))
      const allConvs = [...stored, ...dialogs.map((d) => d.conversation)]
      for (const conv of allConvs) this.trackConversation(conv)
      await this.syncStoredUsers(allConvs.filter((c) => c.kind === 'direct').map((c) => c.id))
      this.index.peersHydratedAt = Date.now()
      this.index.peersHydratedPeerRevision = this.store.peerRevision
    })
  }

  async withPeers<T>(fn: (hydrateMs: number) => Promise<T>, force = false): Promise<T> {
    const startedAt = performance.now()
    await this.hydratePeers(force)
    return fn(performance.now() - startedAt)
  }

  trackConversation(conv: IMConversation): void {
    this.index.conversations.set(conv.id, conv)
    this.peerId(conv.id)
  }

  recordDialogPage(page: IMDialogPage, clearMissing = true): void {
    for (const d of page.dialogs) {
      this.index.conversations.set(d.conversation.id, d.conversation)
      if (d.readInboxMaxMessage) this.index.readInboxMaxMessageIds.set(d.conversation.id, d.readInboxMaxMessage.id)
      else if (clearMissing) this.index.readInboxMaxMessageIds.delete(d.conversation.id)
    }
  }

  async loadDialogPage(query: { limit?: number, afterId?: string } = { limit: 100 }): Promise<IMDialogPage> {
    const page = await this.data.getDialogsPage(query)
    this.recordDialogPage(page)
    return { ...page, dialogs: page.dialogs.filter((d) => !this.isSubchannel(d.conversation)) }
  }

  async syncStoredUsers(platformUserIds: readonly string[]): Promise<void> {
    const missing = [...new Set(platformUserIds)].filter((id) => !this.index.userToTl.has(id))
    if (!missing.length) return
    for (const row of await this.store.readUsers(this.pid, missing)) this.registerUser(row)
  }

  async persistUsers(users: readonly IMUser[]): Promise<void> {
    if (!users.length) return
    const unique = uniqueBy(users, (u) => u.id)
    const missing = unique.filter((u) => !this.index.storedUsers.has(u.id)).map((u) => u.id)
    if (missing.length) for (const row of await this.store.readUsers(this.pid, missing)) this.registerUser(row)
    const changed = unique.filter((u) => storedUserNeedsUpdate(this.index.storedUsers.get(u.id), u))
    if (changed.length) for (const row of await this.store.upsertUsers(this.session, changed)) this.registerUser(row)
  }

  persistDirectUsers(convs: readonly IMConversation[]): Promise<void> {
    return this.persistUsers(convs.filter((c) => c.kind === 'direct' && c.id !== this.session.userId).map(directConversationUser))
  }

  async resolveUserByTlId(tlUserId: number): Promise<string | undefined> {
    const known = this.index.tlToUser.get(tlUserId)
    if (known !== undefined) return known
    const row = await this.store.getUserByTlId(this.pid, tlUserId)
    if (!row) return
    this.registerUser(row)
    return row.platformUserId
  }

  async hydrateMessageConversation(peerId: string): Promise<void> {
    if (this.index.conversations.has(peerId)) return
    const conv = await this.store.getConversation(this.sid, peerId)
    if (!conv) return this.syncStoredUsers([peerId])
    this.trackConversation(conv)
    if (conv.kind === 'direct' && conv.id !== this.session.userId) await this.persistUsers([directConversationUser(conv)])
  }

  backfillConversation(conversationId: string): Promise<IMConversation | undefined> {
    return this.index.pendingConversationBackfills.run(conversationId, async () => {
      const upstream = await this.platform.getConversation?.(this.session, conversationId)
      if (!upstream || upstream.id !== conversationId) return
      await this.store.upsertConversation(this.session, upstream)
      this.trackConversation(upstream)
      return upstream
    })
  }

  registerUser(row: IMUserRow): void {
    const existing = this.index.tlToUser.get(row.id)
    if (existing && existing !== row.platformUserId) throw new Error(`Telegram user ID ${row.id} is already mapped to ${existing}`)
    setBoundedBi(this.index.userToTl, this.index.tlToUser, row.platformUserId, row.id)
    const user = toUser(row)
    this.index.storedUsers.set(row.platformUserId, user)
    this.rememberUsername(user.id, user.username)
    if (row.platformUserId === this.session.userId) {
      this.index.selfId = row.id
      this.index.selfUser = user
    }
    if (user.avatar) this.index.avatarMedia.set(Long.fromNumber(stableId(`avatar:${user.avatar.id}`)).toString(), user.avatar)
  }

  userId(platformUserId: string): number {
    const id = this.index.userToTl.get(platformUserId)
    if (id === undefined) throw new Error(`platform user was not persisted before projection: ${platformUserId}`)
    return id
  }

  peerId(peerId: string): number {
    const existing = this.index.peerToTl.get(peerId)
    if (existing !== undefined) return existing
    // 按 `platformSessionId` 隔离合成 peer ID，避免同平台多账号处于同一群聊时共用同一个频道 ID 导致消息序号交错。
    let candidate = stableId(peerTlSeed(this.sid, peerId))
    while (candidate === this.index.selfId || this.index.tlToPeer.has(candidate)) {
      candidate = candidate === 0x7fffffff ? 1 : candidate + 1
    }
    setBoundedBi(this.index.peerToTl, this.index.tlToPeer, peerId, candidate)
    return candidate
  }

  peerTlId(peerId: string): number {
    const conv = this.index.conversations.get(peerId)
    return conv?.kind === 'direct' || (!conv && this.index.userToTl.has(peerId)) ? this.userId(peerId) : this.peerId(peerId)
  }

  async userTlId(platformUserId: string): Promise<number> {
    await this.hydrateUsers()
    const stored = await this.store.getUser(this.pid, platformUserId)
    if (stored) {
      this.registerUser(stored)
      return stored.id
    }
    await this.getPeerUser(platformUserId)
    return this.userId(platformUserId)
  }

  conversation(peerId: string): IMConversation { return this.index.conversations.get(peerId) ?? { id: peerId, kind: 'direct', title: peerId } }
  assertWritableConversation(peerId: string): void { if (this.conversation(peerId).metadata?.readOnly === true) throw new RpcError(400, 'CHAT_WRITE_FORBIDDEN') }
  isTelegramChannel(conv: IMConversation): boolean { return conv.kind === 'channel' || conv.kind === 'group' }
  isSubchannel(conv: IMConversation): boolean { return conv.kind === 'channel' && Boolean(conv.parentId) && this.index.conversations.get(conv.parentId!)?.kind === 'channel' }
  displayConv(conv: IMConversation): IMConversation { return this.isSubchannel(conv) ? this.conversation(conv.parentId!) : conv }
  parentConv(conv: IMConversation): IMConversation { return conv.parentId ? this.conversation(conv.parentId) : conv }
  chatList(conv: IMConversation): tl.TypeChat[] { return conv.kind === 'direct' ? [] : [this.makeChat(conv)] }

  subchannels(parentId: string): IMConversation[] {
    return [...this.index.conversations.values()]
      .filter((c) => c.kind === 'channel' && c.parentId === parentId)
      .sort((a, b) => a.title.localeCompare(b.title))
  }

  conversationPeer(conv: IMConversation): tl.TypePeer {
    const target = this.displayConv(conv)
    return target.kind === 'direct' ? { _: 'peerUser', userId: this.userId(target.id) } : { _: 'peerChannel', channelId: this.peerId(target.id) }
  }

  inputPeerFor(peerId: string): tl.TypeInputPeer {
    return this.conversation(peerId).kind === 'direct'
      ? { _: 'inputPeerUser', userId: this.userId(peerId), accessHash: Long.ZERO }
      : { _: 'inputPeerChannel', channelId: this.peerId(peerId), accessHash: Long.ONE }
  }

  tryResolveInputUser(input: tl.TypeInputUser): string | undefined {
    if (input._ === 'inputUserSelf') return this.session.userId
    if (input._ === 'inputUser' || input._ === 'inputUserFromMessage') return this.index.tlToUser.get(input.userId)
  }

  resolveInputUser(input: tl.TypeInputUser): string {
    const id = this.tryResolveInputUser(input)
    if (!id) throw new RpcError(400, 'USER_ID_INVALID')
    return id
  }

  tryResolveInputPeerUser(peer: tl.TypeInputPeer, allowSelf = true): string | undefined {
    if (allowSelf && peer._ === 'inputPeerSelf') return this.session.userId
    if (peer._ === 'inputPeerUser' || peer._ === 'inputPeerUserFromMessage') return this.index.tlToUser.get(peer.userId)
  }

  resolveKnownInputPeer(peer: tl.TypeInputPeer): string | undefined {
    if (peer._ === 'inputPeerSelf') return this.session.userId
    if (peer._ === 'inputPeerUser') return this.index.tlToUser.get(peer.userId)
    if (peer._ === 'inputPeerChat' || peer._ === 'inputPeerChannel') return this.index.tlToPeer.get(inputPeerId(peer))
  }

  resolvePeer(peer: tl.TypeInputPeer): string {
    if (peer._ === 'inputPeerSelf') return this.session.userId
    if (peer._ !== 'inputPeerUser' && peer._ !== 'inputPeerChannel') throw new RpcError(400, 'PEER_ID_INVALID')
    const id = peer._ === 'inputPeerUser' ? this.index.tlToUser.get(peer.userId) : this.index.tlToPeer.get(peer.channelId)
    if (!id) throw new RpcError(400, 'PEER_ID_INVALID')
    const conv = this.conversation(id)
    if (peer._ === 'inputPeerUser' ? conv.kind !== 'direct' : !this.isTelegramChannel(conv)) throw new RpcError(400, 'PEER_ID_INVALID')
    return id
  }

  resolveChannel(channel: tl.TypeInputChannel): IMConversation {
    if (channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
    const peerId = this.index.tlToPeer.get(channel.channelId)
    const conv = peerId ? this.conversation(peerId) : undefined
    if (!conv || !this.isTelegramChannel(conv)) throw new RpcError(400, 'CHANNEL_INVALID')
    return conv
  }

  resolveMessageTarget(peer: tl.TypeInputPeer, replyTo?: tl.TypeInputReplyTo): string {
    const parentId = this.resolvePeer(peer)
    if (replyTo?._ !== 'inputReplyToMessage') return parentId
    const childId = this.index.topicToConversation.get(replyTo.topMsgId ?? replyTo.replyToMsgId)
    return childId && this.conversation(childId).parentId === parentId ? childId : parentId
  }

  async getInputUser(input: tl.TypeInputUser): Promise<tl.TypeUser> {
    if (input._ === 'inputUserSelf') return this.makeSelfUser()
    if (input._ !== 'inputUser' && input._ !== 'inputUserFromMessage') throw new RpcError(400, 'USER_ID_INVALID')
    const peerId = await this.resolveUserByTlId(input.userId)
    if (!peerId) throw new RpcError(400, 'USER_ID_INVALID')
    return this.getPeerUser(peerId)
  }

  async ensureContactsHydrated(checkPeerId?: string): Promise<boolean> {
    return ensureSessionContacts(this.platform, this.session, this.index, {
      checkPeerId, onTrace: this.options.onTrace,
    })
  }

  async getPeerUser(peerId: string, fallbackName?: string): Promise<tl.RawUser> {
    if (peerId === this.session.userId) return this.makeSelfUser()
    await this.ensureContactsHydrated(peerId)
    const cached = this.index.peerUsers.get(peerId)
    if (cached) return cached
    return this.index.pendingPeerUsers.run(peerId, async () => {
      const local = this.index.storedUsers.get(peerId) ?? await this.store.getUser(this.pid, peerId).then((row) => {
        if (!row) return
        this.registerUser(row)
        return toUser(row)
      })
      // 消息入库时可能先写入占位用户，需继续向平台拉取完整资料替换。
      const stored = local && !isPlaceholderUser(local) ? local : undefined
      const upstream = stored ? undefined : await this.getPlatformUser(peerId)
      const user = stored ?? upstream ?? local ?? { id: peerId, firstName: fallbackName ?? peerId }
      if (upstream || !local) await this.persistUsers([user])
      const built = this.makePeerUser(user)
      this.index.peerUsers.set(peerId, built)
      return built
    })
  }

  getPlatformUser(peerId: string): Promise<IMUser<any> | null> {
    const cached = this.index.platformUsers.get(peerId)
    return cached ? Promise.resolve(cached) : this.index.pendingPlatformUsers.run(peerId, async () => {
      const user = await this.platform.getUser?.(this.session, peerId) ?? null
      if (user) this.index.platformUsers.set(peerId, user)
      return user
    })
  }

  async getMessageSender(message: IMMessage<any>): Promise<tl.RawUser> {
    if (message.senderId === this.session.userId) return this.makeSelfUser(message.sender?.avatar)
    if (!message.sender || isPlaceholderUser({ ...message.sender, about: undefined })) return this.getPeerUser(message.senderId)
    await this.ensureContactsHydrated(message.senderId)
    await this.persistUsers([message.sender])
    const user = this.makePeerUser(message.sender)
    this.index.peerUsers.set(message.senderId, user)
    return user
  }

  async messageSenders(messages: readonly IMMessage<any>[]): Promise<tl.RawUser[]> {
    const senders = new Map(messages.map((m) => [m.senderId, m]))
    const referenced = new Map<string, IMServiceMember>()
    for (const m of messages) {
      for (const member of this.serviceMemberUsers(m, senders.keys())) if (!referenced.has(member.id)) referenced.set(member.id, member)
    }
    return [
      ...await Promise.all([...senders.values()].map((m) => this.getMessageSender(m))),
      ...await Promise.all([...referenced.values()].map((m) => this.getPeerUser(m.id, m.name))),
    ]
  }

  serviceMemberUsers(message: IMMessage<any>, exclude: Iterable<string> = []): IMServiceMember[] {
    const covered = new Set(exclude)
    const members = new Map<string, IMServiceMember>()
    for (const m of serviceActionMembers(message.content.serviceAction)) {
      if (m.id && m.id !== this.session.userId && !covered.has(m.id) && !members.has(m.id)) members.set(m.id, m)
    }
    return [...members.values()]
  }

  async resolveServiceMembers(message: IMMessage<any>): Promise<void> {
    const members = this.serviceMemberUsers(message)
    if (members.length) await Promise.all(members.map((m) => this.getPeerUser(m.id, m.name)))
  }

  async messageUsers(message: IMMessage<any>): Promise<tl.RawUser[]> {
    const noticeNames = new Map(serviceActionMembers(message.content.serviceAction).map((m) => [m.id, m.name]))
    const ids = messageReferencedUserIds(message).filter((id) => id !== message.senderId)
    return uniqueById(await Promise.all([
      this.getMessageSender(message),
      ...ids.map((id) => id === this.session.userId ? Promise.resolve(this.makeSelfUser()) : this.getPeerUser(id, noticeNames.get(id))),
    ]))
  }

  makePeerUser(user: IMUser): tl.RawUser {
    this.rememberUsername(user.id, user.username)
    const contact = isContactUser(this.index.contactUserIds, user)
    return makeUser({
      id: this.userId(user.id), bot: user.metadata?.bot === true || undefined,
      firstName: user.firstName, lastName: user.lastName, username: user.username,
      contact: contact || undefined, mutualContact: contact || undefined,
      photo: user.avatar ? this.makeAvatarPhoto(user.avatar, 'user') : undefined,
    })
  }

  makeSelfUser(avatar?: IMMedia<any>): tl.RawUser {
    const profile = this.index.selfUser
    const md = this.session.metadata
    const photo = avatar ?? profile?.avatar
    return makeUser({
      id: this.options.authenticatedSelfId ?? this.index.selfId, self: true, premium: true,
      firstName: profile?.firstName ?? String(md.firstName ?? 'Bridge'),
      lastName: profile?.lastName ?? md.lastName as string | undefined,
      username: profile?.username ?? md.username as string | undefined,
      phone: this.session.virtualPhone,
      photo: photo ? this.makeAvatarPhoto(photo, 'user') : undefined,
    })
  }

  makeMemberUser(member: IMConversationMember<any>): tl.RawUser {
    return member.user.id === this.session.userId ? this.makeSelfUser(member.user.avatar) : this.makePeerUser(member.user)
  }

  makeChat(conv: IMConversation): tl.TypeChat {
    const broadcast = conv.metadata?.broadcast === true
    const creator = conv.selfRole === 'owner'
    return {
      _: 'channel', id: this.peerId(conv.id), accessHash: Long.ONE, title: conv.title, date: 0,
      creator: creator || undefined,
      adminRights: creator || conv.selfRole === 'administrator' ? makeAdminRights(conv.selfPermissions, creator) : undefined,
      defaultBannedRights: makeDefaultBannedRights(conv.metadata?.readOnly === true),
      broadcast: broadcast || undefined, megagroup: !broadcast || undefined,
      forum: !broadcast && (this.subchannels(conv.id).length > 0 || conv.metadata?.hasSubchannels === true) || undefined,
      photo: conv.avatar ? this.makeAvatarPhoto(conv.avatar, 'chat') : { _: 'chatPhotoEmpty' },
      participantsCount: Number(conv.metadata?.participantsCount ?? 0),
    }
  }

  makeAvatarPhoto(media: IMMedia<any>, kind: 'user'): tl.RawUserProfilePhoto
  makeAvatarPhoto(media: IMMedia<any>, kind: 'chat'): tl.RawChatPhoto
  makeAvatarPhoto(media: IMMedia<any>, kind: 'user' | 'chat'): tl.RawUserProfilePhoto | tl.RawChatPhoto {
    const photoId = Long.fromNumber(stableId(`avatar:${media.id}`))
    this.index.avatarMedia.set(photoId.toString(), media)
    return kind === 'user' ? { _: 'userProfilePhoto', photoId, dcId: this.dcId } : { _: 'chatPhoto', photoId, dcId: this.dcId }
  }

  rememberMessage(item: MaterializedMessage): void {
    const { messageToTl, tlToMessage, messageOutgoingByTl } = this.index
    const cid = item.source.conversationId
    messageToTl.set(msgKey(cid, item.source.id, item.ordinal), item.tlId)
    const sourceId = item.source.sourceIds?.[item.ordinal]
    if (sourceId) messageToTl.set(msgKey(cid, sourceId), item.tlId)
    const seq = messageNativeSequence(item.source)
    if (seq !== undefined && item.ordinal === 0) messageToTl.set(seqKey(cid, seq), item.tlId)
    tlToMessage.set(item.tlId, {
      peerId: cid, platformMessageId: sourceId ?? item.source.id, ordinal: item.ordinal,
      ...(seq !== undefined && item.ordinal === 0 ? { nativeSequence: String(seq) } : {}),
      ...(isServiceMessage(item.source) ? { service: true } : {}),
    })
    messageOutgoingByTl.set(item.tlId, item.source.outgoing === true)
  }

  rememberProjection(projected: ProjectedMessage, key?: string): void {
    for (const item of materializeProjected(projected)) this.rememberMessage(item)
    if (key === undefined) return
    const primary = projected.parts.find((p) => p.ordinal === 0) ?? projected.parts[0]
    if (primary) this.index.messageToTl.set(key, primary.tlMessageId)
  }

  async rememberReplyTargets(messages: readonly IMMessage[], loadMissing = true): Promise<void> {
    const byId = new Map<string, { conversationId: string, key: string, message: IMMessage }>()
    const bySeq = new Map<string, { conversationId: string, seq: number }>()
    const byTlId = new Map<string, { conversationId: string, tlId: number }>()
    const sidecars = new Map<string, IMMessage>()
    const track = (key: string, message: IMMessage, onMiss: () => void) => {
      const known = this.index.messageToTl.get(key)
      if (known === undefined) onMiss()
      else if (this.index.tlToMessage.get(known)?.service) sidecars.set(key, message)
    }
    for (const message of messages) {
      const cid = message.conversationId
      if (message.replyToId) {
        const key = msgKey(cid, message.replyToId)
        track(key, message, () => byId.set(key, { conversationId: cid, key, message }))
      }
      const replySeq = messageReplyNativeSequence(message)
      if (replySeq !== undefined) {
        track(seqKey(cid, replySeq), message, () => bySeq.set(seqKey(cid, replySeq), { conversationId: cid, seq: replySeq }))
        continue
      }
      const replyTlId = telegramReplyToMessageId(message)
      if (replyTlId && !this.index.messageOutgoingByTl.has(replyTlId)) byTlId.set(`${cid}\0${replyTlId}`, { conversationId: cid, tlId: replyTlId })
    }
    if (byId.size) {
      const lookups = [...byId.values()].map((t) => ({ conversationId: t.conversationId, platformMessageId: t.message.replyToId! }))
      for (const projected of await this.store.readProjectedByPlatformIds(this.sid, lookups)) {
        for (const id of [projected.source.id, ...(projected.source.sourceIds ?? [])]) {
          const key = msgKey(projected.source.conversationId, id)
          const entry = byId.get(key)
          if (!entry) continue
          if (isServiceMessage(projected.source)) sidecars.set(key, entry.message)
          else this.rememberProjection(projected, key)
          byId.delete(key)
        }
      }
    }
    const remember = async (p: Promise<ProjectedMessage | undefined>, key?: string) => { const r = await p; if (r) this.rememberProjection(r, key) }
    await Promise.all([
      ...[...bySeq.values()].map(({ conversationId, seq }) => remember(this.store.findProjectedByNativeSequence(this.sid, conversationId, seq))),
      ...[...byTlId.values()].map(({ conversationId, tlId }) => remember(this.store.findProjectedByTlId(this.sid, tlId, conversationId))),
      ...[...sidecars.entries()].map(([key, message]) => remember(this.store.findReplyTarget(this.sid, message), key)),
      ...[...byId.values()].map(async ({ conversationId, key, message }) => {
        let projected = await this.store.findReplyTarget(this.sid, message)
        if (!projected && loadMissing && message.replyToId) {
          await this.data.getMessage(conversationId, message.replyToId).catch(() => null)
          projected = await this.store.findReplyTarget(this.sid, message)
        }
        if (projected) this.rememberProjection(projected, key)
      }),
    ])
  }

  messageReplyHeader(source: IMMessage): tl.RawMessageReplyHeader | undefined {
    const cid = source.conversationId
    const byId = source.replyToId ? this.index.messageToTl.get(msgKey(cid, source.replyToId)) : undefined
    if (byId) return { _: 'messageReplyHeader', replyToMsgId: byId }
    const replySeq = messageReplyNativeSequence(source)
    const id = replySeq !== undefined ? this.index.messageToTl.get(seqKey(cid, replySeq)) : telegramReplyToMessageId(source)
    return id ? { _: 'messageReplyHeader', replyToMsgId: id } : undefined
  }

  messageMentioned(source: IMMessage, replyToTlId?: number): boolean {
    return this.conversation(source.conversationId).kind !== 'direct' && source.outgoing !== true
      && (messageMentionsUser(source, this.session.userId, sessionNumericUserId(this.session))
        || (replyToTlId !== undefined && this.index.messageOutgoingByTl.get(replyToTlId) === true))
  }

  topicReplyHeader(conv: IMConversation, messageId: number): tl.RawMessageReplyHeader | undefined {
    if (!this.isSubchannel(conv)) return
    const topicId = this.index.conversationToTopic.get(conv.id)
    if (topicId && topicId !== messageId) return { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: topicId, replyToTopId: topicId }
  }

  async resolveReplyTarget(conversationId: string, replyTo?: tl.TypeInputReplyTo): Promise<{ id: string, nativeSequence?: string } | undefined> {
    if (replyTo?._ !== 'inputReplyToMessage') return
    const remembered = this.index.tlToMessage.get(replyTo.replyToMsgId)
    if (remembered?.peerId === conversationId) {
      return { id: remembered.platformMessageId, ...(remembered.nativeSequence ? { nativeSequence: remembered.nativeSequence } : {}) }
    }
    const projected = await this.store.findProjectedByTlId(this.sid, replyTo.replyToMsgId, conversationId)
    if (!projected) return
    const part = projected.parts.find((item) => item.tlMessageId === replyTo.replyToMsgId)
    const seq = part?.nativeSequence ?? messageNativeSequence(projected.source)
    return { id: projected.source.sourceIds?.[part?.ordinal ?? 0] ?? projected.source.id, ...(seq == null ? {} : { nativeSequence: String(seq) }) }
  }

  async projectedItem(tlMessageId: number, conversationId: string): Promise<MaterializedMessage> {
    const projected = await this.store.findProjectedByTlId(this.sid, tlMessageId, conversationId)
    const part = projected?.parts.find((e) => e.tlMessageId === tlMessageId)
    if (!projected || !part) throw new RpcError(500, 'MESSAGE_PROJECTION_NOT_FOUND')
    const item = materializePart(projected, part)
    this.rememberMessage(item)
    return item
  }

  makeMessage(item: MaterializedMessage): Promise<MessageProjectionResult> {
    const source = this.options.blockedPeers?.filterMessageReactions(this.sid, item.source) ?? item.source
    const conv = this.conversation(source.conversationId)
    const peer = this.conversationPeer(conv)
    return projectMessagePart({
      pipeline: this.options.messageProjection, mode: 'history', platform: this.platform, session: this.session,
      target: { conversation: conv, peer, title: conv.title }, source, tlMessageId: item.tlId, ordinal: item.ordinal,
      storedMessageId: item.storedMessageId, dcId: this.dcId, conversation: conv, peerId: peer,
      fromId: (s) => ({ _: 'peerUser', userId: s.outgoing ? this.index.selfId : this.userId(s.senderId) }),
      groupedId: item.groupedId, topicId: this.topicReplyHeader(conv, item.tlId)?.replyToTopId,
      media: item.media, mediaRows: item.mediaRows, unreadMention: item.unreadMention,
      prepareSource: (s) => this.resolveServiceMembers(s as IMMessage),
      userId: (id) => this.userId(id),
      serviceUserId: (id) => id === this.session.userId ? this.index.selfId : this.index.userToTl.get(id),
      customEmojiId: this.reactions ? (def) => this.reactions!.registerInlineCustomEmoji(conv.id, def) : undefined,
      makeStickerMedia: this.stickers ? (sticker) => this.stickers!.makeMessageMedia(sticker) : undefined,
      makeThumbnail: this.cardThumbnails, linkPreviews: this.options.linkPreviews,
      onLinkPreviewReady: (s) => this.publishLinkPreview(s as IMMessage),
      reactions: this.reactions ? (s) => this.reactions!.messageReactions((s as IMMessage).conversationId, s as IMMessage, (id) => this.userId(id)) : undefined,
      replyToTlId: (s) => this.messageReplyHeader(s as IMMessage)?.replyToMsgId,
      mentioned: (s, replyToTlId) => item.ordinal === 0 && this.messageMentioned(s as IMMessage, replyToTlId),
    })
  }

  async projectMessages(items: readonly MaterializedMessage[]): Promise<{ messages: tl.TypeMessage[], chats: tl.TypeChat[] }> {
    const projected = await Promise.all(items.map((item) => this.makeMessage(item)))
    return { messages: projected.map((p) => p.message), chats: uniqueById(projected.flatMap((p) => p.chats)) }
  }

  async projectMessage(item: MaterializedMessage): Promise<tl.TypeMessage> { return (await this.makeMessage(item)).message }

  publishLinkPreview(source: IMMessage): void {
    const onLocalEvent = this.options.onLocalEvent
    const conv = onLocalEvent && this.index.conversations.get(source.conversationId)
    if (!conv) return
    // 抓取期间消息可能已被撤回或删除，此时不能再把它写回来。
    void this.store.findProjectedByPlatformId(this.sid, source.conversationId, source.id)
      .then((stored) => stored && onLocalEvent(
        this.session, { type: 'message-edit', eventId: linkPreviewEditEventId(source.conversationId, source.id), conversation: conv, message: stored.source }, { forceDelivery: true },
      ))
      .catch((error) => this.options.onTrace?.('link preview update failed conversation=%s message=%s error=%s', source.conversationId, source.id, formatError(error)))
  }

  async materializeStored(
    projected: readonly ProjectedMessage[],
    accept: (part: TlMessagePartRow, message: ProjectedMessage) => boolean = () => true,
  ): Promise<MaterializedMessage[]> {
    const output: MaterializedMessage[] = []
    for (const message of projected) {
      for (const part of message.parts.slice().sort((a, b) => b.tlMessageId - a.tlMessageId)) {
        if (!accept(part, message)) continue
        const item = materializePart(message, part)
        this.rememberMessage(item)
        output.push(item)
      }
    }
    if (!output.length) return output
    await this.syncStoredUsers([...new Set(output.map((i) => i.source.conversationId)), ...output.flatMap((i) => messageReferencedUserIds(i.source))])
    await this.rememberReplyTargets(output.map((i) => i.source))
    return output
  }

  messageHidden(source: IMMessage): Promise<boolean> {
    return Promise.resolve(this.options.blockedPeers?.hidesMessage(this.sid, source, this.store) ?? false)
  }

  async visibleMessages(items: readonly MaterializedMessage[]): Promise<MaterializedMessage[]> {
    if (!this.options.blockedPeers || this.options.blockedPeers.mode === 'show') return [...items]
    const cache = new Map<string, boolean>()
    const output: MaterializedMessage[] = []
    for (const item of items) {
      const key = `${item.source.conversationId}\0${item.source.id}`
      let hidden = cache.get(key)
      if (hidden === undefined) cache.set(key, hidden = await this.messageHidden(item.source))
      if (!hidden) output.push(item)
    }
    return output
  }

  async reservePts(count: number, date: number, conv?: IMConversation): Promise<number> {
    return (await this.store.advancePts(this.sid, count, date, conv && this.isTelegramChannel(conv) ? this.peerId(conv.id) : undefined)).pts
  }

  async channelPts(conv: IMConversation): Promise<number> {
    const target = this.displayConv(conv)
    return (this.isTelegramChannel(target)
      ? await this.store.getChannelUpdateState(this.sid, this.peerId(target.id))
      : await this.store.getUpdateState(this.sid)).pts
  }

  updates(conv: IMConversation, updates: tl.TypeUpdate[], date: number, users: tl.RawUser[] = [this.makeSelfUser()]): tl.RawUpdates {
    return { _: 'updates', updates, users, chats: this.chatList(conv), date, seq: 0 }
  }

  localDelivery(excludeConnection?: ServerConnection, excludeWholeAuthKey = false): PlatformEventDeliveryOptions {
    return {
      ...((excludeWholeAuthKey || !excludeConnection) && this.options.authKeyId
        ? { excludeAuthKeyId: this.options.authKeyId }
        : excludeConnection ? { excludeConnection } : {}),
      deliveredViaRpc: true,
    }
  }

  async publishLocalMessage(
    conversationId: string, message: IMMessage, excludeConnection?: ServerConnection, randomIds?: readonly Long[], replyToTopId?: number,
  ): Promise<tl.RawUpdates | undefined> {
    if (!this.options.onLocalEvent) return
    const published = await this.options.onLocalEvent(
      this.session,
      { type: 'message', conversation: this.conversation(conversationId), message },
      { ...this.localDelivery(excludeConnection, true), forceDelivery: true, messageRandomIds: randomIds, ...(replyToTopId ? { messageReplyToTopId: replyToTopId } : {}) },
    )
    return published && published._ === 'updates' ? published : undefined
  }

  /** 将本地消息写入存储并生成 `updateNew(Channel)Message` 列表（供未挂载 `onLocalEvent` 或未返回 updates 时复用）。 */
  async ingestPartsToUpdates(
    conversationId: string,
    sources: readonly IMMessage[],
    options: { randomIds?: readonly Long[], replyToTopId?: number, includePeerUser?: boolean, resolveDisplayParent?: boolean, date?: number } = {},
  ): Promise<tl.RawUpdates> {
    const conv = await this.store.getConversation(this.sid, conversationId) ?? { id: conversationId, kind: 'direct' as const, title: conversationId }
    const projections: TlMessagePartRow[] = []
    for (const source of sources) projections.push(...(await this.store.ingest(this.session, conv, source)).projection)
    const date = options.date ?? sources[0]?.timestamp ?? unixNow()
    const isChannel = this.isTelegramChannel(conv)
    const updates: tl.TypeUpdate[] = []
    if (projections.length) {
      let pts = await this.reservePts(projections.length, date, conv) - projections.length
      for (const [index, part] of projections.entries()) {
        const randomId = options.randomIds?.[index]
        if (randomId) updates.push({ _: 'updateMessageID', id: part.tlMessageId, randomId })
        const message = await this.projectMessage(await this.projectedItem(part.tlMessageId, conversationId))
        updates.push(withReplyToTopId(newMessageUpdate(isChannel, message, ++pts), options.replyToTopId))
      }
    }
    const target = this.conversation(conversationId)
    const users = options.includePeerUser && target.kind === 'direct'
      ? uniqueById([this.makeSelfUser(), await this.getPeerUser(conversationId)])
      : [this.makeSelfUser()]
    return this.updates(options.resolveDisplayParent ? this.displayConv(target) : target, updates, date, users)
  }

  async withSendEchoes<T>(sent: readonly IMMessage<any>[], publish: () => Promise<T>): Promise<T> {
    const ids = sent.flatMap((m) => [m.id, ...(m.sourceIds ?? [])])
    this.options.sendEchoes?.bind(this.sid, ids, this.options.authKeyId)
    try { return await publish() } finally { this.options.sendEchoes?.release(this.sid, ids) }
  }

  withMessageIds(payload: tl.RawUpdates, randomIds: readonly Long[], replyToTopId?: number): tl.RawUpdates {
    let idx = 0
    const confirmed = new Set(payload.updates.flatMap((u) => u._ === 'updateMessageID' ? [u.randomId.toString()] : []))
    const updates: tl.TypeUpdate[] = []
    for (const update of payload.updates) {
      if (isNewMessageUpdate(update)) {
        const randomId = randomIds[idx++]
        if (randomId && !confirmed.has(randomId.toString())) updates.push({ _: 'updateMessageID', id: update.message.id, randomId })
      }
      updates.push(withReplyToTopId(update, replyToTopId))
    }
    // RPC 响应必须置 `seq=0`，避免平台回显先到达时客户端丢弃响应而无法完成 `updateMessageID` 对账。
    return { ...payload, updates, seq: 0 }
  }

  confirmForwardRandomIds(payload: tl.RawUpdates, randomIds: readonly Long[]): tl.RawUpdates {
    const count = payload.updates.filter(isNewMessageUpdate).length
    const confirmed = this.withMessageIds(payload, randomIds.slice(0, count))
    // 平台可能将多条转发合并为更少的消息；未配对的 `randomId` 标记为已取消。
    for (const randomId of randomIds.slice(count)) confirmed.updates.push({ _: 'updateMessageID', id: CANCELLED_MESSAGE_ID, randomId })
    return confirmed
  }

  belongsToDisplayPeer(messagePeerId: string, displayId: string): boolean {
    return messagePeerId === displayId || this.index.conversations.get(messagePeerId)?.parentId === displayId || this.conversation(displayId).parentId === messagePeerId
  }

  async findPeerProjection(displayId: string, tlMessageId: number): Promise<ProjectedMessage | undefined> {
    const exact = await this.store.findProjectedByTlId(this.sid, tlMessageId, displayId)
    if (exact) return exact
    for (const conv of this.index.conversations.values()) {
      if (conv.parentId !== displayId) continue
      const child = await this.store.findProjectedByTlId(this.sid, tlMessageId, conv.id)
      if (child) return child
    }
  }

  async findReadProjection(displayId: string, tlMessageId: number): Promise<ProjectedMessage | undefined> {
    return await this.findPeerProjection(displayId, tlMessageId) ?? this.store.findProjectedByTlId(this.sid, tlMessageId)
  }

  rememberUsername(peerId: string, username: string | undefined): void {
    if (!username) return
    const prev = this.index.usernameByPeer.get(peerId)
    if (prev) {
      const peers = this.index.peersByUsername.get(prev)
      peers?.delete(peerId)
      if (!peers?.size) this.index.peersByUsername.delete(prev)
    }
    const normalized = normalizeUsername(username)
    if (!normalized) { this.index.usernameByPeer.delete(peerId); return }
    this.index.usernameByPeer.set(peerId, normalized)
    let peers = this.index.peersByUsername.get(normalized)
    if (!peers) this.index.peersByUsername.set(normalized, peers = new Set())
    peers.add(peerId)
  }

  mentionedUserId(text: string, offset: number, length: number): string | undefined {
    if (offset < 0 || length <= 1 || offset + length > text.length || text[offset] !== '@') return
    const peers = this.index.peersByUsername.get(normalizeUsername(text.slice(offset + 1, offset + length)))
    return peers?.size === 1 ? peers.values().next().value : undefined
  }

  inputTextPart(text: string, entities?: tl.TypeMessageEntity[]): IMMessageInput['parts'][number] {
    const mapped: IMTextEntity[] = []
    for (const entity of entities ?? []) {
      const { offset, length, documentId, userId: rawUser } = entity as any
      if (offset < 0 || length <= 0 || offset + length > text.length) continue
      if (entity._ === 'messageEntityCustomEmoji') {
        const definition = this.reactions?.resolveCustomEmoji(Number(documentId))
        if (definition) mapped.push({ type: 'custom-emoji', offset, length, definition })
      } else if (entity._ === 'messageEntityMention') {
        const userId = this.mentionedUserId(text, offset, length)
        if (userId) mapped.push({ type: 'mention', offset, length, userId })
      } else if (entity._ === 'inputMessageEntityMentionName' || entity._ === 'messageEntityMentionName') {
        const userId = typeof rawUser === 'object' && rawUser ? this.tryResolveInputUser(rawUser) : rawUser !== undefined ? this.index.tlToUser.get(Number(rawUser)) : undefined
        if (userId) mapped.push({ type: 'mention', offset, length, userId })
      }
    }
    for (const r of plainUsernameMentions(text)) {
      if (mapped.some((e) => e.offset < r.offset + r.length && r.offset < e.offset + e.length)) continue
      const userId = this.mentionedUserId(text, r.offset, r.length)
      if (userId) mapped.push({ ...r, type: 'mention', userId })
    }
    mapped.sort((a, b) => a.offset - b.offset || a.length - b.length)
    return { type: 'text', text, entities: mapped.length ? mapped : undefined }
  }

  reactionRefreshCoolingDown(key: string): boolean {
    const failedAt = this.index.reactionRefreshFailures.get(key)
    if (failedAt === undefined) return false
    if (Date.now() - failedAt < REACTION_REFRESH_FAILURE_COOLDOWN_MS) return true
    this.index.reactionRefreshFailures.delete(key)
    return false
  }

  traceSlowMediaRpc(operation: string, stages: Record<string, number>): void {
    if ((stages.totalMs ?? 0) < 1_000) return
    const format = `slow media rpc profile operation=%s ${Object.keys(stages).map((k) => `${k}=%d`).join(' ')}`
    this.options.onTrace?.(format, operation, ...Object.values(stages).map(profileMs))
  }
}
