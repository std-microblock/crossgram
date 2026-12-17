import type { Context, Logger } from 'cordis'
import { randomBytes } from 'node:crypto'
import z from 'schemastery'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { fetch as undiciFetch, ProxyAgent as UndiciProxyAgent, type RequestInit as UndiciRequestInit } from 'undici'
import {
  Client, type AnyChannel, type ClientEvents, type DMChannel, type Guild, type GuildEmoji, type GuildMember,
  type GroupDMChannel, type Message, type MessageAttachment, type MessageReaction, type NewsChannel,
  type PartialMessage, type PartialMessageReaction, Permissions, type TextChannel, type ThreadChannel, type User,
} from 'discord.js-selfbot-v13'
import {
  clampLimit, formatError, isPlainObject, mapConcurrent, normalizeHttpUrl, readMediaSource,
  resolvePlatformPluginId, SingleFlight, slicePage, streamResponseSlice, unixNow,
  type IMConversation, type IMConversationMember, type IMConversationMemberPage, type IMConversationPermissions,
  type IMConversationRef, type IMDialog, type IMDialogPage, type IMDownloadOptions, type IMEvent,
  type IMForwardMessagesOptions, type IMHistoryPage, type IMHistoryQuery, type IMMedia, type IMMessage,
  type IMMessageInput, type IMMessageTarget, type IMPageQuery, type IMPlatform, type IMReactionContext,
  type IMReactionDefinition, type IMReactionResource, type IMReactionTarget, type IMReadTarget, type IMTextEntity,
  type IMTransferOptions, type IMUser, type IMUserPage, type JsonObject, type PlatformCapabilities,
  type PlatformSession, type Unsubscribe,
} from '@mtproto-relay/bridge'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export interface DiscordMediaLocator extends JsonObject {
  url: string
  refreshable?: boolean
}

export interface Config {
  /** Discord 普通用户账号 token（非 Bot token）。 */
  token?: string
  includeBots?: boolean
  proxy?: string
  downloadChunkSize?: number
}

