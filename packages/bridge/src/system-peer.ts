import { randomUUID } from 'node:crypto'
import { Service, type Context } from 'cordis'
import type { SystemBot } from './dashboard-types.js'
import type {
  IMConversation, IMEvent, IMMediaUploadPreparation, IMMediaUploadProbe, IMMessage, IMMessageInput,
  JsonObject, PlatformSession, Unsubscribe,
} from './platform.js'
import type { PlatformEventDeliveryOptions, PlatformEventPublishResult } from './platform-subscriptions.js'
import { KeyedQueue, unixNow } from './util/async.js'
import { formatError, normalizeTelegramUsername } from './util/json.js'

export type { SystemBot } from './dashboard-types.js'

export interface SystemPeer {
  id: string
  conversation: IMConversation
}

export interface SystemPeerResolution {
  peer: SystemPeer
  readonly provider: SystemPeerProvider
}

export interface SystemPeerCallbackInput {
  message: IMMessage
  data: string
}

export interface SystemPeerCallbackResult {
  alert?: boolean
  message?: string
  url?: string
  cacheTime?: number
}

export interface SystemPeerProvider {
  bootstrap(session: PlatformSession, peers: SystemPeerService): Promise<void>
  resolve(session: PlatformSession, conversationId: string): Promise<SystemPeer | undefined>
  receive?(
    session: PlatformSession,
    peer: SystemPeer,
    message: IMMessage,
    peers: SystemPeerService,
    input?: IMMessageInput,
  ): Promise<void>
  prepareMediaUpload?(
    session: PlatformSession,
    peer: SystemPeer,
    media: IMMediaUploadProbe,
    peers: SystemPeerService,
  ): Promise<IMMediaUploadPreparation | undefined>
  callback?(
    session: PlatformSession,
    peer: SystemPeer,
    input: SystemPeerCallbackInput,
    peers: SystemPeerService,
  ): Promise<SystemPeerCallbackResult | undefined>
  listBots?(): Promise<readonly SystemBot[]> | readonly SystemBot[]
}

export interface SystemBotPeerSpec {
  id: string
  title: string
  username: string
  sourcePlugin: string
  description?: string
  metadata?: JsonObject
}

export interface SystemBotContext {
  session: PlatformSession
  peer: SystemPeer
  peers: SystemPeerService
  signal: AbortSignal
}

export interface SystemBotSpec extends SystemBotPeerSpec {
  welcome?: string
  matches?(session: PlatformSession): boolean
  onBootstrap?(ctx: SystemBotContext): Promise<void>
  onMessage?(ctx: SystemBotContext, message: IMMessage, input?: IMMessageInput): Promise<void>
  onCallback?(ctx: SystemBotContext, input: SystemPeerCallbackInput): Promise<SystemPeerCallbackResult | undefined>
  onPrepareMediaUpload?(ctx: SystemBotContext, media: IMMediaUploadProbe): Promise<IMMediaUploadPreparation | undefined>
}

export class SystemPeerCallbackError extends Error {
  constructor(readonly code: string) { super(code) }
}

export function makeSystemBotPeer(spec: SystemBotPeerSpec): SystemPeer {
  const username = spec.username.trim().replace(/^@/u, '')
  return {
    id: spec.id,
    conversation: {
      id: spec.id,
      kind: 'direct',
      title: spec.title,
      metadata: {
        bridgeOwned: true,
        localOnly: true,
        bot: true,
        systemPeer: spec.id.replace(/^bridge:/u, ''),
        sourcePlugin: spec.sourcePlugin,
        username,
        ...(spec.description ? { description: spec.description } : {}),
        ...spec.metadata,
      },
    },
  }
}

export function extractPlainText(message: IMMessage): string {
  return message.content.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
}

