import {
  UpdateStore,
  type ChannelScopeUpdate,
  type NewUpdateDelivery,
  type UpdateDelivery,
  type UpdateJson,
  type UpdateStoreBackend,
} from '@mtproto-relay/update-store'
import type { Context } from 'cordis'
import z from 'schemastery'

export interface Config {
  /** 每个账号与 scope 下最多保留的 delivery 条数；`0` 表示不保留。 */
  retention?: number
}

export const Config = z.object({
  retention: z.natural().max(1_000_000).default(1_000)
    .description('每个 Telegram 账号与更新 scope 下最多保留的 delivery 条数；0 表示不保留。'),
})

const bySeq = (a: UpdateDelivery, b: UpdateDelivery) => a.seq - b.seq || a.messageId - b.messageId
const byPts = (a: UpdateDelivery, b: UpdateDelivery) => a.pts - b.pts || a.messageId - b.messageId
const cap = (limit: number) => Math.max(0, Math.trunc(limit))
const scopeKey = (sessionId: string, scope: string) => `${sessionId}\u0000${scope}`
const clonePayload = (payload: UpdateJson | null): UpdateJson | null => (payload === null ? null : structuredClone(payload))
const cloneRow = (row: UpdateDelivery): UpdateDelivery => ({ ...row, payload: clonePayload(row.payload) })

/** 无 Context 依赖的有界内存后端，供 `MemoryUpdateStore` 服务与单元测试复用。 */
export class MemoryUpdateStoreBackend implements UpdateStoreBackend {
  private readonly _rows = new Map<string, UpdateDelivery>()
  private readonly _byScope = new Map<string, string[]>()
  private _nextId = 1
  private readonly _retention: number

  constructor(config: Config = {}) {
    this._retention = cap(config.retention ?? 1_000)
  }

  async get(eventKey: string): Promise<UpdateDelivery | undefined> {
    const row = this._rows.get(eventKey)
    return row ? cloneRow(row) : undefined
  }

  async create(delivery: NewUpdateDelivery): Promise<UpdateDelivery> {
    const existing = this._rows.get(delivery.eventKey)
    if (existing) return cloneRow(existing)
    const row: UpdateDelivery = { ...delivery, payload: clonePayload(delivery.payload), messageId: this._nextId++ }
    this._rows.set(row.eventKey, row)
    const key = scopeKey(row.platformSessionId, row.scope)
    const keys = this._byScope.get(key) ?? []
    keys.push(row.eventKey)
    this._byScope.set(key, keys)
    this._trim(key, keys)
    return cloneRow(row)
  }

  async markPublished(eventKey: string): Promise<void> { this._patch(eventKey, { published: true }) }
  async claim(eventKey: string, claimedAt: number): Promise<void> { this._patch(eventKey, { claimedAt }) }
  async setPayload(eventKey: string, payload: UpdateJson): Promise<void> { this._patch(eventKey, { payload: clonePayload(payload) }) }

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
    return [...this._rows.values()].filter((r) => r.platformSessionId === platformSessionId && !r.published).sort(bySeq).map(cloneRow)
  }

  async getAfter(platformSessionId: string, scope: string, pts: number, limit: number): Promise<UpdateDelivery[]> {
    return this._scopeRows(platformSessionId, scope).filter((r) => r.pts > pts).sort(byPts).slice(0, cap(limit)).map(cloneRow)
  }

  async getFirst(platformSessionId: string, scope: string): Promise<UpdateDelivery | undefined> {
    const row = this._scopeRows(platformSessionId, scope).sort(byPts)[0]
    return row ? cloneRow(row) : undefined
  }

  async getSince(platformSessionId: string, date: number, limit: number): Promise<UpdateDelivery[]> {
    return [...this._rows.values()].filter((r) => r.platformSessionId === platformSessionId && r.date >= date).sort(bySeq).slice(0, cap(limit)).map(cloneRow)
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
      .sort(bySeq).slice(-capped).map(cloneRow)
  }

  async getPtslessAccountUpdatesSince(platformSessionId: string, date: number, limit: number): Promise<UpdateDelivery[]> {
    const capped = cap(limit)
    if (!capped) return []
    return [...this._rows.values()]
      .filter((r) => r.platformSessionId === platformSessionId && r.ptsCount === 0 && r.date >= date && r.payload !== null && r.scope === 'account')
      .sort(bySeq).slice(-capped).map(cloneRow)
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

/** 有界进程内 Cordis `updateStore` 服务实现。 */
export class MemoryUpdateStore extends UpdateStore {
  static Config = Config
  private readonly _backend: MemoryUpdateStoreBackend

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this._backend = new MemoryUpdateStoreBackend(config)
  }

  get(eventKey: string) { return this._backend.get(eventKey) }
  create(delivery: NewUpdateDelivery) { return this._backend.create(delivery) }
  markPublished(eventKey: string) { return this._backend.markPublished(eventKey) }
  claim(eventKey: string, claimedAt: number) { return this._backend.claim(eventKey, claimedAt) }
  setPayload(eventKey: string, payload: UpdateJson) { return this._backend.setPayload(eventKey, payload) }
  remove(eventKey: string) { return this._backend.remove(eventKey) }
  getPending(platformSessionId: string) { return this._backend.getPending(platformSessionId) }
  getAfter(platformSessionId: string, scope: string, pts: number, limit: number) { return this._backend.getAfter(platformSessionId, scope, pts, limit) }
  getFirst(platformSessionId: string, scope: string) { return this._backend.getFirst(platformSessionId, scope) }
  getSince(platformSessionId: string, date: number, limit: number) { return this._backend.getSince(platformSessionId, date, limit) }
  getChangedChannelScopes(platformSessionId: string, date: number) { return this._backend.getChangedChannelScopes(platformSessionId, date) }
  getPtslessChannelUpdatesSince(platformSessionId: string, date: number, limit: number) { return this._backend.getPtslessChannelUpdatesSince(platformSessionId, date, limit) }
  getPtslessAccountUpdatesSince(platformSessionId: string, date: number, limit: number) { return this._backend.getPtslessAccountUpdatesSince(platformSessionId, date, limit) }
  prune(platformSessionId: string, scope: string) { return this._backend.prune(platformSessionId, scope) }
}

export default MemoryUpdateStore
