import { hex } from '@fuman/utils'
import type Long from 'long'

const MAX_SHARED_COMPLETED_MESSAGE_IDS = 16_384
const MAX_RPC_REPLAY_ENTRIES = 4_096
const MAX_RPC_REPLAY_BYTES = 32 * 1024 * 1024
const RPC_REPLAY_TTL_MS = 2 * 60 * 1_000
const MAX_SHARED_RPC_INFLIGHT = 512
const MAX_SHARED_RPC_INFLIGHT_PER_AUTH_KEY = 64

export interface RpcReply {
  reqMsgId: Long
  body: Uint8Array
  method?: string
  resultKind: string
  errorCode?: number
  errorMessage?: string
}

interface RpcReplayEntry {
  promise: Promise<RpcReply>
  completedAt: number | null
  bytes: number
}

export class RpcReplayLimitError extends Error {
  constructor() {
    super('shared RPC replay registry is at capacity')
  }
}

export class RpcConnectionClosedError extends Error {
  constructor() {
    super('MTProto connection closed while RPC was queued')
  }
}

export function rememberBounded(set: Set<string>, key: string, maxSize: number): void {
  set.delete(key)
  set.add(key)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * 跨共享同一永久 auth key 的多条连接追踪 `invokeAfterMsg` 依赖与 RPC 重放缓存
 *（客户端可能在重连后通过新连接重发先前的请求）。
 */
export class RpcDependencyRegistry {
  private readonly _processing = new Map<string, Promise<void>>()
  private readonly _completed = new Set<string>()
  private readonly _replays = new Map<string, RpcReplayEntry>()
  private readonly _inFlightByAuth = new Map<string, number>()
  private readonly _startedAtSeconds = Math.floor(Date.now() / 1000)
  private _nextReplayExpiry = Infinity
  private _replayBytes = 0
  private _inFlight = 0
  private _generation = 0

  register(authKeyId: Uint8Array, msgId: Long, processing: Promise<void>): void {
    this._processing.set(this._key(authKeyId, msgId), processing)
  }

  complete(authKeyId: Uint8Array, msgId: Long, processing: Promise<void>): void {
    const key = this._key(authKeyId, msgId)
    if (this._processing.get(key) === processing) this._processing.delete(key)
    rememberBounded(this._completed, key, MAX_SHARED_COMPLETED_MESSAGE_IDS)
  }

  processing(authKeyId: Uint8Array, msgId: Long): Promise<void> | undefined {
    return this._processing.get(this._key(authKeyId, msgId))
  }

  completed(authKeyId: Uint8Array, msgId: Long): boolean {
    if (this._completed.has(this._key(authKeyId, msgId))) return true
    // 进程启动前生成的 msgId 不可能仍在执行，直接视为已完成以放行客户端跨重启重发的 invokeAfterMsg 请求
    return (msgId.high >>> 0) < this._startedAtSeconds
  }

  clear(): void {
    this._generation += 1
    this._processing.clear()
    this._completed.clear()
    this._replays.clear()
    this._inFlightByAuth.clear()
    this._nextReplayExpiry = Infinity
    this._replayBytes = 0
    this._inFlight = 0
  }

  /** 合并断线重连后的重复 RPC 请求，并短期缓存序列化后的响应体 */
  execute(
    authKeyId: Uint8Array,
    msgId: Long,
    requestFingerprint: string,
    execute: () => Promise<RpcReply>,
  ): Promise<RpcReply> {
    const now = Date.now()
    this.prune(now)
    const authScope = hex.encode(authKeyId)
    const key = `${authScope}:${msgId.toString()}:${requestFingerprint}`
    const existing = this._replays.get(key)
    if (existing) {
      if (existing.completedAt !== null) {
        this._replays.delete(key)
        this._replays.set(key, existing)
      }
      return existing.promise
    }

    if (
      this._inFlight >= MAX_SHARED_RPC_INFLIGHT
      || (this._inFlightByAuth.get(authScope) ?? 0) >= MAX_SHARED_RPC_INFLIGHT_PER_AUTH_KEY
    ) {
      throw new RpcReplayLimitError()
    }

    this._inFlight += 1
    const generation = this._generation
    this._inFlightByAuth.set(authScope, (this._inFlightByAuth.get(authScope) ?? 0) + 1)
    const promise = (async () => execute())()
    const entry: RpcReplayEntry = { completedAt: null, bytes: 0, promise }
    this._replays.set(key, entry)

    void promise.then((reply) => {
      if (generation !== this._generation) return
      entry.completedAt = Date.now()
      this._nextReplayExpiry = Math.min(this._nextReplayExpiry, entry.completedAt + RPC_REPLAY_TTL_MS + 1)
      entry.bytes = reply.body.byteLength
      this._replayBytes += entry.bytes
      this._replays.delete(key)
      this._replays.set(key, entry)
      this.prune(entry.completedAt)
    }, () => {
      if (generation !== this._generation) return
      this._deleteReplay(key, entry)
    }).finally(() => {
      if (generation !== this._generation) return
      this._inFlight -= 1
      const remaining = (this._inFlightByAuth.get(authScope) ?? 1) - 1
      if (remaining > 0) this._inFlightByAuth.set(authScope, remaining)
      else this._inFlightByAuth.delete(authScope)
    })
    return promise
  }

  /** 存在运行中 RPC 的 auth key 集合（含已断开的连接） */
  get inFlightAuthKeyIds(): Iterable<string> {
    return this._inFlightByAuth.keys()
  }

  prune(now = Date.now()): void {
    // 缓存命中会重排 Map 顺序，不能假设遍历顺序即过期顺序；通过 _nextReplayExpiry 避免每次 RPC 全表扫描
    if (now < this._nextReplayExpiry
      && this._replays.size <= MAX_RPC_REPLAY_ENTRIES
      && this._replayBytes <= MAX_RPC_REPLAY_BYTES) return
    this._nextReplayExpiry = Infinity
    for (const [key, entry] of this._replays) {
      if (entry.completedAt === null) continue
      if (
        now - entry.completedAt <= RPC_REPLAY_TTL_MS
        && this._replays.size <= MAX_RPC_REPLAY_ENTRIES
        && this._replayBytes <= MAX_RPC_REPLAY_BYTES
      ) {
        this._nextReplayExpiry = Math.min(this._nextReplayExpiry, entry.completedAt + RPC_REPLAY_TTL_MS + 1)
        continue
      }
      this._deleteReplay(key, entry)
    }
  }

  private _deleteReplay(key: string, entry: RpcReplayEntry): void {
    if (this._replays.get(key) !== entry) return
    this._replays.delete(key)
    if (entry.completedAt !== null) this._replayBytes -= entry.bytes
  }

  private _key(authKeyId: Uint8Array, msgId: Long): string {
    return `${hex.encode(authKeyId)}:${msgId.toString()}`
  }
}
