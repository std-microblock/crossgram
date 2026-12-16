import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import sharp from 'sharp'
import Long from 'long'
import type { tl } from '@mtcute/core'
import {
  DialogRpc, expandTelegramStrippedThumbnail, IMPlatformService, makeTlMessageMedia, MessageStore, stableId, StickerRpc, UpdateManager,
  type IMConversation, type IMMessage, type IngestResult, type PlatformSession, type Unsubscribe,
} from '@mtproto-relay/bridge'
import { defineModels } from '../../bridge/src/models.js'
import { ReactionRpc } from '../../bridge/src/reaction-rpc.js'
import { UploadManager } from '../../bridge/src/upload-manager.js'
import { defineQQNTEventCheckpointModel } from './event-checkpoint.js'
import type { WireMessage } from './protocol.js'
import { defineLegacyQQMediaSchema } from './legacy-media-schema.js'
import { QQNTPlatform } from './index.js'
import { defineQQMediaPreviewModel, QQMediaPreviewer } from './media-preview.js'
import { QQStickerProvider } from './sticker-provider.js'

const session: PlatformSession = {
  platformSessionId: 'qqnt-order-e2e', platformId: 'qqnt', userId: 'self', credentials: {}, metadata: {},
}
const disposals: Unsubscribe[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
  sharp.cache(false)
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, {
    recursive: true, force: true, maxRetries: 20, retryDelay: 25,
  })))
})

describe('QQNT same-second message ordering E2E', () => {
  it('uses an independent WebSocket endpoint and persists 100, 102, 101 events', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    let server: Server | undefined
    const webSocketServer = new WebSocketServer({ noServer: true })
    server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    const connectionUrls: string[] = []
    webSocketServer.on('connection', (webSocket, request) => {
      connectionUrls.push(request.url ?? '')
      for (const [index, sequence] of [100, 102, 101].entries()) {
        webSocket.send(JSON.stringify({
          id: String(index + 1),
          event: {
            type: 'message',
            conversation: {
              id: 'same-second-group', kind: 'group', title: 'Same second group',
              peerUid: 'same-second-group', peerUin: '10000', chatType: 2,
            },
            message: {
              id: `message-${sequence}`, conversationId: 'same-second-group', senderId: 'sender',
              timestamp: 1_800_000_100, outgoing: false, msgSeq: String(sequence),
              parts: [{ type: 'text', text: String(sequence) }],
            },
          },
        }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (server?.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          server!.close((error) => error ? reject(error) : resolve())
        })
        server.closeAllConnections()
        await closed
      }
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/qqnt/events`,
    })
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const results: IngestResult[] = []
    const complete = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type !== 'message') return
      results.push(await store.ingest(session, event.conversation, event.message))
      if (results.length === 3) complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('QQNT ordering E2E timed out')), 5_000)),
      ])
    } finally {
      await unsubscribe()
    }

    const bySequence = new Map(results.map((result) => [
      result.projection[0].nativeSequence,
      result.projection[0].tlMessageId,
    ]))
    expect(connectionUrls).toEqual(['/qqnt/events'])
    expect([...bySequence.keys()]).toEqual([100, 102, 101])
    expect([bySequence.get(100), bySequence.get(101), bySequence.get(102)])
      .toEqual([0x40000007, 0x40000009, 0x4000000b])
    expect(await ctx.database.get('mtproto_im_message', {})).toHaveLength(3)
    expect(await ctx.database.get('mtproto_tl_message_part', {})).toHaveLength(3)
  })

  it('keeps a live reply on content when a later QQ gray tip reuses the target msgSeq', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const replySession = { ...session, platformSessionId: 'qqnt-shared-sequence-reply-e2e' }
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '0011223344556677', platformId: replySession.platformId,
      platformSessionId: replySession.platformSessionId,
    })
    const conversation = {
      id: 'shared-sequence-group', kind: 'group' as const, title: 'Shared sequence group',
      peerUid: 'shared-sequence-group', peerUin: '499314568', chatType: 2 as const,
    }
    const wireMessages: WireMessage[] = [{
      id: 'content-490124', conversationId: conversation.id, senderId: 'alice',
      timestamp: 1_800_000_100, outgoing: false, msgSeq: '490124',
      parts: [{ type: 'text', text: 'reply target' }],
    }, {
      id: 'gray-tip-490124', conversationId: conversation.id, senderId: 'system',
      timestamp: 1_800_000_104, outgoing: false, msgSeq: '490124',
      serviceAction: { type: 'custom', text: 'Alice poked Bob' }, parts: [],
    }, {
      id: 'reply-490125', conversationId: conversation.id, senderId: 'bob',
      timestamp: 1_800_000_105, outgoing: false, msgSeq: '490125',
      telegramReplyToMessageId: 490124,
      parts: [{ type: 'text', text: 'reply' }],
    }]

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      for (const [index, message] of wireMessages.entries()) {
        webSocket.send(JSON.stringify({
          id: String(index + 1),
          event: { type: 'message', conversation, message },
        }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing reply E2E server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    })
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    vi.spyOn(platform, 'getUser').mockImplementation(async (_session, id) => ({
      id, firstName: `User ${id}`,
    }))
    const store = new MessageStore(ctx.database)
    const sent: tl.TypeUpdates[] = []
    const platforms = new IMPlatformService(ctx)
    platforms.register(platform, replySession.platformId)
    const manager = new UpdateManager({
      database: ctx.database, platforms, store, updateStore: store.updateStore,
      sendUpdate: (_authKeyId, update) => {
        sent.push(update)
        return 1
      },
    })
    const complete = Promise.withResolvers<void>()
    let delivered = 0
    const unsubscribe = await platform.subscribe(replySession, async (event) => {
      if (event.type !== 'message') return
      const result = await store.ingest(replySession, event.conversation, event.message)
      await manager.publish(replySession, { event, result })
      if (++delivered === wireMessages.length) complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('QQNT reply E2E timed out')), 5_000)),
      ])
    } finally {
      await unsubscribe()
    }

    const target = await store.findProjectedByPlatformId(
      replySession.platformSessionId, conversation.id, 'content-490124',
    )
    const grayTip = await store.findProjectedByPlatformId(
      replySession.platformSessionId, conversation.id, 'gray-tip-490124',
    )
    const replyUpdate = sent.at(-1) as tl.RawUpdates
    const replyMessage = (replyUpdate.updates[0] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
    expect(target).toBeDefined()
    expect(grayTip).toBeDefined()
    expect(replyMessage.replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: target!.parts[0].tlMessageId,
    })
    expect(replyMessage.replyTo).not.toMatchObject({
      replyToMsgId: grayTip!.parts[0].tlMessageId,
    })
  })

  it('keeps sidecar replies and sidecar deletion on the QQ content message owning the sequence', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const replySession = { ...session, platformSessionId: 'qqnt-sidecar-delete-e2e' }
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '0011223344556677', platformId: replySession.platformId,
      platformSessionId: replySession.platformSessionId,
    })
    const conversation = {
      id: 'sidecar-sequence-group', kind: 'group' as const, title: 'Sidecar sequence group',
      peerUid: 'sidecar-sequence-group', peerUin: '550358997', chatType: 2 as const,
    }
    // QQ gives every poke notice the msgSeq of the content message it follows and
    // reports a reply to that notice with the notice's own id.
    const wireMessages: WireMessage[] = [{
      id: 'content-46513', conversationId: conversation.id, senderId: 'alice',
      timestamp: 1_800_000_100, outgoing: false, msgSeq: '46513', telegramMessageId: 46513,
      parts: [{ type: 'text', text: 'reply target' }],
    }, {
      id: '7763258923973739795', conversationId: conversation.id, senderId: 'bob',
      timestamp: 1_800_000_104, outgoing: false, msgSeq: '46513',
      serviceAction: { type: 'custom', text: 'Bob poked you' }, parts: [],
    }, {
      id: '7763267369130659866', conversationId: conversation.id, senderId: 'carol',
      timestamp: 1_800_000_140, outgoing: false, msgSeq: '46513',
      serviceAction: { type: 'custom', text: 'Carol poked you' }, parts: [],
    }, {
      id: 'reply-46514', conversationId: conversation.id, senderId: 'dave',
      timestamp: 1_800_000_145, outgoing: false, msgSeq: '46514',
      replyToId: '7763267369130659866', telegramReplyToMessageId: 46513,
      parts: [{ type: 'text', text: 'reply' }],
    }]

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      for (const [index, message] of wireMessages.entries()) {
        webSocket.send(JSON.stringify({
          id: String(index + 1),
          event: { type: 'message', conversation, message },
        }))
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing sidecar E2E server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    })
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [conversation] }))
    platform.client.getHistory = vi.fn(async () => ({ messages: wireMessages }))
    vi.spyOn(platform, 'getUser').mockImplementation(async (_session, id) => ({
      id, firstName: `User ${id}`,
    }))
    const deleteCalls: Array<{ conversationId: string, messageIds: readonly string[] }> = []
    platform.deleteMessages = vi.fn(async (_session, target, ids) => {
      deleteCalls.push({ conversationId: target.id, messageIds: [...ids] })
    })
    const store = new MessageStore(ctx.database)
    const sent: tl.TypeUpdates[] = []
    const platforms = new IMPlatformService(ctx)
    platforms.register(platform, replySession.platformId)
    const manager = new UpdateManager({
      database: ctx.database, platforms, store, updateStore: store.updateStore,
      sendUpdate: (_authKeyId, update) => {
        sent.push(update)
        return 1
      },
    })
    const complete = Promise.withResolvers<void>()
    let delivered = 0
    const unsubscribe = await platform.subscribe(replySession, async (event) => {
      if (event.type !== 'message') return
      const result = await store.ingest(replySession, event.conversation, event.message)
      await manager.publish(replySession, { event, result })
      if (++delivered === wireMessages.length) complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('QQNT sidecar E2E timed out')), 5_000)),
      ])
      const rpc = new DialogRpc(platform, replySession, store, {
        dcId: 1,
        onLocalEvent: async (_session, event, options) => {
          if (event.type !== 'message-delete') return
          const result = await store.deleteMessages(replySession, event.conversation, event.messageIds)
          return await manager.publish(replySession, { event, result }, options) as tl.RawUpdates | undefined
        },
        authKeyId: '0011223344556677',
    }
      )
      await rpc.getDialogs({
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      })

      const content = await store.findProjectedByPlatformId(
        replySession.platformSessionId, conversation.id, 'content-46513',
      )
      const sidecar = await store.findProjectedByPlatformId(
        replySession.platformSessionId, conversation.id, '7763267369130659866',
      )
      expect(content).toBeDefined()
      expect(sidecar).toBeDefined()

      // Live updates: the reply QQ attributed to the sidecar is delivered as a
      // reply to the content message that owns the shared sequence.
      const replyUpdate = sent.at(-1) as tl.RawUpdates
      const replyMessage = (replyUpdate.updates[0] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
      expect(replyMessage.replyTo).toMatchObject({
        _: 'messageReplyHeader', replyToMsgId: content!.parts[0].tlMessageId,
      })
      expect(replyMessage.replyTo).not.toMatchObject({
        replyToMsgId: sidecar!.parts[0].tlMessageId,
      })

      // The same reply header comes back from the history read the clients use.
      const channelId = stableId(`peer:${replySession.platformSessionId}:${conversation.id}`)
      const history = await rpc.getHistory({
        _: 'messages.getHistory', peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }) as tl.messages.RawMessages
      const rendered = history.messages.find((message) => message._ === 'message'
        && (message as tl.RawMessage).message === 'reply') as tl.RawMessage
      expect(rendered.replyTo).toMatchObject({
        _: 'messageReplyHeader', replyToMsgId: content!.parts[0].tlMessageId,
      })

      // Deleting the sidecar in Telegram must stay local: QQ would resolve the
      // recall to the content message that owns the shared msgSeq.
      const channel = { _: 'inputChannel' as const, channelId, accessHash: Long.ZERO }
      await expect(rpc.deleteMessages({
        _: 'channels.deleteMessages', channel, id: [sidecar!.parts[0].tlMessageId],
      }, channel)).resolves.toMatchObject({ _: 'messages.affectedMessages', ptsCount: 1 })
      expect(deleteCalls).toEqual([])
      expect(await store.findProjectedByPlatformId(
        replySession.platformSessionId, conversation.id, '7763267369130659866',
      )).toBeUndefined()
      await expect(store.findProjectedByPlatformId(
        replySession.platformSessionId, conversation.id, 'content-46513',
      )).resolves.toMatchObject({ parts: [{ tlMessageId: content!.parts[0].tlMessageId }] })
      const refreshed = await rpc.getHistory({
        _: 'messages.getHistory', peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }) as tl.messages.RawMessages
      expect(refreshed.messages.map((message) => (message as tl.RawMessage).id))
        .toEqual(expect.arrayContaining([content!.parts[0].tlMessageId]))
      expect((refreshed.messages as tl.TypeMessage[]).flatMap((message) =>
        message._ === 'messageService' && message.action._ === 'messageActionCustomAction'
          ? [message.action.message] : []))
        .not.toContain('Carol poked you')
    } finally {
      await unsubscribe()
    }
  })

  it('closes a stale same-session WebSocket before replacing it and keeps the replacement subscribed', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    let server: Server | undefined
    const webSocketServer = new WebSocketServer({ noServer: true })
    server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    const lifecycle: string[] = []
    const sockets: WebSocket[] = []
    let activeConnections = 0
    let maximumActiveConnections = 0
    webSocketServer.on('connection', (webSocket) => {
      sockets.push(webSocket)
      activeConnections++
      maximumActiveConnections = Math.max(maximumActiveConnections, activeConnections)
      lifecycle.push(`open-${sockets.length}`)
      webSocket.once('close', () => {
        activeConnections--
        lifecycle.push(`close-${sockets.indexOf(webSocket) + 1}`)
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const exclusiveSession = { ...session, platformSessionId: 'qqnt-exclusive-websocket-e2e' }
    const endpoint = `ws://127.0.0.1:${address.port}/events`
    const first = new QQNTPlatform({ endpoint: 'http://127.0.0.1:1/v1', webSocketEndpoint: endpoint })
    const second = new QQNTPlatform({ endpoint: 'http://127.0.0.1:1/v1', webSocketEndpoint: endpoint })
    for (const platform of [first, second]) {
      platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
      platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    }
    const store = new MessageStore(ctx.database)
    const delivered: string[] = []
    let unsubscribeFirst: Unsubscribe | undefined
    let unsubscribeSecond: Unsubscribe | undefined
    try {
      unsubscribeFirst = await first.subscribe(exclusiveSession, () => {})
      await vi.waitFor(() => expect(lifecycle).toContain('open-1'))
      unsubscribeSecond = await second.subscribe(exclusiveSession, async (event) => {
        if (event.type !== 'message') return
        await store.ingest(exclusiveSession, event.conversation, event.message)
        delivered.push(event.message.id)
      })
      await vi.waitFor(() => expect(lifecycle).toEqual(['open-1', 'close-1', 'open-2']))
      expect(maximumActiveConnections).toBe(1)

      const send = (id: string, streamEventId: string) => sockets[1]!.send(JSON.stringify({
        id: streamEventId,
        event: {
          type: 'message',
          conversation: {
            id: 'exclusive-group', kind: 'group', title: 'Exclusive group',
            peerUid: 'exclusive-group', peerUin: '42', chatType: 2,
          },
          message: {
            id, conversationId: 'exclusive-group', senderId: 'alice', timestamp: 1,
            outgoing: false, parts: [{ type: 'text', text: id }],
          },
        },
      }))
      send('replacement-first', '1')
      await vi.waitFor(() => expect(delivered).toEqual(['replacement-first']))
      await unsubscribeFirst()
      send('replacement-after-old-unsubscribe', '2')
      await vi.waitFor(() => expect(delivered).toEqual([
        'replacement-first', 'replacement-after-old-unsubscribe',
      ]))
      expect(await ctx.database.get('mtproto_im_message', {})).toHaveLength(2)

      await unsubscribeSecond()
      await vi.waitFor(() => expect(activeConnections).toBe(0))
    } finally {
      await unsubscribeSecond?.()
      await unsubscribeFirst?.()
    }
  })
})

describe('QQNT zero-peer quarantine E2E', () => {
  it('removes the persisted ghost dialog, checkpoints its sidecar, and keeps the real service message', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const quarantineSession = { ...session, platformSessionId: 'qqnt-zero-peer-e2e' }
    const store = new MessageStore(ctx.database)
    await store.ingest(quarantineSession, {
      id: '0', kind: 'group', title: '0',
      metadata: { qqPeerUid: '0', qq: '0', chatType: 2 },
    }, {
      id: 'persisted-zero-peer', conversationId: '0', senderId: '810303476',
      timestamp: 1_800_000_000, outgoing: false, content: { parts: [] },
    })
    await expect(ctx.database.get('mtproto_im_conversation', {
      platformSessionId: quarantineSession.platformSessionId,
    })).resolves.toMatchObject([{ platformConversationId: '0' }])

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: '1',
        event: {
          type: 'message',
          conversation: { id: '0', kind: 'group', title: '0', peerUid: '0', peerUin: '0', chatType: 2 },
          message: {
            id: 'live-zero-peer-sidecar', conversationId: '0', senderId: '810303476',
            timestamp: 1_800_000_001, outgoing: false, msgSeq: '3890313', parts: [],
          },
        },
      }))
      webSocket.send(JSON.stringify({
        id: '2',
        event: {
          type: 'message',
          conversation: {
            id: '810303476', kind: 'group', title: 'BeatSaber',
            peerUid: '810303476', peerUin: '810303476', chatType: 2,
          },
          message: {
            id: 'real-group-service', conversationId: '810303476', senderId: '0',
            timestamp: 1_800_000_001, outgoing: false, msgSeq: '3890313',
            serviceAction: { type: 'custom', text: '群公告已更新' }, parts: [],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing zero-peer test address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const warnings: unknown[][] = []
    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined, {
      debug: () => {}, info: () => {}, warn: (...args: unknown[]) => warnings.push(args), error: () => {},
    } as never, ctx.database)
    platform.client.getReactionCatalog = vi.fn(async () => ({
      available: [], reactions: [], maxSelected: 20,
    }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [{
      id: '0', kind: 'group' as const, title: '0', peerUid: '0', peerUin: '0', chatType: 2 as const,
    }, {
      id: '810303476', kind: 'group' as const, title: 'BeatSaber',
      peerUid: '810303476', peerUin: '810303476', chatType: 2 as const,
    }] }))
    const delivered = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(quarantineSession, async (event) => {
      if (event.type !== 'message') return
      await store.ingest(quarantineSession, event.conversation, event.message)
      delivered.resolve()
    })
    try {
      await Promise.race([
        delivered.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('zero-peer E2E timed out')), 5_000)),
      ])
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: quarantineSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '2' }]))
      expect(warnings.some(([message]) => String(message).startsWith('Failed to remove'))).toBe(false)
      await expect(ctx.database.get('mtproto_im_conversation', {
        platformSessionId: quarantineSession.platformSessionId,
      })).resolves.toMatchObject([{
        platformConversationId: '810303476', title: 'BeatSaber',
      }])
      await expect(ctx.database.get('mtproto_im_message', {
        platformSessionId: quarantineSession.platformSessionId,
      })).resolves.toMatchObject([{
        primaryPlatformMessageId: 'real-group-service',
        content: { serviceAction: { type: 'custom', text: '群公告已更新' }, parts: [] },
      }])
    } finally {
      await unsubscribe()
    }
  })
})

