import { randomBytes } from 'node:crypto'
import type { tl } from '@mtcute/core'
import { RpcError, type BareBool } from '@mtproto-relay/mtproto'
import type { MessageStore } from '../message-store.js'
import type { IMPlatform, PlatformSession } from '../platform.js'
import { boolTl, unixNow } from '../util/async.js'
import {
  CallRegistry, type CallPeer, type PlatformCallControl, VoiceCallError,
} from './call-registry.js'

const DH_CONFIG_VERSION = 1
const MAX_DH_RANDOM_LENGTH = 1_024

// Standard Telegram 2048-bit safe prime; must match TELEGRAM_DH_PRIME_HEX in packages/voice-worker/src/crypto.rs.
export const TELEGRAM_DH_PRIME = Uint8Array.from(Buffer.from([
  'C71CAEB9C6B1C9048E6C522F70F13F73980D40238E3E21C14934D037563D930F',
  '48198A0AA7C14058229493D22530F4DBFA336F6E0AC925139543AED44CCE7C372',
  '0FD51F69458705AC68CD4FE6B6B13ABDC9746512969328454F18FAF8C595F642',
  '477FE96BB2A941D5BCD1D4AC8CC49880708FA9B378E3C4F3A9060BEE67CF9A4A',
  '4A695811051907E162753B56B0F6B410DBA74D8A84B2A14B3144E0EF1284754F',
  'D17ED950D5965B4B9DD46582DB1178D169C6BC465B0D6FF9CA3928FEF5B9AE4E',
  '418FC15E83EBEA0F87FA9FF5EED70050DED2849F47BF959D956850CE929851F0D',
  '8115F635B105EE2E4E15D04B2454BF6F4FADF034B10403119CD8E3B92FCC5B',
].join(''), 'hex'))

export type DhRandomSource = (size: number) => Uint8Array

/** Supplies the DH group Telegram clients need before they can call phone.acceptCall. */
export function getDhConfig(
  request: tl.messages.RawGetDhConfigRequest,
  random: DhRandomSource = randomBytes,
): tl.messages.TypeDhConfig {
  if (!Number.isSafeInteger(request.randomLength) || request.randomLength < 0 || request.randomLength > MAX_DH_RANDOM_LENGTH) {
    throw new RpcError(400, 'RANDOM_LENGTH_INVALID')
  }
  const randomValue = random(request.randomLength)
  if (request.version === DH_CONFIG_VERSION) return { _: 'messages.dhConfigNotModified', random: randomValue }
  return { _: 'messages.dhConfig', g: 3, p: TELEGRAM_DH_PRIME.slice(), version: DH_CONFIG_VERSION, random: randomValue }
}

/** RPC adapter around the transient registry; it performs no database writes. */
export class VoiceRpc {
  constructor(
    private readonly _calls: CallRegistry,
    private readonly _store: MessageStore,
  ) {}

  async getCallConfig(): Promise<tl.RawDataJSON> {
    // No relay credentials or worker endpoint data are ever exposed to JS clients.
    return { _: 'dataJSON', data: '{}' }
  }

  async request(platform: IMPlatform): Promise<never> {
    throw new RpcError(400, platform.voiceCalls ? 'CALL_OUTGOING_UNSUPPORTED' : 'CALL_PLATFORM_UNSUPPORTED')
  }

  received(session: PlatformSession, request: tl.phone.RawReceivedCallRequest, excludeAuthKeyId?: string): Promise<BareBool> {
    return wrap(async () => {
      await this._calls.received(session, peer(request.peer), excludeAuthKeyId)
      return boolTl(true)
    })
  }

  accept(
    session: PlatformSession,
    request: tl.phone.RawAcceptCallRequest,
    excludeAuthKeyId?: string,
    afterResponse?: (task: () => void | Promise<void>) => void,
  ): Promise<tl.phone.RawPhoneCall> {
    return wrap(() => this._calls.accept(
      session, peer(request.peer), request.gB, request.protocol, excludeAuthKeyId, afterResponse,
    ))
  }

  async discard(session: PlatformSession, request: tl.phone.RawDiscardCallRequest, excludeAuthKeyId?: string): Promise<tl.RawUpdates> {
    if (request.video) throw new RpcError(400, 'CALL_VIDEO_UNSUPPORTED')
    return wrap(async () => ({
      _: 'updates',
      updates: [{
        _: 'updatePhoneCall',
        phoneCall: await this._calls.discard(session, peer(request.peer), request.reason, request.duration, excludeAuthKeyId),
      }],
      users: [], chats: [], date: unixNow(), seq: 0,
    }))
  }

  sendSignalingData(session: PlatformSession, request: tl.phone.RawSendSignalingDataRequest): Promise<BareBool> {
    return wrap(async () => {
      await this._calls.sendSignalingData(session, peer(request.peer), request.data)
      return boolTl(true)
    })
  }

  saveCallDebug(session: PlatformSession, request: tl.phone.RawSaveCallDebugRequest): Promise<BareBool> {
    return wrap(async () => {
      await this._calls.saveCallDebug(session, peer(request.peer), request.debug)
      return boolTl(true)
    })
  }

  /** Native-call ingress seam; callers must have already authenticated the event. */
  async receiveIncoming(
    session: PlatformSession,
    remotePlatformUserId: string,
    correlationId: string,
    platformControl?: PlatformCallControl,
  ): Promise<tl.RawPhoneCallRequested | tl.RawPhoneCallDiscarded | undefined> {
    const [self, remote] = await Promise.all([
      this._store.getUser(session.platformId, session.userId),
      this._store.getUser(session.platformId, remotePlatformUserId),
    ])
    if (!self || !remote || self.id === remote.id) throw new RpcError(400, 'CALL_USER_INVALID')
    return wrap(() => this._calls.receiveIncoming({
      session, selfId: self.id, callerId: remote.id, correlationId, platformCallRef: correlationId, platformControl,
    }))
  }

  platformEnded(session: PlatformSession, correlationId: string): Promise<void> {
    return wrap(() => this._calls.platformEnded(session, correlationId))
  }
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof RpcError) throw error
    if (error instanceof VoiceCallError) throw new RpcError(400, error.code)
    throw new RpcError(500, 'CALL_WORKER_FAILED')
  }
}

function peer(input: tl.TypeInputPhoneCall): CallPeer {
  if (input._ !== 'inputPhoneCall') throw new RpcError(400, 'CALL_PEER_INVALID')
  return { id: input.id, accessHash: input.accessHash }
}
