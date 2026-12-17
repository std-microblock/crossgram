import { createHash } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import type { ServerConnection } from '@mtproto-relay/mtproto'
import type Long from 'long'
import type { ConversationMemberStore } from './conversation-members.js'
import type { DeleteResult, IngestResult, MessageStore, ReactionResult, ReadResult } from './message-store.js'
import type { IMConversation, IMEvent, IMMessage, IMPlatform, IMRequestPage, PlatformSession, Unsubscribe } from './platform.js'
import { PlatformDataService } from './platform-data.js'
import { sessionFromRow, type PlatformLookup, type RecalledMessageMode } from './platform-service.js'
import { requestInboxConversation, requestInboxMessage } from './request-inbox.js'
import type { SyncEngine } from './sync-engine.js'
import { KeyedQueue, profileMs } from './util/async.js'
import { formatError, paginate } from './util/json.js'

export type CommittedPlatformEvent =
  | { event: Extract<IMEvent, { type: 'message' }>, result: IngestResult }
  | { event: Extract<IMEvent, { type: 'message-edit' }>, result: IngestResult }
  | { event: Extract<IMEvent, { type: 'message-delete' }>, result: DeleteResult }
  | { event: Extract<IMEvent, { type: 'message-reactions' }>, result: ReactionResult }
  | { event: Extract<IMEvent, { type: 'read' }>, result: ReadResult }
  | { event: Extract<IMEvent, { type: 'voice-call' }> }

export interface PlatformEventDeliveryOptions {
  excludeAuthKeyId?: string
  excludeConnection?: ServerConnection
  deliveredViaRpc?: boolean
  messageRandomIds?: readonly Long[]
  messageReplyToTopId?: number
  forceDelivery?: boolean
}

export type PlatformEventPublishResult = tl.RawUpdates | void

export interface PlatformSubscriptionOptions {
  onCommit?: (
    session: PlatformSession,
    event: CommittedPlatformEvent,
    options?: PlatformEventDeliveryOptions,
  ) => PlatformEventPublishResult | Promise<PlatformEventPublishResult>
  onError?: (error: unknown, session?: PlatformSession) => void
  onTrace?: (format: string, ...args: unknown[]) => void
  onSessionActivated?: (session: PlatformSession, platform: IMPlatform) => void
  onSessionDeactivated?: (session: PlatformSession, platform: IMPlatform) => void
  recalledMessageMode?: RecalledMessageMode
  conversationMembers?: ConversationMemberStore
  sync?: SyncEngine
  onConversationUpdated?: (platformSessionId: string, conversation: IMConversation) => void
}

interface Subscription {
  session: PlatformSession
  platform: IMPlatform
  unsubscribe?: Unsubscribe
  closed: boolean
}

export class PlatformSubscriptionManager {
  private readonly _subscriptions = new Map<string, Subscription>()
  private readonly _queues = new KeyedQueue()
  private readonly _lifecycle = new KeyedQueue()
  private readonly _pending = new Map<string, number>()

  constructor(
    private readonly _database: Database,
    private readonly _platforms: PlatformLookup,
    private readonly _store: MessageStore,
    private readonly _options: PlatformSubscriptionOptions = {},
  ) {}

  async startActiveSessions(platformId?: string): Promise<void> {
    const rows = await this._database.get('mtproto_platform_session', {
      active: true, ...(platformId ? { platformId } : {}),
    })
    if (!rows.length) return
    const auths = await this._database.get('mtproto_auth_session', platformId ? { platformId } : {})
    const phones = new Map(auths.map((auth) => [`${auth.platformId}\0${auth.platformSessionId}`, auth.virtualPhone]))
    await Promise.all(rows.map(async (row) => {
      const session = sessionFromRow(row, phones.get(`${row.platformId}\0${row.id}`))
      try {
        await this.ensure(session)
      } catch (error) {
        this._options.onError?.(error, session)
      }
    }))
  }

