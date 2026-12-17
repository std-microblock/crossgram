import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { fetch as undiciFetch, ProxyAgent as UndiciProxyAgent, type RequestInit as UndiciRequestInit } from 'undici'
import { isPlainObject, normalizeHttpUrl } from '@mtproto-relay/bridge'
import type {
  MatrixEvent, MatrixEventContextResponse, MatrixMembersResponse, MatrixMessagesResponse,
  MatrixProfile, MatrixSyncResponse, MatrixWhoAmI,
} from './types.js'

export interface MatrixClientOptions {
  homeserver: string
  accessToken: string
  proxy?: string
  requestTimeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export class MatrixHttpError extends Error {
  constructor(readonly status: number, readonly errcode: string | undefined, message: string) {
    super(message)
    this.name = 'MatrixHttpError'
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  query?: Record<string, string | number | boolean | undefined>
  headers?: HeadersInit
  body?: unknown
  binaryBody?: BodyInit
  signal?: AbortSignal
  timeoutMs?: number
}

const enc = encodeURIComponent
const roomPath = (roomId: string, tail: string) => `/_matrix/client/v3/rooms/${enc(roomId)}/${tail}`

export class MatrixClient {
  readonly homeserver: string
  private readonly accessToken: string
  private readonly requestTimeoutMs: number
  private readonly fetch: typeof globalThis.fetch
  private readonly proxyDispatcher?: UndiciProxyAgent
  private closePromise?: Promise<void>

  constructor(options: MatrixClientOptions) {
    this.homeserver = options.homeserver.replace(/\/+$/, '')
    this.accessToken = options.accessToken
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    const proxy = options.proxy?.trim() ? normalizeHttpUrl(options.proxy, 'Matrix proxy') : undefined
    if (options.fetch) {
      this.fetch = options.fetch
    } else if (proxy) {
      this.proxyDispatcher = new UndiciProxyAgent(proxy)
      this.fetch = ((input, init) => undiciFetch(input as string | URL, {
        ...(init as UndiciRequestInit),
        dispatcher: this.proxyDispatcher,
      }) as unknown as Promise<Response>) as typeof globalThis.fetch
    } else {
      this.fetch = globalThis.fetch
    }
  }

  close(): Promise<void> {
    return this.closePromise ??= this.proxyDispatcher?.close() ?? Promise.resolve()
  }

  whoAmI(): Promise<MatrixWhoAmI> {
    return this.request('/_matrix/client/v3/account/whoami')
  }

  getProfile(userId: string): Promise<MatrixProfile> {
    return this.request(`/_matrix/client/v3/profile/${enc(userId)}`)
  }

  getRoomState(roomId: string): Promise<MatrixEvent[]> {
    return this.request(roomPath(roomId, 'state'))
  }

  getMembers(roomId: string): Promise<MatrixMembersResponse> {
    return this.request(roomPath(roomId, 'members'), { query: { membership: 'join' } })
  }

  getMessages(
    roomId: string,
    options: { from?: string, dir?: 'b' | 'f', limit?: number } = {},
  ): Promise<MatrixMessagesResponse> {
    return this.request(roomPath(roomId, 'messages'), {
      query: { from: options.from, dir: options.dir ?? 'b', limit: options.limit ?? 20 },
    })
  }

  getEvent(roomId: string, eventId: string): Promise<MatrixEvent> {
    return this.request(roomPath(roomId, `event/${enc(eventId)}`))
  }

  getEventContext(roomId: string, eventId: string): Promise<MatrixEventContextResponse> {
    return this.request(roomPath(roomId, `context/${enc(eventId)}`), { query: { limit: 0 } })
  }

  sync(options: { since?: string, timeout?: number, fullState?: boolean, signal?: AbortSignal } = {}): Promise<MatrixSyncResponse> {
    const timeout = options.timeout ?? 0
    return this.request('/_matrix/client/v3/sync', {
      query: { since: options.since, timeout, full_state: options.fullState },
      signal: options.signal,
      timeoutMs: timeout + this.requestTimeoutMs,
    })
  }

  async sendEvent(roomId: string, eventType: string, content: unknown, transactionId = randomUUID()): Promise<string> {
    const response = await this.request<{ event_id: string }>(
      roomPath(roomId, `send/${enc(eventType)}/${enc(transactionId)}`),
      { method: 'PUT', body: content },
    )
    return response.event_id
  }

  async redactEvent(roomId: string, eventId: string, reason?: string): Promise<string> {
    const response = await this.request<{ event_id: string }>(
      roomPath(roomId, `redact/${enc(eventId)}/${enc(randomUUID())}`),
      { method: 'PUT', body: reason ? { reason } : {} },
    )
    return response.event_id
  }

  async upload(
    source: AsyncIterable<Uint8Array>,
    options: {
      filename?: string
      contentType?: string
      signal?: AbortSignal
      onChunk?: (size: number) => void | Promise<void>
    } = {},
  ): Promise<string> {
    const body = Readable.toWeb(Readable.from((async function* () {
      for await (const value of source) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('Matrix upload aborted')
        const chunk = value.slice()
        await options.onChunk?.(chunk.length)
        yield chunk
      }
    })())) as unknown as BodyInit
    const response = await this.request<{ content_uri: string }>('/_matrix/media/v3/upload', {
      method: 'POST',
      query: { filename: options.filename },
      headers: options.contentType ? { 'content-type': options.contentType } : undefined,
      binaryBody: body,
      signal: options.signal,
    })
    return response.content_uri
  }

  download(mxc: string, options: { signal?: AbortSignal, timeoutMs?: number } = {}): Promise<Response> {
    const { serverName, mediaId } = parseMxc(mxc)
    return this.rawRequest(`/_matrix/media/v3/download/${enc(serverName)}/${enc(mediaId)}`, options)
  }

  markRead(roomId: string, eventId: string): Promise<unknown> {
    return this.request(roomPath(roomId, 'read_markers'), {
      method: 'POST',
      body: { 'm.fully_read': eventId, 'm.read': eventId },
    })
  }

  getAccountData<T = Record<string, unknown>>(userId: string, type: string): Promise<T> {
    return this.request(`/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`)
  }

  setAccountData(userId: string, type: string, content: unknown): Promise<unknown> {
    return this.request(`/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`, {
      method: 'PUT',
      body: content,
    })
  }

  setRoomAccountData(userId: string, roomId: string, type: string, content: unknown): Promise<unknown> {
    return this.request(`/_matrix/client/v3/user/${enc(userId)}/rooms/${enc(roomId)}/account_data/${enc(type)}`, {
      method: 'PUT',
      body: content,
    })
  }

  setRoomTag(userId: string, roomId: string, tag: string, content: { order?: number } = {}): Promise<unknown> {
    return this.request(`/_matrix/client/v3/user/${enc(userId)}/rooms/${enc(roomId)}/tags/${enc(tag)}`, {
      method: 'PUT',
      body: content,
    })
  }

  deleteRoomTag(userId: string, roomId: string, tag: string): Promise<unknown> {
    return this.request(`/_matrix/client/v3/user/${enc(userId)}/rooms/${enc(roomId)}/tags/${enc(tag)}`, {
      method: 'DELETE',
    })
  }

  setPushRule(roomId: string, content: unknown): Promise<unknown> {
    return this.request(`/_matrix/client/v3/pushrules/global/override/${enc(roomId)}`, {
      method: 'PUT',
      body: content,
    })
  }

  deletePushRule(roomId: string): Promise<unknown> {
    return this.request(`/_matrix/client/v3/pushrules/global/override/${enc(roomId)}`, {
      method: 'DELETE',
    })
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.rawRequest(path, options)
    return response.status === 204 ? undefined as T : response.json() as Promise<T>
  }

  private async rawRequest(path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(path, `${this.homeserver}/`)
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.requestTimeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const headers = new Headers(options.headers)
    headers.set('authorization', `Bearer ${this.accessToken}`)
    let body = options.binaryBody
    if (body === undefined && options.body !== undefined) {
      headers.set('content-type', 'application/json')
      body = JSON.stringify(options.body)
    }
    const init: RequestInit & { duplex?: 'half' } = { method: options.method ?? 'GET', headers, body, signal }
    if (body instanceof ReadableStream) init.duplex = 'half'
    const response = await this.fetch(url, init)
    if (response.ok) return response
    const raw = await response.json().catch(() => undefined)
    const error = isPlainObject(raw) ? raw : undefined
    throw new MatrixHttpError(
      response.status,
      typeof error?.errcode === 'string' ? error.errcode : undefined,
      typeof error?.error === 'string' ? error.error : `Matrix request failed with HTTP ${response.status}`,
    )
  }
}

export function parseMxc(value: string): { serverName: string, mediaId: string } {
  const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(value)
  if (!match) throw new Error(`invalid Matrix content URI: ${value}`)
  return { serverName: match[1]!, mediaId: match[2]! }
}
