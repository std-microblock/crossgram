import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type {} from '@cordisjs/plugin-timer'
import type { MessageStore } from './message-store.js'
import type { ActivePlatformSession } from './platform-service.js'
import { serviceActionMembers, type IMConversation, type IMMessage, type IMPlatform, type PlatformSession } from './platform.js'
import { isLocalOnlyConversation } from './request-inbox.js'
import { BoundedMap, nextBackoffMs, SingleFlight } from './util/async.js'
import { formatError } from './util/json.js'

export type ConversationMemberSource = 'member-list' | 'message'

const CHUNK_SIZE = 500
const KNOWN_LIMIT = 50_000
const CONV_LIMIT = 10_000
const DEFAULT_SYNC_OPTIONS = {
  enabled: true, intervalMs: 2_000, idleIntervalMs: 60_000, pageIntervalMs: 100,
  refreshIntervalMs: 6 * 60 * 60 * 1_000, idleAfterMs: 30_000, retryCooldownMs: 30 * 60 * 1_000,
  pageSize: 500, maxMembersPerConversation: 10_000, scanDeadlineMs: 60_000,
} as const

export interface ConversationMemberSyncOptions {
  enabled?: boolean
  intervalMs?: number
  idleIntervalMs?: number
  pageIntervalMs?: number
  refreshIntervalMs?: number
  idleAfterMs?: number
  retryCooldownMs?: number
  pageSize?: number
  maxMembersPerConversation?: number
  scanDeadlineMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  log?: (level: 'debug' | 'info' | 'warn', format: string, ...args: unknown[]) => void
}

export interface ConversationMemberSyncTickResult {
  status: 'disabled' | 'idle' | 'synced' | 'failed'
  platformSessionId?: string
  conversationId?: string
  members?: number
  partial?: boolean
  added?: number
  removed?: number
}

type SessionBinding = Pick<ActivePlatformSession, 'platform' | 'session'>
type ResolvedSyncOptions = { -readonly [K in keyof typeof DEFAULT_SYNC_OPTIONS]: K extends 'enabled' ? boolean : number }
  & Pick<ConversationMemberSyncOptions, 'sleep' | 'log'> & { now: () => number }

export function defineConversationMemberModels(ctx: Context): void {
  ctx.model.extend('mtproto_conversation_member', {
    id: 'unsigned', platformSessionId: 'string', platformConversationId: 'text',
    platformUserId: 'text', source: 'string', updatedAt: 'timestamp',
  }, {
    primary: 'id', autoInc: true,
    // Left prefix covers full-conversation scans during reconciliation.
    unique: [['platformSessionId', 'platformConversationId', 'platformUserId']],
    // Covering index for index-only common-chats lookups (`users.getFullUser` / `messages.getCommonChats`).
    indexes: [{ name: 'mtproto_conv_member_user_idx', keys: { platformSessionId: 'asc', platformUserId: 'asc', platformConversationId: 'asc' } }],
  })
}

export function displayGroupConversationId(
  conversation: Pick<IMConversation, 'id' | 'kind' | 'parentId' | 'metadata'> | undefined,
): string | undefined {
  if (!conversation || conversation.kind === 'direct' || isLocalOnlyConversation(conversation as IMConversation)) return
  return conversation.kind === 'channel' && conversation.parentId ? conversation.parentId : conversation.id
}

export class ConversationMemberStore {
  private readonly _known = new BoundedMap<string, ConversationMemberSource>(KNOWN_LIMIT)
  private readonly _syncedAt = new BoundedMap<string, number | null>(CONV_LIMIT)
  private readonly _syncedAtLoading = new SingleFlight<string, number | undefined>()

  constructor(private readonly _db: Database, private readonly _now: () => number = Date.now) {}

  async recordMembers(
    sessionId: string,
    conversationId: string,
    userIds: readonly string[],
    source: ConversationMemberSource,
  ): Promise<number> {
    const pending = normalizeUserIds(userIds).filter((id) => {
      const cached = this._known.get(cacheKey(sessionId, conversationId, id))
      return cached !== 'member-list' && !(cached === 'message' && source === 'message')
    })
    if (!pending.length) return 0
    const now = this._now()
    await this._upsertMembers(sessionId, conversationId, pending, source, now)
    if (source === 'member-list') this._syncedAt.set(cacheKey(sessionId, conversationId), now)
    return pending.length
  }

