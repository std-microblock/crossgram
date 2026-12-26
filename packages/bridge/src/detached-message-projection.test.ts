import { Context } from 'cordis'
import Long from 'long'
import { describe, expect, it, vi } from 'vitest'
import type { tl } from '@mtcute/core'
import { CardThumbnailCache } from './card-thumbnail.js'
import { defaultDetachedPlan, projectDetachedMessage } from './detached-message-projection.js'
import type { IMMessageSnapshot, IMPlatform, IMReactionDefinition, PlatformSession } from './platform.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import {
  decodeBridgeMediaReference, isBridgeReactionReference, isBridgeStickerReference,
  makeStagedMessageMedia, makeTlMessageMedia, thumbnailPhotoSizes,
} from './projection/tl-media.js'
import {
  buildMessageReactionsTl, makeTlCardPreview, mapImEntitiesToTl, referencedUserIds,
  selectHistoryWindow,
} from './projection/tl-message.js'
import { encodeFileRef } from './util/ids.js'

const session: PlatformSession = {
  platformId: 'test', platformSessionId: 'detached-session', userId: 'self',
  credentials: {}, metadata: {},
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

const peer: tl.TypePeer = { _: 'peerChat', chatId: 99 }

describe('detached message projection & unified projection helpers', () => {
  it('demotes stickers that share a detached message with text and keeps solo stickers', async () => {
    const pipeline = new MessageProjectionPipeline(new Context())
    const makeMessageMedia = (): tl.RawMessageMediaDocument => ({
      _: 'messageMediaDocument',
      document: {
        _: 'document', id: Long.fromNumber(5), accessHash: Long.fromNumber(5),
        fileReference: encodeFileRef('bridge-sticker', 'p:s:1'), date: 1_700_000_000,
        mimeType: 'image/webp', size: 10, dcId: 1,
        attributes: [{ _: 'documentAttributeSticker', alt: '🙂', stickerset: { _: 'inputStickerSetEmpty' } }],
      },
    })
    const sticker = { providerId: 'p', stickerId: 's', title: 'wave.webp', format: 'static' as const, mimeType: 'image/webp' as const }
    const shared = await projectDetachedMessage({
      pipeline, platform, session, stickers: { makeMessageMedia },
      source: {
        id: 'm1', senderId: 'alice', timestamp: 10,
        content: { parts: [{ type: 'sticker', sticker }, { type: 'text', text: 'hi' }] },
      },
      target: { peer }, messageId: (o) => 1 + o, mediaId: (i) => 10 + i, userId: () => 7,
    })
    const sharedPhoto = ((shared.messages[0] as tl.RawMessage).media as tl.RawMessageMediaPhoto).photo as tl.RawPhoto
    expect(sharedPhoto._).toBe('photo')
    expect(sharedPhoto.id.equals(Long.fromNumber(5))).toBe(false)
    expect(sharedPhoto.accessHash.equals(sharedPhoto.id)).toBe(true)
    expect(sharedPhoto.fileReference).toEqual(encodeFileRef('bridge-sticker', 'p:s:1'))

    const solo = await projectDetachedMessage({
      pipeline, platform, session, stickers: { makeMessageMedia },
      source: { id: 'm2', senderId: 'alice', timestamp: 10, content: { parts: [{ type: 'sticker', sticker }] } },
      target: { peer }, messageId: (o) => 1 + o, mediaId: (i) => 10 + i, userId: () => 7,
    })
    const soloDoc = ((solo.messages[0] as tl.RawMessage).media as tl.RawMessageMediaDocument).document as tl.RawDocument
    expect(soloDoc.attributes.some((a) => a._ === 'documentAttributeSticker')).toBe(true)
    expect(soloDoc.id.equals(Long.fromNumber(5))).toBe(true)
  })

  it('projects detached article messages, custom-emoji entities, richMarkdown, and dcId', async () => {
    const pipeline = new MessageProjectionPipeline(new Context())
    const custom: IMReactionDefinition = {
      key: 'c:1',
      presentation: {
        type: 'custom', alt: '😀',
        resource: { version: 1, format: 'static', mimeType: 'image/png', width: 64, height: 64, size: 8 },
      },
    }
    const article: IMMessageSnapshot = {
      id: 'art', senderId: 'alice', timestamp: 20,
      content: { parts: [
        { type: 'media', media: { id: 'p1', kind: 'image', mimeType: 'image/jpeg', width: 10, height: 10, size: 5 } },
        { type: 'text', text: 'hi 😀', entities: [{ type: 'custom-emoji', offset: 3, length: 2, definition: custom }] },
        { type: 'media', media: { id: 'p2', kind: 'image', mimeType: 'image/jpeg', width: 10, height: 10, size: 5 } },
      ] },
    }
    expect(defaultDetachedPlan(article)).toEqual({ parts: [{ mediaPartIndex: 0 }], grouped: false })
    const result = await projectDetachedMessage({
      pipeline, platform, session, source: article, target: { peer }, dcId: 3,
      messageId: (o) => 100 + o, mediaId: (i) => 200 + i, userId: () => 7,
      customEmojiId: () => 555,
    })
    const msg = result.messages[0] as tl.RawMessage
    expect(result.messages).toHaveLength(1)
    expect(msg.media).toBeUndefined()
    expect(msg.richMessage?.photos).toHaveLength(2)
    expect(msg.richMessage?.photos[0]).toMatchObject({ _: 'photo', dcId: 3 })
    expect(msg.entities).toEqual([
      { _: 'messageEntityCustomEmoji', offset: 3, length: 2, documentId: Long.fromNumber(555) },
    ])
    expect(pipeline.resolveMedia(session, 200)?.media.id).toBe('p1')
    expect(pipeline.resolveMedia(session, 202)?.media.id).toBe('p2')

    const md = await projectDetachedMessage({
      pipeline, platform, session, target: { peer }, dcId: 4,
      source: { id: 'md', senderId: 'alice', timestamp: 20, content: { parts: [{ type: 'text', text: 'Title' }], richMarkdown: '# Title' } },
      messageId: () => 101, mediaId: () => 201, userId: () => 7,
    })
    expect((md.messages[0] as tl.RawMessage).richMessage?.blocks[0]).toMatchObject({ _: 'pageBlockHeading1' })
  })

  it('maps IMTextEntity using UTF-16 code units directly and honors ordinal === 0 guard', () => {
    const text = '😀😀 @Bob'
    const customEmojiId = vi.fn(() => 99)
    const entities = [{ type: 'mention' as const, offset: text.indexOf('@Bob'), length: 4, userId: 'bob' }]
    expect(mapImEntitiesToTl(text, entities, { userId: () => 42 })).toEqual([
      { _: 'messageEntityMentionName', offset: 5, length: 4, userId: 42 },
    ])
    expect(mapImEntitiesToTl(text, entities, { userId: () => 42, ordinal: 1, customEmojiId })).toEqual([])
    expect(customEmojiId).not.toHaveBeenCalled()
  })

  it('uses generic card defaults without hardcoded QQ strings and accepts CardThumbnailCache', () => {
    const venue = makeTlCardPreview({ kind: 'location', title: 'Place', location: { lat: 1, lng: 2 } })
    expect(venue).toMatchObject({ _: 'messageMediaVenue', provider: '', address: '' })
    const web = makeTlCardPreview({ kind: 'mini-app', title: 'App' })
    expect(web).toMatchObject({ _: 'messageMediaWebPage', webpage: { url: '', displayUrl: 'App', siteName: undefined, type: 'app' } })
    const cache = new CardThumbnailCache()
    const withThumb = makeTlCardPreview({
      kind: 'link', title: 'Docs', source: 'Example', url: 'https://example.com/a',
      thumbnailUrl: 'https://cdn.example.com/t.jpg',
    }, 2, cache) as tl.RawMessageMediaWebPage
    expect((withThumb.webpage as tl.RawWebPage).photo).toMatchObject({ _: 'photo', dcId: 2 })
  })

  it('collects referencedUserIds, builds reaction TL, and clamps selectHistoryWindow', () => {
    const msg: IMMessageSnapshot = {
      id: 'm', senderId: 's', timestamp: 100,
      content: {
        parts: [{ type: 'text', text: '@a', entities: [{ type: 'mention', offset: 0, length: 2, userId: 'a' }] }],
        serviceAction: { type: 'members-joined', text: 'joined', actor: { id: 'inv' }, members: [{ id: 'j' }] },
      },
      reactionContext: {
        available: [{ key: 'k', presentation: { type: 'emoji', emoticon: '👍' } }],
        reactions: [{ key: 'k', count: 1, selected: true, recentActors: [{ userId: 'r' }] }],
        maxSelected: 1,
      },
    }
    expect([...referencedUserIds(msg)]).toEqual(['a', 'r'])
    expect([...referencedUserIds(msg, { includeSender: true, includeServiceMembers: true })])
      .toEqual(['s', 'inv', 'j', 'a', 'r'])

    expect(buildMessageReactionsTl({
      context: msg.reactionContext, timestamp: 100,
      toReaction: () => ({ _: 'reactionEmoji', emoticon: '👍' }),
      resolveUserId: (id) => id === 'r' ? 9 : undefined,
      selfUserId: 'r', canSeeList: true,
    })).toMatchObject({
      _: 'messageReactions', canSeeList: true,
      results: [{ count: 1, chosenOrder: 0 }],
      recentReactions: [{ my: true, peerId: { _: 'peerUser', userId: 9 }, date: 100 }],
    })

    expect(buildMessageReactionsTl({
      context: { available: [], reactions: [], maxSelected: 1 }, timestamp: 100,
      toReaction: () => ({ _: 'reactionEmoji', emoticon: '👍' }), omitEmptyRecent: true,
    }).recentReactions).toBeUndefined()

    const items = Array.from({ length: 120 }, (_, i) => ({ tlId: 120 - i, source: { timestamp: 120 - i } }))
    expect(selectHistoryWindow(items, { limit: 500 }).page).toHaveLength(100)
  })

  it('preserves fileReference prefixes, non-zero accessHash, and thumbnailPhotoSizes invariants', () => {
    expect(decodeBridgeMediaReference(encodeFileRef('bridge-media', '42'))).toBe(42)
    expect(decodeBridgeMediaReference(encodeFileRef('bridge-voice-media', '42'))).toBeUndefined()
    expect(decodeBridgeMediaReference(encodeFileRef('bridge-media', '0'))).toBeUndefined()
    expect(isBridgeStickerReference(encodeFileRef('bridge-sticker', 'qq:1:0'))).toBe(true)
    expect(isBridgeReactionReference(encodeFileRef('bridge-reaction-resource', '7:1'), 7)).toBe(true)
    expect(isBridgeReactionReference(encodeFileRef('bridge-reaction-resource', '70:1'), 7)).toBe(false)

    const zeroMedia = makeTlMessageMedia({
      id: 0, messageId: 1, ordinal: 0, partIndex: 0, platformMediaId: 'x', kind: 'image',
      name: 'a.jpg', mimeType: 'image/jpeg', size: 1, width: 1, height: 1, duration: null,
      preview: null, strippedThumbnail: null, locator: null,
    }, 1) as tl.RawMessageMediaPhoto
    expect((zeroMedia.photo as tl.RawPhoto).accessHash.equals(Long.ONE)).toBe(true)

    const staged = makeStagedMessageMedia({
      media: { kind: 'file', name: 'a.gif', mimeType: 'image/gif', width: 20, height: 10, source: { async *stream() {}, size: 9 } },
      upload: { platformSessionId: 's', fileId: '77', source: { async *stream() {}, size: 9 }, async cleanup() {} },
      timestamp: 5, updatedAt: 5,
    }, 2) as tl.RawMessageMediaDocument
    expect(decodeBridgeMediaReference((staged.document as tl.RawDocument).fileReference)).toBeUndefined()
    expect(new TextDecoder().decode((staged.document as tl.RawDocument).fileReference)).toBe('bridge-staged:77')
    expect((staged.document as tl.RawDocument).dcId).toBe(2)

    expect(thumbnailPhotoSizes()).toEqual([{ _: 'photoSize', type: 'x', w: 320, h: 180, size: 0 }])
    expect(thumbnailPhotoSizes({ width: 2560, height: 1280 })).toEqual([
      { _: 'photoSize', type: 'y', w: 1280, h: 640, size: 0 },
      { _: 'photoSize', type: 'w', w: 2560, h: 1280, size: 0 },
    ])
  })
})
