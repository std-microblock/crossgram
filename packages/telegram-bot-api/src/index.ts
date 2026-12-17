import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import { $, type Database } from '@cordisjs/plugin-database'
import type { Request, Response } from '@cordisjs/plugin-server'
import type {} from '@cordisjs/plugin-timer'
import {
  KeyedQueue, formatError, isPlainObject, nextBackoffMs, readCappedBody, stableId, unixNow,
  type CommittedPlatformEvent, type IMConversation, type JsonObject, type PlatformSession,
} from '@mtproto-relay/bridge'
import z from 'schemastery'
import { plainText, registerBotFather } from './botfather.js'
import type { BotApiChatRow, BotApiStateRow } from './models.js'
import { BotRegistry, ownerOf, type BotIdentity } from './registry.js'
import { postPublicWebhook } from './webhook.js'

export interface Config {
  verifierSecret: string
}

export const Config = z.object({
  verifierSecret: z.string().role('secret').required()
    .description('Secret used to verify tokens issued by the built-in BotFather service.'),
})

export const name = 'telegram-bot-api'
export const inject = ['database', 'model', 'imPlatform', 'server', 'systemPeer', 'timer']
export const provide = ['botRegistry']

export { BOT_FATHER_CONVERSATION_ID, botConversationId, validUsername } from './botfather.js'
export { BotRegistry, BotUsernameTakenError } from './registry.js'
export type { BotIdentity, BotOwner, BotRegistryConfig, IssuedBot } from './registry.js'

interface TelegramUser { id: number, is_bot: boolean, first_name: string, username?: string }
interface TelegramChat { id: number, type: 'private', first_name?: string, username?: string }
interface TelegramMessage { message_id: number, from: TelegramUser, date: number, chat: TelegramChat, text: string }
interface TelegramUpdate { update_id: number, message: TelegramMessage }
export type TelegramApiResponse = { ok: true, result: unknown } | { ok: false, error_code: number, description: string }

class TelegramApiError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

/** Durable state is keyed by bot identity and invalidated when its token generation changes. */
class BotRuntime {
  private readonly _waiters = new Set<() => void>()
  private _webhookDelivery?: Promise<boolean>
  private _deliveryRequested = false
  private _retryCancel?: () => void
  private _disposed = false
  private _generation = 0

  constructor(
    private readonly _ctx: Context,
    private _bot: BotIdentity,
    private readonly _registry: BotRegistry,
    private readonly _writes: KeyedQueue,
  ) {}

  async handleCommitted(session: PlatformSession, committed: CommittedPlatformEvent, bot = this._bot): Promise<void> {
    if (this._disposed || this._bot.tokenVersion > bot.tokenVersion) return
    if (session.platformSessionId !== bot.ownerPlatformSessionId || committed.event.type !== 'message') return
    const { conversation, message } = committed.event
    const text = plainText(message)
    if (conversation.id !== bot.conversationId || message.outgoing !== true || text === undefined) return
    this._setCurrent(bot)
    const created = await this._tx(async (database) => {
      const state = await this._ensureState(database, bot)
      const chat = await this._ensureChat(database, state, bot, conversation)
      const projection = await this._projectMessage(database, bot, chat.chatId, message.id)
      if (!projection.created || !allowsMessage(state)) return false
      const update: TelegramUpdate = {
        update_id: state.nextUpdateId,
        message: {
          message_id: projection.messageId,
          from: {
            id: stableId(`telegram-bot-user:${session.platformSessionId}:${session.userId}`),
            is_bot: false,
            first_name: String(session.metadata.firstName ?? session.userId),
          },
          date: Math.max(0, Math.floor(message.timestamp)),
          chat: telegramChat(chat),
          text,
        },
      }
      const now = new Date()
      await database.create('mtproto_bot_api_update', {
        botId: bot.id, updateId: update.update_id, payload: update as unknown as JsonObject, createdAt: now,
      })
      await database.set('mtproto_bot_api_state', { botId: bot.id }, { nextUpdateId: update.update_id + 1, updatedAt: now })
      return true
    })
    if (created && !this._disposed) {
      this._notifyWaiters()
      this._deliverWebhook()
    }
  }

