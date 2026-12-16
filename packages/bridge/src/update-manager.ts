import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import type { UpdateDelivery } from '@mtproto-relay/update-store'
import type { ServerConnection, ServerRpcContext } from '@mtproto-relay/mtproto'
import Long from 'long'
import { RpcError } from '@mtproto-relay/mtproto'
import {
  demoteStickerMedia, makeAdminRights, makeDefaultBannedRights, makeTlArticleMedia, makeTlCardPreview,
  makeTlMarkdownArticle, makeTlMessageMedia, peerTlSeed, projectTlMessage, stableId, stickerSharesMessage,
} from './dialogs.js'
import { toUser, type MessageStore } from './message-store.js'
import {
  cardUrl, messageMentionsUser, messagePartText, serviceActionMembers, sessionNumericUserId, telegramReplyToMessageId,
  type IMConversation, type IMMessage, type IMPlatform, type IMReactionDefinition,
  type PlatformSession,
} from './platform.js'
import { qqReplySequenceFromMetadata } from './message-id.js'
import type { IMSticker } from './sticker-provider.js'
import type {
  CommittedPlatformEvent, PlatformEventDeliveryOptions, PlatformEventPublishResult, PlatformRegistry,
} from './platform-manager.js'
import type { RecalledMessageMode } from './platform-manager.js'
import { makeUser } from './synthetic.js'
import type { BlockedPeerStore } from './blocked-peers.js'
import { customReactionDocumentId } from './reaction-rpc.js'
import { updateFromJson, updateToJson } from './util/json.js'
import type { MessageProjectionPipeline } from './projection/pipeline.js'
import type { CardThumbnailCache } from './card-thumbnail.js'
import type { LinkPreviewService } from './link-preview.js'
import type { SendEchoes } from './send-echoes.js'

const CHANNEL_POLL_TIMEOUT_SECONDS = 30
const PENDING_CHANNEL_POLL_TIMEOUT_SECONDS = 1

// updates.getDifference 附带的新频道消息条数上限。
// 客户端长期离线后重新连接时，全量加载错过的所有频道消息会导致内存溢出；
// 这里只镜像一页，未覆盖到的变更频道再各自补一条最新消息，确保客户端在处理 updateChannelTooLong 前已知晓对应会话。
const CHANNEL_MIRROR_PAGE = 100
/** updates.getDifference 附带的频道级无 pts 状态更新（群已读、群提及已读）条数上限。 */
const CHANNEL_SYNC_PAGE = 500

/**
 * 频道差量允许连续补齐的最大落后条数。
 *
 * 超过这个量级时「一条条补齐」对客户端是灾难：每页 100 条会各触发一次会话刷新和滚动到底，
 * 打开群之后要连续收几分钟的陈旧消息（生产实测 3600 条落后 ⇒ 20 秒内 28 页、2546 条消息、
 * 182 次 upload.getFile），期间用户往上翻会被反复拉回底部。此时应让它重建频道状态后按历史加载。
 */
const CHANNEL_DIFFERENCE_MAX_PENDING = 1_000

const PENDING_DELIVERY_WAIT_MS = 1_500
const PENDING_DELIVERY_POLL_MS = 50

export interface MentionReadPublishResult {
  pts: number
  ptsCount: number
}

export class UpdateManager {
  constructor(
    private readonly _database: Database,
    private readonly _registry: PlatformRegistry,
    private readonly _store: MessageStore,
    private readonly _sendUpdate: (
      authKeyId: Uint8Array,
      update: tl.TypeUpdates,
      excludeConnection?: ServerConnection,
    ) => number,
    private readonly _dcId = 1,
    private readonly _onTrace?: (format: string, ...args: unknown[]) => void,
    private readonly _projectSticker?: (
      session: PlatformSession,
      sticker: IMSticker,
    ) => tl.TypeMessageMedia | undefined,
    private readonly _blockedPeers?: BlockedPeerStore,
    private readonly _registerReactions?: (session: PlatformSession, message: IMMessage) => void,
    private readonly _messageProjection?: MessageProjectionPipeline,
    private readonly _recalledMessageMode: RecalledMessageMode = 'show',
    private readonly _registerCustomEmoji?: (
      session: PlatformSession,
      conversationId: string,
      definition: IMReactionDefinition,
    ) => number | undefined,
    private readonly _sendEchoes?: SendEchoes,
    private readonly _linkPreviews?: LinkPreviewService,
    private readonly _onLinkPreviewReady?: (
      session: PlatformSession,
      conversation: IMConversation,
      message: IMMessage,
    ) => void,
    private readonly _cardThumbnails?: CardThumbnailCache,
  ) {}

  /** 注册行内自定义表情的 document，使渲染消息的客户端能解析对应资源。 */
  private _inlineDocumentId(
    session: PlatformSession,
    conversationId: string,
    definition: IMReactionDefinition,
  ): number | undefined {
    return this._registerCustomEmoji?.(session, conversationId, definition)
      ?? customReactionDocumentId(session.platformSessionId, definition)
  }

  private async _hydrateReactionUsers(
    session: PlatformSession,
    message: IMMessage,
  ): Promise<{ ids: Map<string, number>, users: tl.RawUser[] }> {
    const actorIds = [...new Set((message.reactionContext?.reactions ?? []).flatMap((reaction) =>
      (reaction.recentActors ?? []).slice(0, 3).map((actor) => actor.userId)))]
    if (!actorIds.length) return { ids: new Map(), users: [] }
    const platform = this._registry.require(session.platformId)
    const profiles = await Promise.all(actorIds.map(async (actorId) => {
      try {
        const profile = await platform.getUser?.(session, actorId)
        if (profile) return profile
      } catch (error) {
        this._onTrace?.(
          'reaction actor profile lookup failed platform=%s session=%s user=%s error=%s',
          session.platformId, session.platformSessionId, actorId, String(error),
        )
      }
      const stored = await this._store.getUser(session.platformId, actorId)
      return stored ? toUser(stored) : { id: actorId, firstName: actorId }
    }))
    const rows = await this._store.upsertUsers(session, profiles)
    return {
      ids: new Map(rows.map((row) => [row.platformUserId, row.id])),
      users: rows.map((row) => {
        const user = toUser(row)
        return makeUser({
          id: row.id,
          self: row.platformUserId === session.userId || undefined,
          premium: row.platformUserId === session.userId || undefined,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          phone: row.platformUserId === session.userId ? session.virtualPhone : undefined,
          photo: user.avatar ? makeUpdateAvatar(user.avatar.id, this._dcId, 'user') : undefined,
        })
      }),
    }
  }

  /**
   * 补全系统提示中涉及的群成员资料并落库分配 Telegram userId。
   * 刚入群等尚未发过消息的成员可能还没有本地记录；拉取资料失败时回退到提示自带的昵称。
   */
  /**
   * 补全正文 mention 实体引用的用户并落库分配 Telegram userId，使其随 update 下发，
   * 客户端点击 mention 才能解析出用户并打开 profile。
   */
  private async _hydrateMentionUsers(
    session: PlatformSession,
    message: IMMessage,
    covered: Iterable<string> = [],
  ): Promise<{ ids: Map<string, number>, users: tl.RawUser[] }> {
    const known = new Set(covered)
    const ids = new Set(message.content.parts.flatMap((part) => part.type === 'text' ? part.entities ?? [] : [])
      .flatMap((entity) => entity.type === 'mention' ? [entity.userId] : [])
      .filter((id) => id && id !== session.userId && !known.has(id)))
    if (!ids.size) return { ids: new Map(), users: [] }
    const platform = this._registry.require(session.platformId)
    const profiles = await Promise.all([...ids].map(async (id) => {
      try {
        const profile = await platform.getUser?.(session, id)
        if (profile) return profile
      } catch (error) {
        this._onTrace?.(
          'mention user profile lookup failed platform=%s session=%s user=%s error=%s',
          session.platformId, session.platformSessionId, id, String(error),
        )
      }
      const stored = await this._store.getUser(session.platformId, id)
      return stored ? toUser(stored) : { id, firstName: id }
    }))
    const rows = await this._store.upsertUsers(session, profiles)
    return {
      ids: new Map(rows.map((row) => [row.platformUserId, row.id])),
      users: rows.map((row) => {
        const user = toUser(row)
        return makeUser({
          id: row.id,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          photo: user.avatar ? makeUpdateAvatar(user.avatar.id, this._dcId, 'user') : undefined,
        })
      }),
    }
  }

  private async _hydrateServiceActionMembers(
    session: PlatformSession,
    message: IMMessage,
    covered: Iterable<string> = [],
  ): Promise<{ ids: Map<string, number>, users: tl.RawUser[] }> {
    const known = new Set(covered)
    const members = new Map(serviceActionMembers(message.content.serviceAction)
      .filter((member) => member.id && member.id !== session.userId && !known.has(member.id))
      .map((member) => [member.id, member]))
    if (!members.size) return { ids: new Map(), users: [] }
    const platform = this._registry.require(session.platformId)
    const profiles = await Promise.all([...members.values()].map(async (member) => {
      try {
        const profile = await platform.getUser?.(session, member.id)
        if (profile) return profile
      } catch (error) {
        this._onTrace?.(
          'service notice member profile lookup failed platform=%s session=%s user=%s error=%s',
          session.platformId, session.platformSessionId, member.id, String(error),
        )
      }
      const stored = await this._store.getUser(session.platformId, member.id)
      if (stored) return toUser(stored)
      return { id: member.id, firstName: member.name ?? member.id }
    }))
    const rows = await this._store.upsertUsers(session, profiles)
    return {
      ids: new Map(rows.map((row) => [row.platformUserId, row.id])),
      users: rows.map((row) => {
        const user = toUser(row)
        return makeUser({
          id: row.id,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          photo: user.avatar ? makeUpdateAvatar(user.avatar.id, this._dcId, 'user') : undefined,
        })
      }),
    }
  }

