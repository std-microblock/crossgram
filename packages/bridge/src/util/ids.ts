import { createHash } from 'node:crypto'
import Long from 'long'
import { decodeUtf8Fatal } from './bytes.js'

const UTF8_ENCODER = new TextEncoder()
const refHead = (prefix: string): string => prefix.endsWith(':') ? prefix : `${prefix}:`

/** FNV-1a hash mapped into `[1, 0x7fffffff - 1]`. */
export function stableId(seed: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % 0x7ffffffe + 1
}

export function peerTlSeed(platformSessionId: string, conversationId: string): string {
  return `peer:${platformSessionId}:${conversationId}`
}

export function sha256LongPair(input: string): { id: Long, accessHash: Long } {
  const hex = createHash('sha256').update(input).digest('hex')
  return {
    id: Long.fromString(hex.slice(0, 15), false, 16),
    accessHash: Long.fromString(hex.slice(15, 30), false, 16),
  }
}

export function encodeFileRef(prefix: string, value: string): Uint8Array {
  return UTF8_ENCODER.encode(`${refHead(prefix)}${value}`)
}

export function decodeFileRef(bytes: Uint8Array, prefix: string): string | undefined {
  try {
    const text = decodeUtf8Fatal(bytes)
    const head = refHead(prefix)
    return text.startsWith(head) ? text.slice(head.length) : undefined
  } catch {
    return undefined
  }
}
