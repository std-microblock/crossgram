import { randomBytes } from 'node:crypto'
import type { tl } from '@mtcute/core'
import Long from 'long'
import type { PlatformSession } from '../platform.js'
import { BoundedMap, KeyedQueue, unixNow } from '../util/async.js'
import {
  VoiceMediaAttachment, type VoiceCallMediaProvider, type VoiceMediaTerminalPhase, type VoiceWorkerMediaEndpoint,
} from './media.js'
import type { VoiceWorkerEvent, VoiceWorkerMediaStartConfig } from './voice-worker-client.js'

export type VoiceCallState = 'initializing' | 'requested' | 'received' | 'accepted' | 'active' | 'discarded'
export type TelegramCallRole = 'caller' | 'recipient'
type VoiceWorkerState = 'ready' | 'media-active' | 'busy' | 'unsupported'

export class VoiceCallError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export interface VoiceWorkerCall {
  readonly callId: string
  readonly callerId: number
  readonly participantId: number
  readonly telegramRole: TelegramCallRole
  readonly protocol: tl.TypePhoneCallProtocol
  readonly platformCallRef?: string
  readonly mediaStartConfig?: VoiceWorkerMediaStartConfig
}

export interface VoiceMediaStartProvider {
  get(call: VoiceWorkerCall, session: PlatformSession): Promise<VoiceWorkerMediaStartConfig | undefined>
}

export interface VoiceWorkerCallerPreparation {
  readonly state: VoiceWorkerState
  readonly gAHash?: Uint8Array
}

export interface VoiceWorkerCallerCompletion {
  readonly state: VoiceWorkerState
  readonly gA?: Uint8Array
  readonly keyFingerprint?: Long
}

export interface VoiceCallDebugSummary {
  readonly bytes: number
  readonly topLevelKeys: string[]
}

/** 原生语音 worker 接口（DH 私钥与共享密钥保留在 worker 内部）。 */
export interface VoiceWorkerClient {
  readonly protocol: tl.TypePhoneCallProtocol
  prepareTelegramCaller(call: VoiceWorkerCall): Promise<VoiceWorkerCallerPreparation>
  completeTelegramCaller(call: VoiceWorkerCall, gB: Uint8Array): Promise<VoiceWorkerCallerCompletion>
  discardCall(call: VoiceWorkerCall): Promise<void>
  attachMedia?(call: VoiceWorkerCall): Promise<VoiceWorkerMediaEndpoint>
  sendSignalingData(call: VoiceWorkerCall, data: Uint8Array): Promise<void>
  saveCallDebug?(call: VoiceWorkerCall, debug: VoiceCallDebugSummary): Promise<void>
}

export interface VoiceCallUpdate {
  readonly session: PlatformSession
  readonly update: tl.RawUpdatePhoneCall
  readonly excludeAuthKeyId?: string
}

export interface CallRegistryOptions {
  readonly worker?: VoiceWorkerClient
  readonly now?: () => number
  readonly randomBytes?: (size: number) => Uint8Array
  readonly timeoutMs?: number
  readonly publish?: (update: VoiceCallUpdate) => number | Promise<number>
  readonly publishSignaling?: (session: PlatformSession, update: tl.RawUpdatePhoneCallSignalingData) => number | Promise<number>
  readonly replay?: (session: PlatformSession, update: tl.RawUpdatePhoneCall, authKeyId: string) => number | Promise<number>
  readonly media?: VoiceCallMediaProvider
  readonly mediaStartProvider?: VoiceMediaStartProvider
  readonly onMediaDiagnostic?: (phase: VoiceMediaTerminalPhase, code: string) => void
}

export interface PlatformCallControl {
  control(operation: 'accept' | 'reject' | 'hangup'): Promise<void>
}

export interface IncomingCall {
  readonly session: PlatformSession
  readonly selfId: number
  readonly callerId: number
  /** 用于内存重试去重的上游关联 ID。 */
  readonly correlationId: string
  readonly platformCallRef?: string
  readonly platformControl?: PlatformCallControl
}

export interface CallPeer {
  readonly id: Long
  readonly accessHash: Long
}

interface StoredCall {
  readonly id: Long
  readonly accessHash: Long
  readonly session: PlatformSession
  readonly adminId: number
  readonly participantId: number
  readonly date: number
  readonly callerProtocol: tl.TypePhoneCallProtocol
  readonly incomingKey: string
  readonly deadline: number
  receiveDate?: number
  startDate?: number
  recipientProtocol?: tl.TypePhoneCallProtocol
  negotiatedProtocol: tl.TypePhoneCallProtocol
  pendingDelivery?: tl.TypePhoneCall
  pendingDeliveryExcludeAuthKeyId?: string
  state: VoiceCallState
  gAHash?: Uint8Array
  gB?: Uint8Array
  gA?: Uint8Array
  keyFingerprint?: Long
  discarded?: tl.TypePhoneCallDiscardReason
  duration?: number
  media?: VoiceMediaAttachment
  connections?: tl.TypePhoneConnection[]
  p2pAllowed?: boolean
  platformCallRef?: string
  platformControl?: PlatformCallControl
}

