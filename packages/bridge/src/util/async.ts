import type { BareBool } from '@mtproto-relay/mtproto'

function assertPositiveInt(value: number, name: string, allowInfinity = false): void {
  if (allowInfinity && value === Number.POSITIVE_INFINITY) return
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer${allowInfinity ? ' or Infinity' : ''}`)
  }
}

/** Capacity-bounded Map that evicts the oldest entry on overflow; overwrites refresh recency. */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(readonly maxSize: number) {
    assertPositiveInt(maxSize, 'maxSize', true)
    super()
  }

  get limit(): number {
    return this.maxSize
  }

  override set(key: K, value: V): this {
    super.delete(key)
    super.set(key, value)
    while (this.size > this.maxSize) super.delete(this.keys().next().value!)
    return this
  }
}

interface PromiseEntry<V> {
  promise: Promise<V>
  settled: boolean
}

/** Deduplicates recent promises; evicts only settled entries and drops rejected ones. */
export class RecentPromiseCache<K, V> {
  private readonly entries = new Map<K, PromiseEntry<V>>()

  constructor(readonly maxSize: number) {
    assertPositiveInt(maxSize, 'maxSize')
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K): Promise<V> | undefined {
    const entry = this.entries.get(key)
    if (!entry) return
    this.touch(key, entry)
    return entry.promise
  }

  set(key: K, promise: Promise<V>): void {
    const entry: PromiseEntry<V> = { promise, settled: false }
    this.touch(key, entry)
    void promise.then(() => {
      if (this.entries.get(key) !== entry) return
      entry.settled = true
      this.touch(key, entry)
      this.trim()
    }, () => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
    this.trim()
  }

  private touch(key: K, entry: PromiseEntry<V>): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private trim(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxSize) return
      if (entry.settled) this.entries.delete(key)
    }
  }
}

/** Serializes async tasks sharing the same key while allowing distinct keys to run concurrently. */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const result = prev.then(fn)
    const release = () => { if (this.tails.get(key) === tail) this.tails.delete(key) }
    const tail = result.then(release, release)
    this.tails.set(key, tail)
    return result
  }

  async drain(): Promise<void> {
    while (this.tails.size) await Promise.all([...this.tails.values()])
  }
}

/** Coalesces concurrent calls for the same key onto one in-flight promise. */
export class SingleFlight<K, V> {
  private readonly inflight = new Map<K, Promise<V>>()

  get(key: K): Promise<V> | undefined {
    return this.inflight.get(key)
  }

  has(key: K): boolean {
    return this.inflight.has(key)
  }

  run(key: K, fn: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key)
    if (existing) return existing
    let promise: Promise<V>
    try {
      promise = Promise.resolve(fn())
    } catch (error) {
      return Promise.reject(error)
    }
    const tracked = promise.finally(() => {
      if (this.inflight.get(key) === tracked) this.inflight.delete(key)
    })
    this.inflight.set(key, tracked)
    return tracked
  }
}

/** Caps concurrent execution of async tasks. */
export class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly limit: number) {
    assertPositiveInt(limit, 'limit')
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve))
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      this.queue.shift()?.()
    }
  }
}

type TtlEntry<V> =
  | { value: V, expiresAt: number }
  | { promise: Promise<V> }

/** Bounded LRU TTL cache that coalesces `getOrLoad` and never evicts unsettled in-flight entries. */
export class TtlCache<K, V> {
  private readonly entries = new Map<K, TtlEntry<V>>()

  constructor(readonly ttlMs: number, readonly maxSize: number) {
    assertPositiveInt(maxSize, 'maxSize', true)
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K, now = Date.now()): V | undefined {
    const entry = this.entries.get(key)
    if (!entry || 'promise' in entry) return
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      return
    }
    this.touch(key, entry)
    return entry.value
  }

  set(key: K, value: V, now = Date.now()): this {
    this.touch(key, { value, expiresAt: now + this.ttlMs })
    this.trim(now)
    return this
  }

  getOrLoad(key: K, load: () => Promise<V>, now?: number): Promise<V> {
    const current = now ?? Date.now()
    const existing = this.entries.get(key)
    if (existing) {
      if ('promise' in existing) return existing.promise
      if (existing.expiresAt > current) {
        this.touch(key, existing)
        return Promise.resolve(existing.value)
      }
      this.entries.delete(key)
    }
    let promise: Promise<V>
    try {
      promise = Promise.resolve(load())
    } catch (error) {
      return Promise.reject(error)
    }
    const pending: TtlEntry<V> = { promise }
    this.entries.set(key, pending)
    void promise.then((value) => {
      if (this.entries.get(key) !== pending) return
      const settledAt = now ?? Date.now()
      this.touch(key, { value, expiresAt: settledAt + this.ttlMs })
      this.trim(settledAt)
    }, () => {
      if (this.entries.get(key) === pending) this.entries.delete(key)
    })
    this.trim(current)
    return promise
  }

  delete(key: K): boolean {
    return this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  private touch(key: K, entry: TtlEntry<V>): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private trim(now: number): void {
    if (this.entries.size <= this.maxSize) return
    for (const [key, entry] of this.entries) {
      if (!('promise' in entry) && entry.expiresAt <= now) this.entries.delete(key)
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxSize) return
      if (!('promise' in entry)) this.entries.delete(key)
    }
  }
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const limit = Math.max(1, Math.trunc(concurrency))
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await mapper(items[index]!, index)
    }
  }))
  return results
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort?.()
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.()
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function nextBackoffMs(failures: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(0, failures - 1), 30))
}

export function unixNow(): number {
  return Math.floor(Date.now() / 1000)
}

export function profileMs(startedAt: number): number {
  return Math.round(startedAt * 100) / 100
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

export function boolTl(value = true): BareBool {
  return { _: value ? 'boolTrue' : 'boolFalse' }
}
