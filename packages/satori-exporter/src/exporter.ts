import { isIP } from 'node:net'
import { Bot, h, type Universal } from '@satorijs/core'
import type { Context } from 'cordis'
import {
  BoundedMap, canonicalJson, clampInt, decodeUtf8Fatal, formatError, isHttpUrl, isPlainObject,
  probeImageDimensions, providerBelongsToAccount, serviceActionText, userDisplayName,
  type IMConversation, type IMConversationMember, type IMHistoryQuery, type IMMediaInput,
  type IMMessage, type IMMessageInput, type IMMessagePart, type IMPlatform, type IMServiceMember,
  type IMSticker, type IMStickerProvider, type IMStickerSendPlan, type IMTextEntity,
  type IMUser, type IngestResult, type JsonValue, type PlatformSession, type StickerProviderContext,
} from '@mtproto-relay/bridge'

export interface SatoriExportConfig {
  platformId: string
  platform?: string
  maxMediaBytes?: number
  userIdSpace?: 'uin' | 'uid'
}

const DEFAULT_MAX_MEDIA_BYTES = 8 * 1024 * 1024
const DEFAULT_MESSAGE_LIST_LIMIT = 50
const MAX_MESSAGE_LIST_LIMIT = 100
const MAX_CONVERSATIONS = 4_096
const MAX_STICKER_ATTRIBUTE_LENGTH = 256
const MAX_STICKER_REFERENCE_LENGTH = 4 * 1024
const MAX_STICKER_REFERENCE_DEPTH = 16
const MAX_STICKER_REFERENCE_KEYS = 128
const STICKER_PROVIDER_ATTR = 'data-crossgram-sticker-provider'
const STICKER_ID_ATTR = 'data-crossgram-sticker-id'
const STICKER_PACK_ATTR = 'data-crossgram-sticker-pack'
const STICKER_NAME_ATTR = 'data-crossgram-sticker-name'
const STICKER_REFERENCE_ATTR = 'data-crossgram-sticker-reference'
const STICKER_ATTRIBUTES = [
  STICKER_PROVIDER_ATTR, STICKER_ID_ATTR, STICKER_PACK_ATTR, STICKER_NAME_ATTR, STICKER_REFERENCE_ATTR,
] as const
const STICKER_ATTR_MAP = new Map<string, string>(STICKER_ATTRIBUTES.flatMap((attr) => [
  [attr, attr],
  [attr.replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase()).toLowerCase(), attr],
]))
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface Logger {
  warn(format: string, ...args: unknown[]): void
}

interface ActiveState {
  platform: IMPlatform
  session: PlatformSession
}

export class SatoriExporter {
  private readonly _conversations = new BoundedMap<string, IMConversation>(MAX_CONVERSATIONS)
  private _bot?: SatoriExportBot
  private _platform?: IMPlatform
  private _session?: PlatformSession
  private _generation = 0
  private _queue = Promise.resolve()

  constructor(
    private readonly _ctx: Context,
    private readonly _config: SatoriExportConfig,
    private readonly _logger: Logger,
  ) {}

  start(platform: IMPlatform, session: PlatformSession): void {
    if (session.platformId !== this._config.platformId) return
    if (this._bot && (this._platform !== platform || this._session?.platformSessionId !== session.platformSessionId)) this.stop()
    this._platform = platform
    this._session = session
    this._bot ??= new SatoriExportBot(
      this._ctx, this, ++this._generation, this._config.platform ?? platform.platformKind ?? session.platformId,
    )
    const selfId = numericUserId(session.metadata, session.userId, this._numericUserIds)
    this._bot.user = { id: selfId, name: selfId }
    this._bot.online()
  }

  stop(platformId?: string): void {
    if (platformId && this._session?.platformId !== platformId) return
    this._generation++
    try {
      this._bot?.dispose()
    } catch (error) {
      this._logger.warn('Satori exporter bot disposal failed platform=%s error=%s', this._session?.platformId ?? 'unknown', formatError(error, true))
    }
    this._bot = undefined
    this._platform = undefined
    this._session = undefined
    this._queue = Promise.resolve()
    this._conversations.clear()
  }

  isActive(bot: SatoriExportBot, generation: number): boolean {
    return this._bot?.generation === generation && this._generation === generation
  }

  /** 导出的用户 ID 是否优先使用数字 QQ 号（uin），而非不透明的 NT UID。 */
  private get _numericUserIds(): boolean {
    return this._config.userIdSpace !== 'uid'
  }