  async publishPeerBlocked(
    session: PlatformSession,
    userId: number,
    blocked: boolean,
    changedAt: Date,
  ): Promise<void> {
    await this._blockedPeers?.ensureLoaded(session.platformSessionId)
    const state = await this._store.getUpdateState(session.platformSessionId)
    await this._send(session.platformSessionId, {
      _: 'updates',
      updates: [{
        _: 'updatePeerBlocked', blocked: blocked || undefined,
        peerId: { _: 'peerUser', userId },
      }],
      users: [], chats: [], date: Math.floor(changedAt.getTime() / 1000), seq: state.seq,
    })
    if (!blocked || !this._blockedPeers || this._blockedPeers.mode === 'show') return

    const groups = new Map<string, {
      conversation: IMConversation
      deletedMessageIds: number[]
      reactionMessages: Array<{ message: IMMessage, messageIds: number[] }>
    }>()
    for (const projected of await this._store.listProjectedMessages(session.platformSessionId)) {
      const hidden = await this._blockedPeers.hidesMessage(
        session.platformSessionId, projected.source, this._store,
      )
      const visibleMessage = hidden
        ? projected.source
        : this._blockedPeers.filterMessageReactions(session.platformSessionId, projected.source)
      if (!hidden && visibleMessage === projected.source) continue
      let conversation = await this._store.getConversation(
        session.platformSessionId, projected.source.conversationId,
      ) ?? {
        id: projected.source.conversationId,
        kind: 'direct' as const,
        title: projected.source.conversationId,
      }
      if (conversation.kind === 'channel' && conversation.parentId) {
        conversation = await this._store.getConversation(session.platformSessionId, conversation.parentId)
          ?? { id: conversation.parentId, kind: 'channel', title: conversation.parentId }
      }
      const key = conversation.kind === 'direct' ? `direct:${conversation.id}` : `channel:${conversation.id}`
      const group = groups.get(key) ?? { conversation, deletedMessageIds: [], reactionMessages: [] }
      const messageIds = projected.parts.map((part) => part.tlMessageId)
      if (hidden) group.deletedMessageIds.push(...messageIds)
      else group.reactionMessages.push({ message: visibleMessage, messageIds })
      groups.set(key, group)
    }

    for (const [scope, group] of groups) {
      const messageIds = [...new Set(group.deletedMessageIds)].sort((left, right) => left - right)
      const channelId = group.conversation.kind === 'direct'
        ? undefined
        : stableId(peerTlSeed(session.platformSessionId, group.conversation.id))
      const eventKey = [
        session.platformSessionId, 'block-delete', userId, changedAt.getTime(), scope,
      ].join(':')
      const delivery = await this._store.prepareUpdateDelivery(
        eventKey, session.platformSessionId, messageIds.length,
        Math.floor(changedAt.getTime() / 1000), channelId,
      )
      const directPeerId = group.conversation.kind === 'direct'
        ? (await this._store.getUser(session.platformId, group.conversation.id)
          ?? await this._store.upsertUser(
            session,
            await this._registry.require(session.platformId).getUser?.(session, group.conversation.id)
              ?? { id: group.conversation.id, firstName: group.conversation.title },
          )).id
        : undefined
      const peer = conversationPeer(session.platformSessionId, group.conversation, directPeerId)
      const updates: tl.TypeUpdate[] = []
      if (messageIds.length) {
        updates.push(channelId === undefined
          ? {
              _: 'updateDeleteMessages', messages: messageIds,
              pts: delivery.pts, ptsCount: delivery.ptsCount,
            }
          : {
              _: 'updateDeleteChannelMessages', channelId, messages: messageIds,
              pts: delivery.pts, ptsCount: delivery.ptsCount,
            })
      }
      for (const item of group.reactionMessages) {
        this._registerReactions?.(session, item.message)
        const reactions = makeMessageReactions(item.message, session.platformSessionId)
        updates.push(...item.messageIds.map((msgId): tl.RawUpdateMessageReactions => ({
          _: 'updateMessageReactions', peer, msgId, reactions,
        })))
      }
      const payload: tl.RawUpdates = {
        _: 'updates', updates, users: [],
        chats: channelId === undefined ? [] : [this._makeChat(session.platformSessionId, group.conversation)],
        date: delivery.date, seq: delivery.seq,
      }
      await this._store.setUpdatePayload(eventKey, updateToJson(payload))
      if (await this._send(session.platformSessionId, payload)) {
        await this._store.markUpdatePublished(eventKey)
      }
    }
  }

  async publishDraft(
    session: PlatformSession,
    update: tl.RawUpdateDraftMessage,
    excludeAuthKeyId?: string,
  ): Promise<void> {
    const state = await this._store.getUpdateState(session.platformSessionId)
    await this._send(session.platformSessionId, {
      _: 'updates', updates: [update], users: [], chats: [],
      date: Math.floor(Date.now() / 1000), seq: state.seq,
    }, excludeAuthKeyId)
  }

  async publishNotification(
    session: PlatformSession,
    notificationUpdates: tl.RawUpdateNotifySettings[],
    excludeAuthKeyId?: string,
  ): Promise<void> {
    const state = await this._store.getUpdateState(session.platformSessionId)
    await this._send(session.platformSessionId, {
      _: 'updates', updates: notificationUpdates, users: [], chats: [],
      date: Math.floor(Date.now() / 1000), seq: state.seq,
    }, excludeAuthKeyId)
  }

  async publishAccountUpdates(
    session: PlatformSession,
    accountUpdates: tl.TypeUpdate[],
    excludeAuthKeyId?: string,
  ): Promise<void> {
    const state = await this._store.getUpdateState(session.platformSessionId)
    await this._send(session.platformSessionId, {
      _: 'updates', updates: accountUpdates, users: [], chats: [],
      date: Math.floor(Date.now() / 1000), seq: state.seq,
    }, excludeAuthKeyId)
  }

  async publishMentionRead(
    session: PlatformSession,
    conversation: IMConversation,
    tlMessageIds: readonly number[],
    topMsgId: number | undefined,
    excludeConnection?: ServerConnection,
  ): Promise<MentionReadPublishResult> {
    const messageIds = [...new Set(tlMessageIds)]
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .sort((left, right) => left - right)
    if (!messageIds.length) {
      const state = await this._store.getUpdateState(session.platformSessionId)
      return { pts: state.pts, ptsCount: 0 }
    }

    const date = Math.floor(Date.now() / 1000)
    const channelId = conversation.kind === 'direct'
      ? undefined
      : stableId(peerTlSeed(session.platformSessionId, conversation.id))
    const eventKey = [
      session.platformSessionId,
      'mention-read',
      channelId === undefined ? 'account' : `channel:${channelId}`,
      topMsgId ?? 0,
      ...messageIds,
    ].join(':')
    const delivery = await this._store.prepareUpdateDelivery(
      eventKey,
      session.platformSessionId,
      // updateChannelReadMessagesContents 不带频道 pts；若递增频道 pts 会导致下一条频道消息前出现空洞，触发客户端反复调用 getChannelDifference。
      channelId === undefined ? messageIds.length : 0,
      date,
      channelId,
    )
    const update: tl.TypeUpdate = channelId === undefined
      ? {
          _: 'updateReadMessagesContents',
          messages: messageIds,
          pts: delivery.pts,
          ptsCount: delivery.ptsCount,
        }
      : {
          _: 'updateChannelReadMessagesContents',
          channelId,
          topMsgId,
          messages: messageIds,
        }
    const payload: tl.RawUpdates = {
      _: 'updates',
      updates: [update],
      users: [],
      chats: channelId === undefined ? [] : [makeUpdateChat(session.platformSessionId, conversation, Boolean(topMsgId), this._dcId)],
      date: delivery.date,
      seq: delivery.seq,
    }
    await this._store.setUpdatePayload(eventKey, updateToJson(payload))
    await this._send(session.platformSessionId, payload, undefined, excludeConnection)
    // 发起端连接已通过 RPC 返回值确认该变更，离线设备后续可通过 getDifference / getChannelDifference 补齐。
    await this._store.markUpdatePublished(eventKey)

    if (channelId === undefined) return { pts: delivery.pts, ptsCount: delivery.ptsCount }
    const state = await this._store.getUpdateState(session.platformSessionId)
    return { pts: state.pts, ptsCount: 0 }
  }

  /** 发送瞬态通话状态更新，不写入 update 日志。 */
  async publishPhoneCall(
    session: PlatformSession,
    update: tl.RawUpdatePhoneCall,
    excludeAuthKeyId?: string,
  ): Promise<number> {
    const payload: tl.TypeUpdates = {
      _: 'updateShort', update, date: Math.floor(Date.now() / 1_000),
    }
    const bindings = await this._database.get('mtproto_auth_binding', {
      platformSessionId: session.platformSessionId,
    })
    let delivered = 0
    for (const binding of bindings) {
      if (binding.authKeyId !== excludeAuthKeyId) delivered += this._sendUpdate(hexBytes(binding.authKeyId), payload)
    }
    return delivered
  }