describe('QQNT durable event checkpoint E2E', () => {
  it('consumes a replayed message edit and immediately delivers the following reaction update', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const checkpointSession = { ...session, platformSessionId: 'qqnt-message-edit-replay-e2e' }
    const conversation = {
      id: 'production-group', kind: 'group' as const, title: 'Production group',
      peerUid: 'production-group', peerUin: '42', chatType: 2 as const,
    }
    const store = new MessageStore(ctx.database)
    const targetId = 'production-message'
    const makeSeed = (id: string, text: string) => ({
      id, conversationId: conversation.id, senderId: checkpointSession.userId,
      timestamp: 1_787_215_084, outgoing: true,
      metadata: { qqMsgSeq: '463805', telegramMessageId: 463805 },
      content: { parts: [{ type: 'text' as const, text }] },
    })
    const target = await store.ingest(checkpointSession, conversation, makeSeed(targetId, 'before edit'))
    await store.ingest(checkpointSession, conversation, makeSeed('duplicate-sequence', 'same native sequence'))

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    let connections = 0
    webSocketServer.on('connection', (webSocket) => {
      connections++
      webSocket.send(JSON.stringify({
        id: '5580',
        event: {
          type: 'message-edit', eventId: 'message-info:target:1:1', conversation,
          message: {
            id: targetId, conversationId: conversation.id, senderId: checkpointSession.userId,
            timestamp: 1_787_215_084, outgoing: true,
            msgSeq: '463806', telegramMessageId: 463806,
            parts: [{ type: 'text', text: 'after edit' }],
          },
        },
      }))
      webSocket.send(JSON.stringify({
        id: '5581',
        event: {
          type: 'message-reactions', eventId: 'reaction:target:1:1', conversation,
          target: { conversationId: conversation.id, messageId: targetId, targetId },
          context: {
            reactions: [{
              key: 'like', count: 2,
              recentActors: [{ userId: 'alice', timestamp: 1 }, { userId: 'bob', timestamp: 2 }],
            }],
            maxSelected: 20,
          },
          timestamp: 1_787_215_085,
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing message-edit replay test address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined, undefined, ctx.database)
    platform.client.getReactionCatalog = vi.fn(async () => ({
      available: [{ key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } }],
      reactions: [], maxSelected: 20,
    }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const reactionDelivered = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(checkpointSession, async (event) => {
      if (event.type === 'message-edit') {
        await store.ingest(checkpointSession, event.conversation, event.message)
      } else if (event.type === 'message-reactions') {
        await store.setReactions(checkpointSession, event.conversation, event.target, event.context)
        reactionDelivered.resolve()
      }
    })
    try {
      await Promise.race([
        reactionDelivered.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('message-edit replay E2E timed out')), 5_000)),
      ])
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '5581' }]))
      expect(connections).toBe(1)
      await expect(store.findProjectedByNativeSequence(
        checkpointSession.platformSessionId, conversation.id, 463806,
      )).resolves.toMatchObject({
        source: {
          id: targetId, metadata: expect.objectContaining({ qqMsgSeq: '463806', telegramMessageId: 463806 }),
          content: { parts: [{ type: 'text', text: 'after edit' }] },
        },
        parts: [{ tlMessageId: target.projection[0].tlMessageId, nativeSequence: 463806 }],
      })
      const [reaction] = await ctx.database.get('mtproto_im_message_reaction', { messageId: target.message.id })
      expect(reaction).toMatchObject({
        nativeReactionKey: 'like', count: 2,
        recentActors: [{ userId: 'alice', timestamp: 1 }, { userId: 'bob', timestamp: 2 }],
      })
    } finally {
      await unsubscribe()
    }
  })

  it('advances past an unknown reaction target and delivers the following message', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      const conversation = {
        id: 'reaction-gap-group', kind: 'group', title: 'Reaction gap group',
        peerUid: 'reaction-gap-group', peerUin: '20', chatType: 2,
      } as const
      webSocket.send(JSON.stringify({
        id: '20',
        event: {
          type: 'message-reactions', eventId: 'unknown-reaction', conversation,
          target: { messageId: 'outside-history' }, timestamp: 20,
          context: {
            available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
            reactions: [{ key: 'like', count: 1 }], maxSelected: 20,
          },
        },
      }))
      webSocket.send(JSON.stringify({
        id: '21',
        event: {
          type: 'message', conversation,
          message: {
            id: 'message-after-reaction-gap', conversationId: conversation.id,
            senderId: 'sender', timestamp: 21, outgoing: false,
            parts: [{ type: 'text', text: 'delivered after ignored reaction' }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing reaction gap test address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const checkpointSession = { ...session, platformSessionId: 'qqnt-reaction-gap-e2e' }
    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined, undefined, ctx.database)
    platform.client.getReactionCatalog = vi.fn(async () => ({
      available: [], reactions: [], maxSelected: 20,
    }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const delivered = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(checkpointSession, async (event) => {
      if (event.type === 'message-reactions') {
        await store.setReactions(checkpointSession, event.conversation, event.target, event.context)
      } else if (event.type === 'message') {
        await store.ingest(checkpointSession, event.conversation, event.message)
        delivered.resolve()
      }
    })
    try {
      await Promise.race([
        delivered.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('reaction gap E2E timed out')), 5_000)),
      ])
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '21' }]))
      await expect(ctx.database.get('mtproto_im_message', {})).resolves.toMatchObject([{
        primaryPlatformMessageId: 'message-after-reaction-gap',
      }])
    } finally {
      await unsubscribe()
    }
  })

  it('rehydrates a recalled media thumbnail and advances to the following message', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const checkpointSession = { ...session, platformSessionId: 'qqnt-recall-media-checkpoint-e2e' }
    const conversation: IMConversation = {
      id: 'production-recall-group', kind: 'group', title: 'Production recall group',
    }
    const recalled: IMMessage = {
      id: 'recalled-media', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{
        type: 'media', media: {
          id: 'recalled-photo', kind: 'image', width: 1602, height: 932,
          strippedThumbnail: new Uint8Array([1, 23, 40, 172, 11, 240, 55]),
        },
      }, { type: 'text', text: '50389251' }] },
    }
    const store = new MessageStore(ctx.database)
    await store.ingest(checkpointSession, conversation, recalled)

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    let connections = 0
    webSocketServer.on('connection', (webSocket) => {
      connections++
      webSocket.send(JSON.stringify({
        id: '8658',
        event: {
          type: 'message-delete', eventId: 'delete:production-recall',
          conversation: {
            id: conversation.id, kind: 'group', title: conversation.title,
            peerUid: conversation.id, peerUin: '1002974327', chatType: 2,
          },
          messageIds: [recalled.id], timestamp: 2,
        },
      }))
      webSocket.send(JSON.stringify({
        id: '8659',
        event: {
          type: 'message',
          conversation: {
            id: conversation.id, kind: 'group', title: conversation.title,
            peerUid: conversation.id, peerUin: '1002974327', chatType: 2,
          },
          message: {
            id: 'message-after-recall', conversationId: conversation.id, senderId: 'bob',
            timestamp: 3, outgoing: false, msgSeq: '1597712', telegramMessageId: 1597712,
            parts: [{ type: 'text', text: 'after recall' }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing recall checkpoint test address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const errors: unknown[][] = []
    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined, {
      info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: (...args: unknown[]) => errors.push(args),
    } as never, ctx.database)
    platform.client.getReactionCatalog = vi.fn(async () => ({
      available: [], reactions: [], maxSelected: 20,
    }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const unsubscribe = await platform.subscribe(checkpointSession, async (event) => {
      if (event.type === 'message-delete') {
        const messages = await store.readProjectedByPlatformIds(
          checkpointSession.platformSessionId,
          event.messageIds.map((platformMessageId) => ({
            conversationId: event.conversation.id, platformMessageId,
          })),
        )
        for (const { source } of messages) {
          await store.ingest(checkpointSession, event.conversation, { ...source, recalled: true })
        }
      } else if (event.type === 'message') {
        await store.ingest(checkpointSession, event.conversation, event.message)
      }
    })
    try {
      await vi.waitFor(() => expect(connections).toBeGreaterThan(0), { timeout: 5_000 })
      expect(errors).toEqual([])
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '8659' }]), { timeout: 5_000 })
      expect(connections).toBe(1)
      const history = await store.readHistory(checkpointSession.platformSessionId, conversation.id)
      expect(history).toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: recalled.id,
            content: { parts: [
              expect.objectContaining({
                type: 'media', media: expect.objectContaining({
                  strippedThumbnail: new Uint8Array([1, 23, 40, 172, 11, 240, 55]),
                }),
              }),
              expect.objectContaining({
                type: 'text', text: '50389251',
              }),
            ] },
            recalled: true,
          }),
          expect.objectContaining({ id: 'message-after-recall' }),
        ]))
      const storedRecall = history.find((message) => message.id === recalled.id)!
      expect(storedRecall.content.parts[1]).not.toHaveProperty('entities')
    } finally {
      await unsubscribe()
    }
  })

  it('resumes after the last committed event and never skips a failed event', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    let server: Server | undefined
    const webSocketServer = new WebSocketServer({ noServer: true })
    server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    const connectionUrls: string[] = []
    webSocketServer.on('connection', (webSocket, request) => {
      connectionUrls.push(request.url ?? '')
      const eventId = connectionUrls.length === 1 ? '7' : connectionUrls.length === 2 ? '8' : undefined
      if (!eventId) return
      webSocket.send(JSON.stringify({
        id: eventId,
        event: {
          type: 'message-delete', eventId: `delete-${eventId}`,
          conversation: {
            id: 'checkpoint-group', kind: 'group', title: 'Checkpoint group',
            peerUid: 'checkpoint-group', peerUin: '7', chatType: 2,
          },
          messageIds: [`message-${eventId}`], timestamp: Number(eventId),
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing checkpoint test server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const checkpointSession = { ...session, platformSessionId: 'qqnt-event-checkpoint-e2e' }
    const endpoint = `ws://127.0.0.1:${address.port}/events`
    const createPlatform = () => {
      const platform = new QQNTPlatform(
        { endpoint: 'http://127.0.0.1:1/v1', webSocketEndpoint: endpoint },
        'qqnt:stickers', undefined, undefined, ctx.database,
      )
      platform.client.getReactionCatalog = vi.fn(async () => ({
        available: [], reactions: [], maxSelected: 20,
      }))
      platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
      return platform
    }

    let unsubscribeFirst: Unsubscribe | undefined
    let unsubscribeSecond: Unsubscribe | undefined
    try {
      const first = createPlatform()
      unsubscribeFirst = await first.subscribe(checkpointSession, () => {})
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '7' }]))
      await unsubscribeFirst()
      unsubscribeFirst = undefined

      const second = createPlatform()
      unsubscribeSecond = await second.subscribe(checkpointSession, () => {
        throw new Error('intentional event handler failure')
      })
      await vi.waitFor(() => expect(connectionUrls).toHaveLength(3), { timeout: 5_000 })

      expect(new URL(connectionUrls[0]!, endpoint).searchParams.get('lastEventId')).toBeNull()
      expect(new URL(connectionUrls[1]!, endpoint).searchParams.get('lastEventId')).toBe('7')
      expect(new URL(connectionUrls[2]!, endpoint).searchParams.get('lastEventId')).toBe('7')
      await expect(ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).resolves.toMatchObject([{ lastEventId: '7' }])
    } finally {
      await unsubscribeSecond?.()
      await unsubscribeFirst?.()
    }
  })
})

