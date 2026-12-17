import {
  formatError, nextBackoffMs,
  type ActivePlatformSession, type HistoryBackfillPage, type HistorySyncService, type IMHistoryQuery,
} from '@mtproto-relay/bridge'
import { SequenceCoverage } from './coverage.js'
import type {
  BackfillConversationSnapshot, BackfillEvent, BackfillFloorReason, BackfillMode, BackfillSessionSnapshot,
  BackfillSessionStatus, BackfillSettings, BackfillSnapshot,
} from './types.js'

/** 回填依赖的 bridge 能力（`ctx.historySync` 的子集），便于测试替换。 */
export type BackfillHost = Pick<
  HistorySyncService,
  | 'sessions' | 'lastActivityAt' | 'supportsHistory' | 'supportsSequenceHistory'
  | 'listConversations' | 'readStoredSequences' | 'oldestStoredMessage' | 'backfill'
>

export interface BackfillWorkerOptions extends BackfillSettings {
  enabled: boolean
  conversationRefreshMs?: number
  bootstrapBatch?: number
  now?: () => number
  random?: () => number
  log?: (level: 'info' | 'warn' | 'debug', format: string, ...args: unknown[]) => void
}

const DAY_MS = 86_400_000
const BACKOFF_BASE_MS = 30_000
const BACKOFF_MAX_MS = 6 * 60 * 60_000
const RECENT_EVENTS = 50
const dayKey = (now: number) => new Date(now).toISOString().slice(0, 10)

type ConversationState = Omit<
  BackfillConversationSnapshot,
  'spans' | 'covered' | 'minSequence' | 'maxSequence' | 'gapCount' | 'missing' | 'oldestTimestamp' | 'nextAttemptAt'
> & {
  demoted?: boolean
  coverage: SequenceCoverage
  oldest?: { id: string, timestamp: number }
  nextAttemptAt: number
}

interface SessionState {
  platformSessionId: string; platformId: string
  conversations: Map<string, ConversationState>; order: string[]
  loadedAt?: number; lastActivityAt?: number
  dayKey: string; requestsToday: number; status: BackfillSessionStatus
}

type Work = { kind: 'gap', state: ConversationState, low: number, high: number } | { kind: 'floor', state: ConversationState }

/**
 * 空闲时慢慢回读各会话的历史，把缺失的部分补回本地库。
 * 群聊（支持按序号读取）先补顶部和中间空洞再向更早追溯；私聊或不支持序号的平台按最早锚点向前翻页。
 */
export class HistoryBackfillWorker {
  private _enabled: boolean
  private readonly _sessions = new Map<string, SessionState>()
  private readonly _recent: BackfillEvent[] = []
  private _busy = false
  private _cursor = 0
  private _revision = 0
  private _recentRevision = 0
  private readonly _now: () => number
  private readonly _random: () => number

  constructor(private readonly _host: BackfillHost, private readonly _options: BackfillWorkerOptions) {
    this._enabled = _options.enabled
    this._now = _options.now ?? Date.now
    this._random = _options.random ?? Math.random
  }

  get enabled(): boolean { return this._enabled }
  set enabled(value: boolean) {
    const next = Boolean(value)
    if (this._enabled === next) return
    this._enabled = next
    this._revision++
  }

  get busy(): boolean { return this._busy }
  get revision(): number { return this._revision }
  get recentRevision(): number { return this._recentRevision }

  get settings(): BackfillSettings {
    const { idleAfterMs, intervalMs, pageSize, dailyRequestCap, maxAgeDays } = this._options
    return { idleAfterMs, intervalMs, pageSize, dailyRequestCap, maxAgeDays }
  }

  /** 下一次 tick 的延迟，在 `intervalMs` 基础上加最多 50% 的随机抖动。 */
  nextDelay(): number {
    return Math.round(this._options.intervalMs * (1 + this._random() * 0.5))
  }

