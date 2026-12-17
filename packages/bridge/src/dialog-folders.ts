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

export interface DialogFilterSyncMeta {
  platformFolderId?: string | null
  platformFolderTitle?: string | null
  readOnly?: boolean
  system?: boolean
  lastSyncedTitle?: string | null
  lastSyncedPeerIds?: string[] | null
}

export interface OrderedDialogFilter {
  filterId: number
  sortOrder?: number
  filter?: StoredDialogFilter
  platformFolderId?: string | null
  platformFolderTitle?: string | null
  readOnly?: boolean
  system?: boolean
  lastSyncedTitle?: string | null
  lastSyncedPeerIds?: string[] | null
}

export interface DialogFolderPeerState {
  platformConversationId: string
  folderId: 0 | 1
  folderExplicit: boolean
  pinnedOrder: number | null
}

export function defineDialogFolderModels(ctx: Context): void {
  ctx.model.extend('mtproto_dialog_filter', {
    id: 'string', platformSessionId: 'string', filterId: 'unsigned', sortOrder: 'integer',
    payload: { type: 'json', nullable: true },
    platformFolderId: { type: 'text', nullable: true },
    platformFolderTitle: { type: 'text', nullable: true },
    readOnly: { type: 'boolean', initial: false },
    system: { type: 'boolean', initial: false },
    lastSyncedTitle: { type: 'text', nullable: true },
    lastSyncedPeerIds: { type: 'json', nullable: true },
    updatedAt: 'timestamp',
  }, { primary: 'id', unique: [['platformSessionId', 'filterId']], indexes: [['platformSessionId', 'sortOrder']] })
  ctx.model.extend('mtproto_dialog_folder_peer', {
    id: 'string', platformSessionId: 'string', platformConversationId: 'text',
    folderId: 'unsigned', folderExplicit: { type: 'boolean', initial: false },
    pinnedOrder: { type: 'integer', nullable: true }, updatedAt: 'timestamp',
  }, {
    primary: 'id', unique: [['platformSessionId', 'platformConversationId']],
    indexes: [
      { name: 'mtproto_folder_peer_pin_idx', keys: { platformSessionId: 'asc', folderId: 'asc', pinnedOrder: 'asc' } },
    ],
  })
}

export class DialogFolderStore {
  constructor(private readonly _db: Database) {}

