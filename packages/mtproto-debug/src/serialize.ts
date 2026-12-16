import Long from 'long'
import type { MtprotoDebugEvent } from '@mtproto-relay/mtproto'
import type { CapturedMtprotoEvent } from './types.js'

const MAX_DEPTH = 20
const MAX_BYTE_PREVIEW = 512

export function serializeDebugEvent(event: MtprotoDebugEvent, id: number): CapturedMtprotoEvent {
  const payload = toDebugJson(event.payload)
  return {
    id,
    timestamp: event.timestamp,
    direction: event.direction,
    phase: event.phase,
    connectionId: event.connectionId,
    name: getEventName(payload),
    messageId: toLongString(event.messageId),
    requestMessageId: getRequestMessageId(payload),
    seqNo: event.seqNo,
    authKeyId: event.authKeyId instanceof Uint8Array ? toHex(event.authKeyId) : event.authKeyId,
    sessionId: toLongString(event.sessionId),
    payload,
    error: event.error,
    searchText: '',
  }
}

export function toDebugJson(value: unknown): unknown {
  return normalize(value, 0, new WeakSet<object>())
}

function normalize(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value === 'string'
    || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return { $type: 'bigint', decimal: value.toString() }
  if (typeof value === 'symbol' || typeof value === 'function') return String(value)
  if (Long.isLong(value)) {
    return {
      $type: 'Long',
      decimal: value.toString(),
      hex: value.isNegative() ? `-0x${value.negate().toString(16)}` : `0x${value.toString(16)}`,
    }
  }
  if (value instanceof Uint8Array) {
    const preview = value.subarray(0, MAX_BYTE_PREVIEW)
    return {
      $type: 'bytes',
      length: value.length,
      hex: toHex(preview),
      truncated: value.length > preview.length,
    }
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return { $type: value.name, message: value.message, stack: value.stack }
  }
  if (depth >= MAX_DEPTH) return '[Max depth reached]'
  const object = value as object
  if (ancestors.has(object)) return '[Circular]'

  ancestors.add(object)
  let result: unknown
  if (Array.isArray(object)) {
    result = object.map(item => normalize(item, depth + 1, ancestors))
  } else {
    result = Object.fromEntries(Object.entries(object).map(([key, item]) => [
      key,
      normalize(item, depth + 1, ancestors),
    ]))
  }
  ancestors.delete(object)
  return result
}

function getEventName(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return 'unknown'
  const object = payload as Record<string, unknown>
  const name = typeof object._ === 'string' ? object._ : 'unknown'
  if (name === 'rpc_result' && object.result && typeof object.result === 'object') {
    const resultName = (object.result as Record<string, unknown>)._
    return typeof resultName === 'string' ? `${name} -> ${resultName}` : name
  }
  if (object.query && typeof object.query === 'object') {
    const queryName = (object.query as Record<string, unknown>)._
    return typeof queryName === 'string' ? `${name} -> ${queryName}` : name
  }
  return name
}

function getRequestMessageId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const object = payload as Record<string, unknown>
  if (object._ !== 'rpc_result') return undefined
  return toLongString(object.reqMsgId)
}

function toLongString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (Long.isLong(value)) return value.isNegative() ? `-0x${value.negate().toString(16)}` : `0x${value.toString(16)}`
  if (typeof value === 'object' && value && '$type' in value && value.$type === 'Long'
    && 'hex' in value && typeof value.hex === 'string') return value.hex
  return String(value)
}

function toHex(value: Uint8Array): string {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')
}