  /** 发送瞬态通话信令更新，不写入 update 日志。 */
  async publishPhoneSignaling(
    session: PlatformSession,
    update: tl.RawUpdatePhoneCallSignalingData,
    excludeAuthKeyId?: string,
  ): Promise<number> {
    const payload: tl.TypeUpdates = {
      _: 'updateShort', update, date: Math.floor(Date.now() / 1_000),
    }
    const bindings = await this._database.get('mtproto_auth_binding', {
      platformSessionId: session.platformSessionId,
    })
    let delivered = 0
    for (const binding of bindings) {
      if (binding.authKeyId !== excludeAuthKeyId) delivered += this._sendUpdate(hexBytes(binding.authKeyId), payload)
    }
    return delivered
  }

  async replayPhoneCall(
    session: PlatformSession,
    update: tl.RawUpdatePhoneCall,
    authKeyId: string,
  ): Promise<number> {
    const [binding] = await this._database.get('mtproto_auth_binding', {
      authKeyId, platformSessionId: session.platformSessionId,
    })
    if (!binding) return 0
    return this._sendUpdate(hexBytes(authKeyId), { _: 'updateShort', update, date: Math.floor(Date.now() / 1_000) })
  }

  async publish(
    session: PlatformSession,
    committed: CommittedPlatformEvent,
    options: PlatformEventDeliveryOptions = {},
  ): Promise<PlatformEventPublishResult> {
    this._onTrace?.(
      'update publish start platform=%s session=%s %s',
      session.platformId, session.platformSessionId, committedEventSummary(committed),
    )
    if (committed.event.type === 'voice-call') return
    // 未写入 payload 的预留记录会卡死整个作用域的 difference 游标，发布异常时必须释放，以便后续重试重新分配 pts。
    const eventKey = platformEventUpdateKey(session, committed)
    try {
      if (committed.event.type === 'message-delete') {
        return await this._publishDelete(
          session,
          committed as Extract<CommittedPlatformEvent, { event: { type: 'message-delete' } }>,
          options,
        )
      }
      if (committed.event.type === 'message-reactions') {
        await this._publishReactions(
          session,
          committed as Extract<CommittedPlatformEvent, { event: { type: 'message-reactions' } }>,
        )
        return
      }
      if (committed.event.type === 'read') {
        await this._publishRead(
          session,
          committed as Extract<CommittedPlatformEvent, { event: { type: 'read' } }>,
          options,
        )
        return
      }
      // 平台对自己刚发出的消息的回显：发送端已经/即将从 RPC 回包拿到带
      // `updateMessageID` 的同一份数据，再推一份普通消息过去会让客户端多出服务端副本，
      // 合并时销毁其中一条（桌面端的消息粉碎动画就是这么来的）。
      // 用平台消息 id 精确匹配，只影响这一条消息，不按时间段屏蔽整个 auth key。
      const echoAuthKeyId = (committed.event.type === 'message' || committed.event.type === 'message-edit')
        && !options.excludeAuthKeyId
        ? this._sendEchoes?.excludeFor(session, committed.event.message)
        : undefined
      return await this._publishMessage(
        session,
        committed as Exclude<CommittedPlatformEvent, {
          event: { type: 'message-delete' | 'message-reactions' | 'read' | 'voice-call' }
        }>,
        echoAuthKeyId ? { ...options, excludeAuthKeyId: echoAuthKeyId } : options,
      )
    } catch (error) {
      if (eventKey) await this._releaseAbandonedDelivery(eventKey, session)
      throw error
    }
  }

  private async _releaseAbandonedDelivery(eventKey: string, session: PlatformSession): Promise<void> {
    try {
      if (!await this._store.discardPendingUpdateDelivery(eventKey)) return
      this._onTrace?.(
        'abandoned update delivery released session=%s eventKey=%s',
        session.platformSessionId, eventKey,
      )
    } catch (error) {
      this._onTrace?.('abandoned update delivery release failed eventKey=%s error=%s', eventKey, String(error))
    }
  }

  private async _publishReactions(
    session: PlatformSession,
    committed: Extract<CommittedPlatformEvent, { event: { type: 'message-reactions' } }>,
  ): Promise<void> {
    const { event, result } = committed
    await this._blockedPeers?.ensureLoaded(session.platformSessionId)
    if (await this._blockedPeers?.hidesMessage(session.platformSessionId, result.message, this._store)) return
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await this._store.getUpdateDelivery(eventKey)
    if (!delivery && !result.changed) return
    const platform = this._registry.require(session.platformId)
    const displayConversation = event.conversation.kind === 'channel' && event.conversation.parentId
      ? await this._store.getConversation(session.platformSessionId, event.conversation.parentId)
        ?? { id: event.conversation.parentId, kind: 'channel' as const, title: event.conversation.parentId }
      : event.conversation
    const channelId = displayConversation.kind === 'direct'
      ? undefined
      : stableId(peerTlSeed(session.platformSessionId, displayConversation.id))
    delivery ??= await this._store.prepareUpdateDelivery(
      eventKey, session.platformSessionId, 0, event.timestamp, channelId,
    )
    if (delivery.published) return
    const visibleMessage = this._blockedPeers?.filterMessageReactions(
      session.platformSessionId, result.message,
    ) ?? result.message
    this._registerReactions?.(session, visibleMessage)
    const reactionUsers = await this._hydrateReactionUsers(session, visibleMessage)
    const reactions = makeMessageReactions(
      visibleMessage,
      session.platformSessionId,
      (userId) => reactionUsers.ids.get(userId),
      platform.capabilities.reactions?.actorList === true,
      session.userId,
    )
    const directPeerId = displayConversation.kind === 'direct'
      ? (await this._store.getUser(session.platformId, displayConversation.id)
        ?? await this._store.upsertUser(session,
          await platform.getUser?.(session, displayConversation.id)
            ?? { id: displayConversation.id, firstName: displayConversation.title })).id
      : undefined
    let pts = delivery.pts - delivery.ptsCount
    const updates = result.tlMessageIds.map((msgId): tl.RawUpdateMessageReactions => ({
      _: 'updateMessageReactions',
      peer: conversationPeer(session.platformSessionId, displayConversation, directPeerId),
      msgId,
      reactions,
    }))
    // updateMessageReactions 本身不带 pts，账号级 pts 保存在投递记录中用于 difference 与重试排序。
    pts += updates.length
    void pts
    const payload: tl.RawUpdates = {
      _: 'updates', updates, users: reactionUsers.users,
      chats: displayConversation.kind === 'direct' ? [] : [this._makeChat(session.platformSessionId, displayConversation)],
      date: delivery.date, seq: delivery.seq,
    }
    await this._store.setUpdatePayload(eventKey, updateToJson(payload))
    if (await this._send(session.platformSessionId, payload)) await this._store.markUpdatePublished(eventKey)
  }

  private async _publishRead(
    session: PlatformSession,
    committed: Extract<CommittedPlatformEvent, { event: { type: 'read' } }>,
    options: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    const { result } = committed
    const displayConversation = result.conversation.kind === 'channel' && result.conversation.parentId
      ? await this._store.getConversation(session.platformSessionId, result.conversation.parentId)
        ?? { id: result.conversation.parentId, kind: 'channel' as const, title: result.conversation.parentId }
      : result.conversation
    const channelId = displayConversation.kind === 'direct'
      ? undefined
      : stableId(peerTlSeed(session.platformSessionId, displayConversation.id))
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await this._store.getUpdateDelivery(eventKey)
    const nowSeconds = Math.floor(Date.now() / 1000)
    delivery ??= await this._store.prepareUpdateDelivery(
      // 客户端仅用 updateReadChannelInbox 更新已读位置，不会将其纳入频道 pts 队列；若递增频道 pts 会造成后续消息前出现空洞。
      eventKey, session.platformSessionId, channelId === undefined ? 1 : 0,
      nowSeconds, channelId,
    )
    let publishedPayload: tl.RawUpdates | undefined
    if (!delivery.published) {
      let update: tl.TypeUpdate
      if (channelId !== undefined) {
        update = {
          _: 'updateReadChannelInbox', channelId,
          maxId: result.tlMessageId, stillUnreadCount: result.unreadCount,
          pts: delivery.pts,
        }
      } else {
        const platform = this._registry.require(session.platformId)
        const user = await this._store.getUser(session.platformId, displayConversation.id)
          ?? await this._store.upsertUser(session, displayConversation.metadata?.bridgeOwned === true
            ? { id: displayConversation.id, firstName: displayConversation.title }
            : await platform.getUser?.(session, displayConversation.id)
              ?? { id: displayConversation.id, firstName: displayConversation.title })
        update = {
          _: 'updateReadHistoryInbox', peer: { _: 'peerUser', userId: user.id },
          maxId: result.tlMessageId, stillUnreadCount: result.unreadCount,
          pts: delivery.pts, ptsCount: delivery.ptsCount,
        }
      }
      const payload: tl.RawUpdates = {
        _: 'updates', updates: [update], users: [],
        chats: channelId === undefined ? [] : [this._makeChat(session.platformSessionId, displayConversation)],
        date: delivery.date, seq: delivery.seq,
      }
      await this._store.setUpdatePayload(eventKey, updateToJson(payload))
      if (await this._send(
        session.platformSessionId, payload, options.excludeAuthKeyId, options.excludeConnection,
      ) || options.deliveredViaRpc) {
        await this._store.markUpdatePublished(eventKey)
      }
      publishedPayload = payload
    }
    if (result.clearedMentionTlIds?.length) {
      const topMsgId = result.conversation.kind === 'channel' && result.conversation.parentId
        ? await this._store.getOldestTlMessageId(session.platformSessionId, result.conversation.id)
        : undefined
      await this.publishMentionRead(
        session,
        displayConversation,
        result.clearedMentionTlIds,
        topMsgId,
        options.excludeConnection,
      )
    }
    return publishedPayload
  }

