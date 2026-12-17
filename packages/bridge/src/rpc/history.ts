import type { tl } from '@mtcute/core'
import { RpcError, type ServerConnection } from '@mtproto-relay/mtproto'
import { messageNativeSequence } from '../message-id.js'
import type { ProjectedMessage } from '../message-store.js'
import type { PlatformEventPublishResult } from '../platform-subscriptions.js'
import type { IMConversation, IMDialog } from '../platform.js'
import { selectHistoryWindow, type HistoryWindow } from '../projection/tl-message.js'
import { isLocalOnlyConversation } from '../request-inbox.js'
import { profileMs } from '../util/async.js'
import { formatError } from '../util/json.js'
import { topicNotifySettings } from './notifications.js'
import {
  materializePart, materializeProjected, messageReferencedUserIds, pushTo, toBool, uniqueBy, uniqueById,
  type MaterializedMessage, type MentionReadPublisher, type RpcState,
} from './state.js'

/** 官方 Android 的 `#93d7b347` 请求使用 `Vector<int>`。 */
export type GetChannelMessagesRequest = Omit<tl.channels.RawGetMessagesRequest, 'id'> & { id: Array<tl.TypeInputMessage | number> }

const windowOf = (req: { offsetId?: number, offsetDate?: number, addOffset?: number, limit?: number, maxId?: number, minId?: number }): HistoryWindow => ({
  offsetId: req.offsetId, offsetDate: req.offsetDate, addOffset: req.addOffset, limit: req.limit, maxId: req.maxId, minId: req.minId,
})
const sortNewest = (items: MaterializedMessage[]): MaterializedMessage[] =>
  items.sort((a, b) => b.source.timestamp - a.source.timestamp || b.tlId - a.tlId)
const messagesReply = (sliced: boolean, count: number, messages: tl.TypeMessage[], chats: tl.TypeChat[], users: tl.RawUser[]) => ({
  _: sliced ? 'messages.messagesSlice' : 'messages.messages', ...(sliced ? { count } : {}), messages, topics: [], chats, users,
}) as unknown as tl.messages.TypeMessages

export async function getHistory(state: RpcState, req: tl.messages.RawGetHistoryRequest, hydrateMs: number, startedAt: number): Promise<tl.messages.TypeMessages> {
  const peerId = state.resolvePeer(req.peer)
  const conv = state.conversation(peerId)
  const loadAt = performance.now()
  const all = await loadHistory(state, peerId, req)
  const loadMs = performance.now() - loadAt
  const selectAt = performance.now()
  const { filtered, start, page } = selectHistoryWindow(await state.visibleMessages(all), req)
  const selectMs = performance.now() - selectAt
  const sendersAt = performance.now()
  const [senders, peerUser] = await Promise.all([
    state.messageSenders(page.map((i) => i.source)),
    conv.kind === 'direct' ? state.getPeerUser(peerId, conv.title).then((u) => [u]) : Promise.resolve([]),
  ])
  const sendersMs = performance.now() - sendersAt
  const projectAt = performance.now()
  const projected = await state.projectMessages(page)
  const result = messagesReply(
    page.length < filtered.length || start > 0, filtered.length, projected.messages,
    uniqueById([...state.chatList(conv), ...projected.chats]), uniqueById([...peerUser, ...senders, state.makeSelfUser()]),
  )
  state.options.onTrace?.(
    'history rpc profile peer=%s offsetId=%d addOffset=%d limit=%d loaded=%d filtered=%d returned=%d hydrateMs=%d loadMs=%d selectMs=%d sendersMs=%d projectMs=%d totalMs=%d',
    peerId, req.offsetId, req.addOffset, req.limit, all.length, filtered.length, page.length,
    profileMs(hydrateMs), profileMs(loadMs), profileMs(selectMs), profileMs(sendersMs), profileMs(performance.now() - projectAt), profileMs(performance.now() - startedAt),
  )
  return result
}

export const getMessages = (state: RpcState, req: tl.messages.RawGetMessagesRequest): Promise<tl.messages.TypeMessages> => readMessagesById(state, req.id)

export async function getChannelMessages(state: RpcState, req: GetChannelMessagesRequest): Promise<tl.messages.TypeMessages> {
  const conv = state.resolveChannel(req.channel)
  await loadHistory(state, conv.id, { limit: Math.max(1, req.id.length) })
  return readMessagesById(state, req.id.map((input) => typeof input === 'number' ? { _: 'inputMessageID' as const, id: input } : input), conv.id)
}

