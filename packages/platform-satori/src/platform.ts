import type { Context } from 'cordis'
import type { Bot, Session, Universal } from '@satorijs/core'
import {
  BoundedMap, clampLimit, formatError, streamResponseSlice, toUnixSeconds, unixNow,
  type IMConversation, type IMConversationMemberPage, type IMConversationRef, type IMDialog,
  type IMDialogPage, type IMDownloadOptions, type IMEvent, type IMHistoryPage, type IMHistoryQuery,
  type IMMedia, type IMMessage, type IMMessageInput, type IMMessageTarget, type IMPageQuery,
  type IMPlatform, type IMTransferOptions, type IMUserPage, type PlatformCapabilities,
  type PlatformSession, type Unsubscribe,
} from '@mtproto-relay/bridge'
import {
  mapSatoriConversation, mapSatoriMember, mapSatoriMessage, mapSatoriUser,
  toSatoriElements, type SatoriMediaLocator,
} from './convert.js'

interface DialogCursor {
  guilds: Universal.Guild[]
  guildNext?: string
  channelNext?: string
  pending: Universal.Channel[]
}

export class SatoriPlatform implements IMPlatform<SatoriMediaLocator> {
  private readonly conversations = new BoundedMap<string, IMConversation<SatoriMediaLocator>>(512)
  private readonly logger: { warn: (format: string, ...args: unknown[]) => void }

  constructor(private readonly ctx: Context, readonly botSid?: string) {
    this.logger = ctx.logger('platform-satori')
  }

  get bot(): Bot | undefined {
    const bots = this.ctx.bots ?? []
    if (this.botSid) return bots.find((bot) => bot.sid === this.botSid)
    return bots.length === 1 ? bots[0] : undefined
  }

  get platformKind(): string {
    return this.bot?.platform ?? 'satori'
  }

  get capabilities(): PlatformCapabilities {
    const features = this.bot?.features
    const supports = (name: string) => Array.isArray(features) && features.includes(name)
    return {
      history: supports('message.list') && supports('guild.list') && supports('channel.list'),
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
      conversations: { groups: true, channels: true, subchannels: true },
      members: supports('guild.member.list') ? { list: true, administrators: true, permissions: false } : undefined,
      avatars: { users: true, conversations: true },
      messageActions: {
        delete: { own: { supported: supports('message.delete') }, others: { supported: supports('message.delete') } },
        edit: { mode: supports('message.update') ? 'native' : 'unsupported' },
        forward: { mode: 'copy', preservesAuthor: false },
      },
    }
  }

  clearCache(): void {
    this.conversations.clear()
  }

  async getAccount() {
    const bot = this.requireBot()
    const login = await bot.getLogin()
    return { user: mapSatoriUser(login.user ?? bot.user), credentials: { satoriBotSid: bot.sid } }
  }

  async subscribe(
    _platformSession: PlatformSession,
    handler: (event: IMEvent<SatoriMediaLocator>) => void | Promise<void>,
  ): Promise<Unsubscribe> {
    const sid = this.requireBot().sid
    let queue = Promise.resolve()
    const deliver = (event: IMEvent<SatoriMediaLocator>) => {
      queue = queue.then(() => handler(event)).catch((error) => {
        this.logger.warn('event delivery failed for %s: %s', sid, formatError(error))
      })
    }
    const onMessage = (edited: boolean) => (session: Session) => {
      if (session.bot?.sid !== sid || !session.event.message || !session.event.channel) return
      const conversation = this.remember(mapSatoriConversation(session.event.channel, session.event.guild))
      const message = mapSatoriMessage(session.event.message, conversation, session.selfId, {
        user: session.event.user, member: session.event.member,
      })
      deliver(edited
        ? { type: 'message-edit', eventId: `satori:update:${session.sn}`, conversation, message }
        : { type: 'message', conversation, message })
    }
    const onDeleted = (session: Session) => {
      const messageId = session.event.message?.id ?? session.event.message?.messageId
      if (session.bot?.sid !== sid || !messageId || !session.event.channel) return
      deliver({
        type: 'message-delete',
        eventId: `satori:delete:${session.sn}`,
        conversation: this.remember(mapSatoriConversation(session.event.channel, session.event.guild)),
        messageIds: [messageId],
        timestamp: toUnixSeconds(session.timestamp, unixNow()),
      })
    }
    const disposers = [
      this.ctx.on('message-created', onMessage(false)),
      this.ctx.on('message-updated', onMessage(true)),
      this.ctx.on('message-deleted', onDeleted),
    ]
    return async () => {
      for (const dispose of disposers.reverse()) dispose()
      await queue
    }
  }

