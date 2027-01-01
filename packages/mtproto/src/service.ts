import { createPrivateKey, type KeyObject } from 'node:crypto'
import { Server } from 'node:net'
import { resolve } from 'node:path'
import { Context, Service, type Fiber, type Logger } from 'cordis'
import type {} from '@cordisjs/plugin-server'
import type {} from '@cordisjs/plugin-timer'
import { hex, typed } from '@fuman/utils'
import { __tlWriterMap, type ICryptoProvider } from '@mtcute/core/utils.js'
import type { tl } from '@mtcute/core'
import type { TlReaderMap, TlWriterMap } from '@mtcute/tl-runtime'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import Long from 'long'
import z from 'schemastery'
import { getServerReaderMap } from './rpc/server-reader-map.js'
import { ServerConnection, type ServerTransportSocket } from './transport/server-connection.js'
import { listenNetServer, listenWebSocketServer, WebSocketBridge, type WebSocketServerHandle } from './transport/ws-server.js'
import { ServerSession } from './session/server-session.js'
import { RpcDependencyRegistry } from './session/rpc-registry.js'
import { PqChallengeStore } from './session/server-authorization.js'
import {
  AuthKeyStorePublishedError, FileAuthKeyStore, MemoryAuthKeyStore, type AuthKeyStore,
} from './session/auth-key-store.js'
import type { Awaitable, RpcHandler, RpcResult } from './rpc/protocol.js'
import {
  hasListeners, type MtprotoClientInfo, type MtprotoConnectionScope, type MtprotoTrafficSample, type ServerRpcContext,
} from './rpc/context.js'
import { invokeRpc, registerRpcRoute } from './rpc/router.js'
import { generateRsaKeyPair, loadOrCreateRsaKeyPair, type ServerRsaKey } from './crypto/rsa-keygen.js'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export const AUTH_KEY_DATA_IDLE_TTL_MS = 5 * 60_000
export const authKeyIdHex = (authKeyId: Uint8Array): string => hex.encode(authKeyId)

export interface MtprotoConfig {
  /** TCP 监听端口（默认 4430；0 表示随机端口） */
  port?: number
  /** 浏览器客户端使用的独立 WebSocket 端口（不传则禁用；0 表示随机端口） */
  wsPort?: number
  /** 在宿主 Cordis HTTP 服务上挂载同源 MTProto-over-WebSocket 的路径 */
  wsPath?: string
  /** 监听地址（默认 127.0.0.1） */
  host?: string
  /** 加密实现（默认 NodeCryptoProvider） */
  crypto?: ICryptoProvider
  /** 服务端 RSA 密钥对（若与 rsaKeyPath 均未指定则自动生成） */
  rsaKey?: ServerRsaKey
  /** RSA 密钥对 JSON 持久化路径（公钥 PEM 同步写入 `<path>.pem`） */
  rsaKeyPath?: string
  /** TL reader map（默认使用包含 RPC 方法请求的服务端 reader map） */
  readerMap?: TlReaderMap
  /** TL writer map（默认使用 mtcute 内置实例） */
  writerMap?: TlWriterMap
  /** auth key 持久化文件路径（默认仅存内存） */
  authKeyStorePath?: string
  /** 自定义 auth key 存储实例（优先于 authKeyStorePath） */
  authKeyStore?: AuthKeyStore
  /** 自定义 Cordis 日志器（默认 `ctx.logger('mtproto')`） */
  log?: Logger
  /** 全局最大并发 TCP 连接数（默认 256） */
  maxConnections?: number
  /** 单 IP 最大并发 TCP 连接数（默认 64） */
  maxConnectionsPerIp?: number
  /** 连接空闲超时毫秒数（默认 10 分钟；0 表示禁用） */
  connectionIdleTimeoutMs?: number
  /** TCP keepalive 首次探测延迟毫秒数（默认 60 秒） */
  keepAliveInitialDelayMs?: number
  /** 带 updates 流的已授权连接静默超过该时长后再来 RPC 时补发 updatesTooLong（默认 2 分钟） */
  clientResumeGapMs?: number
}

