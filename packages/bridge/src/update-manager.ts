import { randomUUID } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import { RpcError, type ServerConnection, type ServerRpcContext } from '@mtproto-relay/mtproto'
import type { UpdateDelivery, UpdateStoreBackend } from '@mtproto-relay/update-store'
import Long from 'long'
import type { BlockedPeerStore } from './blocked-peers.js'
import type { CardThumbnailCache } from './card-thumbnail.js'
import type { LinkPreviewService } from './link-preview.js'
import { messageReplyNativeSequence } from './message-id.js'
import {
  ACCOUNT_UPDATE_SCOPE, isPlaceholderUser, toUser,
  type DeleteResult, type IngestResult, type MessageStore, type ProjectedMessage, type ReactionResult, type ReadResult,
} from './message-store.js'
import type { IMUserRow } from './models.js'
import { sessionFromRow, type PlatformLookup, type RecalledMessageMode } from './platform-service.js'
import type { CommittedPlatformEvent, PlatformEventDeliveryOptions, PlatformEventPublishResult } from './platform-subscriptions.js'
import {
  messageMentionsUser, serviceActionMembers, sessionNumericUserId, telegramReplyToMessageId,
  type IMConversation, type IMMessage, type IMPlatform, type IMReactionDefinition, type PlatformSession,
} from './platform.js'
import type { MessageProjectionPipeline } from './projection/pipeline.js'
import {
  buildMessageReactionsTl, makeAdminRights, makeDefaultBannedRights, projectMessagePart, referencedUserIds,
} from './projection/tl-message.js'
import { customReactionDocumentId } from './reaction-rpc.js'
import { ensureSessionContacts, isContactUser, SessionIndex } from './rpc/state.js'
import type { SendEchoes } from './send-echoes.js'
import type { IMSticker } from './sticker-provider.js'
import { makeUser } from './synthetic.js'
import { clampInt, KeyedQueue, unixNow } from './util/async.js'
import { hexToBytes } from './util/bytes.js'
import { peerTlSeed, stableId } from './util/ids.js'
import { formatError, updateFromJson, updateToJson } from './util/json.js'

const CHANNEL_POLL_TIMEOUT_SECONDS = 30
const PENDING_CHANNEL_POLL_TIMEOUT_SECONDS = 1
// updates.getDifference 附带的新频道消息条数上限，避免长期离线重连后全量解码日志导致内存溢出。
const CHANNEL_MIRROR_PAGE = 100
/** updates.getDifference 附带的频道级无 pts 状态更新（群已读、群提及已读）条数上限。 */
const CHANNEL_SYNC_PAGE = 500
/** updates.getDifference 附带的账号级无 pts 状态更新（静音、置顶、分组、草稿、未读标记等）条数上限。 */
const ACCOUNT_SYNC_PAGE = 500
/** 频道差量允许连续补齐的最大落后条数；超出时让客户端重建频道状态并按历史加载。 */
const CHANNEL_DIFFERENCE_MAX_PENDING = 1_000
const CLAIMED_DELIVERY_GRACE_SECONDS = 30
const PENDING_DELIVERY_WAIT_MS = 1_500

export interface MentionReadPublishResult {
  pts: number
  ptsCount: number
}

export interface UpdateManagerOptions {
  database: Database
  platforms: PlatformLookup
  store: MessageStore
  updateStore: UpdateStoreBackend
  sendUpdate: (authKeyId: Uint8Array, update: tl.TypeUpdates, excludeConnection?: ServerConnection) => number
  dcId?: number
  onTrace?: (format: string, ...args: unknown[]) => void
  projectSticker?: (session: PlatformSession, sticker: IMSticker) => tl.TypeMessageMedia | undefined
  blockedPeers?: BlockedPeerStore
  registerReactions?: (session: PlatformSession, message: IMMessage) => void
  messageProjection?: MessageProjectionPipeline
  recalledMessageMode?: RecalledMessageMode
  registerCustomEmoji?: (session: PlatformSession, conversationId: string, definition: IMReactionDefinition) => number | undefined
  sendEchoes?: SendEchoes
  linkPreviews?: LinkPreviewService
  onLinkPreviewReady?: (session: PlatformSession, conversation: IMConversation, message: IMMessage) => void
  cardThumbnails?: CardThumbnailCache
  sharedStates?: Map<string, SessionIndex>
}

type MessageCommit = Exclude<CommittedPlatformEvent, { event: { type: 'message-delete' | 'message-reactions' | 'read' | 'voice-call' } }>
type DeleteCommit = Extract<CommittedPlatformEvent, { event: { type: 'message-delete' } }>
type ReactionCommit = Extract<CommittedPlatformEvent, { event: { type: 'message-reactions' } }>
type ReadCommit = Extract<CommittedPlatformEvent, { event: { type: 'read' } }>
type SendOptions = Pick<PlatformEventDeliveryOptions, 'excludeAuthKeyId' | 'excludeConnection' | 'deliveredViaRpc'>
type DiffAcc = { newMessages: tl.TypeMessage[], otherUpdates: tl.TypeUpdate[], chats: Map<string, tl.TypeChat>, users: Map<string, tl.TypeUser> }

export class UpdateManager {
  private readonly _dcId: number
  private readonly _recalledMessageMode: RecalledMessageMode
  private readonly _pendingWaiters = new Map<string, Set<() => void>>()
  private readonly _deliveryOps = new KeyedQueue()
  private readonly _sharedStates: Map<string, SessionIndex>

  constructor(private readonly _opts: UpdateManagerOptions) {
    this._dcId = _opts.dcId ?? 1
    this._recalledMessageMode = _opts.recalledMessageMode ?? 'show'
    this._sharedStates = _opts.sharedStates ?? new Map()
  }

  private _sessionIndex(sid: string): SessionIndex {
    let index = this._sharedStates.get(sid)
    if (!index) {
      index = new SessionIndex()
      this._sharedStates.set(sid, index)
    }
    return index
  }

  /** 读取已缓存的联系人集合；未就绪或需要复查时只在后台刷新，绝不阻塞消息更新。 */
  private _cachedContacts(session: PlatformSession, checkPeerId?: string): ReadonlySet<string> | undefined {
    const index = this._sessionIndex(session.platformSessionId)
    const platform = this._opts.platforms.get(session.platformId)
    void ensureSessionContacts(platform, session, index, {
      checkPeerId, onTrace: this._opts.onTrace,
    })
    return index.contactsHydrated ? index.contactUserIds : undefined
  }

  /** 会话激活时预热通讯录，让实时更新从第一条消息起就能带上准确的联系人标记。 */
  async warmContacts(session: PlatformSession): Promise<void> {
    const index = this._sessionIndex(session.platformSessionId)
    const platform = this._opts.platforms.get(session.platformId)
    await ensureSessionContacts(platform, session, index, { onTrace: this._opts.onTrace })
  }

  private async _reconcileDifferenceUsers(
    sid: string,
    users: tl.TypeUser[],
    session?: PlatformSession,
  ): Promise<tl.TypeUser[]> {
    if (!users.length) return users
    const index = this._sessionIndex(sid)
    if (session) {
      this._cachedContacts(session)
    } else if (!index.contactsHydrated) {
      const [row] = await this._opts.database.get('mtproto_platform_session', { id: sid })
      if (row) {
        const platform = this._opts.platforms.get(row.platformId)
        if (platform?.getContacts) {
          void ensureSessionContacts(platform, sessionFromRow(row, ''), index, { onTrace: this._opts.onTrace })
        }
      }
    }
    if (!index.contactsHydrated) return users

    const candidates = users.filter((u): u is tl.RawUser => u._ === 'user' && !u.self && !u.min)
    if (!candidates.length) return users

    const byTlId = new Map<number, Pick<IMUserRow, 'platformUserId' | 'metadata'>>()
    const missingIds: number[] = []
    for (const user of candidates) {
      const platformUserId = index.tlToUser.get(user.id)
      const stored = platformUserId ? index.storedUsers.get(platformUserId) : undefined
      if (platformUserId) {
        byTlId.set(user.id, { platformUserId, metadata: stored?.metadata ?? {} })
      } else {
        missingIds.push(user.id)
      }
    }
    if (missingIds.length) {
      for (const row of await this._opts.database.get('mtproto_im_user', { id: { $in: missingIds } })) {
        byTlId.set(row.id, row)
      }
    }

    return users.map((user) => {
      if (user._ !== 'user' || user.self || user.min) return user
      const row = byTlId.get(user.id)
      if (!row) return user
      const contact = isContactUser(index.contactUserIds, { id: row.platformUserId, metadata: row.metadata })
      if (Boolean(user.contact) === contact && Boolean(user.mutualContact) === contact) return user
      if (contact) return { ...user, contact: true, mutualContact: true }
      const { contact: _c, mutualContact: _m, ...rest } = user
      return rest
    })
  }

