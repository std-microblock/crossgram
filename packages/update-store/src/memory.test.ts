import { describe, expect, it } from 'vitest'
import { MemoryUpdateStore } from './memory.js'

function delivery(eventKey: string, platformSessionId: string, pts: number, scope = 'account') {
  return {
    eventKey, platformSessionId, scope, pts, ptsCount: 1, seq: pts - 1, date: 100 + pts,
    published: false, claimedAt: null, payload: null,
  }
}

describe('MemoryUpdateStore', () => {
  it('deduplicates, updates rows without mutating prior snapshots, and prunes per scope', async () => {
    const store = new MemoryUpdateStore({ retention: 2 })
    const first = await store.create(delivery('a-1', 'a', 2))
    expect(await store.create({ ...delivery('a-1', 'a', 99), payload: { ignored: true } })).toEqual(first)
    await store.setPayload('a-1', { _: 'updates' })
    expect(first.payload).toBeNull()
    expect((await store.get('a-1'))?.payload).toEqual({ _: 'updates' })

    await store.create(delivery('a-ch', 'a', 2, 'channel:10'))
    await store.create(delivery('b-1', 'b', 2))
    await store.create(delivery('a-2', 'a', 3))
    await store.create(delivery('a-3', 'a', 4))
    await store.markPublished('a-3')
    await store.claim('a-3', 1_700_000_000)

    expect(await store.get('a-1')).toBeUndefined()
    expect((await store.getFirst('a', 'account'))?.eventKey).toBe('a-2')
    expect((await store.getAfter('a', 'account', 1, 10)).map((r) => r.eventKey)).toEqual(['a-2', 'a-3'])
    expect((await store.getPending('a')).map((r) => r.eventKey)).toEqual(['a-ch', 'a-2'])
    expect((await store.get('a-3'))?.claimedAt).toBe(1_700_000_000)

    await store.remove('a-2')
    expect((await store.getAfter('a', 'account', 1, 10)).map((r) => r.eventKey)).toEqual(['a-3'])

    const zero = new MemoryUpdateStore({ retention: 0 })
    await zero.create(delivery('dropped', 'a', 2))
    expect(await zero.get('dropped')).toBeUndefined()
  })

  it('aggregates changed channel scopes and returns recent pts-less channel updates', async () => {
    const store = new MemoryUpdateStore({ retention: 100 })
    const payload = { _: 'updates' }
    await store.create({ ...delivery('acct', 'a', 2), payload })
    await store.create({ ...delivery('ch10-1', 'a', 2, 'channel:10'), payload })
    await store.create({ ...delivery('ch10-2', 'a', 3, 'channel:10'), payload })
    await store.create({ ...delivery('ch11-pending', 'a', 4, 'channel:11') })
    await store.create({ ...delivery('read-1', 'a', 3, 'channel:10'), ptsCount: 0, seq: 10, payload })
    await store.create({ ...delivery('read-2', 'a', 3, 'channel:10'), ptsCount: 0, seq: 11, payload })

    expect(await store.getChangedChannelScopes('a', 0)).toEqual([
      { scope: 'channel:10', pts: 3, firstDeliveryId: 2 },
    ])
    expect((await store.getSince('a', 0, 2)).map((r) => r.eventKey)).toEqual(['acct', 'ch10-1'])
    expect((await store.getPtslessChannelUpdatesSince('a', 0, 1)).map((r) => r.eventKey)).toEqual(['read-2'])
    expect(await store.getPtslessChannelUpdatesSince('a', 0, 0)).toEqual([])
  })
})