  private async _publishMessage(
    session: PlatformSession,
    committed: Exclude<CommittedPlatformEvent, {
      event: { type: 'message-delete' | 'message-reactions' | 'read' | 'voice-call' }
    }>,
    options: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    const { event, result } = committed
    await this._blockedPeers?.ensureLoaded(session.platformSessionId)
    if (await this._blockedPeers?.hidesMessage(session.platformSessionId, event.message, this._store)) {
      this._onTrace?.(
        'update publish skipped session=%s message=%s reason=blocked-content',
        session.platformSessionId, event.message.id,
      )
      return
    }
    const visibleMessage = this._blockedPeers?.filterMessageReactions(
      session.platformSessionId, event.message,
    ) ?? event.message
    this._registerReactions?.(session, visibleMessage)
    const isEdit = event.type === 'message-edit'
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await this._store.getUpdateDelivery(eventKey)
    // 实时消息若与历史拉取并发，入库时可能显示未变更，但仍需生成对应的 Telegram update；仅未变更的编辑事件可直接跳过。
    if (!delivery && isEdit && !result.created && !result.changed && !options.forceDelivery) {
      this._onTrace?.('update publish skipped eventKey=%s reason=unchanged-message', eventKey)
      return
    }
    const displayConversation = event.conversation.kind === 'channel' && event.conversation.parentId
      ? await this._store.getConversation(session.platformSessionId, event.conversation.parentId)
        ?? { id: event.conversation.parentId, kind: 'channel' as const, title: event.conversation.parentId }
      : event.conversation
    const channelId = displayConversation.kind === 'direct'
      ? undefined
      : stableId(peerTlSeed(session.platformSessionId, displayConversation.id))
    delivery ??= await this._store.prepareUpdateDelivery(
      eventKey, session.platformSessionId,
      result.projection.length + result.removedTlMessageIds.length,
      event.message.timestamp, channelId,
    )
    if (delivery.published) {
      this._onTrace?.('update publish skipped eventKey=%s reason=already-published', eventKey)
      const payload = delivery.payload ? updateFromJson(delivery.payload) : undefined
      return payload && (options.messageRandomIds?.length || options.messageReplyToTopId)
        ? withSendReconciliation(payload, options.messageRandomIds, options.messageReplyToTopId)
        : payload
    }
    this._onTrace?.(
      'update delivery prepared eventKey=%s pts=%d ptsCount=%d seq=%d projection=%d created=%s changed=%s',
      eventKey, delivery.pts, delivery.ptsCount, delivery.seq, result.projection.length,
      result.created, result.changed,
    )
    const topicId = event.conversation.kind === 'channel' && event.conversation.parentId
      ? await this._store.getOldestTlMessageId(session.platformSessionId, event.conversation.id)
      : undefined
    const platform = this._registry.require(session.platformId)
    const selfProfile = await platform.getUser?.(session, session.userId)
      ?? {
        id: session.userId,
        firstName: String(session.metadata.firstName ?? 'Bridge'),
        lastName: session.metadata.lastName as string | undefined,
        username: session.metadata.username as string | undefined,
        metadata: session.metadata,
      }
    const senderProfile = event.message.sender
      ?? await platform.getUser?.(session, event.message.senderId)
      ?? { id: event.message.senderId, firstName: event.message.senderId }
    const selfRow = await this._store.upsertUser(session, selfProfile)
    const senderRow = event.message.senderId === session.userId
      ? selfRow
      : await this._store.upsertUser(session, senderProfile)
    const directPeerRow = displayConversation.kind === 'direct'
      ? await this._store.getUser(session.platformId, displayConversation.id)
        ?? await this._store.upsertUser(session, displayConversation.metadata?.bridgeOwned === true
          ? { id: displayConversation.id, firstName: displayConversation.title }
          : await platform.getUser?.(session, displayConversation.id)
            ?? { id: displayConversation.id, firstName: displayConversation.title })
      : undefined
    const reactionUsers = await this._hydrateReactionUsers(session, visibleMessage)
    const userIds = new Map([selfRow, senderRow, ...(directPeerRow ? [directPeerRow] : [])]
      .map((row) => [row.platformUserId, row.id]))
    for (const [id, tlId] of reactionUsers.ids) userIds.set(id, tlId)
    const noticeUsers = await this._hydrateServiceActionMembers(session, visibleMessage, userIds.keys())
    for (const [id, tlId] of noticeUsers.ids) userIds.set(id, tlId)
    const mentionUsers = await this._hydrateMentionUsers(session, visibleMessage, userIds.keys())
    for (const [id, tlId] of mentionUsers.ids) userIds.set(id, tlId)
    let pts = delivery.pts - delivery.ptsCount
    const addedTlMessageIds = new Set(result.addedTlMessageIds)
    const updates: tl.TypeUpdate[] = []
    const projectionChats: tl.TypeChat[] = []
    for (const part of result.projection) {
      const projected = await this._store.findProjectedByTlId(
        session.platformSessionId, part.tlMessageId, event.conversation.id,
      )
      if (!projected) {
        this._onTrace?.(
          'update projection missing eventKey=%s conversation=%s tlMessageId=%d ordinal=%d',
          eventKey, event.conversation.id, part.tlMessageId, part.ordinal,
        )
        continue
      }
      const media = projected.media.find((item) => item.id === part.mediaId)
      const qqReplySequence = qqReplySequenceFromMetadata(projected.source.metadata)
      const nativeReplyTo = qqReplySequence === undefined
        ? telegramReplyToMessageId(projected.source)
        : undefined
      let replied = projected.source.replyToId
        ? await this._store.findProjectedByPlatformId(
            session.platformSessionId, event.conversation.id, projected.source.replyToId,
          )
        : undefined
      if (!replied && qqReplySequence !== undefined) {
        replied = await this._store.findProjectedByNativeSequence(
            session.platformSessionId, event.conversation.id, qqReplySequence,
        )
      }
      if (!replied && nativeReplyTo) {
        replied = await this._store.findProjectedByTlId(
          session.platformSessionId, nativeReplyTo, event.conversation.id,
        )
      }
      if (!replied && projected.source.replyToId && platform.getMessage) {
        try {
          const target = await platform.getMessage(
            session, { id: event.conversation.id }, projected.source.replyToId,
          )
          if (target) {
            await this._store.ingest(session, event.conversation, target, { allocation: 'history' })
            replied = await this._store.findProjectedByPlatformId(
              session.platformSessionId, event.conversation.id, projected.source.replyToId,
            )
          }
        } catch (error) {
          this._onTrace?.(
            'reply target backfill failed conversation=%s message=%s target=%s error=%s',
            event.conversation.id, projected.source.id, projected.source.replyToId, String(error),
          )
        }
      }
      // QQ 灰条与所附着的正文共用同一个 msgSeq，回复该位置时可能指向灰条 ID，需重定向回正文消息。
      if (replied) replied = await this._store.preferContentReplyTarget(session.platformSessionId, replied)
      const mentioned = event.conversation.kind !== 'direct'
        && part.ordinal === 0 && projected.source.outgoing !== true && (
        messageMentionsUser(projected.source, session.userId, sessionNumericUserId(session))
        || replied?.source.outgoing === true
      )
      if (part.ordinal === 0) {
        await this._store.setMessageMentioned(
          session.platformSessionId,
          event.conversation.id,
          part.tlMessageId,
          mentioned,
          true,
        )
      }
      const draft: import('./projection/pipeline.js').MessageProjectionDraft = {
        source: projected.source,
        chats: [] as tl.TypeChat[],
      }
      const fallback = async () => {
        const projectedSource = draft.source as IMMessage
        // 仅按需加载当前投影（含中间件改写后）引用到的用户，避免全表扫描。
        const referenced = new Set<string>()
        for (const item of projectedSource.content.parts) {
          if (item.type !== 'text') continue
          for (const entity of item.entities ?? []) {
            if (entity.type === 'mention' && !userIds.has(entity.userId)) referenced.add(entity.userId)
          }
        }
        for (const reaction of projectedSource.reactionContext?.reactions ?? []) {
          for (const actor of reaction.recentActors ?? []) {
            if (!userIds.has(actor.userId)) referenced.add(actor.userId)
          }
        }
        for (const row of await this._store.readUsers(session.platformId, [...referenced])) {
          userIds.set(row.platformUserId, row.id)
        }
        const projectedSticker = projectedSource.content.parts.find((item) => item.type === 'sticker')
        const projectedCard = projectedSource.content.parts.find((item) => item.type === 'card')
        // 与历史投影一致：缓存里已有预览就直接画卡片，否则先挂链接、抓完再补一条编辑事件。
        const linkPreview = part.ordinal === 0 && this._linkPreviews
          ? await this._linkPreviews.previewFor(projectedSource, this._dcId, () =>
              this._onLinkPreviewReady?.(session, event.conversation, projectedSource))
          : undefined
        const richMessage = draft.richMessage ?? makeTlArticleMedia(
          projectedSource, projected.media, this._dcId, {
            userId: (platformUserId) => requiredUserId(userIds, platformUserId),
            customEmojiId: (definition) => this._inlineDocumentId(
              session, projectedSource.conversationId, definition,
            ),
          },
        ) ?? makeTlMarkdownArticle(projectedSource, this._dcId, this._cardThumbnails)
        return {
          message: projectTlMessage({
            platformSessionId: session.platformSessionId,
            conversation: displayConversation,
            source: projectedSource,
            tlId: part.tlMessageId,
            ordinal: part.ordinal,
            groupedId: part.groupedId ?? undefined,
            fromId: { _: 'peerUser', userId: projectedSource.outgoing ? selfRow.id : senderRow.id },
            peerId: directPeerRow ? { _: 'peerUser', userId: directPeerRow.id } : undefined,
            richMessage,
            media: richMessage ? undefined : (draft.media ?? (media
              ? makeTlMessageMedia(media, projectedSource.timestamp, this._dcId)
              : projectedSticker?.type === 'sticker'
                ? (stickerSharesMessage(projectedSource)
                    ? demoteStickerMedia(
                        this._projectSticker?.(session, projectedSticker.sticker),
                        projectedSticker.sticker.title || `${projectedSticker.sticker.stickerId}.png`,
                      )
                    : this._projectSticker?.(session, projectedSticker.sticker))
                : projectedCard?.type === 'card'
                  ? makeTlCardPreview(projectedCard.card, this._dcId, this._cardThumbnails)
                  : linkPreview)),
            entities: draft.entities ?? makeMessageEntities(
              projectedSource, userIds,
              (definition) => this._inlineDocumentId(session, projectedSource.conversationId, definition),
            ),
            reactions: projectedSource.reactionContext?.reactions.length
              ? makeMessageReactions(
                  this._blockedPeers?.filterMessageReactions(session.platformSessionId, projectedSource)
                    ?? projectedSource,
                  session.platformSessionId,
                  (userId) => userIds.get(userId),
                  platform.capabilities.reactions?.actorList === true,
                  session.userId,
                )
              : undefined,
            topicId,
            replyToTlId: replied?.parts[0]?.tlMessageId ?? nativeReplyTo,
            mentioned,
            unreadMention: mentioned,
            recalled: projectedSource.recalled,
            recalledVisible: projectedSource.recalled && this._recalledMessageMode === 'show',
            userId: (platformUserId) => userIds.get(platformUserId),
          }),
          chats: draft.chats,
        }
      }
      const rendered = this._messageProjection
        ? await this._messageProjection.project({
            mode: 'update',
            platform,
            session,
            target: {
              conversation: displayConversation,
              peer: directPeerRow
                ? { _: 'peerUser', userId: directPeerRow.id }
                : { _: 'peerChannel', channelId: channelId! },
              title: displayConversation.title,
            },
            tlMessageId: part.tlMessageId,
            ordinal: part.ordinal,
            storedMessageId: part.messageId,
            draft,
          }, fallback)
        : await fallback()
      const message = rendered.message
      projectionChats.push(...rendered.chats)
      updates.push({
        _: isEdit && !addedTlMessageIds.has(part.tlMessageId)
          ? event.conversation.kind !== 'direct' ? 'updateEditChannelMessage' : 'updateEditMessage'
          : event.conversation.kind !== 'direct' ? 'updateNewChannelMessage' : 'updateNewMessage',
        message,
        pts: ++pts,
        ptsCount: 1,
      } as tl.TypeUpdate)
    }
    if (isEdit && result.removedTlMessageIds.length) {
      updates.push(channelId === undefined
        ? {
            _: 'updateDeleteMessages', messages: result.removedTlMessageIds,
            pts: delivery.pts, ptsCount: result.removedTlMessageIds.length,
          }
        : {
            _: 'updateDeleteChannelMessages', channelId, messages: result.removedTlMessageIds,
            pts: delivery.pts, ptsCount: result.removedTlMessageIds.length,
          })
    }
    if (!updates.length) {
      // 已预留 pts 但未生成任何 update 时需立即释放，防止残留在队列中阻塞 difference 游标。
      await this._releaseAbandonedDelivery(eventKey, session)
      this._onTrace?.('update publish skipped eventKey=%s reason=no-projected-updates', eventKey)
      return
    }

    const sender = toUser(senderRow)
    const self = toUser(selfRow)
    const selfUser = makeUser({
      id: selfRow.id, self: true, premium: true,
      firstName: self.firstName, lastName: self.lastName, username: self.username,
      phone: session.virtualPhone,
      photo: self.avatar ? makeUpdateAvatar(self.avatar.id, this._dcId, 'user') : undefined,
    })
    const users = uniqueUpdateUsers(senderRow.id === selfRow.id
      ? [selfUser, ...reactionUsers.users, ...noticeUsers.users, ...mentionUsers.users]
      : [selfUser, makeUser({
          id: senderRow.id,
          bot: sender.metadata?.bot === true || undefined,
          firstName: sender.firstName,
          lastName: sender.lastName,
          username: sender.username,
          photo: sender.avatar ? makeUpdateAvatar(sender.avatar.id, this._dcId, 'user') : undefined,
        }), ...reactionUsers.users, ...noticeUsers.users, ...mentionUsers.users])
    const chats = [
      ...(displayConversation.kind === 'direct'
        ? []
        : [this._makeChat(session.platformSessionId, displayConversation, topicId !== undefined)]),
      ...projectionChats,
    ]
    const payload: tl.RawUpdates = {
      _: 'updates', updates, users, chats, date: delivery.date, seq: delivery.seq,
    }
    await this._store.setUpdatePayload(eventKey, updateToJson(payload))
    const deliveredPayload = options.messageRandomIds?.length || options.messageReplyToTopId
      ? withSendReconciliation(payload, options.messageRandomIds, options.messageReplyToTopId)
      : payload
    this._onTrace?.(
      'update payload stored eventKey=%s updates=%d types=%s pts=%d seq=%d',
      eventKey, updates.length, updates.map((update) => update._).join(','), delivery.pts, delivery.seq,
    )
    if (await this._send(
      session.platformSessionId, deliveredPayload, options.excludeAuthKeyId, options.excludeConnection,
    ) || options.deliveredViaRpc) {
      await this._store.markUpdatePublished(eventKey)
      this._onTrace?.('update published eventKey=%s session=%s', eventKey, session.platformSessionId)
    } else {
      this._onTrace?.(
        'update pending eventKey=%s session=%s reason=no-live-auth-connection',
        eventKey, session.platformSessionId,
      )
    }
    return deliveredPayload
  }