  async publishPeerBlocked(session: PlatformSession, userId: number, blocked: boolean, changedAt: Date): Promise<void> {
    const { blockedPeers, store, registerReactions } = this._opts
    const sid = session.platformSessionId
    const blockedSet = await blockedPeers?.ensureLoaded(sid)
    const state = await store.getUpdateState(sid)
    const changedAtSec = Math.floor(changedAt.getTime() / 1000)
    await this.publishAccountUpdates(session, [
      { _: 'updatePeerBlocked', blocked: blocked || undefined, peerId: { _: 'peerUser', userId } },
    ], undefined, {
      date: Math.max(changedAtSec, state.date),
      eventKey: `${sid}:peer-blocked:${userId}:${changedAt.getTime()}:${blocked ? 1 : 0}:${randomUUID()}`,
    })
    if (!blocked || !blockedPeers || blockedPeers.mode === 'show') return

    const conversations = new Map<string, IMConversation>()
    const groups = new Map<string, { conversation: IMConversation, deleted: number[], reactions: Array<{ message: IMMessage, ids: number[] }> }>()
    for (const projected of await this._blockedCandidates(session, userId, blockedSet!, blockedPeers.mode)) {
      const hidden = await blockedPeers.hidesMessage(sid, projected.source, store)
      const visible = hidden ? projected.source : blockedPeers.filterMessageReactions(sid, projected.source)
      if (!hidden && visible === projected.source) continue
      const convId = projected.source.conversationId
      let conversation = conversations.get(convId)
      if (!conversation) {
        const raw = await store.getConversation(sid, convId) ?? { id: convId, kind: 'direct' as const, title: convId }
        conversations.set(convId, conversation = await this._displayConversation(sid, raw))
      }
      const key = `${conversation.kind === 'direct' ? 'direct' : 'channel'}:${conversation.id}`
      const group = groups.get(key) ?? { conversation, deleted: [], reactions: [] }
      const ids = projected.parts.map((part) => part.tlMessageId)
      if (hidden) group.deleted.push(...ids)
      else group.reactions.push({ message: visible, ids })
      groups.set(key, group)
    }

    for (const [scope, group] of groups) {
      const deleted = [...new Set(group.deleted)].sort((a, b) => a - b)
      const channelId = channelIdFor(sid, group.conversation)
      const eventKey = `${sid}:block-delete:${userId}:${changedAt.getTime()}:${scope}`
      const delivery = await store.prepareUpdateDelivery(eventKey, sid, deleted.length, changedAtSec, channelId)
      const peer = conversationPeer(sid, group.conversation, (await this._directPeerRow(session, group.conversation))?.id)
      const updates: tl.TypeUpdate[] = deleted.length ? [deleteUpdate(channelId, deleted, delivery.pts, delivery.ptsCount)] : []
      for (const item of group.reactions) {
        registerReactions?.(session, item.message)
        const reactions = makeMessageReactions(item.message, sid)
        for (const msgId of item.ids) updates.push({ _: 'updateMessageReactions', peer, msgId, reactions })
      }
      await this._commitDelivery(sid, eventKey, this._makePayload(sid, delivery, group.conversation, updates))
    }
  }

  publishDraft(session: PlatformSession, update: tl.RawUpdateDraftMessage, excludeAuthKeyId?: string): Promise<void> {
    return this.publishAccountUpdates(session, [update], excludeAuthKeyId)
  }

  publishNotification(session: PlatformSession, updates: tl.RawUpdateNotifySettings[], excludeAuthKeyId?: string): Promise<void> {
    return this.publishAccountUpdates(session, updates, excludeAuthKeyId)
  }

  async publishAccountUpdates(
    session: PlatformSession,
    updates: tl.TypeUpdate[],
    excludeAuthKeyId?: string,
    options: { date?: number, eventKey?: string, deliveredViaRpc?: boolean, users?: tl.TypeUser[], chats?: tl.TypeChat[] } = {},
  ): Promise<void> {
    if (!updates.length) return
    const sid = session.platformSessionId
    const eventKey = options.eventKey ?? `${sid}:acct:${randomUUID()}`
    const delivery = await this._opts.store.prepareUpdateDelivery(eventKey, sid, 0, options.date ?? unixNow())
    const payload: tl.RawUpdates = {
      _: 'updates',
      updates,
      users: options.users ?? [],
      chats: options.chats ?? [],
      date: delivery.date,
      seq: delivery.seq,
    }
    await this._commitDelivery(sid, eventKey, payload, {
      excludeAuthKeyId,
      deliveredViaRpc: options.deliveredViaRpc,
    })
  }

  async publishFolderPeers(
    session: PlatformSession,
    folderPeers: tl.RawFolderPeer[],
    ptsCount: number,
    options: { excludeAuthKeyId?: string, deliveredViaRpc?: boolean, date?: number, users?: tl.TypeUser[], chats?: tl.TypeChat[] } = {},
  ): Promise<tl.RawUpdates> {
    const sid = session.platformSessionId
    const date = options.date ?? unixNow()
    if (ptsCount <= 0) {
      const state = await this._opts.store.getUpdateState(sid)
      return {
        _: 'updates',
        users: options.users ?? [],
        chats: options.chats ?? [],
        date,
        seq: state.seq,
        updates: [{ _: 'updateFolderPeers', folderPeers, pts: state.pts, ptsCount: 0 }],
      }
    }
    const eventKey = `${sid}:folder-peers:${randomUUID()}`
    const delivery = await this._opts.store.prepareUpdateDelivery(eventKey, sid, ptsCount, date)
    const payload: tl.RawUpdates = {
      _: 'updates',
      users: options.users ?? [],
      chats: options.chats ?? [],
      date: delivery.date,
      seq: delivery.seq,
      updates: [{ _: 'updateFolderPeers', folderPeers, pts: delivery.pts, ptsCount: delivery.ptsCount }],
    }
    await this._commitDelivery(sid, eventKey, payload, {
      excludeAuthKeyId: options.excludeAuthKeyId,
      deliveredViaRpc: options.deliveredViaRpc,
    })
    return payload
  }

  async publishMentionRead(
    session: PlatformSession,
    conversation: IMConversation,
    tlMessageIds: readonly number[],
    topMsgId: number | undefined,
    excludeConnection?: ServerConnection,
  ): Promise<MentionReadPublishResult> {
    const sid = session.platformSessionId
    const { store } = this._opts
    const ids = [...new Set(tlMessageIds)].filter((id) => Number.isSafeInteger(id) && id > 0).sort((a, b) => a - b)
    if (!ids.length) return { pts: (await store.getUpdateState(sid)).pts, ptsCount: 0 }

    const channelId = channelIdFor(sid, conversation)
    const eventKey = [sid, 'mention-read', updateScope(channelId), topMsgId ?? 0, ...ids].join(':')
    // updateChannelReadMessagesContents 不带频道 pts；递增频道 pts 会在下一条频道消息前制造空洞。
    const delivery = await store.prepareUpdateDelivery(eventKey, sid, channelId === undefined ? ids.length : 0, unixNow(), channelId)
    const update: tl.TypeUpdate = channelId === undefined
      ? { _: 'updateReadMessagesContents', messages: ids, pts: delivery.pts, ptsCount: delivery.ptsCount }
      : { _: 'updateChannelReadMessagesContents', channelId, topMsgId, messages: ids }
    // 发起端连接已通过 RPC 返回值确认，离线设备后续可通过 getDifference / getChannelDifference 补齐。
    await this._commitDelivery(sid, eventKey, this._makePayload(sid, delivery, conversation, [update], [], Boolean(topMsgId)), {
      excludeConnection, deliveredViaRpc: true,
    })
    return channelId === undefined
      ? { pts: delivery.pts, ptsCount: delivery.ptsCount }
      : { pts: (await store.getUpdateState(sid)).pts, ptsCount: 0 }
  }

