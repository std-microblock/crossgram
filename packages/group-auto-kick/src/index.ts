import type { Context, Logger } from 'cordis'
import { Service } from 'cordis'
import type {} from '@cordisjs/plugin-database'
import type {} from '@cordisjs/plugin-timer'
import z from 'schemastery'
import {
  MessageStore, TtlCache, formatError,
  type ActivePlatformSession, type IMConversationMember, type IMPlatform, type PlatformSession,
} from '@mtproto-relay/bridge'
import {
  conversationIdMatches, planKicks, rankSilentMembers, telegramChannelId,
  type KickCandidate, type UnknownLastSpoke,
} from './plan.js'

export * from './plan.js'

export const name = 'group-auto-kick'
export const inject = ['database', 'imPlatform', 'timer']

/** 单群监控规则。`conversationId` 支持平台会话 ID 或投影后的 Telegram 群 `chatId`（`-100…`）。 */
export interface GroupRule {
  conversationId: string | number
  label?: string
  platformSessionId?: string
  maxMembers?: number
  targetMembers?: number
  maxKicksPerRound?: number
  protectAdministrators?: boolean
  /** 从未发言成员的排序策略：`oldest`（默认）优先踢出，`newest` 排在已测得沉默时长的成员之后。 */
  unknownLastSpoke?: UnknownLastSpoke
  rejectAddRequest?: boolean
}

export interface Config {
  groups?: GroupRule[]
  dryRun?: boolean
  intervalMs?: number
  startupDelayMs?: number
  kickIntervalMs?: number
  rankingTtlMs?: number
  memberPageSize?: number
  maxMemberScan?: number
  scanDeadlineMs?: number
  maxRankingScan?: number
}

export const Config: z<Config> = z.object({
  groups: z.array(z.object({
    conversationId: z.union([z.string(), z.number()]).required()
      .description('平台会话 ID（QQ 群号）或 Telegram 群 chat id（-100…）。'),
    label: z.string().description('仅用于日志的群名，默认取会话标题。'),
    platformSessionId: z.string().description('限定某个平台会话，默认对所有在线会话生效。'),
    maxMembers: z.natural().default(2000)
      .description('达到该人数时开始踢人。与 targetMembers 配成同一数值即把群稳定在该人数。'),
    targetMembers: z.natural().default(1995)
      .description('一轮踢人后要降到的人数，不得大于 maxMembers；两者相等时只踢掉超出阈值的部分。'),
    maxKicksPerRound: z.natural().default(10).description('单轮最多踢出多少人。'),
    protectAdministrators: z.boolean().default(true).description('保护管理员（群主始终受保护）。'),
    unknownLastSpoke: z.union([z.const('oldest'), z.const('newest')]).default('oldest')
      .description('relay 记录中从未发言的成员排序：oldest 视为最久未发言（默认），newest 排在最后。'),
    rejectAddRequest: z.boolean().default(false).description('同时拒绝被踢成员再次加群。'),
  })).default([]),
  dryRun: z.boolean().default(false).description('只记录将要踢出的成员，不真正执行。'),
  intervalMs: z.natural().role('ms').default(5 * 60 * 1000).description('巡检间隔。'),
  startupDelayMs: z.natural().role('ms').default(30 * 1000)
    .description('启动后（以及平台会话上线后）首次巡检的延迟。'),
  kickIntervalMs: z.natural().role('ms').default(1000).description('同一轮内两次踢人之间的间隔。'),
  rankingTtlMs: z.natural().role('ms').default(30 * 60 * 1000).description('“最后发言时间”排行的缓存时长。'),
  memberPageSize: z.natural().min(1).default(500).description('扫描群成员时分页请求的条数。'),
  maxMemberScan: z.natural().min(1).default(5000).description('单次扫描群成员的上限。'),
  scanDeadlineMs: z.natural().role('ms').default(60 * 1000).description('单次扫描群成员的超时时间。'),
  maxRankingScan: z.natural().min(1).default(2_000_000).description('回退扫描消息时的行数上限。'),
})

type ResolvedRule = GroupRule & Required<Pick<
  GroupRule, 'maxMembers' | 'targetMembers' | 'maxKicksPerRound' | 'protectAdministrators' | 'unknownLastSpoke' | 'rejectAddRequest'
>>
type ResolvedConfig = Required<Omit<Config, 'groups'>> & { groups: ResolvedRule[] }

/** 队首候选人在排行快照之后又有新发言时，向后多预留的替补候选人数。 */
const STALE_LOOKAHEAD = 20
const MAX_RANKING_CACHE = 256

