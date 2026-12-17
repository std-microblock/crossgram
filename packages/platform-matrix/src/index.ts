import type { Context, Logger } from 'cordis'
import { setTimeout as delay } from 'node:timers/promises'
import z from 'schemastery'
import {
  clampLimit, createSyncConfigSchema, formatError, isPlainObject, jsonEquals, KeyedQueue,
  normalizeSyncConfig, resolvePlatformPluginId, slicePage, streamResponseSlice, unixNow,
  type IMConversation, type IMConversationFolder, type IMConversationMember, type IMConversationMemberPage,
  type IMConversationRef, type IMConversationState, type IMDialog, type IMDialogPage, type IMDownloadOptions,
  type IMEvent, type IMHistoryPage, type IMHistoryQuery, type IMMarkReadResult, type IMMedia, type IMMessage,
  type IMMessageInput, type IMMessageTarget, type IMPageQuery, type IMPlatform, type IMReadTarget,
  type IMTextEntity, type IMTransferOptions, type IMUser, type PlatformCapabilities, type PlatformSession,
  type SyncConfig, type Unsubscribe,
} from '@mtproto-relay/bridge'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import { MatrixClient, MatrixHttpError, type MatrixClientOptions } from './client.js'
import type {
  MatrixDirectAccountData, MatrixEvent, MatrixJoinedRoom, MatrixMediaLocator, MatrixProfile,
  MatrixRoomMemberContent, MatrixRoomMessageContent, MatrixSyncResponse,
} from './types.js'

export interface Config {
  homeserver: string
  accessToken: string
  userId?: string
  /** HTTP(S) proxy used for Matrix Client-Server API and media requests. */
  proxy?: string
  syncTimeoutMs?: number
  requestTimeoutMs?: number
  sync?: Partial<SyncConfig>
  /** Test-only HTTP transport injection. */
  fetch?: typeof globalThis.fetch
}

