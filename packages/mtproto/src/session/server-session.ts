import { createHash, type KeyObject } from 'node:crypto'
import { inflateRawSync, unzipSync } from 'node:zlib'
import type { ICryptoProvider } from '@mtcute/core/utils.js'
import type { mtp, tl } from '@mtcute/core'
import type { Context, Logger } from 'cordis'
import type { TlReaderMap, TlWriterMap } from '@mtcute/tl-runtime'
import { hex, typed } from '@fuman/utils'
import { TlBinaryReader, TlBinaryWriter, TlSerializationCounter } from '@mtcute/tl-runtime'
import Long from 'long'
import { ServerAuthKey } from './server-auth-key.js'
import type { AuthKeyStore, StoredAuthKey } from './auth-key-store.js'
import { ServerMessageIdGenerator } from './message-id.js'
import { doServerAuthorization, PqChallengeStore } from './server-authorization.js'
import {
  rememberBounded, RpcConnectionClosedError, RpcDependencyRegistry, RpcReplayLimitError, type RpcReply,
} from './rpc-registry.js'
import { bindTempAuthKey } from './bind-temp-key.js'
import type { ServerConnection } from '../transport/server-connection.js'
import { isBareVector, isRpcRequestObject, RpcError, RpcErrors, toRpcError, unwrapRpcRequest } from '../rpc/protocol.js'
import type { BareVector, RpcResult, ServerRpcContext, UnwrappedRpcRequest } from '../rpc/protocol.js'
import {
  hasListeners, isDebugEnabled, type MtprotoClientInfo, type MtprotoDebugEvent, type MtprotoPacketScope,
} from '../rpc/context.js'
import {
  getApiLayerResponseAdapter, getApiLayerWriterMap, resolveApiSchemaLayer, type ApiLayerResponseAdapter,
} from '../rpc/api-layer.js'

const RPC_RESULT_ID = 0xF35C6D01
const BOOL_TRUE_ID = 0x997275B5
const BOOL_FALSE_ID = 0xBC799737
const GZIP_PACKED_ID = 0x3072CFA1
const VECTOR_ID = 0x1CB5C415
const MAX_GZIP_NESTING = 4
const MAX_ACTIVE_RPCS_PER_CONNECTION = 16
const MAX_PENDING_RPCS_PER_CONNECTION = 64
const RPC_READ_PAUSE_THRESHOLD = 32
const RPC_READ_RESUME_THRESHOLD = 16
const FRAME_READ_PAUSE_COUNT = 32
const FRAME_READ_RESUME_COUNT = 16
const FRAME_READ_PAUSE_BYTES = 4 * 1024 * 1024
const FRAME_READ_RESUME_BYTES = 2 * 1024 * 1024
const MAX_QUEUED_FRAMES = 128
const MAX_QUEUED_FRAME_BYTES = 16 * 1024 * 1024
// 客户端协商出 API layer 前暂存推送更新的上限
const MAX_PENDING_UPDATES = 256
/** 带 updates 流的已授权连接静默超过该时长后再来 RPC，视为客户端从休眠/后台冻结恢复。 */
const DEFAULT_CLIENT_RESUME_GAP_MS = 120_000
const MAX_COMPLETED_MESSAGE_IDS = 4096

export const MAX_PACKED_DATA_UNPACKED_SIZE = 16 * 1024 * 1024

/**
 * 解压 `gzip_packed` 载荷。
 * 协议文档规定为 gzip，但部分 TDLib 客户端会发送 zlib 或裸 DEFLATE 流；
 * 因此先尝试 `unzipSync`（兼容 gzip/zlib），失败后回退到 `inflateRawSync`，并统一限制解压后大小防止内存炸弹。
 */
export function unpackPackedData(packedData: Uint8Array): Uint8Array {
  const options = { maxOutputLength: MAX_PACKED_DATA_UNPACKED_SIZE }
  const asBytes = (buf: Buffer) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  try {
    return asBytes(unzipSync(packedData, options))
  } catch (wrappedError) {
    try {
      return asBytes(inflateRawSync(packedData, options))
    } catch (rawError) {
      throw new AggregateError([wrappedError, rawError], 'Unable to decompress gzip_packed payload as gzip, zlib, or raw DEFLATE')
    }
  }
}

// 会改变 auth key 关联身份的方法需按收包顺序串行执行，后续普通 RPC 需等待前置身份切换完成
const AUTHORIZATION_TRANSITION_METHODS = new Set([
  'auth.bindTempAuthKey',
  'auth.signIn',
  'auth.checkPassword',
  'auth.importAuthorization',
  'auth.logOut',
  'auth.exportLoginToken',
  'auth.importLoginToken',
])

const NO_ACK_MESSAGES = new Set([
  'mt_msgs_ack',
  'mt_http_wait',
  'mt_bad_msg_notification',
  'mt_bad_server_salt',
  'mt_msgs_all_info',
  'mt_msgs_state_info',
  'mt_msg_detailed_info',
  'mt_msg_new_detailed_info',
])

class ResumeStoredAuthKey extends Error {
  constructor(
    readonly keyId: Uint8Array,
    readonly record: StoredAuthKey,
    readonly encryptedFrames: Uint8Array[],
  ) {
    super('resume stored auth key')
  }
}

class UnknownStoredAuthKey extends Error {
  constructor(readonly keyId: Uint8Array) {
    super('unknown or expired auth key')
  }
}

function boolBytes(value: boolean): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, value ? BOOL_TRUE_ID : BOOL_FALSE_ID, true)
  return b
}

export interface ServerSessionOptions {
  context: Context
  connection: ServerConnection
  crypto: ICryptoProvider
  readerMap: TlReaderMap
  writerMap: TlWriterMap
  log: Logger
  rsaPrivateKey: KeyObject | string
  rsaKeyFingerprint: Long
  dispatchRpc: (rpc: ServerRpcContext, request: tl.RpcMethod) => Promise<RpcResult>
  /**
   * 已授权且带 updates 流的连接静默超过该时长后再次收到 RPC，视为客户端从休眠/后台冻结恢复，
   * 在响应后主动推 `updatesTooLong` 让它补差（默认 120s）。
   */
  clientResumeGapMs?: number
  keyStore?: AuthKeyStore
  getPlatformData?: <T>(authKeyId: Uint8Array) => T | null
  setPlatformData?: (authKeyId: Uint8Array, data: unknown) => void
  onApiLayer?: (authKeyId: Uint8Array, layer: number, clientInfo?: MtprotoClientInfo) => void
  getApiLayer?: (authKeyId: Uint8Array, clientInfo?: MtprotoClientInfo) => number | undefined
  onLoginTokenIssued?: (authKeyId: Uint8Array, token: Uint8Array, origin: ServerConnection) => void
  dependencyRegistry?: RpcDependencyRegistry
  pqChallenges?: PqChallengeStore
}

/** 单个客户端连接对应的服务端 MTProto 会话 */
export class ServerSession {
  private readonly _context: Context
  private readonly _connection: ServerConnection
  private readonly _connectionId: string
  private readonly _crypto: ICryptoProvider
  private readonly _readerMap: TlReaderMap
  private readonly _writerMap: TlWriterMap
  private readonly _log: Logger
  private readonly _rsaPrivateKey: KeyObject | string
  private readonly _rsaKeyFingerprint: Long
  private readonly _dispatchRpc: (rpc: ServerRpcContext, request: tl.RpcMethod) => Promise<RpcResult>
  private readonly _keyStore?: AuthKeyStore
  private readonly _getPlatformData: <T>(authKeyId: Uint8Array) => T | null
  private readonly _setPlatformData: (authKeyId: Uint8Array, data: unknown) => void
  private readonly _onApiLayer?: ServerSessionOptions['onApiLayer']
  private readonly _getApiLayer?: ServerSessionOptions['getApiLayer']
  private readonly _onLoginTokenIssued?: ServerSessionOptions['onLoginTokenIssued']
  private readonly _dependencyRegistry?: RpcDependencyRegistry
  private readonly _pqChallenges: PqChallengeStore