  /** 发送瞬态通话状态更新，不写入 update 日志。 */
  publishPhoneCall(session: PlatformSession, update: tl.RawUpdatePhoneCall, excludeAuthKeyId?: string): Promise<number> {
    return this._publishShort(session, update, excludeAuthKeyId)
  }

  /** 发送瞬态通话信令更新，不写入 update 日志。 */
  publishPhoneSignaling(session: PlatformSession, update: tl.RawUpdatePhoneCallSignalingData, excludeAuthKeyId?: string): Promise<number> {
    return this._publishShort(session, update, excludeAuthKeyId)
  }

  async replayPhoneCall(session: PlatformSession, update: tl.RawUpdatePhoneCall, authKeyId: string): Promise<number> {
    const [binding] = await this._opts.database.get('mtproto_auth_binding', { authKeyId, platformSessionId: session.platformSessionId })
    return binding ? this._opts.sendUpdate(hexBytes(authKeyId), { _: 'updateShort', update, date: unixNow() }) : 0
  }

  async publish(
    session: PlatformSession,
    committed: CommittedPlatformEvent,
    options: PlatformEventDeliveryOptions = {},
  ): Promise<PlatformEventPublishResult> {
    this._opts.onTrace?.('update publish start platform=%s session=%s %s',
      session.platformId, session.platformSessionId, committedEventSummary(committed))
    if (committed.event.type === 'voice-call') return
    // 未写入 payload 的预留记录会卡死整个作用域的 difference 游标，发布异常时必须释放。
    const eventKey = platformEventUpdateKey(session, committed)
    try {
      if (committed.event.type === 'message-delete') return await this._publishDelete(session, committed as DeleteCommit, options)
      if (committed.event.type === 'message-reactions') return void await this._publishReactions(session, committed as ReactionCommit)
      if (committed.event.type === 'read') return void await this._publishRead(session, committed as ReadCommit, options)
      // 平台对自己刚发出消息的回显：按平台消息 id 精确屏蔽发送端 auth key，避免与 RPC 回包重复合并。
      const echo = !options.excludeAuthKeyId ? this._opts.sendEchoes?.excludeFor(session, committed.event.message) : undefined
      return await this._publishMessage(session, committed as MessageCommit, echo ? { ...options, excludeAuthKeyId: echo } : options)
    } catch (error) {
      if (eventKey) await this._releaseAbandonedDelivery(eventKey, session)
      throw error
    }
  }

  requestRecovery(rpc: Pick<ServerRpcContext, 'connection' | 'sendUpdate' | 'afterResponse'>): void {
    const send = () => { if (!rpc.connection.closed) rpc.sendUpdate({ _: 'updatesTooLong' }) }
    // 必须在当前 RPC 响应发出后再推送 updatesTooLong，避免抢在响应前到达。
    if (rpc.afterResponse) rpc.afterResponse(send)
    else send()
  }

  async getState(platformSessionId: string): Promise<tl.updates.RawState> {
    const state = await this._opts.store.getUpdateState(platformSessionId)
    return { _: 'updates.state', pts: state.pts, qts: state.qts, date: state.date, seq: state.seq, unreadCount: 0 }
  }

  async getDifference(sid: string, request: tl.updates.RawGetDifferenceRequest, session?: PlatformSession): Promise<tl.updates.TypeDifference> {
    const { store, updateStore } = this._opts
    const state = await this.getState(sid)
    const loadAccount = async () => this._withoutAbandoned(await updateStore.getAfter(sid, ACCOUNT_UPDATE_SCOPE, request.pts, 101))
    let deliveries = await loadAccount()
    if (deliveries.length && !deliveries[0].payload) {
      await this._awaitPendingDelivery(deliveries[0].eventKey)
      deliveries = await loadAccount()
    }
    const channelScopes = await updateStore.getChangedChannelScopes(sid, request.date)
    const { reads, discussionReads, mentionReads, syncChats } = collectPtslessChannelUpdates(
      await updateStore.getPtslessChannelUpdatesSince(sid, request.date, CHANNEL_SYNC_PAGE),
    )
    const accountSync = collectPtslessAccountUpdates(
      await updateStore.getPtslessAccountUpdatesSince(sid, request.date, ACCOUNT_SYNC_PAGE),
    )
    const hasChannelSync = reads.size > 0 || discussionReads.size > 0 || mentionReads.size > 0
    const hasAccountSync = accountSync.updates.length > 0
    if (!deliveries.length && !channelScopes.length && !hasChannelSync && !hasAccountSync && request.pts === state.pts) {
      return { _: 'updates.differenceEmpty', date: state.date, seq: state.seq }
    }

    const { page } = takeReadyPage(deliveries, clampInt(request.ptsLimit ?? request.ptsTotalLimit, 100, 1, 100))
    const acc = newDiffAcc()
    for (const delivery of page) collectDelivery(acc, delivery, 'account')

    const changed = new Map<number, number>()
    for (const scope of channelScopes) {
      const id = channelScopeId(scope.scope)
      if (id !== undefined) changed.set(id, Math.max(changed.get(id) ?? 0, scope.pts))
    }
    // 随响应附带一页频道消息（未覆盖到的变更频道各补最新一条），避免客户端在会话尚未加载时挂起 updateChannelTooLong。
    if (channelScopes.length) {
      const mirrored = new Set<string>()
      for (const delivery of (await updateStore.getSince(sid, request.date, CHANNEL_MIRROR_PAGE)).filter((d) => d.scope.startsWith('channel:'))) {
        if (!delivery.payload || delivery.ptsCount <= 0) continue
        mirrored.add(delivery.scope)
        collectDelivery(acc, delivery, 'mirror')
      }
      for (const scope of channelScopes) {
        if (mirrored.has(scope.scope)) continue
        const [delivery] = await updateStore.getAfter(sid, scope.scope, Math.max(0, scope.pts - 1), 1)
        if (delivery?.payload) collectDelivery(acc, delivery, 'mirror')
      }
    }
    if (hasChannelSync) {
      const stale = new Set([...reads].filter(([id, u]) => (changed.get(id) ?? 0) > u.pts).map(([id]) => id))
      const unreadByChannel = new Map<number, number>()
      if (stale.size) {
        for (const row of await store.listConversationUnreads(sid)) {
          const id = stableId(peerTlSeed(sid, row.platformConversationId))
          if (stale.has(id)) unreadByChannel.set(id, row.unreadCount)
        }
      }
      for (const [channelId, update] of reads) {
        const latestPts = changed.get(channelId)
        acc.otherUpdates.push(latestPts !== undefined && latestPts > update.pts
          ? { ...update, pts: latestPts, stillUnreadCount: unreadByChannel.get(channelId) ?? update.stillUnreadCount }
          : update)
      }
      for (const update of discussionReads.values()) acc.otherUpdates.push(update)
      for (const bucket of mentionReads.values()) {
        const messages = [...bucket.messages].sort((a, b) => a - b)
        if (messages.length) acc.otherUpdates.push({ _: 'updateChannelReadMessagesContents', channelId: bucket.channelId, ...(bucket.topMsgId !== undefined ? { topMsgId: bucket.topMsgId } : {}), messages })
      }
      for (const [key, chat] of syncChats) if (!acc.chats.has(key)) acc.chats.set(key, chat)
    }
    if (hasAccountSync) {
      acc.otherUpdates.push(...accountSync.updates)
      for (const [key, chat] of accountSync.chats) if (!acc.chats.has(key)) acc.chats.set(key, chat)
      for (const [key, user] of accountSync.users) if (!acc.users.has(key)) acc.users.set(key, user)
    }
    for (const [channelId, pts] of changed) acc.otherUpdates.push({ _: 'updateChannelTooLong', channelId, pts })
    for (const delivery of page) await updateStore.markPublished(delivery.eventKey)

    const users = await this._reconcileDifferenceUsers(sid, [...acc.users.values()], session)
    const diff = { newMessages: acc.newMessages, newEncryptedMessages: [], otherUpdates: acc.otherUpdates, chats: [...acc.chats.values()], users }
    if (!page.length && deliveries.length) {
      return { _: 'updates.differenceSlice', ...diff, intermediateState: { _: 'updates.state', pts: request.pts, qts: request.qts, date: request.date, seq: Math.max(0, deliveries[0].seq - 1), unreadCount: 0 } }
    }
    if (page.length < deliveries.length) {
      const last = page.at(-1)!
      return { _: 'updates.differenceSlice', ...diff, intermediateState: { _: 'updates.state', pts: last.pts, qts: state.qts, date: last.date, seq: last.seq, unreadCount: 0 } }
    }
    return { _: 'updates.difference', ...diff, state }
  }

