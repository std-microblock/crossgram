import type { Context } from 'cordis'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import z from 'schemastery'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import {
  createSyncConfigSchema, expandTelegramStrippedThumbnail, imageDimensions, isPlainObject, readMediaSource,
  resolvePlatformPluginId, slicePage, streamResponseSlice, unixNow,
  type IMConversation, type IMConversationMember, type IMConversationMemberPage,
  type IMConversationPermissions, type IMConversationRef, type IMConversationState, type IMDeleteMessagesOptions,
  type IMDialog, type IMDialogPage, type IMDownloadOptions, type IMDraft, type IMEvent,
  type IMForwardMessagesOptions, type IMHistoryPage, type IMHistoryQuery, type IMMedia,
  type IMMessage, type IMMessageContent, type IMMessageInput, type IMMessageTarget,
  type IMPageQuery, type IMPlatform, type IMReactionContext, type IMReactionDefinition,
  type IMReactionResource, type IMReactionTarget, type IMReadTarget, type IMSticker,
  type IMStickerAsset, type IMStickerPack, type IMStickerProvider, type IMStickerSendPlan,
  type IMTransferOptions, type IMUser, type PlatformCapabilities, type PlatformSession,
  type StickerProviderContext, type SyncConfig, type Unsubscribe,
} from '@mtproto-relay/bridge'

export interface StaticPlatformOptions {
  now?: () => number
  instanceId?: string
  /** 持久化媒体目录；传 `undefined` 时为纯内存适配器。 */
  mediaPath?: string
  transferChunkSize?: number
  eventIntervalMs?: number
  historySize?: number
  providerIdPrefix?: string
}

export interface Config {
  instanceId?: string
  mediaPath?: string
  transferChunkSize?: number
  eventIntervalMs?: number
  historySize?: number
  sync?: Partial<SyncConfig>
}

