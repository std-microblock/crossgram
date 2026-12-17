import { abortable } from '@mtproto-relay/bridge'

const PCM_ENCODING = 's16le'
const PCM_SAMPLE_RATE = 48_000
const PCM_CHANNELS = 1
const PCM_DURATION_MS = 20
const PCM_SAMPLES_PER_FRAME = 960
const PCM_BYTES_PER_FRAME = 1_920

/** 单帧 20 ms、48 kHz、单声道 s16le PCM。 */
export const QQ_VOICE_PCM_FORMAT = Object.freeze({
  encoding: PCM_ENCODING,
  sampleRate: PCM_SAMPLE_RATE,
  channels: PCM_CHANNELS,
  durationMs: PCM_DURATION_MS,
  samplesPerFrame: PCM_SAMPLES_PER_FRAME,
  bytesPerFrame: PCM_BYTES_PER_FRAME,
})

export const QQ_VOICE_PCM_QUEUE_CAPACITY = 4
const MAX_SESSION_ID_LENGTH = 128
const MAX_TOKEN_BYTES = 4_096
const DEFAULT_CLOSE_TIMEOUT_MS = 1_000

export interface QQVoicePcmFrame {
  format: typeof QQ_VOICE_PCM_FORMAT
  data: Uint8Array
}

export interface QQVoiceMediaSessionContext {
  callId: string
  leaseId: string
  token: Uint8Array
}

export interface QQVoiceMediaConnectOptions extends QQVoiceMediaSessionContext {
  signal: AbortSignal
}

export interface QQVoiceMediaTransport {
  connect(options: QQVoiceMediaConnectOptions): Promise<QQVoiceMediaConnection>
}

export interface QQVoiceMediaConnection {
  send(frame: QQVoicePcmFrame, options: { signal: AbortSignal }): Promise<void>
  receive(options: { signal: AbortSignal }): AsyncIterable<QQVoicePcmFrame>
  close(): Promise<void>
  destroy(): Promise<void> | void
}

export interface QQVoiceMediaOperationOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface QQVoiceMediaStartOptions extends QQVoiceMediaOperationOptions, QQVoiceMediaSessionContext {}

export interface QQVoiceMediaStats {
  outgoingDroppedFrames: number
  incomingDroppedFrames: number
}

export class QQVoiceMediaTimeoutError extends Error {
  constructor(operation: 'connect' | 'receive' | 'close') {
    super(`QQ voice media ${operation} timed out`)
    this.name = 'QQVoiceMediaTimeoutError'
  }
}

export class QQVoiceMediaClosedError extends Error {
  constructor() {
    super('QQ voice media session is closed')
    this.name = 'QQVoiceMediaClosedError'
  }
}

export class QQVoiceMediaTransportError extends Error {
  constructor() {
    super('QQ voice media transport failed')
    this.name = 'QQVoiceMediaTransportError'
  }
}

interface PendingStart {
  readonly generation: number
  readonly controller: AbortController
  readonly token: Uint8Array
  connect?: Promise<QQVoiceMediaConnection>
  cancelled: boolean
  destroying: boolean
}

/** 有界丢旧异步队列；满队时淘汰最旧元素以避免阻塞实时音频生产端。 */
export class DroppingQueue<T> {
  private readonly values: T[] = []
  private readonly readers: Array<{ resolve(value: T): void, reject(error: unknown): void }> = []
  private error?: unknown

  constructor(
    private readonly capacity: number,
    private readonly options: {
      onDrop?(value: T): void
      ignoreClosed?: boolean
      abortError?(signal: AbortSignal): unknown
    } = {},
  ) {}

  push(value: T): boolean {
    if (this.error) {
      if (this.options.ignoreClosed) return false
      throw this.error
    }
    const reader = this.readers.shift()
    if (reader) {
      reader.resolve(value)
      return false
    }
    const dropped = this.values.length === this.capacity
    if (dropped) {
      const evicted = this.values.shift()!
      this.options.onDrop?.(evicted)
    }
    this.values.push(value)
    return dropped
  }

  next(signal: AbortSignal): Promise<T> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve(value)
    if (this.error) return Promise.reject(this.error)
    const abortReason = () => this.options.abortError ? this.options.abortError(signal) : (signal.reason ?? new QQVoiceMediaClosedError())
    if (signal.aborted) return Promise.reject(abortReason())
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        const index = this.readers.indexOf(entry)
        if (index >= 0) this.readers.splice(index, 1)
        reject(abortReason())
      }
      const entry = {
        resolve: (item: T) => { signal.removeEventListener('abort', abort); resolve(item) },
        reject: (error: unknown) => { signal.removeEventListener('abort', abort); reject(error) },
      }
      signal.addEventListener('abort', abort, { once: true })
      this.readers.push(entry)
    })
  }

  close(error: unknown): void {
    if (this.error) return
    this.error = error
    for (const value of this.values.splice(0)) this.options.onDrop?.(value)
    for (const reader of this.readers.splice(0)) reader.reject(error)
  }
}

