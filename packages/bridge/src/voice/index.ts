import type {} from '@cordisjs/plugin-timer'
import type { tl } from '@mtcute/core'
import { RpcError, type ServerRpcContext } from '@mtproto-relay/mtproto'
import type { Context } from 'cordis'
import z from 'schemastery'
import type { BridgeSessionState } from '../bridge-service.js'
import type { MessageStore } from '../message-store.js'
import type { PlatformRegistry } from '../platform-manager.js'
import type { IMEvent, PlatformSession } from '../platform.js'
import type { UpdateManager } from '../update-manager.js'
import { bytesToHex } from '../util/bytes.js'
import { CallRegistry, type VoiceMediaStartProvider, type VoiceWorkerClient } from './call-registry.js'
import { createBuiltInVoiceMediaProvider } from './media-config.js'
import type { VoiceCallMediaProvider } from './media.js'
import { VoiceRpc, getDhConfig } from './voice-rpc.js'
import { VoiceWorkerSocketClient } from './voice-worker-client.js'

export * from './call-registry.js'
export * from './media.js'
export * from './media-config.js'
export * from './voice-worker-client.js'
export * from './voice-rpc.js'

export interface VoiceConfig {
  serverHost?: string
  voiceWorker?: VoiceWorkerClient
  /** 本地 Rust voice-worker Unix socket 路径；为空则禁用语音通话。 */
  voiceWorkerSocketPath?: string
  voiceWorkerTimeoutMs?: number
  /** 通话级媒体中继配置源；未配置时拒绝启动语音媒体。 */
  voiceMediaStartProvider?: VoiceMediaStartProvider
  /** 仅当 MTProto 主机为回环或内网地址时允许直连 ICE。 */
  voiceDirectIce?: boolean
  voiceTurnHost?: string
  voiceTurnPort?: number
  /** Coturn REST 鉴权共享密钥，仅向外派生单次通话的临时凭据。 */
  voiceTurnSharedSecret?: string
  voiceTurnTtlSeconds?: number
}

export const VoiceConfigSchema = {
  voiceWorkerSocketPath: z.string().default(''),
  voiceWorkerTimeoutMs: z.natural().min(1).max(60_000).default(5_000),
  voiceDirectIce: z.boolean().default(true),
  voiceTurnHost: z.string().default(''),
  voiceTurnPort: z.natural().min(1).max(65_535).default(3478),
  voiceTurnSharedSecret: z.string().role('secret').default(''),
  voiceTurnTtlSeconds: z.natural().min(60).max(86_400).default(3_600),
}

export interface RegisterVoiceOptions {
  readonly config: VoiceConfig
  readonly platforms: PlatformRegistry
  readonly store: MessageStore
  readonly updates: UpdateManager
  readonly requireSession: (rpc: ServerRpcContext) => Promise<BridgeSessionState>
}

export interface VoiceRuntime {
  readonly calls: CallRegistry
  readonly rpc: VoiceRpc
  handleEvent(session: PlatformSession, event: Extract<IMEvent, { type: 'voice-call' }>): Promise<void>
  replay(session: PlatformSession, authKeyId: string): Promise<void>
}

const authKeyHex = (rpc: ServerRpcContext): string | undefined =>
  rpc.authKeyId ? bytesToHex(rpc.authKeyId) : undefined