  async invoke(bot: BotIdentity, method: string, params: Record<string, unknown>): Promise<unknown> {
    this._setCurrent(bot)
    switch (method.toLowerCase()) {
      case 'getme': rejectUnexpected(params, []); await this._tx((db) => this._ensureState(db, bot)); return telegramBot(bot)
      case 'sendmessage': return this._sendMessage(bot, params)
      case 'getupdates': return this._getUpdates(bot, params)
      case 'setwebhook': return this._setWebhook(bot, params)
      case 'deletewebhook': return this._deleteWebhook(bot, params)
      case 'getwebhookinfo': rejectUnexpected(params, []); return this._webhookInfo(bot)
      default: throw new TelegramApiError(404, `Not Found: method ${method} is not supported`)
    }
  }

  async invalidate(bot: BotIdentity): Promise<void> {
    this._bot = bot
    this._generation++
    this._clearRetry()
    this._notifyWaiters()
    if (!this._disposed) await this._tx((database) => this._clearGeneration(database, bot))
  }

  async resume(): Promise<void> {
    if (this._disposed) return
    await this._tx((database) => this._ensureState(database, this._bot))
    this._deliverWebhook()
  }

  dispose(): void {
    this._disposed = true
    this._generation++
    this._deliveryRequested = false
    this._clearRetry()
    this._notifyWaiters()
    this._waiters.clear()
  }

  private async _sendMessage(bot: BotIdentity, params: Record<string, unknown>): Promise<TelegramMessage> {
    rejectUnexpected(params, ['chat_id', 'text'])
    const chatId = requiredString(params, 'chat_id')
    const text = requiredString(params, 'text')
    if (!text) throw new TelegramApiError(400, 'Bad Request: message text is empty')
    const chat = await this._chatById(bot, chatId)
    if (!chat || chat.conversationId !== bot.conversationId) throw new TelegramApiError(400, 'Bad Request: chat not found')
    const session = await this._registry.findOwnerSession(ownerOf(bot))
    if (!session) throw new TelegramApiError(401, 'Unauthorized')
    const peer = await this._ctx.systemPeer.resolve(session, chat.conversationId)
    if (!peer) throw new TelegramApiError(400, 'Bad Request: chat not found')
    const id = `bot-api:${randomUUID()}`
    const date = unixNow()
    const projection = await this._tx(async (database) => {
      await this._ensureState(database, bot)
      return this._projectMessage(database, bot, chat.chatId, id)
    })
    await this._ctx.systemPeer.reply(session, peer.peer, text, { id })
    return { message_id: projection.messageId, from: telegramBot(bot), date, chat: telegramChat(chat), text }
  }

  private async _getUpdates(bot: BotIdentity, params: Record<string, unknown>): Promise<TelegramUpdate[]> {
    rejectUnexpected(params, ['offset', 'limit', 'timeout', 'allowed_updates'])
    const offset = optionalInteger(params, 'offset')
    const limit = optionalInteger(params, 'limit') ?? 100
    const timeout = optionalInteger(params, 'timeout') ?? 0
    if (limit < 1 || limit > 100) throw new TelegramApiError(400, 'Bad Request: limit must be between 1 and 100')
    if (timeout < 0) throw new TelegramApiError(400, 'Bad Request: timeout must not be negative')
    const allowed = optionalStringArray(params, 'allowed_updates')
    const generation = this._generation
    const readUpdates = (applyOffset = false) => this._tx(async (database) => {
      const state = await this._ensureState(database, bot)
      if (state.webhookUrl) throw new TelegramApiError(409, "Conflict: can't use getUpdates method while webhook is active")
      if (applyOffset && allowed !== undefined) {
        await database.set('mtproto_bot_api_state', { botId: bot.id }, {
          allowedUpdates: allowed as unknown as JsonObject, updatedAt: new Date(),
        })
      }
      if (applyOffset && offset !== undefined) {
        if (offset < 0) {
          const rows = await database.get('mtproto_bot_api_update', { botId: bot.id }, { fields: ['updateId'], sort: { updateId: 'asc' } })
          const drop = rows.length + offset
          if (drop > 0) await database.remove('mtproto_bot_api_update', { botId: bot.id, updateId: { $lt: rows[drop]!.updateId } })
        } else {
          await database.remove('mtproto_bot_api_update', { botId: bot.id, updateId: { $lt: offset } })
        }
      }
      const rows = await database.select('mtproto_bot_api_update', { botId: bot.id }).orderBy('updateId').limit(limit).execute()
      return rows.map((row) => row.payload as unknown as TelegramUpdate)
    })
    let updates = await readUpdates(true)
    if (!updates.length && timeout > 0) {
      const waiter = this._waitForUpdates(Math.min(timeout, 50) * 1_000)
      try {
        updates = await readUpdates()
        if (!updates.length) await waiter.wait
      } finally {
        waiter.cancel()
      }
      const live = generation === this._generation ? await this._registry.get(bot.id) : undefined
      if (!live || live.tokenVersion !== bot.tokenVersion) throw new TelegramApiError(401, 'Unauthorized')
      if (!updates.length) updates = await readUpdates()
    }
    return updates
  }