export const Config = z.object({
  port: z.natural().max(65_535).default(4430),
  wsPort: z.natural().max(65_535),
  wsPath: z.string(),
  host: z.string().default('127.0.0.1'),
  rsaKeyPath: z.string(),
  authKeyStorePath: z.string(),
  maxConnections: z.natural().min(1).max(65_535).default(256),
  maxConnectionsPerIp: z.natural().min(1).max(65_535).default(64),
  connectionIdleTimeoutMs: z.natural().max(86_400_000).default(600_000),
  keepAliveInitialDelayMs: z.natural().max(86_400_000).default(60_000),
  clientResumeGapMs: z.natural().max(86_400_000).default(120_000),
}).i18n({
  'en-US': enUS,
  'zh-CN': zhCN,
})

const STALL_TIMEOUT_MS = 30_000
const STALL_WATCH_INTERVAL_MS = 5_000
const MAX_CLIENT_API_LAYERS = 4096

interface ConnectionEntry {
  connectionId: string
  remoteAddress: string
  remotePort?: number
  connectedAt: number
  fiber?: Fiber
  session?: ServerSession
}

function connectionFiber(ctx: Context, config: { open(ctx: Context): void | (() => void | Promise<void>) }) {
  return config.open(ctx)
}

/**
 * 基于 Cordis 的 MTProto 服务端。
 *
 * 每个客户端连接运行在独立的子 Fiber 中，RPC 通过 `mtproto/rpc` 与按方法名分桶的
 * `mtproto/rpc:${method}` Cordis 事件在派生上下文上派发，协议扩展点同样通过 Cordis 事件触发。
 */
export class Mtproto extends Service {
  static inject = ['timer']
  static Config = Config
  rsaKey!: ServerRsaKey

  private readonly _crypto: ICryptoProvider
  private readonly _readerMap: TlReaderMap
  private readonly _writerMap: TlWriterMap
  private readonly _log: Logger
  private readonly _authKeyData = new Map<string, { data: unknown, lastUsed: number }>()
  private readonly _connections = new Map<ServerTransportSocket, ConnectionEntry>()
  private readonly _authApiLayers = new Map<string, number>()
  /** 按客户端指纹（api_id + 设备 + 版本）记住的 API layer，供同账号新建的媒体/下载连接直接继承 */
  private readonly _clientApiLayers = new Map<string, number>()
  private readonly _rpcDependencies = new RpcDependencyRegistry()
  private readonly _pqChallenges = new PqChallengeStore()
  private _rsaPrivateKey!: KeyObject
  private _rsaKeyFingerprint!: Long
  private _authKeyStore!: AuthKeyStore
  private _connectionSeq = 0
  private _server: Server | null = null
  private _wsServer: WebSocketServerHandle | null = null

  constructor(ctx: Context, public config: MtprotoConfig = {}) {
    super(ctx, 'mtproto')
    this._crypto = config.crypto ?? new NodeCryptoProvider()
    this._readerMap = config.readerMap ?? getServerReaderMap()
    this._writerMap = config.writerMap ?? __tlWriterMap
    this._log = config.log ?? ctx.logger('mtproto')
  }

  private *_activeSessions(): IterableIterator<ServerSession> {
    for (const { session } of this._connections.values()) {
      if (session) yield session
    }
  }

  /** 实际绑定的 TCP 端口（配置为 0 时返回系统分配的端口） */
  get port(): number {
    const addr = this._server?.address()
    return addr && typeof addr === 'object' ? addr.port : (this.config.port ?? 4430)
  }

  /** 实际绑定的独立 WebSocket 端口（未启用时为 `null`） */
  get wsPort(): number | null {
    return this._wsServer?.port ?? null
  }

  /** 当前活跃的传输层连接数 */
  get activeConnectionCount(): number {
    let count = 0
    for (const _ of this._activeSessions()) count++
    return count
  }

  /** 已完成 auth key 协商的连接数 */
  get authorizedConnectionCount(): number {
    let count = 0
    for (const session of this._activeSessions()) {
      if (session.authKeyId) count++
    }
    return count
  }

  /** 在调用方插件的 Fiber 上注册一条 RPC 路由，随插件生命周期自动卸载 */
  register<M extends tl.RpcMethod['_']>(
    method: M,
    handler: (rpc: ServerRpcContext, request: Extract<tl.RpcMethod, { _: M }>) => Awaitable<RpcResult | undefined>,
  ): () => boolean
  register(method: string, handler: RpcHandler): () => boolean
  register(method: string, handler: RpcHandler): () => boolean {
    return registerRpcRoute(this.ctx, method, handler)
  }

  /** 在派生上下文中派发一次已解码的 RPC 请求 */
  dispatch(source: ServerRpcContext, request: tl.RpcMethod, unwrapped = false): Promise<RpcResult> {
    return invokeRpc(this.ctx, source, request, unwrapped, this._log)
  }