  async sendMessage(
    _session: PlatformSession,
    conversation: IMConversationRef,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    const messages = await bot.createMessage(conversation.id, await toSatoriElements(bot, content, options))
    if (!messages.length) throw new Error('Satori adapter returned no message after send')
    const fallback = this.conversation(conversation.id)
    const mapped = messages.map((message) => mapSatoriMessage(message, fallback, bot.selfId))
    return { ...mapped[0]!, sourceIds: mapped.map((message) => message.id) }
  }

  async getDialogs(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    if (!bot.getGuildList || !bot.getChannelList) return { dialogs: [] }
    const limit = clampLimit(query.limit, 100, 100, 1)
    let state = decodeCursor(query.cursor)
    if (!state || (!state.guilds.length && state.guildNext)) {
      const page = await bot.getGuildList(state?.guildNext)
      state = { guilds: page.data, guildNext: page.next, pending: [] }
    }
    const dialogs: IMDialog<SatoriMediaLocator>[] = []
    while (dialogs.length < limit && (state.pending.length || state.guilds.length)) {
      const guild = state.guilds[0]!
      if (!state.pending.length) {
        const page = await bot.getChannelList(guild.id, state.channelNext)
        state.pending.push(...page.data.filter((channel) => channel.type === 0 || channel.type === 1))
        state.channelNext = page.next
        if (!state.pending.length && !state.channelNext) {
          state.guilds.shift()
          continue
        }
      }
      while (dialogs.length < limit && state.pending.length) {
        dialogs.push({ conversation: this.remember(mapSatoriConversation(state.pending.shift()!, guild)), unreadCount: 0 })
      }
      if (!state.pending.length && !state.channelNext) state.guilds.shift()
      if (state.channelNext && dialogs.length >= limit) break
    }
    const after = query.afterId ? dialogs.findIndex((dialog) => dialog.conversation.id === query.afterId) : -1
    const hasNext = Boolean(state.pending.length || state.guilds.length || state.guildNext)
    return { dialogs: after >= 0 ? dialogs.slice(after + 1) : dialogs, nextCursor: hasNext ? encodeCursor(state) : undefined }
  }

  async getContacts(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMUserPage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    if (!bot.getFriendList) return { users: [] }
    const page = await bot.getFriendList(query.cursor)
    return { users: page.data.flatMap((friend) => (friend.user ? [mapSatoriUser(friend.user)] : [])), nextCursor: page.next }
  }

