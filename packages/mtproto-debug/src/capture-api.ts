import { isRpcError } from './event-groups.js'
import type { CapturedMtprotoEvent } from './types.js'

export interface MtprotoCaptureFilters {
  limit?: number
  summary?: boolean
  typeName?: string
  excludeName?: string
  since?: number
  until?: number
  afterId?: number
  beforeId?: number
  id?: number
  name?: string
  direction?: CapturedMtprotoEvent['direction']
  phase?: CapturedMtprotoEvent['phase']
  connectionId?: string
  messageId?: string
  requestMessageId?: string
  authKeyId?: string
  sessionId?: string
  grep?: string
  fields?: Array<{ path: string, value: string }>
}

/** Flat view of the capture buffer. */
export interface CaptureSource {
  capturing: boolean
  dropped: number
  maxEvents: number
  events: readonly CapturedMtprotoEvent[]
}

export interface MtprotoCaptureSnapshot {
  capturing: boolean
  dropped: number
  maxEvents: number
  total: number
  matched: number
  events: CapturedMtprotoEvent[]
  oldestId?: number
  newestId?: number
  hasOlder: boolean
  hasNewer: boolean
}

export class CaptureQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CaptureQueryError'
  }
}

const searchTextCache = new WeakMap<CapturedMtprotoEvent, string>()

export function parseCaptureQuery(query: URLSearchParams, now = Date.now()): MtprotoCaptureFilters {
  return {
    limit: parseInteger(query.get('limit'), 'limit', 1, 500) ?? 100,
    summary: query.get('summary') === 'true' || undefined,
    typeName: optional(query.get('typeName')),
    excludeName: optional(query.get('excludeName')),
    since: parseTime(query.get('since'), 'since', now),
    until: parseTime(query.get('until'), 'until', now),
    afterId: parseInteger(query.get('afterId'), 'afterId', 0),
    beforeId: parseInteger(query.get('beforeId'), 'beforeId', 1),
    id: parseInteger(query.get('id'), 'id', 1),
    name: optional(query.get('name')),
    direction: parseEnum(query.get('direction'), 'direction', ['client->server', 'server->client']),
    phase: parseEnum(query.get('phase'), 'phase', ['handshake', 'message', 'connection']),
    connectionId: optional(query.get('connectionId')),
    messageId: optional(query.get('messageId')),
    requestMessageId: optional(query.get('requestMessageId')),
    authKeyId: optional(query.get('authKeyId')),
    sessionId: optional(query.get('sessionId')),
    grep: optional(query.get('grep')),
    fields: query.getAll('field').map(parseField),
  }
}

export function queryCapture(data: CaptureSource, filters: MtprotoCaptureFilters = {}): MtprotoCaptureSnapshot {
  const nameSearch = filters.name?.toLowerCase()
  const grepSearch = filters.grep?.toLowerCase()
  const fields = filters.fields?.length
    ? filters.fields.map(field => ({ parts: field.path.split('.'), value: field.value }))
    : undefined

  let firstFilteredId: number | undefined
  let lastFilteredId: number | undefined
  let events: CapturedMtprotoEvent[] = []
  for (const event of data.events) {
    if (!matchesFilters(event, filters, nameSearch, grepSearch, fields)) continue
    firstFilteredId ??= event.id
    lastFilteredId = event.id
    if (filters.afterId !== undefined && event.id <= filters.afterId) continue
    if (filters.beforeId !== undefined && event.id >= filters.beforeId) continue
    events.push(event)
  }

  const matched = events.length
  const limit = filters.limit ?? 100
  // Forward cursors must take the first page, otherwise a burst silently skips
  // every event except its tail. Backward/initial queries take the newest page.
  events = filters.afterId !== undefined ? events.slice(0, limit) : events.slice(-limit)
  const first = events[0]?.id
  const last = events.at(-1)?.id
  const hasOlder = first !== undefined && firstFilteredId !== undefined && firstFilteredId < first
  const hasNewer = last !== undefined && lastFilteredId !== undefined && lastFilteredId > last
  if (filters.summary) {
    events = events.map(event => {
      const { payload, searchText, error, ...metadata } = event
      return { ...metadata, searchText: '', payloadOmitted: true, rpcError: isRpcError(event) }
    })
  }
  return {
    capturing: data.capturing,
    dropped: data.dropped,
    maxEvents: data.maxEvents,
    total: data.events.length,
    matched,
    events,
    oldestId: data.events[0]?.id,
    newestId: data.events.at(-1)?.id,
    hasOlder,
    hasNewer,
  }
}