/** 双向 PCM 会话；上下行各自最多缓存 4 帧，溢出时丢弃最旧帧。 */
export class QQVoiceMediaSession {
  private readonly controller = new AbortController()
  private readonly outgoing = new DroppingQueue<QQVoicePcmFrame>(QQ_VOICE_PCM_QUEUE_CAPACITY)
  private readonly incoming = new DroppingQueue<QQVoicePcmFrame>(QQ_VOICE_PCM_QUEUE_CAPACITY)
  private readonly loops: Promise<void>[]
  private readonly closedResult = Promise.withResolvers<void>()
  private readonly counts: QQVoiceMediaStats = { outgoingDroppedFrames: 0, incomingDroppedFrames: 0 }
  private closePromise?: Promise<void>
  private terminalizing?: Promise<void>
  private failure?: QQVoiceMediaTransportError

  constructor(private readonly connection: QQVoiceMediaConnection) {
    this.loops = [this.sendLoop(), this.receiveLoop()]
  }

  get closed(): boolean { return this.controller.signal.aborted }
  get stats(): QQVoiceMediaStats { return { ...this.counts } }
  get finished(): Promise<void> { return this.closedResult.promise }

  send(frame: QQVoicePcmFrame, options: Pick<QQVoiceMediaOperationOptions, 'signal'> = {}): void {
    assertPcmFrame(frame)
    if (options.signal?.aborted) throw options.signal.reason ?? new QQVoiceMediaClosedError()
    if (this.controller.signal.aborted) throw this.controller.signal.reason ?? new QQVoiceMediaClosedError()
    if (this.outgoing.push({ format: QQ_VOICE_PCM_FORMAT, data: new Uint8Array(frame.data) })) {
      this.counts.outgoingDroppedFrames++
    }
  }

  receive(options: QQVoiceMediaOperationOptions = {}): Promise<QQVoicePcmFrame> {
    const scope = operationScope(options, this.controller.signal, 'receive')
    return this.incoming.next(scope.signal).finally(scope.dispose)
  }

  close(): Promise<void> { return this.closePromise ??= this.closeImpl() }

  private async sendLoop(): Promise<void> {
    try {
      for (;;) {
        const frame = await this.outgoing.next(this.controller.signal)
        await withAbort(this.connection.send(frame, { signal: this.controller.signal }), this.controller.signal)
      }
    } catch {
      if (!this.controller.signal.aborted) this.fail()
    }
  }

  private async receiveLoop(): Promise<void> {
    try {
      for await (const frame of this.connection.receive({ signal: this.controller.signal })) {
        if (this.controller.signal.aborted) return
        assertPcmFrame(frame)
        if (this.incoming.push({ format: QQ_VOICE_PCM_FORMAT, data: new Uint8Array(frame.data) })) {
          this.counts.incomingDroppedFrames++
        }
      }
      if (!this.controller.signal.aborted) this.fail()
    } catch {
      if (!this.controller.signal.aborted) this.fail()
    }
  }

  private fail(): void {
    this.failure = new QQVoiceMediaTransportError()
    void this.close().catch(() => {})
  }

  private async closeImpl(): Promise<void> {
    const reason = this.failure ?? new QQVoiceMediaClosedError()
    this.controller.abort(reason)
    this.outgoing.close(reason)
    this.incoming.close(reason)
    const terminalizing = this.terminalizing ??= this.terminateConnection()
    await settleAtMost(Promise.allSettled(this.loops), DEFAULT_CLOSE_TIMEOUT_MS)
    const result = await settleAtMost(terminalizing, DEFAULT_CLOSE_TIMEOUT_MS)
    if (result.status === 'timed-out') throw new QQVoiceMediaTimeoutError('close')
    if (result.status === 'rejected') throw result.reason
  }

  private async terminateConnection(): Promise<void> {
    const graceful = Promise.resolve().then(() => this.connection.close())
    void graceful.then(() => this.closedResult.resolve(), () => {})
    const closeResult = await settleAtMost(graceful, DEFAULT_CLOSE_TIMEOUT_MS)
    if (closeResult.status === 'fulfilled') return this.closedResult.resolve()
    const destroy = Promise.resolve().then(() => this.connection.destroy())
    void destroy.then(() => this.closedResult.resolve(), () => {})
    const destroyResult = await settleAtMost(destroy, DEFAULT_CLOSE_TIMEOUT_MS)
    if (destroyResult.status === 'timed-out') throw new QQVoiceMediaTimeoutError('close')
    if (destroyResult.status === 'rejected') throw new QQVoiceMediaTransportError()
    this.closedResult.resolve()
    throw closeResult.status === 'timed-out' ? new QQVoiceMediaTimeoutError('close') : new QQVoiceMediaTransportError()
  }
}

export class QQVoiceMedia {
  private active?: QQVoiceMediaSession
  private starting?: PendingStart
  private closing?: Promise<void>
  private generation = 0

  get session(): QQVoiceMediaSession | undefined { return this.active }

