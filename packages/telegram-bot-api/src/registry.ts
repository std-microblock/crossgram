import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Service, type Context } from 'cordis'
import type {} from '@cordisjs/plugin-database'
import { KeyedQueue, normalizeTelegramUsername, type PlatformSession } from '@mtproto-relay/bridge'
import { defineTelegramBotApiModels, type BotIdentityRow } from './models.js'

export interface BotIdentity {
  id: string
  ownerPlatformId: string
  ownerPlatformSessionId: string
  ownerUserId: string
  name: string
  username: string
  conversationId: string
  tokenVersion: number
  enabled: boolean
  revokedAt?: Date
}

export interface IssuedBot {
  bot: BotIdentity
  token: string
}

export class BotUsernameTakenError extends Error {
  constructor() { super('BOT_USERNAME_TAKEN') }
}

export interface BotOwner {
  platformId: string
  platformSessionId: string
  userId: string
}

export interface BotRegistryConfig {
  verifierSecret: string
}

/** 持久化的 Bot 身份注册表与 token 校验器；明文 token 不落库。 */
export class BotRegistry extends Service {
  static inject = ['database', 'model', 'imPlatform']

  private readonly _tokenLocks = new KeyedQueue()
  private readonly _verifierSecret: string

  constructor(ctx: Context, config: BotRegistryConfig) {
    super(ctx, 'botRegistry')
    this._verifierSecret = config.verifierSecret
  }

  async [Service.init](): Promise<void> {
    defineTelegramBotApiModels(this.ctx)
    await this.ctx.database.prepared()
  }

  async create(owner: BotOwner, name: string, username: string): Promise<IssuedBot> {
    if (!validUsername(username)) throw new Error('BOT_USERNAME_INVALID')
    const usernameNormalized = normalizeTelegramUsername(username)!
    const now = new Date()
    for (let attempt = 0; attempt < 8; attempt++) {
      const id = String(100_000_000 + randomBytes(4).readUInt32BE() % 900_000_000)
      const token = issueToken(id)
      const row: BotIdentityRow = {
        id, ...ownerFilter(owner), name, username, usernameNormalized,
        conversationId: botConversationId(id), tokenVersion: 1,
        tokenVerifier: this._verifier(token, 1), enabled: true,
        revokedAt: null, createdAt: now, updatedAt: now,
      }
      try {
        await this.ctx.database.create('mtproto_bot_identity', row)
        const bot = publicBot(row)
        this.ctx.emit('bot-registry/change', bot)
        return { bot, token }
      } catch (error) {
        if (!isUniqueError(error)) throw error
        const [taken] = await this.ctx.database.get('mtproto_bot_identity', { usernameNormalized })
        if (taken) throw new BotUsernameTakenError()
        // 用户名仍可用，说明是随机生成的数字 Bot ID 碰撞，继续下一轮重试。
      }
    }
    throw new Error('BOT_ID_ALLOCATION_FAILED')
  }

  async verifyToken(token: string): Promise<BotIdentity | undefined> {
    const id = tokenId(token)
    if (!id) return
    const [row] = await this.ctx.database.get('mtproto_bot_identity', { id })
    if (!row?.enabled || row.revokedAt || !(await this.findOwnerSession(ownerOf(row)))) return
    const expected = Buffer.from(row.tokenVerifier, 'base64url')
    const actual = Buffer.from(this._verifier(token, row.tokenVersion), 'base64url')
    return expected.length === actual.length && timingSafeEqual(expected, actual) ? publicBot(row) : undefined
  }

  authenticate(token: string): Promise<BotIdentity | undefined> {
    const id = tokenId(token)
    return id ? this._tokenLocks.run(id, () => this.verifyToken(token)) : Promise.resolve(undefined)
  }

  /** 将 token 校验、后续副作用与 reset/revoke 串行化。 */
  withToken<T>(token: string, callback: (bot: BotIdentity) => Promise<T>): Promise<T | undefined> {
    const id = tokenId(token)
    if (!id) return Promise.resolve(undefined)
    return this._tokenLocks.run(id, async () => {
      const bot = await this.verifyToken(token)
      return bot ? callback(bot) : undefined
    })
  }

  async get(id: string): Promise<BotIdentity | undefined> {
    const [row] = await this.ctx.database.get('mtproto_bot_identity', { id })
    return row?.enabled && !row.revokedAt && await this.findOwnerSession(ownerOf(row)) ? publicBot(row) : undefined
  }

  async byConversation(platformSessionId: string, conversationId: string): Promise<BotIdentity | undefined> {
    const [row] = await this.ctx.database.get('mtproto_bot_identity', {
      ownerPlatformSessionId: platformSessionId, conversationId,
    })
    return row && await this.findOwnerSession(ownerOf(row)) ? publicBot(row) : undefined
  }

