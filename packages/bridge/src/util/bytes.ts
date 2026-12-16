import type { IMDownloadOptions, IMMediaSource, IMTransferOptions } from '../platform.js'
import { abortable } from './async.js'

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })

export function concatBytes(chunks: readonly Uint8Array[], total?: number): Uint8Array {
  const size = total ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.compare(a, b) === 0
}

export function decodeUtf8Fatal(bytes: Uint8Array): string {
  return UTF8_FATAL.decode(bytes)
}

export function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export async function* sliceStream(
  stream: AsyncIterable<Uint8Array>,
  offset: number,
  limit: number,
  onProgress?: (loaded: number) => void,
): AsyncIterable<Uint8Array> {
  let skip = Math.max(0, Math.trunc(offset))
  let remaining = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : Number.POSITIVE_INFINITY
  if (remaining === 0) return
  let loaded = 0
  for await (let chunk of stream) {
    if (skip >= chunk.byteLength) {
      skip -= chunk.byteLength
      continue
    }
    if (skip > 0) {
      chunk = chunk.subarray(skip)
      skip = 0
    }
    if (chunk.byteLength > remaining) chunk = chunk.subarray(0, remaining)
    if (!chunk.byteLength) continue
    loaded += chunk.byteLength
    remaining -= chunk.byteLength
    onProgress?.(loaded)
    yield chunk
    if (remaining === 0) return
  }
}

export async function readStreamRange(
  stream: AsyncIterable<Uint8Array>,
  offset: number,
  limit: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of sliceStream(stream, offset, limit)) {
    chunks.push(chunk.slice())
    total += chunk.byteLength
  }
  return concatBytes(chunks, total)
}

export async function readCappedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error('response body exceeds size limit')
  }
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let done = false
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
      total += next.value.byteLength
      if (total > maxBytes) throw new Error('response body exceeds size limit')
      chunks.push(next.value)
    }
    return concatBytes(chunks, total)
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function readMediaSource(
  source: IMMediaSource,
  mediaIndex: number,
  options: IMTransferOptions = {},
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const value of source.stream({ signal: options.signal })) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('upload aborted')
    const copy = value.slice()
    chunks.push(copy)
    total += copy.byteLength
    await options.onProgress?.({ phase: 'upload', mediaIndex, transferredBytes: total, totalBytes: source.size })
  }
  return concatBytes(chunks, total)
}

export async function* streamResponseSlice(
  response: Response,
  options: IMDownloadOptions = {},
  opts: { totalBytes?: number, chunkSize?: number } = {},
): AsyncIterable<Uint8Array> {
  let remaining = options.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.trunc(options.limit))
  if (remaining === 0) {
    await response.body?.cancel().catch(() => {})
    return
  }
  if (!response.body) throw new Error('response has no body')
  let skip = response.status === 206 ? 0 : Math.max(0, Math.trunc(options.offset ?? 0))
  const totalBytes = Number.isFinite(remaining) ? remaining : opts.totalBytes
  const chunkSize = opts.chunkSize && opts.chunkSize > 0 ? Math.trunc(opts.chunkSize) : 0
  const reader = response.body.getReader()
  let transferred = 0
  let done = false
  try {
    while (true) {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('download aborted')
      const next = await abortable(reader.read(), options.signal)
      if (next.done) {
        done = true
        return
      }
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('download aborted')
      let chunk = next.value
      if (skip >= chunk.byteLength) {
        skip -= chunk.byteLength
        continue
      }
      if (skip > 0) {
        chunk = chunk.subarray(skip)
        skip = 0
      }
      if (chunk.byteLength > remaining) chunk = chunk.subarray(0, remaining)
      if (!chunk.byteLength) continue
      const step = chunkSize || chunk.byteLength
      for (let i = 0; i < chunk.byteLength; i += step) {
        const piece = chunkSize ? chunk.slice(i, Math.min(chunk.byteLength, i + step)) : chunk
        remaining -= piece.byteLength
        transferred += piece.byteLength
        await options.onProgress?.({ phase: 'download', mediaIndex: 0, transferredBytes: transferred, totalBytes })
        yield piece
      }
      if (remaining === 0) return
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')
}

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'))
}
