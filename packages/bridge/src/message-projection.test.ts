import { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import type { tl } from '@mtcute/core'
import {
  MessageProjectionPipeline,
  type MessageProjectionInput,
} from './projection/pipeline.js'
import type { IMConversation, IMMedia, IMMessage, IMPlatform, PlatformSession } from './platform.js'

const session: PlatformSession = {
  platformId: 'test', platformSessionId: 'projection-session', userId: 'self',
  credentials: {}, metadata: {},
}

const conversation: IMConversation = {
  id: 'projection-conversation', kind: 'group', title: 'Projection',
}

const source: IMMessage = {
  id: 'projection-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
  content: { parts: [{ type: 'text', text: 'original' }] },
}

const platform: IMPlatform = {
  capabilities: {
    history: true,
    send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
    conversations: { groups: true, channels: false, subchannels: false },
  },
  async subscribe() { return () => {} },
  async sendMessage() { throw new Error('unused') },
}

function projectInput(mode: 'history' | 'update' | 'bundle'): MessageProjectionInput {
  return {
    mode, platform, session,
    target: {
      conversation,
      peer: { _: 'peerChannel', channelId: 1 },
      title: conversation.title,
    },
    tlMessageId: 100, ordinal: 0,
    draft: { source, chats: [] },
  }
}

function rendered(input: MessageProjectionInput): tl.RawMessage {
  const text = input.draft.source.content.parts
    .flatMap((part) => part.type === 'text' ? [part.text] : [])
    .join('\n')
  return {
    _: 'message', id: input.tlMessageId,
    peerId: { _: 'peerChannel', channelId: 1 }, date: 1, message: text,
    media: input.draft.media, entities: input.draft.entities,
  }
}

describe('MessageProjectionPipeline', () => {
  it('registers as a Cordis messageProjection service without plan()', () => {
    const ctx = new Context()
    const pipeline = new MessageProjectionPipeline(ctx)
    const registered = (ctx as unknown as { messageProjection: MessageProjectionPipeline }).messageProjection
    expect(registered).toBeInstanceOf(MessageProjectionPipeline)
    pipeline.rememberMedia(session, 1, { id: 'shared', kind: 'image' }, 42)
    expect(registered.resolveMedia(session, 1)).toEqual({ media: { id: 'shared', kind: 'image' }, timestamp: 42 })
    expect('plan' in pipeline).toBe(false)
  })

  it('composes projection middleware as an ordered Cordis waterfall', async () => {
    const ctx = new Context()
    const pipeline = new MessageProjectionPipeline(ctx)
    const order: string[] = []
    ctx.on('bridge/message/project', async (input, next) => {
      order.push(`outer:${input.mode}:before`)
      const result = await next()
      order.push('outer:after')
      return result
    })
    ctx.on('bridge/message/project', async (_input, next) => {
      order.push('inner:before')
      const result = await next()
      order.push('inner:after')
      return result
    })
    const input = projectInput('history')
    await pipeline.project(input, () => {
      order.push('fallback')
      return { message: rendered(input), chats: input.draft.chats }
    })
    expect(order).toEqual(['outer:history:before', 'inner:before', 'fallback', 'inner:after', 'outer:after'])
  })

  it.each(['history', 'update', 'bundle'] as const)(
    'lets feature middleware mutate the %s draft before the shared default renderer',
    async (mode) => {
      const ctx = new Context()
      const pipeline = new MessageProjectionPipeline(ctx)
      ctx.on('bridge/message/project', async (input, next) => {
        expect(input.mode).toBe(mode)
        expect(input.target.peer).toEqual({ _: 'peerChannel', channelId: 1 })
        input.draft.source = {
          ...input.draft.source,
          content: { parts: [{ type: 'text', text: `projected:${input.mode}` }] },
        }
        input.draft.media = { _: 'messageMediaUnsupported' }
        input.draft.chats.push({
          _: 'chat', id: 42, title: 'Synthetic', left: true,
          photo: { _: 'chatPhotoEmpty' }, participantsCount: 1, date: 0, version: 1,
        })
        return next()
      })
      const input = projectInput(mode)

      await expect(pipeline.project(input, () => ({
        message: rendered(input), chats: input.draft.chats,
      }))).resolves.toMatchObject({
        message: { _: 'message', message: `projected:${mode}`, media: { _: 'messageMediaUnsupported' } },
        chats: [{ _: 'chat', id: 42, title: 'Synthetic' }],
      })
    },
  )

  it('removes projection middleware with its owning Cordis plugin scope', async () => {
    const ctx = new Context()
    const pipeline = new MessageProjectionPipeline(ctx)
    const middleware = vi.fn(async (input: MessageProjectionInput, next: () => ReturnType<typeof pipeline.project>) => {
      input.draft.media = { _: 'messageMediaUnsupported' }
      return next()
    })
    const owner = ctx.plugin((scope) => {
      scope.on('bridge/message/project', middleware)
    })
    await owner

    const first = projectInput('update')
    await expect(pipeline.project(first, () => ({ message: rendered(first), chats: [] })))
      .resolves.toMatchObject({ message: { media: { _: 'messageMediaUnsupported' } } })
    expect(middleware).toHaveBeenCalledOnce()

    await owner.dispose()

    const second = projectInput('update')
    await expect(pipeline.project(second, () => ({ message: rendered(second), chats: [] })))
      .resolves.toMatchObject({ message: { media: undefined } })
    expect(middleware).toHaveBeenCalledOnce()
  })

  it('bounds remembered transient media to 8192 entries and refreshes recency on overwrite', () => {
    const pipeline = new MessageProjectionPipeline(new Context())
    const media = (id: number): IMMedia => ({ id: `m-${id}`, kind: 'image' })
    for (let i = 0; i < 8_192; i++) pipeline.rememberMedia(session, i, media(i), i)
    // Refresh entry 0 so entry 1 becomes the oldest.
    pipeline.rememberMedia(session, 0, media(0), 9_999)
    pipeline.rememberMedia(session, 8_192, media(8_192), 8_192)
    expect(pipeline.resolveMedia(session, 0)).toMatchObject({ media: { id: 'm-0' }, timestamp: 9_999 })
    expect(pipeline.resolveMedia(session, 1)).toBeUndefined()
    expect(pipeline.resolveMedia(session, 8_192)).toMatchObject({ media: { id: 'm-8192' } })
  })
})