describe('QQNT file-sent video E2E', () => {
  it('projects an extension-only file element as a streamable Telegram video and serves byte ranges', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const file = Buffer.from('abcdefgh')
    const directUrlLocators: Array<Record<string, unknown>> = []
    const ranges: Array<string | undefined> = []
    let server: Server | undefined
    const webSocketServer = new WebSocketServer({ noServer: true })
    server = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        directUrlLocators.push(JSON.parse(Buffer.concat(chunks).toString()))
        const address = server!.address()
        if (!address || typeof address === 'string') throw new Error('missing test server address')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/cdn/FILE-SENT.MP4`,
          expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/FILE-SENT.MP4') {
        ranges.push(request.headers.range)
        const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
        if (!match) {
          response.writeHead(416).end()
          return
        }
        const start = Number(match[1])
        const end = Math.min(Number(match[2]), file.length - 1)
        const body = file.subarray(start, end + 1)
        response.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${file.length}`,
          'content-length': body.length,
          'content-type': 'video/mp4',
        })
        response.end(body)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: 'file-video-event',
        event: {
          type: 'message',
          conversation: {
            id: 'file-video-group', kind: 'group', title: 'File video group',
            peerUid: 'file-video-group', peerUin: '10000', chatType: 2,
          },
          message: {
            id: 'file-video-message', conversationId: 'file-video-group', senderId: 'alice',
            timestamp: 1_800_000_150, outgoing: false,
            parts: [{
              type: 'media',
              media: {
                id: 'file-video', kind: 'file', name: 'FILE-SENT.MP4', size: file.length,
                locator: {
                  messageId: 'file-video-message', elementId: 'file-video', chatType: 2,
                  peerUid: 'file-video-group', kind: 'file', fileName: 'FILE-SENT.MP4',
                  fileUuid: 'file-video-uuid', file10MMd5: 'file-video-prefix-md5',
                },
              },
            }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    })
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const ingested = Promise.withResolvers<IngestResult>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type !== 'message') return
      ingested.resolve(await store.ingest(session, event.conversation, event.message))
    })
    try {
      const result = await Promise.race([
        ingested.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('file video E2E timed out')), 5_000)),
      ])
      const mediaId = result.projection[0].mediaId!
      const [row] = await ctx.database.get('mtproto_im_media', { id: mediaId })
      expect(row).toMatchObject({
        kind: 'file', name: 'FILE-SENT.MP4', mimeType: 'video/mp4', size: file.length,
      })
      expect(makeTlMessageMedia(row!, 1_800_000_150)).toMatchObject({
        _: 'messageMediaDocument', video: true,
        document: {
          _: 'document', mimeType: 'video/mp4', size: file.length,
          attributes: expect.arrayContaining([
            { _: 'documentAttributeFilename', fileName: 'FILE-SENT.MP4' },
            expect.objectContaining({
              _: 'documentAttributeVideo', supportsStreaming: true, duration: 0, w: 1, h: 1,
            }),
          ]),
        },
      })

      const stored = await store.getMedia(session.platformSessionId, mediaId)
      expect(await collect(platform.downloadMedia(
        session, stored!.media as any, { offset: 2, limit: 4 },
      ))).toEqual(Buffer.from('cdef'))
      expect(directUrlLocators).toMatchObject([{
        fileName: 'FILE-SENT.MP4', fileUuid: 'file-video-uuid', file10MMd5: 'file-video-prefix-md5',
      }])
      expect(ranges).toEqual(['bytes=2-5'])
    } finally {
      await unsubscribe()
    }
  })

  it('replaces the black loading square with a CDN first-frame preview and real layout size', async () => {
    const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
    const run = (args: string[]) => new Promise<void>((resolve, reject) => {
      const child = spawn(ffmpeg, args, { stdio: 'ignore', windowsHide: true })
      child.once('error', reject)
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)))
    })
    try {
      await run(['-version'])
    } catch {
      return
    }
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-video-frame-e2e-'))
    temporaryDirectories.push(directory)
    const videoPath = join(directory, 'QQ20260929-210506.mp4')
    // Tail-indexed (no faststart) like the production QQ file-transfer clip.
    await run([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=784x442:r=30:d=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoPath,
    ])
    const file = await readFile(videoPath)

    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQMediaPreviewModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    let directUrlRequests = 0
    let cdnBytes = 0
    let server: Server | undefined
    const webSocketServer = new WebSocketServer({ noServer: true })
    server = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        directUrlRequests++
        for await (const _chunk of request) { /* drain */ }
        const address = server!.address() as AddressInfo
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/qqdownloadftnv5?fname=clip`,
          expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url?.startsWith('/qqdownloadftnv5')) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const end = match?.[2] ? Math.min(Number(match[2]), file.length - 1) : file.length - 1
        const body = file.subarray(start, end + 1)
        response.writeHead(match ? 206 : 200, {
          'accept-ranges': 'bytes', 'content-length': body.length, 'content-type': 'video/mp4',
          ...(match ? { 'content-range': `bytes ${start}-${end}/${file.length}` } : {}),
        })
        cdnBytes += body.length
        response.end(body)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: 'frame-video-event',
        event: {
          type: 'message',
          conversation: {
            id: 'frame-video-friend', kind: 'private', title: 'Friend',
            peerUid: 'u_friend', peerUin: '10000', chatType: 1,
          },
          message: {
            id: 'frame-video-message', conversationId: 'frame-video-friend', senderId: 'friend',
            timestamp: 1_800_000_200, outgoing: false,
            parts: [{
              type: 'media',
              media: {
                id: 'frame-video', kind: 'file', name: 'QQ20260929-210506.mp4', size: file.length,
                locator: {
                  messageId: 'frame-video-message', elementId: 'frame-video', chatType: 1,
                  peerUid: 'u_friend', kind: 'file', fileName: 'QQ20260929-210506.mp4', filePath: '',
                  fileUuid: 'frame-video-uuid', file10MMd5: 'frame-video-prefix-md5',
                },
              },
            }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as AddressInfo
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const previewer = new QQMediaPreviewer({ enabled: true, database: ctx.database })
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
      generatePreviews: true,
    }, 'qqnt:stickers', previewer)
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const ingested = Promise.withResolvers<IngestResult>()
    const edited = Promise.withResolvers<IngestResult>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type === 'message') ingested.resolve(await store.ingest(session, event.conversation, event.message))
      if (event.type === 'message-edit') edited.resolve(await store.ingest(session, event.conversation, event.message))
    })
    const timeout = <T>(promise: Promise<T>, label: string) => Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 20_000)),
    ])
    try {
      const first = await timeout(ingested.promise, 'live video message')
      const mediaId = first.projection[0].mediaId!
      const [initialRow] = await ctx.database.get('mtproto_im_media', { id: mediaId })
      // Before the frame arrives the client only has the 1x1 placeholder.
      expect(makeTlMessageMedia(initialRow!, 1_800_000_200)).toMatchObject({
        document: {
          thumbs: undefined,
          attributes: expect.arrayContaining([expect.objectContaining({ _: 'documentAttributeVideo', w: 1, h: 1 })]),
        },
      })

      const second = await timeout(edited.promise, 'frame preview edit')
      expect(second.projection[0].mediaId).toBe(mediaId)
      const [readyRow] = await ctx.database.get('mtproto_im_media', { id: mediaId })
      expect(readyRow).toMatchObject({ width: 784, height: 442, duration: 2 })
      const projected = makeTlMessageMedia(readyRow!, 1_800_000_200)
      if (projected._ !== 'messageMediaDocument' || projected.document?._ !== 'document') {
        throw new Error('expected projected video document')
      }
      expect(projected.document.thumbs).toMatchObject([{ _: 'photoStrippedSize', type: 'i' }])
      expect(projected.document.attributes).toEqual(expect.arrayContaining([expect.objectContaining({
        _: 'documentAttributeVideo', supportsStreaming: true, duration: 2, w: 784, h: 442,
      })]))
      const stripped = (projected.document.thumbs![0] as tl.RawPhotoStrippedSize).bytes
      await expect(sharp(expandTelegramStrippedThumbnail(stripped)).metadata())
        .resolves.toMatchObject({ format: 'jpeg', width: 40, height: 22 })
      expect(await ctx.database.get('mtproto_qqnt_inline_preview', {})).toMatchObject([
        { width: 784, height: 442, duration: 2 },
      ])
      expect(directUrlRequests).toBe(1)
      expect(cdnBytes).toBeGreaterThan(0)
    } finally {
      await unsubscribe()
    }
  })
})

describe('QQNT remote media routing E2E', () => {
  it('single-flights concurrent private-file ranges and never calls removed local routes', async () => {
    let resolverRequests = 0
    let removedRouteRequests = 0
    let locatorBody: Record<string, unknown> | undefined
    const ranges: string[] = []
    let server: Server | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        resolverRequests++
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        locatorBody = JSON.parse(Buffer.concat(chunks).toString())
        const address = server!.address()
        if (!address || typeof address === 'string') throw new Error('missing test server address')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/cdn/private-file`,
          expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/private-file') {
        const range = request.headers.range ?? ''
        ranges.push(range)
        const start = range === 'bytes=0-3' ? 0 : 4
        response.writeHead(206, {
          'content-range': `bytes ${start}-${start + 3}/8`, 'content-length': '4',
        })
        response.end(start === 0 ? 'abcd' : 'efgh')
        return
      }
      if (request.url === '/v1/files/download' || request.url === '/v1/files/play-url') {
        removedRouteRequests++
      }
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`, token: 'bridge-token',
    })
    const media = {
      id: 'private-file', kind: 'file' as const, name: 'private.bin', size: 8,
      locator: {
        messageId: 'private-file', elementId: 'file-element', chatType: 1 as const,
        peerUid: 'friend-uid', kind: 'file' as const, fileName: 'private.bin',
        fileUuid: 'private-file-uuid', file10MMd5: 'first-10m-md5',
      },
    }
    const [first, second] = await Promise.all([
      collect(platform.downloadMedia(session, media, { offset: 0, limit: 4 })),
      collect(platform.downloadMedia(session, media, { offset: 4, limit: 4 })),
    ])

    expect(resolverRequests).toBe(1)
    expect(removedRouteRequests).toBe(0)
    expect(locatorBody).toMatchObject({
      fileUuid: 'private-file-uuid', file10MMd5: 'first-10m-md5',
    })
    expect(ranges.sort()).toEqual(['bytes=0-3', 'bytes=4-7'])
    expect(first.toString()).toBe('abcd')
    expect(second.toString()).toBe('efgh')
  })

  it('rebases an archived merged-forward file before resolving and streaming it over HTTP', async () => {
    const file = Buffer.from('merged-forward-file')
    const resolverLocators: Array<Record<string, unknown>> = []
    let multiForwardRequests = 0
    let server: Server | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/v1/reactions/catalog') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ available: [], reactions: [], maxSelected: 20 }))
        return
      }
      if (request.method === 'GET' && request.url === '/v1/dialogs') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ conversations: [{
          id: 'outer-group', kind: 'group', title: 'Outer group',
          peerUid: 'physical-group-uid', peerUin: '10001', chatType: 2,
          lastMessage: {
            id: 'merged-root', conversationId: 'outer-group', senderId: 'alice', timestamp: 10, outgoing: false,
            parts: [{
              type: 'multi-forward', title: '聊天记录',
              locator: { conversationId: 'outer-group', rootMessageId: 'merged-root' },
            }],
          },
        }] }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/messages/multi-forward') {
        multiForwardRequests++
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ messages: [
          ...Array.from({ length: 4 }, (_, index) => ({
            id: `archived-text-${index}`, conversationId: 'archived-source-group',
            senderId: 'bob', sender: { id: 'bob', name: 'Bob' },
            timestamp: 5 + index, outgoing: false,
            parts: [{ type: 'text', text: `archived ${index}` }],
          })),
          {
            id: 'archived-file-message', conversationId: 'archived-source-group',
            senderId: 'bob', sender: { id: 'bob', name: 'Bob' }, timestamp: 9, outgoing: false,
            parts: [{
              type: 'media',
              media: {
                id: 'file-element', kind: 'file', name: 'guide.xlsx', size: file.length,
                locator: {
                  messageId: 'archived-file-message', elementId: 'file-element', chatType: 2,
                  peerUid: 'archived-source-group', kind: 'file', fileName: 'guide.xlsx',
                  fileUuid: '/file-uuid', fileBizId: 104,
                },
              },
            }],
          },
        ] }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const locator = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
        resolverLocators.push(locator)
        if (locator.peerUid !== 'physical-group-uid' || locator.chatType !== 2) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'direct URL is unavailable for archived peer' }))
          return
        }
        const address = server!.address()
        if (!address || typeof address === 'string') throw new Error('missing test server address')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/cdn/merged-file`, expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/merged-file') {
        response.writeHead(200, { 'content-length': String(file.length) })
        response.end(file)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({ endpoint: `http://127.0.0.1:${address.port}/v1` })
    const [dialog] = (await platform.getDialogs(session)).dialogs
    const bundlePart = dialog.lastMessage?.content.parts[0]
    if (bundlePart?.type !== 'message-bundle') throw new Error('merged-forward bundle was not mapped')
    const snapshots = await platform.messageBundles.load(session, bundlePart.bundle.locator)
    expect(snapshots.map((message) => message.id)).toEqual([
      'archived-text-0', 'archived-text-1', 'archived-text-2', 'archived-text-3',
      'archived-file-message',
    ])
    const part = snapshots[4].content.parts[0]
    if (part.type !== 'media') throw new Error('merged forward file was not mapped')

    expect(await collect(platform.downloadMedia(session, part.media))).toEqual(file)
    expect(resolverLocators).toEqual([expect.objectContaining({
      chatType: 2, peerUid: 'physical-group-uid', fileUuid: '/file-uuid',
    })])
    expect(multiForwardRequests).toBe(1)
  })

  it('rebases a private merged-forward offline file on a cold conversation cache while preserving fileSubId and fileBizId', async () => {
    const file = Buffer.from('PK\x03\x04merged-forward-pptx-bytes')
    const fileUuid = '0123456789abcdef0123456789abcdef_11111111-2222-3333-4444-555555555555'
    const fileSubId = 'D6EA-synthetic-offline-file-sub-id-token'
    const resolverLocators: Array<Record<string, unknown>> = []
    let conversationRequests = 0
    let server: ReturnType<typeof createServer> | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/v1/reactions/catalog') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ available: [], reactions: [], maxSelected: 20 }))
        return
      }
      if (request.method === 'GET' && request.url === '/v1/conversations/u_friend') {
        conversationRequests++
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          id: 'u_friend', kind: 'direct', title: 'Friend',
          peerUid: 'u_friend', peerUin: '10002', chatType: 1,
        }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/messages/multi-forward') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ messages: [{
          id: 'archived-offline-msg', conversationId: '284840486',
          senderId: 'alice', sender: { id: 'alice', name: 'Alice' }, timestamp: 100, outgoing: false,
          parts: [{
            type: 'media',
            media: {
              id: 'archived-offline-elem', kind: 'file', name: 'slides.pptx', size: file.length,
              locator: {
                messageId: 'archived-offline-msg', elementId: 'archived-offline-elem', chatType: 2,
                peerUid: '284840486', kind: 'file', fileName: 'slides.pptx',
                fileSize: String(file.length), filePath: '', fileUuid, fileSubId, fileBizId: 3,
              },
            },
          }],
        }] }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const locator = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
        resolverLocators.push(locator)
        if (locator.chatType !== 1 || locator.peerUid !== 'u_friend'
          || locator.fileSubId !== fileSubId || locator.fileBizId !== 3) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'direct URL is unavailable' }))
          return
        }
        const address = server!.address()
        if (!address || typeof address === 'string') throw new Error('missing test server address')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/cdn/private-merged-file`, expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/private-merged-file') {
        if (request.headers.range === 'bytes=0-1') {
          response.writeHead(206, {
            'content-range': `bytes 0-1/${file.length}`,
            'content-length': '2',
          })
          response.end(file.subarray(0, 2))
          return
        }
        response.writeHead(200, { 'content-length': String(file.length) })
        response.end(file)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    // 冷缓存直接加载合并转发（不先调 getDialogs），应通过 getConversation 重定基到私聊会话。
    const platform = new QQNTPlatform({ endpoint: `http://127.0.0.1:${address.port}/v1` })
    const snapshots = await platform.messageBundles.load(session, {
      conversationId: 'u_friend', rootMessageId: 'merged-root-offline',
    })
    const part = snapshots[0]?.content.parts[0]
    if (part?.type !== 'media') throw new Error('private merged-forward file was not mapped')

    const direct = await platform.resolveMediaUrl(session, part.media)
    expect(direct).toMatchObject({
      url: `http://127.0.0.1:${address.port}/cdn/private-merged-file`,
      supportsRange: true,
    })
    expect(await collect(platform.downloadMedia(session, part.media))).toEqual(file)
    expect(conversationRequests).toBe(1)
    expect(resolverLocators).toEqual([expect.objectContaining({
      chatType: 1, peerUid: 'u_friend', fileUuid, fileSubId, fileBizId: 3,
    })])
  })

  it('projects an animated QQ reaction into a non-empty Telegram document and serves its bytes', async () => {
    const cachePath = await mkdtemp(join(tmpdir(), 'qqnt-reaction-http-e2e-'))
    temporaryDirectories.push(cachePath)
    const png = await sharp({
      create: { width: 24, height: 18, channels: 4, background: { r: 220, g: 100, b: 40, alpha: 1 } },
    }).png().toBuffer()
    let assetBody: Record<string, unknown> | undefined
    let removedRouteRequests = 0
    let server: Server | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/v1/reactions/catalog') {
        await new Promise((resolve) => setTimeout(resolve, 100))
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          available: [{
            key: '1:265', title: '辣眼睛',
            presentation: {
              type: 'custom', alt: '[辣眼睛]',
              resource: {
                version: 1, format: 'video', mimeType: 'video/webm',
                width: 24, height: 18, size: png.length,
                locator: { reactionKey: '1:265' },
              },
            },
          }],
          reactions: [], maxSelected: 20,
        }))
        return
      }
      if (request.method === 'GET' && request.url?.startsWith('/v1/messages/reactions?')) {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          reactions: [{ key: '1:265', count: 2, selected: true }], maxSelected: 20,
        }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/reactions/asset') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        assetBody = JSON.parse(Buffer.concat(chunks).toString())
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) })
        response.end(png)
        return
      }
      if (request.url === '/v1/files/download') removedRouteRequests++
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`, token: 'bridge-token',
    }, 'qqnt:stickers', undefined)
    const catalog = await platform.getMessageReactions(session, {
      conversationId: '2:group', messageId: 'message', targetId: 'message', nativeSequence: '571',
    })
    expect(catalog.reactions).toEqual([{ key: '1:265', count: 2, selected: true }])
    const definition = catalog.available[0]!
    if (definition.presentation.type !== 'custom') throw new Error('expected custom reaction')
    const resource = definition.presentation.resource
    const reactionRpc = new ReactionRpc(platform, session, undefined as never)
    const reaction = reactionRpc.toTlReaction('2:group', definition)
    if (reaction._ !== 'reactionCustomEmoji') throw new Error('expected custom reaction document')
    const [document] = reactionRpc.getCustomEmojiDocuments([reaction.documentId])
    const file = await reactionRpc.getFile(reaction.documentId.toNumber(), 3, 7)

    expect(resource).toMatchObject({
      format: 'animated', mimeType: 'image/apng', width: 24, height: 18, size: png.length,
      locator: { reactionKey: '1:265' },
    })
    expect(document).toMatchObject({
      _: 'document', size: png.length, mimeType: 'image/apng',
      attributes: expect.arrayContaining([expect.objectContaining({ _: 'documentAttributeCustomEmoji' })]),
    })
    expect(Buffer.from(file?.bytes ?? [])).toEqual(png.subarray(3, 10))
    expect(assetBody).toEqual({ reactionKey: '1:265' })
    expect(removedRouteRequests).toBe(0)
  })
})

describe('QQNT history media without placeholder edits E2E', () => {
  it('serves a zero-size native preview as the original instead of advertising a bogus size', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineLegacyQQMediaSchema(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const jpeg = await sharp({
      create: { width: 2832, height: 1280, channels: 3, background: { r: 20, g: 80, b: 180 } },
    }).jpeg().toBuffer()
    const nativePreview = await sharp({
      create: { width: 1280, height: 579, channels: 3, background: { r: 20, g: 80, b: 180 } },
    }).jpeg().toBuffer()
    const releaseImage = Promise.withResolvers<void>()
    const imageRequested = Promise.withResolvers<void>()
    let directUrlRequests = 0
    let imageRequests = 0
    let previewRequests = 0
    let server: Server | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        directUrlRequests++
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const locator = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { imageSpec?: number }
        const address = server!.address()
        if (!address || typeof address === 'string') throw new Error('missing test server address')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          url: `http://127.0.0.1:${address.port}/cdn/${locator.imageSpec === 720 ? 'history-720' : 'history'}.jpg`,
          expiresAt: Date.now() + 60_000,
        }))
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/history-720.jpg') {
        previewRequests++
        const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const end = Math.min(
          nativePreview.length - 1,
          match?.[2] ? Number(match[2]) : nativePreview.length - 1,
        )
        const bytes = nativePreview.subarray(start, end + 1)
        response.writeHead(match ? 206 : 200, {
          'content-type': 'image/jpeg', 'content-length': String(bytes.length),
          ...(match ? { 'content-range': `bytes ${start}-${end}/${nativePreview.length}` } : {}),
          'accept-ranges': 'bytes',
        })
        response.end(bytes)
        return
      }
      if (request.method === 'GET' && request.url === '/cdn/history.jpg') {
        imageRequests++
        const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const end = Math.min(jpeg.length - 1, match?.[2] ? Number(match[2]) : jpeg.length - 1)
        const probe = start === 0 && end === 1
        if (!probe) {
          imageRequested.resolve()
          await releaseImage.promise
        }
        const bytes = jpeg.subarray(start, end + 1)
        response.writeHead(match ? 206 : 200, {
          'content-type': 'image/jpeg', 'content-length': String(bytes.length),
          ...(match ? { 'content-range': `bytes ${start}-${end}/${jpeg.length}` } : {}),
          'accept-ranges': 'bytes',
        })
        response.end(bytes)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const cachePath = await mkdtemp(join(tmpdir(), 'qqnt-history-media-e2e-'))
    temporaryDirectories.push(cachePath)
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
    }, 'qqnt:stickers', undefined)
    const conversation = { id: '2:history', kind: 'group' as const, title: 'History' }
    const wireMessage = {
      id: 'history-image', conversationId: conversation.id, senderId: 'alice', timestamp: 1, outgoing: false,
      parts: [{
        type: 'media' as const,
        media: {
          id: 'history-media', kind: 'image' as const, name: 'history.jpg', mimeType: 'image/jpeg',
          size: jpeg.length, width: 2832, height: 1280,
          preview: {
            mimeType: 'image/jpeg', size: 0, width: 1280, height: 579,
            locator: {
              messageId: 'history-image', elementId: 'history-media', chatType: 2 as const,
              peerUid: 'history', kind: 'image' as const, fileName: 'history.jpg',
              imageSpec: 720 as const,
              originImageUrl: '/download?appid=1407&fileid=history&spec=0',
            },
          },
          locator: {
            messageId: 'history-image', elementId: 'history-media', chatType: 2 as const,
            peerUid: 'history', kind: 'image' as const, fileName: 'history.jpg',
            fileUuid: 'history-file-uuid', md5: 'HISTORY-E2E', imageSpec: 0 as const,
            originImageUrl: '/download?appid=1407&fileid=history&spec=0',
          },
        },
      }],
    }
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    platform.client.getHistory = vi.fn(async () => ({ messages: [wireMessage] }))
    platform.client.subscribe = vi.fn(async (_handler, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const store = new MessageStore(ctx.database)
    const edits: unknown[] = []
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type === 'message-edit') edits.push(event)
    })

    const history = await platform.getHistory(session, conversation)
    const initial = await store.ingest(session, conversation, history.messages[0], { allocation: 'history' })
    const mediaId = initial.projection[0].mediaId!
    const original = await store.getMedia(session.platformSessionId, mediaId)
    expect(original?.media).toMatchObject({
      kind: 'image', size: jpeg.length, width: 2832, height: 1280,
      preview: { size: 0, width: 1280, height: 579 },
      locator: expect.not.objectContaining({ deferred: expect.anything() }),
    })

    const [storedRow] = await ctx.database.get('mtproto_im_media', { id: mediaId })
    const projected = makeTlMessageMedia(storedRow!, original!.timestamp)
    if (projected._ !== 'messageMediaPhoto' || projected.photo?._ !== 'photo') {
      throw new Error('expected projected photo')
    }
    expect(projected.photo.sizes).toMatchObject([
      { _: 'photoSize', type: 'y', w: 1_280, h: 579, size: jpeg.length },
      { _: 'photoSize', type: 'w', w: 2_832, h: 1_280, size: jpeg.length },
    ])
    // 历史投影只读元数据，不下载原图。
    expect(previewRequests).toBe(0)
    expect(imageRequests).toBe(0)
    const uploadPath = await mkdtemp(join(tmpdir(), 'qqnt-native-preview-download-'))
    temporaryDirectories.push(uploadPath)
    const rpc = new DialogRpc(platform, session, store, {
        uploads: new UploadManager(uploadPath),
      })
    // QQNT 没给出 720 预览的字节数（thumbFileSize=0）。这种预览不能按原图大小下发，
    // 否则客户端按声明大小拉到短响应后会把「文件到此为止」写进缓存、之后每次打开都从半截续传。
    // 所以 `m` 档位不再下发，老客户端硬要 `m` 时回落到原图字节（声明大小 == 实际字节数）。
    const legacyThumbLocation = {
      _: 'inputPhotoFileLocation' as const, id: projected.photo.id, accessHash: projected.photo.accessHash,
      fileReference: projected.photo.fileReference, thumbSize: 'm',
    }
    const legacyDirect = await rpc.getFileUrl(legacyThumbLocation)
    expect(JSON.parse(legacyDirect.data)).toMatchObject({
      url: expect.stringContaining('/cdn/history.jpg'), supportsRange: true,
    })
    expect(previewRequests).toBe(0)
    const download = collect(platform.downloadMedia(session, original!.media as any))
    await imageRequested.promise
    releaseImage.resolve()
    await expect(download).resolves.toEqual(jpeg)
    const legacyFile = await rpc.getFile({
      _: 'upload.getFile', precise: false, cdnSupported: false,
      location: legacyThumbLocation,
      offset: 0, limit: 1024 * 1024,
    })
    if (legacyFile._ !== 'upload.file') throw new Error('expected original bytes for a legacy thumbnail request')
    expect(Buffer.from(legacyFile.bytes)).toEqual(jpeg)
    expect(previewRequests).toBe(0)
    const refreshedHistory = await platform.getHistory(session, conversation)
    const refreshed = await store.ingest(
      session, conversation, refreshedHistory.messages[0], { allocation: 'history' },
    )
    expect(refreshed.projection[0]).toMatchObject({
      tlMessageId: initial.projection[0].tlMessageId,
      mediaId,
    })
    const ready = await store.getMedia(session.platformSessionId, mediaId)
    expect(ready?.media).toMatchObject({
      kind: 'image', size: jpeg.length, width: 2832, height: 1280,
      preview: { size: 0, width: 1280, height: 579 },
      locator: expect.not.objectContaining({ deferred: expect.anything() }),
    })
    expect(await collect(platform.downloadMedia(session, ready!.media as any))).toEqual(jpeg)
    expect(await ctx.database.get('mtproto_im_media', {})).toHaveLength(1)
    expect(await ctx.database.get('mtproto_qqnt_media_preview', {})).toHaveLength(0)
    expect(edits).toEqual([])
    await unsubscribe()
  })

  it('keeps history responsive and later embeds a background photoStrippedSize in the message', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineLegacyQQMediaSchema(ctx)
    defineQQMediaPreviewModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const jpeg = await sharp({
      create: { width: 2832, height: 1280, channels: 3, background: { r: 60, g: 120, b: 200 } },
    }).jpeg().toBuffer()
    const sourceRequested = Promise.withResolvers<void>()
    const releaseSource = Promise.withResolvers<void>()
    let sourceRequests = 0
    const previewer = new QQMediaPreviewer({
      enabled: true, concurrency: 1, database: ctx.database,
    })
    const platform = new QQNTPlatform({ generatePreviews: true }, 'qqnt:stickers', previewer)
    const conversation = { id: '2:lazy-preview', kind: 'group' as const, title: 'Lazy preview' }
    const wireMessage = {
      id: 'lazy-preview-message', conversationId: conversation.id,
      senderId: 'alice', timestamp: 1, outgoing: false,
      parts: [{
        type: 'media' as const,
        media: {
          id: 'lazy-preview-media', kind: 'image' as const, name: 'lazy.jpg', mimeType: 'image/jpeg',
          size: jpeg.length, width: 2832, height: 1280,
          locator: {
            messageId: 'lazy-preview-message', elementId: 'lazy-preview-media', chatType: 2 as const,
            peerUid: 'lazy-preview', kind: 'image' as const, fileName: 'lazy.jpg', md5: 'LAZY-E2E',
          },
        },
      }],
    }
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    platform.client.getHistory = vi.fn(async () => ({ messages: [wireMessage] }))
    platform.client.subscribe = vi.fn(async (_handler, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    platform.client.downloadFile = vi.fn(async function* () {
      sourceRequests++
      sourceRequested.resolve()
      await releaseSource.promise
      yield jpeg
    })

    const store = new MessageStore(ctx.database)
    const edited = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type !== 'message-edit') return
      await store.ingest(session, event.conversation, event.message)
      edited.resolve()
    })

    const initial = await Promise.race([
      platform.getHistory(session, conversation),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('history waited for preview')), 250)),
    ])
    const ingested = await store.ingest(session, conversation, initial.messages[0], { allocation: 'history' })
    const stored = await store.getMedia(session.platformSessionId, ingested.projection[0].mediaId!)
    expect(stored?.media.preview).toBeUndefined()
    expect(stored?.media.strippedThumbnail).toBeUndefined()
    const [storedRow] = await ctx.database.get('mtproto_im_media', { id: ingested.projection[0].mediaId! })
    const projected = makeTlMessageMedia(storedRow!, stored!.timestamp)
    if (projected._ !== 'messageMediaPhoto' || projected.photo?._ !== 'photo') {
      throw new Error('expected projected photo')
    }
    expect(projected.photo.sizes).toMatchObject([
      { _: 'photoSize', type: 'y', w: 1280, h: 579, size: jpeg.length },
      { _: 'photoSize', type: 'w', w: 2832, h: 1280, size: jpeg.length },
    ])
    await sourceRequested.promise

    // A thumbnail worker may be waiting on remote bytes, but history still
    // returns through the metadata-only path instead of joining that promise.
    await expect(Promise.race([
      platform.getHistory(session, conversation),
      new Promise((_, reject) => setTimeout(() => reject(new Error('history joined preview work')), 250)),
    ])).resolves.toMatchObject({ messages: [{ id: 'lazy-preview-message' }] })
    expect(sourceRequests).toBe(1)

    releaseSource.resolve()
    await edited.promise
    const ready = await store.getMedia(session.platformSessionId, ingested.projection[0].mediaId!)
    expect(ready?.media.preview).toBeUndefined()
    expect(ready?.media.strippedThumbnail).toBeInstanceOf(Uint8Array)
    const [readyRow] = await ctx.database.get('mtproto_im_media', { id: ingested.projection[0].mediaId! })
    const updated = makeTlMessageMedia(readyRow!, ready!.timestamp)
    if (updated._ !== 'messageMediaPhoto' || updated.photo?._ !== 'photo') {
      throw new Error('expected updated photo')
    }
    expect(updated.photo.sizes).toMatchObject([
      { _: 'photoStrippedSize', type: 'i' },
      { _: 'photoSize', type: 'y', w: 1280, h: 579, size: jpeg.length },
      { _: 'photoSize', type: 'w', w: 2832, h: 1280, size: jpeg.length },
    ])
    expect(await ctx.database.get('mtproto_qqnt_inline_preview', {})).toHaveLength(1)
    await unsubscribe()
  })

  it('persists raw sticker metadata without HTTP preparation and streams the original on demand', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineLegacyQQMediaSchema(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const png = await sharp({
      create: { width: 24, height: 18, channels: 4, background: { r: 40, g: 120, b: 210, alpha: 1 } },
    }).png().toBuffer()
    let assetRequests = 0
    let server: Server | undefined
    server = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url === '/v1/stickers/asset') {
        assetRequests++
        response.setHeader('content-type', 'image/png')
        response.setHeader('content-length', String(png.length))
        response.end(png)
        return
      }
      response.writeHead(404).end('not found')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server?.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const cachePath = await mkdtemp(join(tmpdir(), 'qqnt-history-sticker-e2e-'))
    temporaryDirectories.push(cachePath)
    const cache = undefined
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
    }, 'qqnt:stickers', cache)
    const provider = new QQStickerProvider(platform.client, 'qqnt:stickers', cache)
    const conversation = { id: '2:sticker-history', kind: 'group' as const, title: 'Sticker history' }
    const wireMessage = {
      id: 'history-sticker', conversationId: conversation.id, senderId: 'alice', timestamp: 1, outgoing: false,
      parts: [{
        type: 'sticker' as const,
        sticker: {
          stickerId: 'favorite:history-http', title: 'HTTP sticker',
          format: 'static' as const, mimeType: 'image/png', width: 24, height: 18, size: png.length,
          reference: {
            kind: 'favorite' as const, resId: 'history-http', path: '/saved/history.png',
            name: 'history.png', animated: false as const,
          },
        },
      }],
    }
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    platform.client.getHistory = vi.fn(async () => ({ messages: [wireMessage] }))
    platform.client.subscribe = vi.fn(async (_handler, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const store = new MessageStore(ctx.database)
    const edits: unknown[] = []
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type === 'message-edit') edits.push(event)
    })

    const history = await platform.getHistory(session, conversation)
    expect(assetRequests).toBe(0)
    const readyPart = history.messages[0].content.parts[0]
    if (readyPart.type !== 'sticker') throw new Error('prepared history sticker is unavailable')
    const initial = await store.ingest(session, conversation, history.messages[0], { allocation: 'history' })
    const [stored] = await store.readHistory(session.platformSessionId, conversation.id, { limit: 1 })
    const storedPart = stored?.content.parts[0]
    if (storedPart?.type !== 'sticker') throw new Error('stored history sticker is unavailable')
    expect(storedPart.sticker).toMatchObject({
      format: 'static', mimeType: 'image/png', size: png.length,
      locator: expect.not.objectContaining({ deferred: expect.anything() }),
    })
    const readyBytes = await collect((await provider.openAsset(
      { session, platformKind: 'qq' }, storedPart.sticker,
    )).source.stream())
    expect(readyBytes).toEqual(png)
    expect(assetRequests).toBe(1)
    expect(await ctx.database.get('mtproto_qqnt_media_preview', {})).toHaveLength(0)
    expect(initial.projection[0].tlMessageId).toBeGreaterThan(0)
    expect(edits).toEqual([])
    await unsubscribe()
  })
})