  private async _setWebhook(bot: BotIdentity, params: Record<string, unknown>): Promise<true> {
    rejectUnexpected(params, ['url', 'secret_token', 'drop_pending_updates', 'allowed_updates'])
    const url = requiredString(params, 'url')
    let parsed: URL
    try { parsed = new URL(url) } catch { throw new TelegramApiError(400, 'Bad Request: webhook url is invalid') }
    if (parsed.protocol !== 'https:') throw new TelegramApiError(400, 'Bad Request: webhook url must use HTTPS')
    const secretToken = optionalString(params, 'secret_token')
    if (secretToken && !/^[A-Za-z0-9_-]{1,256}$/u.test(secretToken)) {
      throw new TelegramApiError(400, 'Bad Request: secret_token contains unsupported characters')
    }
    const allowed = optionalStringArray(params, 'allowed_updates')
    this._clearRetry()
    await this._updateWebhook(bot, optionalBoolean(params, 'drop_pending_updates'), {
      webhookUrl: url, webhookSecretToken: secretToken ?? null,
      lastErrorDate: null, lastErrorMessage: null, retryDelayMs: 1_000,
      ...(allowed === undefined ? {} : { allowedUpdates: allowed as unknown as JsonObject }),
    })
    this._deliverWebhook()
    return true
  }

  private async _deleteWebhook(bot: BotIdentity, params: Record<string, unknown>): Promise<true> {
    rejectUnexpected(params, ['drop_pending_updates'])
    this._clearRetry()
    await this._updateWebhook(bot, optionalBoolean(params, 'drop_pending_updates'), {
      webhookUrl: null, webhookSecretToken: null, retryDelayMs: 1_000,
    })
    return true
  }

  private _updateWebhook(bot: BotIdentity, dropPending: boolean, patch: Partial<BotApiStateRow>): Promise<void> {
    return this._tx(async (database) => {
      await this._ensureState(database, bot)
      if (dropPending) await database.remove('mtproto_bot_api_update', { botId: bot.id })
      await database.set('mtproto_bot_api_state', { botId: bot.id }, { ...patch, updatedAt: new Date() })
    })
  }

  private _webhookInfo(bot: BotIdentity): Promise<Record<string, unknown>> {
    return this._tx(async (database) => {
      const state = await this._ensureState(database, bot)
      const pending = await database.eval('mtproto_bot_api_update', (row) => $.count(row.id), { botId: bot.id })
      return {
        url: state.webhookUrl ?? '', has_custom_certificate: false, pending_update_count: pending,
        ...(state.lastErrorDate === null ? {} : { last_error_date: state.lastErrorDate }),
        ...(state.lastErrorMessage === null ? {} : { last_error_message: state.lastErrorMessage }),
        ...(state.allowedUpdates === null ? {} : { allowed_updates: state.allowedUpdates }),
      }
    })
  }

  private _deliverWebhook(): void {
    if (this._disposed) return
    this._deliveryRequested = true
    if (this._webhookDelivery) return
    this._deliveryRequested = false
    const delivery = this._deliverNextWebhook()
    this._webhookDelivery = delivery
    void delivery.then((delivered) => {
      if (this._webhookDelivery !== delivery) return
      this._webhookDelivery = undefined
      if (!this._disposed && !this._retryCancel && (delivered || this._deliveryRequested)) this._deliverWebhook()
    }, (error) => {
      if (this._webhookDelivery === delivery) this._webhookDelivery = undefined
      if (!this._disposed) this._ctx.logger('telegram-bot-api').warn('webhook delivery loop failed: %s', formatError(error))
    })
  }

