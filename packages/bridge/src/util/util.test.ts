import { createHash } from 'node:crypto'
import Long from 'long'
import { describe, expect, it, vi } from 'vitest'
import {
  KeyedQueue, Semaphore, SingleFlight, TtlCache,
  abortable, boolTl, clampInt, mapConcurrent, nextBackoffMs, profileMs, unixNow,
} from './async.js'
import {
  bytesToHex, concatBytes, exactArrayBuffer, hexToBytes,
  readCappedBody, readMediaSource, readStreamRange, sameBytes, streamResponseSlice,
} from './bytes.js'
import { decodeFileRef, encodeFileRef, peerTlSeed, sha256LongPair, stableId } from './ids.js'
import {
  clampLimit, formatBytes, formatError, isPlainObject, jsonContains, jsonEquals,
  normalizeTelegramUsername, pageStart, paginate, sanitizePostgresJson, slicePage,
  toUnixSeconds, userDisplayName,
} from './json.js'
import {
  assertPublicUrl, decodeHtmlEntities, fetchPublic, isDirectIceHost,
  isHttpUrl, isPrivateAddress, isPublicAddress, normalizeHttpUrl, resolvePublicAddresses,
} from './net.js'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const publicLookup = async () => [{ address: '8.8.8.8', family: 4 }]

describe('util/async', () => {
  it('TtlCache expires entries, coalesces getOrLoad, and never evicts unsettled in-flight entries', async () => {
    const cache = new TtlCache<string, number>(100, 1)
    let resolvePending!: (value: number) => void
    const pending = new Promise<number>((resolve) => { resolvePending = resolve })
    const load = vi.fn(() => pending)

    const p1 = cache.getOrLoad('a', load, 1_000)
    const p2 = cache.getOrLoad('a', load, 1_010)
    expect(p1).toBe(p2)
    expect(load).toHaveBeenCalledTimes(1)

    cache.set('b', 2, 1_020)
    expect(cache.get('b', 1_020)).toBeUndefined()
    expect(cache.getOrLoad('a', load, 1_030)).toBe(p1)

    resolvePending(1)
    await expect(p1).resolves.toBe(1)
    expect(cache.get('a', 1_099)).toBe(1)
    expect(cache.get('a', 1_100)).toBeUndefined()

    const fail = cache.getOrLoad('err', () => Promise.reject(new Error('boom')), 2_000)
    await expect(fail).rejects.toThrow('boom')
    expect(cache.get('err', 2_000)).toBeUndefined()

    let resolveCleared!: (value: number) => void
    const stale = cache.getOrLoad('c', () => new Promise((resolve) => { resolveCleared = resolve }), 3_000)
    cache.clear()
    resolveCleared(9)
    await expect(stale).resolves.toBe(9)
    expect(cache.get('c', 3_000)).toBeUndefined()
  })

  it('KeyedQueue serializes per key, runs distinct keys concurrently, and drains', async () => {
    const queue = new KeyedQueue()
    const order: string[] = []
    const a1 = queue.run('a', async () => { order.push('a1:start'); await tick(); order.push('a1:end'); return 1 })
    const a2 = queue.run('a', async () => { order.push('a2'); throw new Error('fail') })
    const a3 = queue.run('a', async () => { order.push('a3'); return 3 })
    const b1 = queue.run('b', async () => { order.push('b1') })

    await expect(a1).resolves.toBe(1)
    await expect(a2).rejects.toThrow('fail')
    await expect(a3).resolves.toBe(3)
    await b1
    await queue.drain()

    expect(order.indexOf('a1:end')).toBeLessThan(order.indexOf('a2'))
    expect(order.indexOf('a2')).toBeLessThan(order.indexOf('a3'))
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('a1:end'))
  })

  it('SingleFlight deduplicates concurrent calls and clears after settlement', async () => {
    const sf = new SingleFlight<string, number>()
    let resolve!: (value: number) => void
    const fn = vi.fn(() => new Promise<number>((r) => { resolve = r }))
    const p1 = sf.run('k', fn)
    const p2 = sf.run('k', fn)
    expect(p1).toBe(p2)
    expect(sf.has('k')).toBe(true)
    expect(sf.get('k')).toBe(p1)
    resolve(42)
    await expect(p1).resolves.toBe(42)
    expect(sf.has('k')).toBe(false)
    await expect(sf.run('sync', () => { throw new Error('sync') })).rejects.toThrow('sync')
  })

  it('Semaphore, mapConcurrent, abortable, and scalar helpers behave as specified', async () => {
    const sem = new Semaphore(2)
    let active = 0
    let peak = 0
    const out = await mapConcurrent([1, 2, 3, 4], 4, (n) => sem.run(async () => {
      peak = Math.max(peak, ++active)
      await tick()
      active--
      return n * 10
    }))
    expect(out).toEqual([10, 20, 30, 40])
    expect(peak).toBe(2)

    const ac = new AbortController()
    const onAbort = vi.fn()
    const waiting = abortable(new Promise<void>(() => {}), ac.signal, onAbort)
    ac.abort(new Error('stop'))
    await expect(waiting).rejects.toThrow('stop')
    expect(onAbort).toHaveBeenCalledTimes(1)

    expect(nextBackoffMs(1, 100, 500)).toBe(100)
    expect(nextBackoffMs(3, 100, 500)).toBe(400)
    expect(nextBackoffMs(5, 100, 500)).toBe(500)
    expect(profileMs(12.3456)).toBe(12.35)
    expect(clampInt(undefined, 10, 0, 20)).toBe(10)
    expect(clampInt(99.9, 10, 0, 20)).toBe(20)
    expect(unixNow()).toBeGreaterThan(1_700_000_000)
    expect(boolTl(true)).toEqual({ _: 'boolTrue' })
    expect(boolTl(false)).toEqual({ _: 'boolFalse' })
  })
})