describe('QQNT animated media initial projection E2E', () => {
  it('publishes APNG-labelled PNG metadata and probes Range only when resolving the original URL', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineLegacyQQMediaSchema(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAMAAAACAAAAAAAAAAAAAEACgAAGya3gAAAABRJREFUeJxj+MPA8J8UzDCqgRYaAJjXviFq8lROAAAAGmZjVEwAAAABAAAADAAAAAgAAAAAAAAAAAABAAoAAIBVXVQAAAAXZmRBVAAAAAJ4nGNgYPj7nzQ8qoEGGgAlJ76BvcErGQAAAABJRU5ErkJggg==',
      'base64',
    )
    const rangeHeaders: Array<string | undefined> = []
    let nativeUrl = ''
    let server: Server | undefined
    server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/v1/files/direct-url') {
        request.resume()
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ url: nativeUrl }))
        return
      }
      if (request.method === 'GET' && request.url === '/native.apng') {
        rangeHeaders.push(request.headers.range)
        const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const requestedEnd = match?.[2] ? Number(match[2]) : apng.length - 1
        const end = Math.min(apng.length - 1, requestedEnd)
        const bytes = apng.subarray(start, end + 1)
        response.statusCode = match ? 206 : 200
        response.setHeader('accept-ranges', 'bytes')
        response.setHeader('content-length', bytes.length)
        if (match) response.setHeader('content-range', `bytes ${start}-${end}/${apng.length}`)
        response.end(bytes)
        return
      }
      response.statusCode = 404
      response.end('not found')
    })
    const webSocketServer = new WebSocketServer({ noServer: true })
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: 'animated-event',
        event: {
          type: 'message',
          conversation: {
            id: 'animated-group', kind: 'group', title: 'Animated group',
            peerUid: 'animated-group', peerUin: '10000', chatType: 2,
          },
          message: {
            id: 'animated-message', conversationId: 'animated-group', senderId: 'sender',
            timestamp: 1_800_000_200, outgoing: false,
            parts: [{
              type: 'media',
              media: {
                id: 'animated-media', kind: 'image', name: 'animation.png', mimeType: 'image/png',
                size: apng.length, width: 12, height: 8,
                locator: {
                  messageId: 'animated-message', elementId: 'animated-media', chatType: 2,
                  peerUid: 'animated-group', kind: 'image', fileName: 'animation.png', md5: 'APNG-E2E',
                  originImageUrl: 'https://multimedia.nt.qq.com.cn/download?fileid=animated',
                },
              },
            }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    nativeUrl = `http://127.0.0.1:${address.port}/native.apng`
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (server?.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          server!.close((error) => error ? reject(error) : resolve())
        })
        server.closeAllConnections()
        await closed
      }
    })

    const cachePath = await mkdtemp(join(tmpdir(), 'qqnt-media-upgrade-e2e-'))
    temporaryDirectories.push(cachePath)
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined)
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const ingested: Array<{ type: 'message' | 'message-edit', result: IngestResult }> = []
    const complete = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type !== 'message' && event.type !== 'message-edit') return
      const result = await store.ingest(session, event.conversation, event.message)
      ingested.push({ type: event.type, result })
      if (event.type === 'message') complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('QQNT media E2E timed out')), 10_000)),
      ])
    } finally {
      await unsubscribe()
    }

    expect(ingested.map((entry) => entry.type)).toEqual(['message'])
    const mediaId = ingested[0].result.projection[0].mediaId!
    expect(await ctx.database.get('mtproto_im_media', {})).toMatchObject([
      { id: mediaId, platformMediaId: 'animated-media:original-v1', mimeType: 'image/png' },
    ])
    expect(await ctx.database.get('mtproto_qqnt_media_preview', {})).toHaveLength(0)
    expect(await ctx.database.get('mtproto_qqnt_media_animation', {})).toHaveLength(0)

    const raw = await store.getMedia(session.platformSessionId, mediaId)
    expect(raw).toBeDefined()
    await expect(platform.resolveMediaUrl(session, raw!.media as any)).resolves.toMatchObject({
      url: nativeUrl, supportsRange: true,
    })
    expect(rangeHeaders).toEqual(['bytes=0-1'])
  }, 30_000)
})

