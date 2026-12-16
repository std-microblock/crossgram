import type { tl } from '@mtcute/core'
import Long from 'long'
import type { UpdateJson, UpdateJsonValue } from '@mtproto-relay/update-store'
import { clampInt } from './async.js'

const TYPE_KEY = '$mtprotoRelayType'
const VALUE_KEY = 'value'
const UNSIGNED_KEY = 'unsigned'
const UNSTORABLE_PG = /\u0000|[\uD800-\uDFFF]/gu
const jsonScalar = (value: unknown): string => JSON.stringify(value) ?? 'null'

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Key-order-independent JSON serialization (matches PostgreSQL `jsonb` semantics). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (!isPlainObject(value)) return jsonScalar(value)
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

function equalNode(a: unknown, b: unknown, top: boolean): boolean {
  if (a === b) return true
  if (top && (a === null || b === null || typeof a !== 'object' || typeof b !== 'object')) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, i) => equalNode(item, b[i], false))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    let countA = 0
    for (const key of Object.keys(a)) {
      const val = a[key]
      if (val === undefined) continue
      countA++
      if (!Object.hasOwn(b, key) || b[key] === undefined || !equalNode(val, b[key], false)) return false
    }
    let countB = 0
    for (const key of Object.keys(b)) if (b[key] !== undefined) countB++
    return countA === countB
  }
  if (isPlainObject(a) || isPlainObject(b)) return false
  if (typeof a === typeof b && (typeof a === 'string' || typeof a === 'number' || typeof a === 'boolean')) return false
  return jsonScalar(a) === jsonScalar(b)
}

export function jsonEquals(a: unknown, b: unknown): boolean {
  return equalNode(a, b, true)
}

export function jsonContains(superset: unknown, subset: unknown): boolean {
  if (superset === subset) return true
  if (Array.isArray(subset)) {
    return Array.isArray(superset) && superset.length === subset.length
      && subset.every((item, i) => jsonContains(superset[i] === undefined ? null : superset[i], item === undefined ? null : item))
  }
  if (isPlainObject(subset)) {
    if (!isPlainObject(superset)) return false
    for (const key of Object.keys(subset)) {
      const expected = subset[key]
      if (expected === undefined) continue
      if (!Object.hasOwn(superset, key) || superset[key] === undefined) return false
      if (!jsonContains(superset[key], expected)) return false
    }
    return true
  }
  if (isPlainObject(superset) || Array.isArray(superset)) return false
  if (superset === null || subset === null || (typeof superset !== 'object' && typeof subset !== 'object')) return false
  return jsonScalar(superset) === jsonScalar(subset)
}

export function updateToJson(update: tl.RawUpdates): UpdateJson {
  return toJsonValue(update) as UpdateJson
}

export function updateFromJson(payload: UpdateJson): tl.RawUpdates {
  return fromJsonValue(payload) as tl.RawUpdates
}

function toJsonValue(value: unknown): UpdateJsonValue | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Telegram update JSON cannot contain a non-finite number')
    return value
  }
  if (typeof value === 'bigint') return { [TYPE_KEY]: 'bigint', [VALUE_KEY]: value.toString() }
  if (Long.isLong(value)) return { [TYPE_KEY]: 'long', [VALUE_KEY]: value.toString(), [UNSIGNED_KEY]: value.unsigned }
  if (value instanceof Uint8Array) return { [TYPE_KEY]: 'bytes', [VALUE_KEY]: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map((item) => toJsonValue(item) ?? null)
  if (typeof value === 'object') {
    const out: Record<string, UpdateJsonValue> = {}
    for (const [key, child] of Object.entries(value)) {
      const encoded = toJsonValue(child)
      if (encoded !== undefined) out[key] = encoded
    }
    return out
  }
  throw new TypeError(`Telegram update JSON cannot contain ${typeof value}`)
}