  /** 向所有已授权且未卡死的会话广播服务端主动推送的 Update */
  broadcastUpdate(update: tl.TypeUpdates): void {
    for (const session of this._activeSessions()) {
      if (session.connection.stalledForMs >= STALL_TIMEOUT_MS) continue
      this._applyKnownApiLayer(session)
      session.sendUpdate(update)
    }
  }

  /** 向指定永久 auth key 关联的连接推送 Update，返回实际投递的连接数 */
  sendUpdateToAuthKey(
    authKeyId: Uint8Array,
    update: tl.TypeUpdates,
    excludeConnection?: ServerConnection,
  ): number {
    const healthy = [...this._activeSessions()].filter((session) =>
      session.authKeyId !== null
      && typed.equal(session.authKeyId, authKeyId)
      && session.connection !== excludeConnection
      && session.connection.stalledForMs < STALL_TIMEOUT_MS)
    const updateSessions = healthy.filter((session) => session.acceptsUpdates)
    // 客户端仅在调用 updates.getState/getDifference/getChannelDifference 后才会标记连接接收推送；
    // 重连初期尚无明确接收推送的连接时向该 key 下所有健康连接投递。
    const targets = updateSessions.length ? updateSessions : healthy
    for (const session of targets) {
      this._applyKnownApiLayer(session)
      session.sendUpdate(update)
    }
    return targets.length
  }

  /** 通知指定 auth key 下等待扫码登录的连接：二维码已被确认 */
  sendLoginTokenUpdateToAuthKey(authKeyId: Uint8Array, token: Uint8Array): number {
    let delivered = 0
    for (const session of this._activeSessions()) {
      if (!session.authKeyId || !typed.equal(session.authKeyId, authKeyId) || session.connection.stalledForMs >= STALL_TIMEOUT_MS) continue
      this._applyKnownApiLayer(session)
      if (session.sendLoginTokenUpdate(token)) delivered++
    }
    return delivered
  }

  /** 检查永久 auth key 是否仍在存储中注册有效 */
  async hasAuthKey(authKeyId: Uint8Array): Promise<boolean> {
    return Boolean(await this._authKeyStore.get(authKeyId))
  }

  /** 写入持久化吊销 tombstone，并关闭该永久 key 关联的其他连接 */
  async beginAuthKeyRevocation(authKeyId: Uint8Array, originConnection?: ServerConnection): Promise<void> {
    try {
      await this._authKeyStore.beginRevocation(authKeyId)
    } catch (error) {
      if (error instanceof AuthKeyStorePublishedError) this._closeAuthKeyConnections(authKeyId)
      throw error
    }
    this._closeAuthKeyConnections(authKeyId, originConnection)
  }

  /** 彻底移除已吊销的 key 及其关联状态，并关闭所有使用该 key 的连接 */
  async finishAuthKeyRevocation(authKeyId: Uint8Array): Promise<boolean> {
    try {
      return await this._authKeyStore.finishRevocation(authKeyId)
    } finally {
      const key = hex.encode(authKeyId)
      this._authKeyData.delete(key)
      this._authApiLayers.delete(key)
      this._closeAuthKeyConnections(authKeyId)
    }
  }

  private _closeAuthKeyConnections(authKeyId: Uint8Array, exceptConnection?: ServerConnection): void {
    for (const session of [...this._activeSessions()]) {
      if (session.connection !== exceptConnection && session.authKeyId && typed.equal(session.authKeyId, authKeyId)) {
        session.connection.close()
      }
    }
  }

  private _supersedeLoginToken(authKeyId: Uint8Array, token: Uint8Array, origin: ServerConnection): void {
    for (const session of this._activeSessions()) {
      if (session.connection !== origin && session.authKeyId && typed.equal(session.authKeyId, authKeyId)) {
        session.supersedeLoginToken(token)
      }
    }
  }

  /** 吊销指定永久 auth key 并断开其所有连接 */
  async revokeAuthKey(authKeyId: Uint8Array): Promise<boolean> {
    await this.beginAuthKeyRevocation(authKeyId)
    return this.finishAuthKeyRevocation(authKeyId)
  }

