import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type {} from '@cordisjs/plugin-timer'
import type { ScheduledMessageRow, ScheduledMessageStateRow } from './models.js'
import type { IMConversationKind, JsonValue } from './platform.js'
import { clampInt, KeyedQueue, nextBackoffMs, unixNow } from './util/async.js'
import { formatError } from './util/json.js'

export const SCHEDULED_MESSAGE_LEASE_MS = 60_000
/** Cap single timer delay below Node's 32-bit signed timeout limit (~24.8 days). */
export const SCHEDULED_MESSAGE_MAX_DELAY_MS = 24 * 60 * 60 * 1_000
export const SCHEDULED_MESSAGE_FALLBACK_MS = 120_000
export const SCHEDULED_MESSAGE_BATCH = 50

const RETRY_BASE_MS = 30_000
const MAX_RETRIES = 6
const ACTIVE_STATUSES: ScheduledMessageStatus[] = ['pending', 'sending', 'failed']
const claimQueues = new WeakMap<object, KeyedQueue>()

export type ScheduledMessageStatus = ScheduledMessageStateRow['status']
export type ScheduledMessage = ScheduledMessageRow & Omit<ScheduledMessageStateRow, 'messageId' | 'updatedAt'>

export interface CreateScheduledMessageInput {
  platformSessionId: string
  platformConversationId: string
  conversationKind: IMConversationKind
  tlMessageId: number
  text: string
  entities?: JsonValue[] | null
  replyToMsgId?: number
  dueAt: number
  randomId: string
}

export interface ScheduledDispatcherOptions {
  owner?: string
  fallbackMs?: number
  maxDelayMs?: number
  leaseMs?: number
  now?: () => number
  schedule?: (dueMs: number, callback: () => void) => () => void
}

export function defineScheduledMessageModels(ctx: Context): void {
  ctx.model.extend('mtproto_scheduled_message', {
    id: 'unsigned', platformSessionId: 'string', platformConversationId: 'text', conversationKind: 'string',
    tlMessageId: 'unsigned', text: 'text', entities: { type: 'json', nullable: true },
    replyToMsgId: { type: 'unsigned', nullable: true }, createdAt: 'timestamp',
  }, {
    primary: 'id', autoInc: true,
    unique: [['platformSessionId', 'platformConversationId', 'tlMessageId']],
    indexes: [['platformSessionId', 'platformConversationId']],
  })
  ctx.model.extend('mtproto_scheduled_state', {
    messageId: 'unsigned', dueAt: 'integer', status: 'string', attempts: 'unsigned', nextAttemptAt: 'integer',
    leaseOwner: { type: 'text', nullable: true }, leaseUntil: { type: 'integer', nullable: true },
    randomId: 'text', sentTlMessageId: { type: 'unsigned', nullable: true },
    lastError: { type: 'text', nullable: true }, updatedAt: 'timestamp',
  }, {
    primary: 'messageId', unique: [['randomId']],
    indexes: [['status', 'nextAttemptAt'], ['status', 'leaseUntil']],
  })
}

export class ScheduledMessageStore {
  constructor(private readonly _db: Database) {}

  create(input: CreateScheduledMessageInput): Promise<ScheduledMessage> {
    const { dueAt, randomId, entities = null, replyToMsgId = null, ...fields } = input
    const now = new Date()
    return this._db.withTransaction(async (db) => {
      const message = await db.create('mtproto_scheduled_message', { ...fields, entities, replyToMsgId, createdAt: now })
      const state: ScheduledMessageStateRow = {
        messageId: message.id, dueAt, status: 'pending', attempts: 0, nextAttemptAt: dueAt,
        leaseOwner: null, leaseUntil: null, randomId, sentTlMessageId: null, lastError: null, updatedAt: now,
      }
      await db.create('mtproto_scheduled_state', state)
      return mergeRow(message, state)
    })
  }

  async list(platformSessionId: string, platformConversationId: string): Promise<ScheduledMessage[]> {
    return this._joinMessages(await this._db.get('mtproto_scheduled_message', { platformSessionId, platformConversationId }))
  }

  async byTlIds(platformSessionId: string, platformConversationId: string, tlMessageIds: readonly number[]): Promise<ScheduledMessage[]> {
    if (!tlMessageIds.length) return []
    const messages = await this._db.get('mtproto_scheduled_message', {
      platformSessionId, platformConversationId, tlMessageId: { $in: [...tlMessageIds] },
    })
    return this._joinMessages(messages)
  }

  async get(messageId: number): Promise<ScheduledMessage | undefined> {
    const [state] = await this._db.get('mtproto_scheduled_state', { messageId })
    return state ? (await this._joinStates([state]))[0] : undefined
  }

  async nextPending(now = unixNow()): Promise<ScheduledMessage | undefined> {
    const [state] = await this._pickStates(now, 1, false)
    return state ? (await this._joinStates([state]))[0] : undefined
  }

