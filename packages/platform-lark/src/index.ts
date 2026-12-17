import { randomUUID } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import type { Context } from 'cordis'
import z from 'schemastery'
import {
  BoundedMap, createSyncConfigSchema, TtlCache, clampLimit, formatError, paginate, readMediaSource,
  resolvePlatformPluginId, streamResponseSlice, unixNow,
  type IMConversation, type IMConversationMemberPage, type IMConversationPermissions,
  type IMConversationRef, type IMDialogPage, type IMDownloadOptions, type IMEvent,
  type IMHistoryPage, type IMHistoryQuery, type IMMedia, type IMMessage, type IMMessageInput,
  type IMMessageTarget, type IMPageQuery, type IMPlatform, type IMPlatformAccount,
  type IMReactionContext, type IMReactionDefinition, type IMReactionSummary,
  type IMTransferOptions, type JsonObject, type PlatformCapabilities, type PlatformSession,
  type SyncConfig, type Unsubscribe,
} from '@mtproto-relay/bridge'
import { LarkApiError, LarkClient } from './client.js'
import { avatarMedia, buildSendPlan, toConversation, toIncomingMessage, toSenderUser } from './convert.js'
import { LARK_EMOJI_MAP, emoticonToLarkKey, larkKeyToEmoticon } from './emoji.js'
import {
  LarkEventPump, type LarkReactionEventData, type LarkRecalledEventData, type LarkReceiveEventData,
} from './events.js'
import { LarkPoller } from './poller.js'
import { TokenStore, type LarkCredentialBackend } from './token-store.js'
import { larkSenderOpenId, type LarkChat, type LarkMediaLocator, type LarkMessage } from './types.js'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export interface Config {
  appId: string
  appSecret: string
  baseUrl: string
  mode: 'bot' | 'user'
  publicUrl?: string
  pollIntervalMs: number
  proxy?: string
  requestTimeoutMs?: number
  sync?: Partial<SyncConfig>
  /** Test-only HTTP transport injection. */
  fetch?: typeof globalThis.fetch
  /** Test-only WS client injection. */
  createWsClient?: ConstructorParameters<typeof LarkEventPump>[1]['createWsClient']
  /** Test-only event dispatcher injection. */
  createEventDispatcher?: ConstructorParameters<typeof LarkEventPump>[1]['createEventDispatcher']
}