  private _permAuthKey: ServerAuthKey
  /** PFS 临时 auth key（通过 auth.bindTempAuthKey 绑定到永久 key 后用于加解密） */
  private _tempAuthKey: ServerAuthKey | null = null
  private _msgIdGen = new ServerMessageIdGenerator()
  private _sessionId: Long | null = null
  private _serverSalt = Long.ZERO
  private _authorized = false
  private _loginToken: Uint8Array | null = null
  private _loginTokenExpiresAt: number | null = null
  private _apiLayer: number | null = null
  private _clientInfo: MtprotoClientInfo | undefined
  private _responseWriterMap: TlWriterMap
  private _responseAdapter: ApiLayerResponseAdapter = { schemaLayer: null, adapt: value => value }
  private _pendingUpdates: Array<{ update: tl.TypeUpdates, clientSessionId?: Long }> = []
  private _acceptsUpdates = false
  private _updateSessionId: Long | null = null
  private _lastRpcAt: number | null = null
  private readonly _clientResumeGapMs: number
  private _queuedAcks = new Map<string, { sessionId: Long, msgIds: Long[], ids: Set<string> }>()
  private _scheduledAckFlushes = new Set<string>()
  private _futureSalts: { validSince: number, validUntil: number, salt: Long }[] = []
  private _msgHandler: ((data: Uint8Array) => void) | null = null
  /** 握手阶段预留入口，确保首包通过异步中间件期间到达的后续明文握手帧不会启动第二个握手状态机 */
  private _handshakeIngress: {
    pending: Uint8Array[]
    handler: ((data: Uint8Array) => void) | null
  } | null = null
  private _abortHandshake: ((error: Error) => void) | null = null
  private _packetSequence = 0
  private _frameQueue: Uint8Array[] = []
  private _queuedFrameBytes = 0
  private _drainingFrames = false
  private _frameReadPaused = false
  private _authResume: { key: string, promise: Promise<boolean> } | null = null
  private _processingMessages = new Map<string, Promise<void>>()
  private _completedMessageIds = new Set<string>()
  private _activeRpcCount = 0
  private _rpcWaiters: Array<(release: (() => void) | null) => void> = []
  private _rpcReadPaused = false
  private _disposed = false
  private _authorizationTransitionProcessing: Promise<void> = Promise.resolve()

  constructor(options: ServerSessionOptions) {
    this._context = options.context
    this._connection = options.connection
    this._connectionId = 'mtprotoConnection' in options.context ? options.context.mtprotoConnection.id : 'unknown'
    this._crypto = options.crypto
    this._readerMap = options.readerMap
    this._writerMap = options.writerMap
    this._log = options.log
    this._rsaPrivateKey = options.rsaPrivateKey
    this._rsaKeyFingerprint = options.rsaKeyFingerprint
    this._dispatchRpc = options.dispatchRpc
    this._clientResumeGapMs = options.clientResumeGapMs ?? DEFAULT_CLIENT_RESUME_GAP_MS
    this._keyStore = options.keyStore
    this._onApiLayer = options.onApiLayer
    this._getApiLayer = options.getApiLayer
    this._onLoginTokenIssued = options.onLoginTokenIssued
    this._dependencyRegistry = options.dependencyRegistry
    this._pqChallenges = options.pqChallenges ?? new PqChallengeStore()
    if (options.getPlatformData && options.setPlatformData) {
      this._getPlatformData = options.getPlatformData
      this._setPlatformData = options.setPlatformData
    } else {
      const local = new Map<string, unknown>()
      this._getPlatformData = <T>(id: Uint8Array) => (local.get(hex.encode(id)) as T | undefined) ?? null
      this._setPlatformData = (id, data) => { local.set(hex.encode(id), data) }
    }
    this._permAuthKey = new ServerAuthKey(this._crypto, this._log, this._readerMap)
    this._responseWriterMap = this._writerMap
  }

  private get _sendKey(): ServerAuthKey {
    return this._tempAuthKey?.ready ? this._tempAuthKey : this._permAuthKey
  }

  private _hasDebugListeners(): boolean {
    return hasListeners(this._context, 'mtproto/debug')
  }

  start(): void {
    if (this._msgHandler) return
    const onMsg = (data: Uint8Array) => this._enqueueRawFrame(data)
    this._msgHandler = onMsg
    this._context.effect(() => {
      const dispose = this._connection.listen(onMsg)
      return () => {
        this._disposed = true
        this._frameQueue = []
        this._queuedFrameBytes = 0
        this._abortHandshake?.(new RpcConnectionClosedError())
        this._abortHandshake = null
        this._releasePendingRpcWaiters()
        this._queuedAcks.clear()
        this._scheduledAckFlushes.clear()
        dispose()
        if (this._msgHandler === onMsg) this._msgHandler = null
      }
    }, 'mtproto.session.frames')
  }

