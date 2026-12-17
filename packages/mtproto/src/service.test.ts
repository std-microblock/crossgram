import { Context, type Fiber } from 'cordis'
import Timer from '@cordisjs/plugin-timer'
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import { connect as connectTcp, Server } from 'node:net'
import { once } from 'node:events'
import Long from 'long'
import { AUTH_KEY_DATA_IDLE_TTL_MS, Mtproto, authKeyIdHex, type MtprotoConfig } from './service.js'
import type { ServerRpcContext } from './rpc/context.js'
import { registerRpcRoute } from './rpc/router.js'
import { generateRsaKeyPair } from './crypto/rsa-keygen.js'
import { RpcDependencyRegistry } from './session/rpc-registry.js'
import type { ServerSession } from './session/server-session.js'
import { AuthKeyStorePublishedError, MemoryAuthKeyStore } from './session/auth-key-store.js'
import type { ServerConnection } from './transport/server-connection.js'

const crypto = new NodeCryptoProvider()

beforeAll(async () => {
  await crypto.initialize?.()
})

afterEach(() => {
  vi.useRealTimers()
})

const authKeyA = new Uint8Array(16).fill(0x61) // "a" × 16
const authKeyB = new Uint8Array(16).fill(0x62) // "b" × 16

interface FakeConnection {
  stalledForMs: number
  bufferedBytes: number
  label: string
  close: ReturnType<typeof vi.fn>
}

function fakeConnection(stalledForMs: number): FakeConnection {
  return {
    stalledForMs, bufferedBytes: 1024, label: '127.0.0.1:1',
    close: vi.fn(),
  }
}

interface FakeSession {
  authKeyId: Uint8Array | null
  connection: FakeConnection
  acceptsUpdates: boolean
  sendUpdate: ReturnType<typeof vi.fn>
  sendLoginTokenUpdate: ReturnType<typeof vi.fn>
  supersedeLoginToken: ReturnType<typeof vi.fn>
  apiLayer: number | null
  clientInfo?: { apiId: number, deviceModel: string, appVersion: string }
  applyApiLayer: ReturnType<typeof vi.fn>
}

function fakeSession(
  authKeyId: Uint8Array | null,
  connection: FakeConnection,
  acceptsUpdates: boolean,
): FakeSession {
  return {
    authKeyId, connection, acceptsUpdates,
    sendUpdate: vi.fn(),
    sendLoginTokenUpdate: vi.fn(() => true),
    supersedeLoginToken: vi.fn(),
    apiLayer: 228,
    applyApiLayer: vi.fn(),
  }
}

async function makeService(
  config: Partial<MtprotoConfig> = {},
): Promise<{ ctx: Context, service: Mtproto, stop: () => Promise<void> }> {
  const ctx = new Context()
  const timer = await ctx.plugin(Timer)
  const fiber = await ctx.plugin(Mtproto, {
    port: 0, host: '127.0.0.1', rsaKey: generateRsaKeyPair(), ...config,
  })
  return {
    ctx,
    service: ctx.mtproto,
    stop: async () => {
      await fiber.dispose()
      await timer.dispose()
    },
  }
}

async function openSocket(port: number) {
  const socket = connectTcp({ host: '127.0.0.1', port })
  await once(socket, 'connect')
  return socket
}

async function destroySocket(socket: ReturnType<typeof connectTcp>): Promise<void> {
  if (socket.destroyed) return
  const closed = once(socket, 'close')
  socket.destroy()
  await closed
}

function makeRpcContext(ctx: Context, request: { _: string }): ServerRpcContext {
  const connection = fakeConnection(0) as unknown as ServerConnection
  const connectionScope = {
    id: 'conn-test', connection, session: {} as ServerSession,
    remoteAddress: '127.0.0.1', remotePort: 10000,
  }
  const rpc = ctx.extend({
    mtprotoConnection: connectionScope,
    mtprotoPacket: { connection: connectionScope, sequence: 1, data: new Uint8Array([1]) },
    mtprotoRpc: {
      connection: connectionScope, request, messageId: Long.ONE, receivedAt: Date.now(),
    },
    connection,
    apiLayer: 228,
    authKeyId: new Uint8Array(8).fill(1),
    sessionId: Long.ONE,
    isAuthorized: true,
    sendUpdate: () => {},
    getPlatformData: <T>() => undefined as T,
    setPlatformData: () => {},
  })
  return rpc as unknown as ServerRpcContext
}

