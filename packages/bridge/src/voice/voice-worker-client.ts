import { createConnection, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { tl } from '@mtcute/core'
import type Long from 'long'
import { nextBackoffMs } from '../util/async.js'
import {
  VoiceCallError,
  type VoiceWorkerCall,
  type VoiceWorkerCallerCompletion,
  type VoiceWorkerCallerPreparation,
  type VoiceWorkerClient,
} from './call-registry.js'
import {
  VOICE_WORKER_MAX_FRAME_BYTES,
  VOICE_WORKER_PCM_FRAME_BYTES,
  decodeVoiceWorkerResponse,
  encodeVoiceWorkerRequest,
  unavailable,
  workerError,
  type VoiceWorkerEvent,
  type VoiceWorkerIpcRequest,
  type VoiceWorkerIpcResponse,
} from './ipc-codec.js'
import type { VoicePcmFrame, VoiceWorkerMediaEndpoint } from './media.js'

export * from './ipc-codec.js'

const PCM_POLL_INTERVAL_MS = 10
const MAX_EVENT_BACKOFF_MS = 250
const DEFAULT_TIMEOUT_MS = 5_000
const PCM_FORMAT: VoicePcmFrame['format'] = Object.freeze({
  encoding: 's16le', sampleRate: 48_000, channels: 1, durationMs: 20,
  samplesPerFrame: 960, bytesPerFrame: VOICE_WORKER_PCM_FRAME_BYTES,
})

export type VoiceWorkerDiagnosticPhase =
  | 'prepare-caller' | 'client-close' | 'pcm-send' | 'pcm-receive' | 'pcm-close' | 'native-error'

export interface VoiceWorkerSocketClientOptions {
  readonly socketPath: string
  readonly timeoutMs?: number
  readonly onEvent?: (call: VoiceWorkerCall, event: VoiceWorkerEvent) => Promise<void> | void
  readonly onDiagnostic?: (phase: VoiceWorkerDiagnosticPhase, code: string) => void
}

class VoiceWorkerTransportError extends Error {
  constructor(readonly retryable: boolean, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VoiceWorkerTransportError'
  }
}

/** Rust 语音 worker 的本地 IPC v3 客户端（每次请求建立独立短连接，兼容 worker 重启）。 */
export class VoiceWorkerSocketClient implements VoiceWorkerClient {
  readonly protocol: tl.TypePhoneCallProtocol = {
    _: 'phoneCallProtocol', udpP2p: true, udpReflector: false,
    minLayer: 65, maxLayer: 92, libraryVersions: ['5.0.0'],
  }

  private readonly _callIds = new Map<string, bigint>()
  private readonly _sockets = new Set<Socket>()
  private readonly _endpoints = new Set<VoiceWorkerPcmEndpoint>()
  private readonly _deliveredEvents = new Map<bigint, Set<bigint>>()
  private readonly _eventPumps = new Set<bigint>()
  private readonly _eventAborts = new Map<bigint, AbortController>()
  private readonly _eventPumpSettlements = new Map<bigint, Promise<void>>()
  private readonly _deliveringEvents = new Set<bigint>()
  private _onEvent: VoiceWorkerSocketClientOptions['onEvent']
  private readonly _timeoutMs: number
  private _nextCallId = 0n
  private _nextRequestId = 0n
  private _closed = false
  private _closing?: Promise<void>

  constructor(private readonly _options: VoiceWorkerSocketClientOptions) {
    const timeoutMs = _options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!_options.socketPath || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw unavailable()
    this._timeoutMs = timeoutMs
    this._onEvent = _options.onEvent
  }

  setEventHandler(handler: VoiceWorkerSocketClientOptions['onEvent']): void {
    this._onEvent = handler
  }

  async prepareTelegramCaller(call: VoiceWorkerCall): Promise<VoiceWorkerCallerPreparation> {
    if (this._closed) {
      this._diagnose('prepare-caller', 'CLIENT_CLOSED')
      throw unavailable()
    }
    try {
      const response = await this._request({ tag: 0x01, callId: this._callId(call) }, true, undefined, 'prepare-caller')
      if (response.tag !== 0x81) throw unavailable()
      return { state: 'ready', gAHash: response.gAHash }
    } catch (error) {
      if (!(error instanceof ReportedError)) this._diagnose('prepare-caller', error)
      throw error instanceof ReportedError ? error.wrapped : error
    }
  }

  async completeTelegramCaller(call: VoiceWorkerCall, gB: Uint8Array): Promise<VoiceWorkerCallerCompletion> {
    if (!call.mediaStartConfig) throw unavailable()
    const callId = this._callId(call)
    const response = await this._request({ tag: 0x03, callId, gB, config: call.mediaStartConfig })
    if (response.tag !== 0x83) throw unavailable()
    this._startEventPump(call, callId)
    return { state: 'media-active', gA: response.gA, keyFingerprint: response.fingerprint }
  }

  /** Used by dual-worker IPC/integration tests to simulate a Telegram recipient against a real worker. */
  async prepareTelegramRecipient(call: VoiceWorkerCall, gAHash: Uint8Array): Promise<{ state: 'ready', gB: Uint8Array }> {
    const response = await this._request({ tag: 0x02, callId: this._callId(call), gAHash })
    if (response.tag !== 0x82) throw unavailable()
    return { state: 'ready', gB: response.gB }
  }

  /** Used by dual-worker IPC/integration tests to simulate a Telegram recipient against a real worker. */
  async completeTelegramRecipient(
    call: VoiceWorkerCall,
    gA: Uint8Array,
    keyFingerprint: Long,
  ): Promise<{ state: 'media-active', keyFingerprint: Long }> {
    if (!call.mediaStartConfig) throw unavailable()
    const callId = this._callId(call)
    const response = await this._request({
      tag: 0x04, callId, gA, expectedFingerprint: keyFingerprint, config: call.mediaStartConfig,
    })
    if (response.tag !== 0x84) throw unavailable()
    this._startEventPump(call, callId)
    return { state: 'media-active', keyFingerprint: response.fingerprint }
  }

  async sendSignalingData(call: VoiceWorkerCall, data: Uint8Array): Promise<void> {
    const requestId = ++this._nextRequestId
    const response = await this._request({ tag: 0x05, callId: this._callId(call), requestId, signal: data }, true)
    if (response.tag !== 0x85 || response.requestId !== requestId) throw unavailable()
  }

  async attachMedia(call: VoiceWorkerCall): Promise<VoiceWorkerMediaEndpoint> {
    const callId = this._callId(call)
    const requestId = ++this._nextRequestId
    const response = await this._request({ tag: 0x07, callId, requestId }, true)
    if (response.tag !== 0x87 || response.requestId !== requestId) throw unavailable()
    const endpoint = new VoiceWorkerPcmEndpoint(this, callId, response.capability)
    this._endpoints.add(endpoint)
    return endpoint
  }

  async discardCall(call: VoiceWorkerCall): Promise<void> {
    const callId = this._callIds.get(call.callId)
    if (!callId) return
    this._eventAborts.get(callId)?.abort()
    const pump = this._eventPumpSettlements.get(callId)
    // native-error 回调内部可能调用 discardCall，等待自身所在的事件泵结束会导致死锁。
    if (pump && !this._deliveringEvents.has(callId)) await pump.catch(() => {})
    try {
      const response = await this._request({ tag: 0x06, callId })
      if (response.tag !== 0x86) throw unavailable()
    } finally {
      for (const endpoint of this._endpoints) {
        if (endpoint.belongsTo(callId)) endpoint.invalidate()
      }
      this._eventAborts.delete(callId)
      this._deliveredEvents.delete(callId)
      this._callIds.delete(call.callId)
    }
  }

  close(): Promise<void> {
    if (this._closed) return this._closing ?? Promise.resolve()
    this._closed = true
    const settlements = [...this._eventPumpSettlements.values()]
    this._diagnose('client-close', 'DISPOSED')
    for (const socket of this._sockets) socket.destroy()
    this._sockets.clear()
    for (const controller of this._eventAborts.values()) controller.abort()
    this._eventAborts.clear()
    for (const endpoint of this._endpoints) endpoint.invalidate()
    this._endpoints.clear()
    this._deliveredEvents.clear()
    this._callIds.clear()
    return this._closing = Promise.allSettled(settlements).then(() => {})
  }

  private _startEventPump(call: VoiceWorkerCall, callId: bigint): void {
    if (!this._onEvent || this._eventPumps.has(callId)) return
    const controller = new AbortController()
    this._eventPumps.add(callId)
    this._eventAborts.set(callId, controller)
    const pump = this._drainEvents(call, callId, controller.signal)
    this._eventPumpSettlements.set(callId, pump)
    void pump.finally(() => {
      if (this._eventPumpSettlements.get(callId) === pump) this._eventPumpSettlements.delete(callId)
    })
  }

  private async _drainEvents(call: VoiceWorkerCall, callId: bigint, signal: AbortSignal): Promise<void> {
    let failures = 0
    try {
      while (!this._closed && !signal.aborted && this._callIds.get(call.callId) === callId) {
        try {
          const response = await this._request({ tag: 0x0b, callId }, true, signal)
          if (response.tag === 0x8d) {
            failures = 0
            await sleep(PCM_POLL_INTERVAL_MS, undefined, { signal, ref: false })
            continue
          }
          if (response.tag !== 0x8c) throw unavailable()
          let delivered = this._deliveredEvents.get(callId)
          if (!delivered) {
            delivered = new Set<bigint>()
            this._deliveredEvents.set(callId, delivered)
          }
          if (!delivered.has(response.eventId)) {
            this._deliveringEvents.add(callId)
            try {
              await this._onEvent?.(call, response.event)
              delivered.add(response.eventId)
            } finally {
              this._deliveringEvents.delete(callId)
            }
          }
          const ack = await this._request({ tag: 0x0c, callId, eventId: response.eventId }, true)
          if (ack.tag !== 0x8e || ack.eventId !== response.eventId) throw unavailable()
          delivered.delete(response.eventId)
          if (!delivered.size) this._deliveredEvents.delete(callId)
          failures = 0
          if (response.event.kind === 'native-error') {
            this._diagnose('native-error', 'NATIVE_ERROR')
            return
          }
        } catch {
          if (signal.aborted || this._closed) return
          failures++
          try {
            await sleep(nextBackoffMs(failures, PCM_POLL_INTERVAL_MS, MAX_EVENT_BACKOFF_MS), undefined, { signal, ref: false })
          } catch {
            return
          }
        }
      }
    } finally {
      this._eventPumps.delete(callId)
      this._eventAborts.delete(callId)
    }
  }

  _releaseEndpoint(endpoint: VoiceWorkerPcmEndpoint): void {
    this._endpoints.delete(endpoint)
  }

  _diagnose(phase: VoiceWorkerDiagnosticPhase, error: unknown): void {
    const code = typeof error === 'string'
      ? error
      : error instanceof VoiceCallError
        ? error.code
        : error instanceof VoiceWorkerTransportError
          ? error.retryable ? 'TRANSPORT_RETRYABLE' : 'TRANSPORT_TERMINAL'
          : error instanceof Error && error.name ? error.name : 'UNKNOWN'
    try { this._options.onDiagnostic?.(phase, code) } catch {}
  }

  private _callId(call: VoiceWorkerCall): bigint {
    if (!call.callId || call.callId.length > 128) throw unavailable()
    let callId = this._callIds.get(call.callId)
    if (!callId) {
      callId = ++this._nextCallId
      this._callIds.set(call.callId, callId)
    }
    return callId
  }

  async _request(
    request: VoiceWorkerIpcRequest,
    retryTransport = false,
    signal?: AbortSignal,
    diagnosticPhase?: VoiceWorkerDiagnosticPhase,
  ): Promise<VoiceWorkerIpcResponse> {
    if (this._closed || signal?.aborted) throw unavailable()
    const encoded = encodeVoiceWorkerRequest(request)
    try {
      return await this._sendAndDecode(encoded, retryTransport, signal)
    } catch (error) {
      if (diagnosticPhase) this._diagnose(diagnosticPhase, error)
      const wrapped = error instanceof VoiceCallError ? error : unavailable()
      throw diagnosticPhase ? new ReportedError(wrapped) : wrapped
    } finally {
      encoded.fill(0)
    }
  }

  private async _sendAndDecode(request: Buffer, retryTransport: boolean, signal?: AbortSignal): Promise<VoiceWorkerIpcResponse> {
    const run = async (): Promise<VoiceWorkerIpcResponse> => {
      const payload = await this._exchange(request, signal)
      try {
        const response = decodeVoiceWorkerResponse(payload)
        if (response.tag === 0xff) throw workerError(response.errorCode)
        return response
      } finally {
        payload.fill(0)
      }
    }
    try {
      return await run()
    } catch (error) {
      if (!retryTransport || this._closed || signal?.aborted
        || !(error instanceof VoiceWorkerTransportError) || !error.retryable) throw error
      return run()
    }
  }

  private _exchange(request: Buffer, signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let settled = false
      let connected = false
      let received: Buffer = Buffer.alloc(0)
      let expectedLength: number | undefined
      const socket = createConnection({ path: this._options.socketPath })
      const finish = (error?: Error, response?: Buffer) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this._sockets.delete(socket)
        socket.removeAllListeners()
        // destroy() 可能在移除监听器后异步触发 error 事件，挂一个空监听器防止未捕获异常。
        socket.once('error', () => {})
        socket.destroy()
        if (error) reject(error)
        else resolve(response!)
      }
      const fail = (retryable: boolean, message: string, cause?: unknown) =>
        finish(new VoiceWorkerTransportError(retryable, message, cause === undefined ? undefined : { cause }))
      const abort = () => fail(false, 'voice worker IPC aborted', signal?.reason)
      const timer = setTimeout(
        () => fail(connected && !received.length, `voice worker IPC timed out after ${this._timeoutMs}ms`, 'ETIMEDOUT'),
        this._timeoutMs,
      )
      timer.unref()
      this._sockets.add(socket)
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      socket.once('error', (error) =>
        fail(connected && !received.length, `voice worker IPC socket error: ${error.message}`, error))
      socket.once('connect', () => {
        connected = true
        try {
          socket.write(request, (error) => {
            if (error) fail(connected, `voice worker IPC write failed: ${error.message}`, error)
          })
        } catch (error) {
          fail(connected, 'voice worker IPC write threw', error)
        }
      })
      socket.on('data', (chunk: Buffer) => {
        if (settled || received.length + chunk.length > VOICE_WORKER_MAX_FRAME_BYTES + 4) {
          fail(false, 'voice worker IPC frame exceeds limit')
          return
        }
        received = received.length ? Buffer.concat([received, chunk]) : chunk
        if (expectedLength === undefined && received.length >= 4) {
          expectedLength = received.readUInt32BE(0)
          if (expectedLength < 2 || expectedLength > VOICE_WORKER_MAX_FRAME_BYTES) {
            fail(false, `voice worker IPC invalid frame length: ${expectedLength}`)
            return
          }
        }
        if (expectedLength !== undefined && received.length > expectedLength + 4) {
          fail(false, 'voice worker IPC trailing frame bytes')
        }
      })
      socket.once('end', () => {
        if (expectedLength === undefined || received.length !== expectedLength + 4) {
          fail(connected && !received.length, 'voice worker IPC ended before complete frame')
        } else finish(undefined, received.subarray(4))
      })
      socket.once('close', () => fail(connected && !received.length, 'voice worker IPC closed unexpectedly'))
    })
  }
}

