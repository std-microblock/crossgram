import type { ChannelScopeUpdate, NewUpdateDelivery, UpdateDelivery, UpdateJson } from './index.js'

const bySeq = (a: UpdateDelivery, b: UpdateDelivery) => a.seq - b.seq || a.messageId - b.messageId
const byPts = (a: UpdateDelivery, b: UpdateDelivery) => a.pts - b.pts || a.messageId - b.messageId
const cap = (limit: number) => Math.max(0, Math.trunc(limit))
const scopeKey = (sessionId: string, scope: string) => `${sessionId}\u0000${scope}`

/** 仅供尚未接入数据库 `UpdateStore` 的单测使用的轻量内存实现。 */
export class MemoryUpdateStore {
  private readonly _rows = new Map<string, UpdateDelivery>()
  private readonly _byScope = new Map<string, string[]>()
  private _nextId = 1
  private readonly _retention: number

  constructor(config: { retention?: number } = {}) {
    this._retention = config.retention ?? 1_000
  }

  async get(eventKey: string): Promise<UpdateDelivery | undefined> { return this._rows.get(eventKey) }

  async create(delivery: NewUpdateDelivery): Promise<UpdateDelivery> {
    const existing = this._rows.get(delivery.eventKey)
    if (existing) return existing
    const row: UpdateDelivery = { ...delivery, messageId: this._nextId++ }
    this._rows.set(row.eventKey, row)
    const key = scopeKey(row.platformSessionId, row.scope)
    const keys = this._byScope.get(key) ?? []
    keys.push(row.eventKey)
    this._byScope.set(key, keys)
    this._trim(key, keys)
    return row
  }

  async markPublished(eventKey: string): Promise<void> { this._patch(eventKey, { published: true }) }
  async claim(eventKey: string, claimedAt: number): Promise<void> { this._patch(eventKey, { claimedAt }) }
  async setPayload(eventKey: string, payload: UpdateJson): Promise<void> { this._patch(eventKey, { payload }) }

  async remove(eventKey: string): Promise<void> {
    const row = this._rows.get(eventKey)
    if (!row) return
    this._rows.delete(eventKey)
    const key = scopeKey(row.platformSessionId, row.scope)
    const keys = this._byScope.get(key)
    const index = keys?.indexOf(eventKey) ?? -1
    if (keys && index >= 0) keys.splice(index, 1)
    if (keys && !keys.length) this._byScope.delete(key)
  }

  async getPending(platformSessionId: string): Promise<UpdateDelivery[]> {
    return [...this._rows.values()].filter((r) => r.platformSessionId === platformSessionId && !r.published).sort(bySeq)
  }

  async getAfter(platformSessionId: string, scope: string, pts: number, limit: number): Promise<UpdateDelivery[]> {
    return this._scopeRows(platformSessionId, scope).filter((r) => r.pts > pts).sort(byPts).slice(0, cap(limit))
  }

  async getFirst(platformSessionId: string, scope: string): Promise<UpdateDelivery | undefined> {
    return this._scopeRows(platformSessionId, scope).sort(byPts)[0]
  }

  async getSince(platformSessionId: string, date: number, limit: number): Promise<UpdateDelivery[]> {
    return [...this._rows.values()].filter((r) => r.platformSessionId === platformSessionId && r.date >= date).sort(bySeq).slice(0, cap(limit))
  }

  async getChangedChannelScopes(platformSessionId: string, date: number): Promise<ChannelScopeUpdate[]> {
    const byScope = new Map<string, ChannelScopeUpdate>()
    for (const row of this._rows.values()) {
      if (row.platformSessionId !== platformSessionId || row.date < date || row.ptsCount <= 0 || row.payload === null || !row.scope.startsWith('channel:')) continue
      const existing = byScope.get(row.scope)
      if (!existing) byScope.set(row.scope, { scope: row.scope, pts: row.pts, firstDeliveryId: row.messageId })
      else {
        existing.pts = Math.max(existing.pts, row.pts)
        existing.firstDeliveryId = Math.min(existing.firstDeliveryId, row.messageId)
      }
    }
    return [...byScope.values()].sort((a, b) => a.firstDeliveryId - b.firstDeliveryId)
  }

  async getPtslessChannelUpdatesSince(platformSessionId: string, date: number, limit: number): Promise<UpdateDelivery[]> {
    const capped = cap(limit)
    if (!capped) return []
    return [...this._rows.values()]
      .filter((r) => r.platformSessionId === platformSessionId && r.ptsCount === 0 && r.date >= date && r.payload !== null && r.scope.startsWith('channel:'))
      .sort(bySeq).slice(-capped)
  }

  async prune(platformSessionId: string, scope: string): Promise<void> {
    const key = scopeKey(platformSessionId, scope)
    const keys = this._byScope.get(key)
    if (keys) this._trim(key, keys)
  }

  private _patch(eventKey: string, patch: Partial<UpdateDelivery>): void {
    const row = this._rows.get(eventKey)
    if (row) this._rows.set(eventKey, { ...row, ...patch })
  }

  private _trim(key: string, keys: string[]): void {
    if (keys.length <= this._retention) return
    for (const eventKey of keys.splice(0, keys.length - this._retention)) this._rows.delete(eventKey)
    if (!keys.length) this._byScope.delete(key)
  }

  private _scopeRows(platformSessionId: string, scope: string): UpdateDelivery[] {
    return (this._byScope.get(scopeKey(platformSessionId, scope)) ?? [])
      .map((eventKey) => this._rows.get(eventKey))
      .filter((row): row is UpdateDelivery => Boolean(row))
  }
}