  private _assertActive(bot: SatoriExportBot, generation: number, expected?: ActiveState): ActiveState {
    const platform = this._platform
    const session = this._session
    if (!platform || !session || !this.isActive(bot, generation)
      || (expected && (platform !== expected.platform || session !== expected.session))) {
      throw new Error('Satori exporter bot is no longer active')
    }
    return { platform, session }
  }

  private _isCurrentSession(session: PlatformSession): boolean {
    return session.platformId === this._config.platformId
      && session.platformSessionId === this._session?.platformSessionId
      && !!this._bot
  }

  handleMessage(
    session: PlatformSession,
    conversation: IMConversation,
    message: IMMessage,
    result: Pick<IngestResult, 'created'>,
  ): void {
    if (!this._isCurrentSession(session) || !result.created || message.outgoing) return
    const bot = this._bot!
    const generation = this._generation
    const platform = this._platform!
    const canonical = this._session!
    this._conversations.set(conversation.id, conversation)
    this._queue = this._queue.then(async () => {
      const elements = await this._messageElements(message, conversation, platform, canonical)
      if (!this.isActive(bot, generation) || this._session !== canonical || !elements.length) return
      const avatar = await this._avatarUrl(message.sender, platform, canonical)
      if (!this.isActive(bot, generation) || this._session !== canonical) return
      const user = satoriMessageUser(message, avatar, this._numericUserIds)
      const built = satoriMessage(message, conversation, elements.join(''), user)
      bot.dispatch(bot.session({
        type: 'message-created', timestamp: message.timestamp * 1_000, ...built.scope, user,
        ...(built.member ? { member: built.member } : {}), message: built.message,
      }))
    }).catch((error) => {
      this._logger.warn(
        'Satori message dispatch failed platform=%s session=%s conversation=%s message=%s error=%s',
        session.platformId, session.platformSessionId, conversation.id, message.id, formatError(error, true),
      )
    })
  }

  /** 入群灰条额外导出为 `guild-member-added`；`IMServiceMember` 只携带平台 UID，数字 uin 需上游补充后才可解析。 */
  handleMemberAdded(
    session: PlatformSession,
    conversation: IMConversation,
    message: IMMessage,
    result: Pick<IngestResult, 'created'>,
  ): void {
    const action = message.content.serviceAction
    if (!this._isCurrentSession(session) || !result.created || message.outgoing
      || conversation.kind === 'direct' || action?.type !== 'members-joined') return
    const scope = satoriScope(conversation)
    const operator = action.actor ? { operator: satoriServiceMember(action.actor).user } : {}
    for (const member of action.members) {
      // channel 供下游 observeChannel 拿 channelId，缺失会触发 missing primary key
      this._bot!.dispatch(this._bot!.session({
        type: 'guild-member-added', timestamp: message.timestamp * 1_000, ...scope,
        member: satoriServiceMember(member), ...operator,
      }))
    }
  }

  handleDelete(
    session: PlatformSession,
    conversation: IMConversation,
    messageIds: readonly string[],
    timestamp = Date.now(),
  ): void {
    if (!this._isCurrentSession(session)) return
    const scope = satoriScope(conversation)
    this._conversations.set(conversation.id, conversation)
    for (const id of messageIds) {
      this._bot!.dispatch(this._bot!.session({
        type: 'message-deleted', timestamp, ...scope, message: { id, ...scope },
      }))
    }
  }

  async getGuild(bot: SatoriExportBot, generation: number, guildId: string): Promise<Universal.Guild> {
    const active = this._assertActive(bot, generation)
    const conversation = await this._resolveConversation(bot, generation, active, guildId, 'guild')
    return { id: guildId, name: conversation.title }
  }

  async getGuildMember(
    bot: SatoriExportBot,
    generation: number,
    guildId: string,
    userId: string,
  ): Promise<Universal.GuildMember> {
    const active = this._assertActive(bot, generation)
    const { platform, session } = active
    if (!platform.getConversationMember) throw new Error('Satori exporter platform does not support guild member lookup')
    const conversation = [...this._conversations.values()]
      .find((item) => item.kind !== 'direct' && (item.spaceId ?? item.id) === guildId)
    const flatGroups = !platform.capabilities.conversations.channels && !platform.capabilities.conversations.subchannels
    const conversationId = conversation?.id ?? (flatGroups ? guildId : undefined)
    if (!conversationId) throw new Error(`Satori exporter cannot resolve guild: ${guildId}`)
    const member = await platform.getConversationMember(session, { id: conversationId }, userId)
    this._assertActive(bot, generation, active)
    if (!member) throw new Error(`Satori exporter cannot find guild member: ${guildId}/${userId}`)
    const avatar = await this._avatarUrl(member.user, platform, session)
    this._assertActive(bot, generation, active)
    return satoriGuildMember(member, avatar, this._numericUserIds)
  }

