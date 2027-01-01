import { $, type Database } from '@cordisjs/plugin-database'
import type {} from '@cordisjs/plugin-timer'
import { decode, encode } from '@msgpack/msgpack'
import {
  UpdateStore,
  type ChannelScopeUpdate,
  type NewUpdateDelivery,
  type UpdateDelivery,
  type UpdateJson,
} from '@mtproto-relay/update-store'
import { Service, type Context } from 'cordis'
import z from 'schemastery'

type UpdateDeliveryRecord = Omit<UpdateDelivery, 'payload'> & {
  /** MessagePack 编码的 `UpdateJson`；发布者仍在构造更新时为 `null`。 */
  payload: ArrayBuffer | null
}

declare module '@cordisjs/plugin-database' {
  interface Tables {
    mtproto_update_delivery: UpdateDeliveryRecord
  }
}

export interface Config {
  /** 每个账号与 scope 下最多保留的 delivery 条数；`0` 表示不保留。 */
  retention?: number
  /** 单条 delivery 的最大保留秒数；`0` 表示仅按条数清理。 */
  retentionSeconds?: number
}

export type DatabaseUpdateStoreConfig = Config

const DEFAULT_RETENTION = 10_000
const DEFAULT_RETENTION_SECONDS = 3 * 24 * 3600
const RETENTION_SWEEP_INTERVAL_MS = 5 * 60 * 1000
/**
 * 频道 scope 前缀过滤。
 *
 * 不能用 `{ $gte: 'channel:', $lt: 'channel;' }` 这种依赖默认排序规则的字节区间：PostgreSQL 生产库的
 * 默认排序规则是 en_US.UTF-8（标点在第一级被忽略），`'channel:10' < 'channel;'` 判为 false，区间
 * 一条都匹配不到；而 SQLite（二进制排序）下同样写法是正常的，所以本地单测无法发现。`$startsWith`
 * 在 PostgreSQL 上是 `LIKE 'channel:%'`、SQLite 上是 `GLOB 'channel:*'`，都与排序规则无关。
 */
const CHANNEL_SCOPE_FILTER = { $startsWith: 'channel:' } as const

/**
 * 条数上限一次裁掉多少条余量。
 *
 * 修剪要靠 `OFFSET retention` 找到临界 `messageId`，而这条查询的代价与条数成正比
 * （线上 10,000 条 / 6,000+ 次回表 / 约 100 毫秒）。每条插入都修剪一次等于给写入路径
 * 常态加一成数据库负载；按批修剪把它摊到几百条一次。
 */
const PRUNE_BATCH_SLACK = 512

export const Config = z.object({
  retention: z.natural().min(0).max(1_000_000).default(DEFAULT_RETENTION)
    .description('每个 Telegram 账号与更新 scope 下最多保留的 delivery 条数；0 表示不保留。'),
  retentionSeconds: z.natural().min(0).max(90 * 24 * 3600).default(DEFAULT_RETENTION_SECONDS)
    .description('单条 delivery 的最大保留时长（秒）；更旧的会被清理，0 表示仅按条数保留。'),
})

export class DatabaseUpdateStore extends UpdateStore {
  static inject = ['database', 'model', 'timer']
  static Config = Config

