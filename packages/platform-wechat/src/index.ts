import type { Context, Logger } from 'cordis'
import z from 'schemastery'
import {
  BoundedMap, createSyncConfigSchema, formatError, IMMessageSendRejectedError, isPlainObject, KeyedQueue, mapConcurrent,
  resolvePlatformPluginId, slicePage, toUnixSeconds, unixNow,
  type IMConversation, type IMConversationMemberPage, type IMConversationPermissions, type IMConversationRef,
  type IMDialogPage, type IMEvent, type IMMessage, type IMMessageInput, type IMPageQuery, type IMPlatform,
  type IMPlatformAccount, type IMTransferOptions, type IMUser, type PlatformCapabilities, type PlatformSession,
  type SyncConfig, type Unsubscribe,
} from '@mtproto-relay/bridge'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import { startCallbackServer, type CallbackServer } from './callback.js'
import { ComWeChatClient, normalizeEndpoint } from './client.js'
import type { ComWeChatCallback, ComWeChatContact } from './types.js'

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:18888/api/',
  callbackHost: '127.0.0.1',
  callbackPort: 23_456,
  requestTimeoutMs: 30_000,
  maxCallbackBytes: 1_048_576,
  maxCallbackConnections: 32,
} as const

const MEMBER_PERMISSIONS: IMConversationPermissions = {
  manageConversation: false, manageMembers: false, deleteAnyMessage: false,
  editAnyMessage: false, pinMessages: false, inviteMembers: false,
}

const CALLBACK_PLACEHOLDERS: Record<number, string> = {
  3: '[WeChat image attachment unavailable: local media import is disabled]',
  34: '[WeChat voice message unavailable: local media import is disabled]',
  43: '[WeChat video attachment unavailable: local media import is disabled]',
  47: '[WeChat animated sticker unavailable]',
  2004: '[WeChat file attachment unavailable: local media import is disabled]',
}

export interface Config {
  endpoint?: string
  callbackPort?: number
  requestTimeoutMs?: number
  maxCallbackBytes?: number
  maxCallbackConnections?: number
  sync?: Partial<SyncConfig>
  /** Test-only HTTP transport injection. */
  fetch?: typeof globalThis.fetch
}