export const Config = z.object({
  homeserver: z.string().required(),
  accessToken: z.string().role('secret').required(),
  userId: z.string(),
  proxy: z.string().role('secret'),
  syncTimeoutMs: z.natural().min(1).default(30_000),
  requestTimeoutMs: z.natural().min(1).default(30_000),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-matrix'
export const inject = ['imPlatform']

const MEDIA_MSGTYPES = new Set(['m.image', 'm.file', 'm.audio', 'm.video'])

export function apply(ctx: Context, config: Config): void {
  const id = resolvePlatformPluginId(ctx, 'matrix')
  ctx.effect(() => {
    const platform = new MatrixPlatform(config, ctx.logger('platform-matrix'))
    try {
      const unregister = ctx.imPlatform.register(platform, id, { sync: config.sync })
      return async () => { try { await unregister() } finally { await platform.stop() } }
    } catch (error) {
      void platform.stop().catch(() => {})
      throw error
    }
  }, `platform-matrix(${id})`)
}

export class MatrixPlatform implements IMPlatform<MatrixMediaLocator> {
  readonly platformKind = 'matrix'
  readonly capabilities: PlatformCapabilities = {
    history: true,
    sync: {
      readState: { read: true, write: true, events: true, partial: true, markAll: true },
      unreadMentions: { read: true, events: true },
      unreadMark: { read: true, write: true, events: true },
      mute: { read: true, write: true, events: true, direct: true, group: true },
      archive: { read: true, write: true, events: true, direct: true, group: true },
      pin: { read: true, write: true, events: true, ordered: true },
      folders: { read: true, write: true, events: true, memberKinds: ['direct', 'group', 'channel'], mutuallyExclusive: false },
      block: { read: true, write: true, events: true },
    },
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 60_000, maxMedia: 10 },
    conversations: { groups: true, channels: true, subchannels: false },
    members: { list: true, administrators: true, permissions: true },
    avatars: { users: true, conversations: true },
    messageActions: {
      delete: { own: { supported: true }, others: { supported: true } },
      edit: { mode: 'native' },
      forward: { mode: 'unsupported', preservesAuthor: false },
    },
  }

  readonly client: MatrixClient
  private readonly configuredUserId?: string
  private readonly syncTimeoutMs: number
  private readonly syncConfig: SyncConfig
  private readonly roomState = new Map<string, Map<string, MatrixEvent>>()
  private readonly directRoomIds = new Set<string>()
  private readonly ignoredUsers = new Set<string>()
  private readonly mutedRooms = new Set<string>()
  private readonly roomTags = new Map<string, Map<string, { order?: number }>>()
  private readonly roomUnreadMarks = new Map<string, boolean>()
  private readonly roomReadMarkers = new Map<string, string>()
  private readonly roomLastEventIds = new Map<string, string>()
  private readonly roomHighlights = new Map<string, number>()
  private readonly ignoredQueue = new KeyedQueue()
  private readonly folderQueue = new KeyedQueue()
  private hasPushRules = false
  private hasIgnoredUsers = false
  private readonly subscriptions = new Map<AbortController, Promise<void>>()
  private accountUserId?: string
  private stopped = false

  constructor(config: Config, private readonly logger?: Logger) {
    this.client = new MatrixClient(config satisfies MatrixClientOptions)
    this.configuredUserId = config.userId
    this.syncTimeoutMs = config.syncTimeoutMs ?? 30_000
    this.syncConfig = normalizeSyncConfig(config.sync)
  }

  async stop(): Promise<void> {
    this.stopped = true
    const running = [...this.subscriptions.values()]
    for (const controller of this.subscriptions.keys()) controller.abort()
    this.subscriptions.clear()
    await Promise.allSettled(running)
    await this.client.close()
  }

  async getAccount() {
    const userId = await this.getAccountUserId()
    return { credentials: {}, user: mapUser(userId, await this.fetchProfile(userId, {})) }
  }

  async subscribe(
    _session: PlatformSession,
    handler: (event: IMEvent<MatrixMediaLocator>) => void | Promise<void>,
  ): Promise<Unsubscribe> {
    if (this.stopped) throw new Error('Matrix platform has stopped')
    const userId = await this.getAccountUserId()
    if (this.stopped) throw new Error('Matrix platform has stopped')
    const controller = new AbortController()
    this.subscriptions.set(controller, Promise.resolve())
    let initial: MatrixSyncResponse
    try {
      initial = await this.client.sync({ timeout: 0, fullState: true, signal: controller.signal })
    } catch (error) {
      this.subscriptions.delete(controller)
      throw error
    }
    if (controller.signal.aborted || this.stopped) {
      this.subscriptions.delete(controller)
      throw controller.signal.reason ?? new Error('Matrix platform has stopped')
    }
    this.ingestGlobalAccountData(initial.account_data?.events ?? [])
    for (const [roomId, room] of Object.entries(initial.rooms?.join ?? {})) {
      this.ingestState(roomId, room.state?.events ?? [])
      this.ingestRoomAccountData(roomId, room.account_data?.events ?? [])
      this.ingestRoomEphemeral(roomId, room.ephemeral?.events ?? [], userId)
      if (typeof room.unread_notifications?.highlight_count === 'number') {
        this.roomHighlights.set(roomId, room.unread_notifications.highlight_count)
      }
      const last = [...(room.timeline?.events ?? [])].reverse().find((ev) => ev.event_id && ev.state_key === undefined)
      if (last?.event_id) this.roomLastEventIds.set(roomId, last.event_id)
    }
    let since = initial.next_batch
    const running = (async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await this.client.sync({ since, timeout: this.syncTimeoutMs, signal: controller.signal })
          since = response.next_batch
          await this.dispatchSync(response, userId, handler)
        } catch (error) {
          if (controller.signal.aborted) return
          this.logger?.warn('Matrix sync failed: %s', formatError(error, true))
          await delay(1_000, undefined, { signal: controller.signal }).catch(() => undefined)
        }
      }
    })().finally(() => { this.subscriptions.delete(controller) })
    this.subscriptions.set(controller, running)
    return async () => {
      this.subscriptions.delete(controller)
      controller.abort()
      await running
    }
  }

  async getDialogs(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<MatrixMediaLocator>> {
    const userId = await this.getAccountUserId()
    const response = await this.client.sync({ timeout: 0, fullState: true })
    this.ingestGlobalAccountData(response.account_data?.events ?? [])
    const dialogs: IMDialog<MatrixMediaLocator>[] = []
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      this.ingestState(roomId, room.state?.events ?? [])
      this.ingestRoomAccountData(roomId, room.account_data?.events ?? [])
      this.ingestRoomEphemeral(roomId, room.ephemeral?.events ?? [], userId)
      if (typeof room.unread_notifications?.highlight_count === 'number') {
        this.roomHighlights.set(roomId, room.unread_notifications.highlight_count)
      }
      const lastMessage = [...(room.timeline?.events ?? [])].reverse()
        .map((event) => this.mapTimelineMessage(roomId, event))
        .find((message): message is IMMessage<MatrixMediaLocator> => Boolean(message))
      if (lastMessage) this.roomLastEventIds.set(roomId, lastMessage.id)
      const state = this.buildRoomState(roomId)
      const readId = this.roomReadMarkers.get(roomId)
      const readInboxMaxMessage = readId
        ? (room.timeline?.events ?? []).map((ev) => ev.event_id === readId ? this.mapTimelineMessage(roomId, ev) : undefined).find(Boolean)
        : undefined
      dialogs.push({
        conversation: this.buildConversation(roomId, room),
        unreadCount: room.unread_notifications?.notification_count ?? 0,
        ...(state ? { state } : {}),
        ...(readInboxMaxMessage ? { readInboxMaxMessage } : {}),
        lastMessage,
      })
    }
    dialogs.sort((left, right) => (right.lastMessage?.timestamp ?? 0) - (left.lastMessage?.timestamp ?? 0))
    const page = slicePage(dialogs, (dialog) => dialog.conversation.id, query)
    return { dialogs: page.items, total: page.total, nextCursor: page.nextCursor }
  }

  async getHistory(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMHistoryQuery = {},
  ): Promise<IMHistoryPage<MatrixMediaLocator>> {
    let from = query.cursor
    const anchor = query.before?.id ?? query.after?.id
    if (!from && anchor) {
      const context = await this.client.getEventContext(conversation.id, anchor)
      from = query.after ? context.end : context.start
    }
    const response = await this.client.getMessages(conversation.id, {
      from, dir: query.after ? 'f' : 'b', limit: clampLimit(query.limit),
    })
    this.ingestState(conversation.id, response.state ?? [])
    return {
      messages: response.chunk.flatMap((event) => {
        const message = this.mapTimelineMessage(conversation.id, event)
        return message ? [message] : []
      }),
      nextCursor: response.end,
    }
  }

  async getMessage(
    _session: PlatformSession,
    conversation: IMConversationRef,
    messageId: string,
  ): Promise<IMMessage<MatrixMediaLocator> | null> {
    return this.mapTimelineMessage(conversation.id, await this.client.getEvent(conversation.id, messageId)) ?? null
  }

  async sendMessage(
    session: PlatformSession,
    conversation: IMConversationRef,
    content: IMMessageInput,
    options: IMTransferOptions = {},
  ): Promise<IMMessage<MatrixMediaLocator>> {
    const sourceIds: string[] = []
    const parts: IMMessage<MatrixMediaLocator>['content']['parts'] = []
    const reply = replyRelatesTo(content.replyToId)
    for (const [index, part] of content.parts.entries()) {
      if (part.type === 'text') {
        sourceIds.push(await this.client.sendEvent(conversation.id, 'm.room.message', { msgtype: 'm.text', body: part.text, ...reply }))
        parts.push({ type: 'text', text: part.text, entities: part.entities })
      } else if (part.type === 'media') {
        const { media } = part
        let transferredBytes = 0
        const mxc = await this.client.upload(media.source.stream({ signal: options.signal }), {
          filename: media.name, contentType: media.mimeType, signal: options.signal,
          onChunk: async (size) => {
            transferredBytes += size
            await options.onProgress?.({ phase: 'upload', mediaIndex: index, transferredBytes, totalBytes: media.source.size })
          },
        })
        sourceIds.push(await this.client.sendEvent(conversation.id, 'm.room.message', { ...mediaContent(media, mxc), ...reply }))
        const { source, origin: _origin, preview: _preview, ...rest } = media
        parts.push({ type: 'media', media: { ...rest, id: mxc, size: media.size ?? source.size, locator: { mxc } } })
      } else {
        throw new Error('Matrix native stickers are not supported')
      }
    }
    if (!sourceIds.length) throw new Error('Matrix cannot send an empty message')
    return {
      id: sourceIds[0]!, sourceIds, conversationId: conversation.id, senderId: session.userId,
      content: { parts }, timestamp: unixNow(), outgoing: true, replyToId: content.replyToId,
    }
  }

  async editMessage(
    session: PlatformSession,
    target: IMMessageTarget,
    content: IMMessageInput,
  ): Promise<IMMessage<MatrixMediaLocator>> {
    const [part] = content.parts
    if (content.parts.length !== 1 || part?.type !== 'text') {
      throw new Error('Matrix edits currently support exactly one text part')
    }
    await this.client.sendEvent(target.conversationId, 'm.room.message', {
      msgtype: 'm.text',
      body: `* ${part.text}`,
      'm.new_content': { msgtype: 'm.text', body: part.text },
      'm.relates_to': { rel_type: 'm.replace', event_id: target.targetId },
    } satisfies MatrixRoomMessageContent)
    return {
      id: target.messageId, sourceIds: [target.targetId], conversationId: target.conversationId,
      senderId: session.userId, timestamp: unixNow(), outgoing: true,
      content: { parts: [{ type: 'text', text: part.text, entities: part.entities }] },
    }
  }

  async deleteMessages(_session: PlatformSession, conversation: IMConversationRef, messageIds: readonly string[]): Promise<void> {
    await Promise.all([...new Set(messageIds)].map((eventId) => this.client.redactEvent(conversation.id, eventId)))
  }

  async markRead(_session: PlatformSession, target: IMReadTarget): Promise<IMMarkReadResult | void> {
    const eventId = target.markAll
      ? (this.roomLastEventIds.get(target.conversationId) ?? target.messageId)
      : (target.messageId ?? this.roomLastEventIds.get(target.conversationId))
    if (!eventId) return
    await this.client.markRead(target.conversationId, eventId)
    this.roomReadMarkers.set(target.conversationId, eventId)
    if (this.syncConfig.unreadMark && this.roomUnreadMarks.get(target.conversationId) === true) {
      const userId = await this.getAccountUserId()
      await this.client.setRoomAccountData(userId, target.conversationId, 'm.marked_unread', { unread: false })
      this.roomUnreadMarks.set(target.conversationId, false)
    }
    return { readMessageId: eventId }
  }

  async updateConversationState(
    _session: PlatformSession,
    conversationId: string,
    patch: Pick<IMConversationState, 'mute' | 'archived' | 'pinned' | 'pinOrder' | 'unreadMark'>,
  ): Promise<void> {
    const userId = await this.getAccountUserId()
    if (patch.mute !== undefined) {
      if (patch.mute.muted) {
        await this.client.setPushRule(conversationId, {
          conditions: [{ kind: 'event_match', key: 'room_id', pattern: conversationId }],
          actions: [],
        })
        this.mutedRooms.add(conversationId)
      } else {
        await ignoreMatrixNotFound(() => this.client.deletePushRule(conversationId))
        this.mutedRooms.delete(conversationId)
      }
      this.hasPushRules = true
    }
    if (patch.archived !== undefined) {
      const tags = this.ensureRoomTags(conversationId)
      if (patch.archived) {
        await this.client.setRoomTag(userId, conversationId, 'm.lowpriority', {})
        tags.set('m.lowpriority', {})
      } else {
        await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, conversationId, 'm.lowpriority'))
        tags.delete('m.lowpriority')
      }
    }
    if (patch.pinned !== undefined) {
      const tags = this.ensureRoomTags(conversationId)
      if (patch.pinned) {
        const content = patch.pinOrder !== undefined ? { order: patch.pinOrder } : {}
        await this.client.setRoomTag(userId, conversationId, 'm.favourite', content)
        tags.set('m.favourite', content)
      } else {
        await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, conversationId, 'm.favourite'))
        tags.delete('m.favourite')
      }
    }
    if (patch.unreadMark !== undefined) {
      await this.client.setRoomAccountData(userId, conversationId, 'm.marked_unread', { unread: patch.unreadMark })
      this.roomUnreadMarks.set(conversationId, patch.unreadMark)
    }
  }

  async getBlockedUsers(): Promise<string[]> {
    const userId = await this.getAccountUserId()
    if (!this.hasIgnoredUsers) {
      const raw = await ignoreMatrixNotFound(() => this.client.getAccountData<{ ignored_users?: Record<string, unknown> }>(userId, 'm.ignored_user_list'))
      this.ignoredUsers.clear()
      if (isPlainObject(raw?.ignored_users)) {
        for (const uid of Object.keys(raw.ignored_users)) this.ignoredUsers.add(uid)
      }
      this.hasIgnoredUsers = true
    }
    return [...this.ignoredUsers]
  }

  blockUser(_session: PlatformSession, targetUserId: string, blocked: boolean): Promise<void> {
    return this.ignoredQueue.run('ignored', async () => {
      const userId = await this.getAccountUserId()
      const current = await ignoreMatrixNotFound(() => this.client.getAccountData<{ ignored_users?: Record<string, unknown> }>(userId, 'm.ignored_user_list'))
      const ignored: Record<string, Record<string, never>> = {}
      if (isPlainObject(current?.ignored_users)) {
        for (const uid of Object.keys(current.ignored_users)) ignored[uid] = {}
      }
      if (blocked) ignored[targetUserId] = {}
      else delete ignored[targetUserId]
      await this.client.setAccountData(userId, 'm.ignored_user_list', { ignored_users: ignored })
      this.ignoredUsers.clear()
      for (const uid of Object.keys(ignored)) this.ignoredUsers.add(uid)
      this.hasIgnoredUsers = true
    })
  }

  async getFolders(): Promise<IMConversationFolder[]> {
    return this.mapCustomTagFolders()
  }

  upsertFolder(_session: PlatformSession, input: { id?: string, title: string, memberIds: readonly string[] }): Promise<IMConversationFolder> {
    return this.folderQueue.run('folders', async () => {
      const userId = await this.getAccountUserId()
      const oldTag = input.id?.startsWith('u.') ? input.id : undefined
      const title = input.title.trim() || 'Folder'
      const nextTag = `u.${title}`
      const desired = new Set(input.memberIds)
      const previousMembers = new Set<string>()
      for (const [roomId, tags] of this.roomTags) {
        if ((oldTag && tags.has(oldTag)) || tags.has(nextTag)) previousMembers.add(roomId)
      }
      for (const roomId of desired) {
        const tags = this.ensureRoomTags(roomId)
        if (!tags.has(nextTag)) {
          await this.client.setRoomTag(userId, roomId, nextTag, {})
          tags.set(nextTag, {})
        }
        if (oldTag && oldTag !== nextTag && tags.has(oldTag)) {
          await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, roomId, oldTag))
          tags.delete(oldTag)
        }
      }
      for (const roomId of previousMembers) {
        if (desired.has(roomId)) continue
        const tags = this.ensureRoomTags(roomId)
        if (oldTag && tags.has(oldTag)) {
          await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, roomId, oldTag))
          tags.delete(oldTag)
        }
        if (tags.has(nextTag)) {
          await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, roomId, nextTag))
          tags.delete(nextTag)
        }
      }
      return { id: nextTag, title, memberIds: [...desired] }
    })
  }

  deleteFolder(_session: PlatformSession, folderId: string): Promise<void> {
    return this.folderQueue.run('folders', async () => {
      const tag = folderId.startsWith('u.') ? folderId : `u.${folderId}`
      const userId = await this.getAccountUserId()
      for (const [roomId, tags] of this.roomTags) {
        if (!tags.has(tag)) continue
        await ignoreMatrixNotFound(() => this.client.deleteRoomTag(userId, roomId, tag))
        tags.delete(tag)
      }
    })
  }

  async getUser(_session: PlatformSession, userId: string): Promise<IMUser<MatrixMediaLocator> | null> {
    const profile = await this.fetchProfile(userId, null)
    return profile ? mapUser(userId, profile) : null
  }

  async getConversationMembers(
    _session: PlatformSession,
    conversation: IMConversationRef,
    query: IMPageQuery = {},
  ): Promise<IMConversationMemberPage<MatrixMediaLocator>> {
    if (!this.roomState.has(conversation.id)) {
      this.ingestState(conversation.id, await this.client.getRoomState(conversation.id))
    }
    const members = (await this.client.getMembers(conversation.id)).chunk
      .filter((event) => event.state_key && event.content.membership === 'join')
      .map((event) => this.mapMember(event.state_key!, event.content, conversation.id))
      .sort((left, right) => left.user.id.localeCompare(right.user.id))
    const page = slicePage(members, (member) => member.user.id, query)
    return { members: page.items, total: page.total, nextCursor: page.nextCursor }
  }

  async getConversationMember(
    session: PlatformSession,
    conversation: IMConversationRef,
    userId: string,
  ): Promise<IMConversationMember<MatrixMediaLocator> | null> {
    return (await this.getConversationMembers(session, conversation, { limit: 1_000 }))
      .members.find((member) => member.user.id === userId) ?? null
  }

  async *downloadMedia(
    _session: PlatformSession,
    media: IMMedia<MatrixMediaLocator>,
    options: IMDownloadOptions = {},
  ): AsyncIterable<Uint8Array> {
    const mxc = media.locator?.mxc
    if (!mxc) throw new Error(`Matrix media has no content URI: ${media.id}`)
    const response = await this.client.download(mxc, { signal: options.signal })
    yield* streamResponseSlice(response, options, { totalBytes: media.size })
  }

  private async fetchProfile<T>(userId: string, fallback: T): Promise<MatrixProfile | T> {
    try {
      return await this.client.getProfile(userId)
    } catch (error) {
      if (error instanceof MatrixHttpError && (error.status === 404 || error.errcode === 'M_NOT_FOUND')) {
        this.logger?.debug('Matrix profile not found (%s): %s', userId, formatError(error))
      } else {
        this.logger?.warn('Matrix profile lookup failed (%s): %s', userId, formatError(error))
      }
      return fallback
    }
  }

  private async dispatchSync(
    response: MatrixSyncResponse,
    userId: string,
    handler: (event: IMEvent<MatrixMediaLocator>) => void | Promise<void>,
  ): Promise<void> {
    const globalDiff = this.ingestGlobalAccountData(response.account_data?.events ?? [])
    for (const [roomId, muted] of globalDiff.muteChanges) {
      await handler({ type: 'conversation-state', conversationId: roomId, patch: { mute: { muted } } })
    }
    if (globalDiff.ignoredChanged) {
      await handler({ type: 'blocks-snapshot', userIds: [...this.ignoredUsers] })
    }
    let foldersChanged = false
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      const timeline = room.timeline?.events ?? []
      const stateEvents = [...(room.state?.events ?? []), ...timeline.filter((event) => event.state_key !== undefined)]
      this.ingestState(roomId, stateEvents)
      const roomDiff = this.ingestRoomAccountData(roomId, room.account_data?.events ?? [])
      if (roomDiff.foldersChanged) foldersChanged = true
      const conversation = this.buildConversation(roomId, room)
      if (stateEvents.length) await handler({ type: 'conversation', conversation })
      for (const event of timeline) {
        if (!event.event_id || event.state_key !== undefined) continue
        this.roomLastEventIds.set(roomId, event.event_id)
        const redacts = event.redacts ?? (event.content as { redacts?: string }).redacts
        if (event.type === 'm.room.redaction' && redacts) {
          await handler({
            type: 'message-delete', eventId: event.event_id, conversation,
            messageIds: [redacts], timestamp: matrixTimestamp(event),
          })
          continue
        }
        const message = this.mapTimelineMessage(roomId, event)
        if (!message) continue
        const relation = (event.content as MatrixRoomMessageContent)['m.relates_to']
        if (relation?.rel_type === 'm.replace' && relation.event_id) {
          await handler({ type: 'message-edit', eventId: event.event_id, conversation, message })
        } else {
          await handler({ type: 'message', conversation, message })
        }
      }
      const prevHighlight = this.roomHighlights.get(roomId)
      const nextHighlight = typeof room.unread_notifications?.highlight_count === 'number'
        ? room.unread_notifications.highlight_count
        : undefined
      if (nextHighlight !== undefined) this.roomHighlights.set(roomId, nextHighlight)
      const receiptEventId = this.ingestRoomEphemeral(roomId, room.ephemeral?.events ?? [], userId)
      const upToMessageId = receiptEventId ?? roomDiff.fullyReadEventId
      if (upToMessageId) {
        await handler({
          type: 'read',
          conversationId: roomId,
          upToMessageId,
          ...(typeof room.unread_notifications?.notification_count === 'number'
            ? { unreadCount: room.unread_notifications.notification_count }
            : {}),
          ...(nextHighlight !== undefined ? { unreadMentions: { count: nextHighlight }, clearMentions: nextHighlight === 0 } : {}),
        })
      }
      const patch: IMConversationState = { ...roomDiff.patch }
      if (!upToMessageId && nextHighlight !== undefined && nextHighlight !== prevHighlight) {
        patch.unreadMentions = { count: nextHighlight }
      }
      if (Object.keys(patch).length) {
        await handler({ type: 'conversation-state', conversationId: roomId, conversation, patch })
      }
    }
    if (foldersChanged) {
      await handler({ type: 'folders-snapshot', folders: this.mapCustomTagFolders() })
    }
  }

  private ensureRoomTags(roomId: string): Map<string, { order?: number }> {
    let tags = this.roomTags.get(roomId)
    if (!tags) {
      tags = new Map()
      this.roomTags.set(roomId, tags)
    }
    return tags
  }

  private ingestGlobalAccountData(events: readonly MatrixEvent[]): { muteChanges: Array<[string, boolean]>, ignoredChanged: boolean } {
    const muteChanges: Array<[string, boolean]> = []
    let ignoredChanged = false
    for (const event of events) {
      if (event.type === 'm.direct' && isPlainObject(event.content)) {
        this.directRoomIds.clear()
        for (const roomIds of Object.values(event.content as MatrixDirectAccountData)) {
          if (Array.isArray(roomIds)) {
            for (const roomId of roomIds) this.directRoomIds.add(roomId)
          }
        }
      } else if (event.type === 'm.ignored_user_list' && isPlainObject(event.content)) {
        const next = new Set<string>(
          isPlainObject(event.content.ignored_users) ? Object.keys(event.content.ignored_users) : [],
        )
        if (this.hasIgnoredUsers && !setsEqual(this.ignoredUsers, next)) ignoredChanged = true
        this.ignoredUsers.clear()
        for (const uid of next) this.ignoredUsers.add(uid)
        this.hasIgnoredUsers = true
      } else if (event.type === 'm.push_rules' && isPlainObject(event.content)) {
        const nextMuted = parseMutedRoomsFromPushRules(event.content)
        if (this.hasPushRules) {
          for (const roomId of nextMuted) if (!this.mutedRooms.has(roomId)) muteChanges.push([roomId, true])
          for (const roomId of this.mutedRooms) if (!nextMuted.has(roomId)) muteChanges.push([roomId, false])
        }
        this.mutedRooms.clear()
        for (const roomId of nextMuted) this.mutedRooms.add(roomId)
        this.hasPushRules = true
      }
    }
    return { muteChanges, ignoredChanged }
  }

  private ingestRoomAccountData(
    roomId: string,
    events: readonly MatrixEvent[],
  ): { patch: IMConversationState, foldersChanged: boolean, fullyReadEventId?: string } {
    const patch: IMConversationState = {}
    let foldersChanged = false
    let fullyReadEventId: string | undefined
    let hasStandardUnreadMark = false
    for (const event of events) {
      if (event.type === 'm.tag' && isPlainObject(event.content) && isPlainObject(event.content.tags)) {
        const prevTags = this.roomTags.get(roomId)
        const nextTags = new Map<string, { order?: number }>()
        for (const [tag, raw] of Object.entries(event.content.tags)) {
          const order = isPlainObject(raw) && typeof raw.order === 'number' ? raw.order : undefined
          nextTags.set(tag, order !== undefined ? { order } : {})
        }
        const prevFav = prevTags?.get('m.favourite')
        const nextFav = nextTags.get('m.favourite')
        if (!jsonEquals(prevFav ?? null, nextFav ?? null)) {
          patch.pinned = Boolean(nextFav)
          if (nextFav?.order !== undefined) patch.pinOrder = nextFav.order
        }
        const prevLow = Boolean(prevTags?.has('m.lowpriority'))
        const nextLow = Boolean(nextTags.has('m.lowpriority'))
        if (prevLow !== nextLow) patch.archived = nextLow
        const prevCustom = [...(prevTags?.keys() ?? [])].filter((t) => t.startsWith('u.')).sort()
        const nextCustom = [...nextTags.keys()].filter((t) => t.startsWith('u.')).sort()
        if (!jsonEquals(prevCustom, nextCustom)) foldersChanged = true
        this.roomTags.set(roomId, nextTags)
      } else if (event.type === 'm.marked_unread' && isPlainObject(event.content) && typeof event.content.unread === 'boolean') {
        hasStandardUnreadMark = true
        const prev = this.roomUnreadMarks.get(roomId)
        this.roomUnreadMarks.set(roomId, event.content.unread)
        if (prev !== event.content.unread) patch.unreadMark = event.content.unread
      } else if (event.type === 'com.famedly.marked_unread' && !hasStandardUnreadMark && isPlainObject(event.content) && typeof event.content.unread === 'boolean') {
        const prev = this.roomUnreadMarks.get(roomId)
        this.roomUnreadMarks.set(roomId, event.content.unread)
        if (prev !== event.content.unread) patch.unreadMark = event.content.unread
      } else if (event.type === 'm.fully_read' && isPlainObject(event.content) && typeof event.content.event_id === 'string') {
        const prev = this.roomReadMarkers.get(roomId)
        this.roomReadMarkers.set(roomId, event.content.event_id)
        if (prev !== event.content.event_id) fullyReadEventId = event.content.event_id
      }
    }
    return { patch, foldersChanged, fullyReadEventId }
  }

  private ingestRoomEphemeral(roomId: string, events: readonly MatrixEvent[], userId: string): string | undefined {
    let latestEventId: string | undefined
    for (const event of events) {
      if (event.type !== 'm.receipt') continue
      const candidate = latestReadReceipt(event.content, userId)
      if (candidate) {
        latestEventId = candidate
        this.roomReadMarkers.set(roomId, candidate)
      }
    }
    return latestEventId
  }

  private buildRoomState(roomId: string): IMConversationState | undefined {
    const mute = this.hasPushRules ? { muted: this.mutedRooms.has(roomId) } : undefined
    const tags = this.roomTags.get(roomId)
    const fav = tags?.get('m.favourite')
    const pinned = tags !== undefined ? Boolean(fav) : undefined
    const pinOrder = fav?.order
    const archived = tags !== undefined ? tags.has('m.lowpriority') : undefined
    const unreadMark = this.roomUnreadMarks.get(roomId)
    const highlight = this.roomHighlights.get(roomId)
    const unreadMentions = highlight !== undefined ? { count: highlight } : undefined
    if (mute === undefined && pinned === undefined && archived === undefined && unreadMark === undefined && unreadMentions === undefined) {
      return undefined
    }
    return {
      ...(mute !== undefined ? { mute } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(pinOrder !== undefined ? { pinOrder } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(unreadMark !== undefined ? { unreadMark } : {}),
      ...(unreadMentions !== undefined ? { unreadMentions } : {}),
    }
  }

  private mapCustomTagFolders(): IMConversationFolder[] {
    const membersByTag = new Map<string, string[]>()
    for (const [roomId, tags] of this.roomTags) {
      for (const tag of tags.keys()) {
        if (!tag.startsWith('u.')) continue
        const list = membersByTag.get(tag) ?? []
        list.push(roomId)
        membersByTag.set(tag, list)
      }
    }
    return [...membersByTag.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tag, memberIds], order) => ({
        id: tag,
        title: tag.slice(2),
        memberIds: memberIds.sort(),
        order,
      }))
  }

  private ingestState(roomId: string, events: MatrixEvent[]): void {
    const state = this.roomState.get(roomId) ?? new Map<string, MatrixEvent>()
    for (const event of events) {
      if (event.state_key !== undefined) state.set(`${event.type}\0${event.state_key}`, event)
    }
    this.roomState.set(roomId, state)
  }

  private stateContent<T>(roomId: string, key: string): T | undefined {
    return this.roomState.get(roomId)?.get(key)?.content as T | undefined
  }

  private buildConversation(roomId: string, room?: MatrixJoinedRoom): IMConversation<MatrixMediaLocator> {
    const state = this.roomState.get(roomId)
    const name = this.stateContent<{ name?: string }>(roomId, 'm.room.name\0')
    const alias = this.stateContent<{ alias?: string }>(roomId, 'm.room.canonical_alias\0')
    const avatar = this.stateContent<{ url?: string }>(roomId, 'm.room.avatar\0')
    const create = this.stateContent<{ type?: string }>(roomId, 'm.room.create\0')
    const members = [...(state?.values() ?? [])].filter((event) =>
      event.type === 'm.room.member' && (event.content as MatrixRoomMemberContent).membership === 'join')
    const direct = this.directRoomIds.has(roomId)
    const heroId = room?.summary?.['m.heroes']?.find((id) => id !== this.accountUserId)
      ?? members.find((event) => event.state_key !== this.accountUserId)?.state_key
    const hero = heroId ? this.stateContent<MatrixRoomMemberContent>(roomId, `m.room.member\0${heroId}`) : undefined
    return {
      id: roomId,
      kind: create?.type === 'm.space' ? 'channel' : direct ? 'direct' : 'group',
      title: name?.name || alias?.alias || (direct ? hero?.displayname || heroId : undefined) || roomId,
      avatar: avatar?.url ? avatarMedia(roomId, avatar.url)
        : direct && hero?.avatar_url ? avatarMedia(heroId!, hero.avatar_url) : undefined,
      metadata: {
        matrixRoomId: roomId,
        encrypted: Boolean(state?.has('m.room.encryption\0')),
        participantsCount: room?.summary?.['m.joined_member_count'] ?? members.length,
      },
    }
  }

  private mapTimelineMessage(roomId: string, event: MatrixEvent): IMMessage<MatrixMediaLocator> | undefined {
    if (!event.event_id || !event.sender) return
    const base = {
      conversationId: roomId,
      senderId: event.sender,
      sender: mapUser(event.sender, this.stateContent<MatrixRoomMemberContent>(roomId, `m.room.member\0${event.sender}`)),
      timestamp: matrixTimestamp(event),
      outgoing: event.sender === this.accountUserId,
    }
    if (event.type === 'm.room.encrypted') {
      return {
        ...base, id: event.event_id,
        content: { parts: [{ type: 'text', text: '[Encrypted Matrix message — E2EE is not supported yet]' }] },
        metadata: { matrixEncrypted: true },
      }
    }
    if (event.type !== 'm.room.message') return
    const raw = event.content as MatrixRoomMessageContent
    const relation = raw['m.relates_to']
    const content = relation?.rel_type === 'm.replace' && raw['m.new_content'] ? raw['m.new_content'] : raw
    const parts = matrixMessageParts(content)
    if (!parts.length) return
    const id = relation?.rel_type === 'm.replace' && relation.event_id ? relation.event_id : event.event_id
    return { ...base, id, sourceIds: [id], replyToId: content['m.relates_to']?.['m.in_reply_to']?.event_id, content: { parts } }
  }

  private mapMember(userId: string, content: MatrixRoomMemberContent, roomId: string): IMConversationMember<MatrixMediaLocator> {
    const power = this.stateContent<{
      users?: Record<string, number>, users_default?: number, state_default?: number, redact?: number, invite?: number
    }>(roomId, 'm.room.power_levels\0')
    const level = power?.users?.[userId] ?? power?.users_default ?? 0
    const canManageState = level >= (power?.state_default ?? 50)
    return {
      user: mapUser(userId, content),
      role: level >= 100 ? 'owner' : level >= 50 ? 'administrator' : 'member',
      permissions: {
        manageConversation: canManageState,
        manageMembers: level >= 50,
        deleteAnyMessage: level >= (power?.redact ?? 50),
        editAnyMessage: false,
        pinMessages: canManageState,
        inviteMembers: level >= (power?.invite ?? 0),
      },
    }
  }

  private async getAccountUserId(): Promise<string> {
    return this.accountUserId ??= this.configuredUserId ?? (await this.client.whoAmI()).user_id
  }
}

