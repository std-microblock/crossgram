import type { Database } from '@cordisjs/plugin-database'
import type { Context } from 'cordis'
import type { ConversationSyncStateRow, SyncCheckpointRow, SyncOutboxRow } from './models.js'
import type { IMMuteState, JsonObject } from './platform.js'
import type { SyncFeature } from './sync-policy.js'
import { unixNow } from './util/async.js'

export interface ConversationSyncBaseline {
  mute?: IMMuteState
  archived?: boolean
  pinned?: boolean
  unreadMark?: boolean
  draftHash?: string | null
  readMsgId?: string | null
  readSeq?: string | null
  remoteShield?: boolean
  [key: string]: unknown
}

export interface ConversationSyncState {
  platformSessionId: string
  platformConversationId: string
  unarchivedMuted: boolean | null
  pendingReadUpToSeq: string | null
  readRevision: number
  unreadMentionHint: number | null
  unreadMentionSeqs: string[] | null
  baseline: ConversationSyncBaseline
  updatedAt: Date
}

export interface SyncOutboxItem<TPayload = JsonObject> {
  id: string
  platformSessionId: string
  feature: SyncFeature
  entityKey: string
  payload: TPayload
  revision: number
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  updatedAt: Date
}

export function defineSyncModels(ctx: Context): void {
  ctx.model.extend('mtproto_conversation_sync_state', {
    id: 'string',
    platformSessionId: 'string',
    platformConversationId: 'text',
    unarchivedMuted: { type: 'boolean', nullable: true },
    pendingReadUpToSeq: { type: 'string', nullable: true },
    readRevision: { type: 'unsigned', initial: 0 },
    unreadMentionHint: { type: 'unsigned', nullable: true },
    unreadMentionSeqs: { type: 'json', nullable: true },
    baseline: 'json',
    updatedAt: 'timestamp',
  }, {
    primary: 'id',
    unique: [['platformSessionId', 'platformConversationId']],
  })

  ctx.model.extend('mtproto_sync_outbox', {
    id: 'string',
    platformSessionId: 'string',
    feature: 'string',
    entityKey: 'text',
    payload: 'json',
    revision: { type: 'unsigned', initial: 1 },
    attempts: { type: 'unsigned', initial: 0 },
    nextAttemptAt: 'unsigned',
    lastError: { type: 'text', nullable: true },
    updatedAt: 'timestamp',
  }, {
    primary: 'id',
    indexes: [
      { name: 'mtproto_sync_outbox_due_idx', keys: { platformSessionId: 'asc', nextAttemptAt: 'asc' } },
      { name: 'mtproto_sync_outbox_feat_idx', keys: { platformSessionId: 'asc', feature: 'asc' } },
    ],
  })

  ctx.model.extend('mtproto_sync_checkpoint', {
    id: 'string',
    platformSessionId: 'string',
    feature: 'string',
    syncedAt: 'timestamp',
  }, {
    primary: 'id',
    unique: [['platformSessionId', 'feature']],
  })
}

const stateId = (platformSessionId: string, platformConversationId: string): string =>
  JSON.stringify([platformSessionId, platformConversationId])

const outboxId = (platformSessionId: string, feature: SyncFeature, entityKey: string): string =>
  JSON.stringify([platformSessionId, feature, entityKey])

const checkpointId = (platformSessionId: string, feature: SyncFeature): string =>
  JSON.stringify([platformSessionId, feature])

function toState(row: ConversationSyncStateRow): ConversationSyncState {
  return {
    platformSessionId: row.platformSessionId,
    platformConversationId: row.platformConversationId,
    unarchivedMuted: row.unarchivedMuted ?? null,
    pendingReadUpToSeq: row.pendingReadUpToSeq ?? null,
    readRevision: row.readRevision ?? 0,
    unreadMentionHint: row.unreadMentionHint ?? null,
    unreadMentionSeqs: Array.isArray(row.unreadMentionSeqs) ? row.unreadMentionSeqs as string[] : null,
    baseline: (row.baseline ?? {}) as ConversationSyncBaseline,
    updatedAt: row.updatedAt,
  }
}

