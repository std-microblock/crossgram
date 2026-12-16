import type { Database, Query } from '@cordisjs/plugin-database'
import { escapeRegExpLiteral, mediaSearchKind, partKindsMatchSearchKinds, SEARCH_KIND } from '../message-search.js'
import type { MessageSearchQuery, MessageSearchResult, SearchPartIndexEntry } from '../message-store.js'
import type { IMMessageRow } from '../models.js'
import { getPostgresClient, PostgresSearchBackend, type PostgresPartCountGroup } from '../postgres-search.js'
import { mapConcurrent, TtlCache } from '../util/async.js'

const SEARCH_INDEX_CHUNK = 500
const SEARCH_INDEX_CHUNK_CONCURRENCY = 3
const SEARCH_INDEX_CACHE_TTL = 30_000
const SEARCH_INDEX_CACHE_LIMIT = 8
/** 紧凑列式存储下 15 万条分片仅 ~3.3 MiB；超过上限时只服务本次请求不留内存。 */
const SEARCH_INDEX_CACHE_MAX_ROWS = 150_000

export type PartIndexQuery = Omit<MessageSearchQuery, 'limit' | 'before'>

export interface SearchPartIndexRow extends SearchPartIndexEntry {
  ordinal: number
  partKind: number
  messageKinds: number
}

/** 分片级索引的紧凑列式存储（每条 22 字节）。 */
export interface CompactPartIndexRows {
  readonly length: number
  readonly tlMessageId: Int32Array
  readonly timestamp: Float64Array
  readonly messageId: Int32Array
  readonly ordinal: Uint16Array
  readonly partKind: Uint16Array
  readonly messageKinds: Uint16Array
}

export function packPartIndexRows(rows: readonly SearchPartIndexRow[]): CompactPartIndexRows {
  const length = rows.length
  const out = {
    length,
    tlMessageId: new Int32Array(length), timestamp: new Float64Array(length), messageId: new Int32Array(length),
    ordinal: new Uint16Array(length), partKind: new Uint16Array(length), messageKinds: new Uint16Array(length),
  }
  for (let i = 0; i < length; i++) {
    const r = rows[i]!
    out.tlMessageId[i] = r.tlMessageId; out.timestamp[i] = r.timestamp; out.messageId[i] = r.messageId
    out.ordinal[i] = r.ordinal; out.partKind[i] = r.partKind; out.messageKinds[i] = r.messageKinds
  }
  return out
}

export function filterPartIndexRows(rows: CompactPartIndexRows, mask: number): SearchPartIndexEntry[] {
  const output: SearchPartIndexEntry[] = []
  for (let i = 0; i < rows.length; i++) {
    const matched = mask === 0
      ? rows.ordinal[i] === 0
      : partKindsMatchSearchKinds(rows.messageKinds[i]!, rows.ordinal[i]!, rows.partKind[i]!, mask)
    if (matched) output.push({ tlMessageId: rows.tlMessageId[i]!, timestamp: rows.timestamp[i]!, messageId: rows.messageId[i]! })
  }
  return output
}

const coversMask = (cached: number, mask: number): boolean => cached === 0 || (mask !== 0 && (cached & mask) === mask)

/** 基于 `TtlCache` 的短期搜索缓存：支持并发去重、掩码超集复用、按会话失效，且绝不淘汰飞行中条目。 */
class ScopedTtlCache<V> {
  private readonly _cache = new TtlCache<string, V>(SEARCH_INDEX_CACHE_TTL, SEARCH_INDEX_CACHE_LIMIT)
  private readonly _meta = new Map<string, { conversationIds: readonly string[], mask?: number, promise?: Promise<V> }>()