function matchesFilters(
  event: CapturedMtprotoEvent,
  filters: MtprotoCaptureFilters,
  nameSearch: string | undefined,
  grepSearch: string | undefined,
  fields: Array<{ parts: string[], value: string }> | undefined,
): boolean {
  if (filters.since !== undefined && event.timestamp < filters.since) return false
  if (filters.until !== undefined && event.timestamp > filters.until) return false
  if (filters.id !== undefined && event.id !== filters.id) return false
  if (filters.typeName && event.name !== filters.typeName) return false
  if (filters.excludeName && event.name === filters.excludeName) return false
  if (nameSearch && !event.name.toLowerCase().includes(nameSearch)) return false
  if (filters.direction && event.direction !== filters.direction) return false
  if (filters.phase && event.phase !== filters.phase) return false
  if (filters.connectionId && event.connectionId !== filters.connectionId) return false
  if (filters.messageId && event.messageId !== filters.messageId) return false
  if (filters.requestMessageId && event.requestMessageId !== filters.requestMessageId) return false
  if (filters.authKeyId && event.authKeyId !== filters.authKeyId) return false
  if (filters.sessionId && event.sessionId !== filters.sessionId) return false
  if (fields) {
    for (const field of fields) {
      if (scalarText(readPath(event, field.parts)) !== field.value) return false
    }
  }
  if (grepSearch && !getSearchText(event).includes(grepSearch)) return false
  return true
}

function getSearchText(event: CapturedMtprotoEvent): string {
  let cached = searchTextCache.get(event)
  if (cached === undefined) {
    cached = (event.searchText || JSON.stringify({ ...event, searchText: undefined })).toLowerCase()
    searchTextCache.set(event, cached)
  }
  return cached
}

function optional(value: string | null): string | undefined {
  return value === null || value === '' ? undefined : value
}

function parseInteger(value: string | null, name: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === null || value === '') return undefined
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new CaptureQueryError(`Invalid ${name}: ${value}`)
  }
  return number
}

function parseTime(value: string | null, name: string, now: number): number | undefined {
  if (value === null || value === '') return undefined
  if (/^\d+$/.test(value)) {
    const timestamp = Number(value)
    if (!Number.isSafeInteger(timestamp)) throw new CaptureQueryError(`Invalid ${name}: ${value}`)
    return timestamp
  }
  const relative = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i.exec(value)
  if (relative) {
    const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
    return now - Number(relative[1]) * units[relative[2].toLowerCase() as keyof typeof units]
  }
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) throw new CaptureQueryError(`Invalid ${name}: ${value}`)
  return timestamp
}

function parseEnum<T extends string>(value: string | null, name: string, values: readonly T[]): T | undefined {
  if (value === null || value === '') return undefined
  if (!values.includes(value as T)) throw new CaptureQueryError(`Invalid ${name}: ${value}`)
  return value as T
}

function parseField(expression: string): { path: string, value: string } {
  const separator = expression.indexOf('=')
  const path = expression.slice(0, separator)
  if (separator < 1 || !path.split('.').every(part => /^(?:[A-Za-z_$][A-Za-z0-9_$]*|\d+)$/.test(part))) {
    throw new CaptureQueryError(`Invalid field filter: ${expression}`)
  }
  return { path, value: expression.slice(separator + 1) }
}

function readPath(value: unknown, parts: readonly string[]): unknown {
  let current = value
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function scalarText(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}
