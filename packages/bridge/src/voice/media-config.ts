import { createHmac } from 'node:crypto'
import { isDirectIceHost } from '../util/net.js'
import type { VoiceMediaStartProvider } from './call-registry.js'
import type { VoiceWorkerRtcServer } from './voice-worker-client.js'

const DEFAULT_WORKER_TIMEOUT_MS = 5_000

export interface BuiltInVoiceMediaProviderOptions {
  readonly serverHost?: string
  readonly directIce?: boolean
  readonly workerTimeoutMs?: number
  readonly turn?: {
    readonly host?: string
    readonly port?: number
    readonly sharedSecret?: string
    readonly ttlSeconds?: number
  }
  readonly envTurnSharedSecret?: string
  readonly now?: () => number
}

export function createBuiltInVoiceMediaProvider(
  options: BuiltInVoiceMediaProviderOptions,
): VoiceMediaStartProvider | undefined {
  const hasDirectIce = Boolean(options.directIce && options.serverHost && isDirectIceHost(options.serverHost))
  const turnSharedSecret = options.turn?.sharedSecret || options.envTurnSharedSecret
  const hasTurn = Boolean(options.turn?.host && turnSharedSecret)
  if (!hasDirectIce && !hasTurn) return undefined
  const timeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS

  return {
    async get(call) {
      const rtcServers: VoiceWorkerRtcServer[] = []
      if (hasTurn) {
        const expires = Math.floor((options.now?.() ?? Date.now()) / 1_000) + (options.turn?.ttlSeconds ?? 3_600)
        const username = `${expires}:${call.callId}`
        rtcServers.push({
          id: 1,
          host: options.turn!.host!,
          port: options.turn!.port ?? 3478,
          username,
          password: createHmac('sha1', turnSharedSecret!).update(username).digest('base64'),
          turn: true,
          tcp: false,
        })
      }
      return {
        initializationTimeoutMs: timeoutMs,
        receiveTimeoutMs: timeoutMs,
        enableP2p: true, allowTcp: false, protocolV1: true,
        enableAec: true, enableNs: true, enableAgc: true, endpoints: [],
        rtcServers,
      }
    },
  }
}