  async due(now: number, limit = SCHEDULED_MESSAGE_BATCH): Promise<ScheduledMessage[]> {
    return this._joinStates(await this._pickStates(now, limit, true))
  }

  claim(messageId: number, owner: string, now: number, leaseMs = SCHEDULED_MESSAGE_LEASE_MS): Promise<boolean> {
    return this._claim(messageId, owner, now, leaseMs, false)
  }

  claimNow(messageId: number, owner: string, now: number, leaseMs = SCHEDULED_MESSAGE_LEASE_MS): Promise<boolean> {
    return this._claim(messageId, owner, now, leaseMs, true)
  }

  markSent(messageId: number, sentTlMessageId?: number): Promise<void> {
    return this._setState(messageId, { status: 'sent', sentTlMessageId: sentTlMessageId ?? null, lastError: null })
  }

  release(messageId: number, status: ScheduledMessageStatus, error?: string): Promise<void> {
    return this._setState(messageId, { status, lastError: error ?? null })
  }

  reschedule(messageId: number, attempts: number, nextAttemptAt: number, status: ScheduledMessageStatus, error?: string): Promise<void> {
    return this._setState(messageId, { status, attempts, nextAttemptAt, lastError: error ?? null })
  }

  async cancel(platformSessionId: string, platformConversationId: string, tlMessageId: number): Promise<boolean> {
    const [message] = await this._db.get('mtproto_scheduled_message', { platformSessionId, platformConversationId, tlMessageId })
    if (!message) return false
    const result = await this._db.set('mtproto_scheduled_state', {
      messageId: message.id, status: { $in: [...ACTIVE_STATUSES] as never },
    }, { status: 'cancelled', leaseOwner: null, leaseUntil: null, updatedAt: new Date() })
    return writeCount(result) > 0
  }

  async requeueExpired(now: number): Promise<number> {
    const result = await this._db.set('mtproto_scheduled_state', {
      status: 'sending', leaseUntil: { $lt: now },
    }, { status: 'pending', leaseOwner: null, leaseUntil: null, updatedAt: new Date() })
    return writeCount(result)
  }

  private async _pickStates(now: number, limit: number, dueOnly: boolean): Promise<ScheduledMessageStateRow[]> {
    const pendingQuery = dueOnly
      ? { status: 'pending' as const, nextAttemptAt: { $lte: now } }
      : { status: 'pending' as const }
    const [pending, expired] = await Promise.all([
      this._db.select('mtproto_scheduled_state', pendingQuery).orderBy('nextAttemptAt', 'asc').limit(limit).execute(),
      this._db.select('mtproto_scheduled_state', { status: 'sending', leaseUntil: { $lt: now } }).orderBy('leaseUntil', 'asc').limit(limit).execute(),
    ])
    return [...pending, ...expired].sort((a, b) => effectiveDueAt(a) - effectiveDueAt(b)).slice(0, limit)
  }

  private _claim(messageId: number, owner: string, now: number, leaseMs: number, ignoreDue: boolean): Promise<boolean> {
    // Serialize in-process claims per DB because minato's `set()` reads before updating on some drivers.
    let queue = claimQueues.get(this._db)
    if (!queue) claimQueues.set(this._db, queue = new KeyedQueue())
    return queue.run(String(messageId), async () => {
      const result = await this._db.set('mtproto_scheduled_state', {
        messageId,
        $or: [
          ignoreDue ? { status: { $in: ['pending', 'failed'] as never } } : { status: 'pending', nextAttemptAt: { $lte: now } },
          { status: 'sending', leaseUntil: { $lt: now } },
        ],
      }, { status: 'sending', leaseOwner: owner, leaseUntil: now + Math.ceil(leaseMs / 1_000), updatedAt: new Date() })
      return writeCount(result) > 0
    })
  }

  private async _setState(messageId: number, patch: Partial<ScheduledMessageStateRow>): Promise<void> {
    await this._db.set('mtproto_scheduled_state', { messageId }, {
      ...patch, leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
    })
  }

  private async _joinStates(states: ScheduledMessageStateRow[], db: Database = this._db): Promise<ScheduledMessage[]> {
    if (!states.length) return []
    const messages = await db.get('mtproto_scheduled_message', { id: { $in: [...new Set(states.map((s) => s.messageId))] } })
    const byId = new Map(messages.map((m) => [m.id, m]))
    return states.flatMap((s) => byId.has(s.messageId) ? [mergeRow(byId.get(s.messageId)!, s)] : [])
  }

  private async _joinMessages(messages: ScheduledMessageRow[], db: Database = this._db): Promise<ScheduledMessage[]> {
    if (!messages.length) return []
    const states = await db.get('mtproto_scheduled_state', {
      messageId: { $in: messages.map((m) => m.id) }, status: { $in: [...ACTIVE_STATUSES] as never },
    })
    const byId = new Map(states.map((s) => [s.messageId, s]))
    return messages.flatMap((m) => byId.has(m.id) ? [mergeRow(m, byId.get(m.id)!)] : [])
  }
}