interface FakeConnectionEntry {
  connectionId: string
  remoteAddress: string
  connectedAt: number
  fiber?: Fiber
  session?: FakeSession
}

function connectionsOf(service: Mtproto): Map<unknown, FakeConnectionEntry> {
  return (service as unknown as { _connections: Map<unknown, FakeConnectionEntry> })._connections
}

function sessionsOf(service: Mtproto) {
  const map = connectionsOf(service)
  return {
    add(session: FakeSession) {
      map.set({ destroy() {} }, { connectionId: `fake-${map.size}`, remoteAddress: '127.0.0.1', connectedAt: 0, session })
    },
    clear() {
      map.clear()
    },
  }
}

describe('Mtproto durable revocation recovery', () => {
  it('recovers pending revocations before opening its listening socket', async () => {
    const store = new MemoryAuthKeyStore()
    let releaseRecovery!: () => void
    const recoveryGate = new Promise<void>(resolve => { releaseRecovery = resolve })
    let markRecoveryStarted!: () => void
    const recoveryStarted = new Promise<void>(resolve => { markRecoveryStarted = resolve })
    vi.spyOn(store, 'recoverPendingRevocations').mockImplementation(async () => {
      markRecoveryStarted()
      await recoveryGate
    })
    const ctx = new Context()
    const timer = await ctx.plugin(Timer)
    const fiber = ctx.plugin(Mtproto, {
      port: 0, host: '127.0.0.1', rsaKey: generateRsaKeyPair(), authKeyStore: store,
    })

    await recoveryStarted
    const loading = ctx.reflect.get('mtproto', false) as unknown as { _server: unknown }
    expect(loading._server).toBeNull()
    releaseRecovery()
    await fiber
    try {
      expect(ctx.mtproto.port).toBeGreaterThan(0)
    } finally {
      await fiber.dispose()
      await timer.dispose()
    }
  })

  it('warns but starts fail-closed when pending revocation recovery fails', async () => {
    const store = new MemoryAuthKeyStore()
    store.save(authKeyA, { key: new Uint8Array(256).fill(1) })
    store.beginRevocation(authKeyA)
    vi.spyOn(store, 'recoverPendingRevocations').mockImplementation(() => {
      throw new Error('recovery failed')
    })
    const logger = {
      warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(),
    }
    const ctx = new Context()
    const timer = await ctx.plugin(Timer)
    const fiber = await ctx.plugin(Mtproto, {
      port: 0, host: '127.0.0.1', rsaKey: generateRsaKeyPair(), authKeyStore: store,
      log: logger as never,
    })
    try {
      expect(ctx.mtproto.port).toBeGreaterThan(0)
      expect(logger.warn).toHaveBeenCalledWith(
        'failed to recover pending auth key revocations: %s',
        'recovery failed',
      )
      await expect(ctx.mtproto.hasAuthKey(authKeyA)).resolves.toBe(false)
    } finally {
      await fiber.dispose()
      await timer.dispose()
    }
  })

  it('closes the TCP server if the WebSocket port fails to bind', async () => {
    const occupied = new Server()
    await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve))
    const occupiedPort = (occupied.address() as { port: number }).port
    const closeSpy = vi.spyOn(Server.prototype, 'close')
    const ctx = new Context()
    const timer = await ctx.plugin(Timer)
    const fiber = ctx.plugin(Mtproto, {
      port: 0, wsPort: occupiedPort, host: '127.0.0.1', rsaKey: generateRsaKeyPair(),
    })
    try {
      await expect(fiber).rejects.toThrow()
      expect(closeSpy).toHaveBeenCalled()
      await vi.waitFor(() => expect(ctx.reflect.get('mtproto', false)).toBeUndefined())
    } finally {
      closeSpy.mockRestore()
      await fiber.dispose()
      await timer.dispose()
      await new Promise<void>((resolve) => occupied.close(() => resolve()))
    }
  })

  it('closes a sibling before the gated logout response settles, then closes its origin on finish', async () => {
    const store = new MemoryAuthKeyStore()
    store.save(authKeyA, { key: new Uint8Array(256).fill(1) })
    const { service, stop } = await makeService()
    try {
      const origin = fakeSession(authKeyA, fakeConnection(0), true)
      const sibling = fakeSession(authKeyA, fakeConnection(0), true)
      const unrelated = fakeSession(authKeyB, fakeConnection(0), true)
      sessionsOf(service).add(origin)
      sessionsOf(service).add(sibling)
      sessionsOf(service).add(unrelated)
      ;(service as unknown as { _authKeyStore: MemoryAuthKeyStore })._authKeyStore = store
      let releaseResponseWrite!: () => void
      const responseWrite = new Promise<void>(resolve => { releaseResponseWrite = resolve })

      await service.beginAuthKeyRevocation(authKeyA, origin.connection as unknown as ServerConnection)

      expect(origin.connection.close).not.toHaveBeenCalled()
      expect(sibling.connection.close).toHaveBeenCalledOnce()
      expect(unrelated.connection.close).not.toHaveBeenCalled()
      await expect(service.hasAuthKey(authKeyA)).resolves.toBe(false)

      releaseResponseWrite()
      await responseWrite
      await service.finishAuthKeyRevocation(authKeyA)
      expect(origin.connection.close).toHaveBeenCalledOnce()
    } finally {
      await stop()
    }
  })

  it('closes even the origin when directory sync fails after publishing a tombstone', async () => {
    const store = new MemoryAuthKeyStore()
    store.save(authKeyA, { key: new Uint8Array(256).fill(1) })
    const originalBegin = store.beginRevocation.bind(store)
    vi.spyOn(store, 'beginRevocation').mockImplementation((id) => {
      originalBegin(id)
      throw new AuthKeyStorePublishedError(new Error('directory fsync failed'), 'post-rename')
    })
    const { service, stop } = await makeService()
    try {
      const origin = fakeSession(authKeyA, fakeConnection(0), true)
      const sibling = fakeSession(authKeyA, fakeConnection(0), true)
      sessionsOf(service).add(origin)
      sessionsOf(service).add(sibling)
      ;(service as unknown as { _authKeyStore: MemoryAuthKeyStore })._authKeyStore = store

      await expect(service.beginAuthKeyRevocation(authKeyA, origin.connection as unknown as ServerConnection))
        .rejects.toBeInstanceOf(AuthKeyStorePublishedError)

      expect(origin.connection.close).toHaveBeenCalledOnce()
      expect(sibling.connection.close).toHaveBeenCalledOnce()
      await expect(service.hasAuthKey(authKeyA)).resolves.toBe(false)
    } finally {
      await stop()
    }
  })

  it('keeps connections open when begin fails before publication', async () => {
    const store = new MemoryAuthKeyStore()
    vi.spyOn(store, 'beginRevocation').mockImplementation(() => { throw new Error('file fsync failed') })
    const { service, stop } = await makeService()
    try {
      const origin = fakeSession(authKeyA, fakeConnection(0), true)
      const sibling = fakeSession(authKeyA, fakeConnection(0), true)
      sessionsOf(service).add(origin)
      sessionsOf(service).add(sibling)
      ;(service as unknown as { _authKeyStore: MemoryAuthKeyStore })._authKeyStore = store

      await expect(service.beginAuthKeyRevocation(authKeyA, origin.connection as unknown as ServerConnection))
        .rejects.toThrow('file fsync failed')

      expect(origin.connection.close).not.toHaveBeenCalled()
      expect(sibling.connection.close).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })
})