  resetConversation(platformSessionId: string, conversationId: string): boolean {
    const s = this._sessions.get(platformSessionId)?.conversations.get(conversationId)
    if (!s) return false
    if (s.failures || s.nextAttemptAt || s.floorReached || s.floorReason || s.lastError) {
      s.failures = s.nextAttemptAt = 0
      s.floorReached = false
      delete s.floorReason
      delete s.lastError
      this._revision++
    }
    return true
  }

  /** 执行一轮：最多一个上游请求。返回是否发出了请求。 */
  async tick(): Promise<boolean> {
    if (this._busy) return false
    this._busy = true
    try { return await this._tick() } finally { this._busy = false }
  }

  private async _tick(): Promise<boolean> {
    const bindings = this._host.sessions()
    this._forgetInactive(bindings)
    if (!bindings.length) return false
    const now = this._now()
    for (let offset = 0; offset < bindings.length; offset++) {
      const binding = bindings[(this._cursor + offset) % bindings.length]
      const session = this._session(binding, now)
      const lastActivity = this._host.lastActivityAt(binding.session.platformSessionId)
      if (session.lastActivityAt !== lastActivity) { session.lastActivityAt = lastActivity; this._revision++ }
      if (!this._enabled) { this._setStatus(session, 'disabled'); continue }
      if (!this._host.supportsHistory(binding)) { this._setStatus(session, 'unsupported'); continue }
      if (session.requestsToday >= this._options.dailyRequestCap) { this._setStatus(session, 'capped'); continue }
      if (lastActivity !== undefined && now - lastActivity < this._options.idleAfterMs) {
        this._setStatus(session, 'waiting-idle'); continue
      }
      await this._refreshConversations(binding, session, now)
      const work = await this._nextWork(session, now)
      if (!work) { this._setStatus(session, 'done'); continue }
      this._setStatus(session, 'working')
      this._cursor = (this._cursor + offset + 1) % bindings.length
      await this._run(binding, session, work)
      return true
    }
    return false
  }

  private _setStatus(session: SessionState, status: BackfillSessionStatus): void {
    if (session.status !== status) { session.status = status; this._revision++ }
  }

  private _forgetInactive(bindings: readonly ActivePlatformSession[]): void {
    const active = new Set(bindings.map((b) => b.session.platformSessionId))
    for (const id of this._sessions.keys()) if (!active.has(id) && this._sessions.delete(id)) this._revision++
  }

  private _session(binding: ActivePlatformSession, now: number): SessionState {
    const { platformSessionId: id, platformId } = binding.session
    const today = dayKey(now)
    let session = this._sessions.get(id)
    if (!session) {
      session = {
        platformSessionId: id, platformId, conversations: new Map(), order: [],
        dayKey: today, requestsToday: 0, status: 'waiting-idle',
      }
      this._sessions.set(id, session)
      this._revision++
    } else if (session.dayKey !== today) {
      session.dayKey = today; session.requestsToday = 0; this._revision++
    }
    return session
  }

  private async _refreshConversations(binding: ActivePlatformSession, session: SessionState, now: number): Promise<void> {
    if (session.loadedAt !== undefined && now - session.loadedAt < (this._options.conversationRefreshMs ?? 10 * 60_000)) return
    const sequenceCapable = this._host.supportsSequenceHistory(binding)
    const conversations = await this._host.listConversations(session.platformSessionId)
    session.loadedAt = now
    const prevOrder = session.order
    const order: string[] = []
    let changed = false
    for (const c of conversations) {
      if (c.localOnly) continue
      const mode: BackfillMode = sequenceCapable && c.kind !== 'direct' ? 'sequence' : 'anchor'
      let state = session.conversations.get(c.conversationId)
      if (!state || (state.mode !== mode && !state.demoted)) {
        state = {
          conversationId: c.conversationId, title: c.title, kind: c.kind, mode,
          coverage: new SequenceCoverage(), bootstrapped: false, floorReached: false,
          requests: 0, fetched: 0, inserted: 0, failures: 0, nextAttemptAt: 0,
        }
        session.conversations.set(c.conversationId, state)
        changed = true
      } else if (state.title !== c.title || state.kind !== c.kind) {
        state.title = c.title; state.kind = c.kind; changed = true
      }
      const upper = c.lastMessage?.sequence
      if (upper !== undefined && (state.upperSequence === undefined || upper > state.upperSequence)) {
        state.upperSequence = upper; changed = true
      }
      if (!changed && prevOrder[order.length] !== c.conversationId) changed = true
      order.push(c.conversationId)
    }
    session.order = order
    if (changed || order.length !== prevOrder.length) this._revision++
  }