  ensure(session: PlatformSession): Promise<void> {
    return this._lifecycle.run(session.platformId, async () => {
      const key = session.platformSessionId
      if (this._subscriptions.has(key)) return
      const platform = this._platforms.require(session.platformId)
      const sub: Subscription = { session, platform, closed: false }
      this._subscriptions.set(key, sub)
      this._options.onTrace?.('platform subscription start platform=%s session=%s', session.platformId, key)
      try {
        sub.unsubscribe = await platform.subscribe(session, async (event) => {
          if (!sub.closed) await this._enqueueDirect(session, event)
        })
      } catch (error) {
        sub.closed = true
        if (this._subscriptions.get(key) === sub) this._subscriptions.delete(key)
        throw error
      }
      this._options.onTrace?.('platform subscription ready platform=%s session=%s', session.platformId, key)
      this._options.onSessionActivated?.(session, platform)
      void this._reconcileSession(sub).catch((error) => {
        if (sub.closed) return
        this._options.onTrace?.(
          'platform startup reconciliation failed platform=%s session=%s error=%s',
          session.platformId, key, formatError(error, true),
        )
        this._options.onError?.(error, session)
      })
    })
  }

  async ingestLocalEvent(
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    if (!this._subscriptions.has(session.platformSessionId)) await this.ensure(session)
    return this._enqueueDirect(session, event, options)
  }

  stopPlatform(platformId: string): Promise<void> {
    return this._lifecycle.run(platformId, async () => {
      const selected = [...this._subscriptions.entries()].filter(([, sub]) => sub.session.platformId === platformId)
      for (const [key, sub] of selected) {
        sub.closed = true
        this._subscriptions.delete(key)
      }
      await Promise.allSettled(selected.map(async ([key, sub]) => {
        await this._queues.run(key, async () => {})
        try {
          await sub.unsubscribe?.()
        } finally {
          this._options.onSessionDeactivated?.(sub.session, sub.platform)
        }
      }))
    })
  }

  async stop(): Promise<void> {
    do {
      const ids = [...new Set([...this._subscriptions.values()].map((sub) => sub.session.platformId))]
      await Promise.allSettled(ids.map((id) => this.stopPlatform(id)))
      await this._lifecycle.drain()
    } while (this._subscriptions.size)
  }

  private async _reconcileSession(sub: Subscription): Promise<void> {
    const { platform, session } = sub
    if (platform.capabilities.history && platform.getDialogs) {
      const data = new PlatformDataService(
        platform, session, this._store, this._options.onTrace,
        (event, options) => sub.closed ? Promise.resolve() : this._enqueueDirect(session, event, options),
        this._options.sync,
        true,
      )
      let afterId: string | undefined
      const visited = new Set<string | undefined>()
      while (!sub.closed && !visited.has(afterId)) {
        visited.add(afterId)
        const page = await data.getDialogsPage({ limit: 500, afterId })
        if (!page.dialogs.length) break
        const lastId = page.dialogs.at(-1)!.conversation.id
        const hasMore = Boolean(page.nextCursor)
          || (page.total !== undefined && visited.size * 500 < page.total)
          || page.dialogs.length >= 500
        if (!hasMore || lastId === afterId) break
        afterId = lastId
      }
    }
    if (!sub.closed && this._options.sync) {
      await this._options.sync.reconcileSessionSnapshots(session)
    }
    if (!platform.getRequests || sub.closed) return
    await paginate<IMRequestPage>(
      async (cursor) => sub.closed ? { requests: [] } : platform.getRequests!(session, { limit: 500, cursor }),
      async (page) => {
        for (const request of page.requests) {
          if (sub.closed) return
          await this._enqueueDirect(session, { type: 'request', request })
        }
      },
    )
  }

