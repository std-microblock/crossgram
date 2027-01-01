import { describe, expect, it, vi } from 'vitest'
import Long from 'long'
import type { Context } from 'cordis'
import type { ServerRpcContext } from '@mtproto-relay/mtproto'
import {
  createSessionResolver, finalizeAuthorizedSession, type BridgeSessionState,
} from './session-service.js'
import type { SessionIndex } from './rpc/index.js'
import type { PlatformSession } from './platform.js'

const authKeyId = new Uint8Array(8).fill(0x11)
const session = {
  platformId: 'qqnt', platformSessionId: 'qq-main', userId: 'self', credentials: {}, metadata: {},
}

function createRpc(
  connection: object,
  platformData: { value: BridgeSessionState | null },
  key: Uint8Array = authKeyId,
): ServerRpcContext {
  return {
    connection: connection as ServerRpcContext['connection'],
    apiLayer: 228,
    authKeyId: key,
    sessionId: Long.ONE,
    isAuthorized: true,
    clientInfo: {
      apiId: 2040, deviceModel: 'Desktop', systemVersion: 'Linux', appVersion: '1.0',
      systemLangCode: 'en', langPack: 'tdesktop', langCode: 'en',
    },
    connectedAt: 1,
    lastActiveAt: 1,
    sendUpdate() {},
    getPlatformData: <T>() => platformData.value as T,
    setPlatformData: (value) => { platformData.value = value as BridgeSessionState },
  }
}

function setup(
  onAuthorizedSession: (session: PlatformSession, authKey: string, rpc: ServerRpcContext) => Promise<void>,
  onResumedConnection?: (session: PlatformSession, authKey: string, rpc: ServerRpcContext, idleMs: number) => void,
) {
  const platform = { platformKind: 'qq' }
  const context = {
    database: {
      get: vi.fn(async (table: string) => {
        if (table === 'mtproto_auth_binding') return [{ ...session }]
        if (table === 'mtproto_platform_session') return [{ ...session, id: session.platformSessionId, active: true }]
        if (table === 'mtproto_auth_session') return [{ virtualPhone: '888000000000' }]
        throw new Error(`unexpected table: ${table}`)
      }),
    },
  } as unknown as Context
  const subscriptions = { ensure: vi.fn(async () => {}) }
  const sharedStates = new Map<string, SessionIndex>()
  const resolve = createSessionResolver({
    ctx: context,
    platforms: { get: vi.fn(() => platform), require: vi.fn(() => platform), ids: ['qqnt'] } as never,
    stickerRpcFor: () => ({}) as never,
    reactionRpcFor: () => ({}) as never,
    resources: {} as never,
    store: { getUser: vi.fn(async () => ({ id: 1 })) } as never,
    drafts: {} as never,
    notificationSettings: {} as never,
    blockedPeers: {} as never,
    dialogFolders: {} as never,
    subscriptions: subscriptions as never,
    uploads: {} as never,
    systemPeers: {} as never,
    onDraftUpdate: async () => {},
    onAuthorizedSession,
    onResumedConnection,
    messageProjection: {} as never,
    sharedStates,
  })
  return { resolve, subscriptions, sharedStates }
}

describe('createSessionResolver authorization lifecycle', () => {
  it('authorizes each live connection once when contexts share an auth-key cache', async () => {
    const onAuthorizedSession = vi.fn<(session: PlatformSession, authKey: string, rpc: ServerRpcContext) => Promise<void>>(async () => {})
    const { resolve } = setup(onAuthorizedSession)
    const platformData = { value: null as BridgeSessionState | null }
    const first = createRpc({}, platformData)
    const second = createRpc({}, platformData)

    await resolve(first)
    await resolve(first)
    await resolve(second)
    await resolve(second)

    expect(onAuthorizedSession).toHaveBeenCalledTimes(2)
    expect(onAuthorizedSession.mock.calls.map(([, , rpc]) => rpc.connection)).toEqual([
      first.connection, second.connection,
    ])
  })

  it('finalizes provisional authorization after binding persistence and retries failures once', async () => {
    let bindingPersisted = false
    const onAuthorizedSession = vi.fn<(session: PlatformSession, authKey: string, rpc: ServerRpcContext) => Promise<void>>()
      .mockImplementationOnce(async () => { expect(bindingPersisted).toBe(true) })
      .mockRejectedValueOnce(new Error('replay failed'))
      .mockResolvedValueOnce(undefined)
    const { resolve } = setup(onAuthorizedSession)
    const platformData = { value: null as BridgeSessionState | null }
    const first = createRpc({}, platformData)
    const second = createRpc({}, platformData)

    const provisional = await resolve(first, { platformId: session.platformId, platformSessionId: session.platformSessionId }, false)
    expect(onAuthorizedSession).not.toHaveBeenCalled()
    await finalizeAuthorizedSession(first, provisional, async () => { bindingPersisted = true }, resolve)
    expect(onAuthorizedSession).toHaveBeenCalledTimes(1)
    await resolve(first)
    expect(onAuthorizedSession).toHaveBeenCalledTimes(1)
    await expect(resolve(second)).rejects.toThrow('replay failed')
    await resolve(second)

    expect(onAuthorizedSession).toHaveBeenCalledTimes(3)
    expect(onAuthorizedSession.mock.calls.map(([, , rpc]) => rpc.connection)).toEqual([
      first.connection, second.connection, second.connection,
    ])
  })

  it('asks a connection that resumes after a long silence to recover missed updates', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
      const onAuthorizedSession = vi.fn(async () => {})
      const onResumedConnection = vi.fn()
      const { resolve } = setup(onAuthorizedSession, onResumedConnection)
      const platformData = { value: null as BridgeSessionState | null }
      const connection = {}
      const phone = createRpc(connection, platformData)

      await resolve(phone)
      vi.advanceTimersByTime(30_000)
      await resolve(phone)
      expect(onResumedConnection).not.toHaveBeenCalled()

      // 手机整夜休眠：连接在服务端仍被视为存活（服务端推送会重置 socket 空闲超时），
      // 客户端醒来后的第一条 RPC 必须触发补差，而不是等下一次实时推送跳 seq。
      vi.advanceTimersByTime(8 * 3600_000)
      await resolve(phone)
      expect(onResumedConnection).toHaveBeenCalledTimes(1)
      expect(onResumedConnection.mock.calls[0]![2].connection).toBe(phone.connection)
      expect(onResumedConnection.mock.calls[0]![3]).toBeGreaterThanOrEqual(8 * 3600_000)

      // 恢复后的正常对话不再重复触发。
      vi.advanceTimersByTime(1_000)
      await resolve(phone)
      expect(onAuthorizedSession).toHaveBeenCalledTimes(1)
      expect(onResumedConnection).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shares one SessionIndex per platformSessionId across devices and releases it on deactivation', async () => {
    const { resolve, sharedStates } = setup(async () => {})
    const first = createRpc({}, { value: null }, new Uint8Array(8).fill(0x11))
    const second = createRpc({}, { value: null }, new Uint8Array(8).fill(0x22))

    await resolve(first)
    const initial = sharedStates.get(session.platformSessionId)
    expect(initial).toBeDefined()
    await resolve(second)
    expect(sharedStates.size).toBe(1)
    expect(sharedStates.get(session.platformSessionId)).toBe(initial)

    resolve.releaseSession(session.platformSessionId)
    expect(sharedStates.size).toBe(0)
  })
})