  private async _publishDelete(
    session: PlatformSession,
    committed: Extract<CommittedPlatformEvent, { event: { type: 'message-delete' } }>,
    options: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    const { event, result } = committed
    const eventKey = platformEventUpdateKey(session, committed)!
    let delivery = await this._store.getUpdateDelivery(eventKey)
    if (!delivery && !result.changed) return
    if (!result.tlMessageIds.length) return
    const displayConversation = event.conversation.kind === 'channel' && event.conversation.parentId
      ? await this._store.getConversation(session.platformSessionId, event.conversation.parentId)
        ?? { id: event.conversation.parentId, kind: 'channel' as const, title: event.conversation.parentId }
      : event.conversation
    const channelId = displayConversation.kind === 'direct'
      ? undefined
      : stableId(peerTlSeed(session.platformSessionId, displayConversation.id))
    delivery ??= await this._store.prepareUpdateDelivery(
      eventKey, session.platformSessionId, result.tlMessageIds.length, event.timestamp, channelId,
    )
    if (delivery.published) return delivery.payload ? updateFromJson(delivery.payload) : undefined
    const update = event.conversation.kind !== 'direct'
      ? {
          _: 'updateDeleteChannelMessages',
          channelId: stableId(peerTlSeed(session.platformSessionId, displayConversation.id)),
          messages: result.tlMessageIds,
          pts: delivery.pts,
          ptsCount: delivery.ptsCount,
        }
      : {
          _: 'updateDeleteMessages',
          messages: result.tlMessageIds,
          pts: delivery.pts,
          ptsCount: delivery.ptsCount,
        }
    const payload: tl.RawUpdates = {
      _: 'updates', updates: [update as tl.TypeUpdate],
      users: [],
      chats: displayConversation.kind === 'direct'
        ? []
        : [this._makeChat(session.platformSessionId, displayConversation, !!event.conversation.parentId)],
      date: delivery.date,
      seq: delivery.seq,
    }
    await this._store.setUpdatePayload(eventKey, updateToJson(payload))
    if (await this._send(
      session.platformSessionId, payload, options.excludeAuthKeyId, options.excludeConnection,
    ) || options.deliveredViaRpc) {
      await this._store.markUpdatePublished(eventKey)
    }
    return payload
  }