  async getChannelDifference(
    sid: string,
    request: tl.updates.RawGetChannelDifferenceRequest,
    buildTooLong?: (channelId: number, latestPts: number) => Promise<tl.updates.RawChannelDifferenceTooLong | undefined>,
    session?: PlatformSession,
  ): Promise<tl.updates.TypeChannelDifference> {
    if (request.channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
    const { store, updateStore, onTrace } = this._opts
    const { channelId } = request.channel
    const state = await store.getChannelUpdateState(sid, channelId)
    const deliveries = await this._withoutAbandoned(await updateStore.getAfter(sid, updateScope(channelId), request.pts, 101))
    const reason = channelResetReason(request.pts, state.pts, deliveries)
    if (reason) {
      const reset = await buildTooLong?.(channelId, state.pts)
      onTrace?.(`channel difference ${reset ? 'reset' : 'gap without reset'} channel=%d pts=%d latestPts=%d reason=%s`, channelId, request.pts, state.pts, reason)
      if (reset) return reset
      // 需要重置却构造不出 TooLong（例如进程刚重启、内存索引还没登记该频道）时，绝不能返回带最新 pts 的
      // empty：客户端会把本地频道 pts 直接跳到 state.pts 并静默跳过整段错过的消息（表现为「只有点开会话
      // 才拉到新消息」）。保持客户端游标原地、让它短轮询重试，直到能给出真实的 reset 或补齐。
      // `backlog` 例外：日志连续可补，逐页灌下去仍然正确（只是慢）；未提供 buildTooLong 的调用方保留旧行为。
      if (buildTooLong && reason !== 'backlog') {
        return { _: 'updates.channelDifferenceEmpty', final: true, pts: request.pts, timeout: PENDING_CHANNEL_POLL_TIMEOUT_SECONDS }
      }
    }
    if (!deliveries.length) return { _: 'updates.channelDifferenceEmpty', final: true, pts: state.pts, timeout: CHANNEL_POLL_TIMEOUT_SECONDS }
    const { firstIncomplete, ready, page } = takeReadyPage(deliveries, clampInt(request.limit, 100, 1, 100))
    // final=false 会触发客户端立刻重试；返回 final=true 配合短 timeout 等待 payload 写完。
    if (!page.length) return { _: 'updates.channelDifferenceEmpty', final: true, pts: request.pts, timeout: PENDING_CHANNEL_POLL_TIMEOUT_SECONDS }
    const acc = newDiffAcc()
    for (const delivery of page) {
      collectDelivery(acc, delivery, 'channel')
      await updateStore.markPublished(delivery.eventKey)
    }
    const users = await this._reconcileDifferenceUsers(sid, [...acc.users.values()], session)
    return {
      _: 'updates.channelDifference', final: page.length === ready.length, pts: page.at(-1)?.pts ?? state.pts,
      timeout: firstIncomplete < 0 ? CHANNEL_POLL_TIMEOUT_SECONDS : PENDING_CHANNEL_POLL_TIMEOUT_SECONDS,
      newMessages: acc.newMessages, otherUpdates: acc.otherUpdates, chats: [...acc.chats.values()], users,
    }
  }

  private async _publishReactions(session: PlatformSession, committed: ReactionCommit): Promise<void> {
    const { event, result } = committed
    const { blockedPeers, platforms, store, updateStore, registerReactions } = this._opts
    const sid = session.platformSessionId
    await blockedPeers?.ensureLoaded(sid)
    if (await blockedPeers?.hidesMessage(sid, result.message, store)) return
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await updateStore.get(eventKey)
    if (!delivery && !result.changed) return
    const { conversation, channelId } = await this._resolveScope(sid, event.conversation)
    delivery ??= await store.prepareUpdateDelivery(eventKey, sid, 0, event.timestamp, channelId)
    if (delivery.published) return

    const visible = blockedPeers?.filterMessageReactions(sid, result.message) ?? result.message
    registerReactions?.(session, visible)
    const contactUserIds = this._cachedContacts(session)
    const actors = await this._hydrateUsers(session, reactionActorEntries(visible), 'reaction actor', [], true, contactUserIds)
    const reactions = makeMessageReactions(visible, sid, (id) => actors.ids.get(id), platforms.require(session.platformId).capabilities.reactions?.actorList === true, session.userId)
    const peer = conversationPeer(sid, conversation, (await this._directPeerRow(session, conversation))?.id)
    const updates = result.tlMessageIds.map((msgId): tl.RawUpdateMessageReactions => ({ _: 'updateMessageReactions', peer, msgId, reactions }))
    await this._commitDelivery(sid, eventKey, this._makePayload(sid, delivery, conversation, updates, actors.users))
  }

  private async _publishRead(session: PlatformSession, committed: ReadCommit, options: PlatformEventDeliveryOptions): Promise<void> {
    const { result } = committed
    const sid = session.platformSessionId
    const { conversation, channelId } = await this._resolveScope(sid, result.conversation)
    const topicId = await this._topicId(sid, result.conversation)
    const eventKey = platformEventUpdateKey(session, committed)!
    // updateReadChannelInbox / updateReadChannelDiscussionInbox 不进入频道 pts 队列；递增频道 pts 会在后续消息前制造空洞。
    const delivery = await this._opts.updateStore.get(eventKey)
      ?? await this._opts.store.prepareUpdateDelivery(eventKey, sid, channelId === undefined ? 1 : 0, unixNow(), channelId)
    if (!delivery.published) {
      let update: tl.TypeUpdate
      if (channelId !== undefined && topicId !== undefined) {
        update = { _: 'updateReadChannelDiscussionInbox', channelId, topMsgId: topicId, readMaxId: result.tlMessageId }
      } else if (channelId !== undefined) {
        update = { _: 'updateReadChannelInbox', channelId, maxId: result.tlMessageId, stillUnreadCount: result.unreadCount, pts: delivery.pts }
      } else {
        const peerRow = await this._directPeerRow(session, conversation)
        if (!peerRow) return
        update = { _: 'updateReadHistoryInbox', peer: { _: 'peerUser', userId: peerRow.id }, maxId: result.tlMessageId, stillUnreadCount: result.unreadCount, pts: delivery.pts, ptsCount: delivery.ptsCount }
      }
      await this._commitDelivery(sid, eventKey, this._makePayload(sid, delivery, conversation, [update], [], topicId !== undefined), options)
    }
    if (result.clearedMentionTlIds?.length) {
      await this.publishMentionRead(session, conversation, result.clearedMentionTlIds, topicId, options.excludeConnection)
    }
  }

  private async _publishMessage(session: PlatformSession, committed: MessageCommit, options: PlatformEventDeliveryOptions): Promise<PlatformEventPublishResult> {
    const { event, result } = committed
    const {
      blockedPeers, platforms, store, updateStore, onTrace, registerReactions,
      messageProjection, projectSticker, cardThumbnails, linkPreviews, onLinkPreviewReady,
    } = this._opts
    const sid = session.platformSessionId
    await blockedPeers?.ensureLoaded(sid)
    if (await blockedPeers?.hidesMessage(sid, event.message, store)) {
      onTrace?.('update publish skipped session=%s message=%s reason=blocked-content', sid, event.message.id)
      return
    }
    const visible = blockedPeers?.filterMessageReactions(sid, event.message) ?? event.message
    registerReactions?.(session, visible)
    const isEdit = event.type === 'message-edit'
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await updateStore.get(eventKey)
    // 实时消息与历史并发入库时可能显示未变更，仍需生成 update；仅未变更的编辑可直接跳过。
    if (!delivery && isEdit && !result.created && !result.changed && !options.forceDelivery) {
      onTrace?.('update publish skipped eventKey=%s reason=unchanged-message', eventKey)
      return
    }
    const { conversation, channelId } = await this._resolveScope(sid, event.conversation)
    delivery ??= await store.prepareUpdateDelivery(eventKey, sid, result.projection.length + result.removedTlMessageIds.length, event.message.timestamp, channelId)
    if (delivery.published) {
      onTrace?.('update publish skipped eventKey=%s reason=already-published', eventKey)
      const payload = delivery.payload ? updateFromJson(delivery.payload) : undefined
      return payload && (options.messageRandomIds?.length || options.messageReplyToTopId)
        ? withSendReconciliation(payload, options.messageRandomIds, options.messageReplyToTopId)
        : payload
    }
    onTrace?.('update delivery prepared eventKey=%s pts=%d ptsCount=%d seq=%d projection=%d created=%s changed=%s',
      eventKey, delivery.pts, delivery.ptsCount, delivery.seq, result.projection.length, result.created, result.changed)

    const topicId = await this._topicId(sid, event.conversation)
    const platform = platforms.require(session.platformId)
    const selfRow = await this._resolveSelfRow(session, platform)
    const senderRow = event.message.senderId === session.userId ? selfRow : await store.upsertUser(
      session,
      event.message.sender ?? await platform.getUser?.(session, event.message.senderId) ?? { id: event.message.senderId, firstName: event.message.senderId },
    )
    const directPeerRow = await this._directPeerRow(session, conversation)
    const contactUserIds = this._cachedContacts(session, directContactPeerId(session, conversation))
    const userIds = new Map([selfRow, senderRow, ...(directPeerRow ? [directPeerRow] : [])].map((row) => [row.platformUserId, row.id]))
    const referenced = await this._hydrateUsers(session, [
      ...reactionActorEntries(visible),
      ...serviceActionMembers(visible.content.serviceAction).map((m) => ({ id: m.id, fallbackName: m.name })),
      ...mentionEntries(visible),
    ], 'referenced user', userIds.keys(), false, contactUserIds)
    for (const [id, tlId] of referenced.ids) userIds.set(id, tlId)

    let pts = delivery.pts - delivery.ptsCount
    const addedIds = new Set(result.addedTlMessageIds)
    const targetPeer = directPeerRow ? { _: 'peerUser' as const, userId: directPeerRow.id } : { _: 'peerChannel' as const, channelId: channelId! }
    const target = { conversation, peer: targetPeer, title: conversation.title }
    const updates: tl.TypeUpdate[] = []
    const projectionChats: tl.TypeChat[] = []
    for (const part of result.projection) {
      const projected = await store.findProjectedByTlId(sid, part.tlMessageId, event.conversation.id)
      if (!projected) {
        onTrace?.('update projection missing eventKey=%s conversation=%s tlMessageId=%d ordinal=%d',
          eventKey, event.conversation.id, part.tlMessageId, part.ordinal)
        continue
      }
      const { replied, nativeReplyTo } = await this._resolveReplyTarget(session, platform, event.conversation, projected.source)
      const mentioned = channelId !== undefined && part.ordinal === 0 && projected.source.outgoing !== true
        && (messageMentionsUser(projected.source, session.userId, sessionNumericUserId(session)) || replied?.source.outgoing === true)
      if (part.ordinal === 0) await store.setMessageMentioned(sid, event.conversation.id, part.tlMessageId, mentioned, true)
      const rendered = await projectMessagePart({
        pipeline: messageProjection, mode: 'update', platform, session, target, source: projected.source,
        tlMessageId: part.tlMessageId, ordinal: part.ordinal, storedMessageId: part.messageId, dcId: this._dcId,
        conversation, peerId: directPeerRow ? targetPeer : undefined,
        fromId: (source) => ({ _: 'peerUser', userId: source.outgoing ? selfRow.id : senderRow.id }),
        groupedId: part.groupedId ?? undefined, topicId,
        media: projected.media.find((item) => item.id === part.mediaId), mediaRows: projected.media,
        prepareSource: async (source) => {
          const missing = [...referencedUserIds(source)].filter((id) => !userIds.has(id))
          if (missing.length) for (const row of await store.readUsers(session.platformId, missing)) userIds.set(row.platformUserId, row.id)
        },
        userId: (id) => requiredUserId(userIds, id),
        serviceUserId: (id) => userIds.get(id),
        customEmojiId: (def) => this._opts.registerCustomEmoji?.(session, projected.source.conversationId, def) ?? customReactionDocumentId(sid, def),
        makeStickerMedia: projectSticker ? (sticker) => projectSticker(session, sticker) : undefined,
        makeThumbnail: cardThumbnails, linkPreviews,
        onLinkPreviewReady: onLinkPreviewReady ? (source) => onLinkPreviewReady(session, event.conversation, source as IMMessage) : undefined,
        reactions: (source) => makeMessageReactions(
          blockedPeers?.filterMessageReactions(sid, source as IMMessage) ?? source as IMMessage,
          sid, (id) => userIds.get(id), platform.capabilities.reactions?.actorList === true, session.userId,
        ),
        replyToTlId: replied?.parts[0]?.tlMessageId ?? nativeReplyTo,
        mentioned, unreadMention: mentioned,
        recalled: (source) => source.recalled,
        recalledVisible: (source) => source.recalled && this._recalledMessageMode === 'show',
      })
      projectionChats.push(...rendered.chats)
      updates.push({
        _: isEdit && !addedIds.has(part.tlMessageId)
          ? channelId !== undefined ? 'updateEditChannelMessage' : 'updateEditMessage'
          : channelId !== undefined ? 'updateNewChannelMessage' : 'updateNewMessage',
        message: rendered.message, pts: ++pts, ptsCount: 1,
      } as tl.TypeUpdate)
    }
    if (isEdit && result.removedTlMessageIds.length) {
      updates.push(deleteUpdate(channelId, result.removedTlMessageIds, delivery.pts, result.removedTlMessageIds.length))
    }
    if (!updates.length) {
      await this._releaseAbandonedDelivery(eventKey, session)
      onTrace?.('update publish skipped eventKey=%s reason=no-projected-updates', eventKey)
      return
    }

    const baseUsers: tl.RawUser[] = [this._makeUser(selfRow, session, true, contactUserIds)]
    if (senderRow.id !== selfRow.id) baseUsers.push(this._makeUser(senderRow, session, false, contactUserIds))
    if (directPeerRow && directPeerRow.id !== selfRow.id && directPeerRow.id !== senderRow.id) {
      baseUsers.push(this._makeUser(directPeerRow, session, false, contactUserIds))
    }
    const payload = this._makePayload(sid, delivery, conversation, updates, uniqueUpdateUsers([...baseUsers, ...referenced.users]), topicId !== undefined, projectionChats)
    const delivered = options.messageRandomIds?.length || options.messageReplyToTopId
      ? withSendReconciliation(payload, options.messageRandomIds, options.messageReplyToTopId)
      : payload
    const published = await this._commitDelivery(sid, eventKey, payload, options, delivered)
    onTrace?.(published ? 'update published eventKey=%s session=%s' : 'update pending eventKey=%s session=%s reason=no-live-auth-connection', eventKey, sid)
    return delivered
  }

  private async _publishDelete(session: PlatformSession, committed: DeleteCommit, options: PlatformEventDeliveryOptions): Promise<PlatformEventPublishResult> {
    const { event, result } = committed
    const sid = session.platformSessionId
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await this._opts.updateStore.get(eventKey)
    if ((!delivery && !result.changed) || !result.tlMessageIds.length) return
    const { conversation, channelId } = await this._resolveScope(sid, event.conversation)
    delivery ??= await this._opts.store.prepareUpdateDelivery(eventKey, sid, result.tlMessageIds.length, event.timestamp, channelId)
    if (delivery.published) return delivery.payload ? updateFromJson(delivery.payload) : undefined
    const payload = this._makePayload(sid, delivery, conversation, [deleteUpdate(channelId, result.tlMessageIds, delivery.pts, delivery.ptsCount)], [], Boolean(event.conversation.parentId))
    await this._commitDelivery(sid, eventKey, payload, options)
    return payload
  }

  private async _blockedCandidates(session: PlatformSession, userId: number, blocked: ReadonlySet<string>, mode: 'hide-user' | 'hide-related'): Promise<ProjectedMessage[]> {
    const { database, store } = this._opts
    const sid = session.platformSessionId
    if (mode === 'hide-related') return store.listProjectedMessages(sid)
    const blockedUsers = blocked.size ? await store.readUsers(session.platformId, [...blocked]) : []
    const senderUserIds = [...new Set([userId, ...blockedUsers.map((row) => row.id)])]
    const sent = await database.get('mtproto_im_message', { platformSessionId: sid, deleted: false, senderUserId: { $in: senderUserIds } }, ['id'])
    const candidateIds = new Set(sent.map((row) => row.id))
    if (blocked.size) {
      for (const row of await database.get('mtproto_im_message_reaction', {}, ['messageId', 'recentActors'])) {
        if (row.recentActors.some((actor) => typeof actor.userId === 'string' && blocked.has(actor.userId))) candidateIds.add(row.messageId)
      }
    }
    const ids = [...candidateIds]
    const projected: ProjectedMessage[] = []
    for (let i = 0; i < ids.length; i += 500) projected.push(...await store.readProjectedByMessageIds(sid, ids.slice(i, i + 500)))
    return projected
  }

  private async _resolveSelfRow(session: PlatformSession, platform: IMPlatform): Promise<IMUserRow> {
    const stored = await this._opts.store.getUser(session.platformId, session.userId)
    if (stored && !isPlaceholderUser(toUser(stored))) return stored
    const profile = await platform.getUser?.(session, session.userId) ?? {
      id: session.userId, firstName: String(session.metadata.firstName ?? 'Bridge'),
      lastName: session.metadata.lastName as string | undefined, username: session.metadata.username as string | undefined,
      metadata: session.metadata,
    }
    return this._opts.store.upsertUser(session, profile)
  }

  private async _resolveScope(sid: string, raw: IMConversation) {
    const conversation = await this._displayConversation(sid, raw)
    return { conversation, channelId: channelIdFor(sid, conversation) }
  }

  private _topicId(sid: string, conversation: IMConversation): Promise<number | undefined> {
    return conversation.kind === 'channel' && conversation.parentId
      ? this._opts.store.getOldestTlMessageId(sid, conversation.id)
      : Promise.resolve(undefined)
  }

  private async _displayConversation(sid: string, conversation: IMConversation): Promise<IMConversation> {
    if (conversation.kind !== 'channel' || !conversation.parentId) return conversation
    return await this._opts.store.getConversation(sid, conversation.parentId)
      ?? { id: conversation.parentId, kind: 'channel', title: conversation.parentId }
  }

  private async _directPeerRow(session: PlatformSession, conversation: IMConversation): Promise<IMUserRow | undefined> {
    if (conversation.kind !== 'direct') return
    const { store, platforms } = this._opts
    if (conversation.id === session.userId) return this._resolveSelfRow(session, platforms.require(session.platformId))
    return await store.getUser(session.platformId, conversation.id) ?? await store.upsertUser(
      session,
      conversation.metadata?.bridgeOwned === true
        ? { id: conversation.id, firstName: conversation.title }
        : await platforms.require(session.platformId).getUser?.(session, conversation.id) ?? { id: conversation.id, firstName: conversation.title },
    )
  }

  private async _hydrateUsers(
    session: PlatformSession, entries: Iterable<{ id: string, fallbackName?: string }>,
    label: string, covered: Iterable<string> = [], includeSelf = false, contactUserIds?: ReadonlySet<string>,
  ): Promise<{ ids: Map<string, number>, users: tl.RawUser[] }> {
    const known = new Set(covered)
    const missing = new Map<string, string>()
    for (const { id, fallbackName } of entries) {
      if (id && (includeSelf || id !== session.userId) && !known.has(id) && !missing.has(id)) missing.set(id, fallbackName ?? id)
    }
    if (!missing.size) return { ids: new Map(), users: [] }
    const { platforms, store, onTrace } = this._opts
    const platform = platforms.require(session.platformId)
    const profiles = await Promise.all([...missing].map(async ([id, firstName]) => {
      try {
        const profile = await platform.getUser?.(session, id)
        if (profile) return profile
      } catch (error) {
        onTrace?.('%s profile lookup failed platform=%s session=%s user=%s error=%s', label, session.platformId, session.platformSessionId, id, formatError(error))
      }
      const stored = await store.getUser(session.platformId, id)
      return stored ? toUser(stored) : { id, firstName }
    }))
    const rows = await store.upsertUsers(session, profiles)
    return {
      ids: new Map(rows.map((row) => [row.platformUserId, row.id])),
      users: rows.map((row) => this._makeUser(row, session, includeSelf && row.platformUserId === session.userId, contactUserIds)),
    }
  }

  private async _resolveReplyTarget(session: PlatformSession, platform: IMPlatform, conversation: IMConversation, source: IMMessage) {
    const { store, onTrace } = this._opts
    const sid = session.platformSessionId
    const nativeSeq = messageReplyNativeSequence(source)
    const nativeReplyTo = nativeSeq === undefined ? telegramReplyToMessageId(source) : undefined
    let replied = source.replyToId ? await store.findProjectedByPlatformId(sid, conversation.id, source.replyToId) : undefined
    if (!replied && nativeSeq !== undefined) replied = await store.findProjectedByNativeSequence(sid, conversation.id, nativeSeq)
    if (!replied && nativeReplyTo) replied = await store.findProjectedByTlId(sid, nativeReplyTo, conversation.id)
    if (!replied && source.replyToId && platform.getMessage) {
      try {
        const target = await platform.getMessage(session, { id: conversation.id }, source.replyToId)
        if (target) {
          await store.ingest(session, conversation, target, { allocation: 'history' })
          replied = await store.findProjectedByPlatformId(sid, conversation.id, source.replyToId)
        }
      } catch (error) {
        onTrace?.('reply target backfill failed conversation=%s message=%s target=%s error=%s', conversation.id, source.id, source.replyToId, formatError(error))
      }
    }
    // QQ 灰条与正文共用 msgSeq，回复指向灰条时重定向回正文消息。
    return { replied: replied ? await store.preferContentReplyTarget(sid, replied) : undefined, nativeReplyTo }
  }

  private _makePayload(
    sid: string, delivery: Pick<UpdateDelivery, 'date' | 'seq'>, conversation: IMConversation,
    updates: tl.TypeUpdate[], users: tl.TypeUser[] = [], forum = false, extraChats: readonly tl.TypeChat[] = [],
  ): tl.RawUpdates {
    return { _: 'updates', updates, users, date: delivery.date, seq: delivery.seq, chats: [...(conversation.kind === 'direct' ? [] : [this._makeChat(sid, conversation, forum)]), ...extraChats] }
  }

  private _makeUser(
    row: IMUserRow,
    session: PlatformSession,
    isSelf: boolean,
    contactUserIds?: ReadonlySet<string>,
  ): tl.RawUser {
    const user = toUser(row)
    const contact = !isSelf && Boolean(contactUserIds && isContactUser(contactUserIds, user))
    return makeUser({
      id: row.id, self: isSelf || undefined, premium: isSelf || undefined,
      bot: !isSelf && user.metadata?.bot === true || undefined,
      firstName: user.firstName, lastName: user.lastName, username: user.username,
      phone: isSelf ? session.virtualPhone : undefined,
      contact: contact || undefined, mutualContact: contact || undefined,
      photo: user.avatar ? { _: 'userProfilePhoto', photoId: avatarPhotoId(user.avatar.id), dcId: this._dcId } : undefined,
    })
  }

  private _makeChat(sid: string, conversation: IMConversation, forum = false): tl.TypeChat {
    const broadcast = conversation.metadata?.broadcast === true
    const creator = conversation.selfRole === 'owner'
    return {
      _: 'channel', creator: creator || undefined,
      adminRights: creator || conversation.selfRole === 'administrator' ? makeAdminRights(conversation.selfPermissions, creator) : undefined,
      defaultBannedRights: makeDefaultBannedRights(conversation.metadata?.readOnly === true),
      id: stableId(peerTlSeed(sid, conversation.id)), accessHash: Long.ONE, title: conversation.title,
      broadcast: broadcast || undefined, megagroup: !broadcast || undefined, forum: forum || undefined,
      photo: conversation.avatar ? { _: 'chatPhoto', photoId: avatarPhotoId(conversation.avatar.id), dcId: this._dcId } : { _: 'chatPhotoEmpty' },
      date: 0, participantsCount: Number(conversation.metadata?.participantsCount ?? 0),
    }
  }

  private _publishShort(session: PlatformSession, update: tl.TypeUpdate, excludeAuthKeyId?: string): Promise<number> {
    return this._send(session.platformSessionId, { _: 'updateShort', update, date: unixNow() }, excludeAuthKeyId)
  }

  private async _commitDelivery(
    sid: string, eventKey: string, payload: tl.RawUpdates, options: SendOptions = {}, delivered: tl.RawUpdates = payload,
  ): Promise<boolean> {
    await this._deliveryOps.run(eventKey, async () => {
      await this._opts.updateStore.setPayload(eventKey, updateToJson(payload))
      this._notifyDelivery(eventKey)
    })
    if (await this._send(sid, delivered, options.excludeAuthKeyId, options.excludeConnection) > 0 || options.deliveredViaRpc) {
      await this._opts.updateStore.markPublished(eventKey)
      return true
    }
    return false
  }

  private _discardDelivery(eventKey: string, onlyIfAbandoned: boolean): Promise<boolean> {
    return this._deliveryOps.run(eventKey, async () => {
      const delivery = await this._opts.updateStore.get(eventKey)
      if (!delivery || delivery.payload) return false
      if (onlyIfAbandoned && delivery.claimedAt !== null && unixNow() - delivery.claimedAt < CLAIMED_DELIVERY_GRACE_SECONDS) return false
      await this._opts.updateStore.remove(eventKey)
      this._notifyDelivery(eventKey)
      return true
    })
  }

  private _notifyDelivery(eventKey: string): void {
    const waiters = this._pendingWaiters.get(eventKey)
    if (!waiters) return
    this._pendingWaiters.delete(eventKey)
    for (const wake of waiters) wake()
  }

  private async _releaseAbandonedDelivery(eventKey: string, session: PlatformSession): Promise<void> {
    try {
      if (await this._discardDelivery(eventKey, false)) this._opts.onTrace?.('abandoned update delivery released session=%s eventKey=%s', session.platformSessionId, eventKey)
    } catch (error) {
      this._opts.onTrace?.('abandoned update delivery release failed eventKey=%s error=%s', eventKey, formatError(error))
    }
  }

  /** 清理发布中途失败或进程重启留下的无 payload 预留记录，避免阻塞整个作用域的 difference 游标。 */
  private async _withoutAbandoned(deliveries: readonly UpdateDelivery[]): Promise<UpdateDelivery[]> {
    if (!deliveries.some((d) => !d.payload)) return [...deliveries]
    const kept: UpdateDelivery[] = []
    for (const delivery of deliveries) {
      if (delivery.payload) { kept.push(delivery); continue }
      if (await this._discardDelivery(delivery.eventKey, true)) {
        this._opts.onTrace?.('abandoned update delivery dropped session=%s scope=%s pts=%d', delivery.platformSessionId, delivery.scope, delivery.pts)
        continue
      }
      const settled = await this._opts.updateStore.get(delivery.eventKey)
      if (settled) kept.push(settled)
    }
    return kept
  }

  /** 等待正在构建 payload 的投递完成（进程内直接唤醒，超时后由调用方重读 DB 兼容跨进程）。 */
  private async _awaitPendingDelivery(eventKey: string): Promise<void> {
    let wake!: () => void
    const signal = new Promise<void>((resolve) => { wake = resolve })
    let waiters = this._pendingWaiters.get(eventKey)
    if (!waiters) this._pendingWaiters.set(eventKey, waiters = new Set())
    waiters.add(wake)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const current = await this._opts.updateStore.get(eventKey)
      if (!current || current.payload) return
      timer = setTimeout(wake, PENDING_DELIVERY_WAIT_MS)
      await signal
      await this._opts.updateStore.get(eventKey)
    } finally {
      if (timer) clearTimeout(timer)
      waiters.delete(wake)
      if (!waiters.size) this._pendingWaiters.delete(eventKey)
    }
  }

