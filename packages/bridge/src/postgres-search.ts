import type { Database } from '@cordisjs/plugin-database'
import { mediaSearchKind, SEARCH_KIND, searchTermBigrams } from './message-search.js'
import type { IMMediaKind } from './platform.js'
import { SingleFlight } from './util/async.js'

export const POSTGRES_SEARCH_BIGRAMS_FN = 'crossgram_search_bigrams'
export const POSTGRES_SEARCH_GIN_INDEX = 'mtproto_im_message_search_bigrams_gin'
export const POSTGRES_MEDIA_CONV_INDEX = 'mtproto_im_message_media_conv_partial_idx'
export const POSTGRES_MEDIA_SESSION_INDEX = 'mtproto_im_message_media_session_partial_idx'

const RECENT_PROBE_LIMIT = 2_000
const RECENT_PROBE_MAX_PAGE_LIMIT = 200
const PART_INDEX_FROM = `FROM "mtproto_im_message" m JOIN "mtproto_tl_message_part" p ON p."messageId" = m."id" LEFT JOIN "mtproto_im_media" med ON med."id" = p."mediaId"`
const MEDIA_PARTIAL_INDEXES = [[POSTGRES_MEDIA_CONV_INDEX, 'conversationId'], [POSTGRES_MEDIA_SESSION_INDEX, 'platformSessionId']] as const