export function registerVoice(ctx: Context, options: RegisterVoiceOptions): VoiceRuntime {
  const { config, platforms, store, updates, requireSession } = options
  const logger = ctx.logger('bridge')
  const builtInMediaProvider = createBuiltInVoiceMediaProvider({
    serverHost: config.serverHost,
    directIce: config.voiceDirectIce,
    workerTimeoutMs: config.voiceWorkerTimeoutMs,
    turn: {
      host: config.voiceTurnHost,
      port: config.voiceTurnPort,
      sharedSecret: config.voiceTurnSharedSecret,
      ttlSeconds: config.voiceTurnTtlSeconds,
    },
    envTurnSharedSecret: process.env.CROSSGRAM_TURN_SHARED_SECRET,
  })
  const socketWorker = !config.voiceWorker && config.voiceWorkerSocketPath
    ? new VoiceWorkerSocketClient({
        socketPath: config.voiceWorkerSocketPath,
        timeoutMs: config.voiceWorkerTimeoutMs,
        onDiagnostic: (phase, code) => logger.warn('voice worker media lifecycle phase=%s code=%s', phase, code),
      })
    : undefined
  const worker = config.voiceWorker ?? socketWorker
  const media: VoiceCallMediaProvider = {
    async start(call, session, endpoint) {
      const platform = platforms.get(session.platformId)
      if (!platform?.voiceMedia) throw new Error('platform voice media is unavailable')
      return platform.voiceMedia.start(call, session, endpoint)
    },
  }
  const calls = new CallRegistry({
    worker,
    media,
    mediaStartProvider: config.voiceMediaStartProvider ?? builtInMediaProvider,
    onMediaDiagnostic: (phase, code) => logger.warn('voice media attachment phase=%s code=%s', phase, code),
    publish: async ({ session, update, excludeAuthKeyId }) => {
      const delivered = await updates.publishPhoneCall(session, update, excludeAuthKeyId)
      logger.info('voice phone call update state=%s delivered=%d', update.phoneCall._, delivered)
      return delivered
    },
    publishSignaling: (session, update) => updates.publishPhoneSignaling(session, update),
    replay: async (session, update, authKeyId) => {
      const delivered = await updates.replayPhoneCall(session, update, authKeyId)
      logger.info('voice phone call update state=%s delivered=%d replay=true', update.phoneCall._, delivered)
      return delivered
    },
  })
  const voice = new VoiceRpc(calls, store)
  socketWorker?.setEventHandler((call, event) => calls.handleWorkerEvent(call, event))
  if (worker) {
    ctx.interval(() => {
      void calls.expire().catch(() => logger.warn('voice call expiry failed'))
    }, 1_000)
  }
  if (socketWorker) {
    ctx.effect(() => () => socketWorker.close(), 'mtproto-bridge.voice-calls')
  }

  // 语音通话状态为纯内存瞬态，不写入 update 日志。
  const rpc = ctx.mtproto
  rpc.register('messages.getDhConfig', async (r, req) => {
    await requireSession(r)
    return getDhConfig(req as tl.messages.RawGetDhConfigRequest)
  })
  rpc.register('phone.getCallConfig', async (r) => {
    await requireSession(r)
    return voice.getCallConfig()
  })
  rpc.register('phone.requestCall', async (r) => voice.request((await requireSession(r)).platform))
  rpc.register('phone.receivedCall', async (r, req) => {
    logger.info('phone.receivedCall reached')
    return voice.received((await requireSession(r)).session, req as tl.phone.RawReceivedCallRequest, authKeyHex(r))
  })
  rpc.register('phone.acceptCall', async (r, req) => {
    logger.info('phone.acceptCall reached')
    return voice.accept(
      (await requireSession(r)).session, req as tl.phone.RawAcceptCallRequest, authKeyHex(r), r.afterResponse,
    )
  })
  rpc.register('phone.confirmCall', async (r) => {
    await requireSession(r)
    throw new RpcError(400, 'CALL_OUTGOING_UNSUPPORTED')
  })
  rpc.register('phone.discardCall', async (r, req) =>
    voice.discard((await requireSession(r)).session, req as tl.phone.RawDiscardCallRequest, authKeyHex(r)))
  rpc.register('phone.sendSignalingData', async (r, req) =>
    voice.sendSignalingData((await requireSession(r)).session, req as tl.phone.RawSendSignalingDataRequest))
  rpc.register('phone.saveCallDebug', async (r, req) =>
    voice.saveCallDebug((await requireSession(r)).session, req as tl.phone.RawSaveCallDebugRequest))

  return {
    calls,
    rpc: voice,
    async handleEvent(session, event) {
      const platform = platforms.get(session.platformId)
      if (!worker || !platform?.voiceCalls || event.media !== 'voice') return
      if (event.signal === 'incoming') {
        await voice.receiveIncoming(session, event.conversation.id, event.callRef, {
          control: (operation) => platform.voiceCalls!.control(session, event.callRef, operation),
        })
      } else if (event.signal === 'ended') {
        await voice.platformEnded(session, event.callRef)
      }
    },
    replay: (session, authKeyId) => calls.replay(session, authKeyId),
  }
}
