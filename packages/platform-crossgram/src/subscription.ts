import type { Database } from '@cordisjs/plugin-database'
import type { Logger } from 'cordis'
import {
  formatError, isPlainObject, nextBackoffMs, paginate, serviceActionText,
  type IMConversation, type IMDialogPage, type IMEvent, type IMMessage,
  type PlatformSession, type Unsubscribe,
} from '@mtproto-relay/bridge'
import type { QQNTClient } from './client.js'
import {
  compareMessagesChronologically, isInvalidZeroPeerConversationId,
} from './mapping.js'
import { isKnownWireEventType, type QQMediaLocator, type WireCallSignalEvent, type WireEvent, type WireMessage } from './protocol.js'

const DIALOGS_POLL_INTERVAL_MS = 15_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 60_000

export type EventHandler = (event: IMEvent<QQMediaLocator>) => void | Promise<void>

export interface SubscriptionHost {
  readonly client: QQNTClient
  readonly database?: Database
  readonly logger?: Logger
  readonly originSessions: ReadonlyMap<string, string>
  ensureReactionCatalog(): Promise<unknown>
  onFavoriteStickersChanged?(): void
  isFilteredGrayTip(message: WireMessage): boolean
  mapEvent(event: WireEvent, session: PlatformSession): IMEvent<QQMediaLocator> | undefined
  mapMessage(message: WireMessage, conversationId?: string): IMMessage<QQMediaLocator>
  collapseSplit(messages: readonly WireMessage[]): WireMessage[]
  prepareMultiForwardPreviews(message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>>
  prepareRequestedMessage(session: PlatformSession, conversation: IMConversation<QQMediaLocator>, message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>>
  scheduleInlinePreview(session: PlatformSession, conversation: IMConversation<QQMediaLocator>, message: IMMessage<QQMediaLocator>, handler?: EventHandler): void
  fetchDialogsPage(session: PlatformSession, query: { cursor?: string, limit?: number }, signal?: AbortSignal): Promise<IMDialogPage<QQMediaLocator>>
  prepareDialogPage(session: PlatformSession, page: IMDialogPage<QQMediaLocator>): Promise<IMDialogPage<QQMediaLocator>>
  wireConversationId(session: PlatformSession, conversationId: string): Promise<string>
}

class QQNTEventHandlingError extends Error {
  constructor(readonly eventId: string | undefined, summary: string, cause: unknown) {
    super(`QQNT event handler failed streamEventId=${eventId ?? '<none>'} ${summary}: ${formatError(cause, true)}`, { cause })
    this.name = 'QQNTEventHandlingError'
  }
}

interface ActiveSubscription {
  handler: EventHandler
  stop(): Promise<void>
}

/** 管理当前平台实例的 WS 事件流与会话轮询兜底订阅（跨实例串行化由 `IMPlatformService` 负责）。 */
export class QQNTSubscriptionManager {
  private readonly active = new Map<string, ActiveSubscription>()

  constructor(private readonly host: SubscriptionHost) {}

  handlerFor(platformSessionId: string): EventHandler | undefined {
    return this.active.get(platformSessionId)?.handler
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((sub) => sub.stop()))
    this.active.clear()
  }

  async subscribe(session: PlatformSession, handler: EventHandler): Promise<Unsubscribe> {
    await this.host.ensureReactionCatalog().catch((error) => {
      this.host.logger?.warn('QQ reaction catalog warmup failed before subscription error=%s', formatError(error, true))
    })
    const key = session.platformSessionId
    const previous = this.active.get(key)
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    let running: Promise<unknown> = Promise.resolve()
    let stopping: Promise<void> | undefined
    const sub: ActiveSubscription = {
      handler,
      stop: () => stopping ??= (async () => {
        controller.abort()
        await started.promise
        await running
      })(),
    }
    this.active.set(key, sub)
    if (previous) {
      await previous.stop().catch((error) => {
        this.host.logger?.error('Failed to stop superseded QQNT subscription session=%s error=%s', key, formatError(error, true))
      })
    }
    if (this.active.get(key) !== sub || controller.signal.aborted) {
      started.resolve()
      return async () => {}
    }
    const knownLastIds = new Map<string, string | undefined>()
    const knownUnread = new Map<string, number>()
    const knownStates = new Map<string, string>()
    const inFlight = new Set<string>()
    running = Promise.all([
      this.streamLoop(session, handler, knownLastIds, knownUnread, knownStates, inFlight, controller.signal),
      this.dialogsLoop(session, handler, knownLastIds, knownUnread, knownStates, inFlight, controller.signal),
    ])
    started.resolve()
    return async () => {
      await sub.stop()
      if (this.active.get(key) === sub) this.active.delete(key)
    }
  }

  private async streamLoop(
    session: PlatformSession,
    handler: EventHandler,
    knownLastIds: Map<string, string | undefined>,
    knownUnread: Map<string, number>,
    knownStates: Map<string, string>,
    inFlight: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const sid = session.platformSessionId
    let lastEventId: string | undefined
    try {
      const [checkpoint] = await this.host.database?.get('mtproto_qqnt_event_checkpoint', { platformSessionId: sid }) ?? []
      lastEventId = checkpoint?.lastEventId
    } catch (error) {
      this.host.logger?.warn('Failed to load QQNT event checkpoint session=%s error=%s; starting without a cursor', sid, formatError(error, true))
    }
    let attempt = 0
    let failedEventId: string | undefined
    let eventFailures = 0
    let streamFailures = 0
    while (!signal.aborted) {
      attempt++
      let delayMs = RECONNECT_BASE_MS
      this.host.logger?.info('WebSocket subscribe start session=%s attempt=%d endpoint=%s lastEventId=%s',
        sid, attempt, this.host.client.webSocketEndpoint, lastEventId ?? '<none>')
      try {
        await this.host.client.subscribe(async (event, eventId) => {
          streamFailures = 0
          try {
            if (!isKnownWireEventType((event as { type?: unknown } | null)?.type)) {
              // 更新版 bridge 新增的事件类型不能卡死游标；跳过并记录，后续事件照常处理。
              this.host.logger?.warn('WebSocket event ignored session=%s reason=unsupported-type streamEventId=%s type=%s',
                sid, eventId ?? '<none>', String((event as { type?: unknown } | null)?.type))
              return
            }
            if (event.type === 'call-signal' && !isWireCallSignalEvent(event)) return
            if (event.type !== 'call-signal' && event.type !== 'request'
              && event.type !== 'folders-snapshot' && event.type !== 'block' && event.type !== 'favorite-stickers-changed'
              && isInvalidZeroPeerConversationId(event.conversation.id)) {
              if (event.type === 'message') knownLastIds.set(event.conversation.id, event.message.id)
              this.host.logger?.warn('WebSocket event filtered session=%s reason=invalid-zero-peer streamEventId=%s conversation=%s',
                sid, eventId ?? '<none>', event.conversation.id)
              return
            }
            const summary = wireEventSummary(event)
            this.host.logger?.debug('WebSocket event received session=%s streamEventId=%s %s', sid, eventId ?? '<none>', summary)
            if (event.type === 'message' && this.host.isFilteredGrayTip(event.message)) {
              knownLastIds.set(event.conversation.id, event.message.id)
              this.host.logger?.debug('WebSocket event filtered session=%s reason=gray-tip streamEventId=%s message=%s text=%s',
                sid, eventId ?? '<none>', event.message.id, serviceActionText(event.message.serviceAction))
              return
            }
            if ((event.type === 'message' || event.type === 'message-edit') && event.message.originRequestId
              && this.host.originSessions.get(event.message.originRequestId) === sid) {
              if (event.type === 'message') knownLastIds.set(event.conversation.id, event.message.id)
              this.host.logger?.debug('WebSocket event filtered session=%s reason=own-origin streamEventId=%s message=%s originRequestId=%s',
                sid, eventId ?? '<none>', event.message.id, event.message.originRequestId)
              return
            }
            const mapped = this.host.mapEvent(event, session)
            if (!mapped) {
              this.host.logger?.warn('WebSocket event ignored session=%s reason=unmapped streamEventId=%s type=%s',
                sid, eventId ?? '<none>', event.type)
              return
            }
            const mappedSummary = event.type === 'call-signal' ? summary : imEventSummary(mapped)
            this.host.logger?.debug('WebSocket event mapped session=%s streamEventId=%s %s', sid, eventId ?? '<none>', mappedSummary)
            if (mapped.type === 'message') {
              if (await this.dispatchMessage(session, handler, mapped, inFlight)) {
                knownLastIds.set(mapped.conversation.id, mapped.message.id)
                if (!mapped.message.outgoing) knownUnread.set(mapped.conversation.id, (knownUnread.get(mapped.conversation.id) ?? 0) + 1)
              }
            } else {
              if (mapped.type === 'read') knownUnread.set(mapped.conversationId, mapped.unreadCount ?? 0)
              else if (mapped.type === 'conversation-state' && mapped.conversation && event.type === 'conversation-state') {
                knownStates.delete(mapped.conversationId)
              } else if (mapped.type === 'favorite-stickers-changed') {
                this.host.onFavoriteStickersChanged?.()
              }
              await handler(mapped)
            }
            this.host.logger?.debug('WebSocket event handled session=%s streamEventId=%s %s', sid, eventId ?? '<none>', mappedSummary)
            failedEventId = undefined
            eventFailures = 0
          } catch (error) {
            throw new QQNTEventHandlingError(eventId, wireEventSummary(event), error)
          }
        }, signal, {
          lastEventId,
          // 仅在 handler 提交后落库并推进游标，确保崩溃重连宁可重放也不漏事件。
          onEventId: async (eventId) => {
            if (this.host.database) {
              await this.host.database.upsert('mtproto_qqnt_event_checkpoint', [{ platformSessionId: sid, lastEventId: eventId, updatedAt: new Date() }])
            }
            lastEventId = eventId
          },
        })
        if (!signal.aborted) {
          delayMs = nextBackoffMs(++streamFailures, RECONNECT_BASE_MS, RECONNECT_MAX_MS)
          this.host.logger?.warn('WebSocket stream ended session=%s attempt=%d lastEventId=%s failures=%d retryDelayMs=%d; reconnecting',
            sid, attempt, lastEventId ?? '<none>', streamFailures, delayMs)
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof QQNTEventHandlingError) {
          eventFailures = failedEventId === error.eventId ? eventFailures + 1 : 1
          failedEventId = error.eventId
          delayMs = nextBackoffMs(eventFailures, RECONNECT_BASE_MS, RECONNECT_MAX_MS)
          this.host.logger?.error('WebSocket event handling failed session=%s attempt=%d streamEventId=%s lastEventId=%s failures=%d retryDelayMs=%d error=%s',
            sid, attempt, error.eventId ?? '<none>', lastEventId ?? '<none>', eventFailures, delayMs, formatError(error, true))
        } else {
          failedEventId = undefined
          eventFailures = 0
          delayMs = nextBackoffMs(++streamFailures, RECONNECT_BASE_MS, RECONNECT_MAX_MS)
          this.host.logger?.warn('WebSocket stream failed session=%s attempt=%d lastEventId=%s failures=%d retryDelayMs=%d error=%s; reconnecting',
            sid, attempt, lastEventId ?? '<none>', streamFailures, delayMs, formatError(error, true))
          if (await this.pauseWhileNotReady(sid, signal)) {
            streamFailures = 0
            continue
          }
        }
      }
      await abortableDelay(delayMs, signal)
    }
  }

  private async pauseWhileNotReady(sid: string, signal: AbortSignal): Promise<boolean> {
    let observedNotReady = false
    let failures = 0
    while (!signal.aborted) {
      try {
        if ((await this.host.client.status()).ready) return observedNotReady
        observedNotReady = true
      } catch (error) {
        if (!observedNotReady) return false
        this.host.logger?.warn('QQNT readiness check failed session=%s failures=%d error=%s; subscription remains paused',
          sid, failures + 1, formatError(error, true))
      }
      const delayMs = nextBackoffMs(++failures, RECONNECT_BASE_MS, RECONNECT_MAX_MS)
      this.host.logger?.warn('QQNT kernel is not ready session=%s failures=%d retryDelayMs=%d; WebSocket subscription paused', sid, failures, delayMs)
      await abortableDelay(delayMs, signal)
    }
    return observedNotReady
  }

  private async dialogsLoop(
    session: PlatformSession,
    handler: EventHandler,
    knownLastIds: Map<string, string | undefined>,
    knownUnread: Map<string, number>,
    knownStates: Map<string, string>,
    inFlight: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const sid = session.platformSessionId
    let hasBaseline = false
    while (!signal.aborted) {
      try {
        if (!hasBaseline) {
          // 基线扫描全部会话页，防止后续旧会话升到首页时被误判为新消息。
          await paginate<IMDialogPage<QQMediaLocator>>(
            async (cursor) => signal.aborted
              ? { dialogs: [] }
              : this.host.prepareDialogPage(session, await this.host.fetchDialogsPage(session, { cursor, limit: 100 }, signal)),
            (page) => {
              for (const dialog of page.dialogs) {
                knownLastIds.set(dialog.conversation.id, dialog.lastMessage?.id)
                knownUnread.set(dialog.conversation.id, dialog.unreadCount)
                if (dialog.state !== undefined) knownStates.set(dialog.conversation.id, JSON.stringify(dialog.state))
              }
            },
          )
          hasBaseline = true
        } else {
          await paginate<IMDialogPage<QQMediaLocator>>(
            async (cursor) => signal.aborted
              ? { dialogs: [] }
              : this.host.prepareDialogPage(session, await this.host.fetchDialogsPage(session, { cursor, limit: 100 }, signal)),
            async (page) => {
              for (const dialog of page.dialogs) {
                const cid = dialog.conversation.id
                const known = knownLastIds.has(cid)
                const previousId = knownLastIds.get(cid)
                const previousUnread = knownUnread.get(cid) ?? 0
                if (dialog.lastMessage && (!known || previousId !== dialog.lastMessage.id)) {
                  for (const message of await this.recoverMessages(session, dialog.conversation, previousId, dialog.lastMessage)) {
                    const origin = message.metadata?.qqOriginRequestId
                    if (typeof origin === 'string' && this.host.originSessions.get(origin) === sid) {
                      knownLastIds.set(cid, message.id)
                      continue
                    }
                    if (await this.dispatchMessage(session, handler, { type: 'message', conversation: dialog.conversation, message }, inFlight)) {
                      knownLastIds.set(cid, message.id)
                    }
                  }
                } else if (!dialog.lastMessage && !known) {
                  knownLastIds.set(cid, undefined)
                }
                if (dialog.state !== undefined) {
                  const stateDigest = JSON.stringify(dialog.state)
                  const prevDigest = knownStates.get(cid)
                  knownStates.set(cid, stateDigest)
                  if (prevDigest !== undefined && prevDigest !== stateDigest) {
                    await handler({
                      type: 'conversation-state',
                      conversationId: cid,
                      conversation: dialog.conversation,
                      patch: dialog.state,
                    })
                  }
                }
                if (dialog.unreadCount < previousUnread) {
                  const upTo = dialog.unreadCount === 0 ? dialog.lastMessage : dialog.readInboxMaxMessage
                  await handler({
                    type: 'read',
                    conversationId: cid,
                    ...(upTo ? { upToMessageId: upTo.id } : {}),
                    unreadCount: dialog.unreadCount,
                    clearMentions: dialog.unreadCount === 0,
                    clearUnreadMark: dialog.unreadCount === 0,
                  })
                }
                knownUnread.set(cid, dialog.unreadCount)
              }
            },
          )
        }
      } catch {
        if (signal.aborted) return
      }
      await abortableDelay(DIALOGS_POLL_INTERVAL_MS, signal)
    }
  }

  private async recoverMessages(
    session: PlatformSession,
    conversation: IMConversation<QQMediaLocator>,
    previousId: string | undefined,
    latest: IMMessage<QQMediaLocator>,
  ): Promise<IMMessage<QQMediaLocator>[]> {
    if (!previousId) return [latest]
    try {
      const response = await this.host.client.getHistory(await this.host.wireConversationId(session, conversation.id), { afterId: previousId, limit: 100 })
      const messages = await Promise.all(this.host.collapseSplit(response.messages)
        .filter((message) => message.id !== previousId && !this.host.isFilteredGrayTip(message))
        .map((message) => this.host.prepareRequestedMessage(session, conversation, this.host.mapMessage(message, conversation.id))))
      if (!messages.some((message) => message.id === latest.id)) messages.push(latest)
      return messages.sort(compareMessagesChronologically)
    } catch (error) {
      this.host.logger?.warn('Dialog polling recovery failed conversation=%s previous=%s latest=%s error=%s; falling back to latest',
        conversation.id, previousId, latest.id, formatError(error, true))
      return [latest]
    }
  }

  private async dispatchMessage(
    session: PlatformSession,
    handler: EventHandler,
    event: Extract<IMEvent<QQMediaLocator>, { type: 'message' }>,
    inFlight: Set<string>,
  ): Promise<boolean> {
    const key = `${event.conversation.id}\0${event.message.id}`
    if (inFlight.has(key)) return false
    inFlight.add(key)
    try {
      const message = await this.host.prepareMultiForwardPreviews(event.message)
      await handler({ ...event, message })
      this.host.scheduleInlinePreview(session, event.conversation, message, handler)
      return true
    } finally {
      inFlight.delete(key)
    }
  }
}

export function isWireCallSignalEvent(event: unknown): event is WireCallSignalEvent {
  if (!isPlainObject(event) || event.type !== 'call-signal' || event.version !== 1
    || !['incoming', 'accept-requested', 'refuse-requested', 'logout-requested', 'ended'].includes(String(event.signal))
    || (event.media !== 'voice' && event.media !== 'unknown')
    || typeof event.callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(event.callId)
    || typeof event.timestamp !== 'number' || !Number.isSafeInteger(event.timestamp)
    || event.timestamp < 1 || event.timestamp > 0x7fffffff
    || !isPlainObject(event.conversation)) return false
  const c = event.conversation
  return c.kind === 'direct' && c.chatType === 1
    && typeof c.id === 'string' && /^[A-Za-z0-9:_-]{1,256}$/.test(c.id)
    && typeof c.peerUid === 'string' && /^[A-Za-z0-9:_-]{1,256}$/.test(c.peerUid)
    && typeof c.peerUin === 'string' && /^\d{1,32}$/.test(c.peerUin)
    && typeof c.title === 'string' && c.title.length >= 1 && c.title.length <= 256 && !/[\x00-\x1f\x7f]/.test(c.title)
}

function wireEventSummary(event: WireEvent): string {
  switch (event.type) {
    case 'call-signal': return `type=call-signal version=${event.version} signal=${event.signal} media=${event.media} conversation=${event.conversation.id}`
    case 'voice-transcript': return `type=voice-transcript conversation=${event.conversation.id} message=${event.messageId}`
    case 'read': return `type=read conversation=${event.conversation.id} upTo=${event.upToMessageId ?? ''} seq=${event.nativeSequence ?? ''} unread=${event.unreadCount}`
    case 'conversation-state': return `type=conversation-state conversation=${event.conversation.id} keys=${Object.keys(event.patch).join(',')}`
    case 'folders-snapshot': return `type=folders-snapshot count=${event.folders.length}`
    case 'block': return `type=block user=${event.userId} blocked=${event.blocked}`
    case 'favorite-stickers-changed': return `type=favorite-stickers-changed pack=${event.packId ?? ''}`
    case 'message':
    case 'message-edit': return `type=${event.type} conversation=${event.conversation.id} message=${event.message.id} sender=${event.message.senderId} outgoing=${Boolean(event.message.outgoing)} parts=${event.message.parts.length}`
    case 'request': return `type=request request=${event.request.id} kind=${event.request.kind}`
    case 'message-delete': return `type=message-delete conversation=${event.conversation.id} eventId=${event.eventId} messages=${event.messageIds.join(',')}`
    case 'message-reactions': return `type=message-reactions conversation=${event.conversation.id} eventId=${event.eventId} message=${event.target.messageId} reactions=${event.context.reactions.length}`
  }
}

export function imEventSummary(event: IMEvent<QQMediaLocator>): string {
  switch (event.type) {
    case 'message':
    case 'message-edit': return `type=${event.type} conversation=${event.conversation.id} message=${event.message.id} sender=${event.message.senderId} outgoing=${Boolean(event.message.outgoing)} parts=${event.message.content.parts.length}`
    case 'message-delete': return `type=message-delete conversation=${event.conversation.id} eventId=${event.eventId} messages=${event.messageIds.join(',')}`
    case 'message-reactions': return `type=message-reactions conversation=${event.conversation.id} eventId=${event.eventId} message=${event.target.messageId} reactions=${event.context.reactions.length}`
    case 'voice-transcript': return `type=voice-transcript conversation=${event.conversation.id} eventId=${event.eventId} message=${event.messageId}`
    case 'voice-call': return `type=voice-call signal=${event.signal} media=${event.media} conversation=${event.conversation.id}`
    case 'read': return `type=read conversation=${event.conversationId} upToMessage=${event.upToMessageId ?? ''} unread=${event.unreadCount ?? ''}`
    case 'conversation-state': return `type=conversation-state conversation=${event.conversationId} keys=${Object.keys(event.patch).join(',')}`
    case 'folders-snapshot': return `type=folders-snapshot count=${event.folders.length}`
    case 'block': return `type=block user=${event.userId} blocked=${event.blocked}`
    case 'blocks-snapshot': return `type=blocks-snapshot count=${event.userIds.length}`
    case 'favorite-stickers-changed': return `type=favorite-stickers-changed pack=${event.packId ?? ''}`
    case 'request': return `type=request request=${event.request.id} kind=${event.request.kind}`
    case 'conversation': return `type=conversation conversation=${event.conversation.id}`
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    timer.unref()
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}
