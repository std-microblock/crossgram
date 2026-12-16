import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import type { JsonObject, JsonValue } from './platform.js'
import { updateFromJson, updateToJson } from './util/json.js'

export interface StoredDialogFilter {
  kind: 'dialogFilter' | 'dialogFilterChatlist'
  contacts?: boolean
  nonContacts?: boolean
  groups?: boolean
  broadcasts?: boolean
  bots?: boolean
  excludeMuted?: boolean
  excludeRead?: boolean
  excludeArchived?: boolean
  titleNoanimate?: boolean
  hasMyInvites?: boolean
  title: JsonValue
  emoticon?: string
  color?: number
  pinnedPeerIds: string[]
  includePeerIds: string[]
  excludePeerIds: string[]
}

export interface OrderedDialogFilter {
  filterId: number
  filter?: StoredDialogFilter
}

export function defineDialogFolderModels(ctx: Context): void {
  ctx.model.extend('mtproto_dialog_filter', {
    id: 'string', platformSessionId: 'string', filterId: 'unsigned', sortOrder: 'integer',
    payload: { type: 'json', nullable: true }, updatedAt: 'timestamp',
  }, { primary: 'id', unique: [['platformSessionId', 'filterId']], indexes: [['platformSessionId', 'sortOrder']] })
  ctx.model.extend('mtproto_dialog_folder_peer', {
    id: 'string', platformSessionId: 'string', platformConversationId: 'text',
    folderId: 'unsigned', pinnedOrder: { type: 'integer', nullable: true }, updatedAt: 'timestamp',
  }, {
    primary: 'id', unique: [['platformSessionId', 'platformConversationId']],
    indexes: [['platformSessionId', 'folderId'], ['platformSessionId', 'pinnedOrder']],
  })
}

export class DialogFolderStore {
  constructor(private readonly _db: Database) {}