  async sendMessage(
    bot: SatoriExportBot,
    generation: number,
    channelId: string,
    content: h.Fragment,
  ): Promise<Universal.Message[]> {
    const active = this._assertActive(bot, generation)
    const { platform, session } = active
    const stickerContext: StickerProviderContext = {
      session, conversation: { id: channelId }, platformKind: platform.platformKind ?? session.platformId,
    }
    let input = await satoriInput(this._ctx, content, this._config, stickerContext)
    this._assertActive(bot, generation, active)
    if (!hasSendableContent(input)) return []
    const conversation = await this._resolveConversation(bot, generation, active, channelId)
    if (conversation.id !== channelId && input.parts.some((part) => part.type === 'sticker')) {
      input = await satoriInput(this._ctx, content, this._config, { ...stickerContext, conversation: { id: conversation.id } })
      this._assertActive(bot, generation, active)
    }
    const message = await platform.sendMessage(session, { id: channelId }, input)
    this._assertActive(bot, generation, active)
    const outgoing = { ...message, conversationId: conversation.id, outgoing: true }
    await this._ctx.imPlatform.ingestLocalMessage(session, conversation, outgoing)
    const elements = await this._messageElements(outgoing, conversation, platform, session)
    const user = satoriUser(message.senderId, message.sender, await this._avatarUrl(message.sender, platform, session), this._numericUserIds)
    return [satoriMessage(outgoing, conversation, elements.join(''), user).message]
  }

  async getMessage(bot: SatoriExportBot, generation: number, channelId: string, messageId: string): Promise<Universal.Message> {
    const active = this._assertActive(bot, generation)
    const { platform, session } = active
    if (!platform.getMessage) throw new Error('Satori exporter platform does not support message lookup')
    const conversation = await this._resolveConversation(bot, generation, active, channelId)
    const message = await platform.getMessage(session, { id: channelId }, messageId)
    this._assertActive(bot, generation, active)
    if (!message || message.recalled) throw new Error(`Satori exporter cannot find message: ${channelId}/${messageId}`)
    return this._listedMessage(message, conversation, platform, session)
  }

  /** 分页查询历史消息：游标为平台消息 ID，`before`/`after` 不含锚点本身，`around` 尽量包含锚点。 */
  async getMessageList(
    bot: SatoriExportBot,
    generation: number,
    channelId: string,
    next: string | undefined,
    direction: Universal.Direction = 'before',
    limit: number | undefined,
    order: Universal.Order = 'asc',
  ): Promise<Universal.BidiList<Universal.Message>> {
    const active = this._assertActive(bot, generation)
    const { platform, session } = active
    if (!platform.getHistory) throw new Error('Satori exporter platform does not support message history')
    const getHistory = platform.getHistory.bind(platform)
    const conversation = await this._resolveConversation(bot, generation, active, channelId)
    const count = clampInt(limit || undefined, DEFAULT_MESSAGE_LIST_LIMIT, 1, MAX_MESSAGE_LIST_LIMIT)
    const anchor = next ? { id: next, timestamp: 0 } : undefined
    const fetchPage = async (query: IMHistoryQuery) => {
      const page = await getHistory(session, { id: channelId }, query)
      this._assertActive(bot, generation, active)
      return page
    }
    // 平台侧会在分页后过滤灰条和撤回消息，且首屏可能返回超出请求条数的消息，因此按靠近锚点的方向截断到 `count`。
    let messages: IMMessage[]
    let prev: string | undefined
    let following: string | undefined
    if (!anchor || direction === 'before') {
      const page = await fetchPage(anchor ? { before: anchor, limit: count } : { latest: true, limit: count })
      messages = chronological(page.messages, anchor?.id).slice(-count)
      prev = following = messages[0]?.id
    } else if (direction === 'after') {
      const page = await fetchPage({ after: anchor, limit: count })
      messages = chronological(page.messages, anchor.id).slice(0, count)
      prev = following = messages.at(-1)?.id
    } else {
      const side = Math.max(1, Math.floor((count - 1) / 2))
      const [older, newer, center] = await Promise.all([
        fetchPage({ before: anchor, limit: side }),
        fetchPage({ after: anchor, limit: side }),
        platform.getMessage?.(session, { id: channelId }, anchor.id).catch(() => null) ?? null,
      ])
      const before = chronological(older.messages, anchor.id).slice(-side)
      const after = chronological(newer.messages, anchor.id).slice(0, side)
      messages = chronological([...before, ...(center ? [center] : []), ...after])
      prev = before[0]?.id
      following = after.at(-1)?.id
    }

    const data: Universal.Message[] = []
    for (const message of messages) {
      if (message.recalled) continue
      data.push(await this._listedMessage(message, conversation, platform, session))
      this._assertActive(bot, generation, active)
    }
    if (order === 'desc') data.reverse()
    return { data, ...(prev ? { prev } : {}), ...(following ? { next: following } : {}) }
  }