  async listFilters(platformSessionId: string): Promise<OrderedDialogFilter[]> {
    const ordered = (await this._db.get('mtproto_dialog_filter', { platformSessionId }))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.filterId - b.filterId)
      .map((row): OrderedDialogFilter => ({
        filterId: row.filterId,
        sortOrder: row.sortOrder,
        ...(row.payload ? { filter: row.payload as unknown as StoredDialogFilter } : {}),
        platformFolderId: row.platformFolderId ?? null,
        platformFolderTitle: row.platformFolderTitle ?? null,
        readOnly: row.readOnly === true,
        system: row.system === true,
        lastSyncedTitle: row.lastSyncedTitle ?? null,
        lastSyncedPeerIds: Array.isArray(row.lastSyncedPeerIds) ? row.lastSyncedPeerIds : null,
      }))
    if (!ordered.some((entry) => entry.filterId === 0)) ordered.unshift({ filterId: 0 })
    return ordered
  }

  async getFilterEntry(platformSessionId: string, filterId: number): Promise<OrderedDialogFilter | undefined> {
    const [row] = await this._db.get('mtproto_dialog_filter', { platformSessionId, filterId })
    if (!row) return
    return {
      filterId: row.filterId,
      sortOrder: row.sortOrder,
      ...(row.payload ? { filter: row.payload as unknown as StoredDialogFilter } : {}),
      platformFolderId: row.platformFolderId ?? null,
      platformFolderTitle: row.platformFolderTitle ?? null,
      readOnly: row.readOnly === true,
      system: row.system === true,
      lastSyncedTitle: row.lastSyncedTitle ?? null,
      lastSyncedPeerIds: Array.isArray(row.lastSyncedPeerIds) ? row.lastSyncedPeerIds : null,
    }
  }

  async getFilter(platformSessionId: string, filterId: number): Promise<StoredDialogFilter | undefined> {
    const [row] = await this._db.get('mtproto_dialog_filter', { platformSessionId, filterId })
    return row?.payload ? row.payload as unknown as StoredDialogFilter : undefined
  }

  async putFilter(
    platformSessionId: string,
    filterId: number,
    filter: StoredDialogFilter,
    meta?: DialogFilterSyncMeta,
    explicitSortOrder?: number,
  ): Promise<void> {
    const rows = await this._db.get('mtproto_dialog_filter', { platformSessionId })
    const existing = rows.find((r) => r.filterId === filterId)
    const sortOrder = explicitSortOrder ?? existing?.sortOrder
      ?? (rows.length ? Math.max(...rows.map((r) => r.sortOrder)) + 1 : 1)
    const row = {
      id: rowKey(platformSessionId, filterId),
      platformSessionId,
      filterId,
      sortOrder,
      payload: filter as unknown as JsonObject,
      platformFolderId: meta?.platformFolderId !== undefined ? meta.platformFolderId : (existing?.platformFolderId ?? null),
      platformFolderTitle: meta?.platformFolderTitle !== undefined ? meta.platformFolderTitle : (existing?.platformFolderTitle ?? null),
      readOnly: meta?.readOnly !== undefined ? meta.readOnly : (existing?.readOnly ?? false),
      system: meta?.system !== undefined ? meta.system : (existing?.system ?? false),
      lastSyncedTitle: meta?.lastSyncedTitle !== undefined ? meta.lastSyncedTitle : (existing?.lastSyncedTitle ?? null),
      lastSyncedPeerIds: meta?.lastSyncedPeerIds !== undefined ? meta.lastSyncedPeerIds : (existing?.lastSyncedPeerIds ?? null),
      updatedAt: new Date(),
    }
    await this._db.upsert('mtproto_dialog_filter', [row])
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
        const existing = byId.get(filterId)
        const row = {
          id: rowKey(platformSessionId, filterId),
          platformSessionId,
          filterId,
          sortOrder,
          payload: existing?.payload ?? null,
          platformFolderId: existing?.platformFolderId ?? null,
          platformFolderTitle: existing?.platformFolderTitle ?? null,
          readOnly: existing?.readOnly ?? false,
          system: existing?.system ?? false,
          lastSyncedTitle: existing?.lastSyncedTitle ?? null,
          lastSyncedPeerIds: existing?.lastSyncedPeerIds ?? null,
          updatedAt: new Date(),
        }
        await db.upsert('mtproto_dialog_filter', [row])
      }
    })
    return order
  }

  async archivedPeerIds(platformSessionId: string): Promise<Set<string>> {
    return new Set((await this._db.get('mtproto_dialog_folder_peer', { platformSessionId, folderId: 1 })).map((r) => r.platformConversationId))
  }

  async getPeerFolder(platformSessionId: string, peerId: string): Promise<DialogFolderPeerState | undefined> {
    const [row] = await this._db.get('mtproto_dialog_folder_peer', { platformSessionId, platformConversationId: peerId })
    if (!row) return
    return {
      platformConversationId: row.platformConversationId,
      folderId: row.folderId === 1 ? 1 : 0,
      folderExplicit: row.folderExplicit === true,
      pinnedOrder: row.pinnedOrder ?? null,
    }
  }

  async getPeerFolders(platformSessionId: string, peerIds: readonly string[]): Promise<Map<string, DialogFolderPeerState>> {
    const unique = [...new Set(peerIds)]
    const map = await loadPeers(this._db, platformSessionId, unique)
    return new Map([...map].map(([id, row]) => [id, {
      platformConversationId: row.platformConversationId,
      folderId: row.folderId === 1 ? 1 : 0,
      folderExplicit: row.folderExplicit === true,
      pinnedOrder: row.pinnedOrder ?? null,
    }]))
  }

  async setPeerFolders(
    platformSessionId: string,
    peers: readonly { peerId: string, folderId: 0 | 1 }[],
    options: { explicit?: boolean } = {},
  ): Promise<Set<string>> {
    const explicit = options.explicit ?? true
    const unique = new Map(peers.map((p) => [p.peerId, p.folderId]))
    const changed = new Set<string>()
    await this._db.withTransaction(async (db) => {
      const existing = await loadPeers(db, platformSessionId, [...unique.keys()])
      for (const [peerId, folderId] of unique) {
        const prev = existing.get(peerId)
        const prevFolder: 0 | 1 = prev?.folderId === 1 ? 1 : 0
        if (prevFolder === folderId) {
          if (explicit && !prev?.folderExplicit) {
            await writePeerRow(db, platformSessionId, peerId, folderId, true, prev?.pinnedOrder ?? null)
          }
          continue
        }
        changed.add(peerId)
        // Pins are per-folder in Telegram, so moving folders clears the pin.
        await writePeerRow(db, platformSessionId, peerId, folderId, explicit || (prev?.folderExplicit ?? false), null)
      }
    })
    return changed
  }

  async pinnedPeerIds(platformSessionId: string, folderId?: 0 | 1): Promise<string[]> {
    const rows = folderId === undefined
      ? await this._db.get('mtproto_dialog_folder_peer', { platformSessionId })
      : await this._db.get('mtproto_dialog_folder_peer', { platformSessionId, folderId })
    return rows
      .filter((r) => r.pinnedOrder != null)
      .sort((a, b) => a.pinnedOrder! - b.pinnedOrder! || a.platformConversationId.localeCompare(b.platformConversationId))
      .map((r) => r.platformConversationId)
  }

  setPeerPinned(platformSessionId: string, peerId: string, pinned: boolean, explicitOrder?: number): Promise<boolean> {
    return this._db.withTransaction(async (db) => {
      const rows = await db.get('mtproto_dialog_folder_peer', { platformSessionId })
      const existing = rows.find((r) => r.platformConversationId === peerId)
      const folderId: 0 | 1 = existing?.folderId === 1 ? 1 : 0
      const wasPinned = existing?.pinnedOrder != null
      if (wasPinned === pinned && (explicitOrder === undefined || existing?.pinnedOrder === explicitOrder)) return false
      const orders = rows
        .filter((r) => (r.folderId === 1 ? 1 : 0) === folderId && r.pinnedOrder != null)
        .map((r) => r.pinnedOrder!)
      const pinnedOrder = pinned ? (explicitOrder ?? (orders.length ? Math.min(...orders) - 1 : 0)) : null
      await writePeerRow(db, platformSessionId, peerId, folderId, existing?.folderExplicit ?? false, pinnedOrder)
      return true
    })
  }

  async reorderPinnedPeers(platformSessionId: string, order: readonly string[], previous: readonly string[], force: boolean): Promise<string[]> {
    const requested = [...new Set(order)]
    const next = force ? requested : [...requested, ...previous.filter((id) => !requested.includes(id))]
    const removed = previous.filter((id) => !next.includes(id))
    await this._db.withTransaction(async (db) => {
      const existing = await loadPeers(db, platformSessionId, [...next, ...removed])
      for (const [i, peerId] of next.entries()) {
        const prev = existing.get(peerId)
        await writePeerRow(db, platformSessionId, peerId, prev?.folderId === 1 ? 1 : 0, prev?.folderExplicit ?? false, i)
      }
      for (const peerId of removed) {
        const prev = existing.get(peerId)
        await writePeerRow(db, platformSessionId, peerId, prev?.folderId === 1 ? 1 : 0, prev?.folderExplicit ?? false, null)
      }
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

async function writePeerRow(
  db: Database,
  platformSessionId: string,
  peerId: string,
  folderId: 0 | 1,
  folderExplicit: boolean,
  pinnedOrder: number | null,
): Promise<void> {
  if (folderId === 0 && !folderExplicit && pinnedOrder === null) {
    await db.remove('mtproto_dialog_folder_peer', { platformSessionId, platformConversationId: peerId })
    return
  }
  const row = {
    id: rowKey(platformSessionId, peerId),
    platformSessionId,
    platformConversationId: peerId,
    folderId,
    folderExplicit,
    pinnedOrder,
    updatedAt: new Date(),
  }
  await db.upsert('mtproto_dialog_folder_peer', [row])
}