  private async _send(sid: string, payload: tl.TypeUpdates, excludeAuthKeyId?: string, excludeConnection?: ServerConnection): Promise<number> {
    const bindings = await this._opts.database.get('mtproto_auth_binding', { platformSessionId: sid })
    let delivered = 0
    for (const binding of bindings) {
      if (!excludeConnection && binding.authKeyId === excludeAuthKeyId) continue
      delivered += this._opts.sendUpdate(hexBytes(binding.authKeyId), payload, excludeConnection)
    }
    this._opts.onTrace?.('update send complete session=%s bindings=%d connections=%d', sid, bindings.length, delivered)
    return delivered
  }
}

const updateScope = (channelId?: number): string => channelId === undefined ? ACCOUNT_UPDATE_SCOPE : `channel:${channelId}`
const channelIdFor = (sid: string, c: IMConversation): number | undefined => c.kind === 'direct' ? undefined : stableId(peerTlSeed(sid, c.id))
const avatarPhotoId = (mediaId: string): Long => Long.fromNumber(stableId(`avatar:${mediaId}`))
const newDiffAcc = (): DiffAcc => ({ newMessages: [], otherUpdates: [], chats: new Map(), users: new Map() })
const deleteUpdate = (channelId: number | undefined, messages: number[], pts: number, ptsCount: number): tl.TypeUpdate =>
  channelId === undefined ? { _: 'updateDeleteMessages', messages, pts, ptsCount } : { _: 'updateDeleteChannelMessages', channelId, messages, pts, ptsCount }
