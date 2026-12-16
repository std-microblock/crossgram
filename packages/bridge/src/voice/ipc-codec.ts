import Long from 'long'
import { VoiceCallError } from './call-registry.js'

export const VOICE_WORKER_PROTOCOL_VERSION = 3
export const VOICE_WORKER_MAX_FRAME_BYTES = 65_536
export const VOICE_WORKER_MAX_SIGNAL_BYTES = 32_768
export const VOICE_WORKER_PCM_FRAME_BYTES = 1_920

const DH_PUBLIC_BYTES = 256
const GA_HASH_BYTES = 32
const PCM_CAPABILITY_BYTES = 32
const MAX_U64 = (1n << 64n) - 1n
const MAX_PEERS = 16
const MAX_HOST_BYTES = 255
const ENDPOINT_KINDS = { inet: 0, lan: 1, 'udp-relay': 2, 'tcp-relay': 3 } as const
const WORKER_ERROR_CODES = [
  'CALL_WORKER_FAILED',
  'CALL_OCCUPY_FAILED',
  'CALL_STATE_INVALID',
  'CALL_HANDSHAKE_INVALID',
  'CALL_MEDIA_UNAVAILABLE',
] as const

export interface VoiceWorkerEndpoint {
  readonly id: Long
  readonly ipv4: string
  readonly ipv6: string
  readonly port: number
  readonly kind: keyof typeof ENDPOINT_KINDS
  readonly peerTag: Uint8Array
}

export interface VoiceWorkerRtcServer {
  readonly id: number
  readonly host: string
  readonly port: number
  readonly username: string
  readonly password: string
  readonly turn: boolean
  readonly tcp: boolean
}

export interface VoiceWorkerMediaStartConfig {
  readonly initializationTimeoutMs: number
  readonly receiveTimeoutMs: number
  readonly enableP2p: boolean
  readonly allowTcp: boolean
  readonly protocolV1: boolean
  readonly enableAec: boolean
  readonly enableNs: boolean
  readonly enableAgc: boolean
  readonly endpoints: readonly VoiceWorkerEndpoint[]
  readonly rtcServers?: readonly VoiceWorkerRtcServer[]
}

export type VoiceWorkerEvent =
  | { readonly kind: 'outbound-signal', readonly data: Uint8Array }
  | { readonly kind: 'native-error' }

export type VoiceWorkerIpcRequest =
  | { readonly tag: 0x01, readonly callId: bigint }
  | { readonly tag: 0x02, readonly callId: bigint, readonly gAHash: Uint8Array }
  | { readonly tag: 0x03, readonly callId: bigint, readonly gB: Uint8Array, readonly config: VoiceWorkerMediaStartConfig }
  | { readonly tag: 0x04, readonly callId: bigint, readonly gA: Uint8Array, readonly expectedFingerprint: Long, readonly config: VoiceWorkerMediaStartConfig }
  | { readonly tag: 0x05, readonly callId: bigint, readonly requestId: bigint, readonly signal: Uint8Array }
  | { readonly tag: 0x06, readonly callId: bigint }
  | { readonly tag: 0x07, readonly callId: bigint, readonly requestId: bigint }
  | { readonly tag: 0x08, readonly callId: bigint, readonly capability: Uint8Array, readonly frame: Uint8Array }
  | { readonly tag: 0x09, readonly callId: bigint, readonly capability: Uint8Array }
  | { readonly tag: 0x0a, readonly callId: bigint, readonly capability: Uint8Array }
  | { readonly tag: 0x0b, readonly callId: bigint }
  | { readonly tag: 0x0c, readonly callId: bigint, readonly eventId: bigint }

export type VoiceWorkerIpcResponse =
  | { readonly tag: 0x81, readonly gAHash: Uint8Array }
  | { readonly tag: 0x82, readonly gB: Uint8Array }
  | { readonly tag: 0x83, readonly gA: Uint8Array, readonly fingerprint: Long }
  | { readonly tag: 0x84, readonly fingerprint: Long }
  | { readonly tag: 0x85, readonly requestId: bigint }
  | { readonly tag: 0x86 }
  | { readonly tag: 0x87, readonly requestId: bigint, readonly capability: Uint8Array }
  | { readonly tag: 0x88 }
  | { readonly tag: 0x89, readonly frame: Uint8Array }
  | { readonly tag: 0x8a }
  | { readonly tag: 0x8b }
  | { readonly tag: 0x8c, readonly eventId: bigint, readonly event: VoiceWorkerEvent }
  | { readonly tag: 0x8d }
  | { readonly tag: 0x8e, readonly eventId: bigint }
  | { readonly tag: 0xff, readonly errorCode: number }

