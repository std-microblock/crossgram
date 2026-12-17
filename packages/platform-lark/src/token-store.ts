import { SingleFlight, isPlainObject, type JsonObject } from '@mtproto-relay/bridge'
import type { LarkClient } from './client.js'
import type { LarkTokenResponse } from './types.js'

export interface LarkTokenState {
  userAccessToken: string
  /** 毫秒时间戳。 */
  userAccessTokenExpiresAt: number
  refreshToken: string
  refreshTokenExpiresAt: number
  openId: string
  name?: string
}

/** 凭据持久化后端；生产为 bridge 数据库 `mtproto_platform_session.credentials`。 */
export interface LarkCredentialBackend {
  load(): Promise<JsonObject | undefined>
  persist(credentials: JsonObject): Promise<void>
}

interface TokenStoreDeps {
  client: LarkClient
  /** 测试注入时钟。 */
  now?: () => number
}

const REFRESH_MARGIN_MS = 5 * 60_000

/** 管理 user_access_token 刷新；refresh_token 每次轮换，必须先落盘再使用。 */
export class TokenStore {
  private state?: LarkTokenState
  private readonly client: LarkClient
  private readonly now: () => number
  private readonly refreshFlight = new SingleFlight<string, string>()

  constructor(private readonly backend: LarkCredentialBackend, deps: TokenStoreDeps) {
    this.client = deps.client
    this.now = deps.now ?? Date.now
  }

  static parse(raw: unknown): LarkTokenState | undefined {
    if (!isPlainObject(raw)) return undefined
    const { refreshToken, userAccessToken, openId, userAccessTokenExpiresAt, refreshTokenExpiresAt, name } = raw
    if (typeof refreshToken !== 'string' || !refreshToken
      || typeof userAccessToken !== 'string' || !userAccessToken
      || typeof openId !== 'string' || !openId) return undefined
    return {
      userAccessToken,
      userAccessTokenExpiresAt: Number(userAccessTokenExpiresAt ?? 0),
      refreshToken,
      refreshTokenExpiresAt: Number(refreshTokenExpiresAt ?? 0),
      openId,
      ...(typeof name === 'string' ? { name } : {}),
    }
  }

  /** 惰性恢复持久化状态；内存已有则原样返回。 */
  async restore(): Promise<LarkTokenState | undefined> {
    if (this.state) return this.state
    const state = TokenStore.parse(await this.backend.load())
    if (state) this.state = state
    return state
  }

  /** OAuth 交换完成：先落盘再启用新状态。 */
  async adopt(exchange: LarkTokenResponse, openId: string, name?: string): Promise<LarkTokenState> {
    const next = fromExchange(exchange, openId, name, this.now())
    await this.backend.persist(next as unknown as JsonObject)
    this.state = next
    return next
  }

  /** 当前快照，provision 覆盖 credentials 时必须整份返回。 */
  requireSnapshot(): LarkTokenState {
    if (!this.state) throw new Error('Lark token state is not restored')
    return this.state
  }

  /** 返回可用的 user_access_token；剩余不足 5 分钟时刷新（并发调用共享同一刷新）。 */
  async getFreshUserToken(): Promise<string> {
    const state = this.state ?? await this.restore()
    if (!state) throw new Error('Lark account is not authorized')
    if (state.userAccessTokenExpiresAt - this.now() > REFRESH_MARGIN_MS) return state.userAccessToken
    return this.refreshFlight.run('refresh', () => this.refresh())
  }

  private async refresh(): Promise<string> {
    const previous = this.requireSnapshot()
    const exchange = await this.client.refreshUserToken(previous.refreshToken)
    return (await this.adopt(exchange, previous.openId, previous.name)).userAccessToken
  }
}

function fromExchange(exchange: LarkTokenResponse, openId: string, name: string | undefined, now: number): LarkTokenState {
  return {
    userAccessToken: exchange.access_token,
    userAccessTokenExpiresAt: now + exchange.expires_in * 1000,
    refreshToken: exchange.refresh_token,
    refreshTokenExpiresAt: now + exchange.refresh_token_expires_in * 1000,
    openId,
    ...(name !== undefined ? { name } : {}),
  }
}