export function parseBotCommand(text: string): { command: string, args: string } | undefined {
  const match = /^\/([^\s@]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/u.exec(text.trim())
  if (!match) return
  return { command: match[1]!.toLocaleLowerCase('en-US'), args: (match[2] ?? '').trim() }
}

export class SystemPeerService extends Service {
  private readonly _providers = new Set<SystemPeerProvider>()

  constructor(
    ctx: Context,
    private readonly _ingest?: (
      session: PlatformSession,
      event: IMEvent,
      options?: PlatformEventDeliveryOptions,
    ) => Promise<PlatformEventPublishResult>,
  ) {
    super(ctx, 'systemPeer')
  }

  register(provider: SystemPeerProvider): Unsubscribe {
    return this.ctx.effect(() => this._mount(provider), 'systemPeer.register')
  }

  registerBot(spec: SystemBotSpec): Unsubscribe {
    const peer = makeSystemBotPeer(spec)
    const bot: SystemBot = {
      conversationId: peer.id,
      title: spec.title,
      username: spec.username.trim().replace(/^@/u, ''),
      sourcePlugin: spec.sourcePlugin,
    }
    return this.ctx.effect(() => {
      const controller = new AbortController()
      const queue = new KeyedQueue()
      let active = true
      const allow = (session: PlatformSession) => active && (!spec.matches || spec.matches(session))
      const botCtx = (session: PlatformSession): SystemBotContext => ({
        session, peer, peers: this, signal: controller.signal,
      })
      const unmount = this._mount({
        bootstrap: async (session) => {
          if (!allow(session)) return
          await this.emit(session, { type: 'conversation', conversation: peer.conversation })
          if (active && spec.welcome) await this.reply(session, peer, spec.welcome, { id: `${peer.id}:welcome` })
          if (active) await spec.onBootstrap?.(botCtx(session))
        },
        resolve: async (session, conversationId) => conversationId === peer.id && allow(session) ? peer : undefined,
        listBots: () => [bot],
        receive: spec.onMessage
          ? (session, _peer, message, _peers, input) => {
              if (!allow(session) || !message.outgoing) return Promise.resolve()
              return queue.run(session.platformSessionId, async () => {
                if (allow(session)) await spec.onMessage!(botCtx(session), message, input)
              })
            }
          : undefined,
        callback: spec.onCallback
          ? (session, _peer, input) => {
              if (!allow(session)) return Promise.resolve(undefined)
              return queue.run(session.platformSessionId, async () =>
                allow(session) ? spec.onCallback!(botCtx(session), input) : undefined)
            }
          : undefined,
        prepareMediaUpload: spec.onPrepareMediaUpload
          ? async (session, _peer, media) => allow(session) ? spec.onPrepareMediaUpload!(botCtx(session), media) : undefined
          : undefined,
      })
      return async () => {
        active = false
        unmount()
        controller.abort()
        await queue.drain()
      }
    }, `systemPeer.registerBot(${spec.id})`)
  }

  private _mount(provider: SystemPeerProvider): () => void {
    this._providers.add(provider)
    this.ctx.emit('system-peer/change')
    for (const binding of this.ctx.get('imPlatform')?.sessions ?? []) {
      void provider.bootstrap(binding.session, this).catch((error) => {
        this.ctx.logger('system-peer').warn('system peer bootstrap failed: %s', formatError(error))
      })
    }
    return () => {
      if (this._providers.delete(provider)) this.ctx.emit('system-peer/change')
    }
  }

  async listBots(): Promise<SystemBot[]> {
    const listed = await Promise.all([...this._providers].map(async (provider) =>
      provider.listBots ? await provider.listBots() : []))
    const byUsername = new Map<string, SystemBot>()
    for (const bot of listed.flat()) {
      const username = normalizeTelegramUsername(bot.username)
      if (!username) continue
      const previous = byUsername.get(username)
      if (previous && previous.conversationId !== bot.conversationId) {
        this.ctx.logger('system-peer').warn(
          'duplicate system bot username @%s from %s and %s; keeping the first registration',
          bot.username, previous.sourcePlugin, bot.sourcePlugin,
        )
        continue
      }
      byUsername.set(username, { ...bot, username: bot.username.replace(/^@/u, '') })
    }
    return [...byUsername.values()].sort((left, right) =>
      left.username.localeCompare(right.username, 'en-US', { sensitivity: 'base' }))
  }

  async resolveUsername(session: PlatformSession, username: string): Promise<SystemPeerResolution | undefined> {
    const normalized = normalizeTelegramUsername(username)
    if (!normalized) return
    for (const provider of this._providers) {
      if (!provider.listBots) continue
      const bot = (await provider.listBots()).find((candidate) => normalizeTelegramUsername(candidate.username) === normalized)
      const peer = bot ? await provider.resolve(session, bot.conversationId) : undefined
      if (peer) return { peer, provider }
    }
  }

  notifyChanged(): void {
    this.ctx.emit('system-peer/change')
  }

  async bootstrap(session: PlatformSession): Promise<void> {
    for (const provider of this._providers) {
      try {
        await provider.bootstrap(session, this)
      } catch (error) {
        this.ctx.logger('system-peer').warn('system peer bootstrap failed: %s', formatError(error))
      }
    }
  }

  async resolve(session: PlatformSession, conversationId: string): Promise<SystemPeerResolution | undefined> {
    for (const provider of this._providers) {
      const peer = await provider.resolve(session, conversationId)
      if (peer) return { peer, provider }
    }
  }

  makeOutgoing(session: PlatformSession, resolution: SystemPeerResolution, content: IMMessageInput): IMMessage {
    return {
      id: `bridge:outgoing:${randomUUID()}`,
      conversationId: resolution.peer.id,
      senderId: session.userId,
      content: { parts: toMessageParts(content.parts) },
      timestamp: unixNow(),
      outgoing: true,
      replyToId: content.replyToId,
    }
  }

  reply(
    session: PlatformSession,
    peer: SystemPeer,
    textOrContent: string | IMMessageInput,
    options?: { id?: string, replyToId?: string, metadata?: JsonObject },
  ): Promise<PlatformEventPublishResult> {
    const { conversation } = peer
    const input = typeof textOrContent === 'string'
      ? { parts: [{ type: 'text' as const, text: textOrContent }] }
      : textOrContent
    return this.emit(session, {
      type: 'message',
      conversation,
      message: {
        id: options?.id ?? `${peer.id}:reply:${randomUUID()}`,
        conversationId: peer.id,
        senderId: peer.id,
        sender: {
          id: peer.id,
          firstName: conversation.title,
          username: typeof conversation.metadata?.username === 'string' ? conversation.metadata.username : undefined,
          metadata: conversation.metadata,
        },
        content: { parts: toMessageParts(input.parts) },
        timestamp: unixNow(),
        outgoing: false,
        replyToId: options?.replyToId ?? input.replyToId,
        metadata: options?.metadata,
      },
    })
  }

  emit(
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    return this._ingest ? this._ingest(session, event, options) : this.ctx.imPlatform.ingestLocalEvent(session, event, options)
  }
}

function toMessageParts(parts: IMMessageInput['parts']): IMMessage['content']['parts'] {
  return parts.map((part) => part.type === 'media'
    ? {
      type: 'media' as const,
      media: {
        ...part.media,
        id: `bridge:system-peer-media:${randomUUID()}`,
        ...(part.media.origin?.locator !== undefined ? { locator: part.media.origin.locator } : {}),
      },
    }
    : part) as IMMessage['content']['parts']
}