const reactionActorEntries = (m: IMMessage) => (m.reactionContext?.reactions ?? []).flatMap((r) => (r.recentActors ?? []).slice(0, 3).map((a) => ({ id: a.userId })))
const mentionEntries = (m: IMMessage) => m.content.parts.flatMap((p) => p.type === 'text' ? p.entities ?? [] : []).flatMap((e) => e.type === 'mention' ? [{ id: e.userId }] : [])

function channelScopeId(scope: string): number | undefined {
  if (!scope.startsWith('channel:')) return undefined
  const id = Number(scope.slice('channel:'.length))
  return Number.isSafeInteger(id) ? id : undefined
}

function directContactPeerId(session: PlatformSession, conversation: IMConversation): string | undefined {
  if (conversation.kind !== 'direct' || conversation.id === session.userId) return undefined
  // QQ 私聊会话 id 形如 `1:<uid>`，联系人表里存的是 uid 与 QQ 号；传入会话 id 会让复查永远判定为“陌生人”。
  const qqPeerUid = conversation.metadata?.qqPeerUid
  if (typeof qqPeerUid === 'string' && qqPeerUid) return qqPeerUid
  const qq = conversation.metadata?.qq
  return typeof qq === 'string' && qq ? qq : conversation.id
}

function platformEventUpdateKey(session: PlatformSession, committed: CommittedPlatformEvent): string | undefined {
  const prefix = session.platformSessionId
  switch (committed.event.type) {
    case 'message': return `${prefix}:message:${(committed as Extract<CommittedPlatformEvent, { event: { type: 'message' } }>).result.message.id}`
    case 'message-edit': return `${prefix}:edit:${committed.event.eventId}`
    case 'message-delete': return `${prefix}:delete:${committed.event.eventId}`
    case 'message-reactions': return `${prefix}:reaction:${committed.event.eventId}`
    case 'read': {
      const read = committed as ReadCommit
      return read.result.readRevision !== undefined
        ? `${prefix}:read:${read.event.conversationId}:r${read.result.readRevision}`
        : `${prefix}:read:${read.event.conversationId}:${read.event.upToMessageId ?? read.result.tlMessageId}`
    }
    default: return undefined
  }
}