function toOutboxItem(row: SyncOutboxRow): SyncOutboxItem {
  return {
    id: row.id,
    platformSessionId: row.platformSessionId,
    feature: row.feature as SyncFeature,
    entityKey: row.entityKey,
    payload: row.payload,
    revision: row.revision,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    lastError: row.lastError ?? null,
    updatedAt: row.updatedAt,
  }
}

export class SyncStateStore {
  constructor(private readonly _db: Database) {}

  async getState(platformSessionId: string, platformConversationId: string): Promise<ConversationSyncState | undefined> {
    const [row] = await this._db.get('mtproto_conversation_sync_state', {
      id: stateId(platformSessionId, platformConversationId),
    })
    return row ? toState(row) : undefined
  }

  async getStates(platformSessionId: string, conversationIds: readonly string[]): Promise<Map<string, ConversationSyncState>> {
    const unique = [...new Set(conversationIds)]
    if (!unique.length) return new Map()
    const rows = await this._db.get('mtproto_conversation_sync_state', {
      platformSessionId,
      platformConversationId: { $in: unique },
    })
    return new Map(rows.map((row) => [row.platformConversationId, toState(row)]))
  }

  async listStates(platformSessionId: string): Promise<ConversationSyncState[]> {
    const rows = await this._db.get('mtproto_conversation_sync_state', { platformSessionId })
    return rows.map(toState)
  }

  async patchState(
    platformSessionId: string,
    platformConversationId: string,
    mutate: (current: ConversationSyncState) => Partial<Omit<ConversationSyncState, 'platformSessionId' | 'platformConversationId' | 'updatedAt'>>,
  ): Promise<ConversationSyncState> {
    const id = stateId(platformSessionId, platformConversationId)
    return this._db.withTransaction(async (db) => {
      const [existing] = await db.get('mtproto_conversation_sync_state', { id })
      const now = new Date()
      const current: ConversationSyncState = existing ? toState(existing) : {
        platformSessionId,
        platformConversationId,
        unarchivedMuted: null,
        pendingReadUpToSeq: null,
        readRevision: 0,
        unreadMentionHint: null,
        unreadMentionSeqs: null,
        baseline: {},
        updatedAt: now,
      }
      const patch = mutate(current)
      const next: ConversationSyncStateRow = {
        id,
        platformSessionId,
        platformConversationId,
        unarchivedMuted: patch.unarchivedMuted !== undefined ? patch.unarchivedMuted : current.unarchivedMuted,
        pendingReadUpToSeq: patch.pendingReadUpToSeq !== undefined ? patch.pendingReadUpToSeq : current.pendingReadUpToSeq,
        readRevision: patch.readRevision !== undefined ? patch.readRevision : current.readRevision,
        unreadMentionHint: patch.unreadMentionHint !== undefined ? patch.unreadMentionHint : current.unreadMentionHint,
        unreadMentionSeqs: patch.unreadMentionSeqs !== undefined ? patch.unreadMentionSeqs : current.unreadMentionSeqs,
        baseline: (patch.baseline !== undefined ? patch.baseline : current.baseline) as JsonObject,
        updatedAt: now,
      }
      await db.upsert('mtproto_conversation_sync_state', [next])
      return toState(next)
    })
  }

  async bumpReadRevision(platformSessionId: string, platformConversationId: string): Promise<number> {
    const next = await this.patchState(platformSessionId, platformConversationId, (cur) => ({
      readRevision: cur.readRevision + 1,
    }))
    return next.readRevision
  }

  async enqueueOutbox<TPayload extends JsonObject>(
    platformSessionId: string,
    feature: SyncFeature,
    entityKey: string,
    payload: TPayload,
    nextAttemptAt = unixNow(),
  ): Promise<SyncOutboxItem<TPayload>> {
    const id = outboxId(platformSessionId, feature, entityKey)
    return this._db.withTransaction(async (db) => {
      const [existing] = await db.get('mtproto_sync_outbox', { id })
      const row: SyncOutboxRow = {
        id,
        platformSessionId,
        feature,
        entityKey,
        payload,
        revision: (existing?.revision ?? 0) + 1,
        attempts: 0,
        nextAttemptAt,
        lastError: null,
        updatedAt: new Date(),
      }
      await db.upsert('mtproto_sync_outbox', [row])
      return toOutboxItem(row) as SyncOutboxItem<TPayload>
    })
  }