  private async _nextWork(session: SessionState, now: number): Promise<Work | undefined> {
    const ready = session.order
      .map((id) => session.conversations.get(id))
      .filter((state): state is ConversationState => !!state && state.nextAttemptAt <= now)
    // 先补所有会话顶部与中间的空洞（缺口离当前最近，用户最可能翻到），再统一向更早方向追溯。
    for (const state of ready) {
      if (state.mode !== 'sequence') continue
      if (!state.bootstrapped) await this._bootstrap(session, state)
      const gap = state.coverage.highestGap(state.upperSequence)
      if (gap) return { kind: 'gap', state, ...gap }
    }
    const floor = ready.find((state) => !state.floorReached)
    return floor && { kind: 'floor', state: floor }
  }

  private async _bootstrap(session: SessionState, state: ConversationState): Promise<void> {
    const batch = this._options.bootstrapBatch ?? 5_000
    const sequences: number[] = []
    let below: number | undefined
    for (;;) {
      const page = await this._host.readStoredSequences(session.platformSessionId, state.conversationId, { below, limit: batch })
      sequences.push(...page)
      const next = page.at(-1)
      if (page.length < batch || (below !== undefined && next! >= below)) break
      below = next
    }
    const rebuilt = SequenceCoverage.fromSequences(sequences)
    for (const span of state.coverage.spans) rebuilt.add(span.start, span.end)
    state.coverage = rebuilt
    state.bootstrapped = true
    this._revision++
  }

  private async _run(binding: ActivePlatformSession, session: SessionState, work: Work): Promise<void> {
    const { state } = work
    const now = this._now()
    state.lastRunAt = now
    this._revision++
    let query: IMHistoryQuery
    let range: string
    if (work.kind === 'gap') {
      query = { beforeSequence: String(work.high), limit: Math.max(1, Math.min(this._options.pageSize, work.high - work.low + 1)) }
      range = `seq ${work.low}-${work.high}`
    } else if (state.mode === 'sequence') {
      const min = state.coverage.min
      if (min !== undefined && min <= 1) return this._floor(state, 'start')
      if (min === undefined) { state.mode = 'anchor'; state.demoted = true; return this._run(binding, session, work) }
      query = { beforeSequence: String(min - 1), limit: this._options.pageSize }
      range = `seq <${min}`
    } else {
      const anchor = state.oldest ?? await this._host.oldestStoredMessage(session.platformSessionId, state.conversationId)
      if (!anchor) return this._floor(state, 'empty')
      state.oldest = { id: anchor.id, timestamp: anchor.timestamp }
      if (this._beyondAge(anchor.timestamp, now)) return this._floor(state, 'age')
      query = { before: state.oldest, limit: this._options.pageSize }
      range = `before ${anchor.id}`
    }

    session.requestsToday++
    state.requests++
    let page: HistoryBackfillPage
    try {
      page = await this._host.backfill(binding, state.conversationId, query)
    } catch (error) {
      state.failures++
      state.lastError = formatError(error)
      state.nextAttemptAt = now + nextBackoffMs(state.failures, BACKOFF_BASE_MS, BACKOFF_MAX_MS)
      this._record(session, state, work.kind, range, 0, 0, state.lastError)
      this._options.log?.('warn', 'history backfill failed session=%s conversation=%s range=%s error=%s',
        session.platformSessionId, state.conversationId, range, state.lastError)
      return
    }
    state.failures = state.nextAttemptAt = 0
    delete state.lastError
    state.fetched += page.fetched
    state.inserted += page.inserted
    if (page.oldest && (!state.oldest || page.oldest.timestamp < state.oldest.timestamp)) state.oldest = page.oldest

    if (query.beforeSequence !== undefined) {
      const high = Number(query.beforeSequence)
      const rawMin = page.coverage ? Number(page.coverage.minSequence) : undefined
      if (rawMin !== undefined && Number.isSafeInteger(rawMin) && rawMin <= high) {
        // 上游从 high 往下连续返回到 rawMin，区间内缺的序号已确认不存在或不可见。
        state.coverage.add(rawMin, high)
        if (rawMin <= 1) this._floor(state, 'start')
      } else if (work.kind === 'gap') {
        state.coverage.add(work.low, high)
      } else {
        state.coverage.add(1, high)
        this._floor(state, 'start')
      }
    } else if (page.fetched === 0 || !page.oldest || page.oldest.id === query.before?.id) {
      this._floor(state, 'start')
    }
    if (work.kind === 'floor' && !state.floorReached && state.oldest && this._beyondAge(state.oldest.timestamp, now)) {
      this._floor(state, 'age')
    }
    this._record(session, state, work.kind, range, page.fetched, page.inserted)
    this._options.log?.('debug', 'history backfill session=%s conversation=%s mode=%s kind=%s range=%s fetched=%d inserted=%d',
      session.platformSessionId, state.conversationId, state.mode, work.kind, range, page.fetched, page.inserted)
  }