export interface GroupAutoKickResult {
  rule: string
  platformSessionId: string
  conversationId: string
  title: string
  total: number
  scanned: number
  partial: boolean
  dryRun: boolean
  planned: KickCandidate[]
  kicked: KickCandidate[]
  /** 在排行快照生成后又有新发言而被跳过的候选人。 */
  skippedStale: KickCandidate[]
  failures: Array<{ userId: string, error: string }>
  skipped?: 'no-session' | 'unresolved' | 'invalid' | 'below-threshold' | 'scan-failed'
  reason: string
}

declare module 'cordis' {
  interface Context {
    groupAutoKick: GroupAutoKickService
  }
}

export class GroupAutoKickService extends Service {
  private readonly _logger: Logger
  private readonly _config: ResolvedConfig
  private readonly _store: MessageStore
  private readonly _rankings: TtlCache<string, Map<string, number>>
  private readonly _unresolved = new Set<string>()
  private _cancelSleep?: () => void
  private _running = false
  private _disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'groupAutoKick')
    this._logger = ctx.logger('group-auto-kick')
    this._config = resolveConfig(config, (msg) => this._logger.error('%s', msg))
    this._store = new MessageStore(ctx.database)
    this._rankings = new TtlCache(this._config.rankingTtlMs, MAX_RANKING_CACHE)
  }

  startTimers(): void {
    let cancelPending: (() => void) | undefined
    const schedule = (reason: string, delayMs: number) => {
      if (cancelPending || this._disposed) return
      cancelPending = this.ctx.timeout(() => {
        cancelPending = undefined
        void this.run(reason).catch((error) => this._logger.error('巡检失败：%s', formatError(error)))
      }, delayMs)
    }
    this.ctx.interval(() => schedule('interval', 0), this._config.intervalMs)
    this.ctx.on('im-platform/session', (event) => {
      if (event === 'activate') schedule('session', this._config.startupDelayMs)
    })
    schedule('startup', this._config.startupDelayMs)
  }

  dispose(): void {
    this._disposed = true
    this._cancelSleep?.()
    this._cancelSleep = undefined
    this._rankings.clear()
    this._unresolved.clear()
  }

  invalidate(): void {
    this._rankings.clear()
    this._unresolved.clear()
  }

  async run(reason = 'manual'): Promise<GroupAutoKickResult[]> {
    if (this._running || this._disposed || !this._config.groups.length) return []
    this._running = true
    const results: GroupAutoKickResult[] = []
    try {
      for (const rule of this._config.groups) {
        if (this._disposed) break
        const bindings = this.ctx.imPlatform.sessions.filter((binding) =>
          !rule.platformSessionId || binding.session.platformSessionId === rule.platformSessionId)
        if (!bindings.length) {
          results.push(emptyResult(rule, reason, { skipped: 'no-session' }))
          continue
        }
        for (const binding of bindings) {
          if (this._disposed) break
          results.push(await this._round(rule, binding, reason))
        }
      }
    } finally {
      this._running = false
    }
    return results
  }

  private async _round(
    rule: ResolvedRule,
    binding: ActivePlatformSession,
    reason: string,
  ): Promise<GroupAutoKickResult> {
    const { platform, session } = binding
    const key = ruleKey(rule)
    const unresolvedKey = `${session.platformSessionId}\0${key}`
    const conversation = await this._resolve(rule, session.platformSessionId)
    if (!conversation) {
      if (!this._unresolved.has(unresolvedKey)) {
        this._unresolved.add(unresolvedKey)
        this._logger.error('未在会话 %s 中找到群 %s，该规则保持等待', session.platformSessionId, key)
      }
      return emptyResult(rule, reason, { skipped: 'unresolved' })
    }
    this._unresolved.delete(unresolvedKey)
    const convId = conversation.platformConversationId
    const title = conversation.title || rule.label || convId
    const dryRun = this._config.dryRun
    const context = { platformSessionId: session.platformSessionId, conversationId: convId, title, dryRun }

    let scan: { members: IMConversationMember<unknown>[], partial: boolean } | undefined
    let total = await this._memberCount(platform, session, convId)
    if (total === undefined) {
      scan = await this._scanMembers(platform, session, convId)
      total = scan.members.length
    }
    if (!(total >= rule.maxMembers)) {
      return emptyResult(rule, reason, { ...context, skipped: 'below-threshold', total })
    }
    scan ??= await this._scanMembers(platform, session, convId)
    if (!scan.members.length) {
      this._logger.error('群 %s 的成员列表为空，跳过本轮', title)
      return emptyResult(rule, reason, { ...context, skipped: 'scan-failed', total })
    }

    const ranking = await this._ranking(session.platformSessionId, convId)
    // 入群视为一次活跃：邀请入群通知的 `sender` 是邀请人，需额外从通知内的 `members` 提取被邀请成员的入群时间。
    const joins = await this._store.latestJoinedByUser(session.platformSessionId, convId)
    const ranked = rankSilentMembers(scan.members, mergeRanking(ranking, joins), {
      selfUserId: session.userId,
      protectAdministrators: rule.protectAdministrators,
      unknownLastSpoke: rule.unknownLastSpoke,
    })
    const planned = planKicks(ranked, {
      total, targetMembers: rule.targetMembers, maxKicksPerRound: rule.maxKicksPerRound,
    })

    this._logger.info(
      '群 %s：共 %d 人（已扫描 %d），阈值 %d，计划踢出 %d 人%s',
      title, total, scan.members.length, rule.maxMembers, planned.length, dryRun ? '（dry-run）' : '',
    )
    const kicked: KickCandidate[] = []
    const skippedStale: KickCandidate[] = []
    const failures: Array<{ userId: string, error: string }> = []
    const { kickIntervalMs } = this._config
    // 排行快照会缓存 `rankingTtlMs`，每次踢人前重新查询该候选人是否有新发言，避免误踢刚回群发言的成员。
    const candidates = dryRun ? planned : ranked.slice(0, Math.min(ranked.length, planned.length + STALE_LOOKAHEAD))
    for (const candidate of candidates) {
      if (this._disposed || (!dryRun && kicked.length >= planned.length)) break
      const label = describeCandidate(candidate)
      const lastSpoke = describeLastSpoke(candidate.lastSpokeAt)
      const spoke = await this._store.spokeSince(session.platformSessionId, convId, candidate.lastSpokeAt, {
        platformId: session.platformId, userId: candidate.userId,
      })
      if (this._disposed) break
      const spokeAt = spoke.get(candidate.userId)
      if (spokeAt !== undefined) {
        skippedStale.push(candidate)
        this._logger.info('跳过 %s：排名快照（%s）之后又有新发言（%s）', label, lastSpoke, describeLastSpoke(spokeAt))
        continue
      }
      if (dryRun) {
        this._logger.info('[dry-run] 将踢出 %s（最后活跃：%s）', label, lastSpoke)
        continue
      }
      try {
        await platform.moderateConversationMember(session, { id: convId }, candidate.userId, {
          type: 'kick', ...(rule.rejectAddRequest ? { rejectAddRequest: true } : {}),
        })
        kicked.push(candidate)
        this._logger.info('已踢出 %s（最后活跃：%s）', label, lastSpoke)
      } catch (error) {
        failures.push({ userId: candidate.userId, error: formatError(error) })
        // 生产环境控制台日志过滤了 `warn`，踢人失败需用 `error` 级别输出。
        this._logger.error('踢出 %s 失败：%s', label, formatError(error))
      }
      if (!this._disposed && kickIntervalMs > 0 && kicked.length < planned.length) await this._sleep(kickIntervalMs)
    }
    if (!dryRun && planned.length) {
      this._logger.info(
        '群 %s：本轮踢出 %d/%d 人%s%s',
        title, kicked.length, planned.length,
        skippedStale.length ? `，跳过 ${skippedStale.length} 人（排行快照后又有活跃）` : '',
        failures.length ? `，${failures.length} 人失败` : '',
      )
    }
    return { rule: key, ...context, total, scanned: scan.members.length, partial: scan.partial, planned, kicked, skippedStale, failures, reason }
  }

  private async _resolve(rule: GroupRule, platformSessionId: string) {
    const key = ruleKey(rule)
    const direct = telegramChannelId(rule.conversationId) === undefined
    const rows = await this.ctx.database.get('mtproto_im_conversation', {
      platformSessionId, kind: 'group', ...(direct ? { platformConversationId: key } : {}),
    }, ['platformConversationId', 'title'])
    return rows.find((row) => conversationIdMatches(rule.conversationId, platformSessionId, row.platformConversationId))
  }

  private async _memberCount(platform: IMPlatform, session: PlatformSession, conversationId: string): Promise<number | undefined> {
    try {
      const page = await platform.getConversationMembers(session, { id: conversationId }, { limit: 1 })
      const total = Number(page.total)
      return Number.isFinite(total) && total >= 0 ? total : undefined
    } catch (error) {
      this._logger.error('读取群 %s 人数失败：%s', conversationId, formatError(error))
      return undefined
    }
  }

  private async _scanMembers(
    platform: IMPlatform,
    session: PlatformSession,
    conversationId: string,
  ): Promise<{ members: IMConversationMember<unknown>[], partial: boolean }> {
    const { memberPageSize, maxMemberScan, scanDeadlineMs } = this._config
    const deadline = Date.now() + scanDeadlineMs
    const members: IMConversationMember<unknown>[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    try {
      for (;;) {
        if (this._disposed) return { members, partial: true }
        const page = await platform.getConversationMembers(session, { id: conversationId }, {
          ...(cursor ? { cursor } : {}),
          limit: Math.max(1, Math.min(memberPageSize, maxMemberScan - members.length)),
        })
        members.push(...page.members)
        const next = page.nextCursor
        if (!next || !page.members.length) return { members, partial: false }
        if (seenCursors.has(next)) {
          this._logger.warn('群 %s 的成员游标未推进，已停止扫描', conversationId)
          return { members, partial: true }
        }
        seenCursors.add(next)
        cursor = next
        if (members.length >= maxMemberScan) {
          this._logger.warn('群 %s 的成员数超过 %d，已停止扫描', conversationId, maxMemberScan)
          return { members, partial: true }
        }
        if (Date.now() > deadline) {
          this._logger.warn('群 %s 的成员扫描超时，已停止扫描', conversationId)
          return { members, partial: true }
        }
      }
    } catch (error) {
      this._logger.error('扫描群 %s 成员失败：%s', conversationId, formatError(error))
      return { members, partial: true }
    }
  }

  private _ranking(sessionId: string, conversationId: string): Promise<Map<string, number>> {
    return this._rankings.getOrLoad(`${sessionId}\0${conversationId}`, () =>
      this._store.lastSpokeBySender(sessionId, conversationId))
  }

  private _sleep(ms: number): Promise<void> {
    if (this._disposed) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        if (this._cancelSleep === cancel) this._cancelSleep = undefined
        resolve()
      }
      const stop = this.ctx.timeout(done, ms)
      const cancel = () => {
        stop()
        done()
      }
      this._cancelSleep = cancel
    })
  }
}