function matrixMessageParts(content: MatrixRoomMessageContent): IMMessage<MatrixMediaLocator>['content']['parts'] {
  const body = content.body ?? ''
  if (content.msgtype === 'm.text' || content.msgtype === 'm.notice' || content.msgtype === 'm.emote') {
    if (!body) return []
    const text = content.msgtype === 'm.emote' ? `* ${body}` : body
    const entities = extractMatrixMentions(text, content['m.mentions'])
    return [{ type: 'text', text, ...(entities.length ? { entities } : {}) }]
  }
  if (!MEDIA_MSGTYPES.has(content.msgtype ?? '')) return []
  const mxc = content.url
  if (!mxc && content.file?.url) {
    return [{ type: 'text', text: `[Encrypted Matrix attachment — E2EE is not supported yet: ${body || 'file'}]` }]
  }
  if (!mxc) return []
  const info = content.info
  const thumb = info?.thumbnail_info
  return [{
    type: 'media',
    media: {
      id: mxc, kind: content.msgtype === 'm.image' ? 'image' : 'file',
      name: content.filename || body || undefined, mimeType: info?.mimetype,
      size: info?.size, width: info?.w, height: info?.h,
      duration: info?.duration === undefined ? undefined : info.duration / 1_000,
      preview: info?.thumbnail_url && thumb ? {
        locator: { mxc: info.thumbnail_url }, mimeType: thumb.mimetype,
        size: thumb.size ?? 0, width: thumb.w ?? 0, height: thumb.h ?? 0,
      } : undefined,
      locator: { mxc },
    },
  }]
}