async function readMessagesById(state: RpcState, ids: readonly tl.TypeInputMessage[], expectedPeerId?: string): Promise<tl.messages.TypeMessages> {
  const users = new Map<number, tl.RawUser>()
  const messages: tl.TypeMessage[] = []
  const projectionChats: tl.TypeChat[] = []
  for (const input of ids) {
    const requestedId = input._ === 'inputMessageID' || input._ === 'inputMessageReplyTo' ? input.id : 0
    let ref = state.index.tlToMessage.get(requestedId)
    if (ref && (expectedPeerId ? ref.peerId !== expectedPeerId : state.index.conversations.get(ref.peerId)?.kind !== 'direct')) ref = undefined
    let projected: ProjectedMessage | undefined
    if (!ref) {
      projected = await state.store.findProjectedByTlId(state.sid, requestedId, expectedPeerId, expectedPeerId ? undefined : 'direct')
      if (projected) { state.rememberProjection(projected); ref = state.index.tlToMessage.get(requestedId) }
    }
    if (!ref) { messages.push({ _: 'messageEmpty', id: requestedId }); continue }
    await state.hydrateMessageConversation(ref.peerId)
    projected ??= await state.store.findProjectedByTlId(state.sid, requestedId, ref.peerId)
    const found = projected ? materializeProjected(projected).find((item) => item.tlId === requestedId) : undefined
    if (!found || await state.messageHidden(found.source)) { messages.push({ _: 'messageEmpty', id: requestedId }); continue }
    for (const user of await state.messageUsers(found.source)) users.set(user.id, user)
    const rendered = await state.makeMessage(found)
    messages.push(rendered.message)
    projectionChats.push(...rendered.chats)
  }
  const self = state.makeSelfUser()
  users.set(self.id, self)
  const expected = expectedPeerId ? state.conversation(expectedPeerId) : undefined
  return {
    _: expected ? 'messages.channelMessages' : 'messages.messages',
    ...(expected ? { pts: await state.channelPts(expected), count: messages.length } : {}),
    messages, topics: [], chats: uniqueById([...(expected ? [state.makeChat(expected)] : []), ...projectionChats]), users: [...users.values()],
  } as unknown as tl.messages.TypeMessages
}

export async function getUnreadMentions(state: RpcState, req: tl.messages.RawGetUnreadMentionsRequest): Promise<tl.messages.TypeMessages> {
  const conversationId = await resolveMentionConversation(state, req.peer, req.topMsgId)
  const conv = state.conversation(conversationId)
  if (
    state.sync?.canPull(state.session, 'unreadMentions', { conversationId, conversationKind: conv.kind })
    && state.platform.capabilities.sequenceHistory === 'group'
    && state.platform.getHistory
  ) {
    const hintSeqs = await state.sync.getUnreadMentionSeqs(state.sid, conversationId)
    let backfilled = 0
    for (const seqStr of hintSeqs) {
      if (backfilled >= 10) break
      const seqNum = Number(seqStr)
      if (!Number.isSafeInteger(seqNum) || seqNum <= 0) continue
      const exists = await state.store.findProjectedByNativeSequence(state.sid, conversationId, seqNum)
      if (!exists) {
        await state.data.backfillHistory(conversationId, { beforeSequence: seqStr, limit: 5 }).catch(() => undefined)
        backfilled++
      }
    }
  }
  const dialog = (await state.store.readDialogs(state.sid, [conversationId]))[0]
  const history = await state.visibleMessages(await loadHistory(state, conversationId, { limit: Math.max(100, Math.min(dialog?.unreadCount ?? 0, 1_000)) }))
  await syncMentionStates(state, conversationId, history, dialog?.unreadCount ?? 0)
  const { filtered, page } = selectHistoryWindow(await state.visibleMessages(await unreadMentionMessages(state, conversationId)), windowOf(req))
  const [users, projected] = await Promise.all([state.messageSenders(page.map((i) => i.source)), state.projectMessages(page)])
  return messagesReply(
    page.length < filtered.length, filtered.length, projected.messages,
    uniqueById([...(conv.kind === 'direct' ? [] : [state.makeChat(state.parentConv(conv))]), ...projected.chats]),
    uniqueById([...users, state.makeSelfUser()]),
  )
}