  async deleteMessage(bot: SatoriExportBot, generation: number, channelId: string, messageId: string): Promise<void> {
    const active = this._assertActive(bot, generation)
    if (!active.platform.deleteMessages) throw new Error('Satori exporter platform does not support message deletion')
    await active.platform.deleteMessages(active.session, { id: channelId }, [messageId], { forEveryone: true })
    this._assertActive(bot, generation, active)
  }

  private async _resolveConversation(
    bot: SatoriExportBot,
    generation: number,
    active: ActiveState,
    id: string,
    kind: 'channel' | 'guild' = 'channel',
  ): Promise<IMConversation> {
    let conversation = this._conversations.get(id)
    if (kind === 'guild' && conversation?.kind === 'direct') conversation = undefined
    if (!conversation && active.platform.getConversation) {
      const resolved = await active.platform.getConversation(active.session, id) ?? undefined
      this._assertActive(bot, generation, active)
      if (resolved && (kind !== 'guild' || (resolved.kind !== 'direct' && resolved.id === id))) {
        conversation = resolved
        this._conversations.set(resolved.id, resolved)
      }
    }
    if (!conversation) throw new Error(`Satori exporter cannot resolve ${kind}: ${id}`)
    return conversation
  }

  private async _listedMessage(
    message: IMMessage,
    conversation: IMConversation,
    platform: IMPlatform,
    session: PlatformSession,
  ): Promise<Universal.Message> {
    let elements: h[]
    try {
      elements = await this._messageElements(message, conversation, platform, session)
    } catch (error) {
      this._logger.warn(
        'Satori history message render degraded conversation=%s message=%s error=%s',
        conversation.id, message.id, formatError(error, true),
      )
      elements = message.content.parts.flatMap((part) => part.type === 'text' ? textElements(part, this._numericUserIds) : [h.text(`[${part.type}]`)])
    }
    const user = satoriMessageUser(message, await this._avatarUrl(message.sender, platform, session), this._numericUserIds)
    return satoriMessage(message, conversation, elements.join(''), user).message
  }

  private async _avatarUrl(
    user: Pick<IMUser, 'id' | 'avatar'> | undefined,
    platform: IMPlatform,
    session: PlatformSession,
  ): Promise<string | undefined> {
    if (!user?.avatar || !platform.resolveMediaUrl) return
    try {
      return (await platform.resolveMediaUrl(session, user.avatar))?.url
    } catch (error) {
      this._logger.warn('Satori avatar export unavailable user=%s media=%s error=%s', user.id, user.avatar.id, formatError(error, true))
    }
  }

  private async _messageElements(
    message: IMMessage,
    conversation: IMConversation,
    platform = this._platform,
    session = this._session,
  ): Promise<h[]> {
    if (!platform || !session) throw new Error('Satori exporter platform session is not ready')
    const output: h[] = []
    if (message.replyToId) output.push(h.quote(message.replyToId))
    const serviceText = serviceActionText(message.content.serviceAction)
    if (serviceText) output.push(h.text(serviceText))
    const stickerCtx: StickerProviderContext = {
      session, conversation: { id: conversation.id }, platformKind: platform.platformKind ?? session.platformId,
    }
    for (const part of message.content.parts) {
      if (part.type === 'text') {
        output.push(...textElements(part, this._numericUserIds))
      } else if (part.type === 'media') {
        const { media } = part
        const url = await platform.resolveMediaUrl?.(session, media)
        if (!url) throw new Error(`Satori exporter cannot resolve media URL: ${media.id}`)
        const type = media.kind === 'image' ? 'img'
          : media.mimeType?.startsWith('audio/') ? 'audio'
            : media.mimeType?.startsWith('video/') ? 'video' : 'file'
        output.push(h(type, {
          src: url.url, title: media.name, type: media.mimeType,
          width: media.width, height: media.height, size: media.size, duration: media.duration,
        }))
      } else if (part.type === 'sticker') {
        const { sticker } = part
        const provider = this._ctx.imSticker.get(sticker.providerId)
        const url = await provider?.resolveAssetUrl?.(stickerCtx, sticker)
        if (url) {
          let attributes: Record<string, string> = {}
          try {
            attributes = await stickerImageAttributes(provider, stickerCtx, sticker)
          } catch (error) {
            this._logger.warn('Satori sticker metadata export unavailable provider=%s sticker=%s error=%s', sticker.providerId, sticker.stickerId, formatError(error, true))
          }
          output.push(h('img', { src: url.url, title: sticker.title ?? sticker.stickerId, type: sticker.mimeType, ...attributes }))
        } else {
          this._logger.warn('Satori sticker export unavailable provider=%s sticker=%s', sticker.providerId, sticker.stickerId)
          output.push(h.text(`[sticker: ${sticker.title ?? sticker.stickerId}]`))
        }
      } else {
        output.push(h.text(`[${part.type}]`))
      }
    }
    return output
  }
}