export class ScheduledMessageDispatcher {
  private readonly _owner: string
  private readonly _fallbackMs: number
  private readonly _maxDelayMs: number
  private readonly _leaseMs: number
  private readonly _now: () => number
  private readonly _schedule?: (dueMs: number, callback: () => void) => () => void
  private _cancelTimer?: () => void
  private _armedAt?: number
  private _running = false
  private _stopped = false
  private _gen = 0

  constructor(
    private readonly _ctx: Context,
    private readonly _store: ScheduledMessageStore,
    private readonly _dispatch: (message: ScheduledMessage) => Promise<number | undefined>,
    options: ScheduledDispatcherOptions = {},
  ) {
    this._owner = options.owner ?? `scheduler-${process.pid}`
    this._fallbackMs = options.fallbackMs ?? SCHEDULED_MESSAGE_FALLBACK_MS
    this._maxDelayMs = options.maxDelayMs ?? SCHEDULED_MESSAGE_MAX_DELAY_MS
    this._leaseMs = options.leaseMs ?? SCHEDULED_MESSAGE_LEASE_MS
    this._now = options.now ?? Date.now
    this._schedule = options.schedule
  }

  async start(): Promise<void> {
    if (this._running) return
    const gen = ++this._gen
    this._stopped = false
    this._running = true
    await this._store.requeueExpired(this._dueNow())
    if (!this._stopped && gen === this._gen) await this.rescan()
  }

  stop(): void {
    this._stopped = true
    this._running = false
    this._gen++
    this._clearTimer()
  }

  async rescan(): Promise<void> {
    if (this._stopped) return
    const gen = this._gen
    const next = await this._store.nextPending(this._dueNow())
    if (this._stopped || gen !== this._gen) return
    if (!next) {
      this._clearTimer()
      if (this._running && !this._schedule) {
        this._cancelTimer = this._ctx.timeout(() => this._onTick(), clampScheduleDelay(this._fallbackMs, this._maxDelayMs))
      }
      return
    }
    const dueAt = effectiveDueAt(next)
    if (this._cancelTimer && this._armedAt !== undefined && this._armedAt <= dueAt) return
    this._clearTimer()
    this._armedAt = dueAt
    const rawDelay = dueAt * 1_000 - this._now()
    const cap = this._schedule || !this._running ? this._maxDelayMs : Math.min(this._maxDelayMs, this._fallbackMs)
    const delay = clampScheduleDelay(rawDelay, cap)
    this._cancelTimer = this._schedule
      ? this._schedule(this._now() + delay, () => this._onTick())
      : this._ctx.timeout(() => this._onTick(), delay)
  }

  async sweep(): Promise<void> {
    if (this._stopped) return
    const gen = this._gen
    this._clearTimer()
    const now = this._dueNow()
    for (const message of await this._store.due(now)) {
      if (this._stopped || gen !== this._gen) return
      if (!await this._store.claim(message.id, this._owner, now, this._leaseMs)) continue
      try {
        await this._store.markSent(message.id, await this._dispatch(message))
      } catch (error) {
        const attempts = message.attempts + 1
        const parked = attempts > MAX_RETRIES
        const retryAt = parked ? now : now + Math.ceil(nextBackoffMs(attempts, RETRY_BASE_MS, this._maxDelayMs) / 1_000)
        await this._store.reschedule(message.id, attempts, retryAt, parked ? 'failed' : 'pending', formatError(error))
      }
    }
    if (!this._stopped && gen === this._gen) await this.rescan()
  }

  private _onTick(): void {
    this._cancelTimer = this._armedAt = undefined
    if (!this._stopped) void this.sweep().catch(() => undefined)
  }

  private _clearTimer(): void {
    this._cancelTimer?.()
    this._cancelTimer = this._armedAt = undefined
  }

  private _dueNow(): number {
    return this._now === Date.now ? unixNow() : Math.floor(this._now() / 1_000)
  }
}

export const clampScheduleDelay = (delayMs: number, maxMs = SCHEDULED_MESSAGE_MAX_DELAY_MS): number =>
  clampInt(delayMs, maxMs, 0, maxMs)

const effectiveDueAt = (s: Pick<ScheduledMessageStateRow, 'status' | 'nextAttemptAt' | 'leaseUntil'>): number =>
  s.status === 'sending' && s.leaseUntil !== null ? s.leaseUntil : s.nextAttemptAt

const mergeRow = (message: ScheduledMessageRow, { messageId: _, updatedAt: __, ...state }: ScheduledMessageStateRow): ScheduledMessage =>
  ({ ...message, ...state })

const writeCount = (result: { modified?: number, matched?: number }): number => result.modified ?? result.matched ?? 0
