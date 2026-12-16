import type { tl } from '@mtcute/core'
import type {
  IMPlatform, IMProjectableMessage, IMReactionDefinition, PlatformSession,
} from './platform.js'
import type { MessageProjectionPipeline } from './projection/pipeline.js'
import { transientMediaRow, type CardThumbnailFactory } from './projection/tl-media.js'
import { defaultProjectionPlan, projectMessagePart } from './projection/tl-message.js'
import type { StickerRpc } from './sticker-rpc.js'

export interface DetachedMessageProjectionInput {
  pipeline: MessageProjectionPipeline
  platform: IMPlatform
  session: PlatformSession
  stickers?: Pick<StickerRpc, 'makeMessageMedia'>
  source: IMProjectableMessage
  target: { peer: tl.TypePeer, title?: string }
  messageId(ordinal: number): number
  mediaId(partIndex: number): number
  userId(platformUserId: string): number
  customEmojiId?: (definition: IMReactionDefinition) => number | undefined
  makeThumbnail?: CardThumbnailFactory
  dcId?: number
  replyToMessageId?: number
  groupedId?: string
}

export interface DetachedMessageProjectionResult {
  messages: tl.TypeMessage[]
  chats: tl.TypeChat[]
}

export const defaultDetachedPlan = defaultProjectionPlan

/** 将非落库消息（如合并转发详情等虚拟内容）通过投影管线转换为 Telegram 消息。 */
export async function projectDetachedMessage(
  input: DetachedMessageProjectionInput,
): Promise<DetachedMessageProjectionResult> {
  const plan = defaultProjectionPlan(input.source)
  const messages: tl.TypeMessage[] = []
  const chats: tl.TypeChat[] = []
  const remember = (source: IMProjectableMessage, partIndex: number) => {
    const part = source.content.parts[partIndex]
    if (part?.type !== 'media') return undefined
    const id = input.mediaId(partIndex)
    input.pipeline.rememberMedia(input.session, id, part.media, source.timestamp)
    return transientMediaRow(part.media, id, partIndex)
  }
  for (const [ordinal, partPlan] of plan.parts.entries()) {
    const rendered = await projectMessagePart({
      pipeline: input.pipeline,
      mode: 'bundle',
      platform: input.platform,
      session: input.session,
      target: input.target,
      source: input.source,
      tlMessageId: input.messageId(ordinal),
      ordinal,
      dcId: input.dcId,
      fromId: (source) => ({ _: 'peerUser', userId: input.userId(source.senderId) }),
      groupedId: plan.grouped ? input.groupedId : undefined,
      replyToTlId: ordinal === 0 ? input.replyToMessageId : undefined,
      userId: input.userId,
      customEmojiId: input.customEmojiId,
      makeThumbnail: input.makeThumbnail,
      makeStickerMedia: input.stickers ? (sticker) => input.stickers!.makeMessageMedia(sticker) : undefined,
      resolveMedia: (source) => partPlan.mediaPartIndex === undefined ? undefined : remember(source, partPlan.mediaPartIndex),
      resolveMediaRows: (source) => source.content.parts.flatMap((_part, index) => {
        const row = remember(source, index)
        return row ? [row] : []
      }),
    })
    messages.push(rendered.message)
    chats.push(...rendered.chats)
  }
  return { messages, chats }
}