export const Config = z.object({
  token: z.string().role('secret').required(),
  includeBots: z.boolean().default(true),
  proxy: z.string().role('secret'),
  downloadChunkSize: z.natural().min(1).default(256 * 1024),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-discord-userbot'
export const inject = ['imPlatform']

interface ReadState {
  lastMessageId?: string
  mentionCount: number
}

type DiscordGuildChannel = TextChannel | NewsChannel | ThreadChannel
type DiscordChannel = DMChannel | GroupDMChannel | DiscordGuildChannel

interface DiscordDialogRoot {
  id: string
  primary: DiscordChannel
  lastActivityId: string
}

type EventHandler = (event: IMEvent<DiscordMediaLocator>) => void | Promise<void>
const COMMON_REACTIONS = ['👍', '👎', '❤️', '😂', '😮', '😢', '😡', '🔥', '🎉', '👏', '🤔'] as const
const SUPPORTED_GUILD_TYPES = new Set(['GUILD_TEXT', 'GUILD_NEWS', 'GUILD_PUBLIC_THREAD', 'GUILD_PRIVATE_THREAD', 'GUILD_NEWS_THREAD'])
const PAGE_OPTS = { defaultLimit: 50, maxLimit: 100, minLimit: 1 } as const
const pageLimit = (limit?: number) => clampLimit(limit, 50, 100, 1)
const DIALOG_MAPPING_CONCURRENCY = 8
const DISCORD_EPOCH_MS = 1_420_070_400_000n
const ACCESS_CODES = new Set([50_001, 50_013])
const MESSAGE_MISSING_CODES = new Set([10_003, 10_008, 50_001, 50_013])
const MEMBER_MISSING_CODES = new Set([10_007, 50_001, 50_013])
const USER_MISSING_CODES = new Set([10_013])

export interface DiscordPlatformDependencies {
  client?: Client
  fetch?: typeof globalThis.fetch
}

export function apply(ctx: Context, config: Config): void {
  const id = resolvePlatformPluginId(ctx, 'discord')
  ctx.effect(() => {
    const platform = new DiscordPlatform(config, {}, ctx.logger('platform-discord'))
    try {
      const unregister = ctx.imPlatform.register(platform, id)
      return async () => { try { await unregister() } finally { await platform.stop() } }
    } catch (error) {
      void platform.stop().catch(() => {})
      throw error
    }
  }, `platform-discord(${id})`)
}

export class DiscordPlatform implements IMPlatform<DiscordMediaLocator> {
  readonly platformKind = 'discord'
  readonly capabilities: PlatformCapabilities = {
    history: true,
    sync: { readState: { read: true, write: true, events: true } },
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 2_000, maxMedia: 10 },
    conversations: { groups: true, channels: true, subchannels: true },
    members: { list: true, administrators: true, permissions: true },
    avatars: { users: true, conversations: true },
    messageActions: {
      delete: { own: { supported: true }, others: { supported: true } },
      edit: { mode: 'native' },
      forward: { mode: 'native', preservesAuthor: true },
    },
    reactions: { read: true, write: true, events: true, actorList: true, maxSelected: 20 },
  }

  readonly client: Client
  private readonly ownsClient: boolean
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly proxyDispatcher?: UndiciProxyAgent
  private readonly includeBots: boolean
  private readonly downloadChunkSize: number
  private readonly readStates = new Map<string, ReadState>()
  private readonly handlers = new Map<string, EventHandler>()
  private readonly unsubscribers = new Set<() => void>()
  private readonly originNonces = new Map<string, ReturnType<typeof setTimeout> | undefined>()
  private readonly dialogLoads = new SingleFlight<string, IMDialogPage<DiscordMediaLocator>>()
  private readonly onRaw = (packet: { t?: string, d?: any }) => this.handleRaw(packet)
  private loginPromise?: Promise<void>
  private lastKnownUser?: User
  private stopped = false

  constructor(
    private readonly config: Config,
    dependencies: DiscordPlatformDependencies = {},
    private readonly logger?: Logger,
  ) {
    const proxy = config.proxy?.trim() ? normalizeHttpUrl(config.proxy, 'Discord proxy') : undefined
    this.ownsClient = !dependencies.client
    this.client = dependencies.client ?? new Client({
      allowedMentions: { parse: [], repliedUser: false },
      failIfNotExists: false,
      ...(proxy ? { http: { agent: { uri: proxy } }, ws: { agent: createWebSocketProxyAgent(proxy) } } : {}),
    })
    if (dependencies.fetch) {
      this.fetchImpl = dependencies.fetch
    } else if (proxy) {
      this.proxyDispatcher = new UndiciProxyAgent(proxy)
      this.fetchImpl = ((input, init) => undiciFetch(input as string | URL, {
        ...(init as UndiciRequestInit),
        dispatcher: this.proxyDispatcher,
      }) as unknown as Promise<Response>) as typeof globalThis.fetch
    } else {
      this.fetchImpl = globalThis.fetch
    }
    this.includeBots = config.includeBots ?? true
    this.downloadChunkSize = config.downloadChunkSize ?? 256 * 1024
    this.client.on('raw', this.onRaw)
  }

  async getAccount() {
    await this.ensureReady()
    return { credentials: {}, user: mapUser(this.selfUser()) }
  }

  async subscribe(session: PlatformSession, handler: EventHandler): Promise<Unsubscribe> {
    await this.ensureReady()
    if (this.stopped) throw new Error('Discord platform has stopped')
    this.handlers.set(session.platformSessionId, handler)

    const onMessageUpdate = async (_old: Message | PartialMessage, updated: Message | PartialMessage) => {
      const message = updated.partial
        ? await this.fallBack(`partial message fetch (${updated.id})`, () => updated.fetch(), null, MESSAGE_MISSING_CODES)
        : updated
      if (!this.shouldExposeMessage(message)) return
      this.dispatch(handler, {
        type: 'message-edit',
        eventId: `discord:edit:${message.channelId}:${message.id}:${message.editedTimestamp ?? Date.now()}`,
        message: this.mapMessage(message), conversation: this.mapConversation(message.channel),
      })
    }
    const emitDelete = (channelId: string, eventId: string, messageIds: string[]) => {
      const channel = this.resolveChannel(channelId)
      if (!channel) return
      this.dispatch(handler, {
        type: 'message-delete', eventId, conversation: this.mapConversation(channel), messageIds, timestamp: unixNow(),
      })
    }
    const onReaction = (action: 'add' | 'remove') => async (reaction: MessageReaction | PartialMessageReaction) => {
      const raw = reaction.message
      const message = raw.partial
        ? await this.fallBack(`reaction message fetch (${raw.id})`, () => raw.fetch(), null, MESSAGE_MISSING_CODES)
        : raw
      if (!this.shouldExposeMessage(message)) return
      const conversation = this.mapConversation(message.channel)
      this.dispatch(handler, {
        type: 'message-reactions',
        eventId: `discord:reaction-${action}:${message.channelId}:${message.id}:${reactionKey(reaction)}:${Date.now()}`,
        conversation,
        target: { conversationId: conversation.id, messageId: message.id, targetId: message.id },
        context: await this.mapReactionContext(message),
        timestamp: unixNow(),
      })
    }
    const onConversation = (channel: AnyChannel) => {
      if (isSupportedChannel(channel) && isVisibleChannel(channel, this.selfUser())) {
        this.dispatch(handler, { type: 'conversation', conversation: this.mapConversation(channel) })
      }
    }
    const bind = <K extends keyof ClientEvents>(event: K, fn: (...args: ClientEvents[K]) => void) => {
      this.client.on(event, fn)
      return () => { this.client.off(event, fn) }
    }
    const offs = [
      bind('messageCreate', (message) => {
        if (!this.shouldExposeMessage(message)) return
        if (typeof message.nonce === 'string' && this.originNonces.has(message.nonce)) return
        this.dispatch(handler, { type: 'message', message: this.mapMessage(message), conversation: this.mapConversation(message.channel) })
      }),
      bind('messageUpdate', onMessageUpdate),
      bind('messageDelete', (m) => emitDelete(m.channelId, `discord:delete:${m.channelId}:${m.id}`, [m.id])),
      bind('messageDeleteBulk', (messages) => {
        const first = messages.first()
        if (!first) return
        const ids = [...messages.keys()]
        emitDelete(first.channelId, `discord:delete-bulk:${first.channelId}:${ids.slice().sort().join(',')}`, ids)
      }),
      bind('messageReactionAdd', onReaction('add')),
      bind('messageReactionRemove', onReaction('remove')),
      bind('channelCreate', onConversation),
      bind('channelUpdate', (_old, updated) => onConversation(updated)),
      bind('threadCreate', onConversation),
      bind('threadUpdate', (_old, updated) => onConversation(updated)),
    ]
    const dispose = () => {
      if (!this.unsubscribers.delete(dispose)) return
      this.handlers.delete(session.platformSessionId)
      for (const off of offs) off()
    }
    this.unsubscribers.add(dispose)
    return dispose
  }

  getDialogs(session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<DiscordMediaLocator>> {
    const key = JSON.stringify([session.platformSessionId, query.cursor ?? null, query.afterId ?? null, pageLimit(query.limit)])
    return this.dialogLoads.run(key, async () => {
      await this.ensureReady()
      const self = this.selfUser()
      const channels = [...this.client.channels.cache.values()]
        .filter((channel): channel is DiscordChannel => isSupportedChannel(channel) && isVisibleChannel(channel, self))
        .sort(compareChannels)
      return this.pageDialogs(
        dialogRoots(channels), (root) => root.id, query, (root) => this.mapDialog(root.primary, !isGuildChannel(root.primary), false),
      )
    })
  }

  async getSubdialogs(_session: PlatformSession, parent: IMConversationRef, query: IMPageQuery = {}): Promise<IMDialogPage<DiscordMediaLocator>> {
    await this.ensureReady()
    const guildId = parseGuildConversationId(parent.id)
    const guild = guildId ? this.client.guilds.cache.get(guildId) : undefined
    if (!guild) return { dialogs: [], total: 0 }
    const channels = visibleGuildDirectoryChannels(guild, this.selfUser()).sort(compareChannels)
    const root = selectGuildRoot(channels)
    const children = root ? channels.filter((channel) => channel.id !== root.id) : channels
    return this.pageDialogs(children, (channel) => channel.id, query, (channel) => this.mapDialog(channel, false))
  }

  private async pageDialogs<T>(
    items: readonly T[],
    getId: (item: T) => string,
    query: IMPageQuery,
    map: (item: T) => Promise<IMDialog<DiscordMediaLocator>>,
  ): Promise<IMDialogPage<DiscordMediaLocator>> {
    const page = slicePage(items, getId, query, PAGE_OPTS)
    return { dialogs: await mapConcurrent(page.items, DIALOG_MAPPING_CONCURRENCY, map), total: page.total, nextCursor: page.nextCursor }
  }

  async getContacts(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMUserPage<DiscordMediaLocator>> {
    await this.ensureReady()
    await this.fallBack('relationships fetch', () => this.client.relationships.fetch(), undefined, ACCESS_CODES)
    const users = [...this.client.relationships.friendCache.values()]
      .filter((user): user is User => Boolean(user))
      .sort((left, right) => compareSnowflakes(left.id, right.id))
    const page = slicePage(users, (user) => user.id, query, PAGE_OPTS)
    return { users: page.items.map((user) => mapUser(user)), nextCursor: page.nextCursor }
  }

  async getHistory(_session: PlatformSession, conversation: IMConversationRef, query: IMHistoryQuery = {}): Promise<IMHistoryPage<DiscordMediaLocator>> {
    const channel = await this.readyChannel(conversation.id)
    if (isSyntheticTopicMessageId(query.before?.id ?? query.cursor)) return { messages: [] }
    const limit = pageLimit(query.limit)
    const messages = await channel.messages.fetch({
      limit,
      before: query.before?.id ?? (!query.after ? query.cursor : undefined),
      after: isSyntheticTopicMessageId(query.after?.id) ? undefined : query.after?.id,
    })
    const ordered = [...messages.values()].filter(isUsableMessage).sort((left, right) => compareSnowflakes(right.id, left.id))
    const mapped = ordered.filter((m) => this.shouldExposeMessage(m)).map((m) => this.mapMessage(m))
    return {
      messages: mapped.length || !isGuildChannel(channel) ? mapped : [this.topicPlaceholder(channel)],
      nextCursor: messages.size >= limit ? ordered.at(-1)?.id : undefined,
    }
  }

  async getMessage(_session: PlatformSession, conversation: IMConversationRef, messageId: string): Promise<IMMessage<DiscordMediaLocator> | null> {
    const channel = await this.readyChannel(conversation.id)
    if (isGuildChannel(channel) && messageId === syntheticTopicMessageId(channel.id)) return this.topicPlaceholder(channel)
    const message = await this.fallBack(
      `message fetch (${channel.id}/${messageId})`, () => channel.messages.fetch(messageId), null, MESSAGE_MISSING_CODES,
    )
    return this.shouldExposeMessage(message) ? this.mapMessage(message) : null
  }

  async getUser(_session: PlatformSession, userId: string): Promise<IMUser<DiscordMediaLocator> | null> {
    await this.ensureReady()
    const user = await this.fallBack(`user fetch (${userId})`, () => this.client.users.fetch(userId), null, USER_MISSING_CODES)
    return user ? mapUser(user) : null
  }

  async getConversationMembers(_session: PlatformSession, conversation: IMConversationRef, query: IMPageQuery = {}): Promise<IMConversationMemberPage<DiscordMediaLocator>> {
    const members = await this.channelMembers(await this.readyChannel(conversation.id))
    const page = slicePage(members, (member) => member.user.id, query, PAGE_OPTS)
    return { members: page.items, total: page.total, nextCursor: page.nextCursor }
  }

  async getConversationMember(_session: PlatformSession, conversation: IMConversationRef, userId: string): Promise<IMConversationMember<DiscordMediaLocator> | null> {
    const channel = await this.readyChannel(conversation.id)
    if (!isGuildChannel(channel)) {
      const user = channel.type === 'DM'
        ? [channel.recipient, this.selfUser()].find((item) => item.id === userId)
        : channel.recipients.get(userId)
      return user ? mapPrivateMember(channel, user) : null
    }
    const member = await this.fallBack(
      `member fetch (${channel.guild.id}/${userId})`, () => channel.guild.members.fetch(userId), null, MEMBER_MISSING_CODES,
    )
    return member ? mapGuildMember(channel, member) : null
  }

  async sendMessage(_session: PlatformSession, conversation: IMConversationRef, content: IMMessageInput, options: IMTransferOptions = {}): Promise<IMMessage<DiscordMediaLocator>> {
    const channel = await this.readyChannel(conversation.id)
    const payload = await createPayload(content, options)
    const nonce = randomBytes(12).toString('hex')
    this.originNonces.set(nonce, undefined)
    try {
      return this.mapMessage(await channel.send({ ...payload, nonce }))
    } finally {
      if (this.stopped) {
        this.originNonces.delete(nonce)
      } else {
        const timer = setTimeout(() => this.originNonces.delete(nonce), 120_000)
        timer.unref()
        this.originNonces.set(nonce, timer)
      }
    }
  }

  async editMessage(_session: PlatformSession, target: IMMessageTarget, content: IMMessageInput, options: IMTransferOptions = {}): Promise<IMMessage<DiscordMediaLocator>> {
    const message = await (await this.readyChannel(target.conversationId)).messages.fetch(target.targetId)
    return this.mapMessage(await message.edit({ ...await createPayload(content, options), attachments: [] }))
  }

  async deleteMessages(_session: PlatformSession, conversation: IMConversationRef, messageIds: readonly string[]): Promise<void> {
    const channel = await this.readyChannel(conversation.id)
    for (const id of messageIds) await channel.messages.delete(id)
  }

  async forwardMessages(
    session: PlatformSession,
    from: IMConversationRef,
    messageIds: readonly string[],
    to: IMConversationRef,
    options: IMForwardMessagesOptions = {},
  ): Promise<IMMessage<DiscordMediaLocator>[]> {
    const source = await this.readyChannel(from.id)
    const target = await this.readyChannel(to.id)
    const output: IMMessage<DiscordMediaLocator>[] = []
    for (const [index, id] of messageIds.entries()) {
      if (!options.dropAuthor && !options.replyToId) {
        output.push(this.mapMessage(await (await source.messages.fetch(id)).forward(target)))
        continue
      }
      const mapped = (options.sourceMessages?.[index] as IMMessage<DiscordMediaLocator> | undefined)
        ?? this.mapMessage(await source.messages.fetch(id))
      const parts = mapped.content.parts.flatMap((part): IMMessageInput['parts'] => {
        if (part.type === 'text') return [{ ...part }]
        if (part.type !== 'media' || !part.media.locator) return []
        const { id: _id, locator: _locator, ...rest } = part.media
        return [{
          type: 'media' as const,
          media: { ...rest, source: { size: rest.size, stream: ({ signal } = {}) => this.downloadMedia(session, part.media, { signal }) } },
        }]
      })
      output.push(await this.sendMessage(session, to, { parts, replyToId: options.replyToId }))
    }
    return output
  }

  async markRead(_session: PlatformSession, target: IMReadTarget): Promise<void> {
    const channel = await this.readyChannel(target.conversationId)
    await (await channel.messages.fetch(target.messageId)).markRead()
    this.readStates.set(channel.id, { lastMessageId: target.messageId, mentionCount: 0 })
  }

  async getAvailableReactions(_session: PlatformSession, target: IMReactionTarget): Promise<IMReactionContext> {
    return { available: reactionDefinitions(await this.readyChannel(target.conversationId)), reactions: [], maxSelected: 20 }
  }

  async getMessageReactions(_session: PlatformSession, target: IMMessageTarget): Promise<IMReactionContext> {
    const message = await (await this.readyChannel(target.conversationId)).messages.fetch(target.targetId)
    return this.mapReactionContext(message)
  }

  async setMessageReactions(_session: PlatformSession, target: IMMessageTarget, reactionKeys: readonly string[]): Promise<IMReactionContext> {
    const channel = await this.readyChannel(target.conversationId)
    const message = await channel.messages.fetch(target.targetId)
    const requested = new Set(reactionKeys)
    const selected = new Set<string>()
    for (const reaction of message.reactions.cache.values()) {
      if (!reaction.me) continue
      const key = reactionKey(reaction)
      if (requested.has(key)) selected.add(key)
      else await reaction.users.remove(this.selfUser())
    }
    for (const key of requested) if (!selected.has(key)) await message.react(reactionIdentifier(key, channel))
    return this.mapReactionContext(await message.fetch())
  }

  async *downloadMedia(_session: PlatformSession, media: IMMedia<DiscordMediaLocator>, options: IMDownloadOptions = {}): AsyncIterable<Uint8Array> {
    if (!media.locator?.url) throw new Error(`Discord media ${media.id} has no URL`)
    let url = media.locator.url
    if (media.locator.refreshable) {
      const refreshed = await this.fallBack(`attachment URL refresh (${media.id})`, () => this.client.refreshAttachmentURL(url), [])
      url = refreshed[0]?.refreshed ?? url
    }
    yield* this.downloadUrl(url, options)
  }

  async *downloadReactionResource(_session: PlatformSession, resource: IMReactionResource, options: IMDownloadOptions = {}): AsyncIterable<Uint8Array> {
    if (!isPlainObject(resource.locator) || typeof resource.locator.url !== 'string') {
      throw new Error('Discord reaction resource has no URL')
    }
    yield* this.downloadUrl(resource.locator.url, options)
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.client.off('raw', this.onRaw)
    for (const dispose of [...this.unsubscribers]) dispose()
    this.handlers.clear()
    for (const timer of this.originNonces.values()) if (timer) clearTimeout(timer)
    this.originNonces.clear()
    if (this.ownsClient) this.client.destroy()
    await this.proxyDispatcher?.close()
  }

  private async ensureReady(): Promise<void> {
    if (this.stopped) throw new Error('Discord platform has stopped')
    if (this.client.isReady() && this.client.user) {
      this.lastKnownUser = this.client.user
      return
    }
    if (!this.config.token) throw new Error('Discord user token is required')
    const pending = this.loginPromise ??= this.client.login(this.config.token).then(() => undefined)
    try {
      await pending
    } finally {
      if (this.loginPromise === pending) this.loginPromise = undefined
    }
    if (!this.client.user) throw new Error('Discord login completed without a ready user')
    this.lastKnownUser = this.client.user
  }

  private selfUser(): User {
    if (this.client.user) this.lastKnownUser = this.client.user
    if (!this.lastKnownUser) throw new Error('Discord current user is unavailable')
    return this.lastKnownUser
  }

  private async fallBack<T>(
    label: string,
    run: () => T | PromiseLike<T>,
    fallback: T,
    expectedCodes?: ReadonlySet<number>,
  ): Promise<T> {
    try {
      return await run()
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      if (typeof code === 'number' && expectedCodes?.has(code)) {
        this.logger?.debug('Discord %s skipped (code %d): %s', label, code, formatError(error))
      } else {
        this.logger?.warn('Discord %s failed: %s', label, formatError(error))
      }
      return fallback
    }
  }

  private handleRaw(packet: { t?: string, d?: any }): void {
    if (packet.t === 'READY') {
      const entries = Array.isArray(packet.d?.read_state?.entries)
        ? packet.d.read_state.entries
        : Array.isArray(packet.d?.read_state) ? packet.d.read_state : []
      for (const entry of entries) this.updateReadState(entry.id ?? entry.channel_id, entry)
      return
    }
    if (packet.t !== 'MESSAGE_ACK') return
    const { channel_id: channelId, message_id: messageId } = packet.d ?? {}
    if (typeof channelId !== 'string' || typeof messageId !== 'string') return
    this.updateReadState(channelId, packet.d)
    const channel = this.resolveChannel(channelId)
    const conversationId = channel ? this.mapConversation(channel).id : channelId
    for (const handler of this.handlers.values()) {
      this.dispatch(handler, { type: 'read', conversationId, upToMessageId: messageId })
    }
  }

  private updateReadState(channelId: unknown, input: any): void {
    if (typeof channelId !== 'string') return
    const lastMessageId = input.last_message_id ?? input.message_id
    this.readStates.set(channelId, {
      lastMessageId: typeof lastMessageId === 'string' ? lastMessageId : undefined,
      mentionCount: typeof input.mention_count === 'number' ? input.mention_count : 0,
    })
  }

  private dispatch(handler: EventHandler, event: IMEvent<DiscordMediaLocator>): void {
    Promise.resolve().then(() => handler(event)).catch((error) => {
      this.logger?.warn('Discord event handler failed: %s', formatError(error, true))
    })
  }

  private resolveChannel(id: string): DiscordChannel | undefined {
    const channel = this.client.channels.cache.get(id)
    if (channel && isSupportedChannel(channel)) return channel
    const guildId = parseGuildConversationId(id)
    const guild = guildId ? this.client.guilds.cache.get(guildId) : undefined
    return guild ? selectGuildRoot(visibleGuildChannels(guild, this.selfUser())) : undefined
  }

  private async readyChannel(id: string): Promise<DiscordChannel> {
    await this.ensureReady()
    const cached = this.resolveChannel(id)
    if (cached) return cached
    const fetched = await this.client.channels.fetch(id)
    if (!fetched || !isSupportedChannel(fetched)) throw new Error(`Discord text channel not found: ${id}`)
    return fetched
  }

  private shouldExposeMessage(
    message: Message | PartialMessage | null | undefined,
  ): message is Message & { channel: DiscordChannel } {
    return isUsableMessage(message)
      && isSupportedChannel(message.channel)
      && isVisibleChannel(message.channel, this.selfUser())
      && (this.includeBots || !message.author.bot)
  }

  private async fetchUsableMessage(channel: DiscordChannel, id: string | undefined, allowFetch: boolean): Promise<Message | undefined> {
    if (!id) return
    const cached = channel.messages.cache.get(id)
    if (isUsableMessage(cached)) return cached
    if (!allowFetch) return
    const fetched = await this.fallBack(
      `message fetch (${channel.id}/${id})`, () => channel.messages.fetch(id), undefined, MESSAGE_MISSING_CODES,
    )
    return isUsableMessage(fetched) ? fetched : undefined
  }

  private async mapDialog(
    channel: DiscordChannel,
    fetchMessages = true,
    includeTopicPlaceholder = !fetchMessages,
  ): Promise<IMDialog<DiscordMediaLocator>> {
    const state = this.readStates.get(channel.id)
    const lastId = channel.lastMessageId ?? undefined
    const readId = state?.lastMessageId
    const unread = Boolean(lastId && readId && compareSnowflakes(lastId, readId) > 0)
    let messages: Message[] = []
    if (unread && readId) {
      const source = fetchMessages
        ? await this.fallBack(`unread messages fetch (${channel.id})`, () => channel.messages.fetch({ after: readId, limit: 100 }), null, MESSAGE_MISSING_CODES)
        : channel.messages.cache
      if (source) {
        messages = [...source.values()].filter(isUsableMessage)
          .filter((message) => fetchMessages || compareSnowflakes(message.id, readId) > 0)
          .sort((a, b) => compareSnowflakes(b.id, a.id))
      }
    }
    const lastMessage = messages[0] ?? await this.fetchUsableMessage(channel, lastId, fetchMessages)
    const readMessage = await this.fetchUsableMessage(channel, readId, fetchMessages)
    const selfId = this.selfUser().id
    return {
      conversation: this.mapConversation(channel),
      unreadCount: unread ? Math.max(1, messages.filter((item) => item.author.id !== selfId).length) : 0,
      lastMessage: includeTopicPlaceholder && isGuildChannel(channel)
        ? this.topicPlaceholder(channel)
        : this.shouldExposeMessage(lastMessage) ? this.mapMessage(lastMessage) : undefined,
      readInboxMaxMessage: fetchMessages && this.shouldExposeMessage(readMessage)
        ? this.mapMessage(readMessage)
        : undefined,
    }
  }

  private mapConversation(channel: DiscordChannel): IMConversation<DiscordMediaLocator> {
    if (channel.type === 'DM') {
      return {
        id: channel.id, kind: 'direct', title: channel.recipient.displayName,
        avatar: avatarMedia(channel.recipient), metadata: { discordChannelType: channel.type },
      }
    }
    const self = this.selfUser()
    if (channel.type === 'GROUP_DM') {
      const icon = channel.iconURL({ format: 'png', size: 256 })
      const names = [...channel.recipients.values()].filter((u) => u.id !== self.id).map((u) => u.displayName).join(', ')
      return {
        id: channel.id, kind: 'group', title: channel.name ?? (names || 'Group DM'),
        avatar: icon ? urlMedia(`discord:gdm:${channel.id}`, icon, 'image', 'group.png', 'image/png') : undefined,
        metadata: { discordChannelType: channel.type, participantsCount: channel.recipients.size },
      }
    }
    const { guild } = channel
    const root = selectGuildRoot(visibleGuildChannels(guild, self))
    const isRoot = root?.id === channel.id
    const icon = guild.iconURL({ format: 'png', size: 256 })
    return {
      id: isRoot ? guildConversationId(guild.id) : channel.id,
      kind: 'channel', title: isRoot ? guild.name : channelTopicTitle(channel),
      parentId: isRoot || !root ? undefined : guildConversationId(guild.id),
      spaceId: guild.id,
      avatar: icon ? urlMedia(`discord:guild:${guild.id}`, icon, 'image', 'guild.png', 'image/png') : undefined,
      metadata: {
        discordChannelType: channel.type, discordGuildId: guild.id, discordGuildName: guild.name,
        ...(isRoot ? {
          discordGuildRoot: true, discordRootChannelId: channel.id, discordRootChannelName: channel.name,
          participantsCount: guild.memberCount,
          hasSubchannels: visibleGuildDirectoryChannels(guild, self).some((item) => item.id !== channel.id),
        } : {}),
        ...(channel.isThread() && channel.memberCount !== null ? { participantsCount: channel.memberCount } : {}),
      },
    }
  }

  private topicPlaceholder(channel: DiscordGuildChannel): IMMessage<DiscordMediaLocator> {
    const conversation = this.mapConversation(channel)
    const self = this.selfUser()
    return {
      id: syntheticTopicMessageId(channel.id), conversationId: conversation.id,
      senderId: self.id, sender: mapUser(self),
      content: { parts: [], serviceAction: { type: 'custom', text: conversation.title } },
      timestamp: Math.max(discordTimestamp(channel.id, channel.createdTimestamp), unixNow() - 365 * 24 * 60 * 60),
      nativeOrderKey: discordOrderKey(channel.id), outgoing: true,
      metadata: { discordSyntheticTopicRoot: true },
    }
  }

  private mapMessage(message: Message): IMMessage<DiscordMediaLocator> {
    const parts: IMMessage<DiscordMediaLocator>['content']['parts'] = []
    const text = mapDiscordText(message, (channel) => this.mapConversation(channel))
    if (text.text) parts.push({ type: 'text', text: text.text, entities: text.entities.length ? text.entities : undefined })
    for (const attachment of message.attachments.values()) parts.push({ type: 'media', media: mapAttachment(attachment) })
    for (const sticker of message.stickers.values()) {
      const [mimeType, ext] = sticker.format === 'LOTTIE' ? ['application/json', 'json']
        : sticker.format === 'GIF' ? ['image/gif', 'gif'] : ['image/png', 'png']
      parts.push({
        type: 'media',
        media: urlMedia(
          `discord:sticker:${sticker.id}`, sticker.url, mimeType.startsWith('image/') ? 'image' : 'file',
          `${sticker.name}.${ext}`, mimeType,
        ),
      })
    }
    if (!parts.length && message.embeds.length) {
      const summary = message.embeds.flatMap((embed) => [embed.title, embed.description, embed.url]).filter(Boolean).join('\n')
      if (summary) parts.push({ type: 'text', text: summary })
    }
    return {
      id: message.id, conversationId: this.mapConversation(message.channel as DiscordChannel).id,
      senderId: message.author.id, sender: mapUser(message.author, message.member?.displayName),
      content: {
        parts,
        serviceAction: message.system ? { type: 'custom', text: message.cleanContent || message.type } : undefined,
      },
      timestamp: discordTimestamp(message.id, message.createdTimestamp),
      nativeOrderKey: discordOrderKey(message.id),
      outgoing: message.author.id === this.selfUser().id,
      replyToId: message.reference?.messageId,
      reactionContext: mapCachedReactionContext(message),
      metadata: {
        discordMessageType: message.type,
        ...(message.editedTimestamp ? { discordEditedTimestamp: message.editedTimestamp } : {}),
      },
    }
  }

  private async channelMembers(channel: DiscordChannel): Promise<IMConversationMember<DiscordMediaLocator>[]> {
    if (channel.type === 'DM') {
      return [mapPrivateMember(channel, this.selfUser()), mapPrivateMember(channel, channel.recipient)]
    }
    if (channel.type === 'GROUP_DM') {
      return [...channel.recipients.values()].map((user) => mapPrivateMember(channel, user))
    }
    if (channel.isThread() && channel.isPrivate()) {
      const threadMembers = await this.fallBack(`thread members fetch (${channel.id})`, () => channel.members.fetch({ withMember: true }), null, ACCESS_CODES)
      if (threadMembers) {
        return [...threadMembers.values()]
          .flatMap((member) => member.guildMember ? [mapGuildMember(channel, member.guildMember)] : [])
          .sort((a, b) => compareSnowflakes(a.user.id, b.user.id))
      }
    }
    await this.fallBack(`guild members fetch (${channel.guild.id})`, () => channel.guild.members.fetch({ limit: 1_000 }), undefined, ACCESS_CODES)
    return [...channel.guild.members.cache.values()]
      .filter((member) => Boolean(channel.permissionsFor(member)?.has('VIEW_CHANNEL')))
      .map((member) => mapGuildMember(channel, member))
      .sort((a, b) => compareSnowflakes(a.user.id, b.user.id))
  }

  private async mapReactionContext(message: Message): Promise<IMReactionContext> {
    const actors = new Map<string, Array<{ userId: string }>>()
    for (const reaction of message.reactions.cache.values()) {
      const key = reactionKey(reaction)
      const users = await this.fallBack(
        `reaction users fetch (${message.id}/${key})`, () => reaction.users.fetch({ limit: Math.min(reaction.count, 100) }),
        reaction.users.cache, MESSAGE_MISSING_CODES,
      )
      actors.set(key, [...users.values()].slice(0, 100).map((user) => ({ userId: user.id })))
    }
    return buildReactionContext(message, actors)
  }

  private async *downloadUrl(url: string, options: IMDownloadOptions): AsyncIterable<Uint8Array> {
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit))
    if (limit === 0) return
    const headers: Record<string, string> = {}
    if (offset || limit !== undefined) headers.Range = `bytes=${offset}-${limit === undefined ? '' : offset + limit - 1}`
    const response = await this.fetchImpl(url, { headers, signal: options.signal })
    if (!response.ok) throw new Error(`Discord CDN download failed: HTTP ${response.status}`)
    yield* streamResponseSlice(response, options, { chunkSize: this.downloadChunkSize })
  }
}

function createWebSocketProxyAgent(proxy: string) {
  const agent = new HttpsProxyAgent(proxy)
  // `discord.js-selfbot-v13` 在把对象作为 Node Agent 传给 `ws` 前会校验这两个兼容字段。
  return Object.assign(agent, { httpAgent: agent, httpsAgent: agent })
}

const isSupportedChannel = (channel: AnyChannel): channel is DiscordChannel =>
  channel.type === 'DM' || channel.type === 'GROUP_DM' || SUPPORTED_GUILD_TYPES.has(channel.type)

const isGuildChannel = (channel: DiscordChannel): channel is DiscordGuildChannel =>
  channel.type !== 'DM' && channel.type !== 'GROUP_DM'

const isVisibleChannel = (channel: DiscordChannel, self: User): boolean =>
  !isGuildChannel(channel) || (channel.viewable && Boolean(channel.permissionsFor(self)?.has('READ_MESSAGE_HISTORY')))

const visibleGuildChannels = (guild: Guild, self: User): DiscordGuildChannel[] =>
  [...guild.channels.cache.values()]
    .filter((channel): channel is DiscordGuildChannel => isSupportedChannel(channel) && isGuildChannel(channel) && isVisibleChannel(channel, self))

const visibleGuildDirectoryChannels = (guild: Guild, self: User): Array<TextChannel | NewsChannel> =>
  visibleGuildChannels(guild, self).filter((channel): channel is TextChannel | NewsChannel => !channel.isThread())

function isUsableMessage(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false
  const message = value as { id?: unknown, author?: { id?: unknown } | null, channel?: unknown }
  return typeof message.id === 'string' && typeof message.author?.id === 'string' && Boolean(message.channel)
}

/** 当 `discord.js` 缓存消息缺少时间戳时，从 snowflake 恢复秒级时间戳。 */
function discordTimestamp(id: string, timestampMs: number): number {
  const timestamp = Math.trunc(timestampMs / 1_000)
  if (Number.isSafeInteger(timestamp)) return timestamp
  if (!/^\d+$/.test(id)) throw new RangeError(`Discord object has no valid timestamp: ${id}`)
  const snowflakeTimestamp = Number(((BigInt(id) >> 22n) + DISCORD_EPOCH_MS) / 1_000n)
  if (!Number.isSafeInteger(snowflakeTimestamp)) {
    throw new RangeError(`Discord snowflake timestamp is outside the safe integer range: ${id}`)
  }
  return snowflakeTimestamp
}

function discordOrderKey(id: string): string {
  if (!/^\d{1,20}$/.test(id)) throw new RangeError(`Invalid Discord snowflake: ${id}`)
  return id.padStart(20, '0')
}

function dialogRoots(channels: DiscordChannel[]): DiscordDialogRoot[] {
  const roots: DiscordDialogRoot[] = []
  const guildChannels = new Map<string, DiscordGuildChannel[]>()
  for (const channel of channels) {
    if (!isGuildChannel(channel)) {
      roots.push({ id: channel.id, primary: channel, lastActivityId: channel.lastMessageId ?? channel.id })
      continue
    }
    const grouped = guildChannels.get(channel.guild.id) ?? []
    grouped.push(channel)
    guildChannels.set(channel.guild.id, grouped)
  }
  for (const grouped of guildChannels.values()) {
    const primary = selectGuildRoot(grouped)
    if (!primary) continue
    roots.push({
      id: guildConversationId(primary.guild.id),
      primary,
      lastActivityId: grouped.reduce((latest, channel) => {
        const candidate = channel.lastMessageId ?? channel.id
        return compareSnowflakes(candidate, latest) > 0 ? candidate : latest
      }, primary.lastMessageId ?? primary.id),
    })
  }
  return roots.sort((left, right) =>
    compareSnowflakes(right.lastActivityId, left.lastActivityId)
    || compareSnowflakes(right.id.replace(/^discord:guild:/, ''), left.id.replace(/^discord:guild:/, '')),
  )
}

function selectGuildRoot(channels: DiscordChannel[]): DiscordGuildChannel | undefined {
  const guildChannels = channels.filter(isGuildChannel)
  if (!guildChannels.length) return
  const regular = guildChannels.filter((channel): channel is TextChannel | NewsChannel => !channel.isThread())
  const system = regular.find((channel) => channel.id === guildChannels[0]!.guild.systemChannelId)
  if (system) return system
  const byPosition = (left: DiscordGuildChannel, right: DiscordGuildChannel) =>
    (left.isThread() ? Number.MAX_SAFE_INTEGER : left.rawPosition)
    - (right.isThread() ? Number.MAX_SAFE_INTEGER : right.rawPosition)
    || compareSnowflakes(left.id, right.id)
  return regular.filter((channel) => channel.name.toLowerCase() === 'general').sort(byPosition)[0]
    ?? (regular.length ? regular : guildChannels).slice().sort(byPosition)[0]
}

const guildConversationId = (guildId: string) => `discord:guild:${guildId}`
const parseGuildConversationId = (id: string) => /^discord:guild:(\d+)$/.exec(id)?.[1]
const syntheticTopicMessageId = (channelId: string) => `discord:topic:${channelId}`
const isSyntheticTopicMessageId = (id?: string) => Boolean(id && /^discord:topic:\d+$/.test(id))

const channelTopicTitle = (channel: DiscordGuildChannel): string =>
  (channel.isThread() ? [channel.parent?.parent?.name, channel.parent?.name, channel.name] : [channel.parent?.name, channel.name])
    .filter(Boolean).join(' / ')

function mapUser(user: User, displayName?: string): IMUser<DiscordMediaLocator> {
  return {
    id: user.id,
    firstName: displayName ?? user.globalName ?? user.displayName ?? user.username,
    username: user.username,
    avatar: avatarMedia(user),
    metadata: {
      discordUsername: user.username,
      ...(user.globalName ? { discordGlobalName: user.globalName } : {}),
      ...(user.discriminator && user.discriminator !== '0' ? { discordDiscriminator: user.discriminator } : {}),
      ...(user.bot ? { discordBot: true } : {}),
    },
  }
}

const avatarMedia = (user: User) => urlMedia(
  `discord:avatar:${user.id}:${user.avatar ?? 'default'}`,
  user.displayAvatarURL({ format: 'png', size: 256 }), 'image', 'avatar.png', 'image/png',
)

const urlMedia = (
  id: string, url: string, kind: 'image' | 'file', name?: string, mimeType?: string,
): IMMedia<DiscordMediaLocator> => ({ id, kind, name, mimeType, locator: { url } })

function mapAttachment(attachment: MessageAttachment): IMMedia<DiscordMediaLocator> {
  const mimeType = attachment.contentType ?? undefined
  return {
    id: `discord:attachment:${attachment.id}`, kind: mimeType?.startsWith('image/') ? 'image' : 'file',
    name: attachment.name ?? undefined, mimeType, size: attachment.size,
    width: attachment.width ?? undefined, height: attachment.height ?? undefined,
    duration: attachment.duration ?? undefined, locator: { url: attachment.url, refreshable: true },
  }
}

function mapDiscordText(
  message: Message,
  toConversation: (channel: DiscordChannel) => IMConversation<DiscordMediaLocator>,
): { text: string, entities: IMTextEntity[] } {
  const entities: IMTextEntity[] = []
  const source = message.content
  let text = ''
  let cursor = 0
  for (const match of source.matchAll(/<(@!?|#|a?:)(\d+)>|<(a?):([\w~]+):(\d+)>/g)) {
    const index = match.index ?? 0
    text += source.slice(cursor, index)
    const offset = text.length
    if (match[1]?.startsWith('@')) {
      const id = match[2]!
      const user = message.mentions.users.get(id)
      const label = `@${message.mentions.members?.get(id)?.displayName ?? user?.displayName ?? user?.username ?? id}`
      text += label
      entities.push({ type: 'mention', offset, length: label.length, userId: id })
    } else if (match[1] === '#') {
      const id = match[2]!
      const channel = message.mentions.channels.get(id)
      const label = `#${!channel ? id : channel.type === 'DM' ? channel.recipient.displayName
        : channel.type === 'GROUP_DM' ? channel.name ?? 'Group DM' : 'name' in channel ? channel.name : id}`
      text += label
      if (channel && isSupportedChannel(channel)) {
        entities.push({ type: 'conversation-link', offset, length: label.length, conversation: toConversation(channel) })
      }
    } else {
      const name = match[4]!
      const label = `:${name}:`
      text += label
      entities.push({
        type: 'custom-emoji', offset, length: label.length,
        definition: customEmojiDefinition({ id: match[5]!, name, animated: match[3] === 'a' }),
      })
    }
    cursor = index + match[0].length
  }
  return { text: text + source.slice(cursor), entities }
}

function encodeDiscordText(text: string, entities: readonly IMTextEntity[]): string {
  const replacements: Array<{ offset: number, length: number, value: string }> = []
  for (const entity of entities) {
    if (entity.type === 'mention') {
      replacements.push({ offset: entity.offset, length: entity.length, value: `<@${entity.userId}>` })
    } else if (entity.type === 'conversation-link') {
      replacements.push({ offset: entity.offset, length: entity.length, value: `<#${entity.conversation.id}>` })
    } else if (entity.type === 'custom-emoji') {
      const match = /^custom:(\d+)$/.exec(entity.definition.key)
      if (!match) continue
      const alt = entity.definition.presentation.type === 'custom' ? entity.definition.presentation.alt : 'emoji'
      replacements.push({ offset: entity.offset, length: entity.length, value: `<:${alt}:${match[1]}>` })
    }
  }
  replacements.sort((left, right) => right.offset - left.offset)
  let output = text
  for (const r of replacements) output = output.slice(0, r.offset) + r.value + output.slice(r.offset + r.length)
  return output
}

async function createPayload(content: IMMessageInput, options: IMTransferOptions) {
  const text = content.parts.filter((part) => part.type === 'text')
    .map((part) => encodeDiscordText(part.text, part.entities ?? [])).join('\n')
  if (text.length > 2_000) throw new Error('Discord messages are limited to 2000 characters')
  const media = content.parts.filter((part) => part.type === 'media')
  if (media.length > 10) throw new Error('Discord messages support at most 10 attachments')
  const files = []
  for (const [index, part] of media.entries()) {
    files.push({
      attachment: Buffer.from(await readMediaSource(part.media.source, index, options)),
      name: part.media.name ?? `upload-${Date.now()}-${index}`,
    })
  }
  if (!text && !files.length) throw new Error('Discord message must contain text or an attachment')
  const users = [...new Set(content.parts.flatMap((part) => part.type === 'text'
    ? (part.entities ?? []).flatMap((entity) => entity.type === 'mention' ? [entity.userId] : []) : []))]
  return {
    content: text || undefined,
    files: files.length ? files : undefined,
    allowedMentions: { parse: [] as [], users, repliedUser: false },
    reply: content.replyToId ? { messageReference: content.replyToId, failIfNotExists: false } : undefined,
  }
}

function mapPrivateMember(channel: DMChannel | GroupDMChannel, user: User): IMConversationMember<DiscordMediaLocator> {
  const owner = channel.type === 'GROUP_DM' && channel.ownerId === user.id
  return {
    user: mapUser(user), role: owner ? 'owner' : 'member',
    permissions: {
      manageConversation: owner, manageMembers: owner, deleteAnyMessage: false,
      editAnyMessage: false, pinMessages: false, inviteMembers: owner,
    },
  }
}

function mapGuildMember(channel: DiscordGuildChannel, member: GuildMember): IMConversationMember<DiscordMediaLocator> {
  const permissions = channel.permissionsFor(member)
  const has = (permission: Parameters<Permissions['has']>[0]) => Boolean(permissions?.has(permission))
  const role = member.guild.ownerId === member.id ? 'owner'
    : has('ADMINISTRATOR') || has('MANAGE_GUILD') || has('MANAGE_CHANNELS') ? 'administrator' : 'member'
  const mappedPermissions: IMConversationPermissions = {
    manageConversation: has('MANAGE_CHANNELS'),
    manageMembers: has('KICK_MEMBERS') || has('BAN_MEMBERS'),
    deleteAnyMessage: has('MANAGE_MESSAGES'),
    editAnyMessage: false,
    pinMessages: has('MANAGE_MESSAGES'),
    inviteMembers: has('CREATE_INSTANT_INVITE'),
  }
  return {
    user: mapUser(member.user, member.displayName), role, permissions: mappedPermissions,
    joinedAt: member.joinedTimestamp ? Math.trunc(member.joinedTimestamp / 1_000) : undefined,
    title: member.nickname ?? undefined,
    metadata: member.nickname ? { discordNickname: member.nickname } : undefined,
  }
}

const reactionDefinitions = (channel: DiscordChannel): IMReactionDefinition[] => [
  ...COMMON_REACTIONS.map((emoji): IMReactionDefinition => ({
    key: `unicode:${emoji}`, title: emoji, presentation: { type: 'emoji', emoticon: emoji },
  })),
  ...(isGuildChannel(channel) ? [...channel.guild.emojis.cache.values()].map(customEmojiDefinition) : []),
]

function buildReactionContext(
  message: Message,
  actors: Map<string, Array<{ userId: string }>>,
): IMReactionContext {
  const current = [...message.reactions.cache.values()]
  const available = new Map(reactionDefinitions(message.channel as DiscordChannel).map((item) => [item.key, item]))
  for (const reaction of current) {
    const def = reactionDefinition(reaction)
    available.set(def.key, def)
  }
  return {
    available: [...available.values()],
    reactions: current.map((reaction) => {
      const key = reactionKey(reaction)
      return { key, count: reaction.count, selected: reaction.me, recentActors: actors.get(key) ?? [] }
    }),
    maxSelected: 20,
  }
}

function mapCachedReactionContext(message: Message): IMReactionContext | undefined {
  if (!message.reactions.cache.size) return undefined
  return buildReactionContext(message, new Map([...message.reactions.cache.values()].map((reaction) => [
    reactionKey(reaction), [...reaction.users.cache.values()].slice(0, 3).map((user) => ({ userId: user.id })),
  ])))
}

const customEmojiDefinition = (emoji: Pick<GuildEmoji, 'id' | 'name' | 'animated'>): IMReactionDefinition => ({
  key: `custom:${emoji.id}`,
  title: emoji.name ?? `emoji-${emoji.id}`,
  presentation: {
    type: 'custom', alt: emoji.name ?? 'emoji',
    resource: {
      // 请求 PNG 同时也为动态 Discord 表情提供稳定的首帧静态资源。
      version: 1, format: 'static', mimeType: 'image/png', width: 128, height: 128,
      locator: { url: `https://cdn.discordapp.com/emojis/${emoji.id}.png?size=128&quality=lossless` },
    },
  },
})

const reactionKey = (reaction: MessageReaction | PartialMessageReaction): string =>
  reaction.emoji.id ? `custom:${reaction.emoji.id}` : `unicode:${reaction.emoji.name ?? ''}`

const reactionDefinition = (reaction: MessageReaction): IMReactionDefinition => reaction.emoji.id
  ? customEmojiDefinition({ id: reaction.emoji.id, name: reaction.emoji.name, animated: reaction.emoji.animated })
  : {
      key: reactionKey(reaction), title: reaction.emoji.name ?? undefined,
      presentation: { type: 'emoji', emoticon: reaction.emoji.name ?? '\uFFFD' },
    }

function reactionIdentifier(key: string, channel: DiscordChannel): string {
  if (key.startsWith('unicode:')) return key.slice('unicode:'.length)
  const match = /^custom:(\d+)$/.exec(key)
  if (!match) throw new Error(`Unsupported Discord reaction key: ${key}`)
  return isGuildChannel(channel) ? channel.guild.emojis.cache.get(match[1]!)?.identifier ?? match[1]! : match[1]!
}

const compareChannels = (left: DiscordChannel, right: DiscordChannel): number =>
  compareSnowflakes(right.lastMessageId ?? right.id, left.lastMessageId ?? left.id) || compareSnowflakes(right.id, left.id)

function compareSnowflakes(left: string, right: string): number {
  const a = BigInt(left)
  const b = BigInt(right)
  return a < b ? -1 : a > b ? 1 : 0
}
