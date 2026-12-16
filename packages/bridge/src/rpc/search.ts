import type { tl } from '@mtcute/core'
import { filterSearchKinds, normalizeSearchTerms, partMatchesSearchKinds } from '../message-search.js'
import type { SearchedMessage, SearchPartIndexEntry } from '../message-store.js'
import type { IMConversation, IMMessage } from '../platform.js'
import { clampLimit } from '../util/json.js'
import { resolveMentionConversation } from './history.js'
import { clampPageLimit, uniqueById, type MaterializedMessage, type RpcState } from './state.js'

const SEARCH_SCAN_ROUNDS = 10
const SEARCH_BATCH_MIN = 20
const SEARCH_BATCH_MAX = 100
const CALENDAR_PERIOD_LIMIT = 100
const POSITIONS_LIMIT = 1_000
const DEFAULT_CALENDAR_UTC_OFFSET_SECONDS = 8 * 60 * 60

interface LocalSearchOptions {
  conversationIds?: string[], q: string, filter: tl.TypeMessagesFilter, fromId?: tl.TypeInputPeer
  minDate: number, maxDate: number, offsetId: number, anchorPeerId?: string, offsetRate?: number
  addOffset: number, limit: number, maxId: number, minId: number, exactCount: boolean
}
interface LocalSearchResult {
  page: MaterializedMessage[], count: number, exact: boolean, hasMore: boolean, sliced: boolean, offsetIdOffset?: number
}

const isMissedCall = (m: IMMessage): boolean =>
  m.content.serviceAction?.type === 'phone-call' && !m.content.serviceAction.duration && m.outgoing !== true
const isMissedCallFilter = (f: tl.TypeMessagesFilter): boolean => f._ === 'inputMessagesFilterPhoneCalls' && f.missed === true
const calendarDayStart = (timestamp: number, utcOffsetSeconds: number): number => {
  const local = timestamp + utcOffsetSeconds
  return local - (((local % 86_400) + 86_400) % 86_400) - utcOffsetSeconds
}

export async function search(state: RpcState, req: tl.messages.RawSearchRequest): Promise<tl.messages.TypeMessages> {
  const peerId = req.peer._ === 'inputPeerEmpty' ? undefined
    : req.topMsgId ? await resolveMentionConversation(state, req.peer, req.topMsgId) : state.resolvePeer(req.peer)
  const result = await localSearch(state, {
    ...(peerId ? { conversationIds: [peerId] } : {}),
    q: req.q, filter: req.filter, fromId: req.fromId, minDate: req.minDate, maxDate: req.maxDate,
    offsetId: req.offsetId, addOffset: req.addOffset, limit: req.limit, maxId: req.maxId, minId: req.minId,
    exactCount: Boolean(peerId) && req.offsetId === 0 && req.addOffset <= 0 && req.maxId === 0,
  })
  return searchResponse(state, result, peerId ? [state.conversation(peerId)] : [])
}

export async function searchGlobal(state: RpcState, req: tl.messages.RawSearchGlobalRequest): Promise<tl.messages.TypeMessages> {
  const conversationIds = req.groupsOnly || req.usersOnly || req.broadcastsOnly
    ? (await state.store.listConversations(state.sid)).filter((conv) => {
        const kind = conv.kind === 'direct' ? 'user' : state.isTelegramChannel(conv) && conv.kind === 'channel' ? 'broadcast' : 'group'
        return (req.groupsOnly && kind === 'group') || (req.usersOnly && kind === 'user') || (req.broadcastsOnly && kind === 'broadcast')
      }).map((conv) => conv.id)
    : undefined
  let anchorPeerId: string | undefined
  if (req.offsetId > 0 && req.offsetPeer._ !== 'inputPeerEmpty') try { anchorPeerId = state.resolvePeer(req.offsetPeer) } catch {}
  const result = await localSearch(state, {
    conversationIds, q: req.q, filter: req.filter, minDate: req.minDate ?? 0, maxDate: req.maxDate ?? 0,
    offsetId: req.offsetId, anchorPeerId, offsetRate: req.offsetRate, addOffset: 0, limit: req.limit, maxId: 0, minId: 0, exactCount: false,
  })
  return searchResponse(state, result, [], true)
}

