import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { isPlainObject } from '@mtproto-relay/bridge'
import type { ComWeChatCallback } from './types.js'

export interface CallbackServerOptions {
  host: string
  port: number
  maxBytes: number
  maxConnections: number
  onMessage(message: ComWeChatCallback): Promise<void>
  onWarning?: (message: string, error?: unknown) => void
}

export interface CallbackServer {
  close(): Promise<void>
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export async function startCallbackServer(options: CallbackServerOptions): Promise<CallbackServer> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error(`invalid ComWeChat callback port: ${options.port}`)
  }
  if (!Number.isInteger(options.maxBytes) || options.maxBytes < 1) {
    throw new Error(`invalid ComWeChat callback payload limit: ${options.maxBytes}`)
  }
  if (!Number.isInteger(options.maxConnections) || options.maxConnections < 1) {
    throw new Error(`invalid ComWeChat callback connection limit: ${options.maxConnections}`)
  }
  if (!LOOPBACK_HOSTS.has(options.host.trim().toLowerCase())) {
    throw new Error('ComWeChat callback listener must use a loopback host because callbacks are unauthenticated')
  }

  const sockets = new Set<Socket>()
  const handlers = new Set<Promise<void>>()
  const server = createServer((socket) => {
    if (!socket.remoteAddress || !LOOPBACK_ADDRESSES.has(socket.remoteAddress)) {
      warn(options, 'ComWeChat callback rejected from a non-loopback peer')
      socket.destroy()
      return
    }
    if (sockets.size >= options.maxConnections) {
      warn(options, 'ComWeChat callback rejected because the connection limit was reached')
      socket.destroy()
      return
    }
    socket.setTimeout(30_000, () => socket.destroy())
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const handler = handleSocket(socket, options)
      .catch((error) => warn(options, 'ComWeChat callback handler failed', error))
      .finally(() => { handlers.delete(handler) })
    handlers.add(handler)
  })
  const listening = once(server, 'listening')
  server.listen(options.port, options.host)
  await listening

  let closing: Promise<void> | undefined
  return {
    close: () => closing ??= (async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      await Promise.all(handlers)
    })(),
  }
}

async function handleSocket(socket: Socket, options: CallbackServerOptions): Promise<void> {
  const chunks: Buffer[] = []
  let bytes = 0
  const dispatch = async () => {
    const payload = Buffer.concat(chunks).toString('utf8').trim()
    if (!payload) throw new Error('empty ComWeChat callback payload')
    const parsed: unknown = JSON.parse(payload)
    if (!isPlainObject(parsed)) throw new Error('ComWeChat callback payload must be a JSON object')
    await options.onMessage(parsed)
    socket.end('200 OK')
  }
  try {
    for await (const chunk of socket) {
      const newline = chunk.indexOf(0x0a)
      const accepted = newline < 0 ? chunk : chunk.subarray(0, newline)
      bytes += accepted.length
      if (bytes > options.maxBytes) throw new Error(`ComWeChat callback exceeds ${options.maxBytes} bytes`)
      chunks.push(accepted)
      if (newline >= 0) {
        await dispatch()
        return
      }
    }
    await dispatch()
  } catch (error) {
    warn(options, 'ComWeChat callback rejected', error)
    socket.destroy()
  }
}

function warn(options: CallbackServerOptions, message: string, error?: unknown): void {
  try {
    options.onWarning?.(message, error)
  } catch {}
}