class SatoriExportBot extends Bot {
  constructor(ctx: Context, private readonly _exporter: SatoriExporter, readonly generation: number, platform: string) {
    super(ctx, {}, platform)
  }

  private _run<T>(fn: (exporter: SatoriExporter, generation: number) => Promise<T>): Promise<T> {
    return this._exporter.isActive(this, this.generation)
      ? fn(this._exporter, this.generation)
      : Promise.reject(new Error('Satori exporter bot is not ready'))
  }

  override createMessage(channelId: string, content: h.Fragment) {
    return this._run((e, g) => e.sendMessage(this, g, channelId, content))
  }
  override getMessage(channelId: string, messageId: string) {
    return this._run((e, g) => e.getMessage(this, g, channelId, messageId))
  }
  override getMessageList(channelId: string, next?: string, direction?: Universal.Direction, limit?: number, order?: Universal.Order) {
    return this._run((e, g) => e.getMessageList(this, g, channelId, next, direction, limit, order))
  }
  override deleteMessage(channelId: string, messageId: string) {
    return this._run((e, g) => e.deleteMessage(this, g, channelId, messageId))
  }
  override getGuild(guildId: string) {
    return this._run((e, g) => e.getGuild(this, g, guildId))
  }
  override getGuildMember(guildId: string, userId: string) {
    return this._run((e, g) => e.getGuildMember(this, g, guildId, userId))
  }
}

async function satoriInput(
  ctx: Context,
  content: h.Fragment,
  config: SatoriExportConfig,
  stickerContext: StickerProviderContext,
): Promise<IMMessageInput> {
  const parts: IMMessageInput['parts'] = []
  let text = ''
  let entities: IMTextEntity[] = []
  let replyToId: string | undefined
  const flush = () => {
    if (!text) return
    parts.push({ type: 'text', text, entities: entities.length ? entities : undefined })
    text = ''
    entities = []
  }
  const visit = async (element: h): Promise<void> => {
    if (element.type === 'text') { text += String(element.attrs.content ?? ''); return }
    if (element.type === 'br') { text += '\n'; return }
    if (element.type === 'quote') { replyToId = stringAttr(element.attrs.id); return }
    if (element.type === 'at') {
      const id = stringAttr(element.attrs.id)
      const visible = `@${stringAttr(element.attrs.name) ?? id ?? 'unknown'}`
      if (id) entities.push({ type: 'mention', offset: text.length, length: visible.length, userId: id })
      text += visible
      return
    }
    if (element.type === 'emoji') {
      const id = stringAttr(element.attrs.id)
      const visible = stringAttr(element.attrs.name) ?? id ?? ''
      if (id && /^1:\d+$/u.test(id) && visible) {
        entities.push({ type: 'custom-emoji', offset: text.length, length: visible.length, definition: { key: id, presentation: { type: 'emoji', emoticon: visible } } })
      }
      text += visible
      return
    }
    if (element.type === 'img') {
      const sticker = stickerMetadata(element.attrs)
      if (sticker) {
        flush()
        parts.push({ type: 'sticker', sticker: await restoreNativeSticker(ctx, stickerContext, sticker) })
        return
      }
    }
    if (element.type === 'img' || element.type === 'image' || element.type === 'file' || element.type === 'audio' || element.type === 'video') {
      const src = stringAttr(element.attrs.src)
      if (!src) throw new Error(`Satori ${element.type} has no src`)
      flush()
      const kind = element.type === 'img' || element.type === 'image' ? 'image' : 'file'
      const maxMediaBytes = config.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES
      const size = numberAttr(element.attrs.size)
      const source = mediaSource(ctx, src, size, maxMediaBytes)
      let width = kind === 'image' ? positiveNumberAttr(element.attrs.width) : numberAttr(element.attrs.width)
      let height = kind === 'image' ? positiveNumberAttr(element.attrs.height) : numberAttr(element.attrs.height)
      if (kind === 'image' && (width === undefined || height === undefined)) {
        try {
          const dimensions = await probeImageDimensions(source, maxMediaBytes)
          width ??= dimensions?.width
          height ??= dimensions?.height
        } catch {}
      }
      parts.push({ type: 'media', media: {
        kind, name: stringAttr(element.attrs.title) ?? stringAttr(element.attrs.filename),
        mimeType: stringAttr(element.attrs.type) ?? (element.type === 'audio' ? 'audio/*' : element.type === 'video' ? 'video/*' : undefined),
        size, width, height, duration: numberAttr(element.attrs.duration), source,
      } satisfies IMMediaInput })
      return
    }
    for (const child of element.children) await visit(child)
    if (element.type === 'p' && text && !text.endsWith('\n')) text += '\n'
  }
  for (const element of h.normalize(content)) await visit(element)
  text = text.replace(/\n$/u, '')
  flush()
  return { parts: parts.length ? parts : [{ type: 'text', text: '' }], replyToId }
}