  getOrLoad(
    key: string,
    conversationIds: readonly string[],
    load: () => Promise<V>,
    mask?: number,
    shouldCache?: (value: V) => boolean,
  ): Promise<V> {
    const existing = this._meta.get(key)
    if (mask !== undefined && existing?.mask !== undefined && !coversMask(existing.mask, mask)) this._delete(key)
    let started = false
    const promise = this._cache.getOrLoad(key, () => (started = true, load()))
    if (started) {
      const meta: { conversationIds: readonly string[], mask?: number, promise?: Promise<V> } = { conversationIds, mask, promise }
      this._meta.set(key, meta)
      void promise.then((value) => {
        if (this._meta.get(key) !== meta) return
        meta.promise = undefined
        if (shouldCache && !shouldCache(value)) this._delete(key)
        if (this._meta.size > SEARCH_INDEX_CACHE_LIMIT) {
          for (const [k, m] of this._meta) if (!m.promise && this._cache.get(k) === undefined) this._meta.delete(k)
        }
      }, () => { if (this._meta.get(key) === meta) this._meta.delete(key) })
    }
    return promise
  }

  invalidate(conversationId: string): void {
    for (const [key, meta] of this._meta) {
      if (!meta.conversationIds.length || meta.conversationIds.includes(conversationId)) this._delete(key)
    }
  }

  private _delete(key: string): void {
    this._cache.delete(key)
    this._meta.delete(key)
  }
}

export class SearchCacheState {
  readonly partIndex = new ScopedTtlCache<CompactPartIndexRows>()
  readonly partCount = new ScopedTtlCache<PostgresPartCountGroup[]>()
  readonly count = new ScopedTtlCache<number>()
  readonly page = new ScopedTtlCache<MessageSearchResult>()
  private _postgres?: PostgresSearchBackend | null

  postgres(database: Database): PostgresSearchBackend | undefined {
    if (this._postgres === undefined) {
      const client = getPostgresClient(database)
      this._postgres = client ? new PostgresSearchBackend(client) : null
    }
    return this._postgres ?? undefined
  }

  invalidate(conversationId: string): void {
    this.partIndex.invalidate(conversationId)
    this.partCount.invalidate(conversationId)
    this.count.invalidate(conversationId)
    this.page.invalidate(conversationId)
  }

  partCountGroups(database: Database, pg: PostgresSearchBackend, sessionId: string, query: PartIndexQuery, mask: number) {
    return this.partCount.getOrLoad(searchCacheKey(sessionId, query), [...(query.platformConversationIds ?? [])], async () => {
      const conversationIds = await resolveSearchConversationIds(database, sessionId, query.platformConversationIds)
      return conversationIds === null ? [] : pg.queryPartCountGroups({ platformSessionId: sessionId, conversationIds, ...query, kinds: mask || undefined })
    }, mask)
  }

  partIndexRows(database: Database, sessionId: string, query: PartIndexQuery, mask: number) {
    return this.partIndex.getOrLoad(
      searchCacheKey(sessionId, query), [...(query.platformConversationIds ?? [])],
      () => loadSearchPartIndexRows(database, this.postgres(database), sessionId, query, mask),
      mask, (rows) => rows.length <= SEARCH_INDEX_CACHE_MAX_ROWS,
    )
  }
}

export function searchCacheKey(sessionId: string, query: Omit<MessageSearchQuery, 'limit'>, full = false, limit?: number): string {
  const base: unknown[] = [
    sessionId,
    query.platformConversationIds ? [...query.platformConversationIds].sort() : null,
    [...query.terms].sort(),
    query.senderUserId ?? null, query.minTimestamp ?? null, query.maxTimestamp ?? null,
  ]
  if (full) {
    base.push(query.kinds ?? 0, query.before ? [query.before.timestamp, query.before.messageId] : null)
    if (limit !== undefined) base.push(limit)
  }
  return JSON.stringify(base)
}

/** 返回 `undefined` 表示全账号搜索；`null` 表示限定为空或均不存在。 */
export async function resolveSearchConversationIds(
  database: Database, sessionId: string, platformConversationIds?: readonly string[],
): Promise<number[] | undefined | null> {
  if (!platformConversationIds) return undefined
  if (!platformConversationIds.length) return null
  const rows = await database.get('mtproto_im_conversation', {
    platformSessionId: sessionId, platformConversationId: { $in: [...new Set(platformConversationIds)] },
  }, ['id'])
  return rows.length ? rows.map((r) => r.id) : null
}

