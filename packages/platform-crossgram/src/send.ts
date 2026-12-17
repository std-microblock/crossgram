import { randomUUID } from 'node:crypto'
import {
  BoundedMap, IMMessageSendRejectedError, SingleFlight, messagePartText,
  type IMConversationRef, type IMForwardMessagesOptions, type IMMedia, type IMMessage,
  type IMMessageInput, type IMTransferOptions, type PlatformSession,
} from '@mtproto-relay/bridge'
import { QQNTMessageSendRejectedError, type QQNTClient, type QQOutboundMedia, type QQSendPart } from './client.js'
import { isOrdinaryQQFile, stickerExtension } from './mapping.js'
import type { QQMediaLocator, QQStickerReference, WireMessage, WireSendOptions, WireTextPart, WireUser } from './protocol.js'

const ORIGIN_TTL_MS = 120_000

export async function withOriginRequest<T>(
  originSessions: Map<string, string>,
  originTimers: Set<NodeJS.Timeout>,
  platformSessionId: string,
  run: (originRequestId: string) => Promise<T>,
): Promise<T> {
  const originRequestId = randomUUID()
  originSessions.set(originRequestId, platformSessionId)
  try {
    return await run(originRequestId)
  } finally {
    const timer = setTimeout(() => {
      originTimers.delete(timer)
      originSessions.delete(originRequestId)
    }, ORIGIN_TTL_MS)
    timer.unref()
    originTimers.add(timer)
  }
}

export async function buildOutgoingParts(
  content: IMMessageInput,
  getUser: (userId: string) => Promise<WireUser | null>,
): Promise<{ parts: QQSendPart[], sticker?: QQStickerReference }> {
  const users = new SingleFlight<string, WireUser | null>()
  const textParts: WireTextPart[] = []
  for (const part of content.parts) {
    if (part.type !== 'text') continue
    const entities: NonNullable<WireTextPart['entities']> = []
    const renames: Array<{
      offset: number, oldLength: number, text: string,
      entity: Extract<NonNullable<WireTextPart['entities']>[number], { type: 'mention' }>,
    }> = []
    for (const entity of part.entities ?? []) {
      if (entity.type === 'mention') {
        const user = await users.run(entity.userId, () => getUser(entity.userId).catch(() => null))
        const numericId = entity.numericId ?? user?.numericId
        const outgoing: Extract<NonNullable<WireTextPart['entities']>[number], { type: 'mention' }> = { ...entity, numericId }
        entities.push(outgoing)
        // Telegram 补全插入 `@QQ号`；QQ 端艾特显示取发送文本，落屏前改写为 `@昵称` 并顺移后续实体偏移。
        const name = user?.name?.trim()
        if (name && name !== numericId && entity.offset >= 0 && entity.length > 0
          && entity.offset + entity.length <= part.text.length
          && part.text.slice(entity.offset, entity.offset + entity.length) !== `@${name}`) {
          renames.push({ offset: entity.offset, oldLength: entity.length, text: `@${name}`, entity: outgoing })
        }
      } else if (entity.type === 'custom-emoji') {
        const match = /^1:(\d+)$/.exec(entity.definition.key)
        if (match) entities.push({ type: 'qq-face', offset: entity.offset, length: entity.length, faceId: match[1]!, faceType: 1 })
      }
    }
    let text = part.text
    if (renames.length) {
      const sorted = [...renames].sort((a, b) => a.offset - b.offset)
      for (let i = sorted.length - 1; i >= 0; i--) {
        const r = sorted[i]!
        text = text.slice(0, r.offset) + r.text + text.slice(r.offset + r.oldLength)
      }
      for (const entity of entities) {
        entity.offset += sorted.filter((r) => r.offset < entity.offset).reduce((sum, r) => sum + r.text.length - r.oldLength, 0)
      }
      for (const r of renames) r.entity.length = r.text.length
    }
    textParts.push({ type: 'text', text, entities: entities.length ? entities : undefined })
  }

  const mediaParts = content.parts.filter((part) => part.type === 'media')
  const stickerParts = content.parts.filter((part) => part.type === 'sticker')
  if (stickerParts.length > 1 || mediaParts.length > 9) {
    throw new Error('QQNT supports either one sticker or up to nine media items per message')
  }
  let sticker: QQStickerReference | undefined
  let stickerMedia: QQOutboundMedia | undefined
  const stickerPart = stickerParts[0]
  if (stickerPart?.type === 'sticker') {
    if (stickerPart.sticker.type === 'native') {
      sticker = stickerPart.sticker.reference as unknown as QQStickerReference
    } else {
      const plan = stickerPart.sticker
      stickerMedia = {
        kind: plan.format === 'video' ? 'file' : 'image',
        name: `sticker-${plan.stickerId}.${stickerExtension(plan.mimeType, plan.format)}`,
        mimeType: plan.mimeType, width: plan.width, height: plan.height, source: plan.source,
      }
    }
  }
  const mediaCount = mediaParts.length + (stickerMedia ? 1 : 0)
  if (mediaCount > 9) throw new Error('QQNT supports at most nine media items per message')
  const text = textParts.map((part) => part.text).join('\n') || undefined
  const voiceParts = mediaParts.filter((part) => part.media.voice)
  if (voiceParts.length && (voiceParts.length !== 1 || mediaCount !== 1 || text || sticker || content.replyToNativeSequence)) {
    throw new Error('QQNT voice messages must contain exactly one voice item')
  }

  let textCursor = 0
  let mediaCursor = 0
  const parts: QQSendPart[] = content.parts.flatMap((part): QQSendPart[] => {
    if (part.type === 'text') return [textParts[textCursor++]!]
    if (part.type === 'media') {
      const m = part.media
      return [{
        type: 'media',
        media: {
          kind: m.kind, name: m.name ?? `upload-${Date.now()}-${mediaCursor++}`,
          mimeType: m.mimeType, width: m.width, height: m.height, duration: m.duration, voice: m.voice, source: m.source,
        },
      }]
    }
    return stickerMedia ? [{ type: 'media', media: stickerMedia }] : []
  })
  return { parts, sticker }
}

