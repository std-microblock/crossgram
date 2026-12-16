import { Service, type Context } from 'cordis'
import type { tl } from '@mtcute/core'
import type {
  IMConversation, IMMedia, IMPlatform, IMProjectableMessage, PlatformSession,
} from '../platform.js'
import { BoundedMap } from '../util/async.js'

export interface MessageProjectionPartPlan {
  mediaPartIndex?: number
}

export interface MessageProjectionPlan {
  parts: MessageProjectionPartPlan[]
  grouped: boolean
}

export interface MessageProjectionDraft {
  source: IMProjectableMessage
  media?: tl.TypeMessageMedia
  richMessage?: tl.RawRichMessage
  entities?: tl.TypeMessageEntity[]
  chats: tl.TypeChat[]
}

export interface MessageProjectionInput {
  mode: 'history' | 'update' | 'bundle'
  platform: IMPlatform
  session: PlatformSession
  target: {
    peer: tl.TypePeer
    conversation?: IMConversation
    title?: string
  }
  tlMessageId: number
  ordinal: number
  /** 源消息在 `mtproto_im_message` 中的主键（由消息内容派生的虚拟会话将其编码在地址中，以便重启后重新定位源消息）。 */
  storedMessageId?: number
  draft: MessageProjectionDraft
}

export interface MessageProjectionResult {
  message: tl.TypeMessage
  chats: tl.TypeChat[]
}

export class MessageProjectionPipeline extends Service {
  private readonly _media = new BoundedMap<string, { media: IMMedia, timestamp: number }>(8_192)

  constructor(ctx: Context) {
    super(ctx, 'messageProjection')
  }

  project(
    input: MessageProjectionInput,
    fallback: () => MessageProjectionResult | Promise<MessageProjectionResult>,
  ): Promise<MessageProjectionResult> {
    return Promise.resolve(this.ctx.waterfall(
      this.ctx,
      'bridge/message/project',
      input,
      fallback,
    ))
  }

  rememberMedia(
    session: PlatformSession,
    id: number,
    media: IMMedia,
    timestamp: number,
  ): void {
    this._media.set(`${session.platformSessionId}\u0000${id}`, { media, timestamp })
  }

  resolveMedia(
    session: PlatformSession,
    id: number,
  ): { media: IMMedia, timestamp: number } | undefined {
    return this._media.get(`${session.platformSessionId}\u0000${id}`)
  }
}