export async function searchSentMedia(state: RpcState, req: tl.messages.RawSearchSentMediaRequest): Promise<tl.messages.TypeMessages> {
  const result = await localSearch(state, {
    q: req.q, filter: req.filter, fromId: { _: 'inputPeerSelf' },
    minDate: 0, maxDate: 0, offsetId: 0, addOffset: 0, limit: req.limit, maxId: 0, minId: 0, exactCount: false,
  })
  return searchResponse(state, { ...result, sliced: false }, [])
}

export async function getSearchCounters(state: RpcState, req: tl.messages.RawGetSearchCountersRequest): Promise<tl.messages.RawSearchCounter[]> {
  if (req.peer._ === 'inputPeerEmpty') return req.filters.map((filter) => ({ _: 'messages.searchCounter', filter, count: 0 }))
  const peerId = req.topMsgId ? await resolveMentionConversation(state, req.peer, req.topMsgId) : state.resolvePeer(req.peer)
  const kindsList = req.filters.map(filterSearchKinds)
  const masks = [...new Set(kindsList.filter((k): k is number => k !== null))]
  const baseQuery = { platformConversationIds: [peerId], terms: [] }
  if (!req.filters.some(isMissedCallFilter)) {
    const counts = masks.length ? await state.store.countSearchPartsMany(state.sid, baseQuery, masks) : []
    const byKind = new Map(masks.map((mask, i) => [mask, counts[i] ?? 0]))
    return req.filters.map((filter, i) => ({ _: 'messages.searchCounter', filter, count: kindsList[i] === null ? 0 : (byKind.get(kindsList[i]!) ?? 0) }))
  }
  const indexes = masks.length ? await state.store.searchPartIndexMany(state.sid, baseQuery, masks) : []
  const byKind = new Map(masks.map((mask, i) => [mask, indexes[i]]))
  return Promise.all(req.filters.map(async (filter, i) => {
    const entries = kindsList[i] === null ? undefined : byKind.get(kindsList[i]!)
    return { _: 'messages.searchCounter', filter, count: entries ? (await filterMissedCalls(state, entries, filter)).length : 0 }
  }))
}

export async function getSearchResultsCalendar(state: RpcState, req: tl.messages.RawGetSearchResultsCalendarRequest): Promise<tl.messages.RawSearchResultsCalendar> {
  const peerId = state.resolvePeer(req.peer)
  const conv = state.conversation(peerId)
  const index = await searchIndex(state, peerId, req.filter)
  const found = req.offsetId <= 0 && req.offsetDate <= 0 ? 0
    : index.findIndex((e) => (req.offsetId <= 0 || e.tlMessageId < req.offsetId) && (req.offsetDate <= 0 || e.timestamp < req.offsetDate))
  const startIndex = found < 0 ? index.length : found
  const utcOffset = state.options.calendarUtcOffsetSeconds ?? DEFAULT_CALENDAR_UTC_OFFSET_SECONDS
  const periods: tl.RawSearchResultsCalendarPeriod[] = []
  const representatives: SearchPartIndexEntry[] = []
  let current: { day: number, period: tl.RawSearchResultsCalendarPeriod } | undefined
  for (const entry of index.slice(startIndex)) {
    const day = calendarDayStart(entry.timestamp, utcOffset)
    if (current?.day !== day) {
      if (periods.length >= CALENDAR_PERIOD_LIMIT) break
      current = { day, period: { _: 'searchResultsCalendarPeriod', date: day, minMsgId: entry.tlMessageId, maxMsgId: entry.tlMessageId, count: 0 } }
      periods.push(current.period)
      representatives.push(entry)
    }
    current.period.count++
    current.period.minMsgId = Math.min(current.period.minMsgId, entry.tlMessageId)
    current.period.maxMsgId = Math.max(current.period.maxMsgId, entry.tlMessageId)
  }
  const oldest = index.at(-1)
  const page = await materializeIndexEntries(state, representatives, req.filter)
  const [users, projected] = await Promise.all([state.messageSenders(page.map((i) => i.source)), state.projectMessages(page)])
  return {
    _: 'messages.searchResultsCalendar', count: index.length, minDate: oldest?.timestamp ?? 0, minMsgId: oldest?.tlMessageId ?? 0,
    ...(startIndex > 0 ? { offsetIdOffset: startIndex } : {}), periods, messages: projected.messages,
    chats: uniqueById([...state.chatList(conv), ...projected.chats]), users: uniqueById([...users, state.makeSelfUser()]),
  }
}

