import type { Duplex } from 'node:stream'
import type { ICryptoProvider } from '@mtcute/core/utils.js'
import type { Logger } from 'cordis'
import { Bytes } from '@fuman/io'
import { hex } from '@fuman/utils'
import { isDebugEnabled } from '../rpc/context.js'
import {
  createPlainCodec, createServerObfuscation, isTag4, reclaimReceiveBuffer, type ServerPacketCodec,
} from './server-obfuscation.js'

/**
 * MTProto 服务端传输层所需的底层流接口。
 * `net.Socket` 原生满足该结构；WebSocket 桥接层基于 `Duplex` 实现它，使浏览器客户端能通过 WS 承载同样的 MTProto 字节流。
 */
export interface ServerTransportSocket extends Duplex {
  remoteAddress?: string
  remotePort?: number
  setNoDelay?(noDelay: boolean): unknown
  setKeepAlive?(enable: boolean, initialDelayMs: number): unknown
  setTimeout?(timeoutMs: number): unknown
}

export interface TransportTrafficSample {
  direction: 'received' | 'sent'
  bytes: number
  timestamp: number
}

export type TransportSendCompletion = 'written' | 'closed' | 'encode-failed' | 'write-failed' | 'abandoned' | 'timeout'

export const TRANSPORT_SETTLE_TIMEOUT_MS = 30_000

/**
 * 单个客户端传输连接，根据客户端首包自动识别 MTProto 传输协议：
 *   - `0xef`：abridged（明文）
 *   - `0xeeeeeeee`：intermediate（明文）
 *   - `0xdddddddd`：padded intermediate（明文）
 *   - 其余 64 字节头：obfuscated2（AES-CTR）
 */
export class ServerConnection {
  private _closed = false
  private _readPaused = false
  private _recvBuffer = Bytes.alloc(65536)
  private _completionSends = new Set<(outcome: TransportSendCompletion) => void>()
  private _closing = false
  private _pendingCloseFrame: Uint8Array | null = null
  private _messageHandler: ((data: Uint8Array) => void) | null = null
  private _codec: ServerPacketCodec | null = null
  // 记录出现写背压（socket.write 返回 false）的起始时间，drain 时清零；用于检测对端假死但 TCP 仍保持 ESTABLISHED 的僵尸连接。
  private _backpressuredSince: number | null = null
  private readonly _onDrain = (): void => { this._backpressuredSince = null }
  private readonly _onData = (data: Buffer): void => this._handleData(data)
  private readonly _onError = (error: Error): void => {
    this._log.warn('[%s] socket error: %s', this.label, error.message)
  }
  private readonly _onClose = (): void => { this._markClosed() }

  constructor(
    private readonly _socket: ServerTransportSocket,
    private readonly _crypto: ICryptoProvider,
    private readonly _log: Logger,
    private readonly _onTraffic?: (sample: TransportTrafficSample) => void,
  ) {
    _socket.on('data', this._onData)
    _socket.on('drain', this._onDrain)
    _socket.on('error', this._onError)
    _socket.on('close', this._onClose)
  }

  listen(handler: (data: Uint8Array) => void): () => void {
    if (this._messageHandler) throw new Error('MTProto connection already has a frame consumer')
    this._messageHandler = handler
    return () => { this._messageHandler = null }
  }

  send(data: Uint8Array): void {
    this._send(data, false)
  }

  sendAndWait(data: Uint8Array): Promise<TransportSendCompletion> {
    return new Promise((resolve) => this._send(data, false, resolve))
  }

  sendAndClose(data: Uint8Array): void {
    this._send(data, true)
  }

  private _send(
    data: Uint8Array,
    closeAfterWrite: boolean,
    completion?: (outcome: TransportSendCompletion) => void,
  ): void {
    if (this._closed || this._closing) {
      completion?.('closed')
      return
    }
    if (!this._codec) {
      this._log.warn('[%s] send() called before transport was detected; dropping %d bytes', this.label, data.length)
      completion?.('abandoned')
      if (closeAfterWrite) this.close()
      return
    }

    if (closeAfterWrite) this._closing = true
    const writable = Bytes.alloc(data.length + 16)
    try {
      this._codec.encode(data, writable)
    } catch (error) {
      this._log.error('[%s] transport encode failed: %s', this.label, error instanceof Error ? error.stack : error)
      completion?.('encode-failed')
      this.close()
      return
    }

    const encoded = writable.result()
    this._onTraffic?.({ direction: 'sent', bytes: encoded.length, timestamp: Date.now() })
    if (closeAfterWrite) {
      this._pendingCloseFrame = encoded
      this._finishPendingClose()
      return
    }

    let settle: ((outcome: TransportSendCompletion) => void) | undefined
    if (completion) {
      const timeout = setTimeout(() => {
        settle!('timeout')
        this.close()
      }, TRANSPORT_SETTLE_TIMEOUT_MS)
      timeout.unref?.()
      settle = (outcome) => {
        if (!this._completionSends.delete(settle!)) return
        clearTimeout(timeout)
        completion(outcome)
        this._finishPendingClose()
      }
      this._completionSends.add(settle)
    }

    try {
      const flushed = this._socket.write(
        encoded,
        settle ? (error) => settle(error ? 'write-failed' : 'written') : undefined,
      )
      if (!flushed && this._backpressuredSince === null) {
        this._backpressuredSince = Date.now()
      }
    } catch (error) {
      this._log.error('[%s] socket write failed: %s', this.label, error instanceof Error ? error.stack : error)
      settle?.('write-failed')
      this.close()
    }
  }