function fromJsonValue(value: UpdateJsonValue): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(fromJsonValue)
  const tag = value[TYPE_KEY]
  const encoded = value[VALUE_KEY]
  if (tag === 'long' && typeof encoded === 'string') return Long.fromString(encoded, value[UNSIGNED_KEY] === true)
  if (tag === 'bytes' && typeof encoded === 'string') return Uint8Array.from(Buffer.from(encoded, 'base64'))
  if (tag === 'bigint' && typeof encoded === 'string') return BigInt(encoded)
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, fromJsonValue(child)]))
}

/** Replaces NUL and lone UTF-16 surrogates with `.` (preserving UTF-16 length); returns input ref when clean. */
export function sanitizePostgresJson<T>(value: T): T {
  if (typeof value === 'string') return value.replace(UNSTORABLE_PG, '.') as T
  if (Array.isArray(value)) {
    let out: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      const clean = sanitizePostgresJson(item)
      if (clean !== item) {
        out ??= value.slice()
        out[i] = clean
      }
    }
    return (out ?? value) as T
  }
  if (isPlainObject(value)) {
    let out: Record<string, unknown> | undefined
    for (const key of Object.keys(value)) {
      const item = value[key]
      const cleanKey = key.replace(UNSTORABLE_PG, '.')
      const clean = sanitizePostgresJson(item)
      if (cleanKey !== key || clean !== item) {
        out ??= { ...value }
        if (cleanKey !== key) delete out[key]
        out[cleanKey] = clean
      }
    }
    return (out ?? value) as T
  }
  return value
}

export function toUnixSeconds(value: unknown, fallback = 0): number {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback
  }
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  if (Number.isFinite(numeric)) return Math.floor(numeric > 10_000_000_000 ? numeric / 1000 : numeric)
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000)
  }
  return fallback
}

export function formatError(error: unknown, includeStack = false): string {
  if (!(error instanceof Error)) return String(error)
  return includeStack ? (error.stack || `${error.name}: ${error.message}`) : (error.message || error.name)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

export function userDisplayName(user: { firstName?: string, lastName?: string, username?: string, id: string }): string {
  return [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.username?.trim() || user.id
}

export function normalizeTelegramUsername(username: string): string | undefined {
  const normalized = username.trim().replace(/^@/u, '').toLocaleLowerCase('en-US')
  return /^[a-z][a-z0-9_]{4,31}$/u.test(normalized) ? normalized : undefined
}

export function clampLimit(limit: number | undefined, fallback = 100, max = 1_000, min = 0): number {
  return clampInt(limit, fallback, min, max)
}

export function pageStart<T>(
  items: readonly T[],
  getId: (item: T) => string,
  query: { afterId?: string, cursor?: string } = {},
): number {
  if (query.afterId) {
    const index = items.findIndex((item) => getId(item) === query.afterId)
    return index < 0 ? 0 : index + 1
  }
  if (!query.cursor) return 0
  const value = Number(query.cursor)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid cursor: ${query.cursor}`)
  return value
}

export function slicePage<T>(
  items: readonly T[],
  getId: (item: T) => string,
  query: { afterId?: string, cursor?: string, limit?: number } = {},
  opts: { defaultLimit?: number, maxLimit?: number, minLimit?: number } = {},
): { items: T[], nextCursor?: string, total: number } {
  const start = pageStart(items, getId, query)
  const limit = clampLimit(query.limit, opts.defaultLimit, opts.maxLimit, opts.minLimit)
  const page = items.slice(start, start + limit)
  const end = start + page.length
  return { items: page, nextCursor: end < items.length ? String(end) : undefined, total: items.length }
}

export async function paginate<TPage extends { nextCursor?: string }>(
  fetchPage: (cursor?: string) => Promise<TPage>,
  visit: (page: TPage) => void | Promise<void>,
): Promise<void> {
  const seen = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await fetchPage(cursor)
    await visit(page)
    const next = page.nextCursor
    if (!next || seen.has(next)) return
    seen.add(next)
    cursor = next
  }
}