  private _enqueueDirect(
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    const queuedAt = performance.now()
    const key = session.platformSessionId
    const depth = this._pending.get(key) ?? 0
    this._options.onTrace?.(
      'platform event enqueue platform=%s session=%s %s queued=%s',
      session.platformId, key, platformEventSummary(event), depth > 0,
    )
    this._pending.set(key, depth + 1)
    return this._queues.run(key, async () => {
      const queueWaitMs = performance.now() - queuedAt
      const executeAt = performance.now()
      try {
        return await this._ingestEvent(session, event, options)
      } catch (error) {
        this._options.onTrace?.(
          'platform event failed platform=%s session=%s %s error=%s',
          session.platformId, key, platformEventSummary(event), formatError(error, true),
        )
        this._options.onError?.(error, session)
        throw error
      } finally {
        const executeMs = performance.now() - executeAt
        const totalMs = performance.now() - queuedAt
        const current = this._pending.get(key) ?? 1
        if (options?.deliveredViaRpc && totalMs >= 1_000) {
          this._options.onTrace?.(
            'slow local event profile platform=%s session=%s %s queueWaitMs=%d executeMs=%d totalMs=%d pending=%d',
            session.platformId, key, platformEventSummary(event),
            profileMs(queueWaitMs), profileMs(executeMs), profileMs(totalMs), current,
          )
        }
        if (current > 1) this._pending.set(key, current - 1)
        else this._pending.delete(key)
      }
    })
  }

  private async _ingestEvent(
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    const commit = (committed: CommittedPlatformEvent, delivery = options) =>
      this._options.onCommit?.(session, committed, delivery)
    if (event.type === 'conversation') {
      await this._store.upsertConversation(session, event.conversation)
      this._options.onConversationUpdated?.(session.platformSessionId, event.conversation)
    } else if (event.type === 'conversation-state') {
      if (this._options.sync) {
        await this._options.sync.applyInboundConversationState(session, event.conversationId, event.patch, event.conversation)
      } else if (event.conversation) {
        await this._store.upsertConversation(session, event.conversation)
        this._options.onConversationUpdated?.(session.platformSessionId, event.conversation)
      }
    } else if (event.type === 'folders-snapshot') {
      await this._options.sync?.applyInboundFoldersSnapshot(session, event.folders)
    } else if (event.type === 'block') {
      await this._options.sync?.applyInboundBlock(session, event.userId, event.blocked)
    } else if (event.type === 'blocks-snapshot') {
      await this._options.sync?.applyInboundBlocksSnapshot(session, event.userIds)
    } else if (event.type === 'favorite-stickers-changed') {
      await this._options.sync?.applyInboundFavoriteStickersChanged(session, event.packId)
    } else if (event.type === 'message') {
      const result = await this._store.ingest(session, event.conversation, event.message, {
        incrementUnread: event.delivery !== 'recovery',
      })
      if (this._options.conversationMembers) {
        try {
          await this._options.conversationMembers.recordMessageMembers(
            session.platformSessionId, event.conversation, event.message, { live: event.delivery !== 'recovery' },
          )
        } catch (error) {
          this._options.onTrace?.(
            'conversation member record failed platform=%s session=%s conversation=%s error=%s',
            session.platformId, session.platformSessionId, event.conversation.id, formatError(error, true),
          )
        }
      }
      this._options.onTrace?.(
        'platform message ingested platform=%s session=%s conversation=%s message=%s created=%s changed=%s projection=%d',
        session.platformId, session.platformSessionId, event.conversation.id, event.message.id,
        result.created, result.changed, result.projection.length,
      )
      const published = await commit({ event, result })
      this._options.onTrace?.(
        'platform message committed platform=%s session=%s conversation=%s message=%s',
        session.platformId, session.platformSessionId, event.conversation.id, event.message.id,
      )
      return published
    } else if (event.type === 'message-edit') {
      return commit({ event, result: await this._store.ingest(session, event.conversation, event.message) })
    } else if (event.type === 'message-delete') {
      if (this._platforms.require(session.platformId).capabilities.recallAsTombstone === true && !options?.deliveredViaRpc) {
        const messages = await this._store.readProjectedByPlatformIds(
          session.platformSessionId,
          event.messageIds.map((platformMessageId) => ({ conversationId: event.conversation.id, platformMessageId })),
        )
        for (const { source } of messages) {
          const message = source.recalled === true ? source : { ...source, recalled: true }
          const result = await this._store.ingest(session, event.conversation, message)
          const eventId = `qqnt-recall:${encodeURIComponent(event.conversation.id)}:${encodeURIComponent(source.id)}`
          if (this._options.recalledMessageMode === 'hide') {
            const deleted = await this._store.deleteMessages(session, event.conversation, [source.id])
            await commit({
              event: {
                type: 'message-delete', eventId, conversation: event.conversation,
                messageIds: [source.id], timestamp: event.timestamp,
              },
              result: deleted,
            })
          } else {
            await commit({ event: { type: 'message-edit', eventId, conversation: event.conversation, message }, result })
          }
        }
        return
      }
      return commit({ event, result: await this._store.deleteMessages(session, event.conversation, event.messageIds) })
    } else if (event.type === 'message-reactions') {
      const result = await this._store.setReactions(session, event.conversation, event.target, event.context)
      if (result) return commit({ event, result })
    } else if (event.type === 'request') {
      const stored = await this._store.ingestRequest(session, event.request)
      const conversation = requestInboxConversation()
      const message = requestInboxMessage(stored.request)
      if (!stored.message.created && !stored.message.changed && event.delivery !== 'recovery') return
      if (stored.message.created) return commit({ event: { type: 'message', conversation, message }, result: stored.message })
      return commit({
        event: { type: 'message-edit', eventId: requestInboxEditEventId(stored.request.id, message), conversation, message },
        result: stored.message,
      }, event.delivery === 'recovery' ? { ...options, forceDelivery: true } : options)
    } else if (event.type === 'read') {
      const result = this._options.sync
        ? (await this._options.sync.applyInboundRead(session, event, { isLocal: options?.deliveredViaRpc === true })).result
        : await this._store.markRead(session, event.conversationId, event.upToMessageId, {
            clearMentions: event.clearMentions,
            clearUnreadMark: event.clearUnreadMark,
            unreadCount: event.unreadCount,
            nativeSequence: event.nativeSequence,
          })
      if (result) return commit({ event, result })
    } else if (event.type === 'voice-call') {
      return commit({ event })
    }
  }
}