  async reconcileConversationMembers(
    sessionId: string,
    conversationId: string,
    userIds: readonly string[],
  ): Promise<{ added: number, removed: number }> {
    const normalized = normalizeUserIds(userIds)
    const nextSet = new Set(normalized)
    const existing = await this._db.get(
      'mtproto_conversation_member',
      { platformSessionId: sessionId, platformConversationId: conversationId },
      ['platformUserId', 'source'],
    )
    const byUser = new Map(existing.map((r) => [r.platformUserId, r.source]))
    const toUpsert: string[] = []
    let added = 0
    for (const id of normalized) {
      const prev = byUser.get(id)
      if (prev === undefined) { added++; toUpsert.push(id) }
      else if (prev !== 'member-list') toUpsert.push(id)
    }
    const toRemove = [...byUser.keys()].filter((id) => !nextSet.has(id))
    const now = this._now()
    await this._upsertMembers(sessionId, conversationId, toUpsert, 'member-list', now)
    await forChunks(toRemove, (chunk) => this._db.remove('mtproto_conversation_member', {
      platformSessionId: sessionId, platformConversationId: conversationId, platformUserId: { $in: chunk },
    }))
    for (const id of normalized) this._known.set(cacheKey(sessionId, conversationId, id), 'member-list')
    for (const id of toRemove) this._known.delete(cacheKey(sessionId, conversationId, id))
    if (nextSet.size > 0) this._syncedAt.set(cacheKey(sessionId, conversationId), now)
    return { added, removed: toRemove.length }
  }

  async removeMember(platformSessionId: string, platformConversationId: string, platformUserId: string): Promise<void> {
    if (!platformUserId) return
    await this._db.remove('mtproto_conversation_member', { platformSessionId, platformConversationId, platformUserId })
    this._known.delete(cacheKey(platformSessionId, platformConversationId, platformUserId))
  }

  async listUserConversations(platformSessionId: string, platformUserId: string): Promise<string[]> {
    if (!platformUserId) return []
    const rows = await this._db.get('mtproto_conversation_member', { platformSessionId, platformUserId }, ['platformConversationId'])
    return [...new Set(rows.map((r) => r.platformConversationId))]
  }

  memberListSyncedAt(platformSessionId: string, platformConversationId: string): Promise<number | undefined> {
    const key = cacheKey(platformSessionId, platformConversationId)
    if (this._syncedAt.has(key)) return Promise.resolve(this._syncedAt.get(key) ?? undefined)
    return this._syncedAtLoading.run(key, async () => {
      const [row] = await this._db.select('mtproto_conversation_member', {
        platformSessionId, platformConversationId, source: 'member-list',
      }).limit(1).execute()
      const ts = row ? new Date(row.updatedAt).getTime() : null
      this._syncedAt.set(key, ts)
      return ts ?? undefined
    })
  }

  async hasMemberListSync(sessionId: string, conversationId: string): Promise<boolean> {
    return (await this.memberListSyncedAt(sessionId, conversationId)) !== undefined
  }

  async recordMessageMembers(
    sessionId: string,
    conversation: Pick<IMConversation, 'id' | 'kind' | 'parentId' | 'metadata'>,
    message: Pick<IMMessage, 'senderId' | 'content'>,
    options: { live?: boolean } = {},
  ): Promise<number> {
    const groupId = displayGroupConversationId(conversation)
    if (!groupId || (!options.live && await this.hasMemberListSync(sessionId, groupId))) return 0
    return this.recordMembers(sessionId, groupId, [
      message.senderId, ...serviceActionMembers(message.content.serviceAction).map((m) => m.id),
    ], 'message')
  }

  private async _upsertMembers(
    platformSessionId: string,
    platformConversationId: string,
    userIds: readonly string[],
    source: ConversationMemberSource,
    now: number,
  ): Promise<void> {
    const updatedAt = new Date(now)
    await forChunks(userIds, async (chunk) => {
      await this._db.upsert(
        'mtproto_conversation_member',
        chunk.map((platformUserId) => ({ platformSessionId, platformConversationId, platformUserId, source, updatedAt })),
        ['platformSessionId', 'platformConversationId', 'platformUserId'],
      )
      for (const id of chunk) this._known.set(cacheKey(platformSessionId, platformConversationId, id), source)
    })
  }
}