  private _makeChat(platformSessionId: string, conversation: IMConversation, forum = false): tl.TypeChat {
    return makeUpdateChat(platformSessionId, conversation, forum, this._dcId)
  }

  /**
   * 清理发布中途失败或进程重启留下的无 payload 预留记录。
   * difference 遇到未完成的记录必须停下等待；若不清理无主记录，所有设备都会卡在前一个 pts 并反复重放频道消息。
   */
  private async _withoutAbandonedDeliveries(
    deliveries: readonly UpdateDelivery[],
  ): Promise<UpdateDelivery[]> {
    if (!deliveries.some((delivery) => !delivery.payload)) return [...deliveries]
    const kept: UpdateDelivery[] = []
    for (const delivery of deliveries) {
      if (delivery.payload) {
        kept.push(delivery)
        continue
      }
      if (await this._store.discardAbandonedUpdateDelivery(delivery.eventKey)) {
        this._onTrace?.(
          'abandoned update delivery dropped session=%s scope=%s pts=%d',
          delivery.platformSessionId, delivery.scope, delivery.pts,
        )
        continue
      }
      const settled = await this._store.getUpdateDelivery(delivery.eventKey)
      if (settled) kept.push(settled)
    }
    return kept
  }

  /** 短暂等待正在构建 payload 的投递，避免慢发布导致客户端拿到分片后立即循环请求 difference。 */
  private async _awaitPendingDelivery(delivery: UpdateDelivery): Promise<void> {
    const deadline = Date.now() + PENDING_DELIVERY_WAIT_MS
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, PENDING_DELIVERY_POLL_MS))
      const current = await this._store.getUpdateDelivery(delivery.eventKey)
      if (!current || current.payload) return
    }
  }

  private async _send(
    platformSessionId: string,
    payload: tl.RawUpdates,
    excludeAuthKeyId?: string,
    excludeConnection?: ServerConnection,
  ): Promise<boolean> {
    const bindings = await this._database.get('mtproto_auth_binding', { platformSessionId })
    let delivered = 0
    let missed = 0
    this._onTrace?.(
      'update send start session=%s bindings=%d updates=%d types=%s',
      platformSessionId, bindings.length, payload.updates.length,
      payload.updates.map((update) => update._).join(','),
    )
    for (const binding of bindings) {
      if (!excludeConnection && binding.authKeyId === excludeAuthKeyId) continue
      const connections = this._sendUpdate(hexBytes(binding.authKeyId), payload, excludeConnection)
      if (connections > 0) {
        delivered += connections
      } else {
        missed++
      }
      this._onTrace?.(
        'update send binding session=%s authKey=%s connections=%d',
        platformSessionId, binding.authKeyId, connections,
      )
    }
    this._onTrace?.(
      'update send complete session=%s bindings=%d connections=%d missed=%d',
      platformSessionId, bindings.length, delivered, missed,
    )
    return delivered > 0
  }

  requestRecovery(rpc: Pick<ServerRpcContext, 'connection' | 'sendUpdate' | 'afterResponse'>): void {
    const send = () => {
      if (!rpc.connection.closed) rpc.sendUpdate({ _: 'updatesTooLong' })
    }
    // 必须在当前 RPC 响应发出后再推送 updatesTooLong，避免抢在响应前到达。
    if (rpc.afterResponse) rpc.afterResponse(send)
    else send()
  }

  async getState(platformSessionId: string): Promise<tl.updates.RawState> {
    const state = await this._store.getUpdateState(platformSessionId)
    return {
      _: 'updates.state', pts: state.pts, qts: state.qts,
      date: state.date, seq: state.seq, unreadCount: 0,
    }
  }

  async getDifference(
    platformSessionId: string,
    request: tl.updates.RawGetDifferenceRequest,
  ): Promise<tl.updates.TypeDifference> {
    const state = await this.getState(platformSessionId)
    let deliveries = await this._withoutAbandonedDeliveries(
      await this._store.getUpdateDeliveriesAfter(platformSessionId, request.pts),
    )
    if (deliveries.length && !deliveries[0].payload) {
      await this._awaitPendingDelivery(deliveries[0])
      deliveries = await this._withoutAbandonedDeliveries(
        await this._store.getUpdateDeliveriesAfter(platformSessionId, request.pts),
      )
    }
    // 频道 pts 独立于账号 pts，需按 date 聚合出变更过的频道作用域，不能逐条扫描完整日志。
    const channelScopes = await this._store.getChangedChannelScopes(platformSessionId, request.date)
    // 频道已读（updateReadChannelInbox）与频道提及已读（updateChannelReadMessagesContents）不推进频道 pts，
    // 需在账号级 getDifference 中按 date 补发，否则离线/断连重连设备永远拉不到这些状态变更。
    const ptslessChannelDeliveries = await this._store.getPtslessChannelUpdatesSince(
      platformSessionId, request.date, CHANNEL_SYNC_PAGE,
    )
    const channelReadUpdates = new Map<number, tl.RawUpdateReadChannelInbox>()
    const channelMentionReadUpdates = new Map<string, {
      channelId: number
      topMsgId?: number
      messages: Set<number>
    }>()
    const channelSyncChats = new Map<string, tl.TypeChat>()
    for (const delivery of ptslessChannelDeliveries) {
      if (!delivery.payload) continue
      const payload = updateFromJson(delivery.payload)
      let matched = false
      for (const update of payload.updates) {
        if (update._ === 'updateReadChannelInbox') {
          matched = true
          const existing = channelReadUpdates.get(update.channelId)
          if (!existing || update.maxId >= existing.maxId) {
            channelReadUpdates.set(update.channelId, update)
          }
        } else if (update._ === 'updateChannelReadMessagesContents') {
          matched = true
          const key = `${update.channelId}:${update.topMsgId ?? 0}`
          let bucket = channelMentionReadUpdates.get(key)
          if (!bucket) {
            bucket = { channelId: update.channelId, topMsgId: update.topMsgId, messages: new Set() }
            channelMentionReadUpdates.set(key, bucket)
          }
          for (const msgId of update.messages) bucket.messages.add(msgId)
        }
      }
      if (matched) {
        for (const chat of payload.chats) channelSyncChats.set(`${chat._}:${chat.id}`, chat)
      }
    }
    const hasChannelSyncUpdates = channelReadUpdates.size > 0 || channelMentionReadUpdates.size > 0
    if (!deliveries.length && !channelScopes.length && !hasChannelSyncUpdates && request.pts === state.pts) {
      return { _: 'updates.differenceEmpty', date: state.date, seq: state.seq }
    }
    const requestedLimit = request.ptsLimit ?? request.ptsTotalLimit ?? 100
    // 遇到尚未写入 payload 的预留记录时必须截断，防止客户端永久跳过该 pts。
    const firstIncomplete = deliveries.findIndex((delivery) => !delivery.payload)
    const readyDeliveries = firstIncomplete < 0 ? deliveries : deliveries.slice(0, firstIncomplete)
    const page = readyDeliveries.slice(0, Math.max(1, Math.min(requestedLimit, 100)))
    const newMessages: tl.TypeMessage[] = []
    const otherUpdates: tl.TypeUpdate[] = []
    const chats = new Map<string, tl.TypeChat>()
    const users = new Map<string, tl.TypeUser>()
    for (const delivery of page.filter((delivery) => delivery.payload)) {
      const payload = updateFromJson(delivery.payload)
      for (const update of payload.updates) {
        if (update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage') {
          newMessages.push(update.message)
        } else {
          otherUpdates.push(update)
        }
      }
      for (const chat of payload.chats) chats.set(`${chat._}:${chat.id}`, chat)
      for (const user of payload.users) users.set(`${user._}:${user.id}`, user)
    }
    // 为每个变更频道下发 updateChannelTooLong，触发客户端对比本地频道 pts 并主动拉取缺失消息。
    const changedChannels = new Map<number, number>()
    for (const scope of channelScopes) {
      const channelId = channelScopeId(scope.scope)
      if (channelId === undefined) continue
      changedChannels.set(channelId, Math.max(changedChannels.get(channelId) ?? 0, scope.pts))
    }
    // 若客户端本地尚无该频道的会话记录，Telegram Desktop 会挂起 updateChannelTooLong，而会话列表又要等 difference 结束才会加载，造成死锁。
    // 这里像官方服务端一样随响应附带一页频道消息（未覆盖到的变更频道各补最新一条），让会话在标记处理前就已存在。
    const mergeChannelPayload = (delivery: UpdateDelivery) => {
      const payload = updateFromJson(delivery.payload!)
      for (const update of payload.updates) {
        if (update._ === 'updateNewChannelMessage') newMessages.push(update.message)
      }
      for (const chat of payload.chats) chats.set(`${chat._}:${chat.id}`, chat)
      for (const user of payload.users) users.set(`${user._}:${user.id}`, user)
    }
    if (channelScopes.length) {
      const mirroredChannels = new Set<string>()
      for (const delivery of await this._store.getChannelUpdateDeliveriesSince(
        platformSessionId, request.date, CHANNEL_MIRROR_PAGE,
      )) {
        if (!delivery.payload || delivery.ptsCount <= 0) continue
        mirroredChannels.add(delivery.scope)
        mergeChannelPayload(delivery)
      }
      for (const scope of channelScopes) {
        if (mirroredChannels.has(scope.scope)) continue
        const channelId = channelScopeId(scope.scope)
        if (channelId === undefined) continue
        const [delivery] = await this._store.getUpdateDeliveriesAfter(
          platformSessionId, Math.max(0, scope.pts - 1), 1, channelId,
        )
        if (!delivery?.payload) continue
        mergeChannelPayload(delivery)
      }
    }
    if (hasChannelSyncUpdates) {
      const staleReadChannels = new Set<number>()
      for (const [channelId, update] of channelReadUpdates) {
        const latestPts = changedChannels.get(channelId)
        if (latestPts !== undefined && latestPts > update.pts) staleReadChannels.add(channelId)
      }
      const currentUnreadByChannel = new Map<number, number>()
      if (staleReadChannels.size) {
        for (const row of await this._store.listConversationUnreads(platformSessionId)) {
          const id = stableId(peerTlSeed(platformSessionId, row.platformConversationId))
          if (staleReadChannels.has(id)) currentUnreadByChannel.set(id, row.unreadCount)
        }
      }
      for (const [channelId, update] of channelReadUpdates) {
        const latestPts = changedChannels.get(channelId)
        if (latestPts !== undefined && latestPts > update.pts) {
          otherUpdates.push({
            ...update,
            pts: latestPts,
            stillUnreadCount: currentUnreadByChannel.get(channelId) ?? update.stillUnreadCount,
          })
        } else {
          otherUpdates.push(update)
        }
      }
      for (const bucket of channelMentionReadUpdates.values()) {
        const messages = [...bucket.messages].sort((left, right) => left - right)
        if (!messages.length) continue
        otherUpdates.push({
          _: 'updateChannelReadMessagesContents',
          channelId: bucket.channelId,
          ...(bucket.topMsgId !== undefined ? { topMsgId: bucket.topMsgId } : {}),
          messages,
        })
      }
      for (const [key, chat] of channelSyncChats) {
        if (!chats.has(key)) chats.set(key, chat)
      }
    }
    otherUpdates.push(...[...changedChannels].map(([channelId, pts]): tl.RawUpdateChannelTooLong => ({
      _: 'updateChannelTooLong', channelId, pts,
    })))
    for (const delivery of page) await this._store.markUpdatePublished(delivery.eventKey)
    const difference = {
      newMessages, newEncryptedMessages: [], otherUpdates,
      chats: [...chats.values()], users: [...users.values()],
    }
    if (!page.length && deliveries.length) {
      const pending = deliveries[0]
      return {
        _: 'updates.differenceSlice', ...difference,
        intermediateState: {
          _: 'updates.state', pts: request.pts, qts: request.qts,
          date: request.date, seq: Math.max(0, pending.seq - 1), unreadCount: 0,
        },
      }
    }
    if (page.length < deliveries.length) {
      const last = page.at(-1)!
      return {
        _: 'updates.differenceSlice', ...difference,
        intermediateState: {
          _: 'updates.state', pts: last.pts, qts: state.qts,
          date: last.date, seq: last.seq, unreadCount: 0,
        },
      }
    }
    return { _: 'updates.difference', ...difference, state }
  }

  /**
   * 判断能否从客户端的 `pts` 连续补齐该频道的更新。
   *
   * `updates.channelDifferenceTooLong` 的契约语义是「从该 pts 起的更新已被删除」，三种情况都属于此：
   * - 客户端 pts 早于保留窗口（或中间缺口）：对应 delivery 已被清理，继续返回窗口内最旧的一页，
   *   客户端会把 pts 静默跳到页尾，等于永久丢掉这段消息。
   * - 客户端 pts 超过服务端最新 pts：本地状态比服务端新，只能重建。
   * - 落后条数超过 {@link CHANNEL_DIFFERENCE_MAX_PENDING}：虽然连续可补，但逐页灌进去代价过大。
   */
  private _channelResetReason(
    pts: number,
    latestPts: number,
    deliveries: readonly UpdateDelivery[],
  ): 'client-ahead' | 'pruned' | 'backlog' | undefined {
    if (pts > latestPts) return 'client-ahead'
    if (pts === latestPts) return undefined
    let cursor = pts
    for (const delivery of deliveries) {
      // `ptsCount` 为 0 的更新（例如频道已读内容）不推进 pts，可以跳过。
      if (delivery.ptsCount <= 0) continue
      if (delivery.pts - delivery.ptsCount !== cursor) return 'pruned'
      cursor = delivery.pts
    }
    if (!deliveries.length) return 'pruned'
    if (latestPts - pts > CHANNEL_DIFFERENCE_MAX_PENDING) return 'backlog'
    return undefined
  }

  async getChannelDifference(
    platformSessionId: string,
    request: tl.updates.RawGetChannelDifferenceRequest,
    /**
     * 客户端落后太多时构造 `updates.channelDifferenceTooLong`（需要 dialog 物化，由 RPC 层提供）。
     * 缺省时退回逐条补齐的旧行为，但那段更新会缺失。
     */
    buildTooLong?: (
      channelId: number,
      latestPts: number,
    ) => Promise<tl.updates.RawChannelDifferenceTooLong | undefined>,
  ): Promise<tl.updates.TypeChannelDifference> {
    if (request.channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
    const channelId = request.channel.channelId
    const state = await this._store.getChannelUpdateState(platformSessionId, channelId)
    const deliveries = await this._withoutAbandonedDeliveries(
      await this._store.getUpdateDeliveriesAfter(platformSessionId, request.pts, 101, channelId),
    )
    const resetReason = this._channelResetReason(request.pts, state.pts, deliveries)
    if (resetReason) {
      const reset = await buildTooLong?.(channelId, state.pts)
      if (reset) {
        this._onTrace?.(
          'channel difference reset channel=%d pts=%d latestPts=%d reason=%s',
          channelId, request.pts, state.pts, resetReason,
        )
        return reset
      }
      this._onTrace?.(
        'channel difference gap without reset channel=%d pts=%d latestPts=%d reason=%s',
        channelId, request.pts, state.pts, resetReason,
      )
    }
    if (!deliveries.length) {
      return {
        _: 'updates.channelDifferenceEmpty', final: true, pts: state.pts,
        timeout: CHANNEL_POLL_TIMEOUT_SECONDS,
      }
    }
    // 遇到尚未写入 payload 的预留记录时截断，避免客户端跳过未完成发布的 pts。
    const firstIncomplete = deliveries.findIndex((delivery) => !delivery.payload)
    const readyDeliveries = firstIncomplete < 0 ? deliveries : deliveries.slice(0, firstIncomplete)
    const page = readyDeliveries.slice(0, Math.max(1, Math.min(request.limit, 100)))
    if (!page.length) {
      // final=false 会让客户端立即发起下一次请求；这里返回 final=true 配合短 timeout，等待 payload 写完。
      return {
        _: 'updates.channelDifferenceEmpty', final: true, pts: request.pts,
        timeout: PENDING_CHANNEL_POLL_TIMEOUT_SECONDS,
      }
    }
    const newMessages: tl.TypeMessage[] = []
    const otherUpdates: tl.TypeUpdate[] = []
    const chats = new Map<string, tl.TypeChat>()
    const users = new Map<string, tl.TypeUser>()
    for (const delivery of page.filter((delivery) => delivery.payload)) {
      const payload = updateFromJson(delivery.payload)
      for (const update of payload.updates) {
        if (update._ === 'updateNewChannelMessage') newMessages.push(update.message)
        else otherUpdates.push(update)
      }
      for (const chat of payload.chats) chats.set(`${chat._}:${chat.id}`, chat)
      for (const user of payload.users) users.set(`${user._}:${user.id}`, user)
    }
    for (const delivery of page) await this._store.markUpdatePublished(delivery.eventKey)
    return {
      _: 'updates.channelDifference', final: page.length === readyDeliveries.length,
      timeout: firstIncomplete < 0 ? CHANNEL_POLL_TIMEOUT_SECONDS : PENDING_CHANNEL_POLL_TIMEOUT_SECONDS,
      pts: page.at(-1)?.pts ?? state.pts,
      newMessages, otherUpdates, chats: [...chats.values()], users: [...users.values()],
    }
  }
}

