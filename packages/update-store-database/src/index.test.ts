import { Context } from 'cordis'
import Database, { type Database as DatabaseService } from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import Timer from '@cordisjs/plugin-timer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DatabaseUpdateStore, { Config } from './index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function delivery(eventKey: string, platformSessionId: string, pts: number, scope = 'account', date = 100 + pts) {
  return {
    eventKey, platformSessionId, scope, pts, ptsCount: 1, seq: pts - 1, date,
    published: false, claimedAt: null, payload: null,
  }
}

async function tempDbPath() {
  const directory = await mkdtemp(join(tmpdir(), 'crossgram-update-store-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'updates.sqlite')
}

async function start(path: string, retention = 2, retentionSeconds?: number) {
  const ctx = new Context()
  const timer = ctx.plugin(Timer)
  const database = ctx.plugin(Database)
  const sqlite = ctx.plugin(SQLiteDriver, { path: pathToFileURL(path).href })
  const storeFiber = ctx.plugin(DatabaseUpdateStore, {
    retention,
    ...(retentionSeconds === undefined ? {} : { retentionSeconds }),
  })
  let store!: DatabaseUpdateStore
  let databaseService!: DatabaseService
  const consumerFiber = ctx.plugin(Object.assign((consumerCtx: Context) => {
    store = consumerCtx.updateStore as DatabaseUpdateStore
    databaseService = consumerCtx.database
  }, { inject: ['updateStore', 'database'] }))
  await Promise.all([timer, database, sqlite])
  await storeFiber.await()
  await consumerFiber.await()
  await expect.poll(() => store).toBeDefined()
  let stopped = false
  const fixture = {
    ctx,
    store,
    storeFiber,
    database: databaseService,
    async stop() {
      if (stopped) return
      stopped = true
      await consumerFiber.dispose()
      await storeFiber.dispose()
      await sqlite.dispose()
      await database.dispose()
      await timer.dispose()
      await ctx.fiber.dispose()
    },
  }
  cleanups.push(() => fixture.stop())
  return fixture
}

async function seedRows(database: DatabaseService, count: number, dateFor = (i: number) => 100 + i) {
  await database.withTransaction(async (tx) => {
    for (let i = 0; i < count; i++) {
      await tx.create('mtproto_update_delivery', delivery(`seed-${i}`, 'a', i + 2, 'account', dateFor(i)))
    }
  })
}

async function countRows(database: DatabaseService, platformSessionId = 'a') {
  return (await database.get('mtproto_update_delivery', { platformSessionId })).length
}

describe('UpdateStore', () => {
  it('validates Config defaults and bounds consistently', () => {
    expect(Config({})).toEqual({ retention: 10_000, retentionSeconds: 259_200 })
    expect(Config({ retention: 0, retentionSeconds: 0 })).toEqual({ retention: 0, retentionSeconds: 0 })
    expect(() => Config({ retention: -1 })).toThrow(/retention/)
    expect(() => Config({ retention: 1.5 })).toThrow(/retention/)
    expect(() => Config({ retention: 1_000_001 })).toThrow(/retention/)
    expect(() => Config({ retentionSeconds: -1 })).toThrow(/retentionSeconds/)
    expect(() => Config({ retentionSeconds: 90 * 24 * 3600 + 1 })).toThrow(/retentionSeconds/)
  })

  it('registers the retention sweep interval via ctx.interval only when retentionSeconds > 0', async () => {
    const enabled = await start(await tempDbPath(), 10, 60)
    expect(enabled.storeFiber.getEffects().some((effect) => effect.label === 'ctx.interval()')).toBe(true)

    const disabled = await start(await tempDbPath(), 10, 0)
    expect(disabled.storeFiber.getEffects().some((effect) => effect.label === 'ctx.interval()')).toBe(false)
  })

  it('persists MessagePack update JSON across restarts and prunes indexed account scopes', async () => {
    const path = await tempDbPath()

    const first = await start(path)
    await first.store.create(delivery('a-1', 'a', 2))
    await first.store.create(delivery('a-channel', 'a', 2, 'channel:10'))
    await first.store.create(delivery('b-1', 'b', 2))
    await first.store.create(delivery('a-2', 'a', 3))
    await first.store.create(delivery('a-3', 'a', 4))
    const payload = {
      _: 'updates', updates: [{ _: 'updateNewMessage', text: 'durable' }], users: [], chats: [],
    }
    await first.store.setPayload('a-2', payload)
    await first.store.markPublished('a-3')
    const [raw] = await first.database.get('mtproto_update_delivery', { eventKey: 'a-2' })
    expect(raw.payload).toBeInstanceOf(ArrayBuffer)
    expect(raw.payload!.byteLength).toBeGreaterThan(0)
    expect(raw.payload!.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(payload)))
    await first.stop()

    const second = await start(path)
    expect(await second.store.get('a-1')).toBeUndefined()
    expect((await second.store.get('a-2'))?.payload).toEqual(payload)
    expect((await second.store.getAfter('a', 'account', 1, 10)).map((row) => row.eventKey))
      .toEqual(['a-2', 'a-3'])
    expect((await second.store.getAfter('a', 'channel:10', 1, 10)).map((row) => row.eventKey))
      .toEqual(['a-channel'])
    expect((await second.store.getPending('a')).map((row) => row.eventKey))
      .toEqual(['a-channel', 'a-2'])
    expect((await second.store.getFirst('a', 'account'))?.eventKey).toBe('a-2')
    expect((await second.store.getFirst('a', 'channel:10'))?.eventKey).toBe('a-channel')
    expect(await second.store.getFirst('a', 'channel:99')).toBeUndefined()

    await second.store.claim('a-3', 1_700_000_000)
    expect(await second.store.get('a-3')).toMatchObject({ claimedAt: 1_700_000_000 })

    await second.store.remove('a-2')
    expect(await second.store.get('a-2')).toBeUndefined()
    expect((await second.store.getAfter('a', 'account', 1, 10)).map((row) => row.eventKey))
      .toEqual(['a-3'])
  })

  it('filters channel scopes with a collation-independent prefix operator', async () => {
    const { store, database } = await start(await tempDbPath(), 100)
    const payload = { _: 'updates', updates: [], users: [], chats: [] }
    await store.create(delivery('ch-msg', 'a', 2, 'channel:10'))
    await store.setPayload('ch-msg', payload)
    await store.create({
      eventKey: 'ch-read', platformSessionId: 'a', scope: 'channel:10',
      pts: 2, ptsCount: 0, seq: 2, date: 102, published: true, claimedAt: null, payload: null,
    })
    await store.setPayload('ch-read', payload)

    const scopeQueries: Array<Record<string, unknown>> = []
    const originalSelect = database.select.bind(database)
    const spy = vi.spyOn(database, 'select').mockImplementation(((table: string, query: Record<string, unknown>) => {
      if (table === 'mtproto_update_delivery' && 'scope' in query) scopeQueries.push(query)
      return (originalSelect as (...args: unknown[]) => unknown)(table, query)
    }) as never)

    expect(await store.getChangedChannelScopes('a', 0)).toMatchObject([{ scope: 'channel:10' }])
    expect((await store.getPtslessChannelUpdatesSince('a', 0, 10)).map((row) => row.eventKey))
      .toEqual(['ch-read'])
    spy.mockRestore()

    expect(scopeQueries).toHaveLength(2)
    for (const query of scopeQueries) {
      // `$gte: 'channel:', $lt: 'channel;'` 这种字节区间依赖数据库默认排序规则：
      // PostgreSQL 生产库是 en_US.UTF-8（标点在第一级被忽略），`'channel:10' < 'channel;'`
      // 为 false，两个查询都会返回空；`$startsWith` 生成 LIKE/GLOB，与排序规则无关。
      expect(query.scope).toEqual({ $startsWith: 'channel:' })
    }
  })

  it('aggregates changed channel scopes using the channel: prefix range and pages the date scan', async () => {
    const { store } = await start(await tempDbPath(), 100)
    const payload = { _: 'updates', updates: [], users: [], chats: [] }
    const withPayload = async (eventKey: string, pts: number, scope: string) => {
      await store.create(delivery(eventKey, 'a', pts, scope))
      await store.setPayload(eventKey, payload)
    }

    await withPayload('account-1', 2, 'account')
    await withPayload('before-colon', 2, 'channel9')
    await withPayload('alpha-1', 2, 'channel:10')
    await withPayload('alpha-2', 3, 'channel:10')
    await withPayload('beta-1', 2, 'channel:11')
    await withPayload('after-colon', 2, 'channel;1')
    // A reservation whose payload is not durable yet is not announced.
    await store.create({ ...delivery('pending', 'a', 4, 'channel:12'), date: 104 })

    expect(await store.getChangedChannelScopes('a', 0)).toEqual([
      { scope: 'channel:10', pts: 3, firstDeliveryId: 3 },
      { scope: 'channel:11', pts: 2, firstDeliveryId: 5 },
    ])
    expect(await store.getChangedChannelScopes('a', 105)).toEqual([])
    expect((await store.getSince('a', 0, 2)).map((row) => row.eventKey))
      .toEqual(['account-1', 'before-colon'])
    expect(await store.getSince('a', 0, 0)).toEqual([])
  })

  it('queries recent pts-less channel updates without scanning or being crowded out by messages', async () => {
    const { store } = await start(await tempDbPath(), 100)
    const payload = { _: 'updates', updates: [], users: [], chats: [] }
    const write = async (eventKey: string, scope: string, pts: number, ptsCount: number, seq: number, date: number) => {
      await store.create({
        eventKey, platformSessionId: 'a', scope, pts, ptsCount, seq, date,
        published: true, claimedAt: null, payload: null,
      })
      await store.setPayload(eventKey, payload)
    }

    await write('acct-ptsless', 'account', 1, 0, 1, 100)
    await write('ch10-read-1', 'channel:10', 2, 0, 2, 100)
    for (let i = 1; i <= 25; i++) {
      await write(`ch20-msg-${i}`, 'channel:20', i + 1, 1, 2 + i, 101)
    }
    await write('ch10-mention-read', 'channel:10', 2, 0, 40, 102)
    await write('ch11-read', 'channel:11', 5, 0, 41, 103)
    await store.create({
      eventKey: 'ch11-pending', platformSessionId: 'a', scope: 'channel:11',
      pts: 5, ptsCount: 0, seq: 42, date: 104, published: false, claimedAt: null, payload: null,
    })

    expect((await store.getPtslessChannelUpdatesSince('a', 100, 10)).map((row) => row.eventKey))
      .toEqual(['ch10-read-1', 'ch10-mention-read', 'ch11-read'])
    expect((await store.getPtslessChannelUpdatesSince('a', 102, 10)).map((row) => row.eventKey))
      .toEqual(['ch10-mention-read', 'ch11-read'])
    expect((await store.getPtslessChannelUpdatesSince('a', 100, 2)).map((row) => row.eventKey))
      .toEqual(['ch10-mention-read', 'ch11-read'])
    expect(await store.getPtslessChannelUpdatesSince('a', 100, 0)).toEqual([])

    await write('acct-pts-msg', 'account', 2, 1, 43, 105)
    await write('acct-ptsless-2', 'account', 2, 0, 44, 105)
    await write('acct-ptsless-3', 'account', 2, 0, 45, 106)
    await store.create({
      eventKey: 'acct-pending', platformSessionId: 'a', scope: 'account',
      pts: 2, ptsCount: 0, seq: 46, date: 107, published: false, claimedAt: null, payload: null,
    })

    expect((await store.getPtslessAccountUpdatesSince('a', 100, 10)).map((row) => row.eventKey))
      .toEqual(['acct-ptsless', 'acct-ptsless-2', 'acct-ptsless-3'])
    expect((await store.getPtslessAccountUpdatesSince('a', 105, 10)).map((row) => row.eventKey))
      .toEqual(['acct-ptsless-2', 'acct-ptsless-3'])
    expect((await store.getPtslessAccountUpdatesSince('a', 100, 2)).map((row) => row.eventKey))
      .toEqual(['acct-ptsless-2', 'acct-ptsless-3'])
    expect(await store.getPtslessAccountUpdatesSince('a', 100, 0)).toEqual([])
  })

  it('drops deliveries past the age cap and keeps the ones inside it', async () => {
    const { store } = await start(await tempDbPath(), 100, 100)
    await store.create(delivery('old', 'a', 2))
    await store.create(delivery('edge', 'a', 3))
    await store.create(delivery('fresh', 'a', 4))

    expect(await store.pruneExpired(203_000)).toBe(1)
    expect(await store.get('old')).toBeUndefined()
    expect(await store.get('edge')).toBeDefined()
    expect(await store.get('fresh')).toBeDefined()
    expect(await store.pruneExpired(203_000)).toBe(0)
    expect(await store.pruneExpired(600_000)).toBe(2)
    expect(await store.get('edge')).toBeUndefined()
    expect(await store.get('fresh')).toBeUndefined()
  })

  it('keeps every delivery when the age cap is disabled and discards all when retention is 0', async () => {
    const { store } = await start(await tempDbPath(), 100, 0)
    await store.create(delivery('old', 'a', 2))
    expect(await store.pruneExpired(600_000)).toBe(0)
    expect(await store.get('old')).toBeDefined()

    const zero = await start(await tempDbPath(), 0, 0)
    await zero.store.create(delivery('discarded', 'a', 2))
    expect(await zero.store.get('discarded')).toBeUndefined()
  })

  it('amortizes the retention trim instead of walking the index on every insert', async () => {
    const retention = 2048
    const { store, database } = await start(await tempDbPath(), retention, 0)
    await seedRows(database, retention - 1)
    await store.create(delivery('at-limit', 'a', retention + 1))
    expect(await countRows(database)).toBe(retention)

    // 512 条余量之内不修剪。
    for (let i = 0; i < 512; i++) {
      await store.create(delivery(`slack-${i}`, 'a', retention + 2 + i))
    }
    expect(await countRows(database)).toBe(retention + 512)

    // 攒满一批后一次裁回正好上限。
    await store.create(delivery('overflow', 'a', retention + 514))
    expect(await countRows(database)).toBe(retention)
  })

  it('invalidates cached scope counts on remove and pruneExpired', async () => {
    const retention = 2048
    const { store, database } = await start(await tempDbPath(), retention, 100)
    await seedRows(database, retention + 511, (i) => (i < 10 ? 10 : 1_000))
    // Seeds `_scopeCounts` to exactly `retention + 512` (2560).
    await store.create(delivery('fill', 'a', retention + 513, 'account', 1_000))
    expect(await countRows(database)).toBe(retention + 512)

    // Removing one row invalidates the cached 2560 so the next insert reaches 2560 without pruning to 2048.
    await store.remove('seed-10')
    await store.create(delivery('after-remove', 'a', retention + 514, 'account', 1_000))
    expect(await countRows(database)).toBe(retention + 512)

    // Expiring 10 old rows invalidates the cached 2560 so the next insert reaches 2551 without pruning.
    expect(await store.pruneExpired(200_000)).toBe(10)
    await store.create(delivery('after-expire', 'a', retention + 515, 'account', 1_000))
    expect(await countRows(database)).toBe(retention + 503)
  })

  it('does not increment cached scope counts when create rolls back', async () => {
    const retention = 2048
    const { store, database } = await start(await tempDbPath(), retention, 0)
    await seedRows(database, retention + 510)
    // Seeds `_scopeCounts` to `retention + 511` (2559).
    await store.create(delivery('seed-last', 'a', retention + 512))
    expect(await countRows(database)).toBe(retention + 511)

    const original = database.withTransaction.bind(database)
    vi.spyOn(database, 'withTransaction').mockImplementationOnce(async (callback) =>
      original(async (tx) => {
        await callback(tx)
        throw new Error('simulated rollback')
      }),
    )
    await expect(store.create(delivery('rolled-back', 'a', retention + 513))).rejects.toThrow('simulated rollback')
    expect(await countRows(database)).toBe(retention + 511)

    // If the failed transaction had bumped `_scopeCounts` to 2560, this insert would prune down to 2048.
    await store.create(delivery('committed', 'a', retention + 514))
    expect(await countRows(database)).toBe(retention + 512)
  })
})