describe('QQNT animated system-face E2E', () => {
  it('publishes a large QQ face as raw APNG sticker metadata without opening bytes', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineLegacyQQMediaSchema(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAMAAAACAAAAAAAAAAAAAEACgAAGya3gAAAABRJREFUeJxj+MPA8J8UzDCqgRYaAJjXviFq8lROAAAAGmZjVEwAAAABAAAADAAAAAgAAAAAAAAAAAABAAoAAIBVXVQAAAAXZmRBVAAAAAJ4nGNgYPj7nzQ8qoEGGgAlJ76BvcErGQAAAABJRU5ErkJggg==',
      'base64',
    )
    let assetRequests = 0
    let assetReference: unknown
    let server: Server | undefined
    server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/v1/stickers/asset') {
        assetRequests++
        const chunks: Buffer[] = []
        request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        request.on('end', () => {
          assetReference = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          response.setHeader('content-type', 'image/apng')
          response.setHeader('content-length', apng.length)
          response.end(apng)
        })
        return
      }
      response.statusCode = 404
      response.end('not found')
    })
    const webSocketServer = new WebSocketServer({ noServer: true })
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: 'animated-sticker-event',
        event: {
          type: 'message',
          conversation: {
            id: 'sticker-group', kind: 'group', title: 'Sticker group',
            peerUid: 'sticker-group', peerUin: '10000', chatType: 2,
          },
          message: {
            id: 'animated-sticker-message', conversationId: 'sticker-group', senderId: 'sender',
            timestamp: 1_800_000_300, outgoing: false,
            parts: [{
              type: 'sticker',
              sticker: {
                stickerId: 'sysface:476', title: '/不是吧',
                format: 'animated', mimeType: 'image/apng', width: 12, height: 8, size: apng.length,
                version: 1,
                reference: {
                  kind: 'sysface', faceId: '476', faceType: 3, name: '/不是吧',
                  packId: '3', stickerId: '476', stickerType: 2, resultId: 'result-476',
                  width: 12, height: 8, animated: true,
                },
              },
            }],
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (server?.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          server!.close((error) => error ? reject(error) : resolve())
        })
        server.closeAllConnections()
        await closed
      }
    })

    const cachePath = await mkdtemp(join(tmpdir(), 'qqnt-sticker-thumbnail-e2e-'))
    temporaryDirectories.push(cachePath)
    const cache = undefined
    const platform = new QQNTPlatform({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', cache)
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const events: Array<{ type: 'message' | 'message-edit', result: IngestResult }> = []
    const complete = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(session, async (event) => {
      if (event.type !== 'message' && event.type !== 'message-edit') return
      events.push({ type: event.type, result: await store.ingest(session, event.conversation, event.message) })
      if (event.type === 'message') complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('QQNT sticker E2E timed out')), 10_000)),
      ])
    } finally {
      await unsubscribe()
    }

    expect(events.map((entry) => entry.type)).toEqual(['message'])
    expect(events[0].result.changed).toBe(true)
    const storedSticker = events[0].result.message.content as any
    expect(storedSticker.parts).toHaveLength(1)
    expect(storedSticker.parts[0]).toMatchObject({
      type: 'sticker', sticker: {
        stickerId: 'sysface:476', title: '/不是吧',
        format: 'animated', mimeType: 'image/apng', size: apng.length,
        locator: { kind: 'sysface', faceId: '476', faceType: 3, resultId: 'result-476' },
      },
    })
    expect(storedSticker.parts[0].sticker.size).toBeGreaterThan(0)
    const provider = {
      listPacks: vi.fn(async () => ({ packs: [] })),
      getPack: vi.fn(async () => null),
      getSticker: vi.fn(async () => storedSticker.parts[0].sticker),
      openAsset: vi.fn(async () => { throw new Error('not needed for document projection') }),
    }
    const stickerRpc = new StickerRpc(ctx.database, {
      revisionFor: () => '0:0',
      entries: [['qqnt:stickers', provider]],
      get: (id: string) => id === 'qqnt:stickers' ? provider : undefined,
      require: (id: string) => {
        if (id === 'qqnt:stickers') return provider
        throw new Error(`unknown provider: ${id}`)
      },
    } as any, platform, session)
    const media = stickerRpc.makeMessageMedia(storedSticker.parts[0].sticker)
    if (!media.document || media.document._ !== 'document') throw new Error('missing Telegram sticker document')
    expect(media.document.size).toBe(storedSticker.parts[0].sticker.size)
    expect(media.document.size).toBeGreaterThan(0)
    expect(media.document.attributes).toEqual(expect.arrayContaining([
      expect.objectContaining({ _: 'documentAttributeSticker' }),
      expect.objectContaining({ _: 'documentAttributeImageSize', w: 12, h: 8 }),
    ]))
    expect(media.document.attributes).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ _: 'documentAttributeAnimated' }),
    ]))
    expect(await ctx.database.get('mtproto_qqnt_media_preview', {})).toHaveLength(0)
    expect(assetRequests).toBe(0)
    expect(assetReference).toBeUndefined()
  }, 30_000)
})