interface CallTombstone {
  readonly id: Long
  readonly accessHash: Long
  readonly sessionId: string
  readonly adminId: number
  readonly participantId: number
  readonly incomingKey: string
  readonly phoneCall: tl.RawPhoneCallDiscarded
  pendingDelivery: boolean
  readonly expiresAt: number
}

const GA_HASH_BYTES = 32
const DH_PUBLIC_BYTES = 256
const MAX_SIGNALING_BYTES = 4 * 1024
const MAX_SIGNALING_PER_MINUTE = 32
const MAX_DEBUG_BYTES = 8 * 1024
const MAX_DEBUG_KEYS = 16
const MAX_DEBUG_PER_MINUTE = 8
const MAX_CALL_DURATION_SECONDS = 86_400
const DEFAULT_TIMEOUT_MS = 60_000
const TOMBSTONE_TTL_MS = 5 * 60_000
const MAX_TOMBSTONES = 256

/** 按底层 64 位位模式比较，忽略有符号/无符号标记差异。 */
const sameWireLong = (a: Long, b: Long) => a.low === b.low && a.high === b.high
const cloneLong = (value: Long) => Long.fromBits(value.low, value.high, value.unsigned)
const callKey = (id: Long) => id.toUnsigned().toString()
const incomingKey = (session: PlatformSession, correlationId: string) => `${session.platformSessionId}\0${correlationId}`
const isRinging = (state: VoiceCallState) => state === 'initializing' || state === 'requested' || state === 'received'
const cloneProtocol = (p: tl.TypePhoneCallProtocol): tl.TypePhoneCallProtocol => ({ ...p, libraryVersions: [...p.libraryVersions] })

/** 单对单来电语音通话的纯内存状态机（不落库、不记入 update 日志）。 */
export class CallRegistry {
  private readonly _calls = new Map<string, StoredCall>()
  private readonly _sessionCalls = new Map<string, StoredCall>()
  private readonly _incomingCalls = new Map<string, StoredCall>()
  private readonly _tombstones = new BoundedMap<string, CallTombstone>(MAX_TOMBSTONES)
  private readonly _incomingTombstones = new Map<string, CallTombstone>()
  /** 会话占线时已拒接的上游来电键，用于重试去重。 */
  private readonly _occupiedIncomingReceipts = new BoundedMap<string, number>(MAX_TOMBSTONES)
  private readonly _queue = new KeyedQueue()
  private readonly _signalTimes = new Map<string, number[]>()
  private readonly _debugTimes = new Map<string, number[]>()
  private readonly _now: () => number
  private readonly _unixNow: () => number
  private readonly _randomBytes: (size: number) => Uint8Array
  private readonly _timeoutMs: number