describe('util/bytes', () => {
  it('streamResponseSlice handles limit=0, 200 vs 206, chunkSize, progress, and cancels on early exit', async () => {
    const cancelZero = vi.fn(async () => {})
    const resZero = new Response(new ReadableStream({ cancel: cancelZero }))
    const empty: Uint8Array[] = []
    for await (const chunk of streamResponseSlice(resZero, { limit: 0 })) empty.push(chunk)
    expect(empty).toEqual([])
    expect(cancelZero).toHaveBeenCalledTimes(1)

    const progress: number[] = []
    const chunks200: Uint8Array[] = []
    const res200 = new Response(Uint8Array.of(0, 1, 2, 3, 4, 5, 6), { status: 200 })
    for await (const chunk of streamResponseSlice(res200, {
      offset: 2, limit: 3, onProgress: (p) => { progress.push(p.transferredBytes) },
    }, { chunkSize: 2 })) chunks200.push(chunk)
    expect(chunks200).toEqual([Uint8Array.of(2, 3), Uint8Array.of(4)])
    expect(progress).toEqual([2, 3])

    const res206 = new Response(Uint8Array.of(2, 3, 4, 5), { status: 206 })
    const out206 = await readStreamRange(streamResponseSlice(res206, { offset: 2, limit: 2 }), 0, 10)
    expect(out206).toEqual(Uint8Array.of(2, 3))

    const cancelEarly = vi.fn(async () => {})
    const infinite = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)) },
      cancel: cancelEarly,
    })
    for await (const chunk of streamResponseSlice(new Response(infinite), { limit: 100 })) {
      expect(chunk).toEqual(Uint8Array.of(1, 2, 3))
      break
    }
    expect(cancelEarly).toHaveBeenCalledTimes(1)
  })

  it('readCappedBody, readMediaSource, and byte helpers work cleanly', async () => {
    const cancel = vi.fn(async () => {})
    const big = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(10)) },
      cancel,
    })
    await expect(readCappedBody(new Response(big), 5)).rejects.toThrow(/size limit/)
    expect(cancel).toHaveBeenCalledTimes(1)

    const seen: unknown[] = []
    const data = await readMediaSource({
      size: 4,
      async *stream() { yield Uint8Array.of(1, 2); yield Uint8Array.of(3, 4) },
    }, 2, { onProgress: (p) => { seen.push(p) } })
    expect(data).toEqual(Uint8Array.of(1, 2, 3, 4))
    expect(seen).toEqual([
      { phase: 'upload', mediaIndex: 2, transferredBytes: 2, totalBytes: 4 },
      { phase: 'upload', mediaIndex: 2, transferredBytes: 4, totalBytes: 4 },
    ])

    const view = Uint8Array.of(9, 0xab, 0xcd, 9).subarray(1, 3)
    expect(bytesToHex(view)).toBe('abcd')
    expect(hexToBytes('abcd')).toEqual(Uint8Array.of(0xab, 0xcd))
    expect(sameBytes(view, Uint8Array.of(0xab, 0xcd))).toBe(true)
    expect(exactArrayBuffer(view).byteLength).toBe(2)
    expect(concatBytes([Uint8Array.of(1), Uint8Array.of(2, 3)])).toEqual(Uint8Array.of(1, 2, 3))
  })
})