export async function sendWireMessage(
  client: QQNTClient,
  conversationId: string,
  parts: QQSendPart[],
  options: IMTransferOptions,
  transfer: WireSendOptions,
  splitCache: BoundedMap<string, WireMessage>,
): Promise<WireMessage> {
  try {
    return await sendWireMessageInner(client, conversationId, parts, options, transfer, splitCache)
  } catch (error) {
    if (error instanceof QQNTMessageSendRejectedError) {
      throw new IMMessageSendRejectedError('platform-rejected', error.message, { cause: error })
    }
    throw error
  }
}

async function sendWireMessageInner(
  client: QQNTClient,
  conversationId: string,
  parts: QQSendPart[],
  options: IMTransferOptions,
  transfer: WireSendOptions,
  splitCache: BoundedMap<string, WireMessage>,
): Promise<WireMessage> {
  const media = parts.flatMap((part) => part.type === 'media' ? [part.media] : [])
  if (!media.some(isOrdinaryQQFile)) return client.sendMessage(conversationId, parts, options, transfer)

  type Plan = { media: Array<{ item: QQOutboundMedia, index: number }>, includeText?: boolean, includeReply?: boolean }
  const plans: Plan[] = []
  const hasText = parts.some((part) => part.type === 'text')
  const firstIsFile = isOrdinaryQQFile(media[0]!)
  if (hasText && firstIsFile) plans.push({ media: [], includeText: true, includeReply: true })
  let rich: Plan['media'] = []
  const flushRich = () => { if (rich.length) { plans.push({ media: rich }); rich = [] } }
  for (const [index, item] of media.entries()) {
    if (isOrdinaryQQFile(item)) { flushRich(); plans.push({ media: [{ item, index }] }) }
    else rich.push({ item, index })
  }
  flushRich()
  if (!hasText || !firstIsFile) {
    const contextual = plans.find((plan) => plan.media.some(({ item }) => !isOrdinaryQQFile(item)))
    if (contextual) { contextual.includeText = hasText; contextual.includeReply = true }
  }

  const sentMessages: WireMessage[] = []
  const sentMedia = new Array<Extract<WireMessage['parts'][number], { type: 'media' }>>(media.length)
  const sourceIds = new Array<string>(media.length)
  for (const plan of plans) {
    const planOptions: IMTransferOptions = options.onProgress
      ? { ...options, onProgress: (p) => options.onProgress!({ ...p, mediaIndex: plan.media[p.mediaIndex]?.index ?? p.mediaIndex }) }
      : options
    const planParts = parts.filter((part) => part.type === 'text' ? plan.includeText : plan.media.some(({ item }) => item === part.media))
    const sent = await client.sendMessage(conversationId, planParts, planOptions, {
      originRequestId: transfer.originRequestId,
      replyToId: plan.includeReply ? transfer.replyToId : undefined,
      replyToSequence: plan.includeReply ? transfer.replyToSequence : undefined,
    })
    sentMessages.push(sent)
    const outputMedia = sent.parts.filter((part) => part.type === 'media')
    if (outputMedia.length !== plan.media.length) {
      throw new Error(`QQNT returned ${outputMedia.length} media items for a ${plan.media.length}-item send`)
    }
    for (const [localIndex, { index }] of plan.media.entries()) {
      sentMedia[index] = outputMedia[localIndex]!
      sourceIds[index] = sent.id
    }
  }

  const primary = sentMessages[0]
  if (!primary) throw new Error('QQNT produced no message for a non-empty send plan')
  let cursor = 0
  const logical: WireMessage = {
    ...primary,
    sourceIds,
    originRequestId: transfer.originRequestId,
    replyToId: primary.replyToId ?? transfer.replyToId,
    parts: parts.map((part) => part.type === 'text' ? part : sentMedia[cursor++]!),
  }
  for (const sent of sentMessages) splitCache.set(sent.id, logical)
  return logical
}