type CommittedMessageEvent = Extract<CommittedPlatformEvent, { event: { type: 'message' } }>

function channelScopeId(scope: string): number | undefined {
  if (!scope.startsWith('channel:')) return undefined
  const channelId = Number(scope.slice('channel:'.length))
  return Number.isSafeInteger(channelId) ? channelId : undefined
}

function platformEventUpdateKey(
  session: PlatformSession,
  committed: CommittedPlatformEvent,
): string | undefined {
  const prefix = session.platformSessionId
  switch (committed.event.type) {
    case 'message':
      return `${prefix}:message:${(committed as CommittedMessageEvent).result.message.id}`
    case 'message-edit':
      return `${prefix}:edit:${committed.event.eventId}`
    case 'message-delete':
      return `${prefix}:delete:${committed.event.eventId}`
    case 'message-reactions':
      return `${prefix}:reaction:${committed.event.eventId}`
    case 'read':
      return `${prefix}:read:${committed.event.conversationId}:${committed.event.upToMessageId}`
    default:
      return undefined
  }
}

function committedEventSummary(committed: CommittedPlatformEvent): string {
  const { event } = committed
  if (event.type === 'voice-call') {
    return `type=voice-call signal=${event.signal} media=${event.media} conversation=${event.conversation.id}`
  }
  const { result } = committed as Exclude<CommittedPlatformEvent, { event: { type: 'voice-call' } }>
  if (event.type === 'message' || event.type === 'message-edit') {
    const ingest = result as import('./message-store.js').IngestResult
    return `type=${event.type} conversation=${event.conversation.id} message=${event.message.id} created=${ingest.created} changed=${ingest.changed} projection=${ingest.projection.length}`
  }
  if (event.type === 'message-delete') {
    const deletion = result as import('./message-store.js').DeleteResult
    return `type=message-delete conversation=${event.conversation.id} eventId=${event.eventId} changed=${deletion.changed} tlMessages=${deletion.tlMessageIds.length}`
  }
  if (event.type === 'read') {
    const read = result as import('./message-store.js').ReadResult
    return `type=read conversation=${event.conversationId} message=${event.upToMessageId} unread=${read.unreadCount}`
  }
  const reactions = result as import('./message-store.js').ReactionResult
  return `type=message-reactions conversation=${event.conversation.id} eventId=${event.eventId} changed=${reactions.changed} tlMessages=${reactions.tlMessageIds.length}`
}