  async* [Service.init]() {
    this.rsaKey = this.config.rsaKeyPath
      ? loadOrCreateRsaKeyPair(resolve(process.cwd(), this.config.rsaKeyPath))
      : this.config.rsaKey ?? generateRsaKeyPair()
    this._rsaPrivateKey = createPrivateKey(this.rsaKey.privateKeyPem)
    this._rsaKeyFingerprint = Long.fromString(this.rsaKey.fingerprint, true, 16)
    this._authKeyStore = this.config.authKeyStore
      ?? (this.config.authKeyStorePath
        ? new FileAuthKeyStore(resolve(process.cwd(), this.config.authKeyStorePath))
        : new MemoryAuthKeyStore())

    await this._crypto.initialize?.()
    try {
      await this._authKeyStore.recoverPendingRevocations()
    } catch (error) {
      this._log.warn('failed to recover pending auth key revocations: %s', error instanceof Error ? error.message : error)
    }

    const host = this.config.host ?? '127.0.0.1'
    const port = this.config.port ?? 4430
    const server = new Server((socket) => this._handleConnection(socket))
    await listenNetServer(server, host, port)
    this._server = server
    this._log.info('listening on %s:%d', host, this.port)
    yield async () => {
      for (const socket of this._connections.keys()) socket.destroy()
      this._connections.clear()
      this._rpcDependencies.clear()
      this._authKeyData.clear()
      this._authApiLayers.clear()
      this._clientApiLayers.clear()
      await new Promise<void>((res) => (server.listening ? server.close(() => res()) : res()))
      if (this._server === server) this._server = null
    }

    if (this.config.wsPort !== undefined) {
      const wsServer = await listenWebSocketServer(
        { host, port: this.config.wsPort },
        (socket) => this._handleConnection(socket),
      )
      this._wsServer = wsServer
      this._log.info('websocket listening on %s:%d', host, wsServer.port)
      yield async () => {
        await wsServer.close()
        if (this._wsServer === wsServer) this._wsServer = null
      }
    }

    const wsPath = this.config.wsPath
    if (wsPath) {
      // 仅在宿主同时启用了 HTTP server 服务时注册同源 WebSocket 路由
      this.ctx.inject(['server'], (ctx) => {
        // Web 客户端会按 test/premium 会话在路径后追加 _test/_premium 后缀
        for (const path of [wsPath, `${wsPath}_test`, `${wsPath}_premium`]) {
          ctx.server.ws(path, async (req, accept) => {
            this._handleConnection(new WebSocketBridge(await accept(), req._req))
          })
        }
      })
    }

    this.ctx.interval(() => {
      this._pruneIdleState()
      for (const session of this._activeSessions()) {
        const stalled = session.connection.stalledForMs
        if (stalled < STALL_TIMEOUT_MS) continue
        this._log.warn(
          'connection %s stalled for %d ms with %d bytes buffered; closing to force a client reconnect',
          session.connection.label, stalled, session.connection.bufferedBytes,
        )
        session.connection.close()
      }
    }, STALL_WATCH_INTERVAL_MS)
  }

  private _getAuthKeyData<T>(authKeyId: Uint8Array): T | null {
    const entry = this._authKeyData.get(hex.encode(authKeyId))
    if (!entry) return null
    entry.lastUsed = Date.now()
    return entry.data as T
  }

  private _setAuthKeyData(authKeyId: Uint8Array, data: unknown): void {
    this._authKeyData.set(hex.encode(authKeyId), { data, lastUsed: Date.now() })
  }

  private _pruneIdleState(): void {
    const now = Date.now()
    const activeKeys = new Set(this._rpcDependencies.inFlightAuthKeyIds)
    for (const session of this._activeSessions()) {
      if (!session.connection.closed && session.authKeyId) activeKeys.add(hex.encode(session.authKeyId))
    }
    for (const [key, entry] of this._authKeyData) {
      if (activeKeys.has(key)) entry.lastUsed = now
      else if (now - entry.lastUsed >= AUTH_KEY_DATA_IDLE_TTL_MS) {
        this._authKeyData.delete(key)
        this._authApiLayers.delete(key)
      }
    }
    this._rpcDependencies.prune(now)
  }

  private _handleConnection(socket: ServerTransportSocket): void {
    const entry: ConnectionEntry = {
      connectionId: `conn-${++this._connectionSeq}`,
      remoteAddress: normalizeRemoteAddress(socket.remoteAddress),
      remotePort: socket.remotePort,
      connectedAt: Date.now(),
    }
    this._evictConnectionsFor(entry)
    this._connections.set(socket, entry)

    const fiber = this.ctx.plugin(connectionFiber, {
      open: (ctx) => this._openConnection(ctx, socket, entry),
    })
    entry.fiber = fiber

    socket.once('close', () => {
      this._connections.delete(socket)
      void fiber.dispose()
    })
    void fiber.await().catch((error) => {
      this._log.error('failed to initialize connection %s: %s', entry.connectionId, error)
      socket.destroy()
    })
  }