function committedEventSummary(committed: CommittedPlatformEvent): string {
  const { event } = committed
  if (event.type === 'voice-call') return `type=voice-call signal=${event.signal} media=${event.media} conversation=${event.conversation.id}`
  const { result } = committed as Exclude<CommittedPlatformEvent, { event: { type: 'voice-call' } }>
  if (event.type === 'message' || event.type === 'message-edit') {
    const r = result as IngestResult
    return `type=${event.type} conversation=${event.conversation.id} message=${event.message.id} created=${r.created} changed=${r.changed} projection=${r.projection.length}`
  }
  if (event.type === 'read') return `type=read conversation=${event.conversationId} message=${event.upToMessageId} unread=${(result as ReadResult).unreadCount}`
  const r = result as DeleteResult | ReactionResult
  return `type=${event.type} conversation=${event.conversation.id} eventId=${event.eventId} changed=${r.changed} tlMessages=${r.tlMessageIds.length}`
}

function collectDelivery(acc: DiffAcc, delivery: UpdateDelivery, mode: 'account' | 'channel' | 'mirror'): void {
  if (!delivery.payload) return
  const payload = updateFromJson(delivery.payload)
  for (const update of payload.updates) {
    if (mode === 'account' && delivery.ptsCount <= 0 && ptslessAccountCoalesceKey(update)) continue
    if (update._ === 'updateNewChannelMessage' || (mode === 'account' && update._ === 'updateNewMessage')) {
      acc.newMessages.push(update.message)
    } else if (mode !== 'mirror') acc.otherUpdates.push(update)
  }
  for (const chat of payload.chats) acc.chats.set(`${chat._}:${chat.id}`, chat)
  for (const user of payload.users) acc.users.set(`${user._}:${user.id}`, user)
}