const CREATE_BIGRAMS_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION "${POSTGRES_SEARCH_BIGRAMS_FN}"(input text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT COALESCE(ARRAY(
    SELECT DISTINCT substr(input, i, 2)
    FROM generate_series(1, GREATEST(char_length(input) - 1, 0)) AS i
    WHERE ascii(substr(input, i, 1)) > 32 AND ascii(substr(input, i + 1, 1)) > 32
  ), ARRAY[]::text[]);
$$`

export interface PostgresClient {
  unsafe<Row = Record<string, unknown>>(query: string, params?: unknown[]): Promise<Row[]>
}

export interface PostgresSearchParams {
  platformSessionId: string
  conversationIds?: readonly number[]
  terms: readonly string[]
  senderUserId?: number
  minTimestamp?: number
  maxTimestamp?: number
  kinds?: number
  before?: { timestamp: number, messageId: number }
}

export interface PostgresPartIndexRow {
  tlMessageId: number
  timestamp: number
  messageId: number
  ordinal: number
  partKind: number
  messageKinds: number
}

export interface PostgresPartCountGroup {
  ordinal: number
  partKind: number
  messageKinds: number
  count: number
}

type RawMediaCols = { messageKinds: number | string, mediaKind: string | null, mediaMimeType: string | null, mediaVoice: boolean | null }
type RawPartCountGroupRow = RawMediaCols & { isFirst: boolean, cnt: number | string }
type RawPartIndexRow = RawMediaCols & { tlMessageId: number | string, timestamp: number | string, messageId: number | string, ordinal: number | string }
type InternalDriver = { constructor?: { name?: string }, postgres?: PostgresClient }
type TraceFn = (format: string, ...args: unknown[]) => void

export function getDatabaseDriver(database: Database): InternalDriver | undefined {
  try {
    return (database as unknown as { getDriver?: (table: string) => InternalDriver | undefined }).getDriver?.('mtproto_im_message')
  } catch {
    return undefined
  }
}

/** 若底层驱动是 PostgreSQL，返回原始 `postgres.js` 客户端；否则返回 `undefined`。 */
export function getPostgresClient(database: Database): PostgresClient | undefined {
  const driver = getDatabaseDriver(database)
  return driver?.constructor?.name === 'postgres' && typeof driver.postgres?.unsafe === 'function' ? driver.postgres : undefined
}

export class PostgresSearchBackend {
  private _ginReady: boolean | undefined
  private readonly _ginFlight = new SingleFlight<string, boolean>()
  private readonly _ensureFlight = new SingleFlight<string, void>()

  constructor(private readonly _client: PostgresClient) {}

  /** 按需并发建立 bigram GIN 与共享媒体部分索引；自动清理上次中断留下的 `INVALID` 索引。 */
  ensureIndexes(onTrace?: TraceFn): Promise<void> {
    return this._ensureFlight.run('ensure', () => this._ensureIndexesImpl(onTrace))
  }

  private async _ensureIndexesImpl(onTrace?: TraceFn): Promise<void> {
    const [table] = await this._client.unsafe<{ oid: string | null }>(`SELECT to_regclass('mtproto_im_message')::text AS oid`)
    if (!table?.oid) return
    const expected = [POSTGRES_SEARCH_GIN_INDEX, POSTGRES_MEDIA_CONV_INDEX, POSTGRES_MEDIA_SESSION_INDEX]
    const existing = await this._queryIndexStates(expected)
    if (expected.every((name) => existing.get(name) === true)) { this._ginReady = true; return }

    for (const name of expected) {
      if (existing.get(name) === false) {
        onTrace?.('postgres search dropping invalid index %s', name)
        await this._client.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`)
        existing.delete(name)
      }
    }

    let createdGin = false
    let ginExprColumn = 2
    if (existing.get(POSTGRES_SEARCH_GIN_INDEX) !== true) {
      await this._client.unsafe(CREATE_BIGRAMS_FUNCTION_SQL)
      const hasBtreeGin = await this._ensureBtreeGin(onTrace)
      const keyExpr = hasBtreeGin ? `"conversationId", "${POSTGRES_SEARCH_BIGRAMS_FN}"("searchText")` : `"${POSTGRES_SEARCH_BIGRAMS_FN}"("searchText")`
      ginExprColumn = hasBtreeGin ? 2 : 1
      onTrace?.('postgres search creating index %s (btree_gin=%s)', POSTGRES_SEARCH_GIN_INDEX, String(hasBtreeGin))
      await this._client.unsafe(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${POSTGRES_SEARCH_GIN_INDEX}" ON "mtproto_im_message" USING gin (${keyExpr}) WHERE "deleted" = false AND "searchText" <> ''`,
      )
      createdGin = true
    }

    for (const [name, leadCol] of MEDIA_PARTIAL_INDEXES) {
      if (existing.get(name) === true) continue
      onTrace?.('postgres search creating index %s', name)
      await this._client.unsafe(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "mtproto_im_message" ("${leadCol}", "timestamp" DESC, "id" DESC, "searchKinds") WHERE "deleted" = false AND "searchKinds" > 0`,
      )
    }

    if (createdGin) {
      try {
        await this._client.unsafe(`ALTER INDEX "${POSTGRES_SEARCH_GIN_INDEX}" ALTER COLUMN ${ginExprColumn} SET STATISTICS 500`)
        await this._client.unsafe('ANALYZE "mtproto_im_message"')
      } catch (error) {
        onTrace?.('postgres search post-index analyze skipped: %s', String(error))
      }
    }

    this._ginReady = (await this._queryIndexStates([POSTGRES_SEARCH_GIN_INDEX])).get(POSTGRES_SEARCH_GIN_INDEX) === true
    onTrace?.('postgres search indexes ready (gin=%s)', String(this._ginReady))
  }

  private async _ensureBtreeGin(onTrace?: TraceFn): Promise<boolean> {
    try {
      await this._client.unsafe('CREATE EXTENSION IF NOT EXISTS btree_gin')
      return true
    } catch (error) {
      const [ext] = await this._client.unsafe<{ ok: number }>(`SELECT 1 AS ok FROM pg_extension WHERE extname = 'btree_gin'`)
      if (!ext?.ok) onTrace?.('postgres btree_gin unavailable, falling back to single-column GIN: %s', String(error))
      return Boolean(ext?.ok)
    }
  }

  private async _queryIndexStates(names: readonly string[]): Promise<Map<string, boolean>> {
    const rows = await this._client.unsafe<{ relname: string, indisvalid: boolean }>(
      `SELECT c.relname, i.indisvalid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index i ON i.indexrelid = c.oid WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])`,
      [names],
    )
    return new Map(rows.map((r) => [r.relname, Boolean(r.indisvalid)]))
  }

  private _isGinReady(): Promise<boolean> {
    if (this._ginReady !== undefined) return Promise.resolve(this._ginReady)
    return this._ginFlight.run('gin', async () => {
      try {
        return this._ginReady = (await this._queryIndexStates([POSTGRES_SEARCH_GIN_INDEX])).get(POSTGRES_SEARCH_GIN_INDEX) === true
      } catch {
        return false
      }
    })
  }

  private async _prepareWhere(params: PostgresSearchParams, tableAlias?: string) {
    const bigrams = searchTermBigrams(params.terms)
    const useGin = bigrams.length > 0 && await this._isGinReady()
    const builder = new SqlParams()
    return { builder, where: buildMessageWhere(params, builder, { useGin, bigrams, tableAlias }), useGin }
  }

  /** 按 `(timestamp DESC, id DESC)` 返回一页匹配的消息 ID（多取 1 条判定 `hasMore`）。 */
  async searchMessageIds(params: PostgresSearchParams, limit: number): Promise<{ ids: number[], hasMore: boolean }> {
    const { builder, where, useGin } = await this._prepareWhere(params)
    if (useGin && limit > 0 && limit <= RECENT_PROBE_MAX_PAGE_LIMIT && (params.conversationIds === undefined || params.conversationIds.length === 1)) {
      const probed = await this._probeRecentMessageIds(params, limit)
      if (probed.length > limit) return { ids: probed.slice(0, limit), hasMore: true }
    }
    const limitParam = builder.add(limit + 1)
    const rows = await this._client.unsafe<{ id: number | string }>(
      `SELECT "id" FROM "mtproto_im_message" WHERE ${where} ORDER BY "timestamp" DESC, "id" DESC LIMIT ${limitParam}`,
      builder.values,
    )
    return { ids: rows.slice(0, limit).map((r) => Number(r.id)), hasMore: rows.length > limit }
  }

  private async _probeRecentMessageIds(params: PostgresSearchParams, limit: number): Promise<number[]> {
    const builder = new SqlParams()
    const innerWhere = buildMessageWhere(params, builder, { part: 'scan' })
    const outerWhere = buildMessageWhere(params, builder, { part: 'filter' })
    const probeParam = builder.add(Math.max(RECENT_PROBE_LIMIT, limit + 1))
    const limitParam = builder.add(limit + 1)
    const rows = await this._client.unsafe<{ id: number | string }>(
      `WITH recent AS (SELECT "id", "timestamp", "deleted", "searchKinds", "senderUserId", "searchText" FROM "mtproto_im_message" WHERE ${innerWhere} ORDER BY "timestamp" DESC, "id" DESC LIMIT ${probeParam}) SELECT "id" FROM recent WHERE ${outerWhere} ORDER BY "timestamp" DESC, "id" DESC LIMIT ${limitParam}`,
      builder.values,
    )
    return rows.map((r) => Number(r.id))
  }

  async countMessages(params: Omit<PostgresSearchParams, 'before'>): Promise<number> {
    const { builder, where } = await this._prepareWhere(params)
    const [row] = await this._client.unsafe<{ cnt: number | string }>(`SELECT count(*)::int AS cnt FROM "mtproto_im_message" WHERE ${where}`, builder.values)
    return Number(row?.cnt ?? 0)
  }

  async queryPartCountGroups(params: Omit<PostgresSearchParams, 'before'>): Promise<PostgresPartCountGroup[]> {
    const { builder, where } = await this._prepareWhere(params, 'm')
    const rows = await this._client.unsafe<RawPartCountGroupRow>(
      `SELECT (p."ordinal" = 0) AS "isFirst", m."searchKinds" AS "messageKinds", med."kind" AS "mediaKind", med."mimeType" AS "mediaMimeType", med."voice" AS "mediaVoice", count(*)::int AS "cnt" ${PART_INDEX_FROM} WHERE ${where} GROUP BY (p."ordinal" = 0), m."searchKinds", med."kind", med."mimeType", med."voice"`,
      builder.values,
    )
    return rows.map((r) => ({ ordinal: r.isFirst ? 0 : 1, partKind: rawPartKind(r), messageKinds: Number(r.messageKinds), count: Number(r.cnt) }))
  }

  async loadPartIndexRows(params: Omit<PostgresSearchParams, 'before'>): Promise<PostgresPartIndexRow[]> {
    const { builder, where } = await this._prepareWhere(params, 'm')
    const rows = await this._client.unsafe<RawPartIndexRow>(
      `SELECT p."tlMessageId" AS "tlMessageId", m."timestamp" AS "timestamp", m."id" AS "messageId", p."ordinal" AS "ordinal", m."searchKinds" AS "messageKinds", med."kind" AS "mediaKind", med."mimeType" AS "mediaMimeType", med."voice" AS "mediaVoice" ${PART_INDEX_FROM} WHERE ${where} ORDER BY p."tlMessageId" DESC`,
      builder.values,
    )
    return rows.map((r) => ({
      tlMessageId: Number(r.tlMessageId), timestamp: Number(r.timestamp), messageId: Number(r.messageId),
      ordinal: Number(r.ordinal), partKind: rawPartKind(r), messageKinds: Number(r.messageKinds),
    }))
  }
}

class SqlParams {
  readonly values: unknown[] = []
  add(value: unknown): string { return `$${this.values.push(value)}` }
}

function rawPartKind(r: RawMediaCols): number {
  return mediaSearchKind(r.mediaKind ? { kind: r.mediaKind as IMMediaKind, mimeType: r.mediaMimeType, voice: Boolean(r.mediaVoice) } : undefined)
}

function buildMessageWhere(
  params: PostgresSearchParams,
  builder: SqlParams,
  options: { useGin?: boolean, bigrams?: readonly string[], tableAlias?: string, part?: 'all' | 'scan' | 'filter' } = {},
): string {
  const col = (name: string) => options.tableAlias ? `${options.tableAlias}."${name}"` : `"${name}"`
  const part = options.part ?? 'all'
  const clauses: string[] = []
  if (part !== 'filter') {
    if (params.conversationIds?.length === 1) {
      clauses.push(`${col('conversationId')} = ${builder.add(params.conversationIds[0])}`)
    } else {
      clauses.push(`${col('platformSessionId')} = ${builder.add(params.platformSessionId)}`)
      if (params.conversationIds && params.conversationIds.length > 1) {
        clauses.push(`${col('conversationId')} = ANY(${builder.add([...params.conversationIds])}::int[])`)
      }
    }
    if (part === 'scan' && params.kinds) clauses.push(`${col('deleted')} = false`, `${col('searchKinds')} > 0`)
  }
  if (part !== 'scan') {
    clauses.push(`${col('deleted')} = false`)
    if (params.kinds) clauses.push(`${col('searchKinds')} > 0`, `(${col('searchKinds')} & ${builder.add(params.kinds)}) <> 0`)
    if (!(params.kinds && (params.kinds & SEARCH_KIND.PHONE_CALL))) clauses.push(`(${col('searchKinds')} & ${SEARCH_KIND.SERVICE}) = 0`)
    if (params.senderUserId !== undefined) clauses.push(`${col('senderUserId')} = ${builder.add(params.senderUserId)}`)
  }
  if (part !== 'filter') {
    if (params.minTimestamp !== undefined) clauses.push(`${col('timestamp')} > ${builder.add(params.minTimestamp)}`)
    if (params.maxTimestamp !== undefined) clauses.push(`${col('timestamp')} < ${builder.add(params.maxTimestamp)}`)
    if (params.before) {
      const ts = builder.add(params.before.timestamp)
      const id = builder.add(params.before.messageId)
      clauses.push(`${col('timestamp')} <= ${ts}`, `(${col('timestamp')} < ${ts} OR ${col('id')} < ${id})`)
    }
  }
  if (part !== 'scan') {
    if (options.useGin && options.bigrams?.length) {
      clauses.push(`${col('searchText')} <> ''`, `"${POSTGRES_SEARCH_BIGRAMS_FN}"(${col('searchText')}) @> ${builder.add([...options.bigrams])}::text[]`)
    }
    for (const term of params.terms) clauses.push(`strpos(${col('searchText')}, ${builder.add(term)}) > 0`)
  }
  return clauses.join(' AND ')
}