describe('util/ids', () => {
  it('matches stableId, peerTlSeed, sha256LongPair, and fileRef encoding', () => {
    expect(peerTlSeed('s1', 'c1')).toBe('peer:s1:c1')
    const id = stableId('peer:s1:c1')
    expect(id).toBeGreaterThanOrEqual(1)
    expect(id).toBeLessThanOrEqual(0x7ffffffe)
    expect(stableId('peer:s1:c1')).toBe(id)

    const input = 'https://images.example.com/card.webp'
    const digest = createHash('sha256').update(input).digest('hex')
    expect(sha256LongPair(input)).toEqual({
      id: Long.fromString(BigInt(`0x${digest.slice(0, 15)}`).toString()),
      accessHash: Long.fromString(BigInt(`0x${digest.slice(15, 30)}`).toString()),
    })

    const ref = encodeFileRef('bridge-media', '42')
    expect(encodeFileRef('bridge-media:', '42')).toEqual(ref)
    expect(decodeFileRef(ref, 'bridge-media')).toBe('42')
    expect(decodeFileRef(ref, 'bridge-media:')).toBe('42')
    expect(decodeFileRef(ref, 'bridge-other')).toBeUndefined()
    expect(decodeFileRef(Uint8Array.of(0xff, 0xfe), 'bridge-media')).toBeUndefined()
  })
})

describe('util/net', () => {
  it('classifies public/private CIDRs and direct ICE hosts accurately', () => {
    for (const ip of [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1',
      '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
      '::', '::1', '::ffff:127.0.0.1', '64:ff9b::1', '64:ff9b:1::1', '100::1',
      '2001:db8::1', '2002::1', '3fff::1', 'fc00::1', 'fe80::1', 'ff02::1', 'not-an-ip',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true)
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    expect(isPublicAddress('93.184.216.34')).toBe(true)
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true)

    expect(isDirectIceHost('localhost')).toBe(true)
    expect(isDirectIceHost('192.168.1.5')).toBe(true)
    expect(isDirectIceHost('::ffff:10.0.0.2')).toBe(true)
    expect(isDirectIceHost('fc00::1')).toBe(true)
    expect(isDirectIceHost('169.254.1.1')).toBe(false)
    expect(isDirectIceHost('8.8.8.8')).toBe(false)
    expect(isDirectIceHost(undefined)).toBe(false)
  })

  it('validates URLs, DNS responses, and cancels redirect bodies in fetchPublic', async () => {
    expect(isHttpUrl('https://example.com')).toBe(true)
    expect(isHttpUrl('ftp://example.com')).toBe(false)
    expect(normalizeHttpUrl(' https://example.com ', 'Proxy')).toBe('https://example.com/')
    expect(() => normalizeHttpUrl('socks5://127.0.0.1:1080', 'Matrix proxy'))
      .toThrow('Matrix proxy must use http:// or https://: socks5:')

    await expect(resolvePublicAddresses('app.home.arpa', publicLookup)).rejects.toThrow()
    await expect(resolvePublicAddresses('mixed.example', async () => [
      { address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 },
    ])).rejects.toThrow(/public/)
    await expect(assertPublicUrl('https://ok.example/path', publicLookup)).resolves.toBeInstanceOf(URL)

    const cancel = vi.fn(async () => {})
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), {
        status: 302, headers: { location: 'https://final.example/ok' },
      }))
      .mockResolvedValueOnce(new Response('done'))
    const { response, url } = await fetchPublic('https://start.example/', { fetch: fetchMock, lookup: publicLookup })
    expect(url.href).toBe('https://final.example/ok')
    expect(await response.text()).toBe('done')
    expect(cancel).toHaveBeenCalledTimes(1)

    const loopFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: '/next' } }))
    await expect(fetchPublic('https://loop.example/', {
      fetch: loopFetch, lookup: publicLookup, maxRedirects: 1,
    })).rejects.toThrow(/redirects/)

    expect(decodeHtmlEntities('A &amp; &lt;B&gt; &#39;C&#x21;&apos;')).toBe('A & <B> \'C!\'')
  })
})

