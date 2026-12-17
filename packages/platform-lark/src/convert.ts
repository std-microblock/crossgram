import {
  isPlainObject,
  type IMConversation, type IMMedia, type IMMessage, type IMMessageInput, type IMMessageInputPart,
  type IMMessagePart, type IMTextEntity, type IMUser,
} from '@mtproto-relay/bridge'
import { larkMessageTimestamp, larkSenderOpenId, type LarkChat, type LarkMediaLocator, type LarkMention, type LarkMessage } from './types.js'

type MediaInputPart = IMMessageInputPart & { type: 'media' }

/** 单条发送计划项；text/post 的 content 已是 Lark JSON 字符串，媒体项由调用方上传后组包。 */
export type LarkSendPlanItem =
  | { kind: 'text', content: string }
  | { kind: 'post', content: string }
  | { kind: 'image' | 'audio' | 'file', media: MediaInputPart }

const STYLE_KEYS = ['bold', 'italic', 'underline', 'strikethrough'] as const

export function parseLarkMessage(message: LarkMessage): {
  parts: IMMessagePart<LarkMediaLocator>[]
  replyToId?: string
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(message.content || '{}')
  } catch {
    parsed = {}
  }
  const record = isPlainObject(parsed) ? parsed : {}
  const parts: IMMessagePart<LarkMediaLocator>[] = []
  const messageId = message.message_id
  const type = message.messageType ?? 'unknown'
  switch (type) {
    case 'text': {
      const text = nonEmpty(record.text)
      if (text) parts.push(mentionTextPart(text, message.mentions ?? []))
      break
    }
    case 'post':
    case 'architecture':
      parts.push(...postParts(record, messageId))
      break
    case 'image':
    case 'sticker': {
      const key = nonEmpty(type === 'image' ? record.image_key : record.sticker_key)
      if (key) parts.push({ type: 'media', media: imageMedia(key, messageId) })
      break
    }
    case 'file':
    case 'audio':
    case 'media': {
      const fileKey = nonEmpty(record.file_key)
      if (fileKey) {
        const defaultName = type === 'audio' ? 'voice.ogg' : type === 'media' ? 'video.mp4' : undefined
        const media = fileMedia(fileKey, messageId, type === 'audio' ? defaultName : nonEmpty(record.file_name) ?? defaultName)
        if (type === 'audio') media.voice = true
        if (type !== 'file' && typeof record.duration === 'number') media.duration = Math.round(record.duration / 1000)
        parts.push({ type: 'media', media })
      }
      break
    }
    default:
      break
  }
  if (!parts.length) parts.push({ type: 'text', text: `[飞书消息:${type}]` })
  return { parts, replyToId: (message.parent_id || message.root_id) || undefined }
}

function mentionTextPart(text: string, mentions: LarkMention[]): IMMessagePart<LarkMediaLocator> {
  if (!mentions.length) return { type: 'text', text }
  const byKey = new Map(mentions.map((item) => [item.key, item]))
  let replaced = ''
  let consumed = 0
  const entities: IMTextEntity[] = []
  for (const match of text.matchAll(/@_user_\d+/g)) {
    const mention = byKey.get(match[0])
    if (!mention) continue
    const label = `@${mention.name ?? '成员'}`
    const offset = replaced.length + (match.index - consumed)
    replaced += text.slice(consumed, match.index) + label
    consumed = match.index + match[0].length
    if (mention.id?.open_id) entities.push({ type: 'mention', offset, length: label.length, userId: mention.id.open_id })
  }
  replaced += text.slice(consumed)
  return { type: 'text', text: replaced, ...(entities.length ? { entities } : {}) }
}

function postParts(post: Record<string, unknown>, messageId: string): IMMessagePart<LarkMediaLocator>[] {
  const parts: IMMessagePart<LarkMediaLocator>[] = []
  const paragraphs = Array.isArray(post.content) ? post.content : []
  let text = nonEmpty(post.title) ? `${post.title}\n` : ''
  let entities: IMTextEntity[] = []
  const flushText = () => {
    if (text) parts.push({ type: 'text', text, ...(entities.length ? { entities } : {}) })
    text = ''
    entities = []
  }
  for (const paragraph of paragraphs) {
    for (const raw of Array.isArray(paragraph) ? paragraph : []) {
      if (!isPlainObject(raw)) continue
      if (raw.tag === 'text' || raw.tag === 'a') {
        const value = nonEmpty(raw.text)
        if (!value) continue
        if (raw.tag === 'a') {
          entities.push({ type: 'text-link', offset: text.length, length: value.length, url: String(raw.href ?? '') })
        } else {
          entities.push(...nodeStyleEntities(raw.style, text.length))
        }
        text += value
      } else if (raw.tag === 'at') {
        const label = `@${nonEmpty(raw.user_name) ?? '成员'}`
        const userId = nonEmpty(raw.user_id)
        if (userId) entities.push({ type: 'mention', offset: text.length, length: label.length, userId })
        text += label
      } else if (raw.tag === 'img' || raw.tag === 'media') {
        flushText()
        const key = nonEmpty(raw.tag === 'img' ? raw.image_key : raw.file_key)
        if (key) {
          parts.push({
            type: 'media',
            media: raw.tag === 'img' ? imageMedia(key, messageId) : fileMedia(key, messageId, nonEmpty(raw.file_name) ?? 'video.mp4'),
          })
        }
      } else if (raw.tag === 'emotion') {
        text += '[表情]'
      }
    }
    text += '\n'
  }
  flushText()
  return parts
}