export { GroupAutoKickService as GroupAutoKickRunner }

export function apply(ctx: Context, config: Config = {}): void {
  const logger = ctx.logger('group-auto-kick')
  const resolved = resolveConfig(config, (msg) => logger.error('%s', msg))
  if (!resolved.groups.length) {
    logger.info('未配置任何群，插件保持空闲')
    return
  }
  const service = new GroupAutoKickService(ctx, resolved)
  logger.info('已启用：%s', resolved.groups.map((r) => `${r.label ? `${r.label} ` : ''}${ruleKey(r)}（${r.maxMembers}/${r.targetMembers}）`).join('；'))
  service.startTimers()
  ctx.effect(() => () => service.dispose(), 'group-auto-kick.timers')
}

function resolveConfig(config: Config, onError: (message: string) => void): ResolvedConfig {
  const parsed = Config(config) as ResolvedConfig
  const groups = parsed.groups.filter((rule, index) => {
    const key = ruleKey(rule)
    if (!key) {
      onError(`第 ${index + 1} 条群规则缺少 conversationId，已忽略`)
      return false
    }
    if (rule.targetMembers > rule.maxMembers) {
      onError(`第 ${index + 1} 条群规则 (${key}) 的 targetMembers(${rule.targetMembers}) 不得大于 maxMembers(${rule.maxMembers})，已忽略`)
      return false
    }
    return true
  })
  return { ...parsed, groups }
}

const ruleKey = (rule: GroupRule): string => String(rule.conversationId ?? '').trim()

function mergeRanking(ranking: ReadonlyMap<string, number>, joins: ReadonlyMap<string, number>): Map<string, number> {
  const merged = new Map(ranking)
  for (const [userId, at] of joins) if (at > (merged.get(userId) ?? 0)) merged.set(userId, at)
  return merged
}

const describeCandidate = (c: KickCandidate): string =>
  `${c.name}${c.account ? ` (${c.account})` : ''} [${c.userId}]`

const describeLastSpoke = (at: number): string => (at ? new Date(at * 1000).toISOString() : 'relay 记录中从未发言')

function emptyResult(
  rule: GroupRule,
  reason: string,
  extra: Partial<GroupAutoKickResult> = {},
): GroupAutoKickResult {
  return {
    rule: ruleKey(rule), platformSessionId: '', conversationId: '', title: rule.label ?? ruleKey(rule),
    total: 0, scanned: 0, partial: false, dryRun: false,
    planned: [], kicked: [], skippedStale: [], failures: [], reason, ...extra,
  }
}