export function makeMessageEntities(
  message: IMMessage,
  userIds: ReadonlyMap<string, number>,
  resolveDocumentId: (definition: IMReactionDefinition) => number | undefined,
): tl.TypeMessageEntity[] | undefined {
  const entities: tl.TypeMessageEntity[] = []
  const rendered = message.content.parts.flatMap((part) => {
    const text = messagePartText(part)
    return text ? [{ part, text }] : []
  })
  let base = 0
  for (const [index, { part, text }] of rendered.entries()) {
    for (const entity of part.type === 'text' ? part.entities ?? [] : []) {
      if (entity.offset < 0 || entity.length <= 0 || entity.offset + entity.length > text.length) continue
      if (entity.type === 'mention') {
        // UTF-16 码元偏移：补充平面字符（emoji、生僻字）在 JS 下标里只算 1，Telegram 按代理对计 2。
        entities.push({
          _: 'messageEntityMentionName',
          offset: base + utf16PrefixUnits(text, entity.offset),
          length: utf16PrefixUnits(text, entity.offset + entity.length) - utf16PrefixUnits(text, entity.offset),
          userId: requiredUserId(userIds, entity.userId),
        })
      } else if (entity.type === 'text-link') {
        entities.push({
          _: 'messageEntityTextUrl', offset: base + entity.offset, length: entity.length,
          url: entity.url,
        })
      } else if (entity.type === 'bold') {
        entities.push({ _: 'messageEntityBold', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'italic') {
        entities.push({ _: 'messageEntityItalic', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'underline') {
        entities.push({ _: 'messageEntityUnderline', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'strikethrough') {
        entities.push({ _: 'messageEntityStrike', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'code') {
        entities.push({ _: 'messageEntityCode', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'pre') {
        entities.push({
          _: 'messageEntityPre', offset: base + entity.offset, length: entity.length,
          language: entity.language ?? '',
        })
      } else if (entity.type === 'blockquote') {
        entities.push({ _: 'messageEntityBlockquote', offset: base + entity.offset, length: entity.length })
      } else if (entity.type === 'custom-emoji' && entity.definition.presentation.type === 'custom') {
        const documentId = resolveDocumentId(entity.definition)
        if (documentId !== undefined) entities.push({
          _: 'messageEntityCustomEmoji', offset: base + entity.offset, length: entity.length,
          documentId: Long.fromNumber(documentId),
        })
      }
    }
    if (part.type === 'card') {
      const url = cardUrl(part.card)
      if (url) entities.push({
        _: 'messageEntityTextUrl', offset: base, length: text.length, url,
      })
    }
    base += text.length + (index + 1 < rendered.length ? 1 : 0)
  }
  return entities.length ? entities : undefined
}

/** `endIndex` 按码点下标计数；`slice` 可能把代理对截半，必须逐码点累计 UTF-16 码元。 */
function utf16PrefixUnits(text: string, endIndex: number): number {
  let units = 0
  let index = 0
  for (const char of text) {
    if (index >= endIndex) break
    units += char.codePointAt(0)! > 0xffff ? 2 : 1
    index += 1
  }
  return units
}

function utf16Units(value: string): number {
  let total = 0
  for (const char of value) total += char.codePointAt(0)! > 0xffff ? 2 : 1
  return total
}

function requiredUserId(userIds: ReadonlyMap<string, number>, platformUserId: string): number {
  const id = userIds.get(platformUserId)
  if (id === undefined) throw new Error(`missing persisted platform user ${platformUserId}`)
  return id
}

function makeUpdateChat(platformSessionId: string, conversation: IMConversation, forum = false, dcId = 1): tl.TypeChat {
  const id = stableId(peerTlSeed(platformSessionId, conversation.id))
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
    forum: forum || undefined,
    photo: conversation.avatar
      ? makeUpdateAvatar(conversation.avatar.id, dcId, 'chat')
      : { _: 'chatPhotoEmpty' }, date: 0,
    participantsCount: Number(conversation.metadata?.participantsCount ?? 0),
  }
}

function makeUpdateAvatar(mediaId: string, dcId: number, kind: 'user'): tl.RawUserProfilePhoto
function makeUpdateAvatar(mediaId: string, dcId: number, kind: 'chat'): tl.RawChatPhoto
function makeUpdateAvatar(
  mediaId: string,
  dcId: number,
  kind: 'user' | 'chat',
): tl.RawUserProfilePhoto | tl.RawChatPhoto {
  const photoId = Long.fromNumber(stableId(`avatar:${mediaId}`))
  return kind === 'user'
    ? { _: 'userProfilePhoto', photoId, dcId }
    : { _: 'chatPhoto', photoId, dcId }
}

function hexBytes(value: string): Uint8Array {
  if (value.length % 2) throw new Error('invalid auth key ID')
  const bytes = new Uint8Array(value.length / 2)
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

function withSendReconciliation(
  payload: tl.RawUpdates,
  randomIds: readonly Long[] | undefined,
  replyToTopId: number | undefined,
): tl.RawUpdates {
  let index = 0
  const updates: tl.TypeUpdate[] = []
  for (const update of payload.updates) {
    if (update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage') {
      const randomId = randomIds?.[index++]
      if (randomId) updates.push({ _: 'updateMessageID', id: update.message.id, randomId })
    }
    updates.push(withReplyToTopId(update, replyToTopId))
  }
  return { ...payload, updates }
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

function conversationPeer(platformSessionId: string, conversation: IMConversation, directUserId?: number): tl.TypePeer {
  const id = conversation.kind === 'direct'
    ? directUserId ?? (() => { throw new Error(`missing direct user ID for ${conversation.id}`) })()
    : stableId(peerTlSeed(platformSessionId, conversation.id))
  return conversation.kind === 'direct'
    ? { _: 'peerUser', userId: id }
    : { _: 'peerChannel', channelId: id }
}

function makeMessageReactions(
  message: IMMessage,
  platformSessionId: string,
  resolveUserId?: (platformUserId: string) => number | undefined,
  canSeeList = false,
  selfUserId?: string,
): tl.RawMessageReactions {
  const definitions = new Map((message.reactionContext?.available ?? []).map((item) => [item.key, item]))
  const toReaction = (key: string): tl.TypeReaction | undefined => {
    const definition = definitions.get(key)
    if (!definition) return
    return definition.presentation.type === 'emoji'
      ? { _: 'reactionEmoji', emoticon: definition.presentation.emoticon }
      : { _: 'reactionCustomEmoji', documentId: Long.fromNumber(
          customReactionDocumentId(platformSessionId, definition),
        ) }
  }
  const recentReactions = (message.reactionContext?.reactions ?? []).flatMap((summary) => {
    const reaction = toReaction(summary.key)
    if (!reaction || !resolveUserId) return []
    return (summary.recentActors ?? []).slice(0, 3).flatMap((actor): tl.RawMessagePeerReaction[] => {
      const userId = resolveUserId(actor.userId)
      return userId === undefined ? [] : [{
        _: 'messagePeerReaction',
        my: actor.userId === selfUserId || undefined,
        peerId: { _: 'peerUser', userId },
        date: actor.timestamp ?? message.timestamp,
        reaction,
      }]
    })
  })
  return {
    _: 'messageReactions',
    canSeeList: canSeeList || undefined,
    results: (message.reactionContext?.reactions ?? []).flatMap((summary) => {
      const reaction = toReaction(summary.key)
      return reaction ? [{
        _: 'reactionCount', reaction, count: summary.count,
        chosenOrder: summary.selected ? summary.selectedOrder ?? 0 : undefined,
      } as tl.RawReactionCount] : []
    }),
    recentReactions: recentReactions.length ? recentReactions : undefined,
  }
}

function uniqueUpdateUsers(users: tl.RawUser[]): tl.RawUser[] {
  const unique = new Map<number, tl.RawUser>()
  for (const user of users) if (!unique.has(user.id)) unique.set(user.id, user)
  return [...unique.values()]
}