describe('Mtproto API layer memory', () => {
  const desktop = {
    apiId: 2040, deviceModel: 'Desktop', systemVersion: 'linux',
    appVersion: '4.16.8', systemLangCode: 'en', langPack: '', langCode: 'en',
  }

  it('hands a negotiated layer to the same client\'s other connections', async () => {
    const { service, stop } = await makeService()
    try {
      const main = fakeSession(authKeyA, fakeConnection(0), true)
      main.apiLayer = null
      main.clientInfo = desktop
      // 媒体连接：新的 auth key，还没协商过层。
      const media = fakeSession(authKeyB, fakeConnection(0), true)
      media.apiLayer = null
      media.clientInfo = { ...desktop }
      // 另一个版本的客户端不该被牵连。
      const other = fakeSession(new Uint8Array(16).fill(0x63), fakeConnection(0), true)
      other.apiLayer = null
      other.clientInfo = { ...desktop, appVersion: '5.0.1' }
      const sessions = sessionsOf(service)
      sessions.clear()
      for (const session of [main, media, other]) sessions.add(session)

      await (service as unknown as {
        _rememberApiLayer: (
          authKeyId: Uint8Array,
          layer: number,
          clientInfo?: typeof desktop,
        ) => Promise<void>
      })._rememberApiLayer(authKeyA, 228, desktop)

      expect(main.applyApiLayer).toHaveBeenCalledWith(228)
      expect(media.applyApiLayer).toHaveBeenCalledWith(228)
      expect(other.applyApiLayer).not.toHaveBeenCalled()
    } finally {
      sessionsOf(service).clear()
      await stop()
    }
  })

  it('answers a bare RPC for a new key from the layer its client already used', async () => {
    const { service, stop } = await makeService()
    try {
      await (service as unknown as {
        _rememberApiLayer: (
          authKeyId: Uint8Array,
          layer: number,
          clientInfo?: typeof desktop,
        ) => Promise<void>
      })._rememberApiLayer(authKeyA, 228, desktop)

      const media = fakeSession(authKeyB, fakeConnection(0), true)
      media.apiLayer = null
      media.clientInfo = { ...desktop }

      const sessions = sessionsOf(service)
      sessions.clear()
      sessions.add(media)

      // 服务端在推 update / 派发裸 RPC 前都会走这条路：媒体连接靠它避开 CONNECTION_NOT_INITED。
      ;(service as unknown as {
        _applyKnownApiLayer: (session: FakeSession) => void
      })._applyKnownApiLayer(media)

      expect(media.applyApiLayer).toHaveBeenCalledWith(228)
    } finally {
      sessionsOf(service).clear()
      await stop()
    }
  })
})