export class ConversationMemberSyncWorker {
  enabled: boolean
  private readonly _opts: ResolvedSyncOptions
  private readonly _lastSyncedAt = new BoundedMap<string, number>(CONV_LIMIT)
  private readonly _retryAfter = new BoundedMap<string, number>(CONV_LIMIT)
  private readonly _failures = new BoundedMap<string, number>(CONV_LIMIT)
  private readonly _abort = new AbortController()
  private _cancelTimer?: () => void
  private _disposeEffect?: () => void
  private _running = false
  private _lastHadWork = false

  constructor(
    private readonly _ctx: Context,
    private readonly _sessions: () => readonly SessionBinding[],
    private readonly _store: Pick<MessageStore, 'listConversations'>,
    private readonly _members: ConversationMemberStore,
    private readonly _lastActivityAt?: (platformSessionId: string) => number | undefined,
    options: ConversationMemberSyncOptions = {},
  ) {
    const defined = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined))
    this._opts = { ...DEFAULT_SYNC_OPTIONS, now: Date.now, ...defined } as ResolvedSyncOptions
    this.enabled = this._opts.enabled
  }

  start(initialDelayMs = 5_000): () => void {
    if (this._running || this._abort.signal.aborted) return () => this.stop()
    this._running = true
    const schedule = (delay: number) => {
      if (!this._running || this._abort.signal.aborted) return
      this._cancelTimer?.()
      this._cancelTimer = this._ctx.timeout(async () => {
        this._cancelTimer = undefined
        if (!this._running || this._abort.signal.aborted) return
        try { await this.tick() } catch (error) {
          this._opts.log?.('warn', 'conversation member sync tick failed: %s', formatError(error))
        }
        schedule(this.nextDelay())
      }, delay)
    }
    schedule(initialDelayMs)
    return this._disposeEffect = this._ctx.effect(() => () => this.stop(), 'mtproto-bridge.member-sync')
  }

  stop(): void {
    this._running = false
    this._cancelTimer?.()
    this._cancelTimer = undefined
    const dispose = this._disposeEffect
    this._disposeEffect = undefined
    if (!this._abort.signal.aborted) this._abort.abort()
    dispose?.()
  }

  nextDelay(): number {
    return this.enabled && this._lastHadWork ? this._opts.intervalMs : this._opts.idleIntervalMs
  }

  async tick(): Promise<ConversationMemberSyncTickResult> {
    this._lastHadWork = false
    if (!this.enabled || this._abort.signal.aborted) return { status: 'disabled' }
    const target = await this._pickNextTarget()
    if (!target) return { status: 'idle' }
    const { binding, conversation } = target
    const sessionId = binding.session.platformSessionId
    const key = cacheKey(sessionId, conversation.id)
    try {
      const scan = await this._scanConversation(binding.platform, binding.session, conversation.id)
      if (this._abort.signal.aborted) return { status: 'disabled' }
      let added = 0
      let removed = 0
      if (!scan.partial && scan.userIds.length) {
        ({ added, removed } = await this._members.reconcileConversationMembers(sessionId, conversation.id, scan.userIds))
      } else if (scan.userIds.length) {
        added = await this._members.recordMembers(sessionId, conversation.id, scan.userIds, 'member-list')
      }
      this._lastSyncedAt.set(key, this._opts.now())
      this._retryAfter.delete(key)
      this._failures.delete(key)
      this._lastHadWork = true
      this._opts.log?.('debug', 'conversation member sync session=%s conversation=%s members=%d partial=%s added=%d removed=%d',
        sessionId, conversation.id, scan.userIds.length, scan.partial, added, removed)
      return {
        status: 'synced', platformSessionId: sessionId, conversationId: conversation.id,
        members: scan.userIds.length, partial: scan.partial, added, removed,
      }
    } catch (error) {
      const failures = (this._failures.get(key) ?? 0) + 1
      this._failures.set(key, failures)
      this._retryAfter.set(key, this._opts.now() + nextBackoffMs(failures, this._opts.retryCooldownMs, this._opts.retryCooldownMs * 16))
      this._lastHadWork = true
      this._opts.log?.('warn', 'conversation member sync failed session=%s conversation=%s error=%s',
        sessionId, conversation.id, formatError(error))
      return { status: 'failed', platformSessionId: sessionId, conversationId: conversation.id }
    }
  }

  private async _pickNextTarget(): Promise<{ binding: SessionBinding, conversation: IMConversation } | undefined> {
    const now = this._opts.now()
    let stale: { binding: SessionBinding, conversation: IMConversation, lastSyncedAt: number } | undefined
    for (const binding of this._sessions()) {
      if (this._abort.signal.aborted) return
      if (!binding.platform.capabilities.members?.list || !binding.platform.getConversationMembers) continue
      const sessionId = binding.session.platformSessionId
      const lastActivity = this._lastActivityAt?.(sessionId)
      const idle = lastActivity === undefined || now - lastActivity >= this._opts.idleAfterMs
      for (const conversation of await this._store.listConversations(sessionId)) {
        if (displayGroupConversationId(conversation) !== conversation.id) continue
        const key = cacheKey(sessionId, conversation.id)
        if (now < (this._retryAfter.get(key) ?? 0)) continue
        const syncedAt = await this._members.memberListSyncedAt(sessionId, conversation.id)
        if (syncedAt === undefined) return { binding, conversation }
        if (!idle) continue
        const lastSyncedAt = Math.max(syncedAt, this._lastSyncedAt.get(key) ?? 0)
        if (now - lastSyncedAt >= this._opts.refreshIntervalMs && (!stale || lastSyncedAt < stale.lastSyncedAt)) {
          stale = { binding, conversation, lastSyncedAt }
        }
      }
    }
    return stale && { binding: stale.binding, conversation: stale.conversation }
  }

  private async _scanConversation(
    platform: IMPlatform,
    session: PlatformSession,
    conversationId: string,
  ): Promise<{ userIds: string[], partial: boolean }> {
    const seenUsers = new Set<string>()
    const seenCursors = new Set<string>()
    const deadline = this._opts.now() + this._opts.scanDeadlineMs
    let cursor: string | undefined
    for (;;) {
      const remaining = this._opts.maxMembersPerConversation - seenUsers.size
      if (this._abort.signal.aborted || remaining <= 0) return { userIds: [...seenUsers], partial: true }
      const page = await platform.getConversationMembers!(session, { id: conversationId }, {
        ...(cursor ? { cursor } : {}),
        limit: Math.max(1, Math.min(this._opts.pageSize, remaining)),
      })
      for (const member of page.members) {
        const id = member.user.id.trim()
        if (id) seenUsers.add(id)
      }
      const next = page.nextCursor
      if (!next || !page.members.length) return { userIds: [...seenUsers], partial: false }
      if (next === cursor || seenCursors.has(next) || seenUsers.size >= this._opts.maxMembersPerConversation || this._opts.now() >= deadline) {
        return { userIds: [...seenUsers], partial: true }
      }
      seenCursors.add(next)
      cursor = next
      if (this._opts.pageIntervalMs > 0) await this._sleep(this._opts.pageIntervalMs)
    }
  }

  private _sleep(ms: number): Promise<void> {
    if (ms <= 0 || this._abort.signal.aborted) return Promise.resolve()
    if (this._opts.sleep) return this._opts.sleep(ms, this._abort.signal)
    return new Promise((resolve) => {
      const onAbort = () => { cancel(); resolve() }
      const cancel = this._ctx.timeout(() => { this._abort.signal.removeEventListener('abort', onAbort); resolve() }, ms)
      this._abort.signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

const cacheKey = (...parts: string[]): string => parts.join('\u0000')
const normalizeUserIds = (ids: readonly string[]): string[] => [...new Set(ids.map((s) => s.trim()).filter(Boolean))]

async function forChunks<T>(items: readonly T[], fn: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += CHUNK_SIZE) await fn(items.slice(i, i + CHUNK_SIZE))
}