export const Config = z.object({
  appId: z.string().required(),
  appSecret: z.string().role('secret').required(),
  baseUrl: z.string().default('https://open.feishu.cn'),
  mode: z.union(['bot', 'user']).default('bot'),
  publicUrl: z.string(),
  pollIntervalMs: z.natural().min(5_000).default(60_000),
  proxy: z.string().role('secret'),
  requestTimeoutMs: z.natural().min(1).default(30_000),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-lark'
export const inject = ['imPlatform']

const OWNER_PERMISSIONS: IMConversationPermissions = {
  manageConversation: true, manageMembers: true, deleteAnyMessage: true,
  editAnyMessage: true, pinMessages: true, inviteMembers: true, manageAdministrators: true,
}
const MEMBER_PERMISSIONS: IMConversationPermissions = {
  manageConversation: false, manageMembers: false, deleteAnyMessage: false,
  editAnyMessage: false, pinMessages: false, inviteMembers: true,
}
const AVAILABLE_REACTIONS: IMReactionDefinition[] = LARK_EMOJI_MAP.map(([key, emoticon]) => ({
  key: emoticon, title: key, presentation: { type: 'emoji', emoticon },
}))
const EMPTY_REACTIONS: IMReactionContext = { available: AVAILABLE_REACTIONS, reactions: [], maxSelected: 1 }
const SCOPE_TTL_MS = 5 * 60_000

interface ReactionEntry { operatorId: string, isBot: boolean, reactionId?: string }
type ReactionState = Map<string, ReactionEntry[]>
type LarkLogger = { info: (format: string, ...args: unknown[]) => void, warn: (format: string, ...args: unknown[]) => void }
type EventHandler = (event: IMEvent<LarkMediaLocator>) => void | Promise<void>

interface LarkAuthStrategy {
  readonly isBot: boolean
  getToken(): Promise<string>
  restoreSelfId(): Promise<string | undefined>
  fetchAccount(): Promise<{ account: IMPlatformAccount<LarkMediaLocator>, selfId: string, botName?: string }>
}

class DatabaseCredentialBackend implements LarkCredentialBackend {
  constructor(private readonly database: Database, private readonly platformId: string) {}

  async load(): Promise<JsonObject | undefined> {
    await this.database.prepared()
    const [row] = await this.database.get('mtproto_platform_session', { platformId: this.platformId })
    return row?.credentials as JsonObject | undefined
  }

  async persist(credentials: JsonObject): Promise<void> {
    await this.database.prepared()
    await this.database.set('mtproto_platform_session', { platformId: this.platformId }, { credentials })
  }
}

export function apply(ctx: Context, config: Config): void {
  const id = resolvePlatformPluginId(ctx, 'lark')
  const logger = ctx.logger('platform-lark')
  const client = new LarkClient({
    baseUrl: config.baseUrl,
    appId: config.appId,
    appSecret: config.appSecret,
    proxy: config.proxy,
    requestTimeoutMs: config.requestTimeoutMs,
    fetch: config.fetch,
  })
  let platform: LarkPlatform | undefined
  let stopped = false
  const stopPlatform = () => {
    const current = platform
    platform = undefined
    return current?.stop()
  }
  ctx.effect(() => () => {
    stopped = true
    return Promise.all([stopPlatform(), client.close()]).then(() => {})
  })

  const registerLark = (scope: Context, tokens?: TokenStore) => {
    if (stopped || platform) return
    platform = new LarkPlatform(client, {
      ...(tokens ? { mode: 'user' as const, tokens } : { mode: 'bot' as const }),
      appId: config.appId,
      appSecret: config.appSecret,
      baseUrl: config.baseUrl,
      pollIntervalMs: config.pollIntervalMs,
      proxy: config.proxy,
      createWsClient: config.createWsClient,
      createEventDispatcher: config.createEventDispatcher,
    }, logger)
    scope.imPlatform.register(platform, id, { sync: config.sync })
  }

  if (config.mode === 'bot') {
    registerLark(ctx)
    return
  }

  ctx.inject(['server', 'database', 'model'], (scope) => {
    let active = true
    scope.effect(() => () => {
      active = false
      return stopPlatform()
    })
    const tokens = new TokenStore(new DatabaseCredentialBackend(scope.database, id), { client })
    const redirectUri = `${(config.publicUrl?.trim() || scope.server.baseUrl || '').replace(/\/+$/, '')}/lark/${id}/oauth/callback`
    const pending = new TtlCache<string, string>(10 * 60_000, 128)
    const register = () => { if (active) registerLark(scope, tokens) }
    const logAuthorizeHint = (reason?: string) => {
      const state = randomUUID()
      pending.set(state, redirectUri)
      if (reason) logger.warn('%s', reason)
      logger.info('Lark 账号未授权，请在浏览器打开并授权：\n%s', client.buildAuthorizeUrl(redirectUri, state))
    }

    scope.server.get(`/lark/${id}/oauth/callback`, async (req, res) => {
      const code = req.query.get('code')
      const state = req.query.get('state')
      if (!code || !state || !pending.get(state)) {
        res.status = 400
        res.json({ error: 'invalid or expired OAuth state' })
        return
      }
      pending.delete(state)
      try {
        const exchange = await client.exchangeCode(code, redirectUri)
        const info = await client.getUserInfo(exchange.access_token)
        await tokens.adopt(exchange, info.open_id, info.name)
        register()
        res.headers.set('content-type', 'text/html; charset=utf-8')
        res.body = '<!doctype html><meta charset="utf-8"><p>授权成功，返回 CrossGram 即可。</p>'
        logger.info('Lark 账号授权成功：%s', info.name ?? info.open_id)
      } catch (error) {
        logger.warn('Lark OAuth 授权失败: %s', formatError(error))
        res.status = 502
        res.json({ error: formatError(error) })
      }
    })

    void tokens.restore()
      .then((state) => (state ? register() : logAuthorizeHint()))
      .catch((error: unknown) => logAuthorizeHint(formatError(error)))
  })
}

export interface LarkPlatformDeps {
  mode: 'bot' | 'user'
  appId: string
  appSecret: string
  baseUrl: string
  pollIntervalMs: number
  proxy?: string
  getToken?: () => Promise<string>
  tokens?: TokenStore
  createWsClient?: Config['createWsClient']
  createEventDispatcher?: Config['createEventDispatcher']
}

function createAuthStrategy(client: LarkClient, deps: LarkPlatformDeps): LarkAuthStrategy {
  if (deps.mode === 'bot') {
    return {
      isBot: true,
      getToken: deps.getToken ?? (() => client.getTenantAccessToken()),
      restoreSelfId: async () => undefined,
      async fetchAccount() {
        const bot = await client.getBotInfo()
        if (!bot.open_id) throw new Error('Lark 应用未开启机器人能力（应用功能 → 机器人）')
        return {
          selfId: bot.open_id,
          botName: bot.app_name,
          account: {
            credentials: {},
            user: {
              id: bot.open_id,
              firstName: bot.app_name || 'Lark Bot',
              ...(bot.avatar_url ? { avatar: avatarMedia(bot.avatar_url, `${bot.open_id}-avatar`) } : {}),
              metadata: { openId: bot.open_id, mode: 'bot' },
            },
          },
        }
      },
    }
  }
  const tokens = deps.tokens
  if (!tokens) throw new Error('Lark user mode requires a TokenStore')
  return {
    isBot: false,
    getToken: deps.getToken ?? (() => tokens.getFreshUserToken()),
    restoreSelfId: async () => (await tokens.restore())?.openId,
    async fetchAccount() {
      if (!await tokens.restore()) throw new Error('Lark 账号未授权：请先在日志中找到授权链接完成 OAuth 授权')
      const info = await client.getUserInfo(await tokens.getFreshUserToken())
      return {
        selfId: info.open_id,
        account: {
          credentials: tokens.requireSnapshot() as unknown as JsonObject,
          user: {
            id: info.open_id,
            firstName: info.name ?? info.en_name ?? info.open_id,
            ...(info.union_id ? { username: info.union_id } : {}),
            ...(info.avatar_url ? { avatar: avatarMedia(info.avatar_url, `${info.open_id}-avatar`) } : {}),
            metadata: { openId: info.open_id, mode: 'user' },
          },
        },
      }
    },
  }
}

export class LarkPlatform implements IMPlatform<LarkMediaLocator> {
  readonly platformKind = 'lark'
  readonly capabilities: PlatformCapabilities = {
    history: true,
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 100_000, maxMedia: 9 },
    conversations: { groups: true, channels: false, subchannels: false },
    members: { list: true, administrators: false, permissions: false },
    avatars: { users: true, conversations: true },
    messageActions: {
      delete: { own: { supported: true }, others: { supported: false } },
      edit: { mode: 'unsupported' },
      forward: { mode: 'unsupported', preservesAuthor: false },
    },
    reactions: { read: true, write: true, events: true, actorList: false, maxSelected: 1 },
  }

  private readonly auth: LarkAuthStrategy
  private readonly chatCache = new TtlCache<string, IMConversation<LarkMediaLocator>>(10 * 60_000, 512)
  private readonly reactionState = new BoundedMap<string, ReactionState>(512)
  private readonly userAvatarCache = new TtlCache<string, IMMedia<LarkMediaLocator> | null>(30 * 60_000, 1024)
  private groupMessageScope?: { full: boolean, checkedAt: number }
  private activePump?: LarkEventPump
  private activePoller?: LarkPoller
  private selfId?: string
  private botName?: string

  constructor(
    private readonly client: LarkClient,
    private readonly deps: LarkPlatformDeps,
    private readonly logger?: LarkLogger,
  ) {
    this.auth = createAuthStrategy(client, deps)
  }

  async stop(): Promise<void> {
    const [pump, poller] = [this.activePump, this.activePoller]
    this.activePump = undefined
    this.activePoller = undefined
    await Promise.all([pump?.close(), poller?.close()])
  }

  private requireSelfId(): string {
    if (!this.selfId) throw new Error('Lark platform is not provisioned yet')
    return this.selfId
  }

  private async ensureSelfId(): Promise<string> {
    if (this.selfId) return this.selfId
    const restored = await this.auth.restoreSelfId()
    if (restored) return this.selfId = restored
    throw new Error('Lark platform is not provisioned yet')
  }

  async getAccount(): Promise<IMPlatformAccount<LarkMediaLocator>> {
    const result = await this.auth.fetchAccount()
    this.selfId = result.selfId
    this.botName = result.botName
    return result.account
  }

  async subscribe(_session: PlatformSession, handler: EventHandler): Promise<Unsubscribe> {
    const selfId = this.selfId ?? (await this.getAccount()).user.id
    const poller = new LarkPoller({
      client: this.client,
      getToken: () => this.auth.getToken(),
      selfId,
      pollIntervalMs: this.deps.pollIntervalMs,
      logger: this.logger,
    })
    this.activePoller = poller
    let pump: LarkEventPump | undefined
    if (this.auth.isBot) {
      pump = new LarkEventPump({
        onMessage: (data) => this.handleReceive(handler, selfId, data),
        onRecalled: (data) => this.handleRecalled(handler, data),
        onReactionCreated: (data) => this.handleReactionEvent(handler, data, true),
        onReactionDeleted: (data) => this.handleReactionEvent(handler, data, false),
      }, {
        appId: this.deps.appId,
        appSecret: this.deps.appSecret,
        baseUrl: this.deps.baseUrl,
        proxy: this.deps.proxy,
        createWsClient: this.deps.createWsClient,
        createEventDispatcher: this.deps.createEventDispatcher,
      }, this.logger)
      this.activePump = pump
      await poller.start(handler)
      try {
        await pump.start()
      } catch (error) {
        if (this.activePump === pump) this.activePump = undefined
        if (this.activePoller === poller) this.activePoller = undefined
        await Promise.all([poller.close(), pump.close()])
        throw error
      }
      this.logger?.info('Lark WS 事件通道已建立（bot 模式，轮询补漏开启）')
      void this.probeGroupMessageScope()
    } else {
      await poller.start(handler)
    }
    return async () => {
      if (this.activePump === pump) this.activePump = undefined
      if (this.activePoller === poller) this.activePoller = undefined
      await Promise.all([poller.close(), pump?.close()])
    }
  }

  /** 探测 im:message.group_msg 是否生效（跳过 p2p 单聊）；结果缓存 5 分钟。 */
  private async probeGroupMessageScope(): Promise<boolean | undefined> {
    if (this.groupMessageScope && Date.now() - this.groupMessageScope.checkedAt < SCOPE_TTL_MS) {
      return this.groupMessageScope.full
    }
    try {
      const token = await this.auth.getToken()
      const chats = await this.client.getChats(token, { pageSize: 50 })
      const groupChat = chats.items?.find((chat) => chat.chat_type !== 'p2p')
      if (!groupChat) return undefined
      await this.client.listMessages(token, { containerId: groupChat.chat_id, pageSize: 1, sortType: 'ByCreateTimeDesc' })
      this.groupMessageScope = { full: true, checkedAt: Date.now() }
      this.logger?.info('Lark 群消息可见性：全量（im:message.group_msg 生效）')
      return true
    } catch (error) {
      if (error instanceof LarkApiError && error.code === 230027) {
        this.groupMessageScope = { full: false, checkedAt: Date.now() }
        this.logger?.info(
          'Lark 群消息可见性：仅 @机器人（im:message.group_msg 未生效或待管理员审批）——群内未 @ 机器人的消息不会被桥接；可先开通 im:message.group_at_msg:readonly 保证 @ 消息可达',
        )
        return false
      }
      this.logger?.info('Lark 群消息可见性探测失败: %s', formatError(error))
      return undefined
    }
  }

  private async handleReceive(handler: EventHandler, selfOpenId: string, data: LarkReceiveEventData): Promise<void> {
    const raw = data.message
    if (!raw?.message_id || !raw.chat_id) return
    const message: LarkMessage = {
      message_id: raw.message_id, chat_id: raw.chat_id, chat_type: raw.chat_type,
      messageType: raw.message_type, content: raw.content, create_time: raw.create_time ?? '',
      root_id: raw.root_id, parent_id: raw.parent_id, sender: data.sender ?? { sender_id: {} }, mentions: raw.mentions,
    }
    const projected = toIncomingMessage(message, selfOpenId)
    if (!projected) return
    const conversation = await this.resolveConversation(message.chat_id, raw.chat_type, larkSenderOpenId(message.sender))
    let sender = toSenderUser(message, data.sender?.sender_type === 'app' ? 'Lark 应用' : undefined)
    if (sender) {
      const avatar = await this.resolveUserAvatar(sender.id)
      if (avatar) sender = { ...sender, avatar }
    }
    await handler({ type: 'message', conversation, message: sender ? { ...projected, sender } : projected })
  }

  private async handleRecalled(handler: EventHandler, data: LarkRecalledEventData): Promise<void> {
    if (!data.message_id || !data.chat_id) return
    const conversation = await this.resolveConversation(data.chat_id, undefined, data.operator_id?.open_id)
    await handler({
      type: 'message-delete', eventId: data.event_id ?? data.message_id,
      conversation, messageIds: [data.message_id], timestamp: unixNow(),
    })
  }

  private async handleReactionEvent(handler: EventHandler, data: LarkReactionEventData, created: boolean): Promise<void> {
    const { message_id: messageId, chat_id: chatId } = data
    const emojiKey = data.reaction?.emoji_key
    const operatorId = data.operator?.operator_id?.open_id
    if (!messageId || !emojiKey || !chatId) return
    const state = await this.loadReactionState(messageId)
    const entries = state.get(emojiKey) ?? []
    if (created && operatorId) {
      entries.push({ operatorId, isBot: data.operator?.operator_type === 'app' || operatorId === this.selfId })
    } else {
      const index = operatorId ? entries.findIndex((entry) => entry.operatorId === operatorId) : -1
      if (index >= 0) entries.splice(index, 1)
      else entries.pop()
    }
    if (entries.length) state.set(emojiKey, entries)
    else state.delete(emojiKey)

    const context = buildReactionContext(state)
    if (!context) return
    await handler({
      type: 'message-reactions',
      eventId: data.event_id ?? `${messageId}:${emojiKey}:${created ? 'add' : 'del'}`,
      conversation: await this.resolveConversation(chatId, undefined, operatorId),
      target: { conversationId: chatId, messageId, targetId: messageId },
      context,
      timestamp: unixNow(),
    })
  }

  private async loadReactionState(messageId: string): Promise<ReactionState> {
    const cached = this.reactionState.get(messageId)
    if (cached) return cached
    try {
      const token = await this.auth.getToken()
      const state: ReactionState = new Map()
      await paginate(
        async (pageToken) => {
          const page = await this.client.listReactions(token, messageId, pageToken)
          return { items: page.items ?? [], nextCursor: page.has_more ? page.page_token : undefined }
        },
        (page) => {
          for (const item of page.items) {
            const key = item.reaction_type?.emoji_type
            if (!key) continue
            const isBot = item.operator?.operator_type === 'app'
            const entry: ReactionEntry = {
              operatorId: item.operator?.operator_id ?? 'unknown',
              isBot,
              ...(isBot && item.reaction_id ? { reactionId: item.reaction_id } : {}),
            }
            const entries = state.get(key)
            if (entries) entries.push(entry)
            else state.set(key, [entry])
          }
        },
      )
      this.reactionState.set(messageId, state)
      return state
    } catch (error) {
      this.logger?.warn('Lark listReactions(%s) failed: %s', messageId, formatError(error))
      return new Map()
    }
  }

  async setMessageReactions(
    _session: PlatformSession,
    target: IMMessageTarget,
    reactionKeys: readonly string[],
  ): Promise<IMReactionContext> {
    const messageId = target.targetId ?? target.messageId
    if (!messageId) throw new Error('Lark reaction target has no message id')
    const token = await this.auth.getToken()
    const state = await this.loadReactionState(messageId)
    const desired = new Map<string, string>()
    for (const emoticon of reactionKeys) {
      const key = emoticonToLarkKey(emoticon)
      if (key) desired.set(emoticon, key)
    }
    for (const [emojiKey, entries] of state) {
      const botEntries = entries.filter((entry) => entry.isBot && entry.reactionId)
      const emoticon = larkKeyToEmoticon(emojiKey)
      if (!botEntries.length || (emoticon && desired.has(emoticon))) continue
      for (const entry of botEntries) {
        await this.client.deleteReaction(token, messageId, entry.reactionId!)
        entries.splice(entries.indexOf(entry), 1)
      }
      if (!entries.length) state.delete(emojiKey)
    }
    for (const emojiKey of desired.values()) {
      const entries = state.get(emojiKey) ?? []
      if (entries.some((entry) => entry.isBot)) continue
      const added = await this.client.addReaction(token, messageId, emojiKey)
      entries.push({ operatorId: this.requireSelfId(), isBot: true, reactionId: added.reaction_id })
      state.set(emojiKey, entries)
    }
    return buildReactionContext(state) ?? EMPTY_REACTIONS
  }

  private async fetchChatBestEffort(token: string, chatId: string): Promise<LarkChat | null> {
    try {
      return await this.client.getChat(token, chatId)
    } catch (error) {
      this.logger?.warn('Lark getChat(%s) failed: %s', chatId, formatError(error))
      return null
    }
  }

  private async resolveConversation(
    chatId: string,
    chatType: 'p2p' | 'group' | undefined,
    peerOpenId?: string,
  ): Promise<IMConversation<LarkMediaLocator>> {
    const cached = this.chatCache.get(chatId)
    if (cached) return cached
    const chat = await this.fetchChatBestEffort(await this.auth.getToken(), chatId)
    const kind = chat?.chat_type === 'p2p' || (!chat && chatType === 'p2p') ? 'direct' : 'group'
    const conversation = toConversation(chat, chatId, { kind, ...(kind === 'direct' && peerOpenId ? { title: peerOpenId } : {}) })
    if (chat) this.chatCache.set(chatId, conversation)
    return conversation
  }

  async getConversation(_session: PlatformSession, conversationId: string): Promise<IMConversation<LarkMediaLocator> | null> {
    const chat = await this.client.getChat(await this.auth.getToken(), conversationId)
    if (!chat) {
      this.chatCache.delete(conversationId)
      return null
    }
    const resolved = toConversation(chat, conversationId, { kind: 'group' })
    this.chatCache.set(conversationId, resolved)
    return resolved
  }

  private async resolveUserAvatar(openId: string): Promise<IMMedia<LarkMediaLocator> | null> {
    const cached = this.userAvatarCache.get(openId)
    if (cached !== undefined) return cached
    try {
      const user = await this.client.getUser(await this.auth.getToken(), openId)
      const media = user.avatar?.avatar_240 ? avatarMedia(user.avatar.avatar_240, `${openId}-avatar`) : null
      this.userAvatarCache.set(openId, media)
      return media
    } catch (error) {
      this.logger?.warn('Lark getUser(%s) failed: %s', openId, formatError(error))
      return null
    }
  }

  async getConversationMembers(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMPageQuery = {},
  ): Promise<IMConversationMemberPage<LarkMediaLocator>> {
    const token = await this.auth.getToken()
    const chat = await this.fetchChatBestEffort(token, conversation.id)
    const response = await this.client.getChatMembers(token, conversation.id, {
      pageSize: clampLimit(query.limit, 20, 100, 1),
      pageToken: query.cursor,
    })
    const members = []
    for (const member of response.items ?? []) {
      const avatar = await this.resolveUserAvatar(member.member_id)
      const isOwner = member.member_id === chat?.owner_id
      members.push({
        user: { id: member.member_id, firstName: member.name ?? member.member_id, ...(avatar ? { avatar } : {}) },
        role: isOwner ? ('owner' as const) : ('member' as const),
        permissions: isOwner ? OWNER_PERMISSIONS : MEMBER_PERMISSIONS,
      })
    }
    let total = response.member_total
    if (this.auth.isBot && this.selfId) {
      if (!members.some((member) => member.user.id === this.selfId)) {
        members.push({ user: { id: this.selfId, firstName: this.botName ?? this.selfId }, role: 'member', permissions: MEMBER_PERMISSIONS })
      }
      total = (total ?? members.length) + 1
    }
    return { members, total, nextCursor: response.has_more ? response.page_token : undefined }
  }

  async getDialogs(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<LarkMediaLocator>> {
    const response = await this.client.getChats(await this.auth.getToken(), {
      pageSize: clampLimit(query.limit, 20, 100, 1),
      pageToken: query.cursor,
    })
    return {
      dialogs: (response.items ?? []).map((chat) => {
        const conversation = toConversation(chat, chat.chat_id, { kind: 'group' })
        this.chatCache.set(chat.chat_id, conversation)
        return { conversation, unreadCount: 0 }
      }),
      nextCursor: response.has_more ? response.page_token : undefined,
    }
  }

  async getHistory(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMHistoryQuery = {},
  ): Promise<IMHistoryPage<LarkMediaLocator>> {
    const token = await this.auth.getToken()
    if (this.auth.isBot && !await this.isDirectChat(token, conversation.id)) {
      if (await this.probeGroupMessageScope() === false) {
        throw new Error('Lark 群历史需要 im:message.group_msg 权限（当前仅 @机器人 可见）')
      }
    }
    const selfId = await this.ensureSelfId()
    const ascending = Boolean(query.after) || (query.cursor?.startsWith('asc:') ?? false)
    const response = await this.client.listMessages(token, {
      containerId: conversation.id,
      sortType: ascending ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
      pageSize: clampLimit(query.limit, 20, 50, 1),
      pageToken: query.cursor?.replace(/^asc:/, ''),
      ...(query.before && !query.cursor ? { endTime: query.before.timestamp } : {}),
      ...(query.after && !query.cursor ? { startTime: query.after.timestamp } : {}),
    })
    return {
      messages: response.items.flatMap((message) => {
        const projected = toIncomingMessage(message, selfId)
        return projected ? [projected] : []
      }),
      nextCursor: response.has_more ? `${ascending ? 'asc:' : ''}${response.page_token ?? ''}` : undefined,
    }
  }

  private async isDirectChat(token: string, chatId: string): Promise<boolean> {
    const cached = this.chatCache.get(chatId)
    if (cached) return cached.kind === 'direct'
    const chat = await this.fetchChatBestEffort(token, chatId)
    if (!chat) return false
    const resolved = toConversation(chat, chatId, { kind: 'group' })
    this.chatCache.set(chatId, resolved)
    return resolved.kind === 'direct'
  }

  async getMessage(_session: PlatformSession, conversation: IMConversationRef, messageId: string): Promise<IMMessage<LarkMediaLocator> | null> {
    const message = await this.client.getMessage(await this.auth.getToken(), messageId)
    if (!message) return null
    return toIncomingMessage({ ...message, chat_id: message.chat_id || conversation.id }, this.requireSelfId())
  }

  async sendMessage(
    _session: PlatformSession,
    conversation: IMConversationRef,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<LarkMediaLocator>> {
    const plan = buildSendPlan(content)
    if (!plan.length) throw new Error('Lark cannot send an empty message')
    const token = await this.auth.getToken()
    const selfId = await this.ensureSelfId()
    const sourceIds: string[] = []
    for (let index = 0; index < plan.length; index++) {
      const item = plan[index]!
      let msgType: string = item.kind
      let payload: string
      if (item.kind === 'text' || item.kind === 'post') {
        payload = item.content
      } else {
        const media = item.media.media
        const bytes = await readMediaSource(media.source, index, options)
        if (item.kind === 'image') {
          payload = JSON.stringify({ image_key: await this.client.uploadImage(token, bytes, options.signal) })
        } else if (item.kind === 'audio') {
          const fileKey = await this.client.uploadAudio(token, bytes, media.name ?? 'voice.opus', options.signal)
          payload = JSON.stringify({ file_key: fileKey, duration: Math.round((media.duration ?? 0) * 1000) })
        } else {
          const fileName = media.name ?? 'file'
          payload = JSON.stringify({ file_key: await this.client.uploadFile(token, bytes, fileName, options.signal), file_name: fileName })
        }
      }
      const sent = await this.client.sendMessage(token, {
        receiveId: conversation.id,
        msgType,
        content: payload,
        ...(index === 0 && content.replyToId ? { replyToMessageId: content.replyToId } : {}),
      }, options.signal)
      sourceIds.push(sent.message_id)
    }
    return {
      id: sourceIds[0]!,
      sourceIds,
      conversationId: conversation.id,
      senderId: selfId,
      content: { parts: echoParts(content) },
      timestamp: unixNow(),
      outgoing: true,
      ...(content.replyToId ? { replyToId: content.replyToId } : {}),
    }
  }

  async deleteMessages(_session: PlatformSession, _conversation: IMConversationRef, messageIds: readonly string[]): Promise<void> {
    const token = await this.auth.getToken()
    for (const messageId of new Set(messageIds)) await this.client.recallMessage(token, messageId)
  }

  async *downloadMedia(
    _session: PlatformSession,
    media: IMMedia<LarkMediaLocator>,
    options: IMDownloadOptions = {},
  ): AsyncIterable<Uint8Array> {
    const locator = media.locator
    if (!locator) throw new Error(`Lark media has no resource locator: ${media.id}`)
    let response: Response
    if (locator.url) {
      response = await this.client.downloadUrl(locator.url, options.signal)
    } else {
      const resourceType = locator.type
      if (!locator.fileKey || !locator.messageId || (resourceType !== 'image' && resourceType !== 'file')) {
        throw new Error(`Lark media has no resource locator: ${media.id}`)
      }
      response = await this.client.downloadResource(await this.auth.getToken(), locator.messageId, locator.fileKey, resourceType, options.signal)
    }
    yield* streamResponseSlice(response, options, { totalBytes: media.size })
  }
}

function buildReactionContext(state: ReactionState): IMReactionContext | null {
  const reactions: IMReactionSummary[] = []
  for (const [emojiKey, entries] of state) {
    reactions.push({
      key: larkKeyToEmoticon(emojiKey) ?? `[${emojiKey}]`,
      count: entries.length,
      selected: entries.some((entry) => entry.isBot),
      recentActors: entries.slice(-5).map((entry) => ({ userId: entry.operatorId })),
    })
  }
  return reactions.length ? { available: AVAILABLE_REACTIONS, reactions, maxSelected: 1 } : null
}

function echoParts(content: IMMessageInput): IMMessage<LarkMediaLocator>['content']['parts'] {
  return content.parts.flatMap((part): IMMessage<LarkMediaLocator>['content']['parts'] => {
    if (part.type === 'text') return [{ type: 'text', text: part.text, ...(part.entities ? { entities: part.entities } : {}) }]
    if (part.type !== 'media') return []
    const { source: _source, origin: _origin, ...rest } = part.media
    return [{ type: 'media', media: { id: rest.name ?? 'pending', ...rest } }]
  })
}