function takeReadyPage(deliveries: readonly UpdateDelivery[], limit: number) {
  // 遇到尚未写入 payload 的预留记录时必须截断，防止客户端永久跳过该 pts。
  const firstIncomplete = deliveries.findIndex((d) => !d.payload)
  const ready = firstIncomplete < 0 ? deliveries : deliveries.slice(0, firstIncomplete)
  return { firstIncomplete, ready, page: ready.slice(0, limit) }
}

function collectPtslessChannelUpdates(deliveries: readonly UpdateDelivery[]) {
  const reads = new Map<number, tl.RawUpdateReadChannelInbox>()
  const discussionReads = new Map<string, tl.RawUpdateReadChannelDiscussionInbox>()
  const mentionReads = new Map<string, { channelId: number, topMsgId?: number, messages: Set<number> }>()
  const syncChats = new Map<string, tl.TypeChat>()
  for (const delivery of deliveries) {
    if (!delivery.payload) continue
    const payload = updateFromJson(delivery.payload)
    let matched = false
    for (const update of payload.updates) {
      if (update._ === 'updateReadChannelInbox') {
        matched = true
        const existing = reads.get(update.channelId)
        if (!existing || update.maxId >= existing.maxId) reads.set(update.channelId, update)
      } else if (update._ === 'updateReadChannelDiscussionInbox') {
        matched = true
        const key = `${update.channelId}:${update.topMsgId}`
        const existing = discussionReads.get(key)
        if (!existing || update.readMaxId >= existing.readMaxId) discussionReads.set(key, update)
      } else if (update._ === 'updateChannelReadMessagesContents') {
        matched = true
        const key = `${update.channelId}:${update.topMsgId ?? 0}`
        let bucket = mentionReads.get(key)
        if (!bucket) mentionReads.set(key, bucket = { channelId: update.channelId, topMsgId: update.topMsgId, messages: new Set() })
        for (const msgId of update.messages) bucket.messages.add(msgId)
      }
    }
    if (matched) for (const chat of payload.chats) syncChats.set(`${chat._}:${chat.id}`, chat)
  }
  return { reads, discussionReads, mentionReads, syncChats }
}

function peerKey(peer: tl.TypePeer): string {
  if (peer._ === 'peerUser') return `u:${peer.userId}`
  if (peer._ === 'peerChat') return `c:${peer.chatId}`
  return `ch:${peer.channelId}`
}

function dialogPeerKey(peer: tl.TypeDialogPeer): string {
  if (peer._ === 'dialogPeer') return `p:${peerKey(peer.peer)}`
  return peer._ === 'dialogPeerFolder' ? `f:${peer.folderId}` : peer._
}

function notifyPeerKey(peer: tl.TypeNotifyPeer): string {
  if (peer._ === 'notifyPeer') return `p:${peerKey(peer.peer)}`
  if (peer._ === 'notifyForumTopic') return `t:${peerKey(peer.peer)}:${peer.topMsgId}`
  return peer._
}

function ptslessAccountCoalesceKey(update: tl.TypeUpdate): string | undefined {
  switch (update._) {
    case 'updateNotifySettings': return `notify:${notifyPeerKey(update.peer)}`
    case 'updateDialogPinned': return `pin:${dialogPeerKey(update.peer)}`
    case 'updatePinnedDialogs': return `pins:${update.folderId ?? 0}`
    case 'updateDialogFilter': return `filter:${update.id}`
    case 'updateDialogFilterOrder': return 'filterOrder'
    case 'updateDialogFilters': return 'filters'
    case 'updateDialogUnreadMark': return `unreadMark:${dialogPeerKey(update.peer)}`
    case 'updatePeerBlocked': return `blocked:${peerKey(update.peerId)}`
    case 'updateDraftMessage': return `draft:${peerKey(update.peer)}:${update.topMsgId ?? 0}`
    case 'updateFavedStickers': return 'favedStickers'
    case 'updateStickerSets': return `stickerSets:${update.masks ? 1 : 0}:${update.emojis ? 1 : 0}`
    case 'updateNewStickerSet':
      return update.stickerset._ === 'messages.stickerSet'
        ? `newStickerSet:${update.stickerset.set.id.toString()}`
        : undefined
    default: return undefined
  }
}

function collectPtslessAccountUpdates(deliveries: readonly UpdateDelivery[]) {
  const coalesced = new Map<string, tl.TypeUpdate>()
  const chats = new Map<string, tl.TypeChat>()
  const users = new Map<string, tl.TypeUser>()
  for (const delivery of deliveries) {
    if (!delivery.payload) continue
    const payload = updateFromJson(delivery.payload)
    let matched = false
    for (const update of payload.updates) {
      const key = ptslessAccountCoalesceKey(update)
      if (!key) continue
      matched = true
      coalesced.delete(key)
      coalesced.set(key, update)
    }
    if (matched) {
      for (const chat of payload.chats) chats.set(`${chat._}:${chat.id}`, chat)
      for (const user of payload.users) users.set(`${user._}:${user.id}`, user)
    }
  }
  return { updates: [...coalesced.values()], chats, users }
}

function channelResetReason(pts: number, latestPts: number, deliveries: readonly UpdateDelivery[]): 'client-ahead' | 'pruned' | 'backlog' | undefined {
  if (pts > latestPts) return 'client-ahead'
  if (pts === latestPts) return undefined
  let cursor = pts
  for (const delivery of deliveries) {
    if (delivery.ptsCount <= 0) continue
    if (delivery.pts - delivery.ptsCount !== cursor) return 'pruned'
    cursor = delivery.pts
  }
  if (!deliveries.length) return 'pruned'
  return latestPts - pts > CHANNEL_DIFFERENCE_MAX_PENDING ? 'backlog' : undefined
}

function requiredUserId(userIds: ReadonlyMap<string, number>, platformUserId: string): number {
  const id = userIds.get(platformUserId)
  if (id === undefined) throw new Error(`missing persisted platform user ${platformUserId}`)
  return id
}

const hexBytes = (value: string): Uint8Array => { if (value.length % 2) throw new Error('invalid auth key ID'); return hexToBytes(value) }

function withSendReconciliation(payload: tl.RawUpdates, randomIds?: readonly Long[], replyToTopId?: number): tl.RawUpdates {
  let index = 0
  const updates: tl.TypeUpdate[] = []
  for (const update of payload.updates) {
    const isNew = update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage'
    if (isNew && randomIds?.[index]) updates.push({ _: 'updateMessageID', id: update.message.id, randomId: randomIds[index] })
    if (isNew) index++
    updates.push(
      replyToTopId && isNew && update.message._ === 'message' && update.message.replyTo?._ === 'messageReplyHeader'
        ? { ...update, message: { ...update.message, replyTo: { ...update.message.replyTo, replyToTopId } } }
        : update,
    )
  }
  return { ...payload, updates }
}

function conversationPeer(sid: string, conversation: IMConversation, directUserId?: number): tl.TypePeer {
  if (conversation.kind !== 'direct') return { _: 'peerChannel', channelId: stableId(peerTlSeed(sid, conversation.id)) }
  if (directUserId === undefined) throw new Error(`missing direct user ID for ${conversation.id}`)
  return { _: 'peerUser', userId: directUserId }
}

const makeMessageReactions = (
  message: IMMessage, sid: string, resolveUserId?: (id: string) => number | undefined, canSeeList = false, selfUserId?: string,
): tl.RawMessageReactions => buildMessageReactionsTl({
  context: message.reactionContext, timestamp: message.timestamp, resolveUserId, canSeeList, selfUserId, omitEmptyRecent: true,
  toReaction: (def) => def.presentation.type === 'emoji'
    ? { _: 'reactionEmoji', emoticon: def.presentation.emoticon }
    : { _: 'reactionCustomEmoji', documentId: Long.fromNumber(customReactionDocumentId(sid, def)) },
})

const uniqueUpdateUsers = (users: readonly tl.RawUser[]): tl.RawUser[] => {
  const unique = new Map<number, tl.RawUser>()
  for (const user of users) if (!unique.has(user.id)) unique.set(user.id, user)
  return [...unique.values()]
}
