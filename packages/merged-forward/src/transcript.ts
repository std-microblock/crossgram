import type { tl } from '@mtcute/core'
import { defaultDetachedPlan, userDisplayName, type IMMessageSnapshot } from '@mtproto-relay/bridge'

/** 避开客户端表示“从历史开头读取”的 `offsetId = 1` 哨兵值。 */
export const TRANSCRIPT_MESSAGE_ID_BASE = 1000
/** 每条归档消息预留的 ID 步长，用于容纳单条消息拆分出的多个 part。 */
const TRANSCRIPT_MESSAGE_ID_STRIDE = 1000
const FIRST_MESSAGE_OFFSET_ID = 1

/** 按归档时间序分配消息 ID，满足客户端用 `offset_id`/`max_id`/`min_id` 游标分页及同秒消息排序。 */
export function transcriptMessageId(rank: number, ordinal: number): number {
  return TRANSCRIPT_MESSAGE_ID_BASE + rank * TRANSCRIPT_MESSAGE_ID_STRIDE + ordinal
}

/** 聊天记录消息 ID 对应的归档序号；不是聊天记录里的 ID 时返回 `undefined`。 */
export function transcriptMessageRank(messageId: number): number | undefined {
  const offset = messageId - TRANSCRIPT_MESSAGE_ID_BASE
  if (!Number.isSafeInteger(offset) || offset < 0) return
  return Math.floor(offset / TRANSCRIPT_MESSAGE_ID_STRIDE)
}

export function chronologicalSnapshots(snapshots: readonly IMMessageSnapshot[]): IMMessageSnapshot[] {
  return snapshots
    .map((snapshot, index) => ({ snapshot, index }))
    .sort((left, right) => left.snapshot.timestamp - right.snapshot.timestamp || left.index - right.index)
    .map((entry) => entry.snapshot)
}

export function transcriptRanks(snapshots: readonly IMMessageSnapshot[]): Map<string, number> {
  return new Map(chronologicalSnapshots(snapshots).map((snapshot, rank) => [snapshot.id, rank]))
}

export function computeTranscriptMessageIds(snapshots: readonly IMMessageSnapshot[]): Set<number> {
  const ids = new Set<number>()
  for (const [rank, snapshot] of chronologicalSnapshots(snapshots).entries()) {
    const count = defaultDetachedPlan(snapshot).parts.length
    for (let ordinal = 0; ordinal < count; ordinal++) ids.add(transcriptMessageId(rank, ordinal))
  }
  return ids
}

export function snapshotPreview(snapshots: readonly IMMessageSnapshot[]): string | undefined {
  const lines = [...snapshots]
    .sort((left, right) => left.timestamp - right.timestamp)
    .slice(0, 4)
    .map((snapshot) => {
      const sender = snapshot.sender ? userDisplayName({ ...snapshot.sender, id: snapshot.senderId }) : snapshot.senderId
      const content = snapshot.content.parts.map((part) => {
        if (part.type === 'text') return part.text.trim()
        if (part.type === 'media') return part.media.kind === 'image' ? '[图片]' : part.media.name?.trim() || '[文件]'
        if (part.type === 'sticker') return '[表情]'
        if (part.type === 'card') return part.card.title?.trim() || '[卡片消息]'
        return `[${part.bundle.title || '聊天记录'}]`
      }).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
      return content ? `${sender}: ${content}` : ''
    })
    .filter(Boolean)
  return lines.join('\n') || undefined
}

/** 聊天记录虚拟消息的归属索引：只有唯一属主的 ID 可以回答，重号的 ID 只能拒答。 */
export interface VirtualMessageIndex {
  /** 消息 ID → 唯一属主的那条消息 */
  messages: Map<number, tl.TypeMessage>
  /** 消息 ID → 所有声称拥有它的虚拟群 ID（至少两个） */
  ambiguous: Map<number, number[]>
}

/** 按消息 ID 归档若干聊天记录投影出的消息；仅当恰好一个记录拥有该 ID 时认领，重号归入 `ambiguous`。 */
export function collectVirtualMessages(
  owners: Iterable<{ chatId: number, messages: readonly tl.TypeMessage[] }>,
): VirtualMessageIndex {
  const held = new Map<number, { message: tl.TypeMessage, chatIds: number[] }>()
  for (const { chatId, messages } of owners) {
    for (const message of messages) {
      const entry = held.get(message.id)
      if (!entry) held.set(message.id, { message, chatIds: [chatId] })
      else if (!entry.chatIds.includes(chatId)) entry.chatIds.push(chatId)
    }
  }
  const index: VirtualMessageIndex = { messages: new Map(), ambiguous: new Map() }
  for (const [id, entry] of held) {
    if (entry.chatIds.length === 1) index.messages.set(id, entry.message)
    else index.ambiguous.set(id, entry.chatIds)
  }
  return index
}

export function transcriptDialog(chatId: number): tl.RawDialog {
  return {
    _: 'dialog', peer: { _: 'peerChat', chatId },
    topMessage: 0, readInboxMaxId: 0, readOutboxMaxId: 0,
    unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0, unreadPollVotesCount: 0,
    notifySettings: { _: 'peerNotifySettings' },
  }
}

export type TranscriptCursor = Pick<tl.messages.RawGetHistoryRequest, 'offsetId' | 'addOffset' | 'maxId' | 'minId' | 'limit'>

/** 取聊天记录的一页，与 `messages.getHistory` / `messages.search` 的 `offset_id`/`add_offset`/`max_id`/`min_id` 语义一致。 */
export function selectTranscriptPage(messages: readonly tl.TypeMessage[], request: TranscriptCursor): tl.TypeMessage[] {
  let filtered = [...messages]
  if (request.maxId > 0) filtered = filtered.filter((message) => message.id < request.maxId)
  if (request.minId > 0) filtered = filtered.filter((message) => message.id > request.minId)
  const limit = Math.max(0, request.limit)
  if (!filtered.length) return []
  // `offsetId = 1` 是客户端「从历史开头读」的哨兵，低于所有聊天记录 ID。
  if (request.offsetId === FIRST_MESSAGE_OFFSET_ID) return filtered.slice(Math.max(0, filtered.length - limit))
  if (request.offsetId > filtered[0]!.id) {
    // 越过最新一条的负偏移请求（如 `loadMessagesDown`）必须回空页以置上 `loadedAtBottom`；
    // `addOffset >= 0` 的锚点跳转（`anchor + 1`）仍返回含锚点的最新一页。
    return request.addOffset < 0 ? [] : filtered.slice(0, limit)
  }
  let start = 0
  if (request.offsetId > 0) {
    const below = filtered.findIndex((message) => message.id < request.offsetId)
    start = below < 0 ? filtered.length : below
  }
  const begin = Math.max(0, start + request.addOffset)
  return filtered.slice(begin, begin + limit)
}

/** 合并转发会话内的大小写不敏感子串搜索；空 query 视为全部命中以支持范围翻页。 */
export function searchTranscript(messages: readonly tl.TypeMessage[], query: string): tl.TypeMessage[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...messages]
  return messages.filter((message) => message._ === 'message' && message.message.toLowerCase().includes(needle))
}

export function inputMessageId(input: tl.TypeInputMessage): number {
  return input._ === 'inputMessageID' || input._ === 'inputMessageReplyTo' ? input.id : 0
}

export function messageDate(message: tl.TypeMessage): number {
  return message._ === 'messageEmpty' ? 0 : message.date
}

export function uniqueById<T extends { _: string, id: number }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [`${item._}:${item.id}`, item])).values()]
}