export async function getSearchResultsPositions(state: RpcState, req: tl.messages.RawGetSearchResultsPositionsRequest): Promise<tl.messages.RawSearchResultsPositions> {
  const index = await searchIndex(state, state.resolvePeer(req.peer), req.filter)
  const start = req.offsetId > 0 ? index.findIndex((e) => e.tlMessageId < req.offsetId) : 0
  const positions = start < 0 ? [] : index.slice(start, start + clampLimit(req.limit, 0, POSITIONS_LIMIT))
    .map((entry, offset) => ({ _: 'searchResultPosition' as const, msgId: entry.tlMessageId, date: entry.timestamp, offset: start + offset }))
  return { _: 'messages.searchResultsPositions', count: index.length, positions }
}

async function searchIndex(state: RpcState, peerId: string, filter: tl.TypeMessagesFilter): Promise<SearchPartIndexEntry[]> {
  const kinds = filterSearchKinds(filter)
  if (kinds === null) return []
  return filterMissedCalls(state, await state.store.searchPartIndex(state.sid, { platformConversationIds: [peerId], terms: [], kinds: kinds || undefined }), filter)
}

async function filterMissedCalls(state: RpcState, entries: readonly SearchPartIndexEntry[], filter: tl.TypeMessagesFilter): Promise<SearchPartIndexEntry[]> {
  if (!isMissedCallFilter(filter)) return [...entries]
  const rows = await state.store.readProjectedByMessageIds(state.sid, entries.map((e) => e.messageId))
  const missed = new Set(rows.filter((r) => isMissedCall(r.source)).map((r) => r.parts[0]?.messageId))
  return entries.filter((e) => missed.has(e.messageId))
}

async function materializeIndexEntries(state: RpcState, entries: readonly SearchPartIndexEntry[], filter: tl.TypeMessagesFilter): Promise<MaterializedMessage[]> {
  if (!entries.length) return []
  const projected = await state.store.readProjectedByMessageIds(state.sid, entries.map((e) => e.messageId))
  const wanted = new Set(entries.map((e) => e.tlMessageId))
  return state.materializeStored(projected, (part) => wanted.has(part.tlMessageId) && (filter._ !== 'inputMessagesFilterEmpty' || part.ordinal === 0))
}