  async start(transport: QQVoiceMediaTransport, options: QQVoiceMediaStartOptions): Promise<QQVoiceMediaSession> {
    if (this.starting || this.active || this.closing) throw new QQVoiceMediaClosedError()
    validateSessionId(options.callId)
    validateSessionId(options.leaseId)
    if (options.timeoutMs !== undefined) validateTimeout(options.timeoutMs, 'connect')
    if (!(options.token instanceof Uint8Array) || options.token.byteLength < 1 || options.token.byteLength > MAX_TOKEN_BYTES) {
      throw new RangeError('QQ voice media token is invalid')
    }
    const token = new Uint8Array(options.token)
    options.token.fill(0)
    const pending: PendingStart = {
      generation: ++this.generation, controller: new AbortController(), token, cancelled: false, destroying: false,
    }
    this.starting = pending
    const scope = operationScope(options, pending.controller.signal, 'connect')
    try {
      pending.connect = Promise.resolve().then(() => transport.connect({
        signal: scope.signal, callId: options.callId, leaseId: options.leaseId, token,
      }))
      void pending.connect.then((connection) => {
        if ((pending.cancelled || this.starting !== pending || pending.generation !== this.generation) && !pending.destroying) {
          pending.destroying = true
          void Promise.resolve().then(() => connection.destroy()).catch(() => {})
        }
      }, () => this.releasePending(pending))
      const connection = await withAbort(pending.connect, scope.signal)
      if (scope.signal.aborted || this.starting !== pending || pending.generation !== this.generation) {
        this.cancelPending(pending)
        throw scope.signal.reason ?? new QQVoiceMediaClosedError()
      }
      const session = new QQVoiceMediaSession(connection)
      this.active = session
      this.releasePending(pending)
      void session.finished.then(() => { if (this.active === session) this.active = undefined })
      return session
    } catch {
      if (scope.signal.aborted) {
        this.cancelPending(pending)
        throw scope.signal.reason ?? new QQVoiceMediaClosedError()
      }
      this.releasePending(pending)
      throw new QQVoiceMediaTransportError()
    } finally {
      token.fill(0)
      scope.dispose()
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    const closing = (async () => {
      if (this.starting) this.cancelPending(this.starting)
      const active = this.active
      this.active = undefined
      await active?.close()
    })()
    this.closing = closing
    void closing.finally(() => { if (this.closing === closing) this.closing = undefined }).catch(() => {})
    return closing
  }

  private releasePending(pending: PendingStart): void {
    if (this.starting === pending) this.starting = undefined
  }

  private cancelPending(pending: PendingStart): void {
    pending.cancelled = true
    pending.token.fill(0)
    pending.controller.abort(new QQVoiceMediaClosedError())
    this.releasePending(pending)
  }
}

function assertPcmFrame(frame: QQVoicePcmFrame): void {
  const f = frame.format
  if (!f || f.encoding !== PCM_ENCODING || f.sampleRate !== PCM_SAMPLE_RATE || f.channels !== PCM_CHANNELS
    || f.durationMs !== PCM_DURATION_MS || f.samplesPerFrame !== PCM_SAMPLES_PER_FRAME || f.bytesPerFrame !== PCM_BYTES_PER_FRAME
    || !(frame.data instanceof Uint8Array) || frame.data.byteLength !== PCM_BYTES_PER_FRAME) {
    throw new Error('QQ voice media requires 48 kHz mono s16le PCM frames of exactly 1,920 bytes')
  }
}

function validateSessionId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_SESSION_ID_LENGTH) {
    throw new RangeError('QQ voice media session context is invalid')
  }
}

function validateTimeout(value: number, operation: 'connect' | 'receive'): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`QQ voice media ${operation} timeout must be non-negative`)
  return Math.trunc(value)
}

function operationScope(options: QQVoiceMediaOperationOptions, parent: AbortSignal | undefined, operation: 'connect' | 'receive') {
  const controller = new AbortController()
  const abort = () => controller.abort(parent?.reason ?? options.signal?.reason ?? new QQVoiceMediaClosedError())
  parent?.addEventListener('abort', abort, { once: true })
  options.signal?.addEventListener('abort', abort, { once: true })
  if (parent?.aborted || options.signal?.aborted) abort()
  const timeout = options.timeoutMs === undefined ? undefined : validateTimeout(options.timeoutMs, operation)
  const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort(new QQVoiceMediaTimeoutError(operation)), timeout)
  timer?.unref()
  return {
    signal: controller.signal,
    dispose() {
      if (timer) clearTimeout(timer)
      parent?.removeEventListener('abort', abort)
      options.signal?.removeEventListener('abort', abort)
    },
  }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return abortable(promise, signal).catch((error) => { throw error ?? new QQVoiceMediaClosedError() })
}

type Settled<T> = { status: 'fulfilled', value: T } | { status: 'rejected', reason: unknown } | { status: 'timed-out' }

async function settleAtMost<T>(promise: Promise<T>, timeoutMs: number): Promise<Settled<T>> {
  let timer!: NodeJS.Timeout
  try {
    return await Promise.race<Settled<T>>([
      promise.then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason })),
      new Promise<Settled<T>>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timed-out' }), timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
