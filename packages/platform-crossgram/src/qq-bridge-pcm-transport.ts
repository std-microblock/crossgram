import net, { type Socket } from 'node:net'
import {
  DroppingQueue,
  QQ_VOICE_PCM_FORMAT,
  QQ_VOICE_PCM_QUEUE_CAPACITY,
  QQVoiceMediaClosedError,
  type QQVoiceMediaConnectOptions,
  type QQVoiceMediaConnection,
  type QQVoiceMediaTransport,
  type QQVoicePcmFrame,
} from './voice-media.js'

const AUTH_FRAME_TYPE = 0x01
const UPLINK_FRAME_TYPE = 0x02
const READY_FRAME_TYPE = 0x80
const DOWNLINK_FRAME_TYPE = 0x81
const PROTOCOL_VERSION = 1
const LEASE_ID_BYTES = 16
const TOKEN_BYTES = 32
const AUTH_BYTES = 1 + LEASE_ID_BYTES + TOKEN_BYTES
const PCM_FRAME_BYTES = QQ_VOICE_PCM_FORMAT.bytesPerFrame
const MAX_WIRE_BURST_BYTES = (5 + PCM_FRAME_BYTES) * 64
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000

export interface QQBridgePcmTransportOptions {
  connectTimeoutMs?: number
  socketFactory?: (socketPath: string) => Socket
}

export class QQBridgePcmTransportError extends Error {
  constructor() {
    super('QQ Bridge PCM transport failed')
    this.name = 'QQBridgePcmTransportError'
  }
}

/** QQ Bridge 媒体网关传输适配器；协议帧头为 5 字节（1 字节类型 + 大端 u32 负载长度）。 */
export class QQBridgePcmTransport implements QQVoiceMediaTransport {
  private readonly connectTimeoutMs: number
  private readonly socketFactory: (socketPath: string) => Socket

  constructor(private readonly socketPath: string, options: QQBridgePcmTransportOptions = {}) {
    if (!socketPath.startsWith('/') || socketPath.includes('\0')) {
      throw new RangeError('QQ Bridge PCM socket path is invalid')
    }
    const timeout = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('QQ Bridge PCM connect timeout is invalid')
    this.connectTimeoutMs = Math.trunc(timeout)
    this.socketFactory = options.socketFactory ?? ((path) => net.createConnection(path))
  }

  async connect(options: QQVoiceMediaConnectOptions): Promise<QQVoiceMediaConnection> {
    let auth: Buffer | undefined
    let socket: Socket | undefined
    try {
      if (options.signal.aborted) throw new QQVoiceMediaClosedError()
      if (!/^[0-9a-f]{32}$/.test(options.leaseId) || options.token.byteLength !== TOKEN_BYTES) {
        throw new QQBridgePcmTransportError()
      }
      auth = Buffer.allocUnsafe(AUTH_BYTES)
      auth[0] = PROTOCOL_VERSION
      Buffer.from(options.leaseId, 'hex').copy(auth, 1)
      auth.set(options.token, 1 + LEASE_ID_BYTES)
      socket = this.socketFactory(this.socketPath)
      const pending = await connectAndAuthenticate(socket, auth, options.signal, this.connectTimeoutMs)
      return new QQBridgePcmConnection(socket, pending)
    } catch (error) {
      socket?.destroy()
      if (error instanceof QQVoiceMediaClosedError || options.signal.aborted) throw new QQVoiceMediaClosedError()
      throw new QQBridgePcmTransportError()
    } finally {
      options.token.fill(0)
      auth?.fill(0)
    }
  }
}

class QQBridgePcmConnection implements QQVoiceMediaConnection {
  private readonly received = new DroppingQueue<Uint8Array>(QQ_VOICE_PCM_QUEUE_CAPACITY, {
    onDrop: (buf) => buf.fill(0),
    ignoreClosed: true,
    abortError: () => new QQVoiceMediaClosedError(),
  })
  private pending = Buffer.alloc(0)
  private closed = false
  private closePromise?: Promise<void>

  constructor(private readonly socket: Socket, pending?: Buffer) {
    socket.on('data', this.onData)
    socket.once('error', this.onError)
    socket.once('close', this.onClose)
    if (pending?.byteLength) this.onData(pending)
  }

  async send(frame: QQVoicePcmFrame, options: { signal: AbortSignal }): Promise<void> {
    if (options.signal.aborted || this.closed || this.socket.destroyed) throw new QQVoiceMediaClosedError()
    if (frame.data.byteLength !== PCM_FRAME_BYTES) throw new QQBridgePcmTransportError()
    const output = frameBuffer(UPLINK_FRAME_TYPE, frame.data)
    try {
      await writeWithBackpressure(this.socket, output, options.signal)
    } finally {
      output.fill(0)
    }
  }

