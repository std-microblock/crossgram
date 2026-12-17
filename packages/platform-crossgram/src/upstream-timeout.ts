import { abortable, concatBytes } from '@mtproto-relay/bridge'

export const QQNT_BRIDGE_REQUEST_TIMEOUT_MS = 20_000
export const QQNT_NATIVE_MEDIA_CONNECT_TIMEOUT_MS = 15_000
export const QQNT_NATIVE_MEDIA_BODY_STALL_TIMEOUT_MS = 20_000
export const QQNT_LONG_BRIDGE_REQUEST_TIMEOUT_MS = 120_000

const UTF8_DECODER = new TextDecoder()

export interface QQNTClientTimeouts {
  bridgeMs: number
  connectMs: number
  bodyStallMs: number
  longBridgeMs: number
}

export const DEFAULT_QQNT_CLIENT_TIMEOUTS: QQNTClientTimeouts = {
  bridgeMs: QQNT_BRIDGE_REQUEST_TIMEOUT_MS,
  connectMs: QQNT_NATIVE_MEDIA_CONNECT_TIMEOUT_MS,
  bodyStallMs: QQNT_NATIVE_MEDIA_BODY_STALL_TIMEOUT_MS,
  longBridgeMs: QQNT_LONG_BRIDGE_REQUEST_TIMEOUT_MS,
}

export type QQNTUpstreamTimeoutKind = 'bridge' | 'connect' | 'body-stall'

export class QQNTUpstreamTimeoutError extends Error {
  constructor(readonly kind: QQNTUpstreamTimeoutKind, readonly timeoutMs: number) {
    super(
      kind === 'bridge'
        ? `QQNT bridge request timed out after ${timeoutMs}ms`
        : kind === 'connect'
          ? `QQNT native media request timed out after ${timeoutMs}ms`
          : `QQNT native media body stalled for ${timeoutMs}ms`,
    )
    this.name = 'QQNTUpstreamTimeoutError'
  }
}

export function resolveQQNTClientTimeouts(input?: Partial<QQNTClientTimeouts> | null): QQNTClientTimeouts {
  const pick = (value: number | undefined, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
  return {
    bridgeMs: pick(input?.bridgeMs, DEFAULT_QQNT_CLIENT_TIMEOUTS.bridgeMs),
    connectMs: pick(input?.connectMs, DEFAULT_QQNT_CLIENT_TIMEOUTS.connectMs),
    bodyStallMs: pick(input?.bodyStallMs, DEFAULT_QQNT_CLIENT_TIMEOUTS.bodyStallMs),
    longBridgeMs: pick(input?.longBridgeMs, DEFAULT_QQNT_CLIENT_TIMEOUTS.longBridgeMs),
  }
}

export const bridgeRequestTimedOutError = (ms: number): QQNTUpstreamTimeoutError => new QQNTUpstreamTimeoutError('bridge', ms)
export const nativeMediaTimedOutError = (ms: number): QQNTUpstreamTimeoutError => new QQNTUpstreamTimeoutError('connect', ms)
export const nativeMediaBodyStalledError = (ms: number): QQNTUpstreamTimeoutError => new QQNTUpstreamTimeoutError('body-stall', ms)
export const isQQNTUpstreamTimeout = (error: unknown): error is QQNTUpstreamTimeoutError => error instanceof QQNTUpstreamTimeoutError

/** 合并调用方 `AbortSignal` 与上游超时定时器，并将底层 abort 异常翻译为触发原因。 */
export class UpstreamDeadline {
  private readonly controller = new AbortController()
  private timer?: NodeJS.Timeout
  private expired?: Error

  constructor(private readonly caller?: AbortSignal) {
    if (!caller) return
    if (caller.aborted) this.forwardAbort()
    else caller.addEventListener('abort', this.forwardAbort, { once: true })
  }

  private readonly forwardAbort = (): void => {
    this.controller.abort(this.caller?.reason ?? new Error('download aborted'))
  }

  get signal(): AbortSignal { return this.controller.signal }
  get timedOutError(): Error | undefined { return this.expired }

  arm(timeoutMs: number, error: () => Error): void {
    this.disarm()
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.abortWith(error())
    }, timeoutMs)
    this.timer.unref?.()
  }

  disarm(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  abortWith(error: Error): void {
    if (this.controller.signal.aborted) return
    this.expired = error
    this.controller.abort(error)
  }

  dispose(): void {
    this.disarm()
    this.caller?.removeEventListener('abort', this.forwardAbort)
  }

  translate(error: unknown): unknown {
    if (this.expired) return this.expired
    if (this.caller?.aborted) return this.caller.reason ?? new Error('download aborted')
    return error
  }
}

/** 带逐帧停顿看门狗的响应体读取器。 */
export class UpstreamBodyReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>

  constructor(
    stream: ReadableStream<Uint8Array>,
    private readonly deadline: UpstreamDeadline,
    private readonly stallMs: number,
    private readonly stallError: () => Error,
  ) {
    this.reader = stream.getReader()
  }

  async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (!(this.stallMs > 0) || !Number.isFinite(this.stallMs)) return this.reader.read()
    const stalled = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      const error = this.stallError()
      // 先拒绝 race 再取消 reader，避免 cancel() 把挂起的 read 解析成正常 EOF。
      stalled.reject(error)
      this.deadline.abortWith(error)
      void this.reader.cancel(error).catch(() => {})
    }, this.stallMs)
    timer.unref?.()
    try {
      const result = await abortable(Promise.race([this.reader.read(), stalled.promise]), this.deadline.signal)
      if (this.deadline.timedOutError) throw this.deadline.timedOutError
      return result
    } catch (error) {
      throw this.deadline.translate(error)
    } finally {
      clearTimeout(timer)
    }
  }

  async bytes(): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await this.read()
      if (done) break
      if (value?.length) {
        chunks.push(value)
        size += value.byteLength
      }
    }
    return concatBytes(chunks, size)
  }

  async text(): Promise<string> {
    return UTF8_DECODER.decode(await this.bytes())
  }

  async cancel(reason?: unknown): Promise<void> {
    await this.reader.cancel(reason).catch(() => {})
  }

  releaseLock(): void {
    try { this.reader.releaseLock() } catch {}
  }
}

/** 持有 `UpstreamDeadline` 与停顿看门狗的响应封装；调用方须在 `finally` 中 `dispose()`。 */
export class BoundedResponse {
  constructor(
    readonly response: Response,
    private readonly deadline: UpstreamDeadline,
    private readonly stallMs: number,
    private readonly stallError: () => Error,
  ) {}

  get status(): number { return this.response.status }
  get statusText(): string { return this.response.statusText }
  get ok(): boolean { return this.response.ok }
  header(name: string): string | null { return this.response.headers.get(name) }

  stream(): UpstreamBodyReader | undefined {
    return this.response.body
      ? new UpstreamBodyReader(this.response.body, this.deadline, this.stallMs, this.stallError)
      : undefined
  }

  async bytes(): Promise<Uint8Array> {
    const stream = this.stream()
    if (!stream) return new Uint8Array()
    try { return await stream.bytes() } finally { stream.releaseLock() }
  }

  async text(): Promise<string> { return UTF8_DECODER.decode(await this.bytes()) }
  async json<T>(): Promise<T> { return JSON.parse(await this.text()) as T }

  async discard(): Promise<void> {
    if (this.response.body && !this.response.bodyUsed) await this.response.body.cancel().catch(() => {})
  }

  abort(error: Error): void { this.deadline.abortWith(error) }
  dispose(): void { this.deadline.dispose() }
  translate(error: unknown): unknown { return this.deadline.translate(error) }
}