describe('QQNT join notice E2E', () => {
  it('renders a QQ group join gray tip as a Telegram join service message', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const joinSession = { ...session, platformSessionId: 'qqnt-join-notice-e2e' }
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '0011223344556677', platformId: joinSession.platformId,
      platformSessionId: joinSession.platformSessionId,
    })
    const conversation = {
      id: 'join-notice-group', kind: 'group' as const, title: 'Join notice group',
      peerUid: 'join-notice-group', peerUin: '42', chatType: 2 as const,
    }
    const wireMessage = {
      id: 'join-notice-1', conversationId: conversation.id, senderId: 'alice',
      timestamp: 1_800_000_200, outgoing: false, msgSeq: '490200',
      sender: { id: 'alice', name: 'Alice' },
      serviceAction: {
        type: 'members-joined' as const, text: 'Alice邀请Bob加入了群聊。',
        members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
      },
      parts: [],
    }

    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      webSocket.send(JSON.stringify({
        id: '1', event: { type: 'message', conversation, message: wireMessage },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing join notice E2E address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    })
    platform.client.getReactionCatalog = vi.fn(async () => ({ available: [], reactions: [], maxSelected: 20 }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    platform.client.getHistory = vi.fn(async () => ({ messages: [wireMessage] }))
    // The joined member never sent a message in this session, so the relay has
    // to resolve the profile the notice names before it can project the join.
    vi.spyOn(platform, 'getUser').mockImplementation(async (_session, id) => ({
      id, firstName: `Profile ${id}`,
    }))
    const store = new MessageStore(ctx.database)
    const sent: tl.TypeUpdates[] = []
    const platforms = new IMPlatformService(ctx)
    platforms.register(platform, joinSession.platformId)
    const manager = new UpdateManager({
      database: ctx.database, platforms, store, updateStore: store.updateStore,
      sendUpdate: (_authKeyId, update) => {
        sent.push(update)
        return 1
      },
    })
    const complete = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(joinSession, async (event) => {
      if (event.type !== 'message') return
      const result = await store.ingest(joinSession, event.conversation, event.message)
      await manager.publish(joinSession, { event, result })
      complete.resolve()
    })
    try {
      await Promise.race([
        complete.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('QQNT join notice E2E timed out')), 5_000)),
      ])
    } finally {
      await unsubscribe()
    }

    const alice = await store.getUser(joinSession.platformId, 'alice')
    const bob = await store.getUser(joinSession.platformId, 'bob')
    expect(alice).toBeDefined()
    expect(bob).toBeDefined()
    // The notice's own sender keeps the profile it arrived with; only the member
    // the notice names is resolved through the platform.
    expect(alice).toMatchObject({ firstName: 'Alice' })
    expect(bob).toMatchObject({ firstName: 'Profile bob' })
    const payload = sent[0] as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    expect(update.message).toMatchObject({
      _: 'messageService',
      fromId: { _: 'peerUser', userId: alice!.id },
      action: { _: 'messageActionChatAddUser', users: [bob!.id] },
    })
    // Telegram clients resolve the linked name from the payload users, so the
    // invited member has to travel with the update.
    expect(payload.users.map((user) => user.id)).toEqual(
      expect.arrayContaining([alice!.id, bob!.id]),
    )

    const rpc = new DialogRpc(platform, joinSession, store)
    const history = await rpc.getHistory({
      _: 'messages.getHistory',
      peer: {
        _: 'inputPeerChannel', channelId: stableId(`peer:${joinSession.platformSessionId}:${conversation.id}`), accessHash: Long.ZERO,
      },
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages
    expect(history.messages).toMatchObject([{
      _: 'messageService', action: { _: 'messageActionChatAddUser', users: [bob!.id] },
    }])
    expect(history.users.map((user) => user.id)).toEqual(
      expect.arrayContaining([alice!.id, bob!.id]),
    )
  })
})