  private _openConnection(ctx: Context, socket: ServerTransportSocket, entry: ConnectionEntry) {
    const { connectionId } = entry
    socket.setNoDelay?.(true)
    socket.setKeepAlive?.(true, this.config.keepAliveInitialDelayMs ?? 60_000)

    let connectionCtx!: Context
    let scope!: MtprotoConnectionScope
    let trafficObserverEnabled = true
    const connection = new ServerConnection(socket, this._crypto, this._log, (sample) => {
      if (!trafficObserverEnabled || !hasListeners(connectionCtx, 'mtproto/traffic')) return
      try {
        const event: MtprotoTrafficSample = { ...sample, connection: scope }
        connectionCtx.emit(connectionCtx, 'mtproto/traffic', event)
      } catch (error) {
        trafficObserverEnabled = false
        this._log.error('[%s] MTProto traffic observer failed and was disabled: %s', connectionId, error)
      }
    })
    const idleTimeoutMs = this.config.connectionIdleTimeoutMs ?? 600_000
    const idleTimeout = idleTimeoutMs
      ? () => {
          this._log.warn('[%s] connection idle for %d ms; closing to release retained session resources', connectionId, idleTimeoutMs)
          connection.close()
        }
      : undefined
    if (idleTimeout) {
      socket.setTimeout?.(idleTimeoutMs)
      socket.on('timeout', idleTimeout)
    }
    scope = {
      id: connectionId,
      connection,
      session: undefined as unknown as ServerSession,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      connectedAt: Date.now(),
    }
    connectionCtx = ctx.extend({ mtprotoConnection: scope })

    const session = new ServerSession({
      context: connectionCtx,
      connection,
      crypto: this._crypto,
      readerMap: this._readerMap,
      writerMap: this._writerMap,
      log: this._log,
      rsaPrivateKey: this._rsaPrivateKey,
      rsaKeyFingerprint: this._rsaKeyFingerprint,
      dispatchRpc: (rpc, request) => this.dispatch(rpc, request, true),
      keyStore: this._authKeyStore,
      getPlatformData: (id) => this._getAuthKeyData(id),
      setPlatformData: (id, data) => this._setAuthKeyData(id, data),
      onApiLayer: (id, layer, clientInfo) => { void this._rememberApiLayer(id, layer, clientInfo) },
      getApiLayer: (id, clientInfo) => this._lookupApiLayer(id, clientInfo),
      onLoginTokenIssued: (id, token, origin) => this._supersedeLoginToken(id, token, origin),
      dependencyRegistry: this._rpcDependencies,
      pqChallenges: this._pqChallenges,
      clientResumeGapMs: this.config.clientResumeGapMs,
    })
    scope.session = session
    entry.session = session

    const emitConnDebug = (payload: Record<string, unknown>) => {
      if (!hasListeners(connectionCtx, 'mtproto/debug')) return
      connectionCtx.emit('mtproto/debug', {
        direction: 'client->server',
        phase: 'connection',
        connectionId,
        timestamp: Date.now(),
        authKeyId: session.authKeyId ? new Uint8Array(session.authKeyId) : null,
        payload,
      })
    }

    emitConnDebug({
      _: 'connection_opened',
      remoteAddress: socket.remoteAddress ?? null,
      remotePort: socket.remotePort ?? null,
    })
    connectionCtx.emit(connectionCtx, 'mtproto/connection', scope, 'open')
    session.start()

    let closeEmitted = false
    const emitClose = () => {
      if (closeEmitted) return
      closeEmitted = true
      // 立即清除活跃会话引用，避免异步 Fiber 清理完成前继续向已断开的连接推送消息
      entry.session = undefined
      emitConnDebug({ _: 'connection_closed' })
      connectionCtx.emit(connectionCtx, 'mtproto/connection', scope, 'close')
    }
    socket.once('close', emitClose)

    return () => {
      socket.off('close', emitClose)
      if (idleTimeout) socket.off('timeout', idleTimeout)
      emitClose()
      connection.dispose()
      connection.close()
    }
  }