  private async _deliverNextWebhook(): Promise<boolean> {
    const bot = this._bot
    const generation = this._generation
    const delivery = await this._tx(async (database) => {
      const state = await this._ensureState(database, bot)
      if (!state.webhookUrl) return
      const [update] = await database.select('mtproto_bot_api_update', { botId: bot.id }).orderBy('updateId').limit(1).execute()
      return update
        ? { url: state.webhookUrl, secretToken: state.webhookSecretToken ?? undefined, updateId: update.updateId, payload: update.payload }
        : undefined
    })
    if (!delivery || this._disposed || this._generation !== generation) return false
    const live = await this._registry.get(bot.id)
    if (!live || live.tokenVersion !== bot.tokenVersion) return false
    const matches = (state: BotApiStateRow | undefined): state is BotApiStateRow => Boolean(
      state && state.tokenVersion === bot.tokenVersion
      && state.webhookUrl === delivery.url
      && state.webhookSecretToken === (delivery.secretToken ?? null),
    )
    try {
      await postPublicWebhook(new URL(delivery.url), JSON.stringify(delivery.payload), delivery.secretToken)
      return await this._tx(async (database) => {
        const [state] = await database.get('mtproto_bot_api_state', { botId: bot.id })
        if (!matches(state)) return false
        await database.remove('mtproto_bot_api_update', { botId: bot.id, updateId: delivery.updateId })
        await database.set('mtproto_bot_api_state', { botId: bot.id }, {
          retryDelayMs: 1_000, lastErrorDate: null, lastErrorMessage: null, updatedAt: new Date(),
        })
        return true
      })
    } catch (error) {
      const lastErrorMessage = formatError(error)
      const delay = await this._tx(async (database) => {
        const [state] = await database.get('mtproto_bot_api_state', { botId: bot.id })
        if (!matches(state)) return
        const currentDelay = Math.max(1_000, state.retryDelayMs)
        await database.set('mtproto_bot_api_state', { botId: bot.id }, {
          lastErrorDate: unixNow(), lastErrorMessage,
          retryDelayMs: nextBackoffMs(2, currentDelay, 60_000), updatedAt: new Date(),
        })
        return currentDelay
      })
      if (delay !== undefined && !this._disposed && !this._retryCancel) {
        this._retryCancel = this._ctx.timeout(() => { this._retryCancel = undefined; this._deliverWebhook() }, delay)
      }
      return false
    }
  }

  private async _ensureState(database: Database, bot: BotIdentity): Promise<BotApiStateRow> {
    const [state] = await database.get('mtproto_bot_api_state', { botId: bot.id })
    if (!state) return database.create('mtproto_bot_api_state', initialState(bot))
    if (state.tokenVersion > bot.tokenVersion) throw new TelegramApiError(401, 'Unauthorized')
    return state.tokenVersion < bot.tokenVersion ? this._clearGeneration(database, bot, state) : state
  }

  private async _clearGeneration(database: Database, bot: BotIdentity, previous?: BotApiStateRow): Promise<BotApiStateRow> {
    const current = previous ?? (await database.get('mtproto_bot_api_state', { botId: bot.id }))[0]
    await Promise.all([
      database.remove('mtproto_bot_api_update', { botId: bot.id }),
      database.remove('mtproto_bot_api_chat', { botId: bot.id }),
      database.remove('mtproto_bot_api_message_projection', { botId: bot.id }),
      database.remove('mtproto_bot_api_message_counter', { botId: bot.id }),
    ])
    const state: BotApiStateRow = { ...initialState(bot), nextUpdateId: current?.nextUpdateId ?? 1 }
    await database.upsert('mtproto_bot_api_state', [state])
    return state
  }

  private async _ensureChat(database: Database, state: BotApiStateRow, bot: BotIdentity, conversation: IMConversation): Promise<BotApiChatRow> {
    const [existing] = await database.get('mtproto_bot_api_chat', { botId: bot.id, conversationId: conversation.id })
    const now = new Date()
    if (existing) {
      if (existing.title === conversation.title && existing.username === bot.username) return existing
      await database.set('mtproto_bot_api_chat', { id: existing.id }, { title: conversation.title, username: bot.username, updatedAt: now })
      return { ...existing, title: conversation.title, username: bot.username, updatedAt: now }
    }
    const stored = await database.create('mtproto_bot_api_chat', {
      botId: bot.id, chatId: state.nextChatId, conversationId: conversation.id,
      title: conversation.title, username: bot.username, createdAt: now, updatedAt: now,
    })
    await database.set('mtproto_bot_api_state', { botId: bot.id }, { nextChatId: ++state.nextChatId, updatedAt: now })
    return stored
  }

  private async _chatById(bot: BotIdentity, chatId: string): Promise<BotApiChatRow | undefined> {
    if (!/^\d+$/u.test(chatId)) return
    const numeric = Number(chatId)
    if (!Number.isSafeInteger(numeric)) return
    return (await this._ctx.database.get('mtproto_bot_api_chat', { botId: bot.id, chatId: numeric }))[0]
  }