export async function readMentions(
  state: RpcState, req: tl.messages.RawReadMentionsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher,
): Promise<tl.messages.RawAffectedHistory> {
  const conversationId = await resolveMentionConversation(state, req.peer, req.topMsgId)
  const changedIds = await state.store.markMentionsRead(state.sid, conversationId)
  await state.sync?.onLocalClearUnreadMentions(state.session, state.conversation(conversationId))
  const published = changedIds.length ? await emitMentionRead(state, conversationId, changedIds, req.topMsgId, excludeConnection, publish) : undefined
  return { _: 'messages.affectedHistory', pts: published?.pts ?? (await state.store.getUpdateState(state.sid)).pts, ptsCount: published?.ptsCount ?? 0, offset: 0 }
}

export async function readHistory(state: RpcState, req: tl.messages.RawReadHistoryRequest, excludeConnection?: ServerConnection): Promise<tl.messages.RawAffectedMessages> {
  const published = await markRead(state, state.resolvePeer(req.peer), req.maxId, excludeConnection)
  const readUpdate = published ? published.updates.find((u): u is tl.RawUpdateReadHistoryInbox => u._ === 'updateReadHistoryInbox') : undefined
  return { _: 'messages.affectedMessages', pts: readUpdate?.pts ?? (await state.store.getUpdateState(state.sid)).pts, ptsCount: readUpdate?.ptsCount ?? 0 }
}

async function readMentionIds(
  state: RpcState, ids: readonly number[], resolveConv: (tlMessageId: number) => Promise<string | undefined>,
  excludeConnection?: ServerConnection, publish?: MentionReadPublisher,
): Promise<{ lastPts?: number, totalPtsCount: number }> {
  const byConv = new Map<string, number[]>()
  for (const tlMessageId of new Set(ids)) {
    const cid = await resolveConv(tlMessageId)
    if (cid) pushTo(byConv, cid, tlMessageId)
  }
  let lastPts: number | undefined, totalPtsCount = 0
  for (const [cid, group] of byConv) {
    const changed = await state.store.markMentionIdsRead(state.sid, cid, group)
    if (changed.length && state.sync && await state.store.countUnreadMentions(state.sid, cid) === 0) {
      await state.sync.onLocalClearUnreadMentions(state.session, state.conversation(cid))
    }
    const published = changed.length ? await emitMentionRead(state, cid, changed, undefined, excludeConnection, publish) : undefined
    if (published && published.ptsCount > 0) { lastPts = published.pts; totalPtsCount += published.ptsCount }
  }
  return { lastPts, totalPtsCount }
}

export async function readMessageContents(
  state: RpcState, req: tl.messages.RawReadMessageContentsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher,
): Promise<tl.messages.RawAffectedMessages> {
  const { lastPts, totalPtsCount } = await readMentionIds(state, req.id, async (id) => {
    if (!Number.isSafeInteger(id) || id <= 0) return
    const projected = await state.store.findProjectedByTlId(state.sid, id, undefined, 'direct')
    const fallback = state.index.tlToMessage.get(id)?.peerId
    return projected?.source.conversationId ?? (fallback && state.index.conversations.get(fallback)?.kind === 'direct' ? fallback : undefined)
  }, excludeConnection, publish)
  return { _: 'messages.affectedMessages', pts: lastPts ?? (await state.store.getUpdateState(state.sid)).pts, ptsCount: totalPtsCount }
}

export async function readChannelHistory(state: RpcState, req: tl.channels.RawReadHistoryRequest, excludeConnection?: ServerConnection): Promise<tl.TlObject> {
  await markRead(state, state.resolveChannel(req.channel).id, req.maxId, excludeConnection)
  return toBool(true)
}

export async function readDiscussion(state: RpcState, req: tl.messages.RawReadDiscussionRequest, excludeConnection?: ServerConnection): Promise<tl.TlObject> {
  const parentId = state.resolvePeer(req.peer)
  await ensureTopics(state, parentId)
  const childId = state.index.topicToConversation.get(req.msgId)
  if (!childId || state.conversation(childId).parentId !== parentId) throw new RpcError(400, 'MSG_ID_INVALID')
  await markRead(state, childId, req.readMaxId, excludeConnection)
  return toBool(true)
}

