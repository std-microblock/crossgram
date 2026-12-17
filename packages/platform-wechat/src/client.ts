import { isPlainObject, normalizeHttpUrl } from '@mtproto-relay/bridge'
import type { ComWeChatContact, ComWeChatResponse } from './types.js'

export interface ComWeChatClientOptions {
  endpoint: string
  requestTimeoutMs?: number
  fetch?: typeof globalThis.fetch
  onWarning?: (message: string) => void
}

export const normalizeEndpoint = (value: string): string => normalizeHttpUrl(value, 'ComWeChat endpoint')

export class ComWeChatClient {
  readonly endpoint: string
  private readonly requestTimeoutMs: number
  private readonly fetch: typeof globalThis.fetch
  private readonly onWarning?: (message: string) => void

  constructor(options: ComWeChatClientOptions) {
    this.endpoint = normalizeEndpoint(options.endpoint)
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.fetch = options.fetch ?? globalThis.fetch
    this.onWarning = options.onWarning
  }

  async isLoggedIn(): Promise<boolean> {
    const response = await this.request(0, {})
    return response.is_login === 1 || response.is_login === '1'
  }

  getSelfInfo = (): Promise<ComWeChatResponse> => this.request(1, {})
  startCallback = (port: number): Promise<ComWeChatResponse> => this.request(9, { port })
  stopCallback = (): Promise<ComWeChatResponse> => this.request(10, {})
  getGroupMemberNickname = (chatroomId: string, wxid: string): Promise<ComWeChatResponse> =>
    this.request(26, { chatroom_id: chatroomId, wxid })

  async getContacts(): Promise<ComWeChatContact[]> {
    return listFromResponse(await this.request(15, {}), 'contacts', 'array', this.onWarning)
  }

  async getGroupMembers(chatroomId: string): Promise<ComWeChatContact[]> {
    const response = await this.request(25, { chatroom_id: chatroomId })
    if (typeof response.members === 'string') {
      return [...new Set(response.members.split('^G').filter(Boolean))].map((wxid) => ({ wxid }))
    }
    return listFromResponse(response, 'group members', 'members', this.onWarning)
  }

  async request(type: number, body: Record<string, unknown>): Promise<ComWeChatResponse> {
    const url = new URL(this.endpoint)
    url.searchParams.set('type', String(type))
    let response: Response
    try {
      response = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      })
    } catch (error) {
      throw new Error(`ComWeChat request type ${type} failed`, { cause: error })
    }
    if (!response.ok) {
      const snippet = (await response.text().catch(() => '')).trim().slice(0, 200)
      throw new Error(`ComWeChat request type ${type} returned HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`)
    }
    const payload = await response.json().catch(() => undefined)
    if (!isPlainObject(payload)) throw new Error(`ComWeChat request type ${type} returned a non-object response`)
    return payload
  }
}

function listFromResponse(
  response: ComWeChatResponse,
  label: string,
  payloadKind: string,
  onWarning?: (message: string) => void,
): ComWeChatContact[] {
  const { data, members } = response
  if (Array.isArray(data)) return data.filter(isPlainObject)
  if (isPlainObject(data) && Array.isArray(data.members)) return data.members.filter(isPlainObject)
  if (Array.isArray(members)) return members.filter(isPlainObject)
  onWarning?.(`ComWeChat ${label} response has no supported ${payloadKind} payload`)
  return []
}