describe('QQNT unstorable text E2E', () => {
  it('persists a NUL nickname, remark, body and request note, and keeps the checkpoint moving', async () => {
    const ctx = new Context()
    const fibers = [
      ctx.plugin(Database),
      ctx.plugin(SQLiteDriver, { path: ':memory:' }),
    ]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    defineQQNTEventCheckpointModel(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const checkpointSession = { ...session, platformSessionId: 'qqnt-unstorable-text-e2e' }
    const conversation = {
      id: 'unstorable-group', kind: 'group' as const, title: 'Gr\u0000oup',
      peerUid: 'unstorable-group', peerUin: '43', chatType: 2 as const,
    }
    const webSocketServer = new WebSocketServer({ noServer: true })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit('connection', webSocket, request)
      })
    })
    webSocketServer.on('connection', (webSocket) => {
      // QQ hands over a NUL in a group title, a nickname, a remark and a body,
      // and a lone surrogate in the remark: PostgreSQL stores none of them, so
      // before the fix the whole event failed and this checkpoint never moved.
      webSocket.send(JSON.stringify({
        id: '7001',
        event: {
          type: 'message', conversation,
          message: {
            id: 'unstorable-message', conversationId: conversation.id, senderId: 'peer',
            timestamp: 1_787_215_100, outgoing: false,
            sender: { id: 'peer', name: 'Bad\u0000Name', alias: 're\uD800mark' },
            parts: [{
              type: 'text', text: '@alice\u0000 hello',
              entities: [{ type: 'mention', offset: 0, length: 6, userId: 'alice' }],
            }],
          },
        },
      }))
      webSocket.send(JSON.stringify({
        id: '7002',
        event: {
          type: 'request',
          request: {
            id: 'unstorable-request', kind: 'group-join', status: 'pending',
            requester: { id: 'requester', name: 'Frie\u0000nd' },
            group: { id: conversation.id, name: 'Gr\u0000oup' },
            message: 'let me in\u0000',
            timestamp: 1_787_215_101,
          },
        },
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing unstorable text test address')
    disposals.push(async () => {
      for (const client of webSocketServer.clients) client.terminate()
      webSocketServer.close()
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const platform = new QQNTPlatform({
      endpoint: 'http://127.0.0.1:1/v1',
      webSocketEndpoint: `ws://127.0.0.1:${address.port}/events`,
    }, 'qqnt:stickers', undefined, undefined, ctx.database)
    platform.client.getReactionCatalog = vi.fn(async () => ({
      available: [], reactions: [], maxSelected: 20,
    }))
    platform.client.getDialogs = vi.fn(async () => ({ conversations: [] }))
    const store = new MessageStore(ctx.database)
    const handled: string[] = []
    const done = Promise.withResolvers<void>()
    const unsubscribe = await platform.subscribe(checkpointSession, async (event) => {
      if (event.type === 'message') await store.ingest(checkpointSession, event.conversation, event.message)
      else if (event.type === 'request') await store.ingestRequest(checkpointSession, event.request)
      else return
      handled.push(event.type)
      if (handled.length === 2) done.resolve()
    })
    try {
      await Promise.race([
        done.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('unstorable text E2E timed out')), 5_000)),
      ])
      expect(handled).toEqual(['message', 'request'])
      // The reported symptom: the checkpoint stops before the event that cannot
      // be persisted, and every later event waits behind it.
      await vi.waitFor(async () => expect(await ctx.database.get(
        'mtproto_qqnt_event_checkpoint', { platformSessionId: checkpointSession.platformSessionId },
      )).toMatchObject([{ lastEventId: '7002' }]))
      await expect(ctx.database.get('mtproto_im_conversation', {
        platformSessionId: checkpointSession.platformSessionId, platformConversationId: conversation.id,
      })).resolves.toMatchObject([{ title: 'Gr.oup' }])
      await expect(ctx.database.get('mtproto_im_user', {
        platformId: 'qqnt', platformUserId: 'peer',
      })).resolves.toMatchObject([{ firstName: 'Bad.Name' }])
      const [message] = await ctx.database.get('mtproto_im_message', {
        platformSessionId: checkpointSession.platformSessionId,
        primaryPlatformMessageId: 'unstorable-message',
      })
      expect(message.text).toBe('@alice. hello')
      // The mention still covers the same six code units it covered in QQ's text.
      expect(message.content).toMatchObject({
        parts: [{
          type: 'text', text: '@alice. hello',
          entities: [{ type: 'mention', offset: 0, length: 6, userId: 'alice' }],
        }],
      })
      expect(message.senderTitle).toBe('re.mark')
      const [requestRow] = await ctx.database.get('mtproto_im_request', {
        platformSessionId: checkpointSession.platformSessionId, platformRequestId: 'unstorable-request',
      })
      expect(requestRow.request).toMatchObject({
        message: 'let me in.',
        requester: { id: 'requester', firstName: 'Frie.nd' },
        group: { id: conversation.id, title: 'Gr.oup' },
      })
    } finally {
      await unsubscribe()
    }
  })
})

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of source) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}