export async function readChannelMessageContents(
  state: RpcState, req: tl.channels.RawReadMessageContentsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher,
): Promise<tl.TlObject> {
  const displayId = state.resolveChannel(req.channel).id
  await readMentionIds(state, req.id, async (id) => {
    const cid = (await state.findReadProjection(displayId, id))?.source.conversationId ?? state.index.tlToMessage.get(id)?.peerId
    const target = cid ? state.conversation(cid) : undefined
    return target && (target.id === displayId || target.parentId === displayId) ? target.id : undefined
  }, excludeConnection, publish)
  return toBool(true)
}

export async function getReplies(state: RpcState, req: tl.messages.RawGetRepliesRequest): Promise<tl.messages.TypeMessages> {
  const parentId = state.resolvePeer(req.peer)
  await ensureTopics(state, parentId)
  const childId = state.index.topicToConversation.get(req.msgId)
  const child = childId ? state.conversation(childId) : undefined
  if (!child || child.parentId !== parentId) throw new RpcError(400, 'MSG_ID_INVALID')
  const window = windowOf(req)
  const { filtered, page } = selectHistoryWindow(await state.visibleMessages(await loadHistory(state, child.id, window)), window)
  const parent = state.conversation(parentId)
  const [{ topic }, users, pts, projected] = await Promise.all([
    materializeTopic(state, parent, child), state.messageSenders(page.map((i) => i.source)), state.channelPts(parent), state.projectMessages(page),
  ])
  return {
    _: 'messages.channelMessages', pts, count: filtered.length, messages: projected.messages, topics: [topic],
    chats: uniqueById([state.makeChat(parent), ...projected.chats]), users: uniqueById([...users, state.makeSelfUser()]),
  }
}

