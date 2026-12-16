import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { openE2eClient } from './client.js'
import type {
  MtprotoE2eProbe,
  MtprotoE2eProbeContext,
  RunE2eProbeOptions,
} from './types.js'

export async function runE2eProbe(filename: string, options: RunE2eProbeOptions = {}): Promise<unknown> {
  const probe = await loadProbe(filename)
  const opened = await openE2eClient(options)
  const signal = AbortSignal.timeout(options.probeTimeoutMs ?? 60_000)
  const emit = (value: unknown) => options.onResult?.(serializeProbeResult(value, options.maxResultBytes))
  try {
    const context: MtprotoE2eProbeContext = {
      client: opened.client,
      profile: opened.profile,
      user: opened.user,
      signal,
      call: (request, callTimeoutMs = options.callTimeoutMs ?? 30_000) => opened.client.call(request, {
        abortSignal: AbortSignal.any([signal, AbortSignal.timeout(callTimeoutMs)]),
      }),
      publish: emit,
    }
    const result = await probe(context)
    if (result !== undefined) emit(result)
    return result
  } finally {
    await opened.close()
  }
}

export async function loadProbe(filename: string): Promise<MtprotoE2eProbe> {
  const source = resolve(filename)
  const info = await lstat(source)
  if (!info.isFile()) throw new Error(`Probe is not a regular file: ${source}`)
  if (info.size > 256 * 1024) throw new Error('MTProto E2E probes must not exceed 256 KiB')
  const temporary = resolve(dirname(source), `.${basename(source)}.${process.pid}.${Math.random().toString(16).slice(2)}.mts`)
  try {
    await writeFile(temporary, await readFile(source), { mode: 0o600 })
    const exports = await tsImport(pathToFileURL(temporary).href, import.meta.url) as Record<string, unknown>
    const probe = typeof exports.run === 'function'
      ? exports.run
      : typeof exports.default === 'function'
        ? exports.default
        : undefined
    if (!probe) throw new Error(`${source} must export function run(context) or a default function`)
    return probe as MtprotoE2eProbe
  } finally {
    await rm(temporary, { force: true })
  }
}

export function serializeProbeResult(value: unknown, maxBytes = 1024 * 1024): unknown {
  const normalized = toJsonValue(value, new WeakSet()) ?? null
  const json = JSON.stringify(normalized) ?? 'null'
  if (Buffer.byteLength(json) > maxBytes) throw new Error(`Probe result exceeds ${maxBytes} bytes`)
  return normalized
}

function toJsonValue(current: unknown, seen: WeakSet<object>): unknown {
  if (typeof current === 'bigint') return `${current}n`
  if (typeof current === 'number') return Number.isFinite(current) ? (Object.is(current, -0) ? 0 : current) : null
  if (current instanceof Error) return { name: current.name, message: current.message, stack: current.stack }
  if (current instanceof Uint8Array) {
    return {
      type: 'bytes',
      length: current.length,
      base64: Buffer.from(current.buffer, current.byteOffset, current.byteLength).toString('base64'),
    }
  }
  if (!current || typeof current !== 'object') {
    return typeof current === 'symbol' || typeof current === 'function' ? undefined : current
  }
  if (seen.has(current)) return '[Circular]'
  seen.add(current)
  try {
    if (typeof (current as { toJSON?: unknown }).toJSON === 'function') {
      return toJsonValue((current as { toJSON(): unknown }).toJSON(), seen)
    }
    if (Array.isArray(current)) return current.map(item => toJsonValue(item, seen) ?? null)
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(current)) {
      const mapped = toJsonValue(item, seen)
      if (mapped !== undefined) out[key] = mapped
    }
    return out
  } finally {
    seen.delete(current)
  }
}