const replyRelatesTo = (replyToId?: string): Partial<MatrixRoomMessageContent> =>
  replyToId ? { 'm.relates_to': { 'm.in_reply_to': { event_id: replyToId } } } : {}

function mediaContent(
  media: Extract<IMMessageInput['parts'][number], { type: 'media' }>['media'],
  mxc: string,
): MatrixRoomMessageContent {
  const msgtype = media.kind === 'image' ? 'm.image'
    : media.mimeType?.startsWith('audio/') ? 'm.audio'
      : media.mimeType?.startsWith('video/') ? 'm.video' : 'm.file'
  return {
    msgtype, body: media.name || 'file', filename: media.name, url: mxc,
    info: {
      mimetype: media.mimeType, size: media.size ?? media.source.size, w: media.width, h: media.height,
      duration: media.duration === undefined ? undefined : Math.round(media.duration * 1_000),
    },
  }
}

const matrixLocalpart = (userId: string) => /^@([^:]+):/.exec(userId)?.[1] ?? userId
const matrixTimestamp = (event: MatrixEvent) => Math.floor((event.origin_server_ts ?? Date.now()) / 1_000)

const avatarMedia = (ownerId: string, mxc: string): IMMedia<MatrixMediaLocator> =>
  ({ id: mxc, kind: 'image', name: `${matrixLocalpart(ownerId)}-avatar`, locator: { mxc } })