  private readonly _database: Database
  private readonly _retention: number
  private readonly _retentionSeconds: number
  /** 每个 scope 已知的条数；`undefined` 表示本进程还没数过或已失效，需要先播种。 */
  private readonly _scopeCounts = new Map<string, number>()
  /** 每次 `remove` / `pruneExpired` 递增，避免并发事务提交后把过期计数写回缓存。 */
  private _invalidateEpoch = 0

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this._database = ctx.database
    const resolved = Config(config)
    this._retention = resolved.retention
    this._retentionSeconds = resolved.retentionSeconds
  }

  [Service.init](): void {
    this.ctx.model.extend('mtproto_update_delivery', {
      messageId: 'unsigned', eventKey: 'text', platformSessionId: 'string', scope: 'string',
      pts: 'unsigned', ptsCount: 'unsigned', seq: 'unsigned', date: 'unsigned', published: 'boolean',
      claimedAt: { type: 'unsigned', nullable: true },
      payload: { type: 'binary', nullable: true },
    }, {
      primary: 'messageId', autoInc: true,
      unique: ['eventKey'],
      indexes: [
        ['platformSessionId', 'scope', 'messageId'],
        ['platformSessionId', 'published', 'seq', 'messageId'],
        ['platformSessionId', 'scope', 'pts', 'messageId'],
        ['platformSessionId', 'date', 'seq', 'messageId'],
        ['platformSessionId', 'ptsCount', 'date', 'seq', 'messageId'],
      ],
    })
    if (this._retentionSeconds) {
      const logger = this.ctx.logger('update-store')
      this.ctx.interval(() => {
        void this.pruneExpired().then((removed) => {
          if (removed) {
            logger.info('清理 %d 条超过 %d 秒的 delivery', removed, this._retentionSeconds)
          }
        }).catch((error) => {
          logger.warn('清理过期 delivery 失败：%s', error instanceof Error ? error.message : error)
        })
      }, RETENTION_SWEEP_INTERVAL_MS)
    }
  }

  get retentionSeconds(): number {
    return this._retentionSeconds
  }

  async get(eventKey: string): Promise<UpdateDelivery | undefined> {
    const [row] = await this._database.get('mtproto_update_delivery', { eventKey })
    return row ? decodeRow(row) : undefined
  }

  async create(delivery: NewUpdateDelivery): Promise<UpdateDelivery> {
    const key = scopeKey(delivery.platformSessionId, delivery.scope)
    const epoch = this._invalidateEpoch
    const knownBefore = this._scopeCounts.get(key)
    let nextCount: number | null | undefined
    const result = await this._database.withTransaction(async (database) => {
      nextCount = undefined
      const [existing] = await database.get('mtproto_update_delivery', { eventKey: delivery.eventKey })
      if (existing) return decodeRow(existing)

      const row = await database.create('mtproto_update_delivery', encodeNewRow(delivery))
      nextCount = await this._trim(database, delivery.platformSessionId, delivery.scope, key)
      return decodeRow(row)
    })
    this._commitScopeCount(key, epoch, knownBefore, nextCount)
    return result
  }

  async markPublished(eventKey: string): Promise<void> {
    await this._database.set('mtproto_update_delivery', { eventKey }, { published: true })
  }

  async claim(eventKey: string, claimedAt: number): Promise<void> {
    await this._database.set('mtproto_update_delivery', { eventKey }, { claimedAt })
  }

  async setPayload(eventKey: string, payload: UpdateJson): Promise<void> {
    await this._database.set('mtproto_update_delivery', { eventKey }, { payload: encodePayload(payload) })
  }

  async remove(eventKey: string): Promise<void> {
    const { removed } = await this._database.remove('mtproto_update_delivery', { eventKey })
    if (removed !== 0) this._invalidateCounts()
  }

  async getPending(platformSessionId: string): Promise<UpdateDelivery[]> {
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId, published: false,
    }).orderBy('seq').orderBy('messageId').execute()
    return rows.map(decodeRow)
  }

  async getAfter(platformSessionId: string, scope: string, pts: number, limit: number): Promise<UpdateDelivery[]> {
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId, scope, pts: { $gt: pts },
    }).orderBy('pts').orderBy('messageId').limit(capLimit(limit)).execute()
    return rows.map(decodeRow)
  }

  /**
   * 该 scope 下保留的最早一条 delivery（`pts` 最小）。
   *
   * 客户端拿它的 `pts - ptsCount` 判断自己有没有掉出保留窗口：早于这个值的 pts 对应更新已经被清理，
   * 服务端无法再连续补齐，只能按契约让客户端重建频道状态。
   */
  async getFirst(platformSessionId: string, scope: string): Promise<UpdateDelivery | undefined> {
    const [row] = await this._database.select('mtproto_update_delivery', {
      platformSessionId, scope,
    }).orderBy('pts').orderBy('messageId').limit(1).execute()
    return row ? decodeRow(row) : undefined
  }

  async getSince(platformSessionId: string, date: number, limit: number): Promise<UpdateDelivery[]> {
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId, date: { $gte: date },
    }).orderBy('seq').orderBy('messageId').limit(capLimit(limit)).execute()
    return rows.map(decodeRow)
  }

  /** 在数据库侧按频道 scope 分组聚合最大 `pts` 与最小 `messageId`，避免旧 `date` 游标解码全量 payload。 */
  async getChangedChannelScopes(
    platformSessionId: string,
    date: number,
  ): Promise<ChannelScopeUpdate[]> {
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId,
      date: { $gte: date },
      ptsCount: { $gt: 0 },
      scope: CHANNEL_SCOPE_FILTER,
      payload: { $exists: true },
    }).groupBy('scope', (row) => ({
      pts: $.max(row.pts),
      firstDeliveryId: $.min(row.messageId),
    })).execute() as unknown as Array<{
      scope: string
      pts: number | string
      firstDeliveryId: number | string
    }>
    return rows
      .map((row) => ({
        scope: row.scope,
        pts: Number(row.pts),
        firstDeliveryId: Number(row.firstDeliveryId),
      }))
      .sort((left, right) => left.firstDeliveryId - right.firstDeliveryId)
  }

  /** 游标 `date` 之后不推进频道 `pts` 的频道级状态更新（如群已读、群提及已读）。 */
  async getPtslessChannelUpdatesSince(
    platformSessionId: string,
    date: number,
    limit: number,
  ): Promise<UpdateDelivery[]> {
    const capped = capLimit(limit)
    if (!capped) return []
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId,
      ptsCount: 0,
      date: { $gte: date },
      scope: CHANNEL_SCOPE_FILTER,
      payload: { $exists: true },
    }).orderBy('seq', 'desc').orderBy('messageId', 'desc').limit(capped).execute()
    return rows.reverse().map(decodeRow)
  }

  /** 游标 `date` 之后不推进账号 `pts` 的账号级状态更新（复用 `(platformSessionId, ptsCount, date, seq, messageId)` 索引）。 */
  async getPtslessAccountUpdatesSince(
    platformSessionId: string,
    date: number,
    limit: number,
  ): Promise<UpdateDelivery[]> {
    const capped = capLimit(limit)
    if (!capped) return []
    const rows = await this._database.select('mtproto_update_delivery', {
      platformSessionId,
      ptsCount: 0,
      date: { $gte: date },
      scope: 'account',
      payload: { $exists: true },
    }).orderBy('seq', 'desc').orderBy('messageId', 'desc').limit(capped).execute()
    return rows.reverse().map(decodeRow)
  }

  async prune(platformSessionId: string, scope: string): Promise<void> {
    const key = scopeKey(platformSessionId, scope)
    const epoch = this._invalidateEpoch
    const knownBefore = this._scopeCounts.get(key)
    let nextCount: number | null = null
    await this._database.withTransaction(async (database) => {
      nextCount = null
      if (!this._retention) {
        await database.remove('mtproto_update_delivery', { platformSessionId, scope })
        return
      }
      await this._pruneTo(database, platformSessionId, scope, this._retention)
      nextCount = await this._countScope(database, platformSessionId, scope)
    })
    this._commitScopeCount(key, epoch, knownBefore, nextCount)
  }

  /** 全表清理超过保留时长的 delivery（弥补单 scope 条数上限无法清理静默频道旧记录的问题）。 */
  async pruneExpired(now = Date.now()): Promise<number> {
    if (!this._retentionSeconds) return 0
    const cutoff = Math.floor(now / 1000) - this._retentionSeconds
    const { removed } = await this._database.remove('mtproto_update_delivery', {
      date: { $lt: cutoff },
    })
    if (removed !== 0) this._invalidateCounts()
    return removed ?? 0
  }

  /**
   * 插入后的条数检查：只在真正超过上限时做一次批量裁剪，并返回事务提交后应写入的计数。
   *
   * 旧实现每条插入都跑一次 `OFFSET retention`。线上这个 scope 常年贴着 10,000 条上限，
   * 那条查询要回表 6,000+ 次、约 100 毫秒（实测），也就是热频道每条消息都给数据库加一百毫秒；
   * 连接池只有 10 条，前台 RPC 于是排队——同一个 `messages.search` 实测从 1 秒级退化到 56~92 秒。
   * 这里改成「超过上限才裁、一次裁掉一批」，把这份代价摊到几百条插入一次。
   */
  private async _trim(
    database: Database,
    platformSessionId: string,
    scope: string,
    key: string,
  ): Promise<number | null> {
    if (!this._retention) {
      await database.remove('mtproto_update_delivery', { platformSessionId, scope })
      return null
    }
    const known = this._scopeCounts.get(key)
    // 播种查询在插入之后执行，已经包含刚写进去的这一条。
    const count = known === undefined
      ? await this._countScope(database, platformSessionId, scope)
      : known + 1
    // 小上限（测试或小规模部署）保持「一条不多」的严格语义，只有大上限才留批量余量。
    const slack = this._retention >= 4 * PRUNE_BATCH_SLACK ? PRUNE_BATCH_SLACK : 0
    // 留出余量再裁，裁回正好上限：保留窗口任何时候都不会低于 `retention`，
    // 否则客户端刚好落在被裁掉那一段时会收到多余的「频道重建」（difference reset）。
    if (count <= this._retention + slack) return count
    await this._pruneTo(database, platformSessionId, scope, this._retention)
    return this._retention
  }

  /** 只保留最新的 `keep` 条：一次索引偏移取到临界 `messageId`，再一条 DELETE 清掉更早的。 */
  private async _pruneTo(
    database: Database,
    platformSessionId: string,
    scope: string,
    keep: number,
  ): Promise<void> {
    const [oldestOverflow] = await database.select('mtproto_update_delivery', {
      platformSessionId, scope,
    }).orderBy('messageId', 'desc').offset(keep).limit(1).execute(['messageId'])
    if (!oldestOverflow) return
    await database.remove('mtproto_update_delivery', {
      platformSessionId, scope, messageId: { $lte: oldestOverflow.messageId },
    })
  }

  /** 播种内存计数：只读索引，不碰 payload。 */
  private async _countScope(database: Database, platformSessionId: string, scope: string): Promise<number> {
    return await database.eval('mtproto_update_delivery', (row) => $.count(row.messageId), {
      platformSessionId, scope,
    }) as number
  }

  private _invalidateCounts(): void {
    this._scopeCounts.clear()
    this._invalidateEpoch++
  }

  private _commitScopeCount(
    key: string,
    epoch: number,
    knownBefore: number | undefined,
    nextCount: number | null | undefined,
  ): void {
    if (nextCount === undefined) return
    if (nextCount === null || this._invalidateEpoch !== epoch || this._scopeCounts.get(key) !== knownBefore) {
      this._scopeCounts.delete(key)
    } else {
      this._scopeCounts.set(key, nextCount)
    }
  }
}

function scopeKey(platformSessionId: string, scope: string): string {
  return `${platformSessionId}\u0000${scope}`
}

function capLimit(limit: number): number {
  return Math.max(0, Math.trunc(limit))
}

function encodeNewRow(delivery: NewUpdateDelivery): Omit<UpdateDeliveryRecord, 'messageId'> {
  return {
    ...delivery,
    payload: delivery.payload === null ? null : encodePayload(delivery.payload),
  }
}

function decodeRow(row: UpdateDeliveryRecord): UpdateDelivery {
  return {
    ...row,
    payload: row.payload === null ? null : decodePayload(row.payload),
  }
}

function encodePayload(payload: UpdateJson): ArrayBuffer {
  const bytes = encode(payload)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function decodePayload(payload: ArrayBuffer): UpdateJson {
  return decode(new Uint8Array(payload)) as UpdateJson
}

export default DatabaseUpdateStore