  async *receive(options: { signal: AbortSignal }): AsyncIterable<QQVoicePcmFrame> {
    for (;;) {
      yield { format: QQ_VOICE_PCM_FORMAT, data: await this.received.next(options.signal) }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.received.close(new QQVoiceMediaClosedError())
    return this.closePromise = waitForClose(this.socket, () => this.socket.end())
  }

  destroy(): Promise<void> {
    this.closed = true
    this.received.close(new QQVoiceMediaClosedError())
    if (!this.closePromise) this.closePromise = waitForClose(this.socket, () => this.socket.destroy())
    else if (!this.socket.destroyed) this.socket.destroy()
    return this.closePromise
  }

  private readonly onData = (chunk: Buffer) => {
    if (this.closed) return
    if (chunk.byteLength + this.pending.byteLength > MAX_WIRE_BURST_BYTES) return this.fail()
    this.pending = this.pending.byteLength ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk)
    while (this.pending.byteLength >= 5) {
      const type = this.pending[0]!
      const length = this.pending.readUInt32BE(1)
      if (length > PCM_FRAME_BYTES) return this.fail()
      if (this.pending.byteLength < 5 + length) return
      const payload = this.pending.subarray(5, 5 + length)
      this.pending = this.pending.subarray(5 + length)
      if (type !== DOWNLINK_FRAME_TYPE || length !== PCM_FRAME_BYTES) return this.fail()
      this.received.push(new Uint8Array(payload))
    }
  }

  private readonly onError = () => this.fail()

  private readonly onClose = () => this.shutdown(new QQVoiceMediaClosedError(), false)

  private fail(): void { this.shutdown(new QQBridgePcmTransportError(), true) }

  private shutdown(error: Error, destroy: boolean): void {
    if (this.closed && destroy) return
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
    this.closed = true
    this.pending.fill(0)
    this.pending = Buffer.alloc(0)
    this.received.close(error)
    if (destroy) this.socket.destroy()
  }
}

function connectAndAuthenticate(socket: Socket, auth: Buffer, signal: AbortSignal, timeoutMs: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let done = false
    let ready = false
    let authWritten = false
    let pending = Buffer.alloc(0)
    let authFrame: Buffer | undefined
    const authWriteController = new AbortController()
    const clearAuthFrame = () => { authFrame?.fill(0); authFrame = undefined }
    const finish = (reason?: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.off('connect', onConnect)
      socket.off('data', onData)
      socket.off('error', onFail)
      socket.off('close', onFail)
      authWriteController.abort()
      clearAuthFrame()
      const remainder = reason ? undefined : Buffer.from(pending.subarray(6))
      pending.fill(0)
      pending = Buffer.alloc(0)
      if (reason) reject(reason)
      else resolve(remainder!)
    }
    const complete = () => { if (ready && authWritten) finish() }
    const abort = () => finish(new QQVoiceMediaClosedError())
    const onFail = () => finish(new QQBridgePcmTransportError())
    const onConnect = () => {
      authFrame = frameBuffer(AUTH_FRAME_TYPE, auth)
      writeWithBackpressure(socket, authFrame, authWriteController.signal).then(
        () => { clearAuthFrame(); authWritten = true; complete() },
        (error) => { clearAuthFrame(); finish(error) },
      )
    }
    const onData = (chunk: Buffer) => {
      if (chunk.byteLength + pending.byteLength > 6 + MAX_WIRE_BURST_BYTES) return onFail()
      pending = pending.byteLength ? Buffer.concat([pending, chunk]) : Buffer.from(chunk)
      if (ready || pending.byteLength < 5) return
      if (pending[0] !== READY_FRAME_TYPE || pending.readUInt32BE(1) !== 1) return onFail()
      // 5 字节帧头与 1 字节版本负载可能分片到达，凑齐 6 字节后再校验版本。
      if (pending.byteLength < 6) return
      if (pending[5] !== PROTOCOL_VERSION) return onFail()
      ready = true
      complete()
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.once('connect', onConnect)
    socket.on('data', onData)
    socket.once('error', onFail)
    socket.once('close', onFail)
    const timer = setTimeout(onFail, timeoutMs)
    timer.unref()
    if (signal.aborted) abort()
  })
}

function writeWithBackpressure(socket: Socket, data: Buffer, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new QQVoiceMediaClosedError())
  return new Promise<void>((resolve, reject) => {
    let callbackDone = false, drained = false, writeReturned = false, needsDrain = false, settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onClose)
      socket.off('error', onFail)
      socket.off('drain', onDrain)
      socket.off('close', onClose)
      if (error) reject(error)
      else resolve()
    }
    const check = () => { if (writeReturned && callbackDone && (!needsDrain || drained)) finish() }
    const onDrain = () => { drained = true; check() }
    const onFail = () => finish(new QQBridgePcmTransportError())
    const onClose = () => finish(new QQVoiceMediaClosedError())
    signal.addEventListener('abort', onClose, { once: true })
    socket.once('error', onFail)
    socket.once('drain', onDrain)
    socket.once('close', onClose)
    try {
      needsDrain = !socket.write(data, (error) => {
        if (error) return onFail()
        callbackDone = true
        check()
      })
      writeReturned = true
      if (!needsDrain) socket.off('drain', onDrain)
      check()
    } catch {
      onFail()
    }
  })
}

function waitForClose(socket: Socket, action: () => void): Promise<void> {
  if (socket.destroyed) return Promise.resolve()
  return new Promise((resolve) => { socket.once('close', resolve); action() })
}

function frameBuffer(type: number, payload: Uint8Array): Buffer {
  const output = Buffer.allocUnsafe(5 + payload.byteLength)
  output[0] = type
  output.writeUInt32BE(payload.byteLength, 1)
  output.set(payload, 5)
  return output
}