export async function buildSearchPredicate(
  database: Database, sessionId: string, query: Omit<MessageSearchQuery, 'limit'>,
): Promise<Query.Expr<IMMessageRow> | undefined> {
  const conversationIds = await resolveSearchConversationIds(database, sessionId, query.platformConversationIds)
  if (conversationIds === null) return
  const and: Query.Expr<IMMessageRow>[] = query.terms.map((term) => ({ searchText: { $regex: escapeRegExpLiteral(term) } }))
  if (query.before) {
    and.push({ $or: [{ timestamp: { $lt: query.before.timestamp } }, { timestamp: query.before.timestamp, id: { $lt: query.before.messageId } }] })
  }
  const timestamp: Query.FieldExpr<number> = {}
  if (query.minTimestamp !== undefined) timestamp.$gt = query.minTimestamp
  if (query.maxTimestamp !== undefined) timestamp.$lt = query.maxTimestamp
  const kinds: Query.FieldExpr<number> = query.kinds ? { $gt: 0, $bitsAnySet: query.kinds } : {}
  if (!(query.kinds && query.kinds & SEARCH_KIND.PHONE_CALL)) kinds.$bitsAllClear = SEARCH_KIND.SERVICE
  return {
    ...(conversationIds?.length === 1 ? {} : { platformSessionId: sessionId }),
    deleted: false,
    searchKinds: kinds,
    ...(conversationIds ? { conversationId: conversationIds.length === 1 ? conversationIds[0] : { $in: conversationIds } } : {}),
    ...(query.senderUserId !== undefined ? { senderUserId: query.senderUserId } : {}),
    ...(Object.keys(timestamp).length ? { timestamp } : {}),
    ...(and.length ? { $and: and } : {}),
  } as Query.Expr<IMMessageRow>
}

export async function loadSearchPartIndexRows(
  database: Database, pg: PostgresSearchBackend | undefined, sessionId: string, query: PartIndexQuery, mask: number,
): Promise<CompactPartIndexRows> {
  if (pg) {
    const conversationIds = await resolveSearchConversationIds(database, sessionId, query.platformConversationIds)
    return packPartIndexRows(conversationIds === null ? [] : await pg.loadPartIndexRows({
      platformSessionId: sessionId, conversationIds, ...query, kinds: mask || undefined,
    }))
  }
  const where = await buildSearchPredicate(database, sessionId, { ...query, kinds: mask || undefined })
  if (!where) return packPartIndexRows([])
  const rows = await database.get('mtproto_im_message', where, ['id', 'timestamp', 'searchKinds'])
  const chunks: Array<typeof rows> = []
  for (let offset = 0; offset < rows.length; offset += SEARCH_INDEX_CHUNK) chunks.push(rows.slice(offset, offset + SEARCH_INDEX_CHUNK))
  const output: SearchPartIndexRow[] = []
  await mapConcurrent(chunks, SEARCH_INDEX_CHUNK_CONCURRENCY, async (chunk) => {
    const messageIds = chunk.map((r) => r.id)
    const [parts, media] = await Promise.all([
      database.get('mtproto_tl_message_part', { messageId: { $in: messageIds } }, ['messageId', 'mediaId', 'ordinal', 'tlMessageId']),
      database.get('mtproto_im_media', { messageId: { $in: messageIds } }, ['id', 'kind', 'mimeType', 'voice']),
    ])
    const rowsById = new Map(chunk.map((r) => [r.id, r]))
    const mediaById = new Map(media.map((m) => [m.id, m]))
    for (const part of parts) {
      const row = rowsById.get(part.messageId)
      if (!row) continue
      output.push({
        tlMessageId: part.tlMessageId, timestamp: row.timestamp, messageId: row.id, ordinal: part.ordinal,
        partKind: mediaSearchKind(part.mediaId === null ? undefined : mediaById.get(part.mediaId)),
        messageKinds: row.searchKinds,
      })
    }
  })
  return packPartIndexRows(output.sort((a, b) => b.tlMessageId - a.tlMessageId))
}

export function sumPartCountGroups(groups: readonly PostgresPartCountGroup[], mask: number): number {
  let total = 0
  for (const g of groups) {
    if (mask === 0 ? g.ordinal === 0 : partKindsMatchSearchKinds(g.messageKinds, g.ordinal, g.partKind, mask)) total += g.count
  }
  return total
}