  constructor(private readonly _options: CallRegistryOptions = {}) {
    this._now = _options.now ?? Date.now
    this._unixNow = _options.now ? () => Math.floor(_options.now!() / 1_000) : unixNow
    this._randomBytes = _options.randomBytes ?? randomBytes
    this._timeoutMs = _options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  async receiveIncoming(input: IncomingCall): Promise<tl.RawPhoneCallRequested | tl.RawPhoneCallDiscarded | undefined> {
    if (!input.correlationId) throw new VoiceCallError('CALL_CORRELATION_INVALID')
    const { session } = input
    return this._serialize(session.platformSessionId, async () => {
      const correlationKey = incomingKey(session, input.correlationId)
      if (this._occupiedIncomingReceipts.has(correlationKey)) return undefined
      const retried = this._incomingCalls.get(correlationKey)
      if (retried && retried.state !== 'discarded') {
        await this._deliverPending(retried)
        return this._requested(retried)
      }
      const tombstone = this._incomingTombstones.get(correlationKey)
      if (tombstone) {
        if (tombstone.sessionId !== session.platformSessionId
          || tombstone.adminId !== input.callerId
          || tombstone.participantId !== input.selfId) throw new VoiceCallError('CALL_OCCUPY_FAILED')
        await this._deliverTombstone(tombstone, session)
        return this._discarded(tombstone)
      }
      const occupied = this._sessionCalls.get(session.platformSessionId)
      if (occupied && occupied.state !== 'discarded') {
        if (!input.platformControl) throw new VoiceCallError('CALL_OCCUPY_FAILED')
        await input.platformControl.control('reject')
        this._occupiedIncomingReceipts.set(correlationKey, this._now() + TOMBSTONE_TTL_MS)
        return undefined
      }
      const call = this._create(session, input.callerId, input.selfId, this._workerProtocol(), correlationKey)
      call.platformCallRef = input.platformCallRef
      call.platformControl = input.platformControl
      call.state = 'initializing'
      this._calls.set(callKey(call.id), call)
      this._sessionCalls.set(session.platformSessionId, call)
      this._incomingCalls.set(correlationKey, call)
      try {
        const status = await this._requireWorker(this._options.worker?.prepareTelegramCaller(this._workerCall(call)))
        if (status.gAHash?.length !== GA_HASH_BYTES) throw new VoiceCallError('CALL_HANDSHAKE_INVALID')
        call.gAHash = status.gAHash.slice()
        call.state = 'requested'
      } catch (error) {
        if (call.platformControl) {
          try {
            await call.platformControl.control('reject')
          } catch {
            await this._teardownWorkerCall(call)
            this._forget(call)
            throw error
          }
          await this._teardownWorkerCall(call)
          return this._finishDiscard(call, { _: 'phoneCallDiscardReasonDisconnect' })
        }
        await this._teardownWorkerCall(call)
        this._forget(call)
        throw error
      }
      await this._publishTransition(call)
      return this._requested(call)
    })
  }

  received(session: PlatformSession, peer: CallPeer, excludeAuthKeyId?: string): Promise<void> {
    return this._serialize(session.platformSessionId, async () => {
      const call = this._find(session, peer)
      if (call.state === 'received') {
        await this._deliverPending(call)
        return
      }
      if (call.state !== 'requested') throw new VoiceCallError('CALL_STATE_INVALID')
      call.state = 'received'
      call.receiveDate = this._unixNow()
      await this._publishTransition(call, excludeAuthKeyId)
    })
  }

  async accept(
    session: PlatformSession,
    peer: CallPeer,
    gB: Uint8Array,
    protocol: tl.TypePhoneCallProtocol,
    excludeAuthKeyId?: string,
    afterResponse?: (task: () => void | Promise<void>) => void,
  ): Promise<tl.phone.RawPhoneCall> {
    requireAudioProtocol(protocol)
    if (gB.length !== DH_PUBLIC_BYTES) throw new VoiceCallError('CALL_HANDSHAKE_INVALID')
    return this._serialize(session.platformSessionId, async () => {
      const call = this._find(session, peer)
      if (call.state === 'active') {
        await this._deliverPending(call)
        return { _: 'phone.phoneCall', phoneCall: this._waiting(call), users: [] }
      }
      if (call.state === 'accepted') {
        await this._finishAcceptAfterResponse(call, afterResponse)
        return { _: 'phone.phoneCall', phoneCall: this._waiting(call), users: [] }
      }
      // phone.receivedCall 是可选的振铃回执，部分客户端会从 phoneCallRequested 直接发起 acceptCall。
      if (call.state !== 'requested' && call.state !== 'received') throw new VoiceCallError('CALL_STATE_INVALID')
      let status: VoiceWorkerCallerCompletion
      try {
        call.recipientProtocol = cloneProtocol(protocol)
        call.negotiatedProtocol = negotiateProtocol(call.callerProtocol, call.recipientProtocol)
        const config = await this._options.mediaStartProvider?.get(this._workerCall(call), call.session)
        if (!config) throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
        const mediaStartConfig = applyMediaStartConfig(call, config)
        status = await this._requireWorker(
          this._options.worker?.completeTelegramCaller(this._workerCall(call, mediaStartConfig), gB),
        )
        if (status.state !== 'media-active' || !status.gA || !status.keyFingerprint) {
          throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
        }
        if (status.gA.length !== DH_PUBLIC_BYTES) throw new VoiceCallError('CALL_HANDSHAKE_INVALID')
        await this._attachMedia(call)
        await call.platformControl?.control('accept')
      } catch (error) {
        await this._abortWorkerCall(call, excludeAuthKeyId)
        throw error
      }
      call.gB = gB.slice()
      call.gA = status.gA.slice()
      call.keyFingerprint = cloneLong(status.keyFingerprint).toSigned()
      call.state = 'accepted'
      await this._publishTransition(call, excludeAuthKeyId)
      await this._finishAcceptAfterResponse(call, afterResponse)
      // Telegram Desktop 要求 phone.acceptCall 返回 phoneCallWaiting（phoneCallAccepted 是给主叫方的推送），被叫方通过后续推送的 phoneCall 进入通话。
      return { _: 'phone.phoneCall', phoneCall: this._waiting(call), users: [] }
    })
  }

  async discard(
    session: PlatformSession,
    peer: CallPeer,
    reason: tl.TypePhoneCallDiscardReason,
    duration: number,
    excludeAuthKeyId?: string,
  ): Promise<tl.RawPhoneCallDiscarded> {
    if (!Number.isSafeInteger(duration) || duration < 0 || duration > MAX_CALL_DURATION_SECONDS) {
      throw new VoiceCallError('CALL_DURATION_INVALID')
    }
    return this._serialize(session.platformSessionId, async () => {
      const call = this._findOrTombstone(session, peer)
      if (!('session' in call)) {
        await this._deliverTombstone(call, session, excludeAuthKeyId)
        return this._discarded(call)
      }
      const ringing = isRinging(call.state)
      await call.platformControl?.control(ringing ? 'reject' : 'hangup')
      await this._teardownWorkerCall(call)
      return this._finishDiscard(call, ringing ? { _: 'phoneCallDiscardReasonBusy' } : reason, {
        duration: ringing ? 0 : duration,
        excludeAuthKeyId,
      })
    })
  }

  async platformEnded(session: PlatformSession, correlationId: string): Promise<void> {
    if (!correlationId) throw new VoiceCallError('CALL_CORRELATION_INVALID')
    return this._serialize(session.platformSessionId, async () => {
      const call = this._incomingCalls.get(incomingKey(session, correlationId))
      if (!call || call.state === 'discarded') return
      const state = call.state
      await this._teardownWorkerCall(call)
      const now = this._unixNow()
      const duration = state === 'active'
        ? Math.min(MAX_CALL_DURATION_SECONDS, Math.max(0, now - (call.startDate ?? now)))
        : 0
      await this._finishDiscard(call, {
        _: isRinging(state) ? 'phoneCallDiscardReasonMissed' : 'phoneCallDiscardReasonHangup',
      }, { duration })
    })
  }

  async handleWorkerEvent(workerCall: VoiceWorkerCall, event: VoiceWorkerEvent): Promise<void> {
    const call = this._calls.get(workerCall.callId)
    if (!call || call.state === 'discarded') return
    await this._serialize(call.session.platformSessionId, async () => {
      if (this._calls.get(workerCall.callId) !== call || call.state === 'discarded') return
      if (event.kind === 'native-error') {
        await this._abortWorkerCall(call)
        return
      }
      const delivered = await this._options.publishSignaling?.(call.session, {
        _: 'updatePhoneCallSignalingData', phoneCallId: cloneLong(call.id), data: event.data.slice(),
      }) ?? 0
      if (delivered <= 0) throw new VoiceCallError('CALL_SIGNALING_UNDELIVERED')
    })
  }

  async sendSignalingData(session: PlatformSession, peer: CallPeer, data: Uint8Array): Promise<void> {
    if (!data.length || data.length > MAX_SIGNALING_BYTES) throw new VoiceCallError('CALL_SIGNALING_INVALID')
    return this._serialize(session.platformSessionId, async () => {
      const call = this._find(session, peer)
      if (call.state !== 'accepted' && call.state !== 'active') throw new VoiceCallError('CALL_STATE_INVALID')
      this._takeRateSlot(this._signalTimes, callKey(call.id), MAX_SIGNALING_PER_MINUTE, 'CALL_SIGNALING_FLOOD')
      try {
        await this._options.worker?.sendSignalingData(this._workerCall(call), data)
      } catch (error) {
        await this._abortWorkerCall(call)
        throw error
      }
    })
  }

  async saveCallDebug(session: PlatformSession, peer: CallPeer, debug: tl.TypeDataJSON): Promise<void> {
    if (debug._ !== 'dataJSON') throw new VoiceCallError('CALL_DEBUG_INVALID')
    const bytes = Buffer.byteLength(debug.data, 'utf8')
    if (bytes > MAX_DEBUG_BYTES) throw new VoiceCallError('CALL_DEBUG_INVALID')
    let parsed: unknown
    try { parsed = JSON.parse(debug.data) } catch { throw new VoiceCallError('CALL_DEBUG_INVALID') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new VoiceCallError('CALL_DEBUG_INVALID')
    const topLevelKeys = Object.keys(parsed).filter((key) => /^[a-zA-Z0-9_.-]{1,64}$/.test(key)).slice(0, MAX_DEBUG_KEYS)
    return this._serialize(session.platformSessionId, async () => {
      const call = this._find(session, peer)
      if (call.state !== 'accepted' && call.state !== 'active') throw new VoiceCallError('CALL_STATE_INVALID')
      this._takeRateSlot(this._debugTimes, callKey(call.id), MAX_DEBUG_PER_MINUTE, 'CALL_DEBUG_FLOOD')
      await this._options.worker?.saveCallDebug?.(this._workerCall(call), { bytes, topLevelKeys })
    })
  }

  async expire(): Promise<void> {
    this._pruneTombstones()
    const now = this._now()
    for (const call of this._calls.values()) {
      if (call.state !== 'discarded' && call.pendingDelivery && (call.state === 'active' || now < call.deadline)) {
        await this._serialize(call.session.platformSessionId, async () => {
          if (this._calls.get(callKey(call.id)) === call) await this._deliverPending(call)
        })
      }
      if (call.state === 'discarded' || call.state === 'active' || now < call.deadline) continue
      await this.discard(call.session, { id: call.id, accessHash: call.accessHash }, { _: 'phoneCallDiscardReasonMissed' }, 0)
    }
  }

  snapshot(session: PlatformSession): tl.RawUpdatePhoneCall | undefined {
    this._pruneTombstones()
    const call = this._sessionCalls.get(session.platformSessionId)
    if (call && call.state !== 'initializing') return { _: 'updatePhoneCall', phoneCall: this._phoneCall(call) }
    const tombstone = this._findPendingTombstone(session.platformSessionId)
    return tombstone ? { _: 'updatePhoneCall', phoneCall: this._discarded(tombstone) } : undefined
  }

  replay(session: PlatformSession, authKeyId: string): Promise<void> {
    return this._serialize(session.platformSessionId, async () => {
      const call = this._sessionCalls.get(session.platformSessionId)
      if (call && call.state !== 'initializing') {
        if (await this._replayCall(session, this._phoneCall(call), authKeyId) > 0) {
          call.pendingDelivery = undefined
          call.pendingDeliveryExcludeAuthKeyId = undefined
        }
        return
      }
      const tombstone = this._findPendingTombstone(session.platformSessionId)
      if (tombstone && await this._replayCall(session, this._discarded(tombstone), authKeyId) > 0) {
        tombstone.pendingDelivery = false
      }
    })
  }

  private _create(
    session: PlatformSession,
    adminId: number,
    participantId: number,
    protocol: tl.TypePhoneCallProtocol,
    correlationKey: string,
  ): StoredCall {
    if (!Number.isSafeInteger(adminId) || !Number.isSafeInteger(participantId) || adminId === participantId) {
      throw new VoiceCallError('CALL_USER_INVALID')
    }
    const id = this._uniqueRandomLong((v) => this._calls.has(callKey(v)) || this._tombstones.has(callKey(v)))
    const accessHash = this._uniqueRandomLong((v) => sameWireLong(v, id))
    const callerProtocol = cloneProtocol(protocol)
    return {
      id, accessHash, session, adminId, participantId, callerProtocol,
      negotiatedProtocol: cloneProtocol(protocol), incomingKey: correlationKey,
      state: 'requested', date: this._unixNow(), deadline: this._now() + this._timeoutMs,
    }
  }

  private _forget(call: StoredCall): void {
    const key = callKey(call.id)
    if (this._calls.get(key) === call) this._calls.delete(key)
    if (this._sessionCalls.get(call.session.platformSessionId) === call) {
      this._sessionCalls.delete(call.session.platformSessionId)
    }
    if (this._incomingCalls.get(call.incomingKey) === call) this._incomingCalls.delete(call.incomingKey)
  }

  private async _finishDiscard(
    call: StoredCall,
    reason: tl.TypePhoneCallDiscardReason,
    options: { duration?: number, excludeAuthKeyId?: string, ignorePublishError?: boolean } = {},
  ): Promise<tl.RawPhoneCallDiscarded> {
    call.state = 'discarded'
    call.discarded = reason
    if (options.duration !== undefined) call.duration = options.duration
    const discarded = this._discarded(call)
    let pendingDelivery = true
    try {
      pendingDelivery = await this._publishCall(call.session, discarded, options.excludeAuthKeyId) <= 0
    } catch (error) {
      if (!options.ignorePublishError) throw error
    } finally {
      this._retire(call, discarded, pendingDelivery)
    }
    return discarded
  }

  private _retire(call: StoredCall, phoneCall: tl.RawPhoneCallDiscarded, pendingDelivery: boolean): void {
    const key = callKey(call.id)
    const tombstone: CallTombstone = {
      id: cloneLong(call.id), accessHash: cloneLong(call.accessHash), sessionId: call.session.platformSessionId,
      adminId: call.adminId, participantId: call.participantId, incomingKey: call.incomingKey,
      phoneCall: { ...phoneCall, id: cloneLong(phoneCall.id) },
      pendingDelivery, expiresAt: this._now() + TOMBSTONE_TTL_MS,
    }
    this._forget(call)
    this._signalTimes.delete(key)
    this._debugTimes.delete(key)
    this._pruneTombstones()
    if (this._tombstones.size >= MAX_TOMBSTONES) this._dropTombstone(this._tombstones.keys().next().value!)
    this._tombstones.set(key, tombstone)
    this._incomingTombstones.set(tombstone.incomingKey, tombstone)
  }

  private _find(session: PlatformSession, peer: CallPeer): StoredCall {
    this._pruneTombstones()
    const call = this._calls.get(callKey(peer.id))
    if (!call || call.session.platformSessionId !== session.platformSessionId || !sameWireLong(call.accessHash, peer.accessHash)) {
      throw new VoiceCallError('CALL_PEER_INVALID')
    }
    return call
  }

  private _findOrTombstone(session: PlatformSession, peer: CallPeer): StoredCall | CallTombstone {
    this._pruneTombstones()
    const key = callKey(peer.id)
    const call = this._calls.get(key)
    if (call && call.session.platformSessionId === session.platformSessionId && sameWireLong(call.accessHash, peer.accessHash)) return call
    const tombstone = this._tombstones.get(key)
    if (tombstone && tombstone.sessionId === session.platformSessionId && sameWireLong(tombstone.accessHash, peer.accessHash)) return tombstone
    throw new VoiceCallError('CALL_PEER_INVALID')
  }

  private _findPendingTombstone(sessionId: string): CallTombstone | undefined {
    for (const tombstone of this._tombstones.values()) {
      if (tombstone.sessionId === sessionId && tombstone.pendingDelivery) return tombstone
    }
  }

  private _pruneTombstones(): void {
    const now = this._now()
    for (const [key, tombstone] of this._tombstones) {
      if (tombstone.expiresAt <= now) this._dropTombstone(key, tombstone)
    }
    for (const [key, expiresAt] of this._occupiedIncomingReceipts) {
      if (expiresAt <= now) this._occupiedIncomingReceipts.delete(key)
    }
  }

  private _dropTombstone(key: string, tombstone = this._tombstones.get(key)): void {
    if (!tombstone) return
    this._tombstones.delete(key)
    if (this._incomingTombstones.get(tombstone.incomingKey) === tombstone) {
      this._incomingTombstones.delete(tombstone.incomingKey)
    }
  }

  private _takeRateSlot(buckets: Map<string, number[]>, key: string, limit: number, code: string): void {
    const now = this._now()
    const recent = (buckets.get(key) ?? []).filter((timestamp) => now - timestamp < 60_000)
    if (recent.length >= limit) throw new VoiceCallError(code)
    recent.push(now)
    buckets.set(key, recent)
  }

  private async _requireWorker<T extends { readonly state: VoiceWorkerState }>(pending: Promise<T> | undefined): Promise<T> {
    if (!pending) throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
    const status = await pending
    if (status.state === 'busy') throw new VoiceCallError('CALL_OCCUPY_FAILED')
    if (status.state === 'unsupported') throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
    return status
  }

  private async _abortWorkerCall(call: StoredCall, excludeAuthKeyId?: string): Promise<void> {
    await call.platformControl?.control(isRinging(call.state) ? 'reject' : 'hangup').catch(() => {})
    await this._teardownWorkerCall(call)
    await this._finishDiscard(call, { _: 'phoneCallDiscardReasonDisconnect' }, {
      excludeAuthKeyId,
      ignorePublishError: true,
    })
  }

  private async _teardownWorkerCall(call: StoredCall): Promise<void> {
    const media = call.media
    call.media = undefined
    await media?.close().catch(() => {})
    await this._options.worker?.discardCall(this._workerCall(call)).catch(() => {})
  }

  private async _attachMedia(call: StoredCall): Promise<void> {
    if (!this._options.media) return
    if (call.media) throw new VoiceCallError('CALL_OCCUPY_FAILED')
    let endpoint: VoiceWorkerMediaEndpoint | undefined
    try {
      endpoint = await this._options.worker?.attachMedia?.(this._workerCall(call))
      if (!endpoint) throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
      const media = await this._options.media.start(this._workerCall(call), call.session, endpoint)
      const attachment = new VoiceMediaAttachment(media, endpoint, this._options.onMediaDiagnostic)
      call.media = attachment
      void attachment.finished.then(() => this._terminalMedia(call))
    } catch (error) {
      try {
        const detail = error instanceof VoiceCallError ? error.code
          : error instanceof Error && error.message ? `${error.name}: ${error.message}` : String(error)
        this._options.onMediaDiagnostic?.('attach', detail)
      } catch {}
      await Promise.resolve(endpoint?.close()).catch(() => {})
      throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
    }
  }

  private _terminalMedia(call: StoredCall): Promise<void> {
    return this._serialize(call.session.platformSessionId, async () => {
      if (this._calls.get(callKey(call.id)) !== call || call.state === 'discarded') return
      await this._abortWorkerCall(call)
    }).catch(() => {})
  }

  private async _finishAccept(call: StoredCall): Promise<void> {
    await this._deliverPending(call)
    call.state = 'active'
    call.startDate = this._unixNow()
    // 来电中 worker 充当虚拟主叫，不会有第二个客户端发来 phone.confirmCall，因此接听后需直接由服务端推送 active 状态的 phoneCall。
    await this._publishTransition(call)
  }

  private async _finishAcceptAfterResponse(
    call: StoredCall,
    afterResponse: ((task: () => void | Promise<void>) => void) | undefined,
  ): Promise<void> {
    if (!afterResponse) {
      await this._finishAccept(call)
      return
    }
    afterResponse(() => this._serialize(call.session.platformSessionId, async () => {
      if (this._calls.get(callKey(call.id)) !== call || call.state !== 'accepted') return
      await this._finishAccept(call)
    }))
  }

  private _publishTransition(call: StoredCall, excludeAuthKeyId?: string): Promise<void> {
    call.pendingDelivery = this._phoneCall(call)
    call.pendingDeliveryExcludeAuthKeyId = excludeAuthKeyId
    return this._deliverPending(call)
  }

  private async _deliverPending(call: StoredCall): Promise<void> {
    if (!call.pendingDelivery) return
    if (await this._publishCall(call.session, call.pendingDelivery, call.pendingDeliveryExcludeAuthKeyId) > 0) {
      call.pendingDelivery = undefined
      call.pendingDeliveryExcludeAuthKeyId = undefined
    }
  }

  private async _deliverTombstone(tombstone: CallTombstone, session: PlatformSession, excludeAuthKeyId?: string): Promise<void> {
    if (tombstone.pendingDelivery && await this._publishCall(session, tombstone.phoneCall, excludeAuthKeyId) > 0) {
      tombstone.pendingDelivery = false
    }
  }

  private async _publishCall(session: PlatformSession, phoneCall: tl.TypePhoneCall, excludeAuthKeyId?: string): Promise<number> {
    return Math.max(0, await this._options.publish?.({ session, update: { _: 'updatePhoneCall', phoneCall }, excludeAuthKeyId }) ?? 0)
  }

  private async _replayCall(session: PlatformSession, phoneCall: tl.TypePhoneCall, authKeyId: string): Promise<number> {
    return Math.max(0, await this._options.replay?.(session, { _: 'updatePhoneCall', phoneCall }, authKeyId) ?? 0)
  }

  private _phoneCall(call: StoredCall): tl.TypePhoneCall {
    switch (call.state) {
      case 'initializing': throw new VoiceCallError('CALL_STATE_INVALID')
      case 'requested': return this._requested(call)
      case 'received': return this._waiting(call)
      case 'accepted': return {
        _: 'phoneCallAccepted', id: cloneLong(call.id), accessHash: cloneLong(call.accessHash), date: call.date,
        adminId: call.adminId, participantId: call.participantId,
        gB: call.gB?.slice() ?? new Uint8Array(), protocol: cloneProtocol(call.recipientProtocol ?? call.callerProtocol),
      }
      case 'active': return {
        _: 'phoneCall', p2pAllowed: call.p2pAllowed === true, id: cloneLong(call.id), accessHash: cloneLong(call.accessHash),
        date: call.date, adminId: call.adminId, participantId: call.participantId,
        gAOrB: call.gA?.slice() ?? new Uint8Array(),
        keyFingerprint: cloneLong(call.keyFingerprint ?? Long.ZERO), protocol: cloneProtocol(call.negotiatedProtocol),
        connections: (call.connections ?? []).map(cloneConnection), startDate: call.startDate ?? call.date,
      }
      case 'discarded': return this._discarded(call)
    }
  }

  private _requested(call: StoredCall): tl.RawPhoneCallRequested {
    return {
      _: 'phoneCallRequested', id: cloneLong(call.id), accessHash: cloneLong(call.accessHash), date: call.date,
      adminId: call.adminId, participantId: call.participantId,
      gAHash: call.gAHash?.slice() ?? new Uint8Array(), protocol: cloneProtocol(call.callerProtocol),
    }
  }

  private _waiting(call: StoredCall): tl.RawPhoneCallWaiting {
    return {
      _: 'phoneCallWaiting', id: cloneLong(call.id), accessHash: cloneLong(call.accessHash), date: call.date,
      adminId: call.adminId, participantId: call.participantId, protocol: cloneProtocol(call.callerProtocol),
      receiveDate: call.receiveDate ?? call.date,
    }
  }

  private _discarded(call: StoredCall | CallTombstone): tl.RawPhoneCallDiscarded {
    if ('phoneCall' in call) return { ...call.phoneCall, id: cloneLong(call.phoneCall.id) }
    return { _: 'phoneCallDiscarded', id: cloneLong(call.id), reason: call.discarded, duration: call.duration }
  }

  private _workerCall(call: StoredCall, mediaStartConfig?: VoiceWorkerMediaStartConfig): VoiceWorkerCall {
    return {
      callId: callKey(call.id), callerId: call.adminId, participantId: call.participantId,
      telegramRole: 'recipient', protocol: cloneProtocol(call.negotiatedProtocol), mediaStartConfig,
      platformCallRef: call.platformCallRef,
    }
  }

  private _workerProtocol(): tl.TypePhoneCallProtocol {
    const protocol = this._options.worker?.protocol
    if (!protocol) throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
    requireAudioProtocol(protocol)
    if (!protocol.libraryVersions.length) throw new VoiceCallError('CALL_PROTOCOL_INVALID')
    return cloneProtocol(protocol)
  }

  private _uniqueRandomLong(inUse: (value: Long) => boolean): Long {
    for (let attempt = 0; attempt < 128; attempt++) {
      const value = Long.fromBytesBE([...this._randomBytes(8)], true)
      if (!value.isZero() && !inUse(value)) return value
    }
    throw new VoiceCallError('CALL_ID_GENERATION_FAILED')
  }

  private _serialize<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    this._pruneTombstones()
    return this._queue.run(sessionId, operation)
  }
}

function cloneConnection(c: tl.TypePhoneConnection): tl.TypePhoneConnection {
  return c._ === 'phoneConnection'
    ? { ...c, id: cloneLong(c.id), peerTag: c.peerTag.slice() }
    : { ...c, id: cloneLong(c.id) }
}

function applyMediaStartConfig(call: StoredCall, config: VoiceWorkerMediaStartConfig): VoiceWorkerMediaStartConfig {
  const enableP2p = call.negotiatedProtocol.udpP2p && config.enableP2p
  if (!config.endpoints.length && !config.rtcServers?.length && !enableP2p) {
    throw new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
  }
  call.connections = [
    ...config.endpoints.map((ep): tl.TypePhoneConnection => ({
      _: 'phoneConnection', id: cloneLong(ep.id), ip: ep.ipv4, ipv6: ep.ipv6,
      port: ep.port, peerTag: ep.peerTag.slice(), tcp: ep.kind === 'tcp-relay',
    })),
    ...(config.rtcServers ?? []).map((s): tl.TypePhoneConnection => ({
      _: 'phoneConnectionWebrtc', id: Long.fromInt(s.id), ip: s.host, ipv6: '', port: s.port,
      username: s.username, password: s.password, turn: s.turn || undefined, stun: !s.turn || undefined,
    })),
  ]
  call.p2pAllowed = enableP2p
  call.negotiatedProtocol = { ...call.negotiatedProtocol, udpP2p: enableP2p }
  return { ...config, enableP2p }
}

function negotiateProtocol(caller: tl.TypePhoneCallProtocol, recipient: tl.TypePhoneCallProtocol): tl.TypePhoneCallProtocol {
  const minLayer = Math.max(caller.minLayer, recipient.minLayer)
  const maxLayer = Math.min(caller.maxLayer, recipient.maxLayer)
  const libraryVersions = caller.libraryVersions.filter((v) => recipient.libraryVersions.includes(v))
  if (minLayer > maxLayer || !libraryVersions.length) throw new VoiceCallError('CALL_PROTOCOL_INVALID')
  return {
    _: 'phoneCallProtocol', udpP2p: caller.udpP2p && recipient.udpP2p,
    udpReflector: caller.udpReflector && recipient.udpReflector, minLayer, maxLayer, libraryVersions,
  }
}

function requireAudioProtocol(protocol: tl.TypePhoneCallProtocol): void {
  if (
    protocol._ !== 'phoneCallProtocol'
    || !Number.isSafeInteger(protocol.minLayer) || !Number.isSafeInteger(protocol.maxLayer)
    || protocol.minLayer < 1 || protocol.maxLayer < protocol.minLayer
    || !Array.isArray(protocol.libraryVersions)
    || protocol.libraryVersions.some((v) => typeof v !== 'string' || !v)
  ) throw new VoiceCallError('CALL_PROTOCOL_INVALID')
}