  private _finishPendingClose(): void {
    if (!this._pendingCloseFrame || this._closed || this._completionSends.size > 0) return
    const frame = this._pendingCloseFrame
    this._pendingCloseFrame = null
    this._closed = true
    this._socket.end(frame)
  }

  private _markClosed(): void {
    this._closed = true
    this._readPaused = false
    this._closing = true
    this._pendingCloseFrame = null
    this._backpressuredSince = null
  }

  /** 当前连接持续处于写背压且对端未消费的毫秒数（正常时为 0） */
  get stalledForMs(): number {
    return this._backpressuredSince === null ? 0 : Date.now() - this._backpressuredSince
  }

  get bufferedBytes(): number {
    return this._socket.writableLength
  }

  get closed(): boolean {
    return this._closed
  }

  pauseReading(): void {
    if (this._closed || this._readPaused) return
    this._readPaused = true
    this._socket.pause()
  }

  resumeReading(): void {
    if (this._closed || !this._readPaused) return
    this._readPaused = false
    this._socket.resume()
  }

  get remoteAddress(): string | undefined {
    return this._socket.remoteAddress
  }

  get label(): string {
    return `${this._socket.remoteAddress ?? '?'}:${this._socket.remotePort ?? '?'}`
  }

  close(): void {
    if (this._closed) return
    this._markClosed()
    this._socket.off('drain', this._onDrain)
    this._socket.destroy()
  }

  dispose(): void {
    this._messageHandler = null
    this._socket.off('data', this._onData)
    this._socket.off('drain', this._onDrain)
    this._socket.off('error', this._onError)
    this._socket.off('close', this._onClose)
  }

  private _handleData(data: Buffer): void {
    if (this._closed) return
    this._onTraffic?.({ direction: 'received', bytes: data.length, timestamp: Date.now() })
    this._log.debug('[%s] received %d bytes from socket', this.label, data.length)
    this._recvBuffer.writeSync(data.length).set(data)

    try {
      if (!this._codec && !this._detectTransport()) return
      while (!this._closed) {
        const frame = this._codec!.decode(this._recvBuffer, false)
        if (frame === null) break
        this._log.debug('[%s] decoded frame: %d bytes', this.label, frame.length)
        const owned = frame.buffer === this._recvBuffer.result().buffer ? new Uint8Array(frame) : frame
        this._messageHandler?.(owned)
      }
      if (!this._closed) this._recvBuffer = reclaimReceiveBuffer(this._recvBuffer, 65536)
    } catch (error) {
      this._log.error('[%s] transport decode failed: %s', this.label, error instanceof Error ? error.stack : error)
      this.close()
    }
  }

  private _detectTransport(): boolean {
    const avail = this._recvBuffer.available
    if (avail < 1) return false

    const firstByte = this._recvBuffer.readSync(1)[0]
    if (firstByte === 0xef) {
      this._codec = createPlainCodec(0xef, this._crypto)
      this._log.debug('[%s] transport detected: abridged (plaintext)', this.label)
      return true
    }
    this._recvBuffer.rewind(1)

    if (avail < 4) return false
    const tag = this._recvBuffer.readSync(4)
    const plainTag = isTag4(tag, 0xee) ? 0xee : isTag4(tag, 0xdd) ? 0xdd : null
    if (plainTag !== null) {
      this._codec = createPlainCodec(plainTag, this._crypto)
      this._log.debug('[%s] transport detected: %s (plaintext)', this.label, plainTag === 0xdd ? 'padded-intermediate' : 'intermediate')
      return true
    }
    this._recvBuffer.rewind(4)

    if (avail < 64) return false
    const { codec, innerTag } = createServerObfuscation(this._recvBuffer.readSync(64), this._crypto, this._log)
    this._codec = codec
    if (isDebugEnabled(this._log)) {
      this._log.debug('[%s] transport detected: obfuscated (inner tag %s)', this.label, hex.encode(innerTag))
    }
    return true
  }
}