function nodeStyleEntities(style: unknown, base: number): IMTextEntity[] {
  if (!isPlainObject(style)) return []
  const entities: IMTextEntity[] = []
  for (const type of STYLE_KEYS) {
    const range = style[type]
    if (Array.isArray(range) && typeof range[0] === 'number' && typeof range[1] === 'number') {
      entities.push({ type, offset: base + range[0], length: Math.max(0, range[1] - range[0]) })
    }
  }
  return entities
}

export function imageMedia(fileKey: string, messageId: string): IMMedia<LarkMediaLocator> {
  return { id: fileKey, kind: 'image', locator: { messageId, fileKey, type: 'image' } }
}

function fileMedia(fileKey: string, messageId: string, name?: string): IMMedia<LarkMediaLocator> {
  return { id: fileKey, kind: 'file', ...(name ? { name } : {}), locator: { messageId, fileKey, type: 'file' } }
}

export function buildSendPlan(input: IMMessageInput): LarkSendPlanItem[] {
  const plan: LarkSendPlanItem[] = []
  let textParts: Array<{ text: string, entities: IMTextEntity[] }> = []
  const flush = () => {
    if (!textParts.length) return
    const hasStyle = textParts.some((p) => p.entities.some((e) => e.type !== 'mention'))
    if (hasStyle) {
      plan.push({ kind: 'post', content: JSON.stringify({ content: textParts.map((p) => postNodes(p.text, p.entities)) }) })
    } else {
      const text = textParts.map((p) => renderEntities(p.text, p.entities)).filter(Boolean).join('\n')
      if (text) plan.push({ kind: 'text', content: JSON.stringify({ text }) })
    }
    textParts = []
  }
  for (const part of input.parts) {
    if (part.type === 'text') {
      textParts.push({ text: part.text, entities: part.entities ?? [] })
    } else if (part.type === 'media') {
      flush()
      const kind = part.media.kind === 'image' ? 'image' : part.media.voice ? 'audio' : 'file'
      plan.push({ kind, media: part })
    } else {
      throw new Error('Lark native stickers are not supported')
    }
  }
  flush()
  return plan
}

/** 把文本与实体切成飞书 post 节点序列（样式、链接、@提及）。 */
function postNodes(text: string, entities: IMTextEntity[]): unknown[] {
  const nodes: unknown[] = []
  const pushPlain = (piece: string) => {
    if (!piece) return
    const last = nodes.at(-1) as { tag: string, text?: string } | undefined
    if (last?.tag === 'text' && !('style' in last)) last.text += piece
    else nodes.push({ tag: 'text', text: piece })
  }
  walkEntities(text, entities, pushPlain, (entity, piece) => {
    if (entity.type === 'mention') {
      const userName = piece.replace(/^@/, '')
      nodes.push({ tag: 'at', user_id: entity.userId, ...(userName ? { user_name: userName } : {}) })
    } else if (entity.type === 'text-link') {
      nodes.push({ tag: 'a', text: piece, href: entity.url })
    } else {
      nodes.push({ tag: 'text', text: piece, style: { [entity.type]: [0, piece.length] } })
    }
  })
  return nodes
}

function renderEntities(text: string, entities: IMTextEntity[]): string {
  if (!entities.length) return text
  let out = ''
  walkEntities(text, entities, (piece) => { out += piece }, (entity, piece) => {
    out += entity.type === 'mention' ? `<at user_id="${entity.userId}"></at>` : piece
  })
  return out
}

function walkEntities(
  text: string,
  entities: IMTextEntity[],
  onPlain: (piece: string) => void,
  onEntity: (entity: IMTextEntity, piece: string) => void,
): void {
  const sorted = [...entities].sort((a, b) => a.offset - b.offset)
  let consumed = 0
  for (const entity of sorted) {
    const start = Math.max(consumed, entity.offset)
    const end = Math.min(text.length, entity.offset + entity.length)
    if (start >= end) continue
    onPlain(text.slice(consumed, start))
    onEntity(entity, text.slice(start, end))
    consumed = end
  }
  onPlain(text.slice(consumed))
}

export function toConversation(
  chat: LarkChat | null,
  chatId: string,
  fallback: { kind: 'direct' | 'group', title?: string },
): IMConversation<LarkMediaLocator> {
  const kind = chat ? (chat.chat_type === 'p2p' || fallback.kind === 'direct' ? 'direct' : 'group') : fallback.kind
  return {
    id: chatId,
    kind,
    title: chat?.name?.trim() || fallback.title?.trim() || chatId,
    ...(kind === 'group' ? {
      selfRole: 'member' as const,
      ...(chat ? { metadata: { memberCount: chat.member_count, external: chat.external } } : {}),
    } : {}),
    ...(chat?.avatar ? { avatar: avatarMedia(chat.avatar, chatId) } : {}),
  }
}

export function avatarMedia(url: string, id: string): IMMedia<LarkMediaLocator> {
  return { id, kind: 'image', mimeType: 'image/jpeg', locator: { url } }
}

export function toSenderUser(message: LarkMessage, fallbackName?: string): IMUser<LarkMediaLocator> | undefined {
  const openId = larkSenderOpenId(message.sender)
  return openId ? { id: openId, firstName: fallbackName ?? openId } : undefined
}

/** 事件与轮询共用的消息投影；deleted 返回 null。 */
export function toIncomingMessage(message: LarkMessage, selfId: string): IMMessage<LarkMediaLocator> | null {
  if (message.deleted) return null
  const senderOpenId = larkSenderOpenId(message.sender)
  const { parts, replyToId } = parseLarkMessage(message)
  return {
    id: message.message_id,
    conversationId: message.chat_id,
    senderId: senderOpenId ?? 'unknown',
    content: { parts },
    timestamp: larkMessageTimestamp(message.create_time),
    outgoing: senderOpenId === selfId,
    ...(replyToId ? { replyToId } : {}),
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}