export function unavailable(): VoiceCallError {
  return new VoiceCallError('CALL_MEDIA_UNAVAILABLE')
}

export function workerError(errorCode: number): VoiceCallError {
  return new VoiceCallError(WORKER_ERROR_CODES[errorCode - 1] ?? 'CALL_MEDIA_UNAVAILABLE')
}

export function encodeVoiceWorkerRequest(request: VoiceWorkerIpcRequest): Buffer {
  const parts: Uint8Array[] = [Uint8Array.of(VOICE_WORKER_PROTOCOL_VERSION, request.tag), u64(request.callId)]
  switch (request.tag) {
    case 0x02: parts.push(fixed(request.gAHash, GA_HASH_BYTES)); break
    case 0x03: parts.push(fixed(request.gB, DH_PUBLIC_BYTES), encodeMediaStartConfig(request.config, true)); break
    case 0x04: parts.push(fixed(request.gA, DH_PUBLIC_BYTES), i64le(request.expectedFingerprint), encodeMediaStartConfig(request.config, false)); break
    case 0x05:
      if (request.signal.length > VOICE_WORKER_MAX_SIGNAL_BYTES) throw unavailable()
      parts.push(u64(request.requestId), u16(request.signal.length), request.signal)
      break
    case 0x07: parts.push(u64(request.requestId)); break
    case 0x08: parts.push(fixed(request.capability, PCM_CAPABILITY_BYTES), fixed(request.frame, VOICE_WORKER_PCM_FRAME_BYTES)); break
    case 0x09:
    case 0x0a: parts.push(fixed(request.capability, PCM_CAPABILITY_BYTES)); break
    case 0x0c: parts.push(u64(request.eventId)); break
  }
  let length = 0
  for (const part of parts) length += part.byteLength
  if (length < 2 || length > VOICE_WORKER_MAX_FRAME_BYTES) throw unavailable()
  const out = Buffer.allocUnsafe(4 + length)
  out.writeUInt32BE(length, 0)
  let offset = 4
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export function decodeVoiceWorkerResponse(payload: Uint8Array): VoiceWorkerIpcResponse {
  if (payload.length < 2 || payload.length > VOICE_WORKER_MAX_FRAME_BYTES
    || payload[0] !== VOICE_WORKER_PROTOCOL_VERSION) throw unavailable()
  const input = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  const tag = input[1]
  let offset = 2
  const take = (length: number): Buffer => {
    const end = offset + length
    if (end > input.length) throw unavailable()
    const slice = input.subarray(offset, end)
    offset = end
    return slice
  }
  const copy = (length: number) => new Uint8Array(take(length))
  const readI64le = () => {
    const b = take(8)
    return Long.fromBits(b.readInt32LE(0), b.readInt32LE(4), false)
  }
  let response: VoiceWorkerIpcResponse
  switch (tag) {
    case 0x81: response = { tag, gAHash: copy(GA_HASH_BYTES) }; break
    case 0x82: response = { tag, gB: copy(DH_PUBLIC_BYTES) }; break
    case 0x83: response = { tag, gA: copy(DH_PUBLIC_BYTES), fingerprint: readI64le() }; break
    case 0x84: response = { tag, fingerprint: readI64le() }; break
    case 0x85: response = { tag, requestId: take(8).readBigUInt64BE() }; break
    case 0x86: case 0x88: case 0x8a: case 0x8b: case 0x8d: response = { tag }; break
    case 0x87: response = { tag, requestId: take(8).readBigUInt64BE(), capability: copy(PCM_CAPABILITY_BYTES) }; break
    case 0x89: response = { tag, frame: copy(VOICE_WORKER_PCM_FRAME_BYTES) }; break
    case 0x8c: {
      const eventId = take(8).readBigUInt64BE()
      const kind = take(1)[0]
      if (kind === 1) {
        const len = take(2).readUInt16BE(0)
        if (len > VOICE_WORKER_MAX_SIGNAL_BYTES) throw unavailable()
        response = { tag, eventId, event: { kind: 'outbound-signal', data: copy(len) } }
      } else if (kind === 2) {
        response = { tag, eventId, event: { kind: 'native-error' } }
      } else throw unavailable()
      break
    }
    case 0x8e: response = { tag, eventId: take(8).readBigUInt64BE() }; break
    case 0xff: {
      const errorCode = take(1)[0]!
      if (errorCode < 1 || errorCode > WORKER_ERROR_CODES.length) throw unavailable()
      response = { tag, errorCode }
      break
    }
    default: throw unavailable()
  }
  if (offset !== input.length) throw unavailable()
  return response
}

function encodeMediaStartConfig(config: VoiceWorkerMediaStartConfig, isOutgoing: boolean): Buffer {
  const rtcServers = config.rtcServers ?? []
  if (!inRange(config.initializationTimeoutMs, 1, 0xffff_ffff)
    || !inRange(config.receiveTimeoutMs, 1, 0xffff_ffff)
    || config.endpoints.length > MAX_PEERS || rtcServers.length > MAX_PEERS
    || (!config.endpoints.length && !rtcServers.length && !config.enableP2p)) throw unavailable()

  const header = Buffer.allocUnsafe(12)
  header[0] = Number(isOutgoing)
  header.writeUInt32BE(config.initializationTimeoutMs, 1)
  header.writeUInt32BE(config.receiveTimeoutMs, 5)
  header[9] = Number(config.enableP2p) | (Number(config.allowTcp) << 1) | (Number(config.protocolV1) << 2)
    | (Number(config.enableAec) << 3) | (Number(config.enableNs) << 4) | (Number(config.enableAgc) << 5)
  header[10] = config.endpoints.length
  header[11] = rtcServers.length

  const parts: Buffer[] = [header]
  for (const ep of config.endpoints) {
    const kind = ENDPOINT_KINDS[ep.kind]
    if (kind === undefined || !inRange(ep.port, 1, 0xffff) || (!ep.ipv4 && !ep.ipv6)) throw unavailable()
    const prefix = Buffer.allocUnsafe(27)
    prefix.writeInt32BE(ep.id.high, 0)
    prefix.writeInt32BE(ep.id.low, 4)
    prefix.writeUInt16BE(ep.port, 8)
    prefix[10] = kind
    prefix.set(fixed(ep.peerTag, 16), 11)
    parts.push(prefix, boundedString(ep.ipv4), boundedString(ep.ipv6))
  }
  for (const s of rtcServers) {
    if (!inRange(s.id, 1, 255) || !inRange(s.port, 1, 0xffff) || !s.host
      || (s.turn ? (!s.username || !s.password) : (Boolean(s.username) || Boolean(s.password)))
      || (s.tcp && !s.turn)) throw unavailable()
    const prefix = Buffer.allocUnsafe(4)
    prefix[0] = s.id
    prefix.writeUInt16BE(s.port, 1)
    prefix[3] = Number(s.turn) | (Number(s.tcp) << 1)
    parts.push(prefix, boundedString(s.host), boundedString(s.username), boundedString(s.password))
  }
  return Buffer.concat(parts)
}

const inRange = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max

function fixed(value: Uint8Array, length: number): Uint8Array {
  if (value.length !== length) throw unavailable()
  return value
}

function boundedString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > MAX_HOST_BYTES) throw unavailable()
  const out = Buffer.allocUnsafe(2 + bytes.length)
  out.writeUInt16BE(bytes.length, 0)
  bytes.copy(out, 2)
  return out
}

function u16(value: number): Buffer {
  const out = Buffer.allocUnsafe(2)
  out.writeUInt16BE(value, 0)
  return out
}

function u64(value: bigint): Buffer {
  if (value < 1n || value > MAX_U64) throw unavailable()
  const out = Buffer.allocUnsafe(8)
  out.writeBigUInt64BE(value, 0)
  return out
}

function i64le(value: Long): Buffer {
  const out = Buffer.allocUnsafe(8)
  out.writeInt32LE(value.low, 0)
  out.writeInt32LE(value.high, 4)
  return out
}
