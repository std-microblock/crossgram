import type { tl } from '@mtcute/core'
import { withAutoLinkEntities } from './message-entities.js'
import {
  cardUrl, isServiceMessage, messageMentionsUser, messageText,
  type IMConversationKind, type IMMedia, type IMProjectableMessage,
} from './platform.js'

/** 逐条消息的媒体/属性类别位掩码，供共享媒体过滤与部分索引直接下推到 SQL。 */
export const SEARCH_KIND = {
  PHOTO: 1,
  VIDEO: 2,
  DOCUMENT: 4,
  URL: 8,
  GIF: 16,
  VOICE: 32,
  MUSIC: 64,
  /** 投影为 MessageService 的系统提示，只在通话记录过滤中出现。 */
  SERVICE: 128,
  /** 群聊中 @ 了自己或回复了自己的消息（Telegram 的「提及」）。 */
  MENTION: 256,
  PHONE_CALL: 512,
} as const

export interface MessageSearchContext {
  selfUserId?: string
  selfNumericUserId?: string
  conversationKind?: IMConversationKind
  repliesToSelf?: boolean
}

type SearchMedia = Pick<IMMedia, 'kind' | 'mimeType' | 'voice'>

const MESSAGE_LEVEL_KINDS = SEARCH_KIND.URL | SEARCH_KIND.MENTION | SEARCH_KIND.PHONE_CALL

const FILTER_KINDS: Partial<Record<tl.TypeMessagesFilter['_'], number>> = {
  inputMessagesFilterEmpty: 0,
  inputMessagesFilterPhotos: SEARCH_KIND.PHOTO,
  inputMessagesFilterVideo: SEARCH_KIND.VIDEO,
  inputMessagesFilterPhotoVideo: SEARCH_KIND.PHOTO | SEARCH_KIND.VIDEO,
  inputMessagesFilterDocument: SEARCH_KIND.DOCUMENT,
  inputMessagesFilterUrl: SEARCH_KIND.URL,
  inputMessagesFilterGif: SEARCH_KIND.GIF,
  inputMessagesFilterVoice: SEARCH_KIND.VOICE,
  inputMessagesFilterRoundVoice: SEARCH_KIND.VOICE,
  inputMessagesFilterMusic: SEARCH_KIND.MUSIC,
  inputMessagesFilterMyMentions: SEARCH_KIND.MENTION,
  inputMessagesFilterPhoneCalls: SEARCH_KIND.PHONE_CALL,
}

export function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
}

/** 归一化后按空白拆分去重，所有词需同时命中（AND）。 */
export function normalizeSearchTerms(query: string): string[] {
  return [...new Set(normalizeSearchText(query).split(/\s+/u).filter(Boolean))]
}

/** 正文、卡片标题与描述、媒体文件名和链接地址，换行连接后归一化。 */
export function messageSearchText(message: IMProjectableMessage<unknown>): string {
  if (isServiceMessage(message)) return ''
  const pieces = [messageText(message)]
  for (const part of message.content.parts) {
    if (part.type === 'media' && part.media.name) pieces.push(part.media.name)
    else if (part.type === 'card') {
      pieces.push(part.card.title)
      if (part.card.description) pieces.push(part.card.description)
      if (part.card.url) pieces.push(part.card.url)
    } else if (part.type === 'text') {
      for (const entity of part.entities ?? []) {
        if (entity.type === 'text-link') pieces.push(entity.url)
      }
    }
  }
  return normalizeSearchText(pieces.filter(Boolean).join('\n'))
}

export function isAnimatedImageMime(mimeType: string | null | undefined): boolean {
  return mimeType === 'image/gif' || mimeType === 'image/apng'
}

export function mediaSearchKind(media: SearchMedia | null | undefined): number {
  if (!media) return 0
  if (isAnimatedImageMime(media.mimeType)) return SEARCH_KIND.GIF
  if (media.kind === 'image') return SEARCH_KIND.PHOTO
  if (media.voice === true) return SEARCH_KIND.VOICE
  if (media.mimeType?.startsWith('video/')) return SEARCH_KIND.VIDEO
  if (media.mimeType?.startsWith('audio/')) return SEARCH_KIND.MUSIC
  return SEARCH_KIND.DOCUMENT
}

export function messageHasLink(message: IMProjectableMessage<unknown>): boolean {
  return message.content.parts.some((part) => {
    if (part.type === 'card') return Boolean(cardUrl(part.card))
    if (part.type !== 'text') return false
    if (part.entities?.some((e) => e.type === 'text-link' || e.type === 'conversation-link')) return true
    return Boolean(withAutoLinkEntities(part.text)?.some((e) =>
      e._ === 'messageEntityUrl' || e._ === 'messageEntityTextUrl'))
  })
}

export function messageSearchKinds(
  message: IMProjectableMessage<unknown>,
  context: MessageSearchContext = {},
): number {
  if (isServiceMessage(message)) {
    return message.content.serviceAction?.type === 'phone-call'
      ? SEARCH_KIND.SERVICE | SEARCH_KIND.PHONE_CALL
      : SEARCH_KIND.SERVICE
  }
  let kinds = messageHasLink(message) ? SEARCH_KIND.URL : 0
  if (
    context.conversationKind && context.conversationKind !== 'direct'
    && !message.outgoing
    && (context.repliesToSelf || (
      context.selfUserId !== undefined
      && messageMentionsUser(message, context.selfUserId, context.selfNumericUserId)
    ))
  ) kinds |= SEARCH_KIND.MENTION
  for (const part of message.content.parts) {
    if (part.type === 'media') kinds |= mediaSearchKind(part.media)
  }
  return kinds
}

/** Telegram 过滤器到位掩码：`0` 表示不过滤，`null` 表示本地无法提供。 */
export function filterSearchKinds(filter: tl.TypeMessagesFilter): number | null {
  return FILTER_KINDS[filter._] ?? null
}

/** 分片级精确过滤：链接/提及/通话这类消息级类别只算在首个分片上。 */
export function partMatchesSearchKinds(
  messageKinds: number,
  part: { ordinal: number, media?: SearchMedia | null },
  kinds: number,
): boolean {
  return partKindsMatchSearchKinds(messageKinds, part.ordinal, mediaSearchKind(part.media), kinds)
}

export function partKindsMatchSearchKinds(
  messageKinds: number,
  ordinal: number,
  partKind: number,
  kinds: number,
): boolean {
  if (!kinds || (kinds & partKind)) return true
  return ordinal === 0 && Boolean(kinds & messageKinds & MESSAGE_LEVEL_KINDS)
}

export function escapeRegExpLiteral(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|/-]/gu, (char) => `\\${char}`)
}

/** 提取相邻非控制/非空白 Unicode 码点 2-gram，与 PostgreSQL `crossgram_search_bigrams` 严格一致。 */
export function searchTermBigrams(terms: readonly string[]): string[] {
  const bigrams = new Set<string>()
  for (const term of terms) {
    const chars = Array.from(term)
    for (let i = 0; i + 1 < chars.length; i++) {
      if ((chars[i]!.codePointAt(0) ?? 0) > 32 && (chars[i + 1]!.codePointAt(0) ?? 0) > 32) {
        bigrams.add(chars[i]! + chars[i + 1]!)
      }
    }
  }
  return [...bigrams]
}