const hasSendableContent = (input: IMMessageInput): boolean =>
  input.parts.some((part) => part.type !== 'text' || !!part.text)

function mediaSource(ctx: Context, src: string, size: number | undefined, maxBytes: number) {
  return {
    size,
    async *stream(options?: { signal?: AbortSignal }) {
      if (src.startsWith('internal:')) {
        const bytes = new Uint8Array((await ctx.http.file(src)).data)
        if (bytes.byteLength > maxBytes) throw new Error('Satori media exceeds size limit')
        yield bytes.slice()
        return
      }
      if (src.startsWith('data:')) { yield dataMediaBytes(src, maxBytes); return }
      // 拒绝非 HTTPS 及 IP 字面量主机名以防 SSRF / NAT64 回环绕过。
      if (!isHttpUrl(src)) throw new Error('unsupported media source')
      const url = new URL(src)
      if (url.protocol !== 'https:' || isIP(url.hostname.replace(/^\[|\]$/gu, ''))) throw new Error('unsupported media source')
      const stream = await ctx.http.get(src, { responseType: 'stream', signal: options?.signal })
      let total = 0
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        if ((total += bytes.byteLength) > maxBytes) throw new Error('Satori media exceeds size limit')
        yield bytes
      }
    },
  }
}

function dataMediaBytes(src: string, maxBytes: number): Uint8Array {
  const comma = src.indexOf(',')
  const payload = src.slice(comma + 1)
  if (comma < 5 || !/(?:^|;)base64$/iu.test(src.slice(5, comma)) || payload.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(payload)) {
    throw new Error('unsupported media source')
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  if (payload.length / 4 * 3 - padding > maxBytes) throw new Error('Satori media exceeds size limit')
  const bytes = new Uint8Array(Buffer.from(payload, 'base64'))
  if (bytes.byteLength > maxBytes) throw new Error('Satori media exceeds size limit')
  return bytes
}

interface SatoriStickerMetadata {
  providerId: string
  stickerId: string
  packId?: string
  name: string
  reference: JsonValue
}

async function stickerImageAttributes(
  provider: IMStickerProvider | undefined,
  context: StickerProviderContext,
  sticker: IMSticker,
): Promise<Record<string, string>> {
  if (!provider || !providerBelongsToAccount(provider, context.session.platformId, context.platformKind)) return {}
  const plan = await provider.prepareSend?.(context, sticker)
  if (!plan || plan.type !== 'native' || plan.providerId !== sticker.providerId || plan.stickerId !== sticker.stickerId) return {}
  const packId = plan.packId ?? ''
  const name = sticker.title ?? sticker.stickerId
  if (!isStickerAttrValue(plan.providerId) || !isStickerAttrValue(plan.stickerId)
    || !isStickerAttrValue(packId, true) || !isStickerAttrValue(name) || !isStickerReference(plan.reference)) {
    throw new Error('Satori sticker metadata is invalid')
  }
  const encoded = Buffer.from(canonicalJson(plan.reference), 'utf8').toString('base64url')
  if (encoded.length > MAX_STICKER_REFERENCE_LENGTH) throw new Error('Satori sticker reference exceeds size limit')
  return {
    [STICKER_PROVIDER_ATTR]: plan.providerId,
    [STICKER_ID_ATTR]: plan.stickerId,
    [STICKER_PACK_ATTR]: packId,
    [STICKER_NAME_ATTR]: name,
    [STICKER_REFERENCE_ATTR]: encoded,
  }
}

function stickerMetadata(attributes: Record<string, unknown>): SatoriStickerMetadata | undefined {
  const metadata = new Map<string, unknown>()
  for (const [key, value] of Object.entries(attributes)) {
    const normalized = key.toLowerCase()
    const attribute = STICKER_ATTR_MAP.get(normalized)
    if (!attribute) {
      if (normalized.startsWith('data-crossgram-sticker-') || normalized.startsWith('datacrossgramsticker')) {
        throw new Error('Satori sticker metadata is incomplete')
      }
      continue
    }
    if (metadata.has(attribute)) throw new Error('Satori sticker metadata is invalid')
    metadata.set(attribute, value)
  }
  if (!metadata.size) return
  if (metadata.size !== STICKER_ATTRIBUTES.length) throw new Error('Satori sticker metadata is incomplete')
  const read = (name: string, allowEmpty = false, maxLength = MAX_STICKER_ATTRIBUTE_LENGTH): string => {
    const value = metadata.get(name)
    if (!isStickerAttrValue(value, allowEmpty, maxLength)) throw new Error('Satori sticker metadata is invalid')
    return value
  }
  return {
    providerId: read(STICKER_PROVIDER_ATTR),
    stickerId: read(STICKER_ID_ATTR),
    packId: read(STICKER_PACK_ATTR, true) || undefined,
    name: read(STICKER_NAME_ATTR),
    reference: decodeStickerReference(read(STICKER_REFERENCE_ATTR, false, MAX_STICKER_REFERENCE_LENGTH)),
  }
}

async function restoreNativeSticker(
  ctx: Context,
  context: StickerProviderContext,
  metadata: SatoriStickerMetadata,
): Promise<IMStickerSendPlan> {
  const provider = ctx.imSticker.get(metadata.providerId)
  if (!provider || !providerBelongsToAccount(provider, context.session.platformId, context.platformKind)) {
    throw new Error('Satori sticker provider is unavailable for this account')
  }
  const sticker = await provider.getSticker(context, metadata.stickerId)
  if (!sticker || sticker.providerId !== metadata.providerId || sticker.stickerId !== metadata.stickerId) {
    throw new Error('Satori sticker is unavailable')
  }
  const plan = await provider.prepareSend?.(context, sticker)
  if (!plan || plan.type !== 'native' || plan.providerId !== metadata.providerId
    || plan.stickerId !== metadata.stickerId || plan.packId !== metadata.packId
    || !isStickerReference(plan.reference) || canonicalJson(plan.reference) !== canonicalJson(metadata.reference)) {
    throw new Error('Satori sticker metadata does not match the provider')
  }
  return plan
}

const isStickerAttrValue = (value: unknown, allowEmpty = false, maxLength = MAX_STICKER_ATTRIBUTE_LENGTH): value is string =>
  typeof value === 'string' && value.length <= maxLength && (allowEmpty || !!value)

function decodeStickerReference(value: string): JsonValue {
  if (value.length > MAX_STICKER_REFERENCE_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) {
    throw new Error('Satori sticker reference is invalid')
  }
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error('Satori sticker reference is invalid')
  try {
    const reference: unknown = JSON.parse(decodeUtf8Fatal(bytes))
    if (isStickerReference(reference)) return reference
  } catch {}
  throw new Error('Satori sticker reference is invalid')
}

function isStickerReference(value: unknown, depth = 0, budget = { entries: 0, chars: 0 }): value is JsonValue {
  if (depth > MAX_STICKER_REFERENCE_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return (budget.chars += value.length) <= MAX_STICKER_REFERENCE_LENGTH
  if (Array.isArray(value)) {
    return (budget.entries += value.length) <= MAX_STICKER_REFERENCE_KEYS && value.every((item) => isStickerReference(item, depth + 1, budget))
  }
  if (!isPlainObject(value)) return false
  const entries = Object.entries(value)
  return (budget.entries += entries.length) <= MAX_STICKER_REFERENCE_KEYS
    && entries.every(([key, item]) => !FORBIDDEN_KEYS.has(key) && (budget.chars += key.length) <= MAX_STICKER_REFERENCE_LENGTH && isStickerReference(item, depth + 1, budget))
}

function textElements(part: Extract<IMMessagePart, { type: 'text' }>, numeric = true): h[] {
  const output: h[] = []
  let offset = 0
  for (const entity of [...(part.entities ?? [])].sort((left, right) => left.offset - right.offset)) {
    if (entity.offset < offset || entity.offset > part.text.length) continue
    if (entity.offset > offset) output.push(h.text(part.text.slice(offset, entity.offset)))
    const value = part.text.slice(entity.offset, entity.offset + entity.length)
    if (entity.type === 'mention') output.push(h.at(numeric ? entity.numericId ?? entity.userId : entity.userId, { name: value.replace(/^@/u, '') }))
    else if (entity.type === 'custom-emoji') output.push(h.emoji(entity.definition.key, { name: value }))
    else output.push(h.text(value))
    offset = entity.offset + entity.length
  }
  if (offset < part.text.length) output.push(h.text(part.text.slice(offset)))
  return output.length ? output : [h.text(part.text)]
}

function chronological(messages: readonly IMMessage[], excludeId?: string): IMMessage[] {
  const unique = new Map<string, IMMessage>()
  for (const message of messages) if (message.id !== excludeId) unique.set(message.id, message)
  return [...unique.values()].sort((left, right) =>
    left.timestamp - right.timestamp
    || (left.nativeOrderKey && right.nativeOrderKey ? left.nativeOrderKey.localeCompare(right.nativeOrderKey) : 0)
    || left.id.localeCompare(right.id))
}

const named = (name: string) => ({ name, nick: name })
const numericUserId = (metadata: Record<string, unknown> | undefined, fallback: string, numeric: boolean): string =>
  numeric && typeof metadata?.qq === 'string' && metadata.qq ? metadata.qq : fallback

function satoriScope(conversation: IMConversation): { channel: Universal.Channel, guild?: Universal.Guild } {
  const channel: Universal.Channel = { id: conversation.id, type: conversation.kind === 'direct' ? 1 : 0, name: conversation.title }
  return conversation.kind === 'direct' ? { channel } : { channel, guild: { id: conversation.spaceId ?? conversation.id, name: conversation.title } }
}

/** 优先使用数字 QQ 号（`user.metadata.qq`）作为用户 ID，而非不透明的 NT UID。 */
function satoriUser(id: string, user: IMMessage['sender'], avatar?: string, numeric = true): Universal.User {
  const userId = numericUserId(user?.metadata, id, numeric)
  const name = user ? userDisplayName({ ...user, id: userId }) : userId
  return { id: userId, ...named(name), ...(avatar ? { avatar } : {}), ...(user?.metadata?.bot === true ? { isBot: true } : {}) }
}

function satoriMessageUser(message: IMMessage, avatar?: string, numeric = true): Universal.User {
  if (message.content.serviceAction && (!message.senderId || message.senderId === '0')) {
    return { id: message.senderId || '0', ...named('系统消息') }
  }
  return satoriUser(message.senderId, message.sender, avatar, numeric)
}

function satoriMessage(message: IMMessage, conversation: IMConversation, content: string, user: Universal.User) {
  const scope = satoriScope(conversation)
  const member: Universal.GuildMember | undefined = conversation.kind === 'direct'
    ? undefined
    : { ...named(message.senderTitle?.trim() || user.nick || user.name || user.id), ...(user.avatar ? { avatar: user.avatar } : {}) }
  return {
    scope, member,
    message: { id: message.id, content, createdAt: message.timestamp * 1_000, ...scope, user, ...(member ? { member } : {}) } satisfies Universal.Message,
  }
}

function satoriServiceMember(member: IMServiceMember): Universal.GuildMember {
  const name = member.name?.trim() || member.id
  return { user: { id: member.id, ...named(name) }, ...named(name) }
}

function satoriGuildMember(member: IMConversationMember, avatar?: string, numeric = true): Universal.GuildMember {
  const user = satoriUser(member.user.id, member.user, avatar, numeric)
  return {
    user, ...named(member.title?.trim() || user.nick!),
    ...(avatar ? { avatar } : {}),
    title: member.title,
    joinedAt: member.joinedAt === undefined ? undefined : member.joinedAt * 1_000,
  }
}

const stringAttr = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
function numberAttr(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(number) && number >= 0 ? number : undefined
}
const positiveNumberAttr = (value: unknown): number | undefined => {
  const number = numberAttr(value)
  return number !== undefined && number > 0 ? number : undefined
}