export async function loadHistory(state: RpcState, peerId: string, request: HistoryWindow = { limit: 1 }): Promise<MaterializedMessage[]> {
  const startedAt = performance.now()
  const localOnly = isLocalOnlyConversation(state.conversation(peerId))
  state.options.onTrace?.('history load profile stage=start peer=%s limit=%d', peerId, request.limit ?? 1)
  const anchorId = request.offsetId || request.maxId || undefined
  const anchorAt = performance.now()
  let anchor = anchorId ? await state.store.findProjectedByTlId(state.sid, anchorId, peerId) : undefined
  const negativeOffset = (request.addOffset ?? 0) < 0
  // 向下翻页时客户端常传 `maxId + 1` 作为 `offset_id`，需还原为紧邻的真实消息避免拉回最新页产生断层。
  const synthesizedAnchor = !anchor && negativeOffset && (request.offsetId ?? 0) > 1
  if (synthesizedAnchor) anchor = await state.store.findProjectedBeforeTlId(state.sid, peerId, request.offsetId)
  const anchorMs = performance.now() - anchorAt
  const fetchLimit = Math.max(1, Math.min((request.limit ?? 1) + Math.abs(request.addOffset ?? 0) + 1, 200))
  const readInboxMaxId = state.index.readInboxMaxMessageIds.get(peerId)
  const isAroundUnread = () => Boolean(negativeOffset && !synthesizedAnchor && anchor
    && (anchor.source.id === readInboxMaxId || anchor.source.sourceIds?.includes(readInboxMaxId ?? '')))

  const upstreamAt = performance.now()
  let upstreamError: unknown
  if (!localOnly) {
    try {
      if (isAroundUnread()) {
        await state.data.syncHistory(peerId, { limit: fetchLimit })
      } else if (negativeOffset && anchor) {
        const sourceAnchor = { id: anchor.source.id, timestamp: anchor.source.timestamp }
        const syncs = [state.data.syncHistory(peerId, { limit: fetchLimit, after: sourceAnchor })]
        if (!synthesizedAnchor) syncs.push(state.data.syncHistory(peerId, { limit: fetchLimit, before: sourceAnchor }))
        const results = await Promise.allSettled(syncs)
        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        if (rejected.length === results.length) throw rejected[0]!.reason
      } else {
        // 首次打开会话（无锚点）需传 `latest: true` 取最新页，避免上游以首条未读为隐式锚点。
        await state.data.syncHistory(peerId, { limit: fetchLimit, before: anchor ? { id: anchor.source.id, timestamp: anchor.source.timestamp } : undefined, ...(anchor ? {} : { latest: true }) })
      }
    } catch (error) {
      upstreamError = error
      state.options.onTrace?.('history upstream sync failed; serving stored window peer=%s limit=%d error=%s', peerId, fetchLimit, formatError(error))
    }
  }
  const upstreamMs = performance.now() - upstreamAt
  if (anchorId && !anchor) anchor = await state.store.findProjectedByTlId(state.sid, anchorId, peerId)

  const projectAt = performance.now()
  const baseQuery = { limit: fetchLimit, beforeTimestamp: request.offsetDate && request.offsetDate > 0 ? request.offsetDate : undefined }
  let projected: ProjectedMessage[]
  if (localOnly) {
    projected = await state.store.readAllProjectedHistory(state.sid, peerId)
  } else if (negativeOffset && request.addOffset !== -1 && anchor) {
    const [newer, older] = await Promise.all([
      state.store.readProjectedHistory(state.sid, peerId, { ...baseQuery, minTimestamp: anchor.source.timestamp, order: 'asc' }),
      state.store.readProjectedHistory(state.sid, peerId, { ...baseQuery, maxTimestamp: anchor.source.timestamp }),
    ])
    projected = uniqueBy([...newer, ...older], (m) => m.source.id)
  } else {
    const maxTimestamp = !negativeOffset || (request.addOffset === -1 && !isAroundUnread()) ? anchor?.source.timestamp : undefined
    projected = await state.store.readProjectedHistory(state.sid, peerId, { ...baseQuery, maxTimestamp })
  }
  const projectionReadMs = performance.now() - projectAt
  const usersAt = performance.now()
  await state.syncStoredUsers([peerId, ...projected.flatMap(({ source }) => messageReferencedUserIds(source))])
  const usersMs = performance.now() - usersAt
  const materializeAt = performance.now()
  const materialized = projected.flatMap((entry) => materializeProjected(entry).map((item) => { state.rememberMessage(item); return item }))
  const history = localOnly ? materialized : sortNewest(materialized)
  const materializeMs = performance.now() - materializeAt
  const repliesAt = performance.now()
  await state.rememberReplyTargets(history.map((i) => i.source), !localOnly)
  await applyUnreadMentionState(state, peerId, history)
  if (upstreamError && !history.length) throw upstreamError
  state.options.onTrace?.(
    'history load profile peer=%s anchorId=%d anchorFound=%s fetchLimit=%d aroundUnread=%s projected=%d materialized=%d anchorMs=%d upstreamMs=%d usersMs=%d projectionReadMs=%d materializeMs=%d repliesMs=%d totalMs=%d',
    peerId, anchorId ?? 0, Boolean(anchor), fetchLimit, isAroundUnread(), projected.length, history.length,
    profileMs(anchorMs), profileMs(upstreamMs), profileMs(usersMs), profileMs(projectionReadMs), profileMs(materializeMs), profileMs(performance.now() - repliesAt), profileMs(performance.now() - startedAt),
  )
  return history
}

export async function visibleDialog(state: RpcState, source: IMDialog): Promise<IMDialog> {
  if (!source.lastMessage || !await state.messageHidden(source.lastMessage)) return source
  const visible = await state.visibleMessages(await loadHistory(state, source.conversation.id, { limit: 100 }))
  return { ...source, lastMessage: visible[0]?.source, readInboxMaxMessage: undefined, unreadCount: 0 }
}

export async function ensureTopics(state: RpcState, parentId: string): Promise<void> {
  const parent = state.conversation(parentId)
  for (const child of state.subchannels(parentId)) await materializeTopic(state, parent, child)
}

