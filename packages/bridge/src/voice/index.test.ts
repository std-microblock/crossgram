import Timer from '@cordisjs/plugin-timer'
import type { tl } from '@mtcute/core'
import { RpcRouter, type ServerRpcContext } from '@mtproto-relay/mtproto'
import { Context } from 'cordis'
import Long from 'long'
import { describe, expect, it, vi } from 'vitest'
import type { MessageStore } from '../message-store.js'
import type { PlatformRegistry } from '../platform-manager.js'
import type { IMPlatform, PlatformSession } from '../platform.js'
import type { UpdateManager } from '../update-manager.js'
import type { VoiceWorkerClient } from './call-registry.js'
import { registerVoice } from './index.js'

const session: PlatformSession = {
  platformSessionId: 's1', platformId: 'custom', userId: 'self', credentials: {}, metadata: {},
}
const protocol: tl.RawPhoneCallProtocol = {
  _: 'phoneCallProtocol', udpP2p: true, udpReflector: false, minLayer: 65, maxLayer: 92, libraryVersions: ['5.0.0'],
}
const rpcCtx = { authKeyId: Uint8Array.of(0x0a, 0xbc), connection: { remoteAddress: '127.0.0.1' } } as ServerRpcContext

function makeWorker(): VoiceWorkerClient {
  return {
    protocol,
    prepareTelegramCaller: vi.fn(async () => ({ state: 'ready' as const, gAHash: new Uint8Array(32).fill(1) })),
    completeTelegramCaller: vi.fn(async () => ({
      state: 'media-active' as const, gA: new Uint8Array(256).fill(2), keyFingerprint: Long.ONE,
    })),
    discardCall: vi.fn(async () => {}),
    sendSignalingData: vi.fn(async () => {}),
  }
}

async function setup(options: { worker?: VoiceWorkerClient, voiceCalls?: IMPlatform['voiceCalls'] } = {}) {
  const ctx = new Context()
  await ctx.plugin(Timer)
  const router = new RpcRouter()
  ctx.mtproto = { register: (method: string, handler: Parameters<RpcRouter['register']>[2]) => router.register(ctx, method, handler) } as never
  const map = new Map<string, IMPlatform>()
  const platform = {
    platformKind: 'not-qq',
    capabilities: {} as IMPlatform['capabilities'],
    voiceCalls: options.voiceCalls,
    subscribe: vi.fn(),
    sendMessage: vi.fn(),
  } satisfies IMPlatform
  map.set('custom', platform)
  const platforms = { get: (id: string) => map.get(id) } as PlatformRegistry
  const store = {
    getUser: vi.fn(async (_pid: string, uid: string) => ({ id: uid === 'self' ? 1 : 2 })),
  } as unknown as MessageStore
  const updates = {
    publishPhoneCall: vi.fn(async () => 1),
    publishPhoneSignaling: vi.fn(async () => 1),
    replayPhoneCall: vi.fn(async () => 1),
  } as unknown as UpdateManager
  const runtime = registerVoice(ctx, {
    config: { serverHost: '127.0.0.1', voiceDirectIce: true, voiceWorker: options.worker },
    platforms,
    store,
    updates,
    requireSession: async () => ({ platform, session } as never),
  })
  return { ctx, router, runtime, updates }
}

describe('registerVoice', () => {
  it('omits the 1s expiry interval when no voice worker is configured', async () => {
    const { ctx, router } = await setup()
    expect(ctx.fiber.getEffects().some((effect) => effect.label === 'ctx.interval()')).toBe(false)
    expect(router.routes.size).toBe(9)
    await expect(router.dispatch(ctx, rpcCtx, { _: 'messages.getDhConfig', version: 1, randomLength: 8 }))
      .resolves.toMatchObject({ _: 'messages.dhConfigNotModified' })
    await expect(router.dispatch(ctx, rpcCtx, { _: 'phone.getCallConfig' }))
      .resolves.toEqual({ _: 'dataJSON', data: '{}' })
    await expect(router.dispatch(ctx, rpcCtx, {
      _: 'phone.requestCall', userId: { _: 'inputUserEmpty' }, randomId: 1, gAHash: new Uint8Array(32), protocol,
    })).resolves.toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'CALL_PLATFORM_UNSUPPORTED' })
    await expect(router.dispatch(ctx, rpcCtx, {
      _: 'phone.confirmCall', peer: { _: 'inputPhoneCall', id: Long.ONE, accessHash: Long.ONE },
      gA: new Uint8Array(256), keyFingerprint: Long.ONE, protocol,
    })).resolves.toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'CALL_OUTGOING_UNSUPPORTED' })
    await ctx.fiber.dispose()
  })

  it('registers the expiry interval and routes incoming/ended events using platform.voiceCalls capability', async () => {
    const worker = makeWorker()
    const control = vi.fn(async () => {})
    const { ctx, router, runtime, updates } = await setup({ worker, voiceCalls: { control } })
    expect(ctx.fiber.getEffects().some((effect) => effect.label === 'ctx.interval()')).toBe(true)

    await expect(router.dispatch(ctx, rpcCtx, {
      _: 'phone.requestCall', userId: { _: 'inputUserEmpty' }, randomId: 1, gAHash: new Uint8Array(32), protocol,
    })).resolves.toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'CALL_OUTGOING_UNSUPPORTED' })

    await runtime.handleEvent(session, {
      type: 'voice-call', callRef: 'ref-1', signal: 'incoming', media: 'voice',
      conversation: { id: 'remote', kind: 'direct', title: 'Remote' }, timestamp: 1,
    })
    expect(worker.prepareTelegramCaller).toHaveBeenCalledOnce()
    expect(updates.publishPhoneCall).toHaveBeenCalledOnce()

    await runtime.handleEvent(session, {
      type: 'voice-call', callRef: 'ref-1', signal: 'ended', media: 'voice',
      conversation: { id: 'remote', kind: 'direct', title: 'Remote' }, timestamp: 2,
    })
    expect(worker.discardCall).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('disposes the owned socket worker cleanly when the fiber stops', async () => {
    const ctx = new Context()
    await ctx.plugin(Timer)
    const router = new RpcRouter()
    ctx.mtproto = { register: (method: string, handler: Parameters<RpcRouter['register']>[2]) => router.register(ctx, method, handler) } as never
    registerVoice(ctx, {
      config: { voiceWorkerSocketPath: '/unused/voice-worker.sock' },
      platforms: { get: () => undefined } as unknown as PlatformRegistry,
      store: {} as MessageStore,
      updates: {} as UpdateManager,
      requireSession: async () => { throw new Error('unused') },
    })
    expect(ctx.fiber.getEffects().some((effect) => effect.label === 'mtproto-bridge.voice-calls')).toBe(true)
    expect(ctx.fiber.getEffects().some((effect) => effect.label === 'ctx.interval()')).toBe(true)
    await expect(ctx.fiber.dispose()).resolves.toBeUndefined()
  })
})