  private async _projectMessage(database: Database, bot: BotIdentity, chatId: number, canonicalMessageId: string) {
    const [existing] = await database.get('mtproto_bot_api_message_projection', { botId: bot.id, canonicalMessageId })
    if (existing) return { messageId: existing.messageId, created: false }
    const counterId = `${bot.id}:${chatId}`
    const [counter] = await database.get('mtproto_bot_api_message_counter', { id: counterId })
    const messageId = counter?.nextMessageId ?? 1
    await database.upsert('mtproto_bot_api_message_counter', [{ id: counterId, botId: bot.id, chatId, nextMessageId: messageId + 1 }])
    await database.create('mtproto_bot_api_message_projection', { botId: bot.id, chatId, canonicalMessageId, messageId, createdAt: new Date() })
    return { messageId, created: true }
  }

  private _waitForUpdates(timeoutMs: number): { wait: Promise<void>, cancel: () => void } {
    let cancel!: () => void
    const wait = new Promise<void>((resolve) => {
      let stop: (() => void) | undefined
      const wake = () => { stop?.(); stop = undefined; this._waiters.delete(wake); resolve() }
      cancel = wake
      this._waiters.add(wake)
      if (this._disposed) wake()
      else stop = this._ctx.timeout(wake, timeoutMs)
    })
    return { wait, cancel }
  }

  private _clearRetry(): void { this._retryCancel?.(); this._retryCancel = undefined }
  private _setCurrent(bot: BotIdentity): void { if (bot.tokenVersion >= this._bot.tokenVersion) this._bot = bot }
  private _notifyWaiters(): void { for (const wake of [...this._waiters]) wake() }
  private _tx<T>(fn: (database: Database) => Promise<T>): Promise<T> {
    return this._writes.run(this._bot.id, () => this._ctx.database.withTransaction(fn))
  }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  let disposed = false
  const runtimes = new Map<string, BotRuntime>()
  const writes = new KeyedQueue()
  ctx.effect(() => () => {
    disposed = true
    for (const current of runtimes.values()) current.dispose()
    runtimes.clear()
  }, 'telegram-bot-api')

  await ctx.plugin(BotRegistry, { verifierSecret: config.verifierSecret }).await()
  const registry = ctx.get('botRegistry')
  if (disposed || !registry) return

  const recoverBotFather = registerBotFather(ctx, registry, () => disposed)
  const runtime = (bot: BotIdentity) => {
    let current = runtimes.get(bot.id)
    if (!current) {
      current = new BotRuntime(ctx, bot, registry, writes)
      runtimes.set(bot.id, current)
    }
    return current
  }
  const report = (scope: string, error: unknown) => ctx.logger('telegram-bot-api').warn('%s: %s', scope, formatError(error))
  const resumeWebhooks = async (platformSessionId?: string) => {
    const [states, bots] = await Promise.all([ctx.database.get('mtproto_bot_api_state', {}), registry.listAll()])
    if (disposed) return
    const byId = new Map(bots.map((bot) => [bot.id, bot]))
    for (const state of states) {
      if (!state.webhookUrl) continue
      const bot = byId.get(state.botId)
      if (bot && (!platformSessionId || bot.ownerPlatformSessionId === platformSessionId)) await runtime(bot).resume()
    }
  }

  ctx.on('im-platform/event-committed', (session, event) => {
    if (event.event.type !== 'message' || event.event.message.outgoing !== true) return
    void registry.byConversation(session.platformSessionId, event.event.conversation.id)
      .then((bot) => bot?.enabled ? runtime(bot).handleCommitted(session, event, bot) : undefined)
      .catch((error) => report('bot lookup failed', error))
  })
  ctx.on('bot-registry/change', (bot) => {
    const current = runtimes.get(bot.id)
    if (current) void current.invalidate(bot).catch((error) => report('generation invalidation failed', error))
  })
  ctx.on('im-platform/session', (event, binding) => {
    if (event === 'activate') {
      void resumeWebhooks(binding.session.platformSessionId).catch((error) => report('webhook activation recovery failed', error))
    }
  })