function requestInboxEditEventId(requestId: string, message: IMMessage): string {
  const hash = createHash('sha256').update(JSON.stringify({
    requestId, text: message.content.parts, inlineKeyboard: message.content.inlineKeyboard,
  })).digest('hex')
  return `bridge-request:${encodeURIComponent(requestId)}:${hash}`
}

function platformEventSummary(event: IMEvent): string {
  if (event.type === 'message' || event.type === 'message-edit') {
    return `type=${event.type} conversation=${event.conversation.id} message=${event.message.id} sender=${event.message.senderId} outgoing=${Boolean(event.message.outgoing)} parts=${event.message.content.parts.length}`
  }
  if (event.type === 'message-delete') return `type=message-delete conversation=${event.conversation.id} eventId=${event.eventId} messages=${event.messageIds.join(',')}`
  if (event.type === 'message-reactions') return `type=message-reactions conversation=${event.conversation.id} eventId=${event.eventId} message=${event.target.messageId} reactions=${event.context.reactions.length}`
  if (event.type === 'read') return `type=read conversation=${event.conversationId} upToMessage=${event.upToMessageId ?? 'none'} unread=${event.unreadCount ?? 'auto'}`
  if (event.type === 'conversation-state') return `type=conversation-state conversation=${event.conversationId} keys=${Object.keys(event.patch).join(',')}`
  if (event.type === 'folders-snapshot') return `type=folders-snapshot count=${event.folders.length}`
  if (event.type === 'block') return `type=block user=${event.userId} blocked=${event.blocked}`
  if (event.type === 'blocks-snapshot') return `type=blocks-snapshot count=${event.userIds.length}`
  if (event.type === 'favorite-stickers-changed') return `type=favorite-stickers-changed pack=${event.packId ?? ''}`
  if (event.type === 'voice-call') return `type=voice-call signal=${event.signal} media=${event.media} conversation=${event.conversation.id}`
  if (event.type === 'voice-transcript') return `type=voice-transcript conversation=${event.conversation.id} message=${event.messageId}`
  if (event.type === 'request') return `type=request request=${event.request.id} kind=${event.request.kind}`
  return `type=conversation conversation=${event.conversation.id}`
}