async function localSearch(state: RpcState, options: LocalSearchOptions): Promise<LocalSearchResult> {
  const empty: LocalSearchResult = { page: [], count: 0, sliced: false, exact: true, hasMore: false }
  const kinds = filterSearchKinds(options.filter)
  if (kinds === null) return empty
  const missedOnly = isMissedCallFilter(options.filter)
  let senderUserId: number | undefined
  if (options.fromId) {
    const uid = state.tryResolveInputPeerUser(options.fromId)
    if (!uid) return empty
    senderUserId = uid === state.session.userId ? state.index.selfId : state.userId(uid)
  }
  const query = {
    platformConversationIds: options.conversationIds, terms: normalizeSearchTerms(options.q), senderUserId,
    minTimestamp: options.minDate > 0 ? options.minDate : undefined, maxTimestamp: options.maxDate > 0 ? options.maxDate : undefined, kinds: kinds || undefined,
  }
  const singleConv = options.conversationIds?.length === 1 ? options.conversationIds[0] : undefined
  const limit = clampPageLimit(options.limit)
  if (singleConv && (kinds || options.addOffset < 0)) {
    let offsetId = options.offsetId
    // 部分客户端以 0x3fffffff 作为共享媒体列表起点；非真实消息 ID 时归一化为 0。
    if (kinds && offsetId === 0x3fffffff && !await state.store.findProjectedByTlId(state.sid, offsetId, singleConv)) offsetId = 0
    const index = (await filterMissedCalls(state, await state.store.searchPartIndex(state.sid, query), options.filter))
      .filter((e) => (options.maxId <= 0 || e.tlMessageId < options.maxId) && (options.minId <= 0 || e.tlMessageId > options.minId))
    const olderIndex = offsetId > 0 ? index.findIndex((e) => e.tlMessageId < offsetId) : 0
    const start = Math.max(0, (olderIndex < 0 ? index.length : olderIndex) + options.addOffset)
    const page = await state.visibleMessages(await materializeIndexEntries(state, index.slice(start, start + limit), options.filter))
    return {
      page, count: index.length, exact: true, hasMore: start + limit < index.length,
      sliced: limit === 0 || start > 0 || index.length > page.length || options.offsetId > 0, offsetIdOffset: Math.min(start, index.length),
    }
  }
  const upperTlId = singleConv ? Math.min(...[options.offsetId, options.maxId].filter((id) => id > 0), Infinity) : Infinity
  const lowerTlId = singleConv && options.minId > 0 ? options.minId : 0
  let cursor: { timestamp: number, messageId: number } | undefined
  const anchorConv = singleConv ?? options.anchorPeerId
  if (options.offsetId > 0 && anchorConv) {
    const anchor = await state.store.findProjectedByTlId(state.sid, options.offsetId, anchorConv)
    const anchorMsgId = anchor?.parts[0]?.messageId
    if (anchor && anchorMsgId !== undefined) cursor = { timestamp: anchor.source.timestamp, messageId: singleConv ? anchorMsgId + 1 : anchorMsgId }
  }
  if (!cursor && !singleConv && options.offsetRate && options.offsetRate > 0) cursor = { timestamp: options.offsetRate + 1, messageId: 0 }
  const start = Math.max(0, options.addOffset), needed = start + limit
  const collected: MaterializedMessage[] = []
  let hasMore = limit > 0
  for (let round = 0; round < SEARCH_SCAN_ROUNDS && hasMore && collected.length < needed; round++) {
    const batch = Math.min(SEARCH_BATCH_MAX, Math.max(SEARCH_BATCH_MIN, needed - collected.length + 1))
    const result = await state.store.searchMessages(state.sid, { ...query, before: cursor, limit: batch })
    hasMore = result.hasMore
    const last = result.messages.at(-1)
    if (last) cursor = { timestamp: last.source.timestamp, messageId: last.messageId }
    const items = await state.materializeStored(result.messages, (part, message) => {
      if (part.tlMessageId >= upperTlId || part.tlMessageId <= lowerTlId || (missedOnly && !isMissedCall(message.source))) return false
      if (!kinds) return part.ordinal === 0
      const media = part.mediaId === null ? undefined : message.media.find((e) => e.id === part.mediaId)
      return partMatchesSearchKinds((message as SearchedMessage).searchKinds, { ordinal: part.ordinal, media }, kinds)
    })
    collected.push(...await state.visibleMessages(items))
  }
  const page = collected.slice(start, start + limit)
  const more = collected.length > start + limit || hasMore
  const exact = options.exactCount || limit === 0
  const exhausted = limit > 0 && !more && start === 0 && options.offsetId === 0 && options.maxId === 0 && options.minId === 0
  const count = !exact ? start + page.length + (more ? 1 : 0)
    : exhausted ? page.length
    : kinds ? (await state.store.countSearchPartsMany(state.sid, query, [kinds]))[0] ?? 0
    : await state.store.countSearchMessages(state.sid, query)
  return { page, count, exact, hasMore: more, sliced: more || start > 0 || options.offsetId > 0 || options.maxId > 0 || limit === 0 || count > page.length }
}

async function searchResponse(state: RpcState, result: LocalSearchResult, baseConversations: readonly IMConversation[], global = false): Promise<tl.messages.TypeMessages> {
  const { page } = result
  const conversations = new Map(baseConversations.map((c) => [c.id, c]))
  for (const item of page) if (!conversations.has(item.source.conversationId)) conversations.set(item.source.conversationId, state.conversation(item.source.conversationId))
  const convList = [...conversations.values()]
  const [peerUsers, senders, projected] = await Promise.all([
    Promise.all(convList.filter((c) => c.kind === 'direct').map((c) => state.getPeerUser(c.id, c.title))),
    state.messageSenders(page.map((i) => i.source)),
    state.projectMessages(page),
  ])
  const chats = uniqueById([
    ...convList.flatMap((c) => c.kind === 'direct' ? [] : c.parentId ? [state.makeChat(state.conversation(c.parentId)), state.makeChat(c)] : [state.makeChat(c)]),
    ...projected.chats,
  ])
  const users = uniqueById([...peerUsers, ...senders, state.makeSelfUser()])
  if (!result.sliced) return { _: 'messages.messages', messages: projected.messages, topics: [], chats, users }
  const last = page.at(-1)
  return {
    _: 'messages.messagesSlice', count: result.count, messages: projected.messages, topics: [], chats, users,
    ...(result.exact ? {} : { inexact: true }),
    ...(result.offsetIdOffset !== undefined ? { offsetIdOffset: result.offsetIdOffset } : {}),
    ...(global && result.hasMore && last ? { nextRate: last.source.timestamp } : {}),
  } as tl.messages.RawMessagesSlice
}