export async function materializeTopic(state: RpcState, parent: IMConversation, child: IMConversation): Promise<{ topic: tl.RawForumTopic, top: MaterializedMessage }> {
  const stored = sortNewest((await state.store.readProjectedHistory(state.sid, child.id, { limit: 1 })).flatMap((e) => materializeProjected(e)))
  for (const item of stored) state.rememberMessage(item)
  const history = stored.length ? stored : await loadHistory(state, child.id, { limit: 100 })
  const top = history[0], oldest = history.at(-1)
  if (!top || !oldest) throw new RpcError(500, 'FORUM_TOPIC_EMPTY')
  await state.syncStoredUsers([oldest.source.senderId, top.source.senderId])
  const topicId = await state.store.getOldestTlMessageId(state.sid, child.id) ?? oldest.tlId
  state.index.topicToConversation.set(topicId, child.id)
  state.index.conversationToTopic.set(child.id, topicId)
  const [dialogRows, dbMentions, mentionHints] = await Promise.all([
    state.store.readDialogs(state.sid, [child.id]),
    state.store.countUnreadMentions(state.sid, child.id),
    state.sync?.canPull(state.session, 'unreadMentions', { conversationId: child.id, conversationKind: child.kind })
      ? state.sync.getUnreadMentionHints(state.sid, [child.id])
      : Promise.resolve(undefined),
  ])
  const dialog = dialogRows[0]
  const unreadCount = dialog?.unreadCount ?? 0
  const unreadMentionsCount = Math.max(dbMentions, mentionHints?.get(child.id) ?? 0)
  let readInboxMaxId = unreadCount > 0 ? 0 : top.tlId
  if (unreadCount > 0 && dialog?.readInboxMaxMessage) {
    const boundary = await state.store.findProjectedByPlatformId(state.sid, child.id, dialog.readInboxMaxMessage.id)
    readInboxMaxId = boundary ? Math.max(...boundary.parts.map((p) => p.tlMessageId)) : 0
  }
  return {
    top,
    topic: {
      _: 'forumTopic', id: topicId, date: oldest.source.timestamp, peer: { _: 'peerChannel', channelId: state.peerId(parent.id) },
      title: child.title, iconColor: 0x6fb9f0, topMessage: top.tlId, readInboxMaxId, readOutboxMaxId: top.tlId,
      unreadCount, unreadMentionsCount, unreadReactionsCount: 0, unreadPollVotesCount: 0,
      fromId: { _: 'peerUser', userId: state.userId(oldest.source.senderId) },
      notifySettings: await topicNotifySettings(state, parent.id, topicId),
      draft: (await state.options.drafts?.get(state.sid, child.id, topicId))?.draft,
    },
  }
}

export async function resolveMentionConversation(state: RpcState, peer: tl.TypeInputPeer, topMsgId?: number): Promise<string> {
  const peerId = state.resolvePeer(peer)
  if (!topMsgId) return peerId
  await ensureTopics(state, peerId)
  const childId = state.index.topicToConversation.get(topMsgId)
  if (!childId || state.conversation(childId).parentId !== peerId) throw new RpcError(400, 'MSG_ID_INVALID')
  return childId
}

export const preloadUnreadMentionCounts = (state: RpcState, conversationIds: readonly string[]): Promise<ReadonlyMap<string, number>> =>
  conversationIds.length ? state.store.countUnreadMentionsMany(state.sid, conversationIds) : Promise.resolve(new Map())

export async function syncMentionStates(
  state: RpcState, conversationId: string, history: readonly MaterializedMessage[], unreadCount: number, preloadedUnreadCount?: number,
): Promise<number> {
  if (state.conversation(conversationId).kind === 'direct') {
    const unread = preloadedUnreadCount ?? await state.store.countUnreadMentions(state.sid, conversationId)
    for (const item of history) item.unreadMention = false
    return unread ? -(await state.store.markMentionsRead(state.sid, conversationId)).length : 0
  }
  const logical = uniqueById(history.filter((i) => i.ordinal === 0).map((i) => ({ ...i, id: i.tlId }))).sort((a, b) => b.tlId - a.tlId)
  const unreadIds = new Set(logical.filter((i) => i.source.outgoing !== true).slice(0, Math.max(0, unreadCount)).map((i) => i.tlId))
  let created = 0
  for (const item of logical) {
    if (!state.messageMentioned(item.source, state.messageReplyHeader(item.source)?.replyToMsgId)) continue
    if (await state.store.setMessageMentioned(state.sid, conversationId, item.tlId, true, unreadIds.has(item.tlId))) created++
  }
  await applyUnreadMentionState(state, conversationId, history)
  return created
}

async function unreadMentionMessages(state: RpcState, conversationId: string): Promise<MaterializedMessage[]> {
  const output = (await state.store.listUnreadMentions(state.sid, conversationId))
    .flatMap((entry) => entry.parts.filter((p) => p.ordinal === 0).map((p) => materializePart(entry, p, true)))
    .sort((a, b) => b.tlId - a.tlId)
  for (const item of output) state.rememberMessage(item)
  await state.rememberReplyTargets(output.map((i) => i.source), false)
  return output
}