  private _evictConnectionsFor(incoming: ConnectionEntry): void {
    const maxPerIp = this.config.maxConnectionsPerIp ?? 64
    const maxTotal = this.config.maxConnections ?? 256
    while (this._countConnectionsFrom(incoming.remoteAddress) >= maxPerIp) {
      const oldest = this._oldestSocket((entry) => entry.remoteAddress === incoming.remoteAddress)
      if (!oldest) break
      this._evictSocket(oldest[0], oldest[1], 'per-IP connection limit', incoming)
    }
    while (this._connections.size >= maxTotal) {
      const oldest = this._oldestSocket(() => true)
      if (!oldest) break
      this._evictSocket(oldest[0], oldest[1], 'global connection limit', incoming)
    }
  }

  private _countConnectionsFrom(remoteAddress: string): number {
    let count = 0
    for (const entry of this._connections.values()) {
      if (entry.remoteAddress === remoteAddress) count++
    }
    return count
  }

  private _oldestSocket(predicate: (entry: ConnectionEntry) => boolean): [ServerTransportSocket, ConnectionEntry] | undefined {
    for (const pair of this._connections) {
      if (predicate(pair[1])) return pair
    }
  }

  private _evictSocket(
    socket: ServerTransportSocket,
    entry: ConnectionEntry,
    reason: string,
    incoming: ConnectionEntry,
  ): void {
    this._connections.delete(socket)
    this._log.warn(
      '%s reached while accepting %s:%d (%s); evicting oldest %s:%d (%s, age=%d ms)',
      reason, incoming.remoteAddress, incoming.remotePort ?? 0, incoming.connectionId,
      entry.remoteAddress, entry.remotePort ?? 0, entry.connectionId,
      Math.max(0, incoming.connectedAt - entry.connectedAt),
    )
    socket.destroy()
  }

  private async _rememberApiLayer(
    authKeyId: Uint8Array,
    layer: number,
    clientInfo?: MtprotoClientInfo,
  ): Promise<void> {
    const fingerprint = clientFingerprint(clientInfo)
    this._authApiLayers.set(hex.encode(authKeyId), layer)
    if (fingerprint) {
      this._clientApiLayers.set(fingerprint, layer)
      if (this._clientApiLayers.size > MAX_CLIENT_API_LAYERS) {
        const oldest = this._clientApiLayers.keys().next().value
        if (oldest !== undefined) this._clientApiLayers.delete(oldest)
      }
    }
    for (const session of this._activeSessions()) {
      if (session.authKeyId && typed.equal(session.authKeyId, authKeyId)) {
        session.applyApiLayer(layer)
      } else if (session.apiLayer === null && fingerprint && clientFingerprint(session.clientInfo) === fingerprint) {
        session.applyApiLayer(layer)
      }
    }
    try {
      const stored = await this._authKeyStore.get(authKeyId)
      if (stored && !stored.permanentKeyId && stored.apiLayer !== layer) {
        await this._authKeyStore.save(authKeyId, { ...stored, apiLayer: layer })
      }
    } catch (error) {
      this._log.warn('failed to persist API layer for auth key %s: %s', hex.encode(authKeyId), error)
    }
  }

  /** 先按 auth key 找层，再退回到同一客户端在别的连接上协商出的层。 */
  private _lookupApiLayer(authKeyId: Uint8Array, clientInfo?: MtprotoClientInfo): number | undefined {
    const layer = this._authApiLayers.get(hex.encode(authKeyId))
    if (layer !== undefined) return layer
    const fingerprint = clientFingerprint(clientInfo)
    return fingerprint ? this._clientApiLayers.get(fingerprint) : undefined
  }

  private _applyKnownApiLayer(session: ServerSession): void {
    if (session.apiLayer !== null || !session.authKeyId) return
    const layer = this._lookupApiLayer(session.authKeyId, session.clientInfo)
    if (layer !== undefined) session.applyApiLayer(layer)
  }
}

export function normalizeRemoteAddress(address?: string): string {
  if (!address) return 'unknown'
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
}

/** 客户端指纹：同一份客户端的所有连接共享 API layer，即使它们各自的 auth key 不同。 */
function clientFingerprint(clientInfo?: MtprotoClientInfo): string | undefined {
  return clientInfo ? `${clientInfo.apiId}\u0000${clientInfo.deviceModel}\u0000${clientInfo.appVersion}` : undefined
}

export default Mtproto