  const route = async (req: Request & { params: { token: string, method: string } }, res: Response) => {
    try {
      const { token, method } = req.params
      let result: unknown
      if (method.toLowerCase() === 'getupdates') {
        const bot = await registry.authenticate(token)
        if (!bot) throw new TelegramApiError(401, 'Unauthorized')
        result = await runtime(bot).invoke(bot, method, await requestParameters(req))
      } else {
        let authorized = false
        result = await registry.withToken(token, async (bot) => {
          authorized = true
          return runtime(bot).invoke(bot, method, await requestParameters(req))
        })
        if (!authorized) throw new TelegramApiError(401, 'Unauthorized')
      }
      res.status = 200
      res.json({ ok: true, result } satisfies TelegramApiResponse)
    } catch (error) {
      const failure = error instanceof TelegramApiError ? error : new TelegramApiError(500, 'Internal Server Error')
      res.status = failure.code
      res.json({ ok: false, error_code: failure.code, description: failure.message } satisfies TelegramApiResponse)
    }
  }
  ctx.server.get('/bot:token/:method', route)
  ctx.server.post('/bot:token/:method', route)

  await recoverBotFather()
  if (!disposed) await resumeWebhooks().catch((error) => report('webhook recovery failed', error))
}

const initialState = (bot: BotIdentity): BotApiStateRow => ({
  botId: bot.id, tokenVersion: bot.tokenVersion, nextUpdateId: 1, nextChatId: 1,
  webhookUrl: null, webhookSecretToken: null, allowedUpdates: null,
  lastErrorDate: null, lastErrorMessage: null, retryDelayMs: 1_000, updatedAt: new Date(),
})
const telegramBot = (bot: BotIdentity): TelegramUser => ({ id: Number(bot.id), is_bot: true, first_name: bot.name, username: bot.username })
const telegramChat = (chat: BotApiChatRow): TelegramChat => ({ id: chat.chatId, type: 'private', first_name: chat.title, ...(chat.username ? { username: chat.username } : {}) })
const allowsMessage = (state: BotApiStateRow): boolean => !Array.isArray(state.allowedUpdates) || !state.allowedUpdates.length || state.allowedUpdates.includes('message')

async function requestParameters(req: Request): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = Object.fromEntries(req.query)
  if (req.method.toUpperCase() !== 'POST') return params
  const contentType = req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (!contentType) return params
  let body: string
  try {
    body = Buffer.from(await readCappedBody(req as unknown as globalThis.Response, 1_048_576)).toString('utf8')
  } catch (error) {
    if (error instanceof Error && error.message.includes('size limit')) throw new TelegramApiError(413, 'Request Entity Too Large')
    throw error
  }
  if (contentType === 'application/json') {
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { throw new TelegramApiError(400, 'Bad Request: invalid JSON body') }
    if (!isPlainObject(parsed)) throw new TelegramApiError(400, 'Bad Request: JSON body must be an object')
    return { ...params, ...parsed }
  }
  if (contentType === 'application/x-www-form-urlencoded') {
    return { ...params, ...Object.fromEntries(new URLSearchParams(body)) }
  }
  throw new TelegramApiError(415, 'Unsupported Media Type: only JSON and form-encoded bodies are supported')
}

function rejectUnexpected(params: Record<string, unknown>, allowed: string[]): void { const key = Object.keys(params).find((k) => !allowed.includes(k)); if (key) throw new TelegramApiError(400, `Bad Request: parameter ${key} is not supported`) }
function requiredString(params: Record<string, unknown>, key: string): string { const value = optionalString(params, key); if (value === undefined) throw new TelegramApiError(400, `Bad Request: ${key} is required`); return value }
function optionalString(params: Record<string, unknown>, key: string): string | undefined { const value = params[key]; if (value === undefined) return; if (typeof value === 'string' || typeof value === 'number') return String(value); throw new TelegramApiError(400, `Bad Request: ${key} must be a string`) }
function optionalInteger(params: Record<string, unknown>, key: string): number | undefined { const value = params[key]; if (value === undefined) return; const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/u.test(value) ? Number(value) : NaN; if (!Number.isSafeInteger(parsed)) throw new TelegramApiError(400, `Bad Request: ${key} must be an integer`); return parsed }
function optionalBoolean(params: Record<string, unknown>, key: string): boolean { const value = params[key]; if (value === undefined) return false; if (value === true || value === 'true') return true; if (value === false || value === 'false') return false; throw new TelegramApiError(400, `Bad Request: ${key} must be a boolean`) }
function optionalStringArray(params: Record<string, unknown>, key: string): string[] | undefined { const value = params[key]; if (value === undefined) return; let parsed: unknown = value; if (typeof value === 'string') try { parsed = JSON.parse(value) } catch { throw new TelegramApiError(400, `Bad Request: ${key} must be a JSON array`) }; if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new TelegramApiError(400, `Bad Request: ${key} must be an array of strings`); return [...new Set(parsed)] }