  async getHistory(_session: PlatformSession, conversation: IMConversationRef, query: IMHistoryQuery = {}): Promise<IMHistoryPage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    if (!bot.getMessageList) return { messages: [] }
    const next = query.cursor ?? (query.after ? query.after.id : query.before?.id)
    const page = await bot.getMessageList(conversation.id, next, query.after ? 'after' : 'before', query.limit, 'desc')
    const fallback = this.conversation(conversation.id)
    return {
      messages: page.data.map((message) => mapSatoriMessage(message, fallback, bot.selfId)),
      nextCursor: query.after ? page.prev : page.next,
    }
  }

  async getMessage(_session: PlatformSession, conversation: IMConversationRef, messageId: string): Promise<IMMessage<SatoriMediaLocator> | null> {
    const bot = this.requireBot()
    if (!bot.getMessage) return null
    return mapSatoriMessage(await bot.getMessage(conversation.id, messageId), this.conversation(conversation.id), bot.selfId)
  }

  async getUser(_session: PlatformSession, userId: string) {
    const bot = this.requireBot()
    return bot.getUser ? mapSatoriUser(await bot.getUser(userId)) : null
  }

  async getConversationMembers(_session: PlatformSession, conversation: IMConversationRef, query: IMPageQuery = {}): Promise<IMConversationMemberPage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    const guildId = this.conversations.get(conversation.id)?.spaceId
    if (!guildId || !bot.getGuildMemberList) return { members: [] }
    const page = await bot.getGuildMemberList(guildId, query.cursor)
    return { members: page.data.map(mapSatoriMember), nextCursor: page.next }
  }

  async deleteMessages(_session: PlatformSession, conversation: IMConversationRef, messageIds: readonly string[]): Promise<void> {
    const bot = this.requireBot()
    if (!bot.deleteMessage) throw new Error('Satori adapter does not support message.delete')
    for (const messageId of messageIds) await bot.deleteMessage(conversation.id, messageId)
  }

  async editMessage(
    _session: PlatformSession,
    target: IMMessageTarget,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<SatoriMediaLocator>> {
    const bot = this.requireBot()
    if (!bot.editMessage) throw new Error('Satori adapter does not support message.update')
    await bot.editMessage(target.conversationId, target.messageId, await toSatoriElements(bot, content, options))
    if (bot.getMessage) {
      return mapSatoriMessage(await bot.getMessage(target.conversationId, target.messageId), this.conversation(target.conversationId), bot.selfId)
    }
    return {
      id: target.messageId, conversationId: target.conversationId, senderId: bot.selfId, outgoing: true, timestamp: unixNow(),
      content: { parts: content.parts.filter((part) => part.type === 'text') as IMMessage<SatoriMediaLocator>['content']['parts'] },
    }
  }

  async *downloadMedia(
    _session: PlatformSession,
    media: IMMedia<SatoriMediaLocator>,
    options: IMDownloadOptions = {},
  ): AsyncIterable<Uint8Array> {
    const url = media.locator?.url
    if (!url) throw new Error(`Satori media ${media.id} has no URL`)
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit))
    if (limit === 0) return
    if (url.startsWith('internal:')) {
      const file = await this.ctx.http.file(url)
      yield* streamResponseSlice(new Response(file.data), options, { totalBytes: file.data.byteLength })
      return
    }
    const start = Math.max(0, Math.trunc(options.offset ?? 0))
    const end = limit === undefined ? undefined : start + limit - 1
    const response = await this.ctx.http.get(url, {
      responseType: (raw) => raw,
      signal: options.signal,
      headers: start || end !== undefined ? { Range: `bytes=${start}-${end ?? ''}` } : undefined,
    })
    yield* streamResponseSlice(response, options, { totalBytes: media.size })
  }

  requireBot(): Bot {
    const bot = this.bot
    if (bot) return bot
    const available = (this.ctx.bots ?? []).map((item) => item.sid).join(', ') || 'none'
    throw new Error(this.botSid
      ? `Satori bot is not available: ${this.botSid} (available: ${available})`
      : `Satori platform needs exactly one bot or an explicit bot SID (available: ${available})`)
  }

  private conversation(id: string): IMConversation<SatoriMediaLocator> {
    return this.conversations.get(id) ?? { id, kind: 'group', title: id }
  }

  private remember(conversation: IMConversation<SatoriMediaLocator>): IMConversation<SatoriMediaLocator> {
    this.conversations.set(conversation.id, conversation)
    return conversation
  }
}

const encodeCursor = (cursor: DialogCursor): string => Buffer.from(JSON.stringify(cursor)).toString('base64url')

function decodeCursor(cursor?: string): DialogCursor | undefined {
  if (!cursor) return undefined
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as DialogCursor
    if (!Array.isArray(value.guilds) || !Array.isArray(value.pending)) throw new Error('invalid shape')
    return value
  } catch {
    throw new Error('invalid Satori dialog cursor')
  }
}