export const Config = z.object({
  endpoint: z.transform(z.string(), normalizeEndpoint).default(DEFAULTS.endpoint),
  callbackPort: z.natural().min(1).max(65_535).default(DEFAULTS.callbackPort),
  requestTimeoutMs: z.natural().min(1).max(300_000).default(DEFAULTS.requestTimeoutMs),
  maxCallbackBytes: z.natural().min(1).max(16 * 1024 * 1024).default(DEFAULTS.maxCallbackBytes),
  maxCallbackConnections: z.natural().min(1).max(1_024).default(DEFAULTS.maxCallbackConnections),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-wechat'
export const inject = ['imPlatform']

export function apply(ctx: Context, config: Config = {}): void {
  const id = resolvePlatformPluginId(ctx, 'wechat')
  ctx.effect(() => {
    const platform = new ComWeChatPlatform(config, ctx.logger('platform-wechat'))
    try {
      const unregister = ctx.imPlatform.register(platform, id, { sync: config.sync })
      return async () => { try { await unregister() } finally { await platform.stop() } }
    } catch (error) {
      void platform.stop().catch(() => {})
      throw error
    }
  }, `platform-wechat(${id})`)
}

export class ComWeChatPlatform implements IMPlatform {
  readonly platformKind = 'wechat'
  readonly capabilities: PlatformCapabilities = {
    history: false,
    sync: { readState: { read: false, write: false, events: false } },
    send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
    conversations: { groups: true, channels: false, subchannels: false },
    members: { list: true, administrators: false, permissions: false },
    messageActions: {
      delete: { own: { supported: false }, others: { supported: false } },
      edit: { mode: 'unsupported' },
      forward: { mode: 'unsupported', preservesAuthor: false },
    },
  }

  readonly client: ComWeChatClient
  private readonly callbackPort: number
  private readonly maxCallbackBytes: number
  private readonly maxCallbackConnections: number
  private readonly lifecycle = new KeyedQueue()
  private readonly users = new BoundedMap<string, IMUser>(10_000)
  private readonly conversations = new BoundedMap<string, IMConversation>(10_000)
  private callback?: CallbackServer
  private generation = 0
  private desiredGeneration?: number
  private selfId?: string

  constructor(config: Config = {}, private readonly logger?: Pick<Logger, 'warn'>) {
    this.callbackPort = config.callbackPort ?? DEFAULTS.callbackPort
    this.maxCallbackBytes = config.maxCallbackBytes ?? DEFAULTS.maxCallbackBytes
    this.maxCallbackConnections = config.maxCallbackConnections ?? DEFAULTS.maxCallbackConnections
    this.client = new ComWeChatClient({
      endpoint: config.endpoint ?? DEFAULTS.endpoint,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
      fetch: config.fetch,
      onWarning: (message) => this.logger?.warn('%s', message),
    })
  }

  async stop(): Promise<void> {
    this.desiredGeneration = undefined
    await this.lifecycle.run('callback', async () => {
      if (this.desiredGeneration === undefined) await this.disposeCallback()
    })
  }

  private assertCurrent(generation: number): void {
    if (this.desiredGeneration === generation) return
    const reason = this.desiredGeneration === undefined ? 'stopped' : 'replaced'
    throw new Error(`ComWeChat callback subscription was ${reason} before it started`)
  }

  private async disposeCallback(): Promise<void> {
    const callback = this.callback
    if (!callback) return
    this.callback = undefined
    let closeError: unknown
    try {
      await callback.close()
    } catch (error) {
      closeError = error
    }
    try {
      await this.client.stopCallback()
    } catch (error) {
      this.logger?.warn('ComWeChat callback unhook failed: %s', formatError(error))
    }
    if (closeError) throw closeError
  }

  async getAccount(): Promise<IMPlatformAccount> {
    if (!await this.client.isLoggedIn()) throw new Error('ComWeChat is not logged in')
    const response = await this.client.getSelfInfo()
    const data = isPlainObject(response.data) ? response.data : undefined
    const id = stringId(data?.wxId)
    if (!id) throw new Error('ComWeChat self info did not contain data.wxId')
    this.selfId = id
    return { credentials: {}, user: this.cacheUser(id, pickNickname(data) ?? id) }
  }

  async subscribe(_session: PlatformSession, handler: (event: IMEvent) => void | Promise<void>): Promise<Unsubscribe> {
    const generation = ++this.generation
    this.desiredGeneration = generation
    return this.lifecycle.run('callback', async () => {
      this.assertCurrent(generation)
      await this.disposeCallback()
      this.assertCurrent(generation)
      const callback = await startCallbackServer({
        host: DEFAULTS.callbackHost,
        port: this.callbackPort,
        maxBytes: this.maxCallbackBytes,
        maxConnections: this.maxCallbackConnections,
        onMessage: async (message) => {
          const event = this.mapCallback(message)
          if (event) await handler(event)
        },
        onWarning: (message, error) => this.logger?.warn('%s: %s', message, formatError(error)),
      })
      this.callback = callback
      try {
        this.assertCurrent(generation)
        await this.client.startCallback(this.callbackPort)
        this.assertCurrent(generation)
      } catch (error) {
        if (this.callback === callback) await this.disposeCallback()
        throw error
      }
      return () => this.lifecycle.run('callback', async () => {
        if (this.callback !== callback) return
        if (this.desiredGeneration === generation) this.desiredGeneration = undefined
        await this.disposeCallback()
      })
    })
  }

  async sendMessage(
    _session: PlatformSession,
    _conversation: IMConversationRef,
    _content: IMMessageInput,
    _options?: IMTransferOptions,
  ): Promise<IMMessage> {
    throw new IMMessageSendRejectedError(
      'platform-rejected',
      'ComWeChat reference API does not provide a correlatable final message ID; this adapter is receive-only.',
    )
  }

  async getDialogs(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage> {
    const dialogs = (await this.client.getContacts()).flatMap((contact) => {
      const conversation = this.mapConversation(contact)
      return conversation ? [{ conversation, unreadCount: 0 }] : []
    })
    const page = slicePage(dialogs, (dialog) => dialog.conversation.id, query)
    return { dialogs: page.items, total: page.total, nextCursor: page.nextCursor }
  }

  async getUser(_session: PlatformSession, userId: string): Promise<IMUser | null> {
    const cached = this.users.get(userId)
    if (cached) return cached
    const contact = (await this.client.getContacts()).find((item) => contactId(item) === userId)
    return contact ? this.cacheUser(userId, contactTitle(contact, userId)) : null
  }

  async getConversationMembers(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMPageQuery = {},
  ): Promise<IMConversationMemberPage> {
    if (!isGroupId(conversation.id)) return { members: [], total: 0 }
    const entries = (await this.client.getGroupMembers(conversation.id))
      .flatMap((contact) => {
        const id = contactId(contact)
        return id ? [{ id, contact }] : []
      })
    const page = slicePage(entries, (entry) => entry.id, query)
    const members = await mapConcurrent(page.items, 8, async ({ id, contact }) => {
      const enriched = await this.withGroupMemberNickname(conversation.id, id, contact)
      return { user: this.cacheUser(id, contactTitle(enriched, id)), role: 'member' as const, permissions: MEMBER_PERMISSIONS }
    })
    return { members, total: page.total, nextCursor: page.nextCursor }
  }

  private async withGroupMemberNickname(chatroomId: string, wxid: string, contact: ComWeChatContact): Promise<ComWeChatContact> {
    try {
      const response = await this.client.getGroupMemberNickname(chatroomId, wxid)
      const nickname = pickNickname(isPlainObject(response.data) ? response.data : response)
      return nickname ? { ...contact, wxNickName: nickname } : contact
    } catch (error) {
      this.logger?.warn('ComWeChat group member nickname lookup failed: %s', formatError(error))
      return contact
    }
  }

  private mapCallback(raw: ComWeChatCallback): IMEvent | undefined {
    const type = numberValue(raw.type)
    const sender = stringId(raw.sender)
    if (!sender) {
      this.logger?.warn('ComWeChat callback has no sender')
      return
    }
    const group = isGroupId(sender)
    const outgoing = raw.isSendMsg === true || raw.isSendMsg === 1 || raw.isSendMsg === '1'
    const senderId = outgoing ? stringId(raw.self) ?? this.selfId : group ? stringId(raw.wxid) ?? sender : sender
    if (!senderId) {
      this.logger?.warn('ComWeChat outgoing callback has no self ID')
      return
    }
    const conversation = this.getCallbackConversation(sender, group)
    const rawTs = toUnixSeconds(raw.timestamp ?? raw.time, -1)
    const timestamp = rawTs < 0 ? unixNow() : rawTs
    const messageId = stringId(raw.msgid)
    if (!messageId) {
      this.logger?.warn('ComWeChat %scallback has no message ID', type === 2005 ? 'revoke ' : '')
      return
    }
    if (type === 2005) {
      return { type: 'message-delete', eventId: `wechat-revoke:${messageId}`, conversation, messageIds: [messageId], timestamp }
    }
    return {
      type: 'message',
      conversation,
      message: {
        id: messageId, conversationId: conversation.id, senderId, sender: this.users.get(senderId),
        timestamp, outgoing,
        content: { parts: [{ type: 'text', text: callbackText(type, raw.message) }] },
        metadata: { comWeChatType: type ?? -1 },
      },
    }
  }

  private mapConversation(contact: ComWeChatContact): IMConversation | undefined {
    const id = contactId(contact)
    if (!id) {
      this.logger?.warn('ComWeChat contact has no supported ID')
      return
    }
    const group = isGroupId(id)
    const title = contactTitle(contact, id)
    const conversation: IMConversation = { id, kind: group ? 'group' : 'direct', title }
    this.conversations.set(id, conversation)
    if (!group) this.cacheUser(id, title)
    return conversation
  }

  private getCallbackConversation(id: string, group: boolean): IMConversation {
    const cached = this.conversations.get(id)
    if (cached) return cached
    const conversation: IMConversation = { id, kind: group ? 'group' : 'direct', title: this.users.get(id)?.firstName ?? id }
    this.conversations.set(id, conversation)
    return conversation
  }

  private cacheUser(id: string, firstName: string): IMUser {
    const user: IMUser = { id, firstName, metadata: { wechatId: id } }
    this.users.set(id, user)
    return user
  }
}

function callbackText(type: number | undefined, value: unknown): string {
  const message = typeof value === 'string' ? value : ''
  if (type === 1) return message || '[WeChat text message]'
  if (type === 48) return message ? `[WeChat location] ${message}` : '[WeChat location]'
  if (type === 49) return message || '[WeChat shared content]'
  if (type !== undefined && CALLBACK_PLACEHOLDERS[type]) return CALLBACK_PLACEHOLDERS[type]
  return type === undefined ? '[WeChat unsupported message]' : `[WeChat unsupported message type ${type}]`
}

const isGroupId = (id: string) => id.includes('@chatroom')
const stringId = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
const numberValue = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}
const pickNickname = (obj: Record<string, unknown> | undefined) =>
  stringId(obj?.wxNickName) ?? stringId(obj?.nickname) ?? stringId(obj?.nickName)
const contactId = (contact: ComWeChatContact) =>
  stringId(contact.wxid) ?? stringId(contact.id) ?? stringId(contact.userName)
const contactTitle = (contact: ComWeChatContact, fallback: string) =>
  stringId(contact.wxRemark) ?? stringId(contact.remark) ?? stringId(contact.remarkName) ?? pickNickname(contact) ?? fallback

export { ComWeChatClient, normalizeEndpoint } from './client.js'
export { startCallbackServer } from './callback.js'
export type { ComWeChatCallback, ComWeChatContact } from './types.js'
