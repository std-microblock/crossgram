import { Context } from 'cordis'
import Timer from '@cordisjs/plugin-timer'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import Long from 'long'
import {
  DialogRpc,
  MessageProjectionPipeline,
  MessageStore,
  MtprotoBridgeService,
  defineModels,
  stableId,
  type BridgeSessionState,
  type IMConversation,
  type IMMessageBundle,
  type IMMessage,
  type IMMessageSnapshot,
  type IMPlatform,
  type PlatformSession,
} from '@mtproto-relay/bridge'
import { Mtproto } from '@mtproto-relay/mtproto'
import * as mergedForward from './index.js'

const session: PlatformSession = {
  platformId: 'test', platformSessionId: 'merged-forward-rpc-e2e', userId: 'self',
  credentials: {}, metadata: { firstName: 'Self' },
}

const outer: IMConversation = { id: 'outer-dialog', kind: 'group', title: 'Outer dialog' }
const bundle: IMMessageBundle = {
  id: 'bundle:rpc-e2e', title: 'Alice 和 Bob 的聊天记录',
  preview: 'Alice: first\nBob: latest', locator: { root: 'rpc-e2e' },
}
const aliceAvatar = {
  id: 'avatar:user:alice:original-v1', kind: 'image' as const, mimeType: 'image/jpeg',
  width: 640, height: 640, locator: { id: 'alice-avatar', bytes: 'alice-avatar-bytes' },
}
const bobAvatar = {
  id: 'avatar:user:bob:original-v1', kind: 'image' as const, mimeType: 'image/jpeg',
  locator: { id: 'bob-avatar', bytes: 'bob-avatar-bytes' },
}
const bundleAvatar = {
  id: 'avatar:group:outer:original-v1', kind: 'image' as const, mimeType: 'image/jpeg',
  locator: { id: 'bundle-avatar', bytes: 'bundle-avatar-bytes' },
}
const innerMessages: IMMessageSnapshot[] = [
  {
    id: 'inner-first', senderId: 'alice', timestamp: 99,
    sender: { id: 'alice', firstName: 'Alice', avatar: aliceAvatar },
    content: { parts: [{ type: 'text', text: 'first' }] },
  },
  {
    id: 'inner-media', senderId: 'alice', timestamp: 100,
    sender: { id: 'alice', firstName: 'Alice', avatar: aliceAvatar },
    content: { parts: [{
      type: 'media',
      media: {
        id: 'archived-file', kind: 'file', name: 'archive.txt', mimeType: 'text/plain', size: 6,
        locator: { id: 'archived-file' },
      },
    }] },
  },
  {
    id: 'inner-latest', senderId: 'bob', timestamp: 101,
    sender: { id: 'bob', firstName: 'Bob', avatar: bobAvatar },
    content: { parts: [{ type: 'text', text: 'latest' }] },
  },
]
const outerMessage: IMMessage = {
  id: 'outer-message', conversationId: outer.id, senderId: 'alice', timestamp: 102,
  sender: { id: 'alice', firstName: 'Alice' },
  content: { parts: [{ type: 'message-bundle', bundle }] },
}

const platform: IMPlatform = {
  capabilities: {
    history: true,
    readState: { markRead: false, events: false },
    send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
    conversations: { groups: true, channels: false, subchannels: false },
  },
  messageBundles: {
    async load() { return innerMessages },
    async avatar(_session, locator) {
      return (locator as { root?: string }).root === (bundle.locator as { root?: string }).root ? bundleAvatar : undefined
    },
  },
  async subscribe() { return () => {} },
  async sendMessage() { throw new Error('unused') },
  async getDialogs() {
    return { dialogs: [{ conversation: outer, lastMessage: outerMessage, unreadCount: 0 }] }
  },
  async getHistory(_session, conversation) {
    if (conversation.id === outer.id) return { messages: [outerMessage] }
    return { messages: [] }
  },
  async getUser(_session, id) { return { id, firstName: id } },
  async *downloadMedia(_session, media, options = {}) {
    const payload = new TextEncoder().encode(
      (media.locator as { bytes?: string } | undefined)?.bytes ?? 'bundle',
    )
    const offset = options.offset ?? 0
    yield payload.subarray(offset, offset + (options.limit ?? payload.length))
  },
  async resolveMediaUrl() {
    return { url: 'https://cdn.example.test/bundle', expiresAt: Date.now() + 60_000, supportsRange: true }
  },
}