function mapUser(userId: string, profile: MatrixProfile = {}): IMUser<MatrixMediaLocator> {
  const localpart = matrixLocalpart(userId)
  return {
    id: userId, firstName: profile.displayname || localpart, username: localpart,
    avatar: profile.avatar_url ? avatarMedia(userId, profile.avatar_url) : undefined,
    metadata: { matrixUserId: userId },
  }
}

function latestReadReceipt(content: unknown, userId: string): string | undefined {
  if (!isPlainObject(content)) return
  let latest: { eventId: string, ts: number } | undefined
  for (const [eventId, types] of Object.entries(content)) {
    if (!isPlainObject(types)) continue
    for (const receiptType of ['m.read', 'm.read.private'] as const) {
      const read = types[receiptType]
      const receipt = isPlainObject(read) ? read[userId] : undefined
      if (!isPlainObject(receipt)) continue
      const ts = Number(receipt.ts ?? 0)
      if (!latest || ts >= latest.ts) latest = { eventId, ts }
    }
  }
  return latest?.eventId
}

function extractMatrixMentions(text: string, mentions: MatrixRoomMessageContent['m.mentions']): IMTextEntity[] {
  if (!mentions) return []
  const entities: IMTextEntity[] = []
  if (mentions.room === true) {
    const idx = text.indexOf('@room')
    entities.push({ type: 'mention-all', offset: idx >= 0 ? idx : 0, length: idx >= 0 ? 5 : 0 })
  }
  for (const userId of mentions.user_ids ?? []) {
    if (!userId) continue
    const localpart = matrixLocalpart(userId)
    let idx = text.indexOf(userId)
    let len = userId.length
    if (idx < 0) {
      idx = text.indexOf(`@${localpart}`)
      len = localpart.length + 1
    }
    if (idx < 0) {
      idx = text.indexOf(localpart)
      len = localpart.length
    }
    entities.push({ type: 'mention', offset: idx >= 0 ? idx : 0, length: idx >= 0 ? len : 0, userId })
  }
  return entities
}

function parseMutedRoomsFromPushRules(content: Record<string, unknown>): Set<string> {
  const muted = new Set<string>()
  const global = isPlainObject(content.global) ? content.global : undefined
  const overrides = Array.isArray(global?.override) ? global.override : []
  for (const rule of overrides) {
    if (!isPlainObject(rule) || rule.enabled === false) continue
    const ruleId = typeof rule.rule_id === 'string' ? rule.rule_id : ''
    if (!ruleId.startsWith('!')) continue
    const actions = Array.isArray(rule.actions) ? rule.actions : []
    const notifies = actions.some((action) => action === 'notify')
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : []
    const matchesRoom = conditions.some((cond) =>
      isPlainObject(cond) && cond.kind === 'event_match' && cond.key === 'room_id' && cond.pattern === ruleId)
    if (!notifies && (matchesRoom || !conditions.length)) muted.add(ruleId)
  }
  return muted
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const value of left) if (!right.has(value)) return false
  return true
}

async function ignoreMatrixNotFound<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof MatrixHttpError && (error.status === 404 || error.errcode === 'M_NOT_FOUND')) return undefined
    throw error
  }
}

export { MatrixClient, MatrixHttpError, parseMxc } from './client.js'
export type { MatrixMediaLocator } from './types.js'