  async getOutbox(platformSessionId: string, feature: SyncFeature, entityKey: string): Promise<SyncOutboxItem | undefined> {
    const [row] = await this._db.get('mtproto_sync_outbox', { id: outboxId(platformSessionId, feature, entityKey) })
    return row ? toOutboxItem(row) : undefined
  }

  async listOutbox(platformSessionId: string, feature?: SyncFeature): Promise<SyncOutboxItem[]> {
    const rows = await this._db.select('mtproto_sync_outbox', {
      platformSessionId,
      ...(feature ? { feature } : {}),
    }).orderBy('nextAttemptAt').execute()
    return rows.map(toOutboxItem)
  }

  async listDueOutbox(platformSessionId: string, now = unixNow(), limit = 50): Promise<SyncOutboxItem[]> {
    const rows = await this._db.select('mtproto_sync_outbox', {
      platformSessionId,
      nextAttemptAt: { $lte: now },
    }).orderBy('nextAttemptAt').limit(limit).execute()
    return rows.map(toOutboxItem)
  }

  async listAllNextAttemptAt(platformSessionId?: string): Promise<number | undefined> {
    const [row] = await this._db.select('mtproto_sync_outbox', platformSessionId ? { platformSessionId } : {})
      .orderBy('nextAttemptAt').limit(1).execute(['nextAttemptAt'])
    return row?.nextAttemptAt
  }

  async completeOutbox(id: string, revision: number): Promise<boolean> {
    const [existing] = await this._db.get('mtproto_sync_outbox', { id }, ['revision'])
    if (!existing || existing.revision !== revision) return false
    await this._db.remove('mtproto_sync_outbox', { id })
    return true
  }

  async removeOutbox(platformSessionId: string, feature: SyncFeature, entityKey: string): Promise<void> {
    await this._db.remove('mtproto_sync_outbox', { id: outboxId(platformSessionId, feature, entityKey) })
  }

  async clearOutboxForFeature(platformSessionId: string, feature: SyncFeature): Promise<void> {
    await this._db.remove('mtproto_sync_outbox', { platformSessionId, feature })
  }

  async failOutbox(id: string, revision: number, nextAttemptAt: number, lastError: string): Promise<boolean> {
    const [existing] = await this._db.get('mtproto_sync_outbox', { id })
    if (!existing || existing.revision !== revision) return false
    await this._db.set('mtproto_sync_outbox', { id }, {
      attempts: existing.attempts + 1,
      nextAttemptAt,
      lastError,
      updatedAt: new Date(),
    })
    return true
  }

  async hasCheckpoint(platformSessionId: string, feature: SyncFeature): Promise<boolean> {
    const [row] = await this._db.get('mtproto_sync_checkpoint', { id: checkpointId(platformSessionId, feature) }, ['id'])
    return Boolean(row)
  }

  async setCheckpoint(platformSessionId: string, feature: SyncFeature): Promise<void> {
    const row: SyncCheckpointRow = {
      id: checkpointId(platformSessionId, feature),
      platformSessionId,
      feature,
      syncedAt: new Date(),
    }
    await this._db.upsert('mtproto_sync_checkpoint', [row])
  }

  async clearCheckpoint(platformSessionId: string, feature: SyncFeature): Promise<void> {
    await this._db.remove('mtproto_sync_checkpoint', { id: checkpointId(platformSessionId, feature) })
  }

  async listCheckpoints(platformSessionId: string): Promise<Set<SyncFeature>> {
    const rows = await this._db.get('mtproto_sync_checkpoint', { platformSessionId }, ['feature'])
    return new Set(rows.map((r) => r.feature as SyncFeature))
  }
}