const disposals: Array<() => Promise<void>> = []

function makeDialogs(store: MessageStore, pipeline: MessageProjectionPipeline): DialogRpc {
  return new DialogRpc(platform, session, store, {
        dcId: 1,
        messageProjection: pipeline,
    }
  )
}

afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
})

describe('merged-forward projection and RPC e2e', () => {
  it('projects linked history and serves every synthetic peer RPC without conversation-view', async () => {
    const ctx = new Context()
    const database = ctx.plugin(Database)
    const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
    await Promise.all([database, sqlite])
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    await ctx.plugin(Timer)
    const mtproto = ctx.plugin(Mtproto, { host: '127.0.0.1', port: 0 })
    await mtproto
    const pipeline = new MessageProjectionPipeline(ctx)
    const store = new MessageStore(ctx.database, undefined, undefined, undefined, pipeline)
    const dialogs = makeDialogs(store, pipeline)
    const bridge = ctx.plugin((scope) => {
      new MtprotoBridgeService(scope, async () => ({
        generation: {}, platform, session, projection: pipeline, dialogs, stickers: {} as never,
      } satisfies BridgeSessionState))
    })
    await bridge
    const plugin = ctx.plugin(mergedForward)
    await plugin
    disposals.push(async () => {
      await plugin.dispose()
      await bridge.dispose()
      await mtproto.dispose()
      await sqlite.dispose()
      await database.dispose()
    })

    const dialogsResult = await dialogs.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    }) as tl.messages.RawDialogs
    const projectedOuter = dialogsResult.messages.find((item) => item._ === 'message') as tl.RawMessage
    const entity = projectedOuter.entities?.find(
      (item): item is tl.RawMessageEntityTextUrl => item._ === 'messageEntityTextUrl',
    )
    if (!entity) throw new Error('merged-forward projection did not create a deep link')
    // The transcript id encodes the stored row of the outer message, so it
    // stays valid across relay restarts.
    const [storedOuter] = await ctx.database.get('mtproto_im_message', { primaryPlatformMessageId: outerMessage.id })
    const chatId = mergedForward.encodeBundleChatId({ storedMessageId: storedOuter!.id, path: [0] })!
    expect(mergedForward.decodeBundleChatId(chatId)).toEqual({ storedMessageId: storedOuter!.id, path: [0] })
    const targetId = Number(new URL(entity.url).pathname.split('/').at(-1))
    expect(entity.url).toBe(`https://t.me/bridgebundle_${chatId}/${targetId}`)
    // The link opens the transcript from its beginning: the anchor is the
    // oldest inner message, never the newest one.  Message ids are allocated in
    // chronological order, so the first message owns the first id.
    expect(targetId).toBe(1000)
    expect(projectedOuter.media).toMatchObject({
      _: 'messageMediaWebPage',
      webpage: { url: `https://t.me/bridgebundle_${chatId}/${targetId}` },
    })

    const rpc = { connection: { remoteAddress: '127.0.0.1' } } as never
    const resolvedUsername = await ctx.mtproto.dispatch(rpc, {
      _: 'contacts.resolveUsername', username: `bridgebundle_${chatId}`,
    } as never)
    if (resolvedUsername._ === 'mt_rpc_error') throw new Error(resolvedUsername.errorMessage)
    expect(resolvedUsername).toMatchObject({
      _: 'contacts.resolvedPeer', peer: { _: 'peerChat', chatId },
      chats: [{ _: 'chat', id: chatId, title: bundle.title }],
    })
    const peer = { _: 'inputPeerChat' as const, chatId }
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({
      messages: [
        { _: 'message', peerId: { _: 'peerChat', chatId }, message: 'latest' },
        { _: 'message', peerId: { _: 'peerChat', chatId }, media: { _: 'messageMediaDocument' } },
        { _: 'message', peerId: { _: 'peerChat', chatId }, message: 'first' },
      ],
    })
    // Every synthetic peer carries the avatar the archive kept for it, so
    // clients can draw the transcript without falling back to initials.
    const userPhotos = new Map(
      (await ctx.mtproto.dispatch(rpc, {
        _: 'messages.getHistory', peer,
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      } as never) as tl.messages.RawMessagesSlice).users.map((user) => [
        user._ === 'user' ? user.firstName : '',
        user._ === 'user' ? user.photo : undefined,
      ]),
    )
    expect(userPhotos.get('Alice')).toMatchObject({
      _: 'userProfilePhoto', dcId: 1, photoId: Long.fromNumber(stableId(`avatar:${aliceAvatar.id}`)),
    })
    expect(userPhotos.get('Bob')).toMatchObject({
      _: 'userProfilePhoto', dcId: 1, photoId: Long.fromNumber(stableId(`avatar:${bobAvatar.id}`)),
    })
    // A desktop client that still carries an older deep link asks the relay
    // for the beginning of the transcript with the documented sentinel
    // (offset id 1) instead of trusting the anchor stored in its cache.
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: 1, offsetDate: 0, addOffset: 0, limit: 1,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({
      messages: [{ _: 'message', id: targetId, message: 'first' }],
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: 1, offsetDate: 0, addOffset: 0, limit: 2,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({
      messages: [
        { _: 'message', media: { _: 'messageMediaDocument' } },
        { _: 'message', id: targetId, message: 'first' },
      ],
    })
    // A desktop client opens the deep link by loading history around the
    // anchor with a negative offset; the first message must come back so the
    // jump target exists on the client.
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: targetId, offsetDate: 0, addOffset: -25, limit: 50,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({
      messages: [
        { _: 'message', message: 'latest' },
        { _: 'message', media: { _: 'messageMediaDocument' } },
        { _: 'message', id: targetId, message: 'first' },
      ],
    })
    const projectedHistory = await ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never) as tl.messages.RawMessagesSlice
    const mediaMessage = projectedHistory.messages.find((message) =>
      message._ === 'message' && message.media?._ === 'messageMediaDocument') as tl.RawMessage
    if (mediaMessage.media?._ !== 'messageMediaDocument'
      || !mediaMessage.media.document
      || mediaMessage.media.document._ !== 'document') throw new Error('bundle media was not projected')
    const document = mediaMessage.media.document
    const location = {
      _: 'inputDocumentFileLocation' as const,
      id: document.id,
      accessHash: document.accessHash,
      fileReference: document.fileReference,
      thumbSize: '',
    }
    await expect(dialogs.getFile({
      _: 'upload.getFile', precise: false, cdnSupported: false,
      location, offset: 0, limit: 16,
    })).resolves.toMatchObject({ bytes: new TextEncoder().encode('bundle') })
    await expect(dialogs.getFileUrl(location)).resolves.toMatchObject({
      _: 'dataJSON', data: expect.stringContaining('https://cdn.example.test/bundle'),
    })
    await expect(ctx.database.get('mtproto_im_media', {})).resolves.toEqual([])
    const projectedChat = projectedHistory.chats.find(
      (chat): chat is tl.RawChat => chat._ === 'chat' && chat.id === chatId,
    )
    const chatPhotoId = Long.fromNumber(stableId(`avatar:${bundleAvatar.id}`))
    expect(projectedChat?.photo).toMatchObject({ _: 'chatPhoto', dcId: 1, photoId: chatPhotoId })
    const projectedUser = projectedHistory.users.find(
      (user): user is tl.RawUser => user._ === 'user' && user.firstName === 'Alice',
    )
    if (!projectedUser) throw new Error('bundle sender was not projected')

    // Avatars reach clients through the file routes only, so the transcript
    // has to serve the adapter bytes itself.
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
      location: {
        _: 'inputPeerPhotoFileLocation', big: false,
        peer: { _: 'inputPeerUser', userId: projectedUser.id, accessHash: projectedUser.accessHash },
        photoId: Long.fromNumber(stableId(`avatar:${aliceAvatar.id}`)),
      },
    } as never)).resolves.toMatchObject({
      _: 'upload.file', bytes: new TextEncoder().encode('alice-avatar-bytes'),
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'upload.getFile', precise: false, cdnSupported: false, offset: 7, limit: 5,
      location: {
        _: 'inputPeerPhotoFileLocation', big: true,
        peer: { _: 'inputPeerChat', chatId },
        photoId: chatPhotoId,
      },
    } as never)).resolves.toMatchObject({
      _: 'upload.file', bytes: new TextEncoder().encode('avata'),
    })
    // The card itself stays imageless: a `telegram_message` web page photo is
    // what Telegram Android blows up into a full-width banner over the bubble.
    const card = projectedOuter.media?._ === 'messageMediaWebPage'
      ? projectedOuter.media.webpage
      : undefined
    expect(card?._ === 'webPage' ? card.photo : undefined).toBeUndefined()
    // The transcript profile still hands out the same bytes as a `photo`, which
    // clients address by photo location instead of by peer.
    const fullChat = await ctx.mtproto.dispatch(rpc, {
      _: 'messages.getFullChat', chatId,
    } as never) as tl.messages.RawChatFull
    if (fullChat.fullChat._ !== 'chatFull' || fullChat.fullChat.chatPhoto._ !== 'photo') {
      throw new Error('full chat profile photo was not projected')
    }
    const profilePhoto = fullChat.fullChat.chatPhoto
    expect(profilePhoto.id.toString()).toBe(chatPhotoId.toString())
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
      location: {
        _: 'inputPhotoFileLocation', id: profilePhoto.id, accessHash: profilePhoto.accessHash,
        fileReference: profilePhoto.fileReference, thumbSize: 'x',
      },
    } as never)).resolves.toMatchObject({
      _: 'upload.file', bytes: new TextEncoder().encode('bundle-avatar-bytes'),
    })
    // Locations this feature does not own must keep reaching the ordinary
    // bridge file routes instead of being swallowed.
    const fallthrough: tl.RpcMethod[] = []
    ctx.mtproto.register('upload.getFile', async (_rpc, request) => {
      fallthrough.push(request)
      return { _: 'upload.file', type: { _: 'storage.fileUnknown' }, mtime: 0, bytes: new Uint8Array() }
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
      location: {
        _: 'inputPeerPhotoFileLocation', big: false,
        peer: { _: 'inputPeerUser', userId: projectedUser.id, accessHash: projectedUser.accessHash },
        photoId: Long.fromNumber(chatPhotoId.toNumber() + 1),
      },
    } as never)).resolves.toMatchObject({ _: 'upload.file' })
    expect(fallthrough).toHaveLength(1)

    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getMessages', id: [{ _: 'inputMessageID', id: targetId }],
    } as never)).resolves.toMatchObject({
      messages: [{ _: 'message', id: targetId, peerId: { _: 'peerChat', chatId }, message: 'first' }],
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeer', peer }],
    } as never)).resolves.toMatchObject({
      // The synthetic peer carries a dialog entry so clients that prefetch a
      // dialog before an anchored history load can reach `messages.getHistory`
      // (Android otherwise stops with no history request at all).  Its top
      // message is empty, which is what keeps clients from persisting the
      // transcript as a chat-list entry.
      dialogs: [{
        _: 'dialog', peer: { _: 'peerChat', chatId }, topMessage: 0, unreadCount: 0,
      }],
      messages: [],
      chats: [{ _: 'chat', id: chatId, title: bundle.title }],
    })
    // The entry is only a way through the client's dialog prefetch: the
    // transcript must never show up in the dialog list itself.
    const listed = await ctx.mtproto.dispatch(rpc, {
      _: 'messages.getDialogs', offsetPeer: { _: 'inputPeerEmpty' },
    } as never) as { chats?: Array<{ id: number }> }
    expect(listed.chats?.map((chat) => chat.id) ?? []).not.toContain(chatId)
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getFullChat', chatId,
    } as never)).resolves.toMatchObject({
      _: 'messages.chatFull',
      fullChat: {
        _: 'chatFull', id: chatId, participants: { _: 'chatParticipantsForbidden', chatId },
        chatPhoto: { _: 'photo', id: chatPhotoId, dcId: 1 },
      },
      chats: [{ _: 'chat', id: chatId, photo: { _: 'chatPhoto', photoId: chatPhotoId } }],
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getPeerSettings', peer,
    } as never)).resolves.toMatchObject({ _: 'messages.peerSettings', chats: [{ id: chatId }] })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getScheduledHistory', peer, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({ _: 'messages.messages', messages: [] })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.readHistory', peer, maxId: targetId,
    } as never)).resolves.toMatchObject({ _: 'messages.affectedMessages' })
  })

  it('keeps an old transcript link working after the relay restarts', async () => {
    const ctx = new Context()
    const database = ctx.plugin(Database)
    const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
    await Promise.all([database, sqlite])
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    await ctx.plugin(Timer)
    const mtproto = ctx.plugin(Mtproto, { host: '127.0.0.1', port: 0 })
    await mtproto
    const pipeline = new MessageProjectionPipeline(ctx)
    const store = new MessageStore(ctx.database, undefined, undefined, undefined, pipeline)
    let dialogs = makeDialogs(store, pipeline)
    const bridge = ctx.plugin((scope) => {
      new MtprotoBridgeService(scope, async () => ({
        generation: {}, platform, session, projection: pipeline, dialogs, stickers: {} as never,
      } satisfies BridgeSessionState))
    })
    await bridge
    let plugin = ctx.plugin(mergedForward)
    await plugin
    disposals.push(async () => {
      await plugin.dispose()
      await bridge.dispose()
      await mtproto.dispose()
      await sqlite.dispose()
      await database.dispose()
    })

    // Before the restart: the client receives the outer message and its link.
    const listed = await dialogs.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    }) as tl.messages.RawDialogs
    const outer = listed.messages.find((item) => item._ === 'message') as tl.RawMessage
    const link = outer.entities?.find(
      (item): item is tl.RawMessageEntityTextUrl => item._ === 'messageEntityTextUrl',
    )?.url
    if (!link) throw new Error('merged-forward projection did not create a deep link')
    const [, chatText, targetText] = /bridgebundle_(\d+)\/(\d+)$/.exec(link)!
    const chatId = Number(chatText)
    const targetId = Number(targetText)

    // Restart: the feature plugin and every session object are recreated, so
    // no process-local state from the first run survives.
    await plugin.dispose()
    dialogs = makeDialogs(store, pipeline)
    plugin = ctx.plugin(mergedForward)
    await plugin

    const rpc = { connection: { remoteAddress: '127.0.0.1' } } as never
    const peer = { _: 'inputPeerChat' as const, chatId }
    // A client with the transcript chat cached skips resolveUsername and asks
    // for the dialog and history directly.
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeer', peer }],
    } as never)).resolves.toMatchObject({
      dialogs: [{ _: 'dialog', peer: { _: 'peerChat', chatId }, topMessage: 0 }],
      chats: [{ _: 'chat', id: chatId, title: bundle.title }],
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getHistory', peer,
      offsetId: targetId, offsetDate: 0, addOffset: -25, limit: 50,
      maxId: 0, minId: 0, hash: Long.ZERO,
    } as never)).resolves.toMatchObject({
      messages: [
        { _: 'message', peerId: { _: 'peerChat', chatId }, message: 'latest' },
        { _: 'message', media: { _: 'messageMediaDocument' } },
        { _: 'message', id: targetId, message: 'first' },
      ],
    })
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'messages.getMessages', id: [{ _: 'inputMessageID', id: targetId }],
    } as never)).resolves.toMatchObject({
      messages: [{ _: 'message', id: targetId, message: 'first' }],
    })

    // Another cold restart, this time opened through the username route.
    await plugin.dispose()
    plugin = ctx.plugin(mergedForward)
    await plugin
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'contacts.resolveUsername', username: `bridgebundle_${chatId}`,
    } as never)).resolves.toMatchObject({
      _: 'contacts.resolvedPeer', peer: { _: 'peerChat', chatId },
      chats: [{ _: 'chat', id: chatId, title: bundle.title }],
    })

    // Cold again: the transcript avatar a client cached is still served.
    await plugin.dispose()
    plugin = ctx.plugin(mergedForward)
    await plugin
    await expect(ctx.mtproto.dispatch(rpc, {
      _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
      location: {
        _: 'inputPeerPhotoFileLocation', big: false, peer,
        photoId: Long.fromNumber(stableId(`avatar:${bundleAvatar.id}`)),
      },
    } as never)).resolves.toMatchObject({
      _: 'upload.file', bytes: new TextEncoder().encode('bundle-avatar-bytes'),
    })

    // A deleted source takes its transcript with it.
    await ctx.database.set('mtproto_im_message', { primaryPlatformMessageId: outerMessage.id }, { deleted: true })
    await plugin.dispose()
    plugin = ctx.plugin(mergedForward)
    await plugin
    const fallback: tl.RpcMethod[] = []
    ctx.mtproto.register('contacts.resolveUsername', async (_rpc, request) => {
      fallback.push(request)
      return { _: 'contacts.resolvedPeer', peer: { _: 'peerUser', userId: 1 }, chats: [], users: [] }
    })
    await ctx.mtproto.dispatch(rpc, {
      _: 'contacts.resolveUsername', username: `bridgebundle_${chatId}`,
    } as never)
    expect(fallback).toHaveLength(1)
  })
})