  /** 向客户端推送 Update（尚未协商出 API layer 时先入队暂存） */
  sendUpdate(update: tl.TypeUpdates, clientSessionId?: Long): void {
    this._clearExpiredLoginToken()
    if (!this._authorized || this._loginToken !== null) return
    const targetSessionId = clientSessionId ?? this._updateSessionId ?? this._sessionId ?? undefined
    if (this._apiLayer === null) {
      if (this._pendingUpdates.length >= MAX_PENDING_UPDATES) {
        this._log.warn('[%s] client API layer was not negotiated before update queue overflow; closing connection', this._connectionId)
        this._pendingUpdates = []
        this._connection.close()
        return
      }
      this._pendingUpdates.push({ update, clientSessionId: targetSessionId })
      this._log.debug('[%s] queued server update until client API layer is negotiated (pending=%d)', this._connectionId, this._pendingUpdates.length)
      return
    }
    if (!targetSessionId) {
      this._log.debug('[%s] dropping server update before the client establishes an MTProto session', this._connectionId)
      return
    }
    const adapted = this._responseAdapter.adapt(update)
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._responseWriterMap, adapted), true, adapted, targetSessionId)
  }

  private _clearLoginToken(): void {
    this._loginToken = null
    this._loginTokenExpiresAt = null
  }

  private _clearExpiredLoginToken(): void {
    if (this._loginTokenExpiresAt !== null && this._loginTokenExpiresAt <= Math.floor(Date.now() / 1_000)) {
      this._clearLoginToken()
    }
  }

  supersedeLoginToken(token: Uint8Array): void {
    if (this._loginToken && !typed.equal(this._loginToken, token)) this._clearLoginToken()
  }

  /** 推送二维码登录确认所需的 `updateLoginToken` */
  sendLoginTokenUpdate(token: Uint8Array): boolean {
    this._clearExpiredLoginToken()
    if (
      !this._authorized
      || !this._loginToken
      || !typed.equal(this._loginToken, token)
      || this._apiLayer === null
      || this._sessionId === null
      || this._connection.closed
    ) return false
    const update: tl.TypeUpdates = {
      _: 'updateShort', update: { _: 'updateLoginToken' }, date: Math.floor(Date.now() / 1_000),
    }
    const adapted = this._responseAdapter.adapt(update)
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._responseWriterMap, adapted), true, adapted, this._sessionId)
    return true
  }

  get authKeyId(): Uint8Array | null {
    return this._permAuthKey.ready ? this._permAuthKey.id : null
  }

  get apiLayer(): number | null {
    return this._apiLayer
  }

  /** 本连接通过 initConnection 声明的客户端身份，用于跨连接共享 API layer。 */
  get clientInfo(): MtprotoClientInfo | undefined {
    return this._clientInfo
  }

  get acceptsUpdates(): boolean {
    return this._acceptsUpdates
  }

  get connection(): ServerConnection {
    return this._connection
  }

  /** 采用另一条连接（同 auth key 或同客户端）已经协商出的 API layer。 */
  applyApiLayer(layer: number): void {
    this._setApiLayer(layer, false)
  }

  private _enqueueRawFrame(data: Uint8Array): void {
    if (this._disposed || this._connection.closed) return
    // 握手期间后续帧直接交由 _handshakeIngress 处理，避免进入单线程 _frameQueue 阻塞 recvPlain()
    const activeHandshake = this._handshakeIngress
    if (activeHandshake) {
      const owned = new Uint8Array(data)
      if (activeHandshake.handler) activeHandshake.handler(owned)
      else activeHandshake.pending.push(owned)
      return
    }
    if (
      this._frameQueue.length >= MAX_QUEUED_FRAMES
      || this._queuedFrameBytes + data.byteLength > MAX_QUEUED_FRAME_BYTES
    ) {
      this._log.warn(
        '[%s] incoming MTProto frame queue overflow (%d frames, %d bytes); closing connection',
        this._connectionId, this._frameQueue.length, this._queuedFrameBytes,
      )
      this._connection.close()
      return
    }

    this._frameQueue.push(data)
    this._queuedFrameBytes += data.byteLength
    this._updateFrameReadPressure()
    if (!this._drainingFrames) void this._drainRawFrames()
  }

  private async _drainRawFrames(): Promise<void> {
    if (this._drainingFrames) return
    this._drainingFrames = true
    try {
      while (!this._disposed && !this._connection.closed) {
        const data = this._frameQueue.shift()
        if (!data) break
        this._queuedFrameBytes -= data.byteLength
        this._updateFrameReadPressure()
        try {
          await this._onRawData(data)
        } catch (err) {
          this._log.error('[%s] unhandled error in message processing: %s', this._connectionId, err)
        }
      }
    } finally {
      this._drainingFrames = false
      this._updateFrameReadPressure()
      if (!this._disposed && !this._connection.closed && this._frameQueue.length) {
        void this._drainRawFrames()
      }
    }
  }

  private _updateFrameReadPressure(): void {
    if (
      !this._frameReadPaused
      && (this._frameQueue.length >= FRAME_READ_PAUSE_COUNT || this._queuedFrameBytes >= FRAME_READ_PAUSE_BYTES)
    ) {
      this._frameReadPaused = true
      this._connection.pauseReading()
    } else if (
      this._frameReadPaused
      && this._frameQueue.length <= FRAME_READ_RESUME_COUNT
      && this._queuedFrameBytes <= FRAME_READ_RESUME_BYTES
    ) {
      this._frameReadPaused = false
      if (!this._rpcReadPaused) this._connection.resumeReading()
    }
  }

  private async _onRawData(data: Uint8Array): Promise<void> {
    const activeHandshake = this._handshakeIngress
    if (activeHandshake) {
      if (activeHandshake.handler) activeHandshake.handler(data)
      else activeHandshake.pending.push(data)
      return
    }

    const mayEnterHandshake = !this._authorized || data.subarray(0, 8).every(byte => byte === 0)
    const handshakeIngress = mayEnterHandshake
      ? { pending: [] as Uint8Array[], handler: null as ((data: Uint8Array) => void) | null }
      : null
    if (handshakeIngress) this._handshakeIngress = handshakeIngress

    try {
      if (hasListeners(this._context, 'mtproto/packet')) {
        const packet: MtprotoPacketScope = {
          connection: this._context.mtprotoConnection,
          sequence: ++this._packetSequence,
          data,
        }
        const packetCtx = this._context.extend({ mtprotoPacket: packet })
        await packetCtx.waterfall(packetCtx, 'mtproto/packet', packet, () => this._processRawData(data, packetCtx))
      } else {
        await this._processRawData(data, this._context)
      }
    } finally {
      if (handshakeIngress && this._handshakeIngress === handshakeIngress) {
        this._handshakeIngress = null
        for (const pending of handshakeIngress.pending.splice(0)) {
          this._onRawData(pending).catch((err) => {
            this._log.error('[%s] unhandled error in deferred message processing: %s', this._connectionId, err)
          })
        }
      }
    }
  }

  private async _processRawData(data: Uint8Array, packetCtx: Context): Promise<void> {
    const keyId = data.subarray(0, 8)
    const isPlain = keyId.every(b => b === 0)

    if (!this._authorized) {
      if (!isPlain) {
        if (await this._resumeStoredAuthKey(keyId)) {
          await this._processRawData(data, packetCtx)
        } else {
          this._sendAuthKeyNotFound(keyId)
        }
        return
      }
      await this._runHandshake(data, false)
      return
    }

    // 已授权连接上再次收到 auth_key_id = 0，表示客户端发起第二次明文握手以协商 PFS 临时密钥
    if (isPlain) {
      const object = new TlBinaryReader(this._readerMap, data, 20).object() as mtp.TlObject
      if (object._ === 'mt_msgs_ack') {
        this._capturePlain(data, 'client->server')
        this._log.debug('[%s] ignoring plaintext msgs_ack after handshake', this._connectionId)
        return
      }
      if (this._tempAuthKey?.ready) {
        this._log.warn('[%s] unexpected plaintext frame after temp key established, ignoring', this._connectionId)
        return
      }
      await this._runHandshake(data, true)
      return
    }

    const key = this._permAuthKey.match(keyId)
      ? this._permAuthKey
      : (this._tempAuthKey?.match(keyId) ? this._tempAuthKey : null)
    if (!key) {
      this._log.warn('[%s] received message with unknown auth key id: %s', this._connectionId, hex.encode(keyId))
      return
    }

    // 同一连接可能携带多个客户端 sessionId（如 PFS 绑定会话与 API 会话），按请求自身的 sessionId 原路回包
    key.decryptMessage(data, null, (msgId, seqNo, reader, clientSessionId) => {
      this._sessionId = clientSessionId
      this._handleDecryptedMessage(msgId, seqNo, reader, clientSessionId, packetCtx).catch((err) => {
        this._log.error('[%s] error handling message %s: %s', this._connectionId, msgId.toString(16), err)
      })
    })
  }

  private _resumeStoredAuthKey(keyId: Uint8Array): Promise<boolean> {
    if (this._authorized) {
      return Promise.resolve(this._permAuthKey.match(keyId) || Boolean(this._tempAuthKey?.match(keyId)))
    }

    const key = hex.encode(keyId)
    if (this._authResume) {
      if (this._authResume.key === key) return this._authResume.promise
      return this._authResume.promise.then(() => (
        this._permAuthKey.match(keyId) || Boolean(this._tempAuthKey?.match(keyId))
      ))
    }

    const promise = (async () => {
      const stored = await this._keyStore?.get(keyId)
      return Boolean(stored && await this._adoptStoredAuthKey(keyId, stored))
    })().finally(() => {
      if (this._authResume?.promise === promise) this._authResume = null
    })
    this._authResume = { key, promise }
    return promise
  }

  /** 执行单次明文 DH 握手（`isTemp` 标识是否为已授权连接上的第二次 PFS 握手） */
  private async _runHandshake(data: Uint8Array, isTemp: boolean): Promise<void> {
    const label = isTemp ? 'temp-key' : 'perm-key'
    this._log.debug('[%s] %s handshake starting (%d bytes)', this._connectionId, label, data.length)

    const ingress = this._handshakeIngress ?? {
      pending: [] as Uint8Array[],
      handler: null as ((data: Uint8Array) => void) | null,
    }
    this._handshakeIngress = ingress
    const unencryptedQueue: Uint8Array[] = [data]
    const encryptedFrames: Uint8Array[] = []
    let handshakeError: Error | null = null
    let resumeLookup: Promise<void> | null = null
    let waitingForMessage: {
      resolve: (data: Uint8Array) => void
      reject: (error: Error) => void
    } | null = null

    const interruptHandshake = (error: Error) => {
      if (handshakeError) return
      handshakeError = error
      if (waitingForMessage) {
        const waiter = waitingForMessage
        waitingForMessage = null
        waiter.reject(error)
      }
    }
    this._abortHandshake = interruptHandshake

    const tempHandler = (msg: Uint8Array) => {
      // 桌面端建立媒体连接时可能先发 req_pq 探测，随后在同一连接上直接复用缓存的加密 key
      const keyId = msg.subarray(0, 8)
      if (!isTemp && !keyId.every(b => b === 0)) {
        encryptedFrames.push(msg)
        if (!resumeLookup) {
          const storedKeyId = new Uint8Array(keyId)
          resumeLookup = (async () => {
            const stored = await this._keyStore?.get(storedKeyId)
            if (!stored) throw new UnknownStoredAuthKey(storedKeyId)
            interruptHandshake(new ResumeStoredAuthKey(storedKeyId, stored, encryptedFrames))
          })().catch((err) => {
            interruptHandshake(err instanceof Error ? err : new Error(String(err)))
          })
        }
        return
      }

      // 单个传输帧可能拼接多条明文消息：auth_key_id(8)=0 + msg_id(8) + length(4) + body
      let offset = 0
      while (offset + 20 <= msg.length) {
        let zeroKeyId = true
        for (let i = 0; i < 8; i++) {
          if (msg[offset + i] !== 0) { zeroKeyId = false; break }
        }
        if (!zeroKeyId) {
          this._log.warn('[%s] dropping encrypted frame during temp-key handshake (auth key id %s)', this._connectionId, hex.encode(msg.subarray(offset, offset + 8)))
          break
        }

        const msgEnd = 20 + new DataView(msg.buffer, msg.byteOffset + offset).getUint32(16, true)
        if (offset + msgEnd > msg.length) break
        const single = msg.subarray(offset, offset + msgEnd)
        if (waitingForMessage) {
          const waiter = waitingForMessage
          waitingForMessage = null
          waiter.resolve(single)
        } else {
          unencryptedQueue.push(single)
        }
        offset += msgEnd
      }
    }

    let resumed: ResumeStoredAuthKey | null = null
    try {
      ingress.handler = tempHandler
      for (const pending of ingress.pending.splice(0)) tempHandler(pending)

      const recvPlain = async (): Promise<Uint8Array> => {
        if (handshakeError) throw handshakeError
        if (this._disposed || this._connection.closed) throw new RpcConnectionClosedError()
        if (unencryptedQueue.length > 0) {
          const value = unencryptedQueue.shift()!
          this._capturePlain(value, 'client->server')
          return value
        }
        return new Promise((resolve, reject) => {
          waitingForMessage = {
            resolve: (value) => {
              this._capturePlain(value, 'client->server')
              resolve(value)
            },
            reject,
          }
        })
      }

      const sendPlain = async (message: mtp.TlObject): Promise<void> => {
        const length = TlSerializationCounter.countNeededBytes(this._writerMap, message)
        const writer = TlBinaryWriter.alloc(this._writerMap, length + 20)
        const messageId = this._msgIdGen.getMessageId()
        writer.long(Long.ZERO)
        writer.long(messageId)
        writer.uint(length)
        writer.object(message)
        this._capture('server->client', 'handshake', message, { messageId })
        this._connection.send(writer.result())
      }

      const result = await doServerAuthorization(
        this._crypto, this._readerMap, this._writerMap, this._log,
        this._rsaPrivateKey, this._rsaKeyFingerprint, sendPlain, recvPlain, this._pqChallenges,
      )

      this._msgIdGen.updateTimeOffset(result.timeOffset)
      if (isTemp && !result.temporary) {
        throw new Error('client requested a permanent key during a PFS handshake')
      }

      if (result.temporary) {
        // 媒体连接可能直接创建 PFS 临时 key，其对应的永久身份稍后通过 auth.bindTempAuthKey 加载
        this._tempAuthKey = new ServerAuthKey(this._crypto, this._log, this._readerMap)
        this._tempAuthKey.setup(result.authKey)
        this._serverSalt = result.serverSalt
        this._authorized = true
        this._log.info('[%s] temp-key (PFS) handshake complete, temp auth key id = %s', this._connectionId, hex.encode(this._tempAuthKey.id))
      } else {
        this._permAuthKey.setup(result.authKey)
        this._serverSalt = result.serverSalt
        this._authorized = true
        this._log.info('[%s] handshake complete, auth key id = %s', this._connectionId, hex.encode(this._permAuthKey.id))
        try {
          await this._keyStore?.save(this._permAuthKey.id, { key: result.authKey })
        } catch (err) {
          this._log.warn('[%s] failed to persist auth key: %s', this._connectionId, err instanceof Error ? err.message : err)
        }
      }

      if (this._futureSalts.length === 0) this._generateFutureSalts()
    } catch (err) {
      if (err instanceof ResumeStoredAuthKey) resumed = err
      else if (err instanceof UnknownStoredAuthKey) this._sendAuthKeyNotFound(err.keyId)
      else if (!(err instanceof RpcConnectionClosedError)) {
        this._log.error('[%s] %s handshake failed: %s', this._connectionId, label, err instanceof Error ? err.stack : err)
        this._connection.close()
      }
    } finally {
      ingress.handler = null
      if (this._abortHandshake === interruptHandshake) this._abortHandshake = null
    }

    if (resumed && !this._disposed) {
      if (!await this._adoptStoredAuthKey(resumed.keyId, resumed.record)) {
        this._sendAuthKeyNotFound(resumed.encryptedFrames[0].subarray(0, 8))
        return
      }
      for (const frame of resumed.encryptedFrames) await this._onRawData(frame)
    }
  }

  private async _adoptStoredAuthKey(keyId: Uint8Array, record: StoredAuthKey): Promise<boolean> {
    // 再次向存储核对记录，防止异步查询挂起期间已被并发吊销的 key 被采用
    const fresh = await this._keyStore?.get(keyId)
    if (!fresh || !typed.equal(fresh.key, record.key)) return false
    let permanent = fresh
    if (record.permanentKeyId) {
      if (!fresh.permanentKeyId || !typed.equal(fresh.permanentKeyId, record.permanentKeyId)) return false
      const loaded = await this._keyStore?.get(fresh.permanentKeyId)
      if (!loaded || loaded.permanentKeyId) return false
      permanent = loaded
      this._tempAuthKey = new ServerAuthKey(this._crypto, this._log, this._readerMap)
      this._tempAuthKey.setup(fresh.key)
      this._permAuthKey.setup(permanent.key)
      this._log.info('[%s] resumed temporary auth key %s for permanent key %s', this._connectionId, hex.encode(this._tempAuthKey.id), hex.encode(this._permAuthKey.id))
    } else {
      if (fresh.permanentKeyId) return false
      this._permAuthKey.setup(permanent.key)
      this._log.info('[%s] resumed permanent auth key %s', this._connectionId, hex.encode(this._permAuthKey.id))
    }
    this._generateFutureSalts()
    this._authorized = true
    if (permanent.apiLayer !== undefined) this._setApiLayer(permanent.apiLayer, false)
    return true
  }

  private _sendAuthKeyNotFound(keyId: Uint8Array): void {
    this._log.warn('[%s] client presented unknown or expired auth key id %s; sending -404', this._connectionId, hex.encode(keyId))
    const error = new Uint8Array(4)
    new DataView(error.buffer).setInt32(0, -404, true)
    this._connection.sendAndClose(error)
  }

  private async _handleDecryptedMessage(
    msgId: Long,
    seqNo: number,
    reader: TlBinaryReader,
    clientSessionId: Long = this._sessionId ?? Long.ZERO,
    packetCtx: Context = this._context,
  ): Promise<void> {
    const key = msgId.toString()
    let resolveCompletion!: () => void
    const completion = new Promise<void>((resolve) => { resolveCompletion = resolve })
    this._processingMessages.set(key, completion)
    const dependencyAuthKeyId = this.authKeyId
    if (dependencyAuthKeyId) this._dependencyRegistry?.register(dependencyAuthKeyId, msgId, completion)

    try {
      await this._processDecryptedMessage(msgId, seqNo, reader, clientSessionId, packetCtx)
    } finally {
      if (this._processingMessages.get(key) === completion) this._processingMessages.delete(key)
      rememberBounded(this._completedMessageIds, key, MAX_COMPLETED_MESSAGE_IDS)
      if (dependencyAuthKeyId) this._dependencyRegistry?.complete(dependencyAuthKeyId, msgId, completion)
      resolveCompletion()
    }
  }

  private async _processDecryptedMessage(
    msgId: Long,
    seqNo: number,
    reader: TlBinaryReader,
    clientSessionId: Long,
    packetCtx: Context = this._context,
  ): Promise<void> {
    this._msgIdGen.observeClientMsgId(msgId)

    let gzipNesting = 0
    // 逐层解包 gzip_packed 与 msg_container 传输信封
    for (;;) {
      const savedPos = reader.pos
      const constructorId = reader.uint()

      if (constructorId === 0x73f1f8dc) {
        const count = reader.uint()
        this._capture('client->server', 'message', { _: 'msg_container', count }, { messageId: msgId, seqNo })
        const processing: Promise<void>[] = []
        for (let i = 0; i < count; i++) {
          const innerMsgId = reader.long(true)
          const innerSeqNo = reader.uint()
          const innerBody = reader.raw(reader.uint())
          const innerReader = new TlBinaryReader(this._readerMap, innerBody)
          processing.push(
            this._handleDecryptedMessage(innerMsgId, innerSeqNo, innerReader, clientSessionId, packetCtx)
              .catch((error) => this._handleContainerMessageError(innerMsgId, innerSeqNo, innerBody, error, clientSessionId)),
          )
        }
        // 容器内的多条子请求并发执行，避免单个慢请求（如 upload.getFile）阻塞同批其他请求
        await Promise.all(processing)
        return
      }

      if (constructorId === GZIP_PACKED_ID) {
        if (gzipNesting >= MAX_GZIP_NESTING) throw new Error(`gzip_packed nesting exceeds ${MAX_GZIP_NESTING}`)
        reader = new TlBinaryReader(this._readerMap, unpackPackedData(reader.bytes()))
        gzipNesting += 1
        continue
      }

      reader.pos = savedPos
      break
    }

    const obj = this._unwrapGzipQueries(reader.object() as { _: string }, gzipNesting)
    const objId = obj._

    this._capture('client->server', 'message', obj, { messageId: msgId, seqNo })
    if (isDebugEnabled(this._log)) {
      this._log.debug('[%s] <<< %s (msg_id=%s, seq=%d)', this._connectionId, objId, msgId.toString(16), seqNo)
    }

    if (!NO_ACK_MESSAGES.has(objId)) this._queueAck(msgId, clientSessionId)

    switch (objId) {
      case 'mt_ping':
      case 'mt_ping_delay_disconnect':
        this._handlePing(msgId, (obj as unknown as mtp.RawMt_ping).pingId, clientSessionId)
        break
      case 'mt_msgs_ack':
        break
      case 'mt_get_future_salts':
        this._handleGetFutureSalts(msgId, obj as unknown as mtp.RawMt_get_future_salts, clientSessionId)
        break
      case 'mt_rpc_drop_answer':
        this._handleRpcDropAnswer(msgId, obj as unknown as mtp.RawMt_rpc_drop_answer)
        break
      case 'mt_msgs_state_req':
        this._handleMsgsStateReq(msgId, obj as unknown as mtp.RawMt_msgs_state_req, clientSessionId)
        break
      case 'mt_destroy_session':
        this._handleDestroySession(obj as unknown as mtp.RawMt_destroy_session, clientSessionId)
        break
      case 'mt_destroy_auth_key':
        this._handleDestroyAuthKey(clientSessionId)
        break
      default:
        if (isRpcRequestObject(objId)) {
          await this._enqueueRpcCall(msgId, obj as unknown as tl.RpcMethod, clientSessionId, packetCtx)
        } else if ((seqNo & 1) !== 0) {
          this._log.error('[%s] unhandled content-related message type %s (msg_id=%s, seq=%d); returning rpc_error', this._connectionId, objId, msgId.toString(16), seqNo)
          this._sendRpcResult(msgId, toRpcError(RpcErrors.notImplemented(objId)), objId, clientSessionId)
        } else {
          this._log.warn('[%s] unhandled non-content message type %s (msg_id=%s, seq=%d)', this._connectionId, objId, msgId.toString(16), seqNo)
        }
    }

    this._flushAcks(clientSessionId)
  }

  private _unwrapGzipQueries(obj: { _: string }, gzipNesting: number): { _: string } {
    if (obj._ === 'gzip_packed') {
      if (gzipNesting >= MAX_GZIP_NESTING) throw new Error(`gzip_packed nesting exceeds ${MAX_GZIP_NESTING}`)
      const unpacked = unpackPackedData((obj as unknown as { packedData: Uint8Array }).packedData)
      return this._unwrapGzipQueries(new TlBinaryReader(this._readerMap, unpacked).object() as { _: string }, gzipNesting + 1)
    }
    const wrapper = obj as unknown as { query?: { _: string } }
    if (wrapper.query && typeof wrapper.query === 'object' && typeof wrapper.query._ === 'string') {
      return { ...obj, query: this._unwrapGzipQueries(wrapper.query, gzipNesting) } as { _: string }
    }
    return obj
  }

  /** 容器内单条子消息解析或处理失败时仅对该子消息返回错误，不影响同容器内其他消息 */
  private _handleContainerMessageError(
    msgId: Long,
    seqNo: number,
    body: Uint8Array,
    error: unknown,
    clientSessionId: Long,
  ): void {
    const constructorId = body.length >= 4
      ? new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true)
      : null
    const constructor = constructorId === null ? 'truncated' : `0x${constructorId.toString(16).padStart(8, '0')}`
    const message = error instanceof Error ? error.message : String(error)
    this._log.error(
      '[%s] error handling container message %s (constructor=%s, seq=%d): %s',
      this._connectionId, msgId.toString(16), constructor, seqNo, message,
    )
    this._capture('client->server', 'message', { _: 'unparsed', constructorId, bytes: body.length }, {
      messageId: msgId, seqNo, error: message,
    })

    if ((seqNo & 1) === 0) return
    this._queueAck(msgId, clientSessionId)
    try {
      this._sendRpcResult(msgId, toRpcError(RpcErrors.badRequest('METHOD_INVALID')), constructor, clientSessionId)
    } catch (sendError) {
      this._log.error(
        '[%s] failed to return METHOD_INVALID for container message %s: %s',
        this._connectionId, msgId.toString(16), sendError instanceof Error ? sendError.message : String(sendError),
      )
    }
  }

  // ── Service message handlers ──

  private _handlePing(msgId: Long, pingId: Long, clientSessionId: Long): void {
    const pong: mtp.RawMt_pong = { _: 'mt_pong', msgId, pingId }
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._writerMap, pong), true, pong, clientSessionId)
  }

  private _handleGetFutureSalts(msgId: Long, req: mtp.RawMt_get_future_salts, clientSessionId: Long): void {
    if (this._futureSalts.length === 0) this._generateFutureSalts()
    const now = Math.floor(Date.now() / 1000)
    const count = Math.max(0, Math.min(req.num, this._futureSalts.length))
    const salts: mtp.RawMt_future_salt[] = this._futureSalts.slice(0, count).map((s) => ({
      _: 'mt_future_salt' as const, validSince: s.validSince, validUntil: s.validUntil, salt: s.salt,
    }))
    this._log.debug('[%s] get_future_salts: num=%d, returning %d salts, first=%o', this._connectionId, req.num, salts.length, salts[0])

    const response: mtp.RawMt_future_salts = { _: 'mt_future_salts', reqMsgId: msgId, now, salts }
    // mt_future_salts 中的 salts 是裸 vector（无 0x1CB5C415 前缀且元素无 constructor id），需手动序列化
    const writer = TlBinaryWriter.manual(20 + salts.length * 16)
    writer.uint(0xAE500895)
    writer.long(msgId)
    writer.uint(now)
    writer.uint(salts.length)
    for (const s of salts) {
      writer.uint(s.validSince)
      writer.uint(s.validUntil)
      writer.long(s.salt)
    }
    this._sendEncryptedMessage(writer.result(), false, response, clientSessionId)
  }

  private _handleMsgsStateReq(msgId: Long, req: mtp.RawMt_msgs_state_req, clientSessionId: Long): void {
    const info = new Uint8Array(req.msgIds.length).fill(0x01)
    const response: mtp.RawMt_msgs_state_info = { _: 'mt_msgs_state_info', reqMsgId: msgId, info }
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._writerMap, response), false, response, clientSessionId)
  }

  private _handleDestroySession(req: mtp.RawMt_destroy_session, clientSessionId: Long): void {
    const response: mtp.RawMt_destroy_session_ok = { _: 'mt_destroy_session_ok', sessionId: req.sessionId }
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._writerMap, response), false, response, clientSessionId)
  }

  private _handleDestroyAuthKey(clientSessionId: Long): void {
    const response: mtp.RawMt_destroy_auth_key_ok = { _: 'mt_destroy_auth_key_ok' }
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._writerMap, response), false, response, clientSessionId)
  }

  private async _handleBindTempAuthKey(
    req: tl.auth.RawBindTempAuthKeyRequest,
    apiLayer: number | null = null,
    clientInfo: MtprotoClientInfo | null = null,
  ): Promise<RpcResult> {
    const outcome = await bindTempAuthKey({
      req, permAuthKey: this._permAuthKey, tempAuthKey: this._tempAuthKey,
      crypto: this._crypto, readerMap: this._readerMap, log: this._log,
      connectionId: this._connectionId, keyStore: this._keyStore,
    })
    if ('error' in outcome) {
      if (outcome.close) this._connection.close()
      return outcome.error
    }
    if (outcome.permanent) {
      this._permAuthKey.setup(outcome.permanent.key)
      if (outcome.permanent.apiLayer !== undefined) this._setApiLayer(outcome.permanent.apiLayer, false)
      this._log.info('[%s] loaded permanent key %s for temp-key binding', this._connectionId, hex.encode(this._permAuthKey.id))
    }
    if (clientInfo) {
      this._clientInfo = clientInfo
      this._context.mtprotoConnection.clientInfo = clientInfo
    }
    if (apiLayer !== null) this._setApiLayer(apiLayer)
    this._log.info('[%s] temp key bound to perm key (temp id = %s)', this._connectionId, this._tempAuthKey ? hex.encode(this._tempAuthKey.id) : '')
    return { _: 'boolTrue' }
  }

  private async _enqueueRpcCall(
    msgId: Long,
    request: tl.RpcMethod,
    clientSessionId: Long,
    packetCtx: Context = this._context,
  ): Promise<void> {
    const unwrapped = unwrapRpcRequest(request)
    if (AUTHORIZATION_TRANSITION_METHODS.has(unwrapped.request._)) {
      const scheduled = this._authorizationTransitionProcessing.then(
        () => this._handleRpcCall(msgId, request, clientSessionId, unwrapped, packetCtx),
      )
      this._authorizationTransitionProcessing = scheduled.catch((err) => {
        this._log.error('[%s] error handling RPC message %s: %s', this._connectionId, msgId.toString(16), err)
      })
      await scheduled
      return
    }

    await this._authorizationTransitionProcessing
    await this._handleRpcCall(msgId, request, clientSessionId, unwrapped, packetCtx)
  }

  private async _handleRpcCall(
    msgId: Long,
    request: tl.RpcMethod,
    clientSessionId: Long,
    unwrapped: UnwrappedRpcRequest,
    packetCtx: Context = this._context,
  ): Promise<void> {
    if (this._connection.closed) return
    const method = unwrapped.request._
    const now = Date.now()
    this._context.mtprotoConnection.lastActiveAt = now
    // 客户端休眠/后台冻结时连接在服务端仍是「活着」的（推送会重置 socket 空闲超时，也不会关它），
    // 但客户端其实错过了静默期间收到的所有推送。它恢复后的第一条 RPC 就是补差时机：客户端自己
    // 不会知道 seq/pts 已落后（下次实时推送才跳号，若期间没有新消息就一直不补差）。这里按「带 updates
    // 流的已授权连接静默超过阈值」在响应后主动推 updatesTooLong，让客户端立即走 getDifference。
    const idleMs = this._lastRpcAt === null ? 0 : now - this._lastRpcAt
    const resumed = this._lastRpcAt !== null
      && idleMs >= this._clientResumeGapMs
      && this.authKeyId !== null
      && (this._acceptsUpdates || this._updateSessionId !== null)
      && !method.startsWith('updates.')
    this._lastRpcAt = now
    if (method !== 'auth.bindTempAuthKey') {
      if (unwrapped.clientInfo) {
        this._clientInfo = unwrapped.clientInfo
        this._context.mtprotoConnection.clientInfo = unwrapped.clientInfo
      }
      if (
        method === 'updates.getState'
        || method === 'updates.getDifference'
        || method === 'updates.getChannelDifference'
      ) {
        this._acceptsUpdates = true
        this._updateSessionId = clientSessionId
      }
      if (unwrapped.apiLayer !== null) {
        this._setApiLayer(unwrapped.apiLayer)
      } else if (this._apiLayer === null && this._permAuthKey.ready) {
        // 裸 RPC 不带 layer：先看这个 auth key 记过什么，再看同一客户端在别的连接上协商过什么。
        const inherited = this._getApiLayer?.(this._permAuthKey.id, this._clientInfo)
        if (inherited !== undefined) this._setApiLayer(inherited, false)
      }
    }

    let debugResult: RpcResult | undefined
    const afterResponse: Array<() => void | Promise<void>> = []
    const afterResponseSettled: Array<() => void | Promise<void>> = []
    if (resumed) {
      afterResponse.push(() => {
        this._log.info('[%s] client resumed after %d ms of silence; sending updatesTooLong', this._connectionId, idleMs)
        if (!this._connection.closed) this.sendUpdate({ _: 'updatesTooLong' }, clientSessionId)
      })
    }
    const execute = async (): Promise<RpcReply> => {
      const release = await this._acquireRpcSlot()
      if (!release) {
        if (this._disposed || this._connection.closed) throw new RpcConnectionClosedError()
        debugResult = toRpcError(new RpcError(500, 'SERVER_BUSY'))
        return this._buildRpcReply(msgId, debugResult, method)
      }
      try {
        const result = await this._executeRpcCall(
          msgId, unwrapped, clientSessionId, packetCtx, now, afterResponse, afterResponseSettled,
        )
        const resultKind = (result as { _: string })._
        if (method === 'auth.exportLoginToken' && resultKind === 'auth.loginToken') {
          this._loginToken = new Uint8Array((result as { token: Uint8Array }).token)
          this._loginTokenExpiresAt = (result as { expires: number }).expires
          this._onLoginTokenIssued?.(this._permAuthKey.id, this._loginToken, this._connection)
        } else if (resultKind === 'auth.authorization' || resultKind === 'auth.loginTokenSuccess') {
          this._clearLoginToken()
        }
        debugResult = result
        return this._buildRpcReply(msgId, result, method)
      } finally {
        release()
      }
    }

    let reply: RpcReply
    try {
      const authKeyId = this.authKeyId
      reply = authKeyId && method !== 'auth.bindTempAuthKey' && this._dependencyRegistry
        ? await this._dependencyRegistry.execute(authKeyId, msgId, this._rpcFingerprint(request), execute)
        : await execute()
    } catch (error) {
      if (error instanceof RpcConnectionClosedError) return
      if (!(error instanceof RpcReplayLimitError)) throw error
      this._log.warn('[%s] shared RPC replay registry is full; rejecting %s', this._connectionId, method)
      debugResult = toRpcError(new RpcError(500, 'SERVER_BUSY'))
      reply = this._buildRpcReply(msgId, debugResult, method)
    }

    const ok = reply.resultKind !== 'mt_rpc_error'
    let responseSettled: Promise<unknown> | undefined
    if (!this._connection.closed) {
      responseSettled = this._sendRpcReply(reply, clientSessionId, debugResult, ok)
      if (ok) await this._runPostResponse('after-response', method, afterResponse)
    }
    if (ok) {
      await responseSettled
      await this._runPostResponse('after-response-settled', method, afterResponseSettled)
    }
  }

  private async _runPostResponse(
    label: string,
    method: string,
    tasks: Array<() => void | Promise<void>>,
  ): Promise<void> {
    for (const task of tasks) {
      try {
        await task()
      } catch (error) {
        this._log.error(
          '[%s] %s task failed for %s: %s',
          this._connectionId, label, method, error instanceof Error ? error.stack ?? error.message : error,
        )
      }
    }
  }

  private async _executeRpcCall(
    msgId: Long,
    unwrapped: UnwrappedRpcRequest,
    clientSessionId: Long,
    packetCtx: Context,
    now: number,
    afterResponse: Array<() => void | Promise<void>>,
    afterResponseSettled: Array<() => void | Promise<void>>,
  ): Promise<RpcResult> {
    // 被 invokeWithLayer 包裹的 auth.bindTempAuthKey 必须先验证永久 key，再应用其声明的 apiLayer
    if (unwrapped.request._ === 'auth.bindTempAuthKey') {
      return this._handleBindTempAuthKey(
        unwrapped.request as tl.auth.RawBindTempAuthKeyRequest,
        unwrapped.apiLayer,
        unwrapped.clientInfo,
      )
    }
    if (this._apiLayer === null) {
      // 未通过 invokeWithLayer(initConnection(...)) 声明 API layer 时返回 CONNECTION_NOT_INITED 触发客户端重发初始化
      return toRpcError(RpcErrors.badRequest('CONNECTION_NOT_INITED'))
    }
    if (!await this._waitForRpcDependencies(msgId, unwrapped.afterMessageIds)) {
      return toRpcError(new RpcError(500, 'MSG_WAIT_FAILED'))
    }
    if (this._connection.closed) throw new RpcConnectionClosedError()

    const ctx = packetCtx.extend({
      mtprotoRpc: {
        connection: this._context.mtprotoConnection,
        request: unwrapped.request,
        messageId: msgId,
        receivedAt: now,
      },
      connection: this._connection,
      apiLayer: this._apiLayer,
      clientInfo: this._clientInfo,
      connectedAt: this._context.mtprotoConnection.connectedAt,
      lastActiveAt: now,
      authKeyId: this._permAuthKey.ready ? new Uint8Array(this._permAuthKey.id) : null,
      sessionId: clientSessionId,
      isAuthorized: this._authorized,
      sendUpdate: (update) => this.sendUpdate(update, clientSessionId),
      afterResponse: (task) => afterResponse.push(task),
      afterResponseSettled: (task) => afterResponseSettled.push(task),
      getPlatformData: <T>() => (this._permAuthKey.ready ? this._getPlatformData<T>(this._permAuthKey.id) : null) as T,
      setPlatformData: (data) => {
        if (!this._permAuthKey.ready) throw new Error('cannot attach backend data without a permanent auth key')
        this._setPlatformData(this._permAuthKey.id, data)
      },
    }) as unknown as ServerRpcContext

    return this._dispatchRpc(ctx, unwrapped.request)
  }

  private _acquireRpcSlot(): Promise<(() => void) | null> {
    if (this._disposed || this._connection.closed) return Promise.resolve(null)
    if (this._activeRpcCount < MAX_ACTIVE_RPCS_PER_CONNECTION) {
      this._activeRpcCount += 1
      return Promise.resolve(this._rpcSlotRelease())
    }
    if (this._rpcWaiters.length >= MAX_PENDING_RPCS_PER_CONNECTION) {
      this._log.warn('[%s] per-connection RPC queue overflow (%d active, %d pending)', this._connectionId, this._activeRpcCount, this._rpcWaiters.length)
      return Promise.resolve(null)
    }
    if (!this._rpcReadPaused && this._rpcWaiters.length >= RPC_READ_PAUSE_THRESHOLD) {
      this._rpcReadPaused = true
      this._connection.pauseReading()
    }
    return new Promise(resolve => this._rpcWaiters.push(resolve))
  }

  private _rpcSlotRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this._rpcWaiters.shift()
      if (next && !this._disposed && !this._connection.closed) {
        next(this._rpcSlotRelease())
      } else {
        this._activeRpcCount = Math.max(0, this._activeRpcCount - 1)
        next?.(null)
      }
      if (this._rpcReadPaused && this._rpcWaiters.length <= RPC_READ_RESUME_THRESHOLD) {
        this._rpcReadPaused = false
        if (!this._frameReadPaused) this._connection.resumeReading()
      }
    }
  }

  private _releasePendingRpcWaiters(): void {
    for (const resolve of this._rpcWaiters.splice(0)) resolve(null)
    this._activeRpcCount = 0
    this._rpcReadPaused = false
  }

  private _rpcFingerprint(request: tl.RpcMethod): string {
    const hash = createHash('sha256')
    const visit = (value: unknown): void => {
      if (value === null) return void hash.update('null;')
      if (value === undefined) return void hash.update('undefined;')
      if (Long.isLong(value)) return void hash.update(`long:${value.low}:${value.high}:${value.unsigned};`)
      if (value instanceof Uint8Array) {
        hash.update(`bytes:${value.byteLength}:`)
        hash.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        hash.update(';')
        return
      }
      if (Array.isArray(value)) {
        hash.update(`array:${value.length}:[`)
        for (const item of value) visit(item)
        hash.update('];')
        return
      }
      if (typeof value === 'object') {
        const record = value as Record<string, unknown>
        const keys = Object.keys(record).sort()
        hash.update(`object:${keys.length}:{`)
        for (const key of keys) {
          hash.update(`${key.length}:${key}=`)
          visit(record[key])
        }
        hash.update('};')
        return
      }
      hash.update(`${typeof value}:${String(value)};`)
    }
    visit(request)
    return hash.digest('hex').slice(0, 32)
  }

  private async _waitForRpcDependencies(msgId: Long, dependencies: readonly Long[]): Promise<boolean> {
    if (dependencies.length === 0) return true
    const waits: Promise<void>[] = []
    const missing: string[] = []
    const currentKey = msgId.toString()
    const dependencyAuthKeyId = this.authKeyId
    for (const dependency of dependencies) {
      const key = dependency.toString()
      if (key === currentKey) {
        missing.push(`0x${dependency.toString(16)} (self)`)
        continue
      }
      if (this._completedMessageIds.has(key)) continue
      if (dependencyAuthKeyId && this._dependencyRegistry?.completed(dependencyAuthKeyId, dependency)) continue
      const processing = this._processingMessages.get(key)
        ?? (dependencyAuthKeyId ? this._dependencyRegistry?.processing(dependencyAuthKeyId, dependency) : undefined)
      if (processing) waits.push(processing)
      else missing.push(`0x${dependency.toString(16)}`)
    }
    if (missing.length > 0) {
      this._log.error('[%s] invoke-after dependency unavailable for msg_id=%s: %s; returning MSG_WAIT_FAILED', this._connectionId, msgId.toString(16), missing.join(', '))
      return false
    }
    if (waits.length > 0) {
      if (isDebugEnabled(this._log)) {
        this._log.debug('[%s] waiting for %d invoke-after dependency message(s) before msg_id=%s', this._connectionId, waits.length, msgId.toString(16))
      }
      await Promise.all(waits)
    }
    return true
  }

  private _handleRpcDropAnswer(msgId: Long, request: mtp.RawMt_rpc_drop_answer): void {
    const result: mtp.TypeRpcDropAnswer = this._processingMessages.has(request.reqMsgId.toString())
      ? { _: 'mt_rpc_answer_dropped_running' }
      : { _: 'mt_rpc_answer_unknown' }
    this._sendRpcResult(msgId, result as unknown as tl.TlObject, request._)
  }

  // ── Sending ──

  private _setApiLayer(layer: number, publish = true): void {
    if (layer === this._apiLayer) return
    this._apiLayer = layer
    this._responseWriterMap = getApiLayerWriterMap(this._writerMap, layer)
    this._responseAdapter = getApiLayerResponseAdapter(layer)
    this._log.info('[%s] client API layer negotiated: %d (response schema layer %d)', this._connectionId, layer, resolveApiSchemaLayer(layer) ?? 0)
    if (publish && this._permAuthKey.ready) {
      this._onApiLayer?.(this._permAuthKey.id, layer, this._clientInfo)
    }
    const pending = this._pendingUpdates
    this._pendingUpdates = []
    for (const { update, clientSessionId } of pending) this.sendUpdate(update, clientSessionId)
  }

  private _sendRpcResult(
    reqMsgId: Long,
    result: RpcResult,
    method?: string,
    clientSessionId: Long = this._sessionId ?? Long.ZERO,
  ): void {
    this._sendRpcReply(this._buildRpcReply(reqMsgId, result, method), clientSessionId, result)
  }

  private _buildRpcReply(reqMsgId: Long, rawResult: RpcResult, method?: string): RpcReply {
    const result = this._responseAdapter.adapt(rawResult)
    const kind = (result as { _: string })._
    const resultBytes = kind === 'boolTrue' || kind === 'boolFalse'
      ? boolBytes(kind === 'boolTrue')
      : isBareVector(result)
        ? this._serializeBareVector(result)
        : TlBinaryWriter.serializeObject(this._responseWriterMap, result)

    const writer = TlBinaryWriter.manual(12 + resultBytes.length)
    writer.uint(RPC_RESULT_ID)
    writer.long(reqMsgId)
    writer.raw(resultBytes)

    const error = kind === 'mt_rpc_error' ? result as mtp.RawMt_rpc_error : undefined
    return {
      reqMsgId, body: writer.result(), method, resultKind: kind,
      errorCode: error?.errorCode, errorMessage: error?.errorMessage,
    }
  }

  private _sendRpcReply(
    reply: RpcReply,
    clientSessionId: Long,
    debugResult?: RpcResult,
    waitForTransport = false,
  ): Promise<unknown> | undefined {
    const settled = this._sendEncryptedMessage(
      reply.body,
      true,
      debugResult === undefined ? undefined : { _: 'rpc_result', reqMsgId: reply.reqMsgId, result: debugResult },
      clientSessionId,
      waitForTransport,
    )
    if (reply.resultKind === 'mt_rpc_error') {
      const errorMessage = reply.errorMessage ?? 'INTERNAL'
      const level = errorMessage.startsWith('METHOD_NOT_IMPLEMENTED:') ? 'warn' : 'error'
      this._log[level](
        '[%s] >>> rpc_error for %s (%s): %d %s',
        this._connectionId, reply.reqMsgId.toString(16), reply.method ?? 'unknown', reply.errorCode ?? 500, errorMessage,
      )
    } else if (isDebugEnabled(this._log)) {
      this._log.debug('[%s] >>> rpc_result for %s: %s', this._connectionId, reply.reqMsgId.toString(16), reply.resultKind)
    }
    return settled ?? Promise.resolve()
  }

  /** 序列化裸 `Vector<X>`：`0x1cb5c415` + count + 元素列表 */
  private _serializeBareVector(vec: BareVector): Uint8Array {
    const serialized: Uint8Array[] = []
    let size = 8
    for (const item of vec.items) {
      const b = TlBinaryWriter.serializeObject(this._responseWriterMap, item)
      serialized.push(b)
      size += b.length
    }
    const writer = TlBinaryWriter.manual(size)
    writer.uint(VECTOR_ID)
    writer.uint(vec.items.length)
    for (const b of serialized) writer.raw(b)
    return writer.result()
  }

  /** 封装 `msg_id + seq_no + length` 头部后加密发送 */
  private _sendEncryptedMessage(
    body: Uint8Array,
    isContentRelated: boolean,
    payload?: unknown,
    clientSessionId: Long = this._sessionId ?? Long.ZERO,
    waitForTransport = false,
  ): Promise<unknown> | undefined {
    const msgId = this._msgIdGen.getMessageId()
    const seqNo = this._msgIdGen.getSeqNo(isContentRelated)

    const writer = TlBinaryWriter.manual(16 + body.length)
    writer.long(msgId)
    writer.uint(seqNo)
    writer.uint(body.length)
    writer.raw(body)

    const encrypted = this._sendKey.encryptMessage(writer.result(), this._serverSalt, clientSessionId)
    if (this._hasDebugListeners()) {
      this._capture('server->client', 'message', payload ?? this._decodeDebugBody(body), {
        messageId: msgId, seqNo,
      }, clientSessionId)
    }
    if (waitForTransport) return this._connection.sendAndWait(encrypted)
    this._connection.send(encrypted)
  }

  private _capturePlain(data: Uint8Array, direction: MtprotoDebugEvent['direction']): void {
    if (!this._hasDebugListeners()) return
    try {
      const payload = new TlBinaryReader(this._readerMap, data, 20).object()
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
      const messageId = new Long(view.getInt32(8, true), view.getInt32(12, true))
      this._capture(direction, 'handshake', payload, { messageId })
    } catch (error) {
      this._capture(direction, 'handshake', { _: 'unparsed', bytes: data.length }, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private _decodeDebugBody(body: Uint8Array): unknown {
    try {
      return new TlBinaryReader(this._readerMap, body).object()
    } catch {
      const constructorId = body.length >= 4
        ? new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true)
        : null
      return { _: 'unparsed', constructorId, bytes: body.length }
    }
  }

  private _capture(
    direction: MtprotoDebugEvent['direction'],
    phase: MtprotoDebugEvent['phase'],
    payload: unknown,
    extra: Pick<MtprotoDebugEvent, 'messageId' | 'seqNo' | 'error'> = {},
    clientSessionId: Long = this._sessionId ?? Long.ZERO,
  ): void {
    if (!this._hasDebugListeners()) return
    try {
      this._context.emit('mtproto/debug', {
        direction,
        phase,
        connectionId: this._connectionId,
        timestamp: Date.now(),
        authKeyId: this._sendKey.ready ? new Uint8Array(this._sendKey.id) : null,
        sessionId: clientSessionId,
        payload,
        ...extra,
      })
    } catch (error) {
      this._log.warn('[%s] MTProto debug listener failed: %s', this._connectionId, error instanceof Error ? error.message : error)
    }
  }

  // ── Acks ──

  private _queueAck(msgId: Long, clientSessionId: Long): void {
    const key = clientSessionId.toString()
    let queued = this._queuedAcks.get(key)
    if (!queued) this._queuedAcks.set(key, queued = { sessionId: clientSessionId, msgIds: [], ids: new Set() })
    const messageKey = msgId.toString()
    if (queued.ids.has(messageKey)) return
    queued.ids.add(messageKey)
    queued.msgIds.push(msgId)
    if (queued.msgIds.length >= 10) {
      this._flushAcks(clientSessionId)
      return
    }
    if (this._scheduledAckFlushes.has(key)) return
    this._scheduledAckFlushes.add(key)
    queueMicrotask(() => {
      this._scheduledAckFlushes.delete(key)
      if (!this._disposed && !this._connection.closed) this._flushAcks(clientSessionId)
    })
  }

  private _flushAcks(clientSessionId: Long): void {
    const key = clientSessionId.toString()
    const queued = this._queuedAcks.get(key)
    if (!queued?.msgIds.length) return
    this._queuedAcks.delete(key)
    this._scheduledAckFlushes.delete(key)
    const ack: mtp.RawMt_msgs_ack = { _: 'mt_msgs_ack', msgIds: queued.msgIds }
    this._sendEncryptedMessage(TlBinaryWriter.serializeObject(this._writerMap, ack), false, ack, queued.sessionId)
  }

  // ── Future salts ──

  private _generateFutureSalts(): void {
    const now = Math.floor(Date.now() / 1000)
    this._futureSalts = []
    for (let i = 0; i < 64; i++) {
      const validSince = now + i * 1800
      const dv = typed.toDataView(this._crypto.randomBytes(8))
      this._futureSalts.push({ validSince, validUntil: validSince + 1800, salt: new Long(dv.getInt32(0, true), dv.getInt32(4, true)) })
    }
    this._serverSalt = this._futureSalts[0].salt
  }
}
