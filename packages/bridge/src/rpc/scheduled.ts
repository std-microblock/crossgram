import type { tl } from '@mtcute/core'
import Long from 'long'
import { RpcError } from '@mtproto-relay/mtproto'
import type { IMConversation, JsonValue } from '../platform.js'
import type { ScheduledMessage } from '../scheduled-messages.js'
import { unixNow } from '../util/async.js'
import { formatError } from '../util/json.js'
import { sendMessageNow } from './messaging.js'
import { firstNewMessageId, type RpcState } from './state.js'

function requireScheduled(state: RpcState) {
  if (!state.options.scheduled) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  return state.options.scheduled
}

export async function getScheduledHistory(state: RpcState, req: tl.messages.RawGetScheduledHistoryRequest): Promise<tl.messages.TypeMessages> {
  const conv = state.conversation(state.resolvePeer(req.peer))
  return scheduledMessagesReply(state, conv, await state.options.scheduled?.list(state.sid, conv.id) ?? [])
}

export async function getScheduledMessages(state: RpcState, req: tl.messages.RawGetScheduledMessagesRequest): Promise<tl.messages.TypeMessages> {
  const conv = state.conversation(state.resolvePeer(req.peer))
  return scheduledMessagesReply(state, conv, await requireScheduled(state).byTlIds(state.sid, conv.id, req.id))
}

export async function sendScheduledMessages(state: RpcState, req: tl.messages.RawSendScheduledMessagesRequest): Promise<tl.TypeUpdates> {
  const conv = state.conversation(state.resolvePeer(req.peer))
  const scheduled = requireScheduled(state)
  const rows = await scheduled.byTlIds(state.sid, conv.id, req.id)
  if (!rows.length) throw new RpcError(400, 'MESSAGE_ID_INVALID')
  const updates: tl.TypeUpdate[] = [], removedIds: number[] = [], sentIds: number[] = []
  const owner = `send-now-${state.sid}`
  try {
    for (const row of rows) {
      if (!await scheduled.claimNow(row.id, owner, unixNow())) continue
      let sent: tl.TypeUpdates
      try { sent = await sendMessageNow(state, scheduledSendRequest(state, row)) } catch (error) {
        await scheduled.release(row.id, row.status === 'failed' ? 'failed' : 'pending', formatError(error))
        throw error
      }
      const sentUpdates = sent._ === 'updates' ? sent.updates : []
      // randomId 已在定时创建时确认，过滤掉避免套到已移除的占位上。
      updates.push(...sentUpdates.filter((u) => u._ !== 'updateMessageID'))
      const newId = firstNewMessageId(sentUpdates)
      if (newId !== undefined) sentIds.push(newId)
      await scheduled.markSent(row.id, newId)
      removedIds.push(row.tlMessageId)
    }
  } finally { state.options.onScheduledChange?.() }
  updates.push({
    _: 'updateDeleteScheduledMessages', peer: state.conversationPeer(conv), messages: removedIds,
    // sent_messages 必须与 messages 一一对应，有缺失时整体省略。
    sentMessages: sentIds.length && sentIds.length === removedIds.length ? sentIds : undefined,
  })
  return state.updates(conv, updates, unixNow())
}

export async function deleteScheduledMessages(state: RpcState, req: tl.messages.RawDeleteScheduledMessagesRequest): Promise<tl.TypeUpdates> {
  const conv = state.conversation(state.resolvePeer(req.peer))
  const scheduled = requireScheduled(state)
  const removed: number[] = []
  for (const tlMessageId of req.id) if (await scheduled.cancel(state.sid, conv.id, tlMessageId)) removed.push(tlMessageId)
  if (removed.length) state.options.onScheduledChange?.()
  return state.updates(conv, [{ _: 'updateDeleteScheduledMessages', peer: state.conversationPeer(conv), messages: removed }], unixNow())
}

export async function deliverScheduled(state: RpcState, message: ScheduledMessage): Promise<{ sentTlMessageId?: number, peer: tl.TypePeer }> {
  const cid = message.platformConversationId
  if (!state.index.conversations.has(cid)) {
    state.index.conversations.set(cid, await state.store.getConversation(state.sid, cid) ?? { id: cid, kind: message.conversationKind, title: cid })
  }
  const conv = state.conversation(cid)
  if (conv.kind === 'direct') await state.getPeerUser(cid)
  const result = await sendMessageNow(state, scheduledSendRequest(state, message))
  return { sentTlMessageId: result._ === 'updates' ? firstNewMessageId(result.updates) : undefined, peer: state.conversationPeer(conv) }
}

export async function scheduleTextMessage(state: RpcState, req: tl.messages.RawSendMessageRequest): Promise<tl.TypeUpdates> {
  const scheduled = requireScheduled(state)
  await state.hydratePeers()
  const cid = state.resolveMessageTarget(req.peer, req.replyTo)
  state.assertWritableConversation(cid)
  const conv = state.conversation(cid)
  if (conv.kind === 'channel' && conv.parentId) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  const dueAt = req.scheduleDate!
  if (!Number.isSafeInteger(dueAt) || dueAt <= 0) throw new RpcError(400, 'SCHEDULE_DATE_INVALID')
  const [tlMessageId] = await state.store.allocateIds(`scheduled:${state.sid}:${cid}`, 1)
  const row = await scheduled.create({
    platformSessionId: state.sid, platformConversationId: cid, conversationKind: conv.kind, tlMessageId,
    text: req.message, entities: (req.entities as unknown as JsonValue[] | undefined) ?? null,
    replyToMsgId: req.replyTo?._ === 'inputReplyToMessage' ? req.replyTo.replyToMsgId : undefined,
    dueAt, randomId: req.randomId.toString(),
  })
  state.options.onScheduledChange?.()
  return state.updates(conv, [
    // 客户端依赖 `updateMessageID` 将本地发送中的定时占位升级为服务端消息。
    { _: 'updateMessageID', id: tlMessageId, randomId: req.randomId },
    { _: 'updateNewScheduledMessage', message: scheduledMessageTl(state, row, conv) },
  ], unixNow())
}

const scheduledSendRequest = (state: RpcState, m: ScheduledMessage): tl.messages.RawSendMessageRequest => ({
  _: 'messages.sendMessage', peer: state.inputPeerFor(m.platformConversationId), message: m.text,
  randomId: Long.fromString(m.randomId),
  entities: (m.entities ?? undefined) as unknown as tl.TypeMessageEntity[] | undefined,
  replyTo: m.replyToMsgId ? { _: 'inputReplyToMessage', replyToMsgId: m.replyToMsgId } : undefined,
})

const scheduledMessagesReply = (state: RpcState, conv: IMConversation, rows: ScheduledMessage[]): tl.messages.RawMessages => ({
  _: 'messages.messages', messages: rows.sort((a, b) => a.dueAt - b.dueAt).map((r) => scheduledMessageTl(state, r, conv)),
  topics: [], chats: state.chatList(conv), users: [state.makeSelfUser()],
})

const scheduledMessageTl = (state: RpcState, row: ScheduledMessage, conv: IMConversation): tl.RawMessage => ({
  _: 'message', id: row.tlMessageId, peerId: state.conversationPeer(conv), fromId: { _: 'peerUser', userId: state.index.selfId },
  date: row.dueAt, message: row.text, out: true,
  entities: (row.entities ?? undefined) as unknown as tl.TypeMessageEntity[] | undefined,
  replyTo: row.replyToMsgId ? { _: 'messageReplyHeader', replyToMsgId: row.replyToMsgId } : undefined,
})