async function applyUnreadMentionState(state: RpcState, conversationId: string, history: readonly MaterializedMessage[]): Promise<void> {
  const unreadIds = await state.store.listUnreadMentionIds(state.sid, conversationId)
  for (const item of history) item.unreadMention = item.ordinal === 0 && unreadIds.has(item.tlId)
}

async function markRead(state: RpcState, displayId: string, tlMessageId: number, excludeConnection?: ServerConnection): Promise<PlatformEventPublishResult> {
  const wildcard = tlMessageId <= 0 || tlMessageId >= 0x7fffffff
  const projected = wildcard ? undefined : await state.findReadProjection(displayId, tlMessageId)
  const known = wildcard || projected ? undefined : state.index.tlToMessage.get(tlMessageId)
  const requestedRef = projected?.source ?? (known ? { id: known.platformMessageId, conversationId: known.peerId, nativeSequence: known.nativeSequence } : undefined)
  const fallback = requestedRef ? undefined : await state.store.findLatestProjected(state.sid, displayId)
  const ref = requestedRef ?? fallback?.source
  const isMarkAll = wildcard || !requestedRef
  if (!ref) {
    const conv = state.conversation(displayId)
    const wasMarked = await state.store.getUnreadMark(state.sid, displayId)
    await state.store.setConversationUnreadCount(state.sid, displayId, 0)
    if (wasMarked) await state.store.setUnreadMark(state.sid, displayId, false)
    if (!isLocalOnlyConversation(conv)) {
      if (state.sync) {
        if (state.platform.capabilities.sync?.readState?.markAll) {
          await state.sync.onLocalMarkRead(state.session, conv, { markAll: true })
        }
        if (wasMarked) await state.sync.onLocalUnreadMark(state.session, conv, false)
      } else if (state.platform.capabilities.sync?.readState?.write && state.platform.capabilities.sync?.readState?.markAll && state.platform.markRead) {
        void (async () => state.platform.markRead!(state.session, { conversationId: displayId, markAll: true }))().catch((error) => {
          state.options.onTrace?.('upstream mark-read failed conversation=%s error=%s', displayId, formatError(error))
        })
      }
    }
    return
  }
  const target = state.conversation(ref.conversationId)
  if (target.id !== displayId && target.parentId !== displayId) return
  const localOnly = isLocalOnlyConversation(target)
  const wasMarked = await state.store.getUnreadMark(state.sid, target.id)
  const seqNum = projected ? (projected.parts[0]?.nativeSequence ?? messageNativeSequence(projected.source))
    : fallback ? (fallback.parts[0]?.nativeSequence ?? messageNativeSequence(fallback.source))
    : ref.nativeSequence
  const seq = seqNum !== undefined && seqNum !== null ? String(seqNum) : undefined
  // 异步发起上游已读上报但不阻塞本地提交；即使关闭同步或平台不支持，仍须更新本地红点并通知其它 TG 设备。
  if (!localOnly) {
    if (state.sync) {
      await state.sync.onLocalMarkRead(state.session, target, {
        messageId: ref.id,
        ...(isMarkAll ? { markAll: true } : {}),
        ...(seq ? { seq } : {}),
      })
      if (wasMarked) await state.sync.onLocalUnreadMark(state.session, target, false)
    } else if (state.platform.capabilities.sync?.readState?.write && state.platform.markRead) {
      void (async () => state.platform.markRead!(state.session, {
        conversationId: target.id,
        messageId: ref.id,
        ...(isMarkAll ? { markAll: true } : {}),
      }))().catch((error) => {
        state.options.onTrace?.('upstream mark-read failed conversation=%s message=%s error=%s', target.id, ref.id, formatError(error))
      })
    }
  }
  return state.options.onLocalEvent?.(state.session, {
    type: 'read',
    conversationId: target.id,
    upToMessageId: ref.id,
    ...(wasMarked ? { clearUnreadMark: true } : {}),
  }, state.localDelivery(excludeConnection))
}

function emitMentionRead(
  state: RpcState, conversationId: string, tlMessageIds: readonly number[], topMsgId: number | undefined,
  excludeConnection?: ServerConnection, publish?: MentionReadPublisher,
): Promise<{ pts: number, ptsCount: number }> | undefined {
  if (!publish) return
  const target = state.conversation(conversationId)
  return publish(state.session, state.parentConv(target), tlMessageIds, topMsgId ?? (target.parentId ? state.index.conversationToTopic.get(target.id) : undefined), excludeConnection)
}