export const Config = z.object({
  instanceId: z.string(),
  mediaPath: z.string(),
  transferChunkSize: z.natural().min(1).default(64 * 1024),
  eventIntervalMs: z.natural().default(0),
  historySize: z.natural().default(10_000),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-static'
export const inject = ['imPlatform', 'imSticker']

export interface StaticMediaLocator {
  mediaId: string
}

const loadAsset = (rel: string): Uint8Array => new Uint8Array(readFileSync(new URL(rel, import.meta.url)))
const seededImage = loadAsset('./test-image.png')
const seededStrippedThumbnail = new Uint8Array(Buffer.from(
  'ASgcyhzwBzRjFTxoNoOKXaGHSrsK5BgYo2/WpjFx7VF0pAWo5YhGAykN7VKgUj5dv4tn+VV9o+UZAyad5WD94ZpXHYfMDs5Kgf7tU+hOCaslSwx5gP15qs3DEUXAdJIXfJ7cUpnYhQTwtFFKwXATssm9eCOmKjYksSe9FFAXPw==',
  'base64',
))
const seededImagePreview = expandTelegramStrippedThumbnail(seededStrippedThumbnail)
const staticStickerAsset = loadAsset('./assets/static.webp')
const videoStickerAsset = loadAsset('./assets/video.webm')
const gifStickerAsset = loadAsset('./assets/animated.gif')
const apngStickerAsset = loadAsset('./assets/animated.apng')

const OWNER_PERMISSIONS: IMConversationPermissions = {
  manageConversation: true, manageMembers: true, deleteAnyMessage: true,
  editAnyMessage: true, pinMessages: true, inviteMembers: true, manageAdministrators: true,
}

export function apply(ctx: Context, config: Config = {}): void {
  const id = resolvePlatformPluginId(ctx, 'static')
  const platform = new StaticPlatform({
    ...config,
    mediaPath: config.mediaPath?.trim() || undefined,
    eventIntervalMs: config.eventIntervalMs ?? 0,
    historySize: config.historySize ?? 10_000,
    providerIdPrefix: id,
  })
  ctx.imPlatform.register(platform, id, { sync: config.sync })
  ctx.imSticker.register(new StaticStickerProvider(`${id}:native`, true, id), `${id}:native`)
  ctx.imSticker.register(new StaticStickerProvider(`${id}:plugin`, false, id), `${id}:plugin`)
  ctx.effect(() => () => platform.stop())
}

/** 用于本地开发与契约测试的内存参考平台适配器。 */
export class StaticPlatform implements IMPlatform<StaticMediaLocator> {
  readonly platformKind = 'static'
  readonly capabilities: PlatformCapabilities = {
    history: true,
    sync: {
      readState: { read: true, write: true, events: true, partial: true, markAll: true },
      unreadMentions: { read: true, clear: true, events: true },
      unreadMark: { read: true, write: true, events: true },
      mute: { read: true, write: true, events: true, timed: true, direct: true, group: true, topic: true },
      archive: { read: true, write: true, events: true, direct: true, group: true },
      pin: { read: true, write: true, events: true, ordered: true },
      block: { read: true, write: true, events: true },
      drafts: { read: true, write: true, events: true },
    },
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
    conversations: { groups: true, channels: true, subchannels: true },
    members: { list: true, administrators: true, permissions: true, updateRoles: true },
    avatars: { users: true, conversations: true },
    messageActions: {
      delete: { own: { supported: true, maxAgeSeconds: 120 }, others: { supported: true } },
      edit: { mode: 'native' },
      forward: { mode: 'native', preservesAuthor: true },
    },
    stickers: { native: true, upload: true, formats: ['static', 'animated', 'video'] },
    reactions: { read: true, write: true, events: true, actorList: true, maxSelected: 11 },
  }

  private readonly _now: () => number
  private readonly _transferChunkSize: number
  private readonly _eventIntervalMs: number
  private readonly _historySize: number
  private readonly _instanceId: string
  private readonly _mediaPath?: string
  private readonly _providerIdPrefix: string
  private readonly _users = new Map<string, IMUser<StaticMediaLocator>>()
  private readonly _conversations = new Map<string, IMConversation<StaticMediaLocator>>()
  private readonly _messages = new Map<string, IMMessage<StaticMediaLocator>[]>()
  private readonly _readUpTo = new Map<string, string>()
  private readonly _conversationStates = new Map<string, IMConversationState>()
  private readonly _blockedUsers = new Set<string>()
  private readonly _drafts = new Map<string, IMDraft>()
  private readonly _memberRoles = new Map<string, Map<string, 'administrator' | 'member'>>()
  private readonly _media = new Map<string, Uint8Array>()
  private readonly _subscribers = new Map<string, Set<(event: IMEvent<StaticMediaLocator>) => void | Promise<void>>>()
  private readonly _timers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly _tickTails = new Map<string, Promise<void>>()
  private _sequence = 1_000
  private _demoSequence = 0

  constructor(options: StaticPlatformOptions = {}) {
    this._now = options.now ?? unixNow
    this._transferChunkSize = options.transferChunkSize ?? 64 * 1024
    this._eventIntervalMs = options.eventIntervalMs ?? 0
    this._historySize = Math.max(0, Math.trunc(options.historySize ?? 10_000))
    this._instanceId = options.instanceId ?? randomUUID()
    this._mediaPath = options.mediaPath
    this._providerIdPrefix = options.providerIdPrefix ?? 'static'
    if (this._mediaPath) mkdirSync(this._mediaPath, { recursive: true })
    this._seed()
    this._readUpTo.set('alice', 'direct:alice:1')
  }

  stop(): void {
    for (const timer of this._timers.values()) clearInterval(timer)
    this._timers.clear()
    this._subscribers.clear()
    this._tickTails.clear()
  }

  async getAccount() {
    return { credentials: {}, user: structuredClone(this._users.get('self')!) }
  }

  async subscribe(
    session: PlatformSession,
    handler: (event: IMEvent<StaticMediaLocator>) => void | Promise<void>,
  ): Promise<Unsubscribe> {
    const id = session.platformSessionId
    const handlers = this._subscribers.get(id) ?? new Set()
    handlers.add(handler)
    this._subscribers.set(id, handlers)
    this._startTimer(session)
    return () => {
      handlers.delete(handler)
      if (!handlers.size) {
        this._subscribers.delete(id)
        const timer = this._timers.get(id)
        if (timer) clearInterval(timer)
        this._timers.delete(id)
        this._tickTails.delete(id)
      }
    }
  }

  async getDialogs(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<StaticMediaLocator>> {
    const dialogs = [...this._conversations.values()].map((conversation): IMDialog<StaticMediaLocator> => {
      const messages = this._messages.get(conversation.id) ?? []
      const boundaryId = this._readUpTo.get(conversation.id)
      const boundary = boundaryId ? messages.findIndex((m) => m.id === boundaryId) : messages.length - 1
      const unreadCount = boundaryId ? messages.slice(boundary + 1).filter((m) => !m.outgoing).length : 0
      const state = this._conversationStates.get(conversation.id)
      return {
        conversation,
        unreadCount,
        lastMessage: messages.at(-1),
        readInboxMaxMessage: unreadCount && boundary >= 0 ? messages[boundary] : undefined,
        ...(state ? { state } : {}),
      }
    }).sort((a, b) => (b.lastMessage?.timestamp ?? 0) - (a.lastMessage?.timestamp ?? 0))
    const { items, nextCursor } = paginateStatic(dialogs, (d) => d.conversation.id, query)
    return { dialogs: structuredClone(items), nextCursor }
  }

  async getHistory(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMHistoryQuery = {},
  ): Promise<IMHistoryPage<StaticMediaLocator>> {
    this._requireConversation(conversation.id)
    const newestFirst = [...(this._messages.get(conversation.id) ?? [])].reverse()
    const anchor = query.after ? newestFirst.findIndex((m) => m.id === query.after!.id) : -1
    const candidates = query.after ? (anchor < 0 ? [] : newestFirst.slice(0, anchor)) : newestFirst
    const { items, nextCursor } = paginateStatic(candidates, (m) => m.id, {
      cursor: query.cursor,
      afterId: query.after ? undefined : query.before?.id,
      limit: query.limit,
    })
    return { messages: structuredClone(items), nextCursor }
  }

  async getUser(_session: PlatformSession, userId: string): Promise<IMUser<StaticMediaLocator> | null> {
    return structuredClone(this._users.get(userId) ?? null)
  }

  async markRead(_session: PlatformSession, target: IMReadTarget): Promise<void> {
    this._requireConversation(target.conversationId)
    const messages = this._messages.get(target.conversationId) ?? []
    const targetId = target.markAll ? messages.at(-1)?.id : target.messageId
    if (!targetId) {
      if (target.markAll) return
      throw new Error(`static read target not found: ${target.messageId}`)
    }
    const next = messages.findIndex((m) => m.id === targetId)
    if (next < 0) throw new Error(`static read target not found: ${targetId}`)
    const currentId = this._readUpTo.get(target.conversationId)
    const current = currentId ? messages.findIndex((m) => m.id === currentId) : -1
    if (next >= current) this._readUpTo.set(target.conversationId, targetId)
  }

  async updateConversationState(
    _session: PlatformSession,
    conversationId: string,
    patch: Pick<IMConversationState, 'mute' | 'archived' | 'pinned' | 'pinOrder' | 'unreadMark'>,
  ): Promise<void> {
    this._requireConversation(conversationId)
    this._conversationStates.set(conversationId, { ...this._conversationStates.get(conversationId), ...patch })
  }

  async clearUnreadMentions(_session: PlatformSession, conversationId: string): Promise<void> {
    const prev = this._conversationStates.get(conversationId)
    if (prev) this._conversationStates.set(conversationId, { ...prev, unreadMentions: { count: 0 } })
  }

  async getBlockedUsers(): Promise<string[]> {
    return [...this._blockedUsers]
  }

  async blockUser(_session: PlatformSession, userId: string, blocked: boolean): Promise<void> {
    if (blocked) this._blockedUsers.add(userId)
    else this._blockedUsers.delete(userId)
  }

  async setDraft(_session: PlatformSession, conversationId: string, draft: IMDraft | null): Promise<void> {
    this._requireConversation(conversationId)
    if (draft === null) this._drafts.delete(conversationId)
    else this._drafts.set(conversationId, structuredClone(draft))
  }

  async sendMessage(
    session: PlatformSession,
    conversation: IMConversationRef,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<StaticMediaLocator>> {
    const target = this._requireConversation(conversation.id)
    this._validateContent(content)
    const messageId = this._messageId(target.id)
    const { parts, mediaCount, mediaIndices } = await this._materializeParts(
      content, (i) => `${messageId}:media:${i}:${'m'.repeat(128)}`, options,
    )
    const sourceIds = mediaIndices.map((i) => `${messageId}:physical:${i}`)
    const message: IMMessage<StaticMediaLocator> = {
      id: messageId,
      sourceIds: sourceIds.length ? sourceIds : undefined,
      conversationId: target.id,
      senderId: session.userId,
      content: { parts },
      timestamp: this._now(),
      outgoing: true,
      groupId: mediaCount > 1 ? `${messageId}:group` : undefined,
    }
    this._append(message)
    if (target.id === 'group-b') {
      const mirror: IMMessage<StaticMediaLocator> = {
        id: `${messageId}:mirror:${'c'.repeat(128)}`,
        sourceIds: message.sourceIds?.map((id) => `${id}:mirror`),
        conversationId: 'group-c',
        senderId: 'mirror-user',
        content: structuredClone(message.content),
        timestamp: message.timestamp,
        groupId: message.groupId ? `${message.groupId}:mirror` : undefined,
        metadata: { mirroredFromConversationId: target.id, mirroredFromMessageId: message.id },
      }
      this._append(mirror)
      await this._dispatch(session, {
        type: 'message', conversation: this._requireConversation('group-c'), message: mirror,
      })
    }
    return structuredClone(message)
  }

  async getConversationMember(
    session: PlatformSession,
    conversation: IMConversationRef,
    userId: string,
  ): Promise<IMConversationMember<StaticMediaLocator> | null> {
    const page = await this.getConversationMembers(session, conversation, { limit: 500 })
    return page.members.find((m) => m.user.id === userId) ?? null
  }

  async getConversationMembers(
    session: PlatformSession,
    conversation: IMConversationRef,
    query: IMPageQuery = {},
  ): Promise<IMConversationMemberPage<StaticMediaLocator>> {
    const target = this._requireConversation(conversation.id)
    const uniqueIds = [...new Set(target.kind === 'direct' ? [session.userId, target.id] : [session.userId, 'alice', 'bob', 'carol'])]
    const members = uniqueIds.flatMap((id): IMConversationMember<StaticMediaLocator>[] => {
      const user = id === session.userId
        ? {
            id,
            firstName: typeof session.metadata.firstName === 'string' ? session.metadata.firstName : 'Static User',
            lastName: typeof session.metadata.lastName === 'string' ? session.metadata.lastName : undefined,
            username: typeof session.metadata.username === 'string' ? session.metadata.username : undefined,
            avatar: this._avatar(`user:${id}`),
          }
        : this._users.get(id)
      if (!user) return []
      const owner = id === session.userId
      const configuredRole = this._memberRoles.get(target.id)?.get(id)
      const admin = !owner && (configuredRole === 'administrator'
        || (configuredRole === undefined && id === (session.userId === 'alice' ? 'bob' : 'alice')))
      const elevated = owner || admin
      return [{
        user,
        role: owner ? 'owner' : admin ? 'administrator' : 'member',
        permissions: {
          manageConversation: elevated, manageMembers: elevated, deleteAnyMessage: elevated,
          editAnyMessage: owner, pinMessages: elevated, inviteMembers: true, manageAdministrators: owner,
        },
        joinedAt: 1_600_000_000,
        title: admin ? 'Moderator' : undefined,
      }]
    })
    const { items, nextCursor, total } = paginateStatic(members, (m) => m.user.id, query)
    return { members: structuredClone(items), total, nextCursor }
  }

  async setConversationMemberRole(
    session: PlatformSession,
    conversation: IMConversationRef,
    userId: string,
    role: 'administrator' | 'member',
  ): Promise<void> {
    const target = this._requireConversation(conversation.id)
    if (target.kind === 'direct') throw new Error('member roles require a group conversation')
    if (userId === session.userId) throw new Error('the conversation owner role cannot be changed')
    if (!await this.getConversationMember(session, conversation, userId)) throw new Error('conversation member not found')
    const roles = this._memberRoles.get(target.id) ?? new Map<string, 'administrator' | 'member'>()
    roles.set(userId, role)
    this._memberRoles.set(target.id, roles)
  }

  async deleteMessages(
    _session: PlatformSession,
    conversation: IMConversationRef,
    messageIds: readonly string[],
    _options: IMDeleteMessagesOptions,
  ): Promise<void> {
    const target = this._requireConversation(conversation.id)
    const requested = new Set(messageIds)
    this._messages.set(target.id, (this._messages.get(target.id) ?? []).filter((m) =>
      !requested.has(m.id) && !m.sourceIds?.some((id) => requested.has(id))))
  }

  async editMessage(
    _session: PlatformSession,
    target: IMMessageTarget,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<StaticMediaLocator>> {
    const messages = this._messages.get(this._requireConversation(target.conversationId).id) ?? []
    const index = messages.findIndex((m) =>
      m.id === target.messageId || m.id === target.targetId || m.sourceIds?.includes(target.targetId))
    if (index < 0) throw new Error(`static edit target not found: ${target.targetId}`)
    this._validateContent(content)
    const original = messages[index]!
    const { parts } = await this._materializeParts(content, (i) => `${original.id}:edit:${++this._sequence}:${i}`, options)
    const edited = { ...original, content: { parts }, metadata: { ...(original.metadata ?? {}), editedAt: this._now() } }
    messages[index] = edited
    return structuredClone(edited)
  }

  async forwardMessages(
    session: PlatformSession,
    from: IMConversationRef,
    messageIds: readonly string[],
    to: IMConversationRef,
    options: IMForwardMessagesOptions = {},
  ): Promise<IMMessage<StaticMediaLocator>[]> {
    const sources = this._messages.get(this._requireConversation(from.id).id) ?? []
    const destination = this._requireConversation(to.id)
    const forwarded = messageIds.map((id, index) => {
      const source = sources.find((m) => m.id === id || m.sourceIds?.includes(id))
      if (!source) throw new Error(`static forward source not found: ${id}`)
      const stored = options.sourceMessages?.[index] as IMMessage<StaticMediaLocator> | undefined
      const output: IMMessage<StaticMediaLocator> = {
        ...structuredClone(source),
        ...(stored ? { content: structuredClone(stored.content) } : {}),
        id: this._messageId(destination.id), sourceIds: undefined,
        conversationId: destination.id, senderId: session.userId, timestamp: this._now(), outgoing: true,
        metadata: {
          ...(source.metadata ?? {}), forwardedFromConversationId: from.id,
          forwardedFromMessageId: source.id, forwardAuthorPreserved: !options.dropAuthor,
        },
      }
      this._append(output)
      return output
    })
    return structuredClone(forwarded)
  }

  async *downloadMedia(
    _session: PlatformSession,
    media: IMMedia<StaticMediaLocator>,
    options: IMDownloadOptions = {},
  ): AsyncIterable<Uint8Array> {
    const mediaId = isPlainObject(media.locator) ? media.locator.mediaId : media.id
    if (typeof mediaId !== 'string') throw new Error('static media locator is invalid')
    const stored = this._loadMedia(mediaId)
    if (!stored) throw new Error(`static media not found: ${mediaId}`)
    const offset = Math.max(0, options.offset ?? 0)
    const selected = stored.subarray(offset, Math.min(stored.length, offset + (options.limit ?? stored.length)))
    yield* streamResponseSlice(
      new Response(selected as BodyInit),
      { ...options, offset: 0, limit: selected.length },
      { chunkSize: this._transferChunkSize },
    )
  }

  async setMessageReactions(
    session: PlatformSession,
    target: IMMessageTarget,
    reactionKeys: readonly string[],
  ): Promise<IMReactionContext> {
    const messages = this._messages.get(target.conversationId) ?? []
    const message = messages.find((item) => item.id === target.messageId || item.sourceIds?.includes(target.targetId))
    if (!message) throw new Error(`static reaction target not found: ${target.targetId}`)
    const context = await this.getAvailableReactions(session, target)
    const allowed = new Set(context.available.map((d) => d.key))
    if (reactionKeys.some((key) => !allowed.has(key))) throw new Error('static reaction is not available')
    const previous = new Map(context.reactions.map((r) => [r.key, r]))
    const selected = new Set(reactionKeys)
    const reactions = [...new Set([...previous.keys(), ...selected])].flatMap((key) => {
      const existing = previous.get(key)
      const isSelected = selected.has(key)
      const count = Math.max(0, (existing?.count ?? 0) + Number(isSelected) - Number(existing?.selected ?? false))
      if (!count && !isSelected) return []
      return [{
        key, count, selected: isSelected,
        recentActors: isSelected
          ? [{ userId: session.userId, timestamp: this._now() }]
          : (existing?.recentActors ?? []).filter((actor) => actor.userId !== session.userId),
      }]
    })
    message.reactionContext = { ...context, reactions }
    return structuredClone(message.reactionContext)
  }

  async getAvailableReactions(_session: PlatformSession, target: IMReactionTarget): Promise<IMReactionContext> {
    const message = target.messageId
      ? (this._messages.get(target.conversationId) ?? []).find((item) => item.id === target.messageId)
      : undefined
    return {
      available: reactionDefinitions(target.conversationId, target.messageId),
      reactions: structuredClone(message?.reactionContext?.reactions ?? []),
      maxSelected: target.messageId === 'lab:reaction:limited' ? 2 : target.conversationId === 'reaction-sticker-lab' ? 11 : 3,
    }
  }

  getMessageReactions(session: PlatformSession, target: IMMessageTarget): Promise<IMReactionContext> {
    return this.getAvailableReactions(session, target)
  }

  async *downloadReactionResource(
    _session: PlatformSession,
    resource: IMReactionResource,
    options: IMDownloadOptions = {},
  ): AsyncIterable<Uint8Array> {
    const bytes = isPlainObject(resource.locator) && resource.locator.asset === 'video' ? videoStickerAsset : staticStickerAsset
    const offset = Math.max(0, options.offset ?? 0)
    yield bytes.subarray(offset, offset + (options.limit ?? bytes.length))
  }

  async emitReactions(
    session: PlatformSession,
    conversation: IMConversation<StaticMediaLocator>,
    messageId: string,
    context: IMReactionContext,
    eventId = `reaction:${messageId}:${this._now()}`,
  ): Promise<void> {
    const message = (this._messages.get(conversation.id) ?? []).find((item) => item.id === messageId)
    if (!message) throw new Error(`static reaction target not found: ${messageId}`)
    message.reactionContext = structuredClone(context)
    await this._dispatch(session, {
      type: 'message-reactions', eventId, conversation,
      target: { conversationId: conversation.id, messageId, targetId: messageId },
      context, timestamp: this._now(),
    })
  }

  async emitMessage(
    session: PlatformSession,
    conversation: IMConversation<StaticMediaLocator>,
    message: IMMessage<StaticMediaLocator>,
  ): Promise<void> {
    this._conversations.set(conversation.id, structuredClone(conversation))
    this._append(structuredClone(message))
    await this._dispatch(session, { type: 'message', conversation, message })
  }

  async emitRead(session: PlatformSession, conversationId: string, upToMessageId: string): Promise<void> {
    await this.markRead(session, { conversationId, messageId: upToMessageId })
    await this._dispatch(session, { type: 'read', conversationId, upToMessageId })
  }

  async tick(session: PlatformSession): Promise<void> {
    const conversation = this._requireConversation('group-a')
    const active = [...(this._messages.get(conversation.id) ?? [])]
    const sequence = ++this._demoSequence
    const timestamp = this._now()
    const created = textMessage(
      `group-a:live:${this._instanceId}:${sequence}:${'n'.repeat(128)}`,
      conversation.id, sequence % 2 ? 'alice' : 'bob', `Group A live message ${sequence}`, timestamp,
    )
    this._append(created)
    await this._dispatch(session, { type: 'message', conversation, message: created })

    const editTarget = active.at(-1)
    if (editTarget) {
      const edited: IMMessage<StaticMediaLocator> = {
        ...structuredClone(editTarget),
        content: { parts: [{ type: 'text', text: `Group A edited message ${sequence}` }] },
        metadata: { ...(editTarget.metadata ?? {}), revision: sequence },
      }
      this._append(edited)
      await this._dispatch(session, {
        type: 'message-edit', eventId: `group-a:edit:${this._instanceId}:${sequence}`, conversation, message: edited,
      })
    }

    const deleteTarget = active[0]
    if (deleteTarget) {
      this._messages.set(conversation.id, (this._messages.get(conversation.id) ?? []).filter((m) => m.id !== deleteTarget.id))
      await this._dispatch(session, {
        type: 'message-delete', eventId: `group-a:delete:${this._instanceId}:${sequence}`,
        conversation, messageIds: [deleteTarget.id], timestamp,
      })
    }
  }

  mediaBytes(mediaId: string): Uint8Array | undefined {
    return this._loadMedia(mediaId)?.slice()
  }

  private async _materializeParts(
    content: IMMessageInput,
    makeMediaId: (index: number) => string,
    options: IMTransferOptions,
  ): Promise<{ parts: IMMessageContent<StaticMediaLocator>['parts'], mediaCount: number, mediaIndices: number[] }> {
    const parts: IMMessageContent<StaticMediaLocator>['parts'] = []
    const mediaIndices: number[] = []
    let mediaCount = 0
    for (const part of content.parts) {
      if (part.type === 'text') {
        parts.push({ ...part })
      } else if (part.type === 'sticker') {
        parts.push({ type: 'sticker', sticker: await this._consumeSticker(part.sticker, options, mediaCount++) })
      } else {
        const index = mediaCount++
        const bytes = await readMediaSource(part.media.source, index, options)
        const mediaId = makeMediaId(index)
        this._storeMedia(mediaId, bytes)
        const dims = part.media.kind === 'image' ? readImageDimensions(bytes) : undefined
        parts.push({
          type: 'media',
          media: {
            id: mediaId, kind: part.media.kind, name: part.media.name, mimeType: part.media.mimeType,
            size: bytes.length, width: part.media.width ?? dims?.width, height: part.media.height ?? dims?.height,
            locator: { mediaId },
          },
        })
        mediaIndices.push(index)
      }
    }
    return { parts, mediaCount, mediaIndices }
  }

  private _append(message: IMMessage<StaticMediaLocator>): void {
    const messages = this._messages.get(message.conversationId) ?? []
    const existing = messages.findIndex((item) => item.id === message.id || item.sourceIds?.some((id) => message.sourceIds?.includes(id)))
    if (existing >= 0) messages[existing] = message
    else messages.push(message)
    messages.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
    this._messages.set(message.conversationId, messages)
  }

  private _startTimer(session: PlatformSession): void {
    const id = session.platformSessionId
    if (this._eventIntervalMs <= 0 || this._timers.has(id)) return
    const timer = setInterval(() => {
      const previous = this._tickTails.get(id) ?? Promise.resolve()
      const current = previous.catch(() => {}).then(() => this.tick(session))
      this._tickTails.set(id, current)
      current.finally(() => {
        if (this._tickTails.get(id) === current) this._tickTails.delete(id)
      }).catch(() => {})
    }, this._eventIntervalMs)
    timer.unref()
    this._timers.set(id, timer)
  }

  private async _dispatch(session: PlatformSession, event: IMEvent<StaticMediaLocator>): Promise<void> {
    const handlers = [...(this._subscribers.get(session.platformSessionId) ?? [])]
    await Promise.all(handlers.map((handler) => handler(structuredClone(event))))
  }

  private _requireConversation(id: string): IMConversation<StaticMediaLocator> {
    const conversation = this._conversations.get(id)
    if (!conversation) throw new Error(`static conversation not found: ${id}`)
    return conversation
  }

  private _validateContent(content: IMMessageInput): void {
    const text = content.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    const media = content.parts.filter((part) => part.type === 'media').length
    const stickers = content.parts.filter((part) => part.type === 'sticker').length
    if (!text && !media && !stickers) throw new Error('static message is empty')
    if (Array.from(text).length > this.capabilities.send.maxTextLength) throw new Error('static message is too long')
    if (media > this.capabilities.send.maxMedia) throw new Error('static message has too many media parts')
    if (stickers > 1) throw new Error('static message has too many stickers')
  }

  private async _consumeSticker(input: IMStickerSendPlan, options: IMTransferOptions, mediaIndex: number): Promise<IMSticker> {
    if (input.type === 'native') {
      const ref = isPlainObject(input.reference) ? input.reference : {}
      const format = ref.format === 'video' ? 'video' : 'static'
      return {
        providerId: input.providerId, stickerId: input.stickerId, packId: input.packId, format,
        mimeType: typeof ref.mimeType === 'string' ? ref.mimeType : stickerMimeType(format),
        width: 512, height: 512,
        emoji: Array.isArray(ref.emoji) ? ref.emoji.filter((item): item is string => typeof item === 'string') : ['🙂'],
        locator: input.reference,
      }
    }
    const bytes = await readMediaSource(input.source, mediaIndex, options)
    const mediaId = `sticker:${input.providerId}:${input.stickerId}`
    this._storeMedia(mediaId, bytes)
    return {
      providerId: input.providerId, stickerId: input.stickerId, packId: input.packId,
      format: input.format, mimeType: input.mimeType, width: input.width, height: input.height,
      size: bytes.length, emoji: input.emoji, locator: { mediaId },
    }
  }

  private _messageId(conversationId: string): string {
    return `static:${this._instanceId}:${conversationId}:${++this._sequence}:${'x'.repeat(256)}`
  }

  private _avatar(owner: string): IMMedia<StaticMediaLocator> {
    const mediaId = `avatar:${owner}`
    if (!this._loadMedia(mediaId)) this._storeMedia(mediaId, seededImage)
    return {
      id: mediaId, kind: 'image', name: `${owner.replaceAll(':', '-')}.png`, mimeType: 'image/png',
      size: seededImage.length, width: 1240, height: 1754, locator: { mediaId },
    }
  }

  private _seed(): void {
    const userRows: Array<[string, string, string, string?]> = [
      ['alice', 'Alice', 'alice', 'Static Alice signature'],
      ['bob', 'Bob', 'bob'],
      ['carol', 'Carol', 'carol'],
      ['mirror-user', 'Mirror User', 'mirror_user'],
      ['self', 'Static User', 'static_user', 'Static self signature'],
    ]
    for (const [id, firstName, username, about] of userRows) {
      this._users.set(id, { id, firstName, username, ...(about ? { about } : {}), avatar: this._avatar(`user:${id}`) })
    }
    const conversations: IMConversation<StaticMediaLocator>[] = [
      { id: 'alice', kind: 'direct', title: 'Alice', avatar: this._avatar('user:alice') },
      { id: 'bob', kind: 'direct', title: 'Bob', avatar: this._avatar('user:bob') },
      { id: 'qq-group', kind: 'group', title: 'Static QQ Group', avatar: this._avatar('conversation:qq-group'), metadata: { participantsCount: 4 } },
      { id: 'group-a', kind: 'group', title: 'Group A - Live Mutations', metadata: { participantsCount: 3 } },
      { id: 'group-b', kind: 'group', title: 'Group B - Mirror Source', metadata: { participantsCount: 3 } },
      { id: 'group-c', kind: 'group', title: 'Group C - Mirror Target', metadata: { participantsCount: 4, linkedConversationId: 'group-b' } },
      { id: 'group-d', kind: 'group', title: 'Group D - Long History', metadata: { participantsCount: 3 } },
      { id: 'reaction-sticker-lab', kind: 'group', title: 'Reaction & Sticker Lab', metadata: { participantsCount: 4, reactionLab: true, participantIds: ['alice', 'bob', 'carol'] } },
      { id: 'discord-general', kind: 'channel', title: 'general', parentId: 'discord-category-chat', spaceId: 'discord-guild', metadata: { participantsCount: 12 } },
      { id: 'discord-support', kind: 'channel', title: 'support thread', parentId: 'discord-general', spaceId: 'discord-guild', metadata: { participantsCount: 4 } },
    ]
    for (const c of conversations) {
      if (c.kind !== 'direct') Object.assign(c, { selfRole: 'owner', selfPermissions: structuredClone(OWNER_PERMISSIONS) })
      this._conversations.set(c.id, c)
    }
    const seedTexts: Array<[string, string, string, string, number]> = [
      ['direct:alice:1', 'alice', 'alice', 'Hey there!', 1_700_000_000],
      ['direct:alice:2', 'alice', 'alice', 'How are you?', 1_700_000_100],
      ['direct:bob:1', 'bob', 'bob', 'Meeting at 3?', 1_700_000_200],
      ['group:1', 'qq-group', 'alice', 'Welcome to the group', 1_700_000_300],
      ['channel:1', 'discord-general', 'carol', 'General channel message', 1_700_000_500],
      ['channel:2', 'discord-support', 'alice', 'Support thread message', 1_700_000_600],
      ['group-a:seed:1', 'group-a', 'alice', 'Group A seed 1', 1_700_000_710],
      ['group-a:seed:2', 'group-a', 'bob', 'Group A seed 2', 1_700_000_720],
      ['group-a:seed:3', 'group-a', 'carol', 'Group A seed 3', 1_700_000_730],
      ['group-b:seed:1', 'group-b', 'alice', 'Messages sent here mirror to Group C', 1_700_000_610],
      ['group-c:seed:1', 'group-c', 'mirror-user', 'Waiting for Group B messages', 1_700_000_620],
    ]
    for (const row of seedTexts) this._append(textMessage(...row))
    this._append({
      ...textMessage('group:2', 'qq-group', 'bob', 'Group history works', 1_700_000_400),
      reactionContext: {
        available: reactionDefinitions('qq-group'), maxSelected: 3,
        reactions: [{ key: 'like', count: 2, selected: false, recentActors: [{ userId: 'alice', timestamp: 1_700_000_401 }] }],
      },
    })
    this._messages.set('group-d', Array.from({ length: this._historySize }, (_, i) => textMessage(
      `group-d:${String(i + 1).padStart(8, '0')}:${'h'.repeat(96)}`,
      'group-d', i % 2 ? 'alice' : 'bob', `Group D history message ${i + 1}`, 1_600_000_000 + i,
    )))
    const [imageId, imagePreviewId, fileId] = ['seed:image', 'seed:image:preview', 'seed:file']
    this._storeMedia(imageId, seededImage)
    this._storeMedia(imagePreviewId, seededImagePreview)
    this._storeMedia(fileId, new TextEncoder().encode('static seeded file'))
    this._append({
      id: 'group:album', sourceIds: ['group:album:photo', 'group:album:file'],
      conversationId: 'qq-group', senderId: 'carol', timestamp: 1_700_000_700, groupId: 'group:album:id',
      content: {
        parts: [
          { type: 'text', text: 'Seeded image and file' },
          {
            type: 'media',
            media: {
              id: imageId, kind: 'image', name: 'seed.png', mimeType: 'image/png',
              size: seededImage.length, width: 1240, height: 1754, strippedThumbnail: seededStrippedThumbnail,
              preview: { mimeType: 'image/jpeg', size: seededImagePreview.length, width: 28, height: 40, locator: { mediaId: imagePreviewId } },
              locator: { mediaId: imageId },
            },
          },
          { type: 'media', media: { id: fileId, kind: 'file', name: 'seed.txt', mimeType: 'text/plain', size: 18, locator: { mediaId: fileId } } },
        ],
      },
    })
    const labStickers: Array<[string, string, number, string]> = [
      ['lab:sticker:static', 'alice', 1_650_000_100, 'plugin-static'],
      ['lab:sticker:loose', 'bob', 1_650_000_105, 'loose-saved'],
      ['lab:sticker:video', 'carol', 1_650_000_110, 'plugin-video'],
      ['lab:sticker:gif', 'alice', 1_650_000_112, 'plugin-gif'],
      ['lab:sticker:apng', 'bob', 1_650_000_114, 'plugin-apng'],
      ['lab:sticker:saved-apng', 'carol', 1_650_000_116, 'loose-saved'],
    ]
    for (const [id, senderId, timestamp, stickerId] of labStickers) {
      this._append({ id, conversationId: 'reaction-sticker-lab', senderId, timestamp, content: { parts: [{ type: 'sticker', sticker: this._labSticker(stickerId) }] } })
    }
    this._append({
      ...textMessage('lab:reaction:standard', 'reaction-sticker-lab', 'alice', 'Standard reactions: 👍 ❤️ 😂 😢 🔥 🎉 👏 🤔 🤯', 1_650_000_120),
      reactionContext: {
        available: reactionDefinitions('reaction-sticker-lab'), maxSelected: 11,
        reactions: [
          { key: 'like', count: 3, recentActors: [{ userId: 'alice' }, { userId: 'bob' }] },
          { key: 'heart', count: 2, recentActors: [{ userId: 'carol' }] },
          { key: 'laugh', count: 4 }, { key: 'sad', count: 1 }, { key: 'fire', count: 5 },
          { key: 'party-emoji', count: 2 }, { key: 'clap', count: 3 }, { key: 'think', count: 1 }, { key: 'mindblown', count: 2 },
        ],
      },
    })
    this._append({
      ...textMessage('lab:reaction:custom', 'reaction-sticker-lab', 'bob', 'Custom reactions: static / video', 1_650_000_130),
      reactionContext: { available: reactionDefinitions('reaction-sticker-lab'), maxSelected: 11, reactions: [{ key: 'party', count: 2 }, { key: 'motion', count: 4 }] },
    })
    this._append({
      ...textMessage('lab:reaction:limited', 'reaction-sticker-lab', 'carol', 'This message only allows ❤️ and 👏', 1_650_000_140),
      reactionContext: { available: reactionDefinitions('reaction-sticker-lab', 'lab:reaction:limited'), maxSelected: 2, reactions: [] },
    })
  }

  private _labSticker(stickerId: string): IMSticker {
    const format: IMSticker['format'] = stickerId === 'plugin-video' ? 'video'
      : stickerId === 'plugin-static' ? 'static' : 'animated'
    const mimeType = stickerId === 'plugin-gif' ? 'image/gif' : format === 'animated' ? 'image/apng' : stickerMimeType(format)
    return {
      providerId: `${this._providerIdPrefix}:plugin`,
      stickerId,
      packId: stickerId === 'loose-saved' ? undefined : 'plugin-pack',
      format, mimeType, width: 512, height: 512,
      size: stickerAsset(format, mimeType).length,
      emoji: [format === 'video' ? '🎬' : format === 'animated' ? '🎞️' : '⭐'],
      version: 1,
    }
  }

  private _storeMedia(mediaId: string, bytes: Uint8Array): void {
    this._media.set(mediaId, bytes)
    if (!this._mediaPath) return
    const path = this._mediaFile(mediaId)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }

  private _loadMedia(mediaId: string): Uint8Array | undefined {
    const cached = this._media.get(mediaId)
    if (cached || !this._mediaPath) return cached
    const path = this._mediaFile(mediaId)
    if (!existsSync(path)) return undefined
    const bytes = new Uint8Array(readFileSync(path))
    this._media.set(mediaId, bytes)
    return bytes
  }

  private _mediaFile(mediaId: string): string {
    return join(this._mediaPath!, `${createHash('sha256').update(mediaId).digest('hex')}.bin`)
  }
}

export class StaticStickerProvider implements IMStickerProvider {
  readonly capabilities
  private readonly _pack: IMStickerPack
  private readonly _loose?: IMSticker

  constructor(private readonly _providerId: string, private readonly _native: boolean, ownerPlatformId?: string) {
    this.capabilities = { platformKinds: ['static'], search: true, ownerPlatformId }
    const kind = _native ? 'native' : 'plugin'
    this._pack = {
      providerId: _providerId,
      packId: `${kind}-pack`,
      title: _native ? 'Static Native Stickers' : 'Static Plugin Stickers',
      shortName: `static_${kind}`,
      version: 1,
      stickers: _native
        ? [this._sticker('native-smile', '🙂'), this._sticker('native-party', '🎉')]
        : [
            this._sticker('plugin-static', '⭐', 'static'),
            this._sticker('plugin-video', '🎬', 'video'),
            this._sticker('plugin-gif', '🎞️', 'animated', 'image/gif'),
            this._sticker('plugin-apng', '🖼️', 'animated', 'image/apng'),
          ],
    }
    if (!_native) {
      this._loose = { ...this._sticker('loose-saved', '💾', 'animated', 'image/apng'), packId: undefined, title: 'Platform Saved APNG Sticker' }
    }
  }

  async listPacks(_context: StickerProviderContext) {
    const { packId, title, shortName, version, stickers } = this._pack
    return { packs: [{ providerId: this._providerId, packId, title, shortName, count: stickers.length, version }] }
  }

  async getPack(_context: StickerProviderContext, packId: string) {
    return packId === this._pack.packId ? structuredClone(this._pack) : null
  }

  async getSticker(_context: StickerProviderContext, stickerId: string) {
    return structuredClone(this._pack.stickers.find((s) => s.stickerId === stickerId) ?? (this._loose?.stickerId === stickerId ? this._loose : null))
  }

  async listSavedStickers(_context: StickerProviderContext) {
    return { stickers: this._loose ? [structuredClone(this._loose)] : [] }
  }

  async search(_context: StickerProviderContext, query: { emoji?: string }) {
    return { stickers: structuredClone(this._pack.stickers.filter((s) => !query.emoji || s.emoji?.includes(query.emoji))) }
  }

  async openAsset(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset> {
    const bytes = stickerAsset(sticker.format, sticker.mimeType)
    return {
      mimeType: sticker.mimeType, size: bytes.length, width: sticker.width, height: sticker.height,
      source: { size: bytes.length, async *stream() { yield bytes.slice() } },
    }
  }

  async prepareSend(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerSendPlan | null> {
    if (!this._native) return null
    return {
      type: 'native', providerId: this._providerId, stickerId: sticker.stickerId, packId: sticker.packId,
      reference: { nativeStickerId: sticker.stickerId, format: sticker.format, mimeType: sticker.mimeType, emoji: sticker.emoji ?? [] },
    }
  }

  private _sticker(stickerId: string, emoji: string, format: IMSticker['format'] = 'static', mimeType = stickerMimeType(format)): IMSticker {
    return {
      providerId: this._providerId, stickerId, packId: this._pack?.packId ?? `${this._native ? 'native' : 'plugin'}-pack`,
      format, mimeType, width: 512, height: 512, size: stickerAsset(format, mimeType).length, emoji: [emoji], version: 1,
    }
  }
}

const emojiReactionDefinitions: IMReactionDefinition[] = [
  ['like', 'Like', '👍'], ['heart', 'Love', '❤️'], ['laugh', 'Laugh', '😂'],
  ['sad', 'Sad', '😢'], ['fire', 'Fire', '🔥'], ['party-emoji', 'Party', '🎉'],
  ['clap', 'Clap', '👏'], ['think', 'Thinking', '🤔'], ['mindblown', 'Mind Blown', '🤯'],
].map(([key, title, emoticon]) => ({ key, title, presentation: { type: 'emoji', emoticon } }))

const customReactionDefinitions: IMReactionDefinition[] = ([
  ['party', 'Lab Custom Static', 'lab-static', 'static', 'image/webp', staticStickerAsset.length, 'static'],
  ['motion', 'Lab Custom Video', 'lab-video', 'video', 'video/webm', videoStickerAsset.length, 'video'],
] as const).map(([key, title, alt, format, mimeType, size, asset]) => ({
  key, title,
  presentation: { type: 'custom', alt, resource: { version: 1, format, mimeType, width: 128, height: 128, size, locator: { asset } } },
}))

const pickEmoji = (...keys: string[]) => emojiReactionDefinitions.filter((item) => keys.includes(item.key))

function reactionDefinitions(conversationId: string, messageId?: string): IMReactionDefinition[] {
  if (messageId === 'lab:reaction:limited') return structuredClone(pickEmoji('heart', 'clap'))
  if (conversationId === 'reaction-sticker-lab') return structuredClone([...emojiReactionDefinitions, ...customReactionDefinitions])
  if (conversationId === 'group-d') return structuredClone([...emojiReactionDefinitions.slice(0, 2), ...customReactionDefinitions])
  if (conversationId === 'group-a') return structuredClone(pickEmoji('like', 'fire'))
  if (conversationId === 'qq-group') return structuredClone(pickEmoji('like', 'heart', 'laugh'))
  return structuredClone(emojiReactionDefinitions.slice(0, 2))
}

function stickerAsset(format: IMSticker['format'], mimeType = stickerMimeType(format)): Uint8Array {
  if (format === 'video') return videoStickerAsset
  if (format === 'animated') return mimeType === 'image/apng' ? apngStickerAsset : gifStickerAsset
  return staticStickerAsset
}

const stickerMimeType = (format: IMSticker['format']): string =>
  format === 'video' ? 'video/webm' : format === 'animated' ? 'image/gif' : 'image/webp'

function paginateStatic<T>(items: readonly T[], getId: (item: T) => string, query: { afterId?: string, cursor?: string, limit?: number }) {
  try {
    return slicePage(items, getId, query, { maxLimit: 100 })
  } catch (error) {
    throw error instanceof Error && error.message.startsWith('invalid cursor:')
      ? new Error(`invalid static cursor: ${query.cursor}`)
      : error
  }
}

function textMessage(id: string, conversationId: string, senderId: string, text: string, timestamp: number): IMMessage<StaticMediaLocator> {
  return { id, conversationId, senderId, timestamp, content: { parts: [{ type: 'text', text }] } }
}

function readImageDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  const probed = imageDimensions(bytes)
  if (probed || bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47
    || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return probed
  // Preserve compatibility with the 4-byte-header synthetic PNG fixture in platform-static.test.ts.
  const header = bytes.slice(0, 24)
  header.set([0x0d, 0x0a, 0x1a, 0x0a], 4)
  return imageDimensions(header)
}
