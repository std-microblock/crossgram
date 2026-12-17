import type { Logger } from 'cordis'
import {
  RecentPromiseCache, SingleFlight, formatError, isPlainObject,
  type IMConversation, type IMMedia, type IMMessage, type IMMessageSnapshot, type IMUser,
  type JsonValue, type PlatformSession,
} from '@mtproto-relay/bridge'
import type { QQNTClient } from './client.js'
import { isDetailedMultiForwardPreview, multiForwardBundleId, wireMessageHasQQFace } from './mapping.js'
import { parseQQMarkdown } from './markdown.js'
import type { QQMediaLocator, WireMessage, WireMultiForwardLocator } from './protocol.js'
import { waitAtMost } from './reactions.js'

const MULTI_FORWARD_CACHE_LIMIT = 256
const REACTION_CATALOG_GRACE_MS = 10

export interface MultiForwardHost {
  readonly client: QQNTClient
  readonly logger?: Logger
  ensureReactionCatalog(): Promise<unknown>
  findKnownConversation(id: string): IMConversation<QQMediaLocator> | undefined
  getConversation(session: PlatformSession, id: string): Promise<IMConversation<QQMediaLocator> | null>
  getUser(session: PlatformSession, id: string): Promise<IMUser<QQMediaLocator> | null>
  isFilteredGrayTip(message: WireMessage): boolean
  mapMessage(message: WireMessage): IMMessage<QQMediaLocator>
}

export function parseMultiForwardLocator(value: JsonValue): WireMultiForwardLocator {
  if (!isPlainObject(value) || typeof value.conversationId !== 'string' || typeof value.rootMessageId !== 'string'
    || (value.parentMessageId !== undefined && typeof value.parentMessageId !== 'string')) {
    throw new TypeError('invalid QQ merged-forward locator')
  }
  return {
    conversationId: value.conversationId,
    rootMessageId: value.rootMessageId,
    ...(typeof value.parentMessageId === 'string' && value.parentMessageId ? { parentMessageId: value.parentMessageId } : {}),
  }
}

export class QQMultiForwardCache {
  private readonly messages = new RecentPromiseCache<string, WireMessage[]>(MULTI_FORWARD_CACHE_LIMIT)
  private readonly previews = new SingleFlight<string, string | undefined>()

  constructor(private readonly host: MultiForwardHost) {}

  async preparePreviews(message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>> {
    let changed = false
    const parts = await Promise.all(message.content.parts.map(async (part) => {
      if (part.type !== 'message-bundle') return part
      if (part.bundle.preview && isDetailedMultiForwardPreview(part.bundle.preview)) return part
      const locator = parseMultiForwardLocator(part.bundle.locator)
      const preview = await this.previews.run(part.bundle.id, () =>
        this.loadMessages(locator).then(wireMultiForwardPreview).catch((error) => {
          this.host.logger?.warn('merged-forward preview lookup failed bundle=%s error=%s', part.bundle.id, formatError(error, true))
          return undefined
        }))
      if (!preview) return part
      changed = true
      return { ...part, bundle: { ...part.bundle, preview } }
    }))
    return changed ? { ...message, content: { ...message.content, parts } } : message
  }

  async loadAvatar(session: PlatformSession, locator: WireMultiForwardLocator): Promise<IMMedia<QQMediaLocator> | undefined> {
    const known = this.host.findKnownConversation(locator.conversationId)
    if (known?.avatar) return known.avatar
    return (await this.host.getConversation(session, locator.conversationId).catch(() => null))?.avatar ?? known?.avatar
  }

  async loadBundle(session: PlatformSession, locator: WireMultiForwardLocator): Promise<IMMessageSnapshot<QQMediaLocator>[]> {
    const reactionWarmup = this.host.ensureReactionCatalog().catch(() => undefined)
    const knownOuter = this.host.findKnownConversation(locator.conversationId)
    const [rawMessages, outerConversation] = await Promise.all([
      this.loadMessages(locator),
      knownOuter ? Promise.resolve(knownOuter) : this.host.getConversation(session, locator.conversationId).catch(() => null),
    ])
    const messages = rawMessages.filter((message) => !this.host.isFilteredGrayTip(message))
    await waitAtMost(reactionWarmup, REACTION_CATALOG_GRACE_MS)
    if (messages.some(wireMessageHasQQFace)) await reactionWarmup
    const senders = new SingleFlight<string, IMUser<QQMediaLocator> | null>()
    return Promise.all(messages.map(async (message) => {
      let mapped = rebaseMedia(this.host.mapMessage(message), outerConversation ?? undefined)
      if (!mapped.sender) {
        mapped = { ...mapped, sender: (await senders.run(message.senderId, () => this.host.getUser(session, message.senderId).catch(() => null))) ?? undefined }
      }
      const { conversationId: _conversationId, ...snapshot } = await this.preparePreviews(mapped)
      return snapshot
    }))
  }

  private loadMessages(locator: WireMultiForwardLocator): Promise<WireMessage[]> {
    const key = multiForwardBundleId(locator)
    const existing = this.messages.get(key)
    if (existing) return existing
    const pending = this.host.client.getMultiForwardMessages(locator)
    this.messages.set(key, pending)
    return pending
  }
}

function rebaseMedia(
  message: IMMessage<QQMediaLocator>,
  outer: IMConversation<QQMediaLocator> | undefined,
): IMMessage<QQMediaLocator> {
  const chatType = outer?.metadata?.chatType
  const peerUid = outer?.metadata?.qqPeerUid
  if ((chatType !== 1 && chatType !== 2 && chatType !== 8 && chatType !== 134) || typeof peerUid !== 'string' || !peerUid) {
    return message
  }
  const physicalChatType: 1 | 2 = chatType === 2 ? 2 : 1
  let changed = false
  const parts = message.content.parts.map((part) => {
    if (part.type !== 'media' || !part.media.locator) return part
    changed ||= part.media.locator.chatType !== physicalChatType || part.media.locator.peerUid !== peerUid
    return { ...part, media: { ...part.media, locator: { ...part.media.locator, chatType: physicalChatType, peerUid } } }
  })
  return changed ? { ...message, content: { ...message.content, parts } } : message
}

function wireMultiForwardPreview(messages: readonly WireMessage[]): string | undefined {
  const lines = messages.slice(0, 4).map((message) => {
    const sender = message.sender?.alias?.trim() || message.sender?.name?.trim() || message.senderId
    const content = message.parts.map((part) => {
      if (part.type === 'text') return part.text.trim()
      if (part.type === 'media') return part.media.name?.trim() || (part.media.kind === 'image' ? '[图片]' : '[文件]')
      if (part.type === 'sticker') return part.sticker.title?.trim() || '[表情]'
      if (part.type === 'multi-forward') return `查看${part.title || '聊天记录'}`
      if (part.type === 'markdown') return parseQQMarkdown(part.content).text
      if (part.type === 'inline-keyboard') return part.keyboard.rows.flatMap((row) => row.buttons.map((b) => b.label)).join(' ')
      return part.card.title?.trim() || part.card.description?.trim() || '[卡片消息]'
    }).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
    return content ? `${sender}: ${content}` : ''
  }).filter(Boolean)
  return lines.join('\n') || undefined
}
