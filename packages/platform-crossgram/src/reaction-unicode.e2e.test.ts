import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import Long from 'long'
import type { tl } from '@mtcute/core'
import { CardThumbnailCache } from '../../bridge/src/card-thumbnail.js'
import { DialogRpc } from '../../bridge/src/rpc/index.js'
import { ReactionRpc } from '../../bridge/src/reaction-rpc.js'
import { MessageStore } from '../../bridge/src/message-store.js'
import { defineModels } from '../../bridge/src/models.js'
import type { PlatformSession } from '../../bridge/src/platform.js'
import { QQNTPlatform } from './index.js'

const session: PlatformSession = {
  platformSessionId: 'qqnt-reaction-unicode-e2e', platformId: 'qqnt', userId: 'self', credentials: {}, metadata: {},
}
const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

describe('QQNT unknown Unicode reaction E2E', () => {
  it('carries an uncatalogued QQ reaction code point through the adapter, durable store, and Telegram projection', async () => {
    const wishMessage = {
      id: 'qq-wish-message', conversationId: '10001', senderId: 'alice',
      timestamp: 1_800_000_000, outgoing: false, msgSeq: '799177', telegramMessageId: 799177,
      sender: { id: 'alice', name: 'Alice', numericId: '10002' },
      parts: [{ type: 'text', text: '恭喜' }],
      reactionContext: {
        reactions: [{ key: '2:12951', count: 2, selected: true }], maxSelected: 20,
      },
    }
    const server: Server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const url = request.url ?? ''
      if (url.startsWith('/v1/conversations/10001/history')) {
        response.end(JSON.stringify({ messages: [wishMessage] }))
        return
      }
      if (url === '/v1/conversations/10001') {
        response.end(JSON.stringify({
          id: '10001', kind: 'group', title: 'Group',
          peerUid: '10001', peerUin: '10001', chatType: 2, unreadCount: 0,
        }))
        return
      }
      if (url === '/v1/reactions/catalog') {
        response.end(JSON.stringify({
          available: [{
            key: '2:128522', title: '嘿嘿',
            presentation: { type: 'emoji', emoticon: '😊' },
          }],
          reactions: [], maxSelected: 20,
        }))
        return
      }
      response.statusCode = 404
      response.end(JSON.stringify({ error: 'not found' }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test server address')
    disposals.push(async () => {
      if (!server.listening) return
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
    })

    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const platform = new QQNTPlatform({ endpoint: `http://127.0.0.1:${address.port}/v1` })
    const conversation = { id: '10001', kind: 'group' as const, title: 'Group' }
    await platform.getConversation(session, '10001')
    const history = await platform.getHistory(session, conversation)
    const wishDefinition = {
      key: '2:12951', title: '㊗',
      presentation: { type: 'emoji', emoticon: '㊗' },
    }
    expect(history.messages[0]?.reactionContext).toMatchObject({
      available: [expect.objectContaining({ key: '2:128522' }), wishDefinition],
      reactions: [{ key: '2:12951', count: 2, selected: true }],
    })
    await expect(platform.getAvailableReactions(session, { conversationId: '10001' })).resolves.toMatchObject({
      available: [expect.objectContaining({ key: '2:128522' }), wishDefinition],
    })

    const store = new MessageStore(ctx.database)
    const ingested = await store.ingest(session, conversation, history.messages[0]!, { allocation: 'history' })
    const rpc = new DialogRpc(platform, session, store, {
      reactions: new ReactionRpc(platform, session, ctx.database),
      cardThumbnails: new CardThumbnailCache({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }),
    })
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('10001'), accessHash: Long.ZERO }
    const result = await rpc.getHistory({
      _: 'messages.getHistory', peer: peer as tl.TypeInputPeer, offsetId: 0, offsetDate: 0,
      addOffset: 0, limit: 20, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawChannelMessages
    const projected = result.messages.find((message): message is tl.RawMessage =>
      message._ === 'message' && message.id === ingested.projection[0]!.tlMessageId)!
    expect(projected.reactions).toMatchObject({
      _: 'messageReactions',
      results: [{
        _: 'reactionCount', count: 2, chosenOrder: 0,
        reaction: { _: 'reactionEmoji', emoticon: '㊗' },
      }],
    })
    const channel = { _: 'inputChannel' as const, channelId: rpc.peerTlId('10001'), accessHash: Long.ZERO }
    const full = await rpc.getFullChannel({ _: 'channels.getFullChannel', channel })
    expect(full.fullChat).toMatchObject({
      _: 'channelFull',
      availableReactions: {
        _: 'chatReactionsSome',
        reactions: expect.arrayContaining([
          { _: 'reactionEmoji', emoticon: '㊗' },
        ]),
      },
    })
  })
})