class ReportedError {
  constructor(readonly wrapped: Error) {}
}

class VoiceWorkerPcmEndpoint implements VoiceWorkerMediaEndpoint {
  private _closed = false

  constructor(
    private readonly _client: VoiceWorkerSocketClient,
    private readonly _callId: bigint,
    private readonly _capability: Uint8Array,
  ) {}

  belongsTo(callId: bigint): boolean {
    return this._callId === callId
  }

  async send(frame: VoicePcmFrame, options: { signal: AbortSignal }): Promise<void> {
    if (this._closed || options.signal.aborted || frame.data.length !== VOICE_WORKER_PCM_FRAME_BYTES) throw unavailable()
    try {
      const response = await this._client._request({
        tag: 0x08, callId: this._callId, capability: this._capability, frame: frame.data,
      }, false, options.signal)
      if (response.tag !== 0x88) throw unavailable()
    } catch (error) {
      this._client._diagnose('pcm-send', error)
      this.invalidate()
      throw unavailable()
    }
  }

  async *receive(options: { signal: AbortSignal }): AsyncIterable<VoicePcmFrame> {
    const { signal } = options
    try {
      while (!this._closed && !signal.aborted) {
        const response = await this._client._request({
          tag: 0x09, callId: this._callId, capability: this._capability,
        }, false, signal)
        if (response.tag === 0x89) {
          yield { format: PCM_FORMAT, data: response.frame }
          continue
        }
        if (response.tag !== 0x8a) throw unavailable()
        await sleep(PCM_POLL_INTERVAL_MS, undefined, { signal, ref: false })
      }
    } catch (error) {
      this._client._diagnose('pcm-receive', error)
      this.invalidate()
      throw unavailable()
    }
  }

  async close(): Promise<void> {
    if (this._closed) return
    try {
      const response = await this._client._request({
        tag: 0x0a, callId: this._callId, capability: this._capability,
      })
      if (response.tag !== 0x8b) throw unavailable()
    } catch (error) {
      this._client._diagnose('pcm-close', error)
      throw unavailable()
    } finally {
      this.invalidate()
    }
  }

  invalidate(): void {
    if (this._closed) return
    this._closed = true
    this._capability.fill(0)
    this._client._releaseEndpoint(this)
  }
}
