import { afterAll, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import PostgresDriver from '@cordisjs/plugin-database-postgres'
import Timer from '@cordisjs/plugin-timer'
import DatabaseUpdateStore from './index.js'

/**
 * 频道 scope 前缀过滤的 PostgreSQL 回归测试。
 *
 * 生产库使用 en_US.UTF-8 默认排序规则（标点在第一级被忽略）：`'channel:10' < 'channel;'` 为 false，
 * 旧的 `scope >= 'channel:' AND scope < 'channel;'` 区间查询一条记录都匹配不到；SQLite 是二进制排序，
 * 同样的写法正常，所以单测永远发现不了。这里要求一个带 en_US 排序规则的 PostgreSQL（例如官方镜像 /
 * Homebrew 默认 initdb），把 `scope` 列改成该排序规则后用真实的查询验证。
 */
const connection = process.env.CROSSGRAM_POSTGRES_TEST_URL
const suite = connection ? describe : describe.skip

suite('PostgreSQL update store channel scope queries', () => {
  const ctx = new Context()
  const fibers: Array<{ dispose?: () => unknown }> = []

  afterAll(async () => {
    await Promise.all(fibers.reverse().map((fiber) => Promise.resolve(fiber.dispose?.())))
  })

  it('announces every channel scope when the database collation ignores punctuation', async () => {
    const url = new URL(connection!)
    const database = ctx.plugin(Database)
    const driver = ctx.plugin(PostgresDriver, {
      host: url.hostname,
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: url.pathname.slice(1),
      max: 4,
    })
    const timer = ctx.plugin(Timer)
    const storeFiber = ctx.plugin(DatabaseUpdateStore, { retention: 100 })
    fibers.push(database as never, driver as never, timer as never, storeFiber as never)
    let store!: DatabaseUpdateStore
    const consumerFiber = ctx.plugin(Object.assign((consumerCtx: Context) => {
      store = consumerCtx.updateStore as DatabaseUpdateStore
    }, { inject: ['updateStore'] }))
    fibers.push(consumerFiber as never)
    await Promise.all([database, driver, timer])
    await storeFiber.await()
    await consumerFiber.await()
    await expect.poll(() => store).toBeDefined()
    await ctx.database.prepared()

    const pg = (ctx.database as unknown as {
      getDriver?: (table: string) => { postgres?: { unsafe: (query: string) => Promise<Array<Record<string, unknown>>> } }
    }).getDriver?.('mtproto_update_delivery')?.postgres
    expect(pg).toBeDefined()

    // 选一条「标点在第一级被忽略」的排序规则，让旧的区间谓词在这里稳定失效。
    const candidates = await pg!.unsafe(
      `SELECT collname FROM pg_collation WHERE collname IN ('en_US.UTF-8', 'en_US.utf8', 'en-US-x-icu') ORDER BY collname`,
    )
    let collation: string | undefined
    for (const { collname } of candidates) {
      const [probe] = await pg!.unsafe(
        `SELECT ('channel:10' < 'channel;' COLLATE "${String(collname)}") AS range_lt`,
      )
      if (probe.range_lt === false) { collation = String(collname); break }
    }
    expect(collation, '测试库需要带 en_US 排序规则（标点不敏感）').toBeDefined()

    const platformSessionId = 'pg-collation-session'
    const payload = { _: 'updates', updates: [], users: [], chats: [] }
    const cleanup = () => ctx.database.remove('mtproto_update_delivery', { platformSessionId })
    await cleanup()
    await pg!.unsafe(`ALTER TABLE "mtproto_update_delivery" ALTER COLUMN "scope" TYPE varchar(255) COLLATE "${collation!}"`)
    try {
      await store.create({
        eventKey: 'pg-collation-channel', platformSessionId, scope: 'channel:10',
        pts: 2, ptsCount: 1, seq: 1, date: 101, published: true, claimedAt: null, payload: null,
      })
      await store.setPayload('pg-collation-channel', payload)
      await store.create({
        eventKey: 'pg-collation-read', platformSessionId, scope: 'channel:11',
        pts: 2, ptsCount: 0, seq: 2, date: 102, published: true, claimedAt: null, payload: null,
      })
      await store.setPayload('pg-collation-read', payload)

      // 对照：旧实现的区间谓词在这个排序规则下确实匹配不到记录；前缀 LIKE 才能匹配。
      const [rangeProbe] = await pg!.unsafe(
        `SELECT count(*)::int AS matched FROM "mtproto_update_delivery" WHERE "platformSessionId" = '${platformSessionId}' AND "scope" >= 'channel:' AND "scope" < 'channel;'`,
      )
      expect(rangeProbe.matched).toBe(0)

      expect(await store.getChangedChannelScopes(platformSessionId, 0)).toEqual([
        { scope: 'channel:10', pts: 2, firstDeliveryId: expect.any(Number) },
      ])
      expect((await store.getPtslessChannelUpdatesSince(platformSessionId, 0, 10)).map((row) => row.eventKey))
        .toEqual(['pg-collation-read'])
    } finally {
      await cleanup()
      await pg!.unsafe(`ALTER TABLE "mtproto_update_delivery" ALTER COLUMN "scope" TYPE varchar(255) COLLATE "default"`)
    }
  })
})