describe('Mtproto stalled-connection handling', () => {
  it('reports open and authorized connection counts for management consumers', async () => {
    const { service, stop } = await makeService()
    try {
      const authorized = fakeSession(authKeyA, fakeConnection(0), true)
      const unauthorized = fakeSession(null as unknown as Uint8Array, fakeConnection(0), false)
      sessionsOf(service).add(authorized)
      sessionsOf(service).add(unauthorized)

      expect(service.activeConnectionCount).toBe(2)
      expect(service.authorizedConnectionCount).toBe(1)
    } finally {
      await stop()
    }
  })

  it('sendUpdateToAuthKey skips a stalled connection and delivers on a healthy one', async () => {
    const { service, stop } = await makeService()
    try {
      const stalled = fakeSession(authKeyA, fakeConnection(40_000), true)
      const healthy = fakeSession(authKeyA, fakeConnection(0), true)
      const otherKey = fakeSession(authKeyB, fakeConnection(0), true)
      sessionsOf(service).add(stalled)
      sessionsOf(service).add(healthy)
      sessionsOf(service).add(otherKey)

      const delivered = service.sendUpdateToAuthKey(authKeyA, { _: 'updateShort', update: { _: 'updateConfig' }, date: 0 })

      expect(delivered).toBe(1)
      expect(stalled.sendUpdate).not.toHaveBeenCalled()
      expect(healthy.sendUpdate).toHaveBeenCalledOnce()
      expect(otherKey.sendUpdate).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('sendUpdateToAuthKey reaches every healthy connection before any accepts updates', async () => {
    const { service, stop } = await makeService()
    try {
      // Reconnect window: Telegram Desktop keeps parallel main/upload/download
      // connections on one key and none has called updates.getState yet.
      // Picking just one of them would drop the push on whichever lost the race.
      const main = fakeSession(authKeyA, fakeConnection(0), false)
      const upload = fakeSession(authKeyA, fakeConnection(0), false)
      const otherKey = fakeSession(authKeyB, fakeConnection(0), true)
      sessionsOf(service).add(main)
      sessionsOf(service).add(upload)
      sessionsOf(service).add(otherKey)

      const delivered = service.sendUpdateToAuthKey(authKeyA, { _: 'updateShort', update: { _: 'updateConfig' }, date: 0 })

      expect(delivered).toBe(2)
      expect(main.sendUpdate).toHaveBeenCalledOnce()
      expect(upload.sendUpdate).toHaveBeenCalledOnce()
      expect(otherKey.sendUpdate).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('sendUpdateToAuthKey targets only the connections that established an updates stream', async () => {
    const { service, stop } = await makeService()
    try {
      const main = fakeSession(authKeyA, fakeConnection(0), true)
      const upload = fakeSession(authKeyA, fakeConnection(0), false)
      sessionsOf(service).add(main)
      sessionsOf(service).add(upload)

      const delivered = service.sendUpdateToAuthKey(authKeyA, { _: 'updateShort', update: { _: 'updateConfig' }, date: 0 })

      expect(delivered).toBe(1)
      expect(main.sendUpdate).toHaveBeenCalledOnce()
      expect(upload.sendUpdate).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('sendUpdateToAuthKey returns zero when every candidate connection is stalled', async () => {
    const { service, stop } = await makeService()
    try {
      const stalledA = fakeSession(authKeyA, fakeConnection(40_000), true)
      const stalledB = fakeSession(authKeyA, fakeConnection(60_000), false)
      sessionsOf(service).add(stalledA)
      sessionsOf(service).add(stalledB)

      const delivered = service.sendUpdateToAuthKey(authKeyA, { _: 'updateShort', update: { _: 'updateConfig' }, date: 0 })

      expect(delivered).toBe(0)
      expect(stalledA.sendUpdate).not.toHaveBeenCalled()
      expect(stalledB.sendUpdate).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('sends a QR login approval notification only to matching eligible connections', async () => {
    const { service, stop } = await makeService()
    try {
      const token = new Uint8Array(32).fill(7)
      const first = fakeSession(authKeyA, fakeConnection(0), false)
      const second = fakeSession(authKeyA, fakeConnection(0), false)
      const rejected = fakeSession(authKeyA, fakeConnection(0), false)
      rejected.sendLoginTokenUpdate.mockReturnValue(false)
      const stalled = fakeSession(authKeyA, fakeConnection(40_000), false)
      const noAuthKey = fakeSession(null, fakeConnection(0), false)
      const otherKey = fakeSession(authKeyB, fakeConnection(0), false)
      sessionsOf(service).add(first)
      sessionsOf(service).add(second)
      sessionsOf(service).add(rejected)
      sessionsOf(service).add(stalled)
      sessionsOf(service).add(noAuthKey)
      sessionsOf(service).add(otherKey)

      expect(service.sendLoginTokenUpdateToAuthKey(authKeyA, token)).toBe(2)
      expect(first.sendLoginTokenUpdate).toHaveBeenCalledWith(token)
      expect(second.sendLoginTokenUpdate).toHaveBeenCalledWith(token)
      expect(rejected.sendLoginTokenUpdate).toHaveBeenCalledWith(token)
      expect(stalled.sendLoginTokenUpdate).not.toHaveBeenCalled()
      expect(noAuthKey.sendLoginTokenUpdate).not.toHaveBeenCalled()
      expect(otherKey.sendLoginTokenUpdate).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('clears a superseded QR token only on other connections with the same key', async () => {
    const { service, stop } = await makeService()
    try {
      const token = new Uint8Array(32).fill(7)
      const origin = fakeSession(authKeyA, fakeConnection(0), false)
      const sibling = fakeSession(authKeyA, fakeConnection(0), false)
      const otherKey = fakeSession(authKeyB, fakeConnection(0), false)
      sessionsOf(service).add(origin)
      sessionsOf(service).add(sibling)
      sessionsOf(service).add(otherKey)

      ;(service as unknown as {
        _supersedeLoginToken(authKeyId: Uint8Array, token: Uint8Array, origin: FakeConnection): void
      })._supersedeLoginToken(authKeyA, token, origin.connection)

      expect(origin.supersedeLoginToken).not.toHaveBeenCalled()
      expect(sibling.supersedeLoginToken).toHaveBeenCalledWith(token)
      expect(otherKey.supersedeLoginToken).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })

  it('broadcastUpdate skips stalled sessions entirely', async () => {
    const { service, stop } = await makeService()
    try {
      const stalled = fakeSession(authKeyA, fakeConnection(45_000), true)
      const healthy = fakeSession(authKeyB, fakeConnection(0), false)
      sessionsOf(service).add(stalled)
      sessionsOf(service).add(healthy)

      service.broadcastUpdate({ _: 'updateShort', update: { _: 'updateConfig' }, date: 0 })

      expect(stalled.sendUpdate).not.toHaveBeenCalled()
      expect(healthy.sendUpdate).toHaveBeenCalledOnce()
    } finally {
      await stop()
    }
  })

  it('reaps connections stalled beyond the timeout on the watch interval', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const { service, stop } = await makeService()
    try {
      const stalled = fakeSession(authKeyA, fakeConnection(0), true)
      sessionsOf(service).add(stalled)

      // First check: not yet stalled — nothing closed.
      vi.advanceTimersByTime(5_000)
      expect(stalled.connection.close).not.toHaveBeenCalled()

      // Connection becomes stalled and stays that way past the 30 s timeout.
      stalled.connection.stalledForMs = 31_000
      vi.advanceTimersByTime(5_000)
      expect(stalled.connection.close).toHaveBeenCalledOnce()

      // A healthy connection is never touched.
      stalled.connection.close.mockClear()
      stalled.connection.stalledForMs = 0
      vi.advanceTimersByTime(10_000)
      expect(stalled.connection.close).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })
})

describe('Mtproto native Cordis RPC event pipeline', () => {
  it('dispatches mtproto/rpc:${method} listeners in LIFO order until one returns a result', async () => {
    const { ctx, service, stop } = await makeService()
    const order: string[] = []
    const disposeSkipped = service.register('upload.getFile', async () => {
      order.push('skipped')
      return { _: 'boolFalse' }
    })
    const disposeFallback = service.register('upload.getFile', async () => {
      order.push('fallback')
      return { _: 'boolTrue' }
    })
    const disposeProbe = service.register('upload.getFile', async () => {
      order.push('probe:before')
      await Promise.resolve()
      order.push('probe:after')
      return undefined
    })
    const request = { _: 'upload.getFile' } as never

    try {
      await expect(service.dispatch(makeRpcContext(ctx, request), request)).resolves.toEqual({ _: 'boolTrue' })
      expect(order).toEqual(['probe:before', 'probe:after', 'fallback'])
    } finally {
      disposeProbe()
      disposeFallback()
      disposeSkipped()
      await stop()
    }
  })

  it('allows direct mtproto/rpc:${method} event subscriptions and honors Context.filter', async () => {
    const { ctx, service, stop } = await makeService()
    const scoped = ctx.extend({ [Context.filter]: (target: Context) => Boolean((target as { allowed?: boolean }).allowed) })
    const allowedCtx = ctx.extend({ allowed: true })
    const deniedCtx = ctx.extend({ allowed: false })
    const disposeAllowed = registerRpcRoute(allowedCtx, 'help.getNearestDc', async () => ({
      _: 'nearestDc', country: 'SG', thisDc: 1, nearestDc: 1,
    }))
    const disposeDenied = deniedCtx.on('mtproto/rpc:help.getNearestDc', async () => ({
      _: 'nearestDc', country: 'NO', thisDc: 2, nearestDc: 2,
    }), { prepend: true })
    try {
      const request = { _: 'help.getNearestDc' } as never
      await expect(service.dispatch(makeRpcContext(scoped, request), request)).resolves.toEqual({
        _: 'nearestDc', country: 'SG', thisDc: 1, nearestDc: 1,
      })
    } finally {
      disposeDenied()
      disposeAllowed()
      await stop()
    }
  })

  it('runs middleware and a method route in a derived context without allocating a per-RPC fiber', async () => {
    const { ctx, service, stop } = await makeService()
    const order: string[] = []
    let handlerContext: ServerRpcContext | undefined
    const middlewareDispose = ctx.on('mtproto/rpc', async function (request, next) {
      expect(Context.is(this)).toBe(true)
      expect(this.mtprotoRpc.request).toBe(request)
      order.push('middleware:before')
      const result = await next()
      order.push('middleware:after')
      return result
    })
    const routeFiber = ctx.inject(['mtproto'], (routeCtx) => {
      routeCtx.mtproto.register('test.echo', async (rpc, request) => {
        handlerContext = rpc
        order.push('handler')
        return { _: 'test.echoResult', value: (request as any).value } as never
      })
    })
    await routeFiber
    try {
      const request = { _: 'test.echo', value: 'hello' } as never
      const parent = makeRpcContext(ctx, request)
      const parentFiber = (parent as unknown as Context).fiber
      const result = await service.dispatch(parent, request)

      expect(result).toEqual({ _: 'test.echoResult', value: 'hello' })
      expect(order).toEqual(['middleware:before', 'handler', 'middleware:after'])
      expect(Context.is(handlerContext)).toBe(true)
      expect((handlerContext as unknown as Context).fiber).toBe(parentFiber)
      expect(handlerContext?.mtprotoConnection?.id).toBe('conn-test')
      expect(handlerContext?.mtprotoRpc?.request).toBe(request)
    } finally {
      middlewareDispose()
      await routeFiber.dispose()
      await stop()
    }
  })

  it('removes method routes automatically when their owner fiber unloads', async () => {
    const { ctx, service, stop } = await makeService()
    const routeFiber = ctx.inject(['mtproto'], (routeCtx) => {
      routeCtx.mtproto.register('test.lifecycle', async () => ({ _: 'boolTrue' }))
    })
    await routeFiber
    const request = { _: 'test.lifecycle' } as never
    try {
      expect(await service.dispatch(makeRpcContext(ctx, request), request)).toEqual({ _: 'boolTrue' })
      await routeFiber.dispose()
      expect(await service.dispatch(makeRpcContext(ctx, request), request)).toMatchObject({
        _: 'mt_rpc_error', errorMessage: 'METHOD_NOT_IMPLEMENTED: test.lifecycle',
      })
    } finally {
      await routeFiber.dispose()
      await stop()
    }
  })
})

describe('Mtproto connection fibers', () => {
  it('creates a derived connection context and disposes its fiber when the socket closes', async () => {
    const { ctx, service, stop } = await makeService()
    const states: string[] = []
    let openedScope: import('./rpc/context.js').MtprotoConnectionScope | undefined
    const dispose = ctx.on('mtproto/connection', function (scope, state) {
      expect(Context.is(this)).toBe(true)
      expect(this.mtprotoConnection).toBe(scope)
      expect(this.fiber.name).toBe('connectionFiber')
      states.push(state)
      if (state === 'open') openedScope = scope
    })
    const socket = connectTcp({ host: '127.0.0.1', port: service.port })
    try {
      await once(socket, 'connect')
      const connections = connectionsOf(service)
      await vi.waitFor(() => expect(connections.size).toBe(1))
      const connectionFiber = [...connections.values()][0]!.fiber!
      await connectionFiber.await()
      expect(openedScope?.connection.label).toContain('127.0.0.1')
      socket.destroy()
      await once(socket, 'close')
      await connectionFiber.dispose()
      await vi.waitFor(() => {
        expect(connections.size).toBe(0)
      })
      await vi.waitFor(() => expect(states).toEqual(['open', 'close']))
    } finally {
      dispose()
      socket.destroy()
      await stop()
    }
  })

  it('evicts the oldest connection from one IP and keeps the reconnecting client online', async () => {
    const { service, stop } = await makeService({
      maxConnections: 8,
      maxConnectionsPerIp: 2,
      connectionIdleTimeoutMs: 0,
    })
    const sockets: Array<ReturnType<typeof connectTcp>> = []
    try {
      const first = await openSocket(service.port)
      sockets.push(first)
      const second = await openSocket(service.port)
      sockets.push(second)
      await vi.waitFor(() => expect(service.activeConnectionCount).toBe(2))

      const firstClosed = once(first, 'close')
      const replacement = await openSocket(service.port)
      sockets.push(replacement)
      await firstClosed

      await vi.waitFor(() => expect(service.activeConnectionCount).toBe(2))
      expect(first.destroyed).toBe(true)
      expect(second.destroyed).toBe(false)
      expect(replacement.destroyed).toBe(false)
    } finally {
      await Promise.all(sockets.map(destroySocket))
      await stop()
    }
  })

  it('enforces the global connection cap independently of the per-IP cap', async () => {
    const { service, stop } = await makeService({
      maxConnections: 2,
      maxConnectionsPerIp: 8,
      connectionIdleTimeoutMs: 0,
    })
    const sockets: Array<ReturnType<typeof connectTcp>> = []
    try {
      const first = await openSocket(service.port)
      sockets.push(first)
      sockets.push(await openSocket(service.port))
      await vi.waitFor(() => expect(service.activeConnectionCount).toBe(2))

      const firstClosed = once(first, 'close')
      sockets.push(await openSocket(service.port))
      await firstClosed

      await vi.waitFor(() => expect(service.activeConnectionCount).toBe(2))
      expect(first.destroyed).toBe(true)
    } finally {
      await Promise.all(sockets.map(destroySocket))
      await stop()
    }
  })

  it('closes a TCP connection that remains completely idle', async () => {
    const { service, stop } = await makeService({
      connectionIdleTimeoutMs: 50,
      keepAliveInitialDelayMs: 10,
    })
    const socket = await openSocket(service.port)
    try {
      await once(socket, 'close')
      expect(socket.destroyed).toBe(true)
      await vi.waitFor(() => expect(service.activeConnectionCount).toBe(0))
    } finally {
      await destroySocket(socket)
      await stop()
    }
  })
})

// Keep the import referenced for type stability of the fixture shape.
void (null as unknown as ServerSession | ServerConnection | undefined)


describe('service idle memory maintenance', () => {
  it('sweeps without new traffic, pins in-flight handlers, and clears on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const { service, stop } = await makeService()
    const internals = service as unknown as {
      _getAuthKeyData<T>(id: Uint8Array): T | null
      _setAuthKeyData(id: Uint8Array, data: unknown): void
      _authApiLayers: Map<string, number>
      _rpcDependencies: RpcDependencyRegistry
    }
    const key = Uint8Array.of(1)
    const idleKey = Uint8Array.of(2)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      const shared = { active: true }
      internals._setAuthKeyData(key, shared)
      expect(internals._getAuthKeyData(key.slice())).toBe(shared)
      expect(authKeyIdHex(Uint8Array.of(0, 1, 2, 3, 0xfc, 0xfd, 0xfe, 0xff))).toBe('00010203fcfdfeff')
      internals._setAuthKeyData(idleKey, { idle: true })
      internals._authApiLayers.set(authKeyIdHex(idleKey), 228)
      const pending = internals._rpcDependencies.execute(key, Long.ONE, 'test', async () => {
        await gate
        return { reqMsgId: Long.ONE, body: new Uint8Array(1024), resultKind: 'test' }
      })
      await vi.advanceTimersByTimeAsync(AUTH_KEY_DATA_IDLE_TTL_MS + 5000)
      expect(internals._getAuthKeyData(idleKey)).toBeNull()
      expect(internals._authApiLayers.has(authKeyIdHex(idleKey))).toBe(false)
      expect(internals._getAuthKeyData(key)).toEqual({ active: true })
      release()
      await pending
      await vi.advanceTimersByTimeAsync(AUTH_KEY_DATA_IDLE_TTL_MS - 5000)
      expect(internals._getAuthKeyData(key.slice())).toEqual({ active: true }) // read refreshes TTL
      await vi.advanceTimersByTimeAsync(AUTH_KEY_DATA_IDLE_TTL_MS - 5000)
      expect(internals._getAuthKeyData(key)).toEqual({ active: true })
      await vi.advanceTimersByTimeAsync(AUTH_KEY_DATA_IDLE_TTL_MS + 5000)
      expect(internals._getAuthKeyData(key)).toBeNull()
      internals._setAuthKeyData(key, { shutdown: true })
      internals._authApiLayers.set(authKeyIdHex(key), 228)
    } finally {
      release()
      await stop()
    }
    expect(internals._getAuthKeyData(key)).toBeNull()
    expect(internals._authApiLayers.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