describe('util/json', () => {
  it('sanitizePostgresJson replaces NUL and lone surrogates while keeping clean references and emoji', () => {
    const clean = { text: 'hello 😀', list: [{ ok: true }], num: 1 }
    expect(sanitizePostgresJson(clean)).toBe(clean)

    const dirty = { text: 'a\u0000b\uD800c\uDFFF😀', clean: { x: 1 }, 'k\u0000': 'v' }
    const fixed = sanitizePostgresJson(dirty)
    expect(fixed).not.toBe(dirty)
    expect(fixed.clean).toBe(dirty.clean)
    expect(fixed.text).toBe('a.b.c.😀')
    expect(fixed.text.length).toBe(dirty.text.length)
    expect((fixed as Record<string, unknown>)['k.']).toBe('v')
    expect('k\u0000' in fixed).toBe(false)
  })

  it('jsonEquals/jsonContains ignore prototype keys and run structurally', () => {
    expect(jsonEquals({}, { toString: 'x' })).toBe(false)
    expect(jsonContains({}, { toString: 'x' })).toBe(false)
    expect(jsonEquals({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(jsonContains({ a: 1, extra: 2 }, { a: 1, missing: undefined })).toBe(true)
    expect(jsonContains({ a: 1 }, { a: null })).toBe(false)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject(new Date())).toBe(false)
  })

  it('slicePage, paginate, and formatting helpers work as expected', async () => {
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }))
    expect(slicePage(items, (x) => x.id, { limit: 2 })).toEqual({
      items: [{ id: 'a' }, { id: 'b' }], nextCursor: '2', total: 5,
    })
    expect(slicePage(items, (x) => x.id, { afterId: 'b', limit: 2 })).toEqual({
      items: [{ id: 'c' }, { id: 'd' }], nextCursor: '4', total: 5,
    })
    expect(slicePage(items, (x) => x.id, { cursor: '4', limit: 2 })).toEqual({
      items: [{ id: 'e' }], nextCursor: undefined, total: 5,
    })
    expect(() => pageStart(items, (x) => x.id, { cursor: '-1' })).toThrow(/cursor/)
    expect(clampLimit(undefined, 50, 200, 1)).toBe(50)

    const visited: string[][] = []
    await paginate(
      async (cursor) => cursor === 'p2' ? { items: ['b'], nextCursor: 'p2' } : { items: ['a'], nextCursor: 'p2' },
      (page) => { visited.push(page.items) },
    )
    expect(visited).toEqual([['a'], ['b']])

    expect(toUnixSeconds(1_700_000_000_000)).toBe(1_700_000_000)
    expect(toUnixSeconds('2026-01-01T00:00:00Z')).toBe(1_767_225_600)
    expect(toUnixSeconds('bad', 7)).toBe(7)
    expect(formatError(new Error('oops'))).toBe('oops')
    expect(formatError(new Error('oops'), true)).toContain('Error: oops')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KiB')
    expect(userDisplayName({ firstName: 'Ada', lastName: 'Lovelace', id: '1' })).toBe('Ada Lovelace')
    expect(userDisplayName({ username: 'ada', id: '1' })).toBe('ada')
    expect(userDisplayName({ id: '1' })).toBe('1')
    expect(normalizeTelegramUsername(' @Alice_01 ')).toBe('alice_01')
    expect(normalizeTelegramUsername('ab')).toBeUndefined()
  })
})