  async list(owner: BotOwner): Promise<BotIdentity[]> {
    const rows = await this.ctx.database.select('mtproto_bot_identity', ownerFilter(owner))
      .orderBy('createdAt').execute()
    return rows.map(publicBot)
  }

  async listAll(): Promise<BotIdentity[]> {
    const [rows, sessions] = await Promise.all([
      this.ctx.database.select('mtproto_bot_identity', { enabled: true }).orderBy('createdAt').execute(),
      this.ctx.imPlatform.listPersistedSessions(),
    ])
    const active = new Map(sessions.map((session) => [session.platformSessionId, session]))
    return rows.flatMap((row) => {
      const session = active.get(row.ownerPlatformSessionId)
      return !row.revokedAt && session && matchesOwner(session, ownerOf(row)) ? [publicBot(row)] : []
    })
  }

  reset(owner: BotOwner, username: string): Promise<IssuedBot | undefined> {
    return this._mutateOwned(owner, username, async (current, now) => {
      const token = issueToken(current.id)
      const tokenVersion = current.tokenVersion + 1
      await this.ctx.database.set('mtproto_bot_identity', { id: current.id }, {
        tokenVersion, tokenVerifier: this._verifier(token, tokenVersion), updatedAt: now,
      })
      const bot = { ...publicBot(current), tokenVersion }
      return { bot, result: { bot, token } }
    })
  }

  revoke(owner: BotOwner, username: string): Promise<BotIdentity | undefined> {
    return this._mutateOwned(owner, username, async (current, now) => {
      await this.ctx.database.set('mtproto_bot_identity', { id: current.id }, {
        enabled: false, revokedAt: now, updatedAt: now,
      })
      const bot = { ...publicBot(current), enabled: false, revokedAt: now }
      return { bot, result: bot }
    })
  }

  async findOwnerSession(owner: BotOwner): Promise<PlatformSession | undefined> {
    return (await this.ctx.imPlatform.listPersistedSessions()).find((session) => matchesOwner(session, owner))
  }

  private async _mutateOwned<T>(
    owner: BotOwner,
    username: string,
    mutate: (current: BotIdentityRow, now: Date) => Promise<{ bot: BotIdentity, result: T }>,
  ): Promise<T | undefined> {
    const usernameNormalized = normalizeTelegramUsername(username)
    if (!usernameNormalized) return
    const [row] = await this.ctx.database.get('mtproto_bot_identity', { ...ownerFilter(owner), usernameNormalized })
    if (!row || !(await this.findOwnerSession(ownerOf(row)))) return
    return this._tokenLocks.run(row.id, async () => {
      const [current] = await this.ctx.database.get('mtproto_bot_identity', { ...ownerFilter(owner), id: row.id })
      if (!current?.enabled || current.revokedAt) return
      const { bot, result } = await mutate(current, new Date())
      this.ctx.emit('bot-registry/change', bot)
      return result
    })
  }

  private _verifier(token: string, version: number): string {
    return createHmac('sha256', this._verifierSecret).update(`${version}:${token}`).digest('base64url')
  }
}

export function botConversationId(id: string): string {
  return `bridge:bot:${id}`
}

export function validUsername(username: string): boolean {
  return !username.startsWith('@') && username.trim() === username && normalizeTelegramUsername(username) !== undefined
}

export function ownerOf(row: Pick<BotIdentityRow, 'ownerPlatformId' | 'ownerPlatformSessionId' | 'ownerUserId'>): BotOwner {
  return { platformId: row.ownerPlatformId, platformSessionId: row.ownerPlatformSessionId, userId: row.ownerUserId }
}

const ownerFilter = (owner: BotOwner) => ({
  ownerPlatformId: owner.platformId, ownerPlatformSessionId: owner.platformSessionId, ownerUserId: owner.userId,
})
const matchesOwner = (session: PlatformSession, owner: BotOwner) =>
  session.platformSessionId === owner.platformSessionId
  && session.platformId === owner.platformId
  && session.userId === owner.userId
const tokenId = (token: string): string | undefined => /^(\d+):[A-Za-z0-9_-]{43}$/u.exec(token)?.[1]
const issueToken = (id: string): string => `${id}:${randomBytes(32).toString('base64url')}`
const isUniqueError = (error: unknown): boolean => error instanceof Error && /unique|duplicate|constraint/i.test(error.message)

function publicBot({
  tokenVerifier: _v, usernameNormalized: _u, createdAt: _c, updatedAt: _m, revokedAt, ...rest
}: BotIdentityRow): BotIdentity {
  return { ...rest, revokedAt: revokedAt ?? undefined }
}

declare module 'cordis' {
  interface Context {
    botRegistry: BotRegistry
  }
  interface Events {
    'bot-registry/change'(bot: BotIdentity): void
  }
}
