import type { Context, Logger } from 'cordis'
import { setTimeout as delay } from 'node:timers/promises'
import z from 'schemastery'
import {
  clampLimit, formatError, isPlainObject, resolvePlatformPluginId, slicePage, streamResponseSlice, unixNow,
  type IMConversation, type IMConversationMember, type IMConversationMemberPage, type IMConversationRef,
  type IMDialog, type IMDialogPage, type IMDownloadOptions, type IMEvent, type IMHistoryPage, type IMHistoryQuery,
  type IMMedia, type IMMessage, type IMMessageInput, type IMMessageTarget, type IMPageQuery, type IMPlatform,
  type IMReadTarget, type IMTransferOptions, type IMUser, type PlatformCapabilities, type PlatformSession,
  type Unsubscribe,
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
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-matrix'
export const inject = ['imPlatform']

const MEDIA_MSGTYPES = new Set(['m.image', 'm.file', 'm.audio', 'm.video'])

export function apply(ctx: Context, config: Config): void {
  const id = resolvePlatformPluginId(ctx, 'matrix')
  ctx.effect(() => {
    const platform = new MatrixPlatform(config, ctx.logger('platform-matrix'))
    try {
      const unregister = ctx.imPlatform.register(platform, id)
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
    sync: { readState: { read: true, write: true, events: true } },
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
  private readonly roomState = new Map<string, Map<string, MatrixEvent>>()
  private readonly directRoomIds = new Set<string>()
  private readonly subscriptions = new Map<AbortController, Promise<void>>()
  private accountUserId?: string
  private stopped = false

  constructor(config: Config, private readonly logger?: Logger) {
    this.client = new MatrixClient(config satisfies MatrixClientOptions)
    this.configuredUserId = config.userId
    this.syncTimeoutMs = config.syncTimeoutMs ?? 30_000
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
    this.ingestAccountData(initial)
    for (const [roomId, room] of Object.entries(initial.rooms?.join ?? {})) {
      this.ingestState(roomId, room.state?.events ?? [])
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
    await this.getAccountUserId()
    const response = await this.client.sync({ timeout: 0, fullState: true })
    this.ingestAccountData(response)
    const dialogs: IMDialog<MatrixMediaLocator>[] = []
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      this.ingestState(roomId, room.state?.events ?? [])
      const lastMessage = [...(room.timeline?.events ?? [])].reverse()
        .map((event) => this.mapTimelineMessage(roomId, event))
        .find((message): message is IMMessage<MatrixMediaLocator> => Boolean(message))
      dialogs.push({
        conversation: this.buildConversation(roomId, room),
        unreadCount: room.unread_notifications?.notification_count ?? 0,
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

  async markRead(_session: PlatformSession, target: IMReadTarget): Promise<void> {
    await this.client.markRead(target.conversationId, target.messageId)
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
    this.ingestAccountData(response)
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      const timeline = room.timeline?.events ?? []
      const stateEvents = [...(room.state?.events ?? []), ...timeline.filter((event) => event.state_key !== undefined)]
      this.ingestState(roomId, stateEvents)
      const conversation = this.buildConversation(roomId, room)
      if (stateEvents.length) await handler({ type: 'conversation', conversation })
      for (const event of timeline) {
        if (!event.event_id || event.state_key !== undefined) continue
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
      const receipt = room.ephemeral?.events?.find((event) => event.type === 'm.receipt')
      const upToMessageId = receipt && latestReadReceipt(receipt.content, userId)
      if (upToMessageId) await handler({ type: 'read', conversationId: roomId, upToMessageId })
    }
  }

  private ingestAccountData(response: MatrixSyncResponse): void {
    const events = [
      ...(response.account_data?.events ?? []),
      ...Object.values(response.rooms?.join ?? {}).flatMap((room) => room.account_data?.events ?? []),
    ]
    const direct = events.find((event) => event.type === 'm.direct')?.content as MatrixDirectAccountData | undefined
    if (!direct) return
    this.directRoomIds.clear()
    for (const roomIds of Object.values(direct)) {
      for (const roomId of roomIds) this.directRoomIds.add(roomId)
    }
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
    return body ? [{ type: 'text', text: content.msgtype === 'm.emote' ? `* ${body}` : body }] : []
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
    const read = isPlainObject(types) ? types['m.read'] : undefined
    const receipt = isPlainObject(read) ? read[userId] : undefined
    if (!isPlainObject(receipt)) continue
    const ts = Number(receipt.ts ?? 0)
    if (!latest || ts >= latest.ts) latest = { eventId, ts }
  }
  return latest?.eventId
}

export { MatrixClient, MatrixHttpError, parseMxc } from './client.js'
export type { MatrixMediaLocator } from './types.js'