export function collapseSplitOutgoingMessages(messages: readonly WireMessage[], splitCache: BoundedMap<string, WireMessage>): WireMessage[] {
  const seen = new Set<string>()
  const output: WireMessage[] = []
  for (const message of messages) {
    const logical = splitCache.get(message.id) ?? message
    if (seen.has(logical.id)) continue
    seen.add(logical.id)
    output.push(logical)
  }
  return output
}

export const isNativeForwardRejection = (error: unknown): boolean =>
  error instanceof Error && /^QQNT bridge 500: (?:forwardMsg|multiForwardMsg):/.test(error.message)

export const sourceCarriesVoice = (message: IMMessage<any> | undefined): boolean =>
  message?.content.parts.some((part) => part.type === 'media' && part.media.voice === true) === true

export async function copyForwardedMessages(
  host: {
    wireConversationId(session: PlatformSession, id: string): Promise<string>
    client: QQNTClient
    mapMessage(wire: WireMessage): IMMessage<QQMediaLocator>
    downloadMedia(session: PlatformSession, media: IMMedia<QQMediaLocator>, options?: { signal?: AbortSignal }): AsyncIterable<Uint8Array>
    sendMessage(session: PlatformSession, to: IMConversationRef, content: IMMessageInput): Promise<IMMessage<QQMediaLocator>>
  },
  session: PlatformSession,
  from: IMConversationRef,
  messageIds: readonly string[],
  to: IMConversationRef,
  options: IMForwardMessagesOptions,
): Promise<IMMessage<QQMediaLocator>[]> {
  const outputs: IMMessage<QQMediaLocator>[] = []
  for (const [index, messageId] of messageIds.entries()) {
    const stored = options.sourceMessages?.[index] as IMMessage<QQMediaLocator> | undefined
    const source = stored ?? await host.client.getMessage(await host.wireConversationId(session, from.id), messageId).then((wire) => {
      if (!wire) throw new Error(`QQ source message not found: ${messageId}`)
      return host.mapMessage(wire)
    })
    const parts: IMMessageInput['parts'] = source.content.parts.map((part) => {
      if (part.type === 'text') return { ...part }
      if (part.type === 'card') return { type: 'text', text: messagePartText(part) }
      if (part.type === 'message-bundle') return { type: 'text', text: part.bundle.title }
      if (part.type === 'sticker') {
        const s = part.sticker
        return { type: 'sticker', sticker: { type: 'native', providerId: s.providerId, stickerId: s.stickerId, packId: s.packId, reference: s.locator! } }
      }
      if (!part.media.locator) throw new Error(`QQ source media has no locator: ${part.media.id}`)
      const m = part.media
      return {
        type: 'media',
        media: {
          kind: m.kind, name: m.name, mimeType: m.mimeType, size: m.size,
          width: m.width, height: m.height, duration: m.duration, voice: m.voice,
          source: { size: m.size, stream: ({ signal } = {}) => host.downloadMedia(session, m, { signal }) },
        },
      }
    })
    outputs.push(await host.sendMessage(session, to, { parts, replyToId: options.replyToId }))
  }
  return outputs
}
