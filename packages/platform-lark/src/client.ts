import { SingleFlight, abortable, nextBackoffMs, normalizeHttpUrl } from '@mtproto-relay/bridge'
import { fetch as undiciFetch, ProxyAgent as UndiciProxyAgent } from 'undici'
import type { LarkChat, LarkMessage, LarkTokenResponse, LarkUserInfo } from './types.js'

export interface LarkClientOptions {
  baseUrl: string
  appId: string
  appSecret: string
  proxy?: string
  requestTimeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export class LarkApiError extends Error {
  constructor(readonly status: number, readonly code: number, readonly msg: string) {
    super(`Lark API ${code}: ${msg} (HTTP ${status})`)
    this.name = 'LarkApiError'
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE' | 'PATCH'
  query?: Record<string, string | number | undefined>
  jsonBody?: unknown
  formBody?: FormData
  token?: string
  skipAuth?: boolean
  unwrap?: boolean
  signal?: AbortSignal
}

export interface LarkReactionItem {
  reaction_id?: string
  operator?: { operator_id?: string, operator_type?: string }
  reaction_type?: { emoji_type?: string }
}

interface PageMeta {
  has_more?: boolean
  page_token?: string
}

// 230001 会话不存在 / 230002 机器人不在会话内
const CHAT_UNAVAILABLE_CODES = new Set([230001, 230002])
// 230001 消息不存在 / 230027 无权查看该消息
const MESSAGE_UNAVAILABLE_CODES = new Set([230001, 230027])

export class LarkClient {
  readonly baseUrl: string
  private readonly appId: string
  private readonly appSecret: string
  private readonly requestTimeoutMs: number
  private readonly fetch: typeof globalThis.fetch
  private readonly proxyDispatcher?: UndiciProxyAgent
  private readonly tenantFlight = new SingleFlight<string, string>()
  private tenantToken?: { token: string, expiresAt: number }

  constructor(options: LarkClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    const proxy = options.proxy?.trim() ? normalizeHttpUrl(options.proxy, 'Lark proxy') : undefined
    if (options.fetch) {
      this.fetch = options.fetch
    } else if (proxy) {
      this.proxyDispatcher = new UndiciProxyAgent(proxy)
      this.fetch = ((input, init) => undiciFetch(input as string | URL, {
        ...(init as import('undici').RequestInit),
        dispatcher: this.proxyDispatcher,
      }) as unknown as Promise<Response>) as typeof globalThis.fetch
    } else {
      this.fetch = globalThis.fetch
    }
  }

  async close(): Promise<void> {
    await this.proxyDispatcher?.close()
  }

  buildAuthorizeUrl(redirectUri: string, state: string): string {
    const url = new URL('/open-apis/authen/v2/authorize', this.baseUrl)
    url.search = new URLSearchParams({
      client_id: this.appId, redirect_uri: redirectUri, response_type: 'code', state,
    }).toString()
    return url.toString()
  }

  exchangeCode(code: string, redirectUri: string): Promise<LarkTokenResponse> {
    return this.postOAuth({ grant_type: 'authorization_code', code, redirect_uri: redirectUri })
  }

  refreshUserToken(refreshToken: string): Promise<LarkTokenResponse> {
    return this.postOAuth({ grant_type: 'refresh_token', refresh_token: refreshToken })
  }

  getUserInfo(token: string, signal?: AbortSignal): Promise<LarkUserInfo> {
    return this.rawJson('/open-apis/authen/v1/user_info', { token, signal })
  }

  async getBotInfo(): Promise<{ open_id?: string, app_name?: string, avatar_url?: string }> {
    const body = await this.rawJson<{ bot?: { open_id?: string, app_name?: string, avatar_url?: string } }>(
      '/open-apis/bot/v3/info',
      { token: await this.getTenantAccessToken() },
    )
    return body.bot ?? {}
  }

  /** 应用身份 token（bot 模式收发）；缓存至过期前 5 分钟。 */
  getTenantAccessToken(): Promise<string> {
    const now = Date.now()
    if (this.tenantToken && this.tenantToken.expiresAt > now + 300_000) return Promise.resolve(this.tenantToken.token)
    return this.tenantFlight.run('tenant', async () => {
      const body = await this.rawJson<{ tenant_access_token: string, expire: number }>(
        '/open-apis/auth/v3/tenant_access_token/internal',
        { method: 'POST', jsonBody: { app_id: this.appId, app_secret: this.appSecret }, unwrap: false, skipAuth: true },
      )
      this.tenantToken = { token: body.tenant_access_token, expiresAt: Date.now() + body.expire * 1000 }
      return this.tenantToken.token
    })
  }

  getChats(token: string, options: { pageSize?: number, pageToken?: string } = {}) {
    return this.rawJson<{ items?: LarkChat[] } & PageMeta>('/open-apis/im/v1/chats', {
      token, query: { page_size: options.pageSize, page_token: options.pageToken },
    })
  }

  async getChat(token: string, chatId: string): Promise<LarkChat | null> {
    return await this.rawJson<LarkChat>(`/open-apis/im/v1/chats/${enc(chatId)}`, { token })
      .catch(nullOnCodes(CHAT_UNAVAILABLE_CODES)) ?? null
  }

  async getUser(token: string, openId: string): Promise<{ name?: string, avatar?: { avatar_240?: string, avatar_640?: string } }> {
    const body = await this.rawJson<{ user?: { name?: string, avatar?: { avatar_240?: string, avatar_640?: string } } }>(
      `/open-apis/contact/v3/users/${enc(openId)}`,
      { token, query: { user_id_type: 'open_id' } },
    )
    return body.user ?? {}
  }

  getChatMembers(token: string, chatId: string, options: { pageSize?: number, pageToken?: string } = {}) {
    return this.rawJson<{ items?: Array<{ member_id: string, name?: string }>, member_total?: number } & PageMeta>(
      `/open-apis/im/v1/chats/${enc(chatId)}/members`,
      { token, query: { member_id_type: 'open_id', page_size: options.pageSize, page_token: options.pageToken } },
    )
  }

  sendMessage(
    token: string,
    message: { receiveId: string, msgType: string, content: string, replyToMessageId?: string },
    signal?: AbortSignal,
  ): Promise<{ message_id: string }> {
    return this.rawJson('/open-apis/im/v1/messages', {
      method: 'POST',
      query: { receive_id_type: 'chat_id' },
      jsonBody: {
        receive_id: message.receiveId,
        msg_type: message.msgType,
        content: message.content,
        ...(message.replyToMessageId ? { reply_to_message_id: message.replyToMessageId } : {}),
      },
      token,
      signal,
    })
  }

  async getMessage(token: string, messageId: string): Promise<LarkMessage | null> {
    const raw = await this.rawJson<LarkMessage>(`/open-apis/im/v1/messages/${enc(messageId)}`, { token })
      .catch(nullOnCodes(MESSAGE_UNAVAILABLE_CODES))
    return raw ? normalizeRestMessage(raw) : null
  }

  async listMessages(token: string, options: {
    containerId: string, startTime?: number, endTime?: number,
    sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc', pageSize?: number, pageToken?: string, signal?: AbortSignal,
  }): Promise<{ items: LarkMessage[] } & PageMeta> {
    const body = await this.rawJson<{ items?: LarkMessage[] } & PageMeta>('/open-apis/im/v1/messages', {
      token,
      query: {
        container_id_type: 'chat', container_id: options.containerId, start_time: options.startTime,
        end_time: options.endTime, sort_type: options.sortType, page_size: options.pageSize, page_token: options.pageToken,
      },
      signal: options.signal,
    })
    return { items: (body.items ?? []).map(normalizeRestMessage), has_more: body.has_more, page_token: body.page_token }
  }

  recallMessage(token: string, messageId: string): Promise<void> {
    return this.rawJson(`/open-apis/im/v1/messages/${enc(messageId)}`, { method: 'DELETE', token })
  }

  addReaction(token: string, messageId: string, emojiKey: string): Promise<{ reaction_id: string }> {
    return this.rawJson(`/open-apis/im/v1/messages/${enc(messageId)}/reactions`, {
      method: 'POST', jsonBody: { reaction_type: { emoji_type: emojiKey } }, token,
    })
  }

  deleteReaction(token: string, messageId: string, reactionId: string): Promise<void> {
    return this.rawJson(`/open-apis/im/v1/messages/${enc(messageId)}/reactions/${enc(reactionId)}`, { method: 'DELETE', token })
  }

  listReactions(token: string, messageId: string, pageToken?: string) {
    return this.rawJson<{ items?: LarkReactionItem[] } & PageMeta>(
      `/open-apis/im/v1/messages/${enc(messageId)}/reactions`,
      { token, query: { reaction_type: 'emoji', page_token: pageToken } },
    )
  }

  async uploadImage(token: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    const body = await this.upload<{ image_key: string }>(token, '/open-apis/im/v1/images', { image_type: 'message' }, 'image', bytes, 'image/png', signal)
    return body.image_key
  }

  async uploadFile(token: string, bytes: Uint8Array, fileName: string, signal?: AbortSignal): Promise<string> {
    const body = await this.upload<{ file_key: string }>(
      token, '/open-apis/im/v1/files', { file_type: 'stream', file_name: fileName || 'file' }, 'file', bytes, 'application/octet-stream', signal,
    )
    return body.file_key
  }

  async uploadAudio(token: string, bytes: Uint8Array, fileName: string, signal?: AbortSignal): Promise<string> {
    const body = await this.upload<{ file_key: string }>(
      token, '/open-apis/im/v1/audios', { audio_type: 'opus', file_name: fileName || 'audio.opus' }, 'audio', bytes, 'audio/ogg', signal,
    )
    return body.file_key
  }

  downloadResource(token: string, messageId: string, fileKey: string, type: 'image' | 'file', signal?: AbortSignal): Promise<Response> {
    return this.rawRequest(`/open-apis/im/v1/messages/${enc(messageId)}/resources/${enc(fileKey)}`, { query: { type }, token, signal })
  }

  downloadUrl(url: string, signal?: AbortSignal): Promise<Response> {
    return this.rawRequest(url, { skipAuth: true, signal })
  }

  private postOAuth(params: Record<string, string>): Promise<LarkTokenResponse> {
    const form = new FormData()
    form.set('client_id', this.appId)
    form.set('client_secret', this.appSecret)
    for (const [k, v] of Object.entries(params)) form.set(k, v)
    return this.rawJson('/open-apis/authen/v2/oauth/token', { method: 'POST', formBody: form, skipAuth: true })
  }

  private upload<T>(
    token: string, path: string, fields: Record<string, string>, fileField: string,
    bytes: Uint8Array, mime: string, signal?: AbortSignal,
  ): Promise<T> {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    form.set(fileField, new Blob([bytes as BlobPart], { type: mime }))
    return this.rawJson<T>(path, { method: 'POST', formBody: form, token, signal })
  }

  private async rawJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const unwrap = options.unwrap ?? true
    for (let attempt = 0; ; attempt++) {
      try {
        // 代理链路半死时 undici AbortSignal 偶发不触发，硬超时兜底并清理定时器
        const response = await withHardTimeout(this.rawRequest(path, options), this.requestTimeoutMs + 5_000)
        const payload = await response.json().catch(() => null) as { code?: number, msg?: string, data?: T } | null
        if (payload && typeof payload.code === 'number' && payload.code !== 0) {
          throw new LarkApiError(response.status, payload.code, payload.msg ?? 'unknown error')
        }
        return (unwrap && payload && 'data' in payload ? payload.data : payload) as T
      } catch (error) {
        if (error instanceof LarkApiError && (error.status === 429 || error.status >= 500) && attempt < 2) {
          await sleep(nextBackoffMs(attempt + 1, 1_000, 10_000), options.signal)
          continue
        }
        throw error
      }
    }
  }

  private async rawRequest(path: string, options: RequestOptions): Promise<Response> {
    const url = new URL(path, `${this.baseUrl}/`)
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    const timeout = AbortSignal.timeout(this.requestTimeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const headers = new Headers()
    if (!options.skipAuth) {
      if (!options.token) throw new Error(`Lark request without token: ${path}`)
      headers.set('authorization', `Bearer ${options.token}`)
    }
    let body: BodyInit | undefined
    if (options.jsonBody !== undefined) {
      headers.set('content-type', 'application/json; charset=utf-8')
      body = JSON.stringify(options.jsonBody)
    } else if (options.formBody !== undefined) {
      body = options.formBody
    }
    const response = await this.fetch(url, { method: options.method ?? 'GET', headers, body, signal })
    if (response.ok) return response
    const errorBody = await response.json().catch(() => null) as { code?: number, msg?: string } | null
    throw new LarkApiError(response.status, errorBody?.code ?? response.status, errorBody?.msg ?? `HTTP ${response.status}`)
  }
}

const enc = encodeURIComponent

function nullOnCodes(codes: ReadonlySet<number>) {
  return (error: unknown): null => {
    if (error instanceof LarkApiError && codes.has(error.code)) return null
    throw error
  }
}

function normalizeRestMessage(raw: LarkMessage & { msg_type?: string, message_type?: string }): LarkMessage {
  return {
    ...raw,
    messageType: raw.messageType ?? raw.message_type ?? raw.msg_type ?? 'unknown',
    content: raw.content ?? raw.body?.content ?? '{}',
    sender: raw.sender?.sender_id ? raw.sender : { ...raw.sender, sender_id: { open_id: raw.sender?.id } },
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  return abortable(promise, signal, () => clearTimeout(timer))
}

async function withHardTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Lark request hard timeout after ${ms}ms`)), ms)
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
