import type { Context } from 'cordis'
import {
  extractPlainText, formatError, makeSystemBotPeer, parseBotCommand,
  type IMMessage, type PlatformSession, type SystemPeer, type SystemPeerProvider, type SystemPeerService,
} from '@mtproto-relay/bridge'
import {
  BotRegistry, BotUsernameTakenError, botConversationId, validUsername,
  type BotIdentity, type BotOwner,
} from './registry.js'

export const BOT_FATHER_CONVERSATION_ID = 'bridge:botfather'
export { botConversationId, validUsername }

const SOURCE_PLUGIN = '@mtproto-relay/telegram-bot-api'
const BOT_FATHER_PEER = makeSystemBotPeer({
  id: BOT_FATHER_CONVERSATION_ID, title: 'BotFather', username: 'BotFather', sourcePlugin: SOURCE_PLUGIN,
})

export function registerBotFather(ctx: Context, registry: BotRegistry, isDisposed: () => boolean): () => Promise<void> {
  const provider = new BotFatherProvider(registry, isDisposed)
  const activeSessionIds = new Set(ctx.imPlatform.sessions.map(({ session }) => session.platformSessionId))
  ctx.systemPeer.register(provider)
  ctx.on('bot-registry/change', () => ctx.systemPeer.notifyChanged())
  return async () => {
    const sessions = await ctx.imPlatform.listPersistedSessions()
    if (isDisposed()) return
    await Promise.all(sessions
      .filter((session) => !activeSessionIds.has(session.platformSessionId) && !ctx.imPlatform.findSession(session.platformSessionId))
      .map((session) => provider.bootstrapHydrated(session, ctx.systemPeer).catch((error) => {
        ctx.logger('telegram-bot-api').warn('BotFather bootstrap recovery failed: %s', formatError(error))
      })))
  }
}

class BotFatherProvider implements SystemPeerProvider {
  private readonly _flows = new Map<string, { stage: 'name' | 'username', name?: string }>()

  constructor(
    private readonly _registry: BotRegistry,
    private readonly _isDisposed: () => boolean,
  ) {}

  async bootstrap(session: PlatformSession, peers: SystemPeerService): Promise<void> {
    const persisted = await this._registry.findOwnerSession(ownerFrom(session))
    await this.bootstrapHydrated({ ...session, virtualPhone: persisted?.virtualPhone }, peers)
  }

  async bootstrapHydrated(session: PlatformSession, peers: SystemPeerService): Promise<void> {
    if (this._isDisposed()) return
    await peers.emit(session, { type: 'conversation', conversation: BOT_FATHER_PEER.conversation })
    await peers.reply(session, BOT_FATHER_PEER, 'Welcome to BotFather. Send /newbot to create a bot.', {
      id: `${BOT_FATHER_CONVERSATION_ID}:welcome`,
    })
    for (const bot of await this._registry.list(ownerFrom(session))) {
      if (bot.enabled && !this._isDisposed()) await bootstrapBot(session, bot, peers)
    }
  }

  async resolve(session: PlatformSession, conversationId: string): Promise<SystemPeer | undefined> {
    if (conversationId === BOT_FATHER_CONVERSATION_ID) return BOT_FATHER_PEER
    const bot = await this._registry.byConversation(session.platformSessionId, conversationId)
    return bot?.enabled ? botPeer(bot) : undefined
  }

  async listBots() {
    const bots = await this._registry.listAll()
    return [
      { conversationId: BOT_FATHER_PEER.id, title: 'BotFather', username: 'BotFather', sourcePlugin: SOURCE_PLUGIN },
      ...bots.map((bot) => ({
        conversationId: bot.conversationId, title: bot.name, username: bot.username, sourcePlugin: SOURCE_PLUGIN,
      })),
    ]
  }

  async receive(session: PlatformSession, peer: SystemPeer, message: IMMessage, peers: SystemPeerService): Promise<void> {
    if (peer.id !== BOT_FATHER_CONVERSATION_ID || message.outgoing !== true) return
    const text = plainText(message)
    if (text === undefined) return
    const send = async (body: string) => { await peers.reply(session, peer, body) }
    const cmd = parseBotCommand(text)
    if (cmd?.command === 'cancel' && !cmd.args) {
      this._flows.delete(session.platformSessionId)
      return send('Cancelled.')
    }
    const owner = ownerFrom(session)
    const flow = this._flows.get(session.platformSessionId)
    if (flow?.stage === 'name') {
      const name = text.trim()
      if (!name) return send('Please send a non-empty bot name.')
      this._flows.set(session.platformSessionId, { stage: 'username', name })
      return send('Now send a username (5-32 letters, digits, or underscores).')
    }
    if (flow?.stage === 'username') {
      if (!validUsername(text)) return send('That username is invalid. Try another one.')
      try {
        const issued = await this._registry.create(owner, flow.name!, text)
        this._flows.delete(session.platformSessionId)
        await bootstrapBot(session, issued.bot, peers)
        return send(`Bot @${issued.bot.username} created. Use this token: ${issued.token}`)
      } catch (error) {
        if (error instanceof BotUsernameTakenError) return send('That username is already taken. Try another one.')
        throw error
      }
    }
    if (cmd?.command === 'newbot' && !cmd.args) {
      this._flows.set(session.platformSessionId, { stage: 'name' })
      return send('What should this bot be called?')
    }
    if (cmd?.command === 'mybots' && !cmd.args) {
      const bots = await this._registry.list(owner)
      return send(bots.length
        ? bots.map((bot) => `@${bot.username}${bot.enabled ? '' : ' (revoked)'}`).join('\n')
        : 'You do not have any bots yet.')
    }
    if (cmd && (cmd.command === 'token' || cmd.command === 'revoke') && cmd.args && !/\s/u.test(cmd.args)) {
      if (cmd.command === 'token') {
        const issued = await this._registry.reset(owner, cmd.args)
        return send(issued ? `Token reset. Use this new token: ${issued.token}` : 'Bot not found or unavailable.')
      }
      const bot = await this._registry.revoke(owner, cmd.args)
      return send(bot ? `Bot @${bot.username} revoked.` : 'Bot not found or unavailable.')
    }
    return send('Use /newbot, /mybots, /token <username>, /revoke <username>, or /cancel.')
  }
}

export function plainText(message: IMMessage): string | undefined {
  return message.content.parts.length && message.content.parts.every((part) => part.type === 'text' && !part.entities?.length)
    ? extractPlainText(message)
    : undefined
}

const ownerFrom = (session: PlatformSession): BotOwner => ({
  platformId: session.platformId, platformSessionId: session.platformSessionId, userId: session.userId,
})

const botPeer = (bot: BotIdentity): SystemPeer => makeSystemBotPeer({
  id: bot.conversationId, title: bot.name, username: bot.username, sourcePlugin: SOURCE_PLUGIN,
  metadata: { systemPeer: 'bot', botIdentityId: bot.id },
})

async function bootstrapBot(session: PlatformSession, bot: BotIdentity, peers: SystemPeerService): Promise<void> {
  const peer = botPeer(bot)
  await peers.emit(session, { type: 'conversation', conversation: peer.conversation })
  await peers.reply(session, peer, `Welcome to @${bot.username}.`, { id: `bridge:bot:${bot.id}:welcome` })
}
