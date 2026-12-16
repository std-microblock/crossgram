import type { IMConversation, IMMessage, IMRequest, IMRequestAction, IMTextEntity, IMUser, PlatformSession } from './platform.js'
import type { MessageStore } from './message-store.js'
import {
  SystemPeerCallbackError, type SystemPeer, type SystemPeerCallbackInput,
  type SystemPeerCallbackResult, type SystemPeerProvider, type SystemPeerService,
} from './system-peer.js'
import { KeyedQueue } from './util/async.js'
import { toUnixSeconds } from './util/json.js'

export const REQUEST_INBOX_CONVERSATION_ID = 'bridge:request-inbox'
export const REQUEST_INBOX_SENDER_ID = REQUEST_INBOX_CONVERSATION_ID
export const REQUEST_ACCEPT_CALLBACK_DATA = 'bridge-request:accept'
export const REQUEST_REJECT_CALLBACK_DATA = 'bridge-request:reject'

export const REQUEST_RESOLVE_ERROR_MESSAGES: Record<string, string> = Object.assign(Object.create(null), {
  REQUEST_RESOLVE_FAILED: '请求处理或状态同步失败，请稍后重试或在 QQ 中确认。',
  REQUEST_RESOLVE_UNAVAILABLE: '暂时无法处理请求，请稍后重试或在 QQ 中处理。',
  REQUEST_STATE_CONFLICT: '请求状态已变更，请刷新收件箱后重试。',
  REQUEST_ID_INVALID: '请求已不存在，请刷新收件箱。',
})

const INBOX_META = { bridgeOwned: true, localOnly: true, requestInbox: true, bot: true } as const

export const requestInboxConversation = (): IMConversation => ({
  id: REQUEST_INBOX_CONVERSATION_ID, kind: 'direct', title: '好友与群请求',
  metadata: { ...INBOX_META, readOnly: true, systemPeer: 'request-inbox' },
})

export const requestInboxSender = (): IMUser => ({
  id: REQUEST_INBOX_SENDER_ID, firstName: '请求收件箱', metadata: { ...INBOX_META },
})

export function requestInboxMessage(request: IMRequest): IMMessage {
  return {
    id: `bridge:request:${encodeURIComponent(request.id)}`,
    conversationId: REQUEST_INBOX_CONVERSATION_ID,
    senderId: REQUEST_INBOX_SENDER_ID,
    sender: requestInboxSender(),
    content: {
      parts: [{ type: 'text', text: requestInboxText(request), entities: requesterEntities(request) }],
      ...(request.state === 'pending' ? {
        inlineKeyboard: {
          rows: [{ buttons: [
            { type: 'callback' as const, text: '接受', data: REQUEST_ACCEPT_CALLBACK_DATA, style: 'success' as const },
            { type: 'callback' as const, text: '拒绝', data: REQUEST_REJECT_CALLBACK_DATA, style: 'danger' as const },
          ] }],
        },
      } : {}),
    },
    timestamp: requestTimestamp(request.createdAt),
    outgoing: false,
    metadata: { bridgeRequestId: request.id },
  }
}

export const isLocalOnlyConversation = (conversation: IMConversation | undefined): boolean =>
  conversation?.metadata?.localOnly === true

export const isRequestInboxConversation = (conversation: IMConversation | undefined): boolean =>
  conversation?.id === REQUEST_INBOX_CONVERSATION_ID
  && conversation.metadata?.bridgeOwned === true
  && conversation.metadata?.requestInbox === true

export const requestTimestamp = (value: IMRequest['createdAt']): number => toUnixSeconds(value, 0)

export class RequestInboxSystemPeerProvider implements SystemPeerProvider {
  private readonly _queue = new KeyedQueue()

  constructor(
    private readonly _store: MessageStore,
    private readonly _resolveRequest: (session: PlatformSession, requestId: string, action: IMRequestAction) => Promise<IMRequest>,
    private readonly _deliverRecovery: (session: PlatformSession, request: IMRequest) => Promise<void>,
    private readonly _onError: (message: string, error: unknown) => void = () => {},
  ) {}