  async listFilters(platformSessionId: string): Promise<OrderedDialogFilter[]> {
    const ordered = (await this._db.get('mtproto_dialog_filter', { platformSessionId }))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.filterId - b.filterId)
      .map((row): OrderedDialogFilter => ({
        filterId: row.filterId,
        ...(row.payload ? { filter: row.payload as unknown as StoredDialogFilter } : {}),
      }))
    if (!ordered.some((entry) => entry.filterId === 0)) ordered.unshift({ filterId: 0 })
    return ordered
  }

  async getFilter(platformSessionId: string, filterId: number): Promise<StoredDialogFilter | undefined> {
    const [row] = await this._db.get('mtproto_dialog_filter', { platformSessionId, filterId })
    return row?.payload ? row.payload as unknown as StoredDialogFilter : undefined
  }

  async putFilter(platformSessionId: string, filterId: number, filter: StoredDialogFilter): Promise<void> {
    const rows = await this._db.get('mtproto_dialog_filter', { platformSessionId })
    const sortOrder = rows.find((r) => r.filterId === filterId)?.sortOrder
      ?? (rows.length ? Math.max(...rows.map((r) => r.sortOrder)) + 1 : 1)
    await this._db.upsert('mtproto_dialog_filter', [{
      id: rowKey(platformSessionId, filterId), platformSessionId, filterId, sortOrder,
      payload: filter as unknown as JsonObject, updatedAt: new Date(),
    }])
  }

  async removeFilter(platformSessionId: string, filterId: number): Promise<void> {
    await this._db.remove('mtproto_dialog_filter', { platformSessionId, filterId })
  }

  async reorderFilters(platformSessionId: string, requestedOrder: readonly number[]): Promise<number[]> {
    const rows = await this._db.get('mtproto_dialog_filter', { platformSessionId })
    const existingIds = new Set([0, ...rows.filter((r) => r.payload).map((r) => r.filterId)])
    const order = [...new Set([...requestedOrder.filter((id) => existingIds.has(id)), ...existingIds])]
    const byId = new Map(rows.map((r) => [r.filterId, r]))
    await this._db.withTransaction(async (db) => {
      for (const [sortOrder, filterId] of order.entries()) {
        await db.upsert('mtproto_dialog_filter', [{
          id: rowKey(platformSessionId, filterId), platformSessionId, filterId, sortOrder,
          payload: byId.get(filterId)?.payload ?? null, updatedAt: new Date(),
        }])
      }
    })
    return order
  }

  async archivedPeerIds(platformSessionId: string): Promise<Set<string>> {
    return new Set((await this._db.get('mtproto_dialog_folder_peer', { platformSessionId, folderId: 1 })).map((r) => r.platformConversationId))
  }

  async setPeerFolders(platformSessionId: string, peers: readonly { peerId: string, folderId: 0 | 1 }[]): Promise<Set<string>> {
    const unique = new Map(peers.map((p) => [p.peerId, p.folderId]))
    const changed = new Set<string>()
    await this._db.withTransaction(async (db) => {
      const existing = await loadPeers(db, platformSessionId, [...unique.keys()])
      for (const [peerId, folderId] of unique) {
        if ((existing.get(peerId)?.folderId === 1 ? 1 : 0) === folderId) continue
        changed.add(peerId)
        // Pins are per-folder in Telegram, so moving folders clears the pin.
        await writePeerRow(db, platformSessionId, peerId, folderId, null)
      }
    })
    return changed
  }

  async pinnedPeerIds(platformSessionId: string): Promise<string[]> {
    return (await this._db.get('mtproto_dialog_folder_peer', { platformSessionId }))
      .filter((r) => r.pinnedOrder != null)
      .sort((a, b) => a.pinnedOrder! - b.pinnedOrder! || a.platformConversationId.localeCompare(b.platformConversationId))
      .map((r) => r.platformConversationId)
  }

  setPeerPinned(platformSessionId: string, peerId: string, pinned: boolean): Promise<boolean> {
    return this._db.withTransaction(async (db) => {
      const rows = await db.get('mtproto_dialog_folder_peer', { platformSessionId })
      const existing = rows.find((r) => r.platformConversationId === peerId)
      if ((existing?.pinnedOrder != null) === pinned) return false
      const orders = rows.flatMap((r) => r.pinnedOrder == null ? [] : [r.pinnedOrder])
      const pinnedOrder = pinned ? (orders.length ? Math.min(...orders) - 1 : 0) : null
      await writePeerRow(db, platformSessionId, peerId, existing?.folderId ?? 0, pinnedOrder)
      return true
    })
  }

  async reorderPinnedPeers(platformSessionId: string, order: readonly string[], previous: readonly string[], force: boolean): Promise<string[]> {
    const requested = [...new Set(order)]
    const next = force ? requested : [...requested, ...previous.filter((id) => !requested.includes(id))]
    const removed = previous.filter((id) => !next.includes(id))
    await this._db.withTransaction(async (db) => {
      const existing = await loadPeers(db, platformSessionId, [...next, ...removed])
      for (const [i, peerId] of next.entries()) await writePeerRow(db, platformSessionId, peerId, existing.get(peerId)?.folderId ?? 0, i)
      for (const peerId of removed) await writePeerRow(db, platformSessionId, peerId, existing.get(peerId)?.folderId ?? 0, null)
    })
    return next
  }
}

export const encodeDialogFilterTitle = (title: tl.TypeTextWithEntities): JsonValue =>
  updateToJson(title as unknown as tl.RawUpdates) as unknown as JsonValue

export const decodeDialogFilterTitle = (title: JsonValue): tl.TypeTextWithEntities =>
  updateFromJson(title as unknown as Parameters<typeof updateFromJson>[0]) as unknown as tl.TypeTextWithEntities

const rowKey = (sessionId: string, key: string | number): string => JSON.stringify([sessionId, key])

async function loadPeers(db: Database, platformSessionId: string, peerIds: string[]) {
  const rows = peerIds.length
    ? await db.get('mtproto_dialog_folder_peer', { platformSessionId, platformConversationId: { $in: peerIds } })
    : []
  return new Map(rows.map((r) => [r.platformConversationId, r]))
}

async function writePeerRow(db: Database, platformSessionId: string, peerId: string, folderId: number, pinnedOrder: number | null): Promise<void> {
  if (folderId === 0 && pinnedOrder === null) {
    await db.remove('mtproto_dialog_folder_peer', { platformSessionId, platformConversationId: peerId })
    return
  }
  await db.upsert('mtproto_dialog_folder_peer', [{
    id: rowKey(platformSessionId, peerId), platformSessionId,
    platformConversationId: peerId, folderId, pinnedOrder, updatedAt: new Date(),
  }])
}