  private _beyondAge(timestamp: number, now: number): boolean {
    return this._options.maxAgeDays > 0 && timestamp * 1000 < now - this._options.maxAgeDays * DAY_MS
  }

  private _floor(state: ConversationState, reason: BackfillFloorReason): void {
    state.floorReached = true; state.floorReason = reason
  }

  private _record(
    session: SessionState, state: ConversationState, kind: 'gap' | 'floor', range: string,
    fetched: number, inserted: number, error?: string,
  ): void {
    this._recent.unshift({
      at: this._now(), platformSessionId: session.platformSessionId,
      conversationId: state.conversationId, title: state.title, mode: state.mode,
      kind, range, fetched, inserted, ...(error ? { error } : {}),
    })
    if (this._recent.length > RECENT_EVENTS) this._recent.length = RECENT_EVENTS
    this._recentRevision++
  }

  snapshot(): BackfillSnapshot {
    return {
      enabled: this._enabled, busy: this._busy, settings: this.settings,
      sessions: [...this._sessions.values()].map((session) => this._sessionSnapshot(session)),
      recent: this._recent.map((event) => ({ ...event })),
    }
  }

  private _sessionSnapshot(session: SessionState): BackfillSessionSnapshot {
    const conversations: BackfillConversationSnapshot[] = []
    const totals = { conversations: 0, complete: 0, gaps: 0, missing: 0, fetched: 0, inserted: 0 }
    for (const id of session.order) {
      const state = session.conversations.get(id)
      if (!state) continue
      const item = conversationSnapshot(state)
      conversations.push(item)
      totals.conversations++
      if (item.floorReached && item.gapCount === 0) totals.complete++
      totals.gaps += item.gapCount; totals.missing += item.missing
      totals.fetched += item.fetched; totals.inserted += item.inserted
    }
    const lastActivityAt = this._host.lastActivityAt(session.platformSessionId)
    return {
      platformSessionId: session.platformSessionId, platformId: session.platformId,
      status: this._enabled ? session.status : 'disabled',
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      requestsToday: session.requestsToday, dailyRequestCap: this._options.dailyRequestCap,
      totals, conversations,
    }
  }
}

function conversationSnapshot(state: ConversationState): BackfillConversationSnapshot {
  const { coverage, demoted: _demoted, oldest, nextAttemptAt, ...rest } = state
  const gaps = state.mode === 'sequence' && state.bootstrapped ? coverage.gapStats(state.upperSequence) : { count: 0, missing: 0 }
  return {
    ...rest, spans: coverage.size, covered: coverage.covered, gapCount: gaps.count, missing: gaps.missing,
    ...(coverage.min !== undefined ? { minSequence: coverage.min } : {}),
    ...(coverage.max !== undefined ? { maxSequence: coverage.max } : {}),
    ...(oldest ? { oldestTimestamp: oldest.timestamp } : {}),
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
  }
}