  async bootstrap(session: PlatformSession, peers: SystemPeerService): Promise<void> {
    if (await this._store.getConversation(session.platformSessionId, REQUEST_INBOX_CONVERSATION_ID)) {
      await peers.emit(session, { type: 'conversation', conversation: requestInboxConversation() })
    }
  }

  async resolve(_session: PlatformSession, conversationId: string): Promise<SystemPeer | undefined> {
    if (conversationId === REQUEST_INBOX_CONVERSATION_ID) {
      return { id: REQUEST_INBOX_CONVERSATION_ID, conversation: requestInboxConversation() }
    }
  }

  async callback(session: PlatformSession, _peer: SystemPeer, input: SystemPeerCallbackInput): Promise<SystemPeerCallbackResult> {
    const requestId = input.message.metadata?.bridgeRequestId
    const action: IMRequestAction | undefined = input.data === REQUEST_ACCEPT_CALLBACK_DATA ? 'accept'
      : input.data === REQUEST_REJECT_CALLBACK_DATA ? 'reject' : undefined
    if (typeof requestId !== 'string' || !action) throw new SystemPeerCallbackError('DATA_INVALID')
    return this._queue.run(`${session.platformSessionId}\0${requestId}`, async () => {
      const request = await this._store.getRequest(session.platformSessionId, requestId)
      if (!request) throw new SystemPeerCallbackError('REQUEST_ID_INVALID')
      if (request.state !== 'pending') {
        if (request.state !== (action === 'accept' ? 'accepted' : 'rejected')) {
          throw new SystemPeerCallbackError('REQUEST_STATE_CONFLICT')
        }
        await this._recover(session, request)
        return { message: '请求已处理', cacheTime: 0 }
      }
      let resolved: IMRequest
      try {
        resolved = await this._resolveRequest(session, request.id, action)
      } catch (error) {
        if (error instanceof SystemPeerCallbackError) throw error
        this._onError(`request resolver failed platform=${session.platformId} session=${session.platformSessionId} request=${request.id} action=${action}`, error)
        throw new SystemPeerCallbackError('REQUEST_RESOLVE_FAILED')
      }
      if (resolved.state === 'pending') throw new SystemPeerCallbackError('REQUEST_RESOLVE_FAILED')
      const stored = await this._store.ingestRequest(session, resolved)
      await this._recover(session, stored.request)
      return { message: '请求已处理', cacheTime: 0 }
    })
  }

  private async _recover(session: PlatformSession, request: IMRequest): Promise<void> {
    try {
      await this._deliverRecovery(session, request)
    } catch (error) {
      this._onError(`request recovery delivery failed platform=${session.platformId} session=${session.platformSessionId} request=${request.id} state=${request.state}`, error)
      throw new SystemPeerCallbackError('REQUEST_RESOLVE_FAILED')
    }
  }
}

function requestInboxText(request: IMRequest): string {
  const name = request.requester.firstName || request.requester.id
  const requester = request.requester.displayId ? `${name} (${request.requester.displayId})` : name
  const lines = [request.kind === 'friend' ? '好友申请' : '入群申请', `申请人：${requester}`]
  if (request.kind === 'group-join') {
    const g = request.group
    lines.push(`目标群：${g?.title ?? g?.id ?? '未知群'}${g?.title && /^\d+$/u.test(g.id) ? ` (${g.id})` : ''}`)
  }
  for (const line of request.details ?? []) lines.push(line)
  lines.push(`验证信息：${request.message || '无'}`)
  lines.push(`状态：${request.state === 'pending' ? '待处理' : request.state === 'accepted' ? '已接受' : '已拒绝'}`)
  return lines.join('\n')
}

function requesterEntities(request: IMRequest): IMTextEntity[] | undefined {
  const name = request.requester.firstName || request.requester.id
  if (!name) return
  const offset = (request.kind === 'friend' ? '好友申请' : '入群申请').length + 1 + '申请人：'.length
  return [{ type: 'mention', offset, length: name.length, userId: request.requester.id }]
}
