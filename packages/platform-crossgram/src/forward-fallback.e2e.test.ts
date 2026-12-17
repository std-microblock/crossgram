import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { QQNTPlatform } from './index.js'
import { DialogRpc, MessageStore, defineModels, peerTlSeed, stableId, type PlatformSession } from '@mtproto-relay/bridge'

const session: PlatformSession = {
  platformSessionId: 'forward-fallback-e2e',
  platformId: 'qqnt',
  userId: 'self',
  credentials: {},
  metadata: {},
}

let server: Server | undefined

afterEach(async () => {
  if (!server) return
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()))
  server = undefined
})

describe('QQNT forward fallback HTTP E2E', () => {
  it('turns a native forward rejection into a copied send using the authorized relay source', async () => {
    const requests: Array<{ path: string, text?: string }> = []
    server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/v1/messages/forward') {
        requests.push({ path: request.url })
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'forwardMsg: forward failed (2004004)' }))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/messages') {
        const encoded = request.headers['x-qqnt-manifest']
        const manifest = JSON.parse(Buffer.from(String(encoded), 'base64url').toString()) as {
          parts?: Array<{ type: string, text?: string }>
        }
        const text = manifest.parts?.find((part) => part.type === 'text')?.text
        requests.push({ path: request.url, text })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'copied-message', conversationId: 'to', senderId: 'self',
          timestamp: 2, outgoing: true, parts: [{ type: 'text', text }],
        }))
        return
      }
      response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server has no TCP address')
    const platform = new QQNTPlatform({ endpoint: `http://127.0.0.1:${address.port}/v1` })

    const result = await platform.forwardMessages(
      session,
      { id: 'from' },
      ['native-source'],
      { id: 'to' },
      {
        sourceMessages: [{
          id: 'stored-source', conversationId: 'from', senderId: 'alice', timestamp: 1,
          content: { parts: [{ type: 'text', text: 'copied through fallback' }] },
        }],
      },
    )

    expect(requests).toEqual([
      { path: '/v1/messages/forward' },
      { path: '/v1/messages', text: 'copied through fallback' },
    ])
    expect(result).toMatchObject([{
      id: 'copied-message', conversationId: 'to',
      content: { parts: [{ type: 'text', text: 'copied through fallback' }] },
    }])
  })

  it('forwards a two-image QQ album through DialogRpc as a single QQ send under dropAuthor and single native forward otherwise', async () => {
    const pngA = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      'base64',
    )
    const pngB = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const sendCalls: Array<{ conversationId: string, partsCount: number, mediaNames: string[] }> = []
    const forwardCalls: Array<{ from: string, to: string, messageIds: string[], merged: boolean }> = []
    let sentCounter = 0

    const readBody = (request: import('node:http').IncomingMessage) => new Promise<string>((resolve) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })

    const makeMediaPart = (
      messageId: string, elementId: string, peerUid: string, name: string, size: number,
    ) => ({
      type: 'media' as const,
      media: {
        id: elementId,
        kind: 'image' as const,
        name,
        mimeType: 'image/png',
        size,
        width: 1,
        height: 1,
        locator: {
          messageId, elementId, chatType: 2 as const, peerUid,
          kind: 'image' as const, fileName: name, fileUuid: `uuid-${elementId}`,
        },
      },
    })

    let baseUrl = ''
    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const json = (payload: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      if (request.method === 'GET' && url.pathname === '/v1/status') {
        json({ protocolVersion: 36, ready: true, selfUid: 'self', selfUin: '10000' })
        return
      }
      if (request.method === 'GET' && url.pathname === '/v1/reactions/catalog') {
        json({ available: [], reactions: [], maxSelected: 20 })
        return
      }
      if (request.method === 'GET' && url.pathname === '/v1/dialogs') {
        json({
          conversations: [
            { id: '662499937', kind: 'group', title: 'Source Group', unreadCount: 0 },
            { id: '280405790', kind: 'group', title: 'Target Group', unreadCount: 0 },
          ],
        })
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/v1/users/')) {
        const userId = decodeURIComponent(url.pathname.slice('/v1/users/'.length))
        json({ id: userId, name: userId })
        return
      }
      if (request.method === 'GET' && url.pathname === '/v1/conversations/662499937/history') {
        json({
          messages: [{
            id: '7714181511122677670',
            conversationId: '662499937',
            senderId: 'self',
            outgoing: true,
            timestamp: 1_796_097_846,
            parts: [
              makeMediaPart('7714181511122677670', 'elem-a', '662499937', 'img-a.png', pngA.length),
              makeMediaPart('7714181511122677670', 'elem-b', '662499937', 'img-b.png', pngB.length),
            ],
          }],
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/v1/conversations/280405790/history') {
        json({ messages: [] })
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/files/direct-url') {
        const locator = JSON.parse(await readBody(request)) as { elementId: string }
        json({
          url: `${baseUrl}/blob/${locator.elementId}`,
          expiresAt: Date.now() + 60_000,
          supportsRange: true,
        })
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/blob/')) {
        const key = url.pathname.slice('/blob/'.length)
        const payload = key === 'elem-a' ? pngA : pngB
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(payload.length) })
        response.end(payload)
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/uploads/prepare') {
        const body = JSON.parse(await readBody(request)) as { media: { kind?: string, name?: string, size: number } }
        json({ prepared: { kind: body.media.kind ?? 'image', token: `prep-${body.media.name}-${body.media.size}` } })
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/messages') {
        await readBody(request)
        const manifest = JSON.parse(
          Buffer.from(String(request.headers['x-qqnt-manifest']), 'base64url').toString('utf8'),
        ) as {
          conversationId: string
          originRequestId?: string
          parts: Array<{ type: string, media?: { name?: string, size: number } }>
        }
        const mediaParts = manifest.parts.filter((part) => part.type === 'media')
        sendCalls.push({
          conversationId: manifest.conversationId,
          partsCount: mediaParts.length,
          mediaNames: mediaParts.map((part) => part.media?.name ?? ''),
        })
        const messageId = `sent-qq-${++sentCounter}`
        json({
          id: messageId,
          conversationId: manifest.conversationId,
          senderId: 'self',
          outgoing: true,
          timestamp: 1_796_098_100 + sentCounter,
          originRequestId: manifest.originRequestId,
          parts: mediaParts.map((part, index) => makeMediaPart(
            messageId, `${messageId}-elem-${index}`, manifest.conversationId,
            part.media?.name ?? `img-${index}.png`, part.media?.size ?? pngA.length,
          )),
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/messages/forward') {
        const body = JSON.parse(await readBody(request)) as {
          from: string, to: string, messageIds: string[], merged: boolean, originRequestId?: string
        }
        forwardCalls.push({
          from: body.from, to: body.to, messageIds: body.messageIds, merged: body.merged,
        })
        const messageId = `native-fwd-${++sentCounter}`
        json({
          messages: [{
            id: messageId,
            conversationId: body.to,
            senderId: 'self',
            outgoing: true,
            timestamp: 1_796_098_120 + sentCounter,
            originRequestId: body.originRequestId,
            parts: [
              makeMediaPart(messageId, `${messageId}-a`, body.to, 'img-a.png', pngA.length),
              makeMediaPart(messageId, `${messageId}-b`, body.to, 'img-b.png', pngB.length),
            ],
          }],
        })
        return
      }
      response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server has no TCP address')
    baseUrl = `http://127.0.0.1:${address.port}`
    const platform = new QQNTPlatform({ endpoint: `${baseUrl}/v1` })

    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    try {
      await new Promise((resolve) => setTimeout(resolve, 25))
      defineModels(ctx)
      await ctx.database.prepared()
      const store = new MessageStore(ctx.database)
      const rpc = new DialogRpc(platform, session, store, { dcId: 1 })
      await rpc.getDialogs({
        _: 'messages.getDialogs', excludePinned: false,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' },
        limit: 20, hash: Long.ZERO,
      })
      const fromPeer: tl.RawInputPeerChannel = {
        _: 'inputPeerChannel',
        channelId: stableId(peerTlSeed(session.platformSessionId, '662499937')),
        accessHash: Long.ZERO,
      }
      const toPeer: tl.RawInputPeerChannel = {
        _: 'inputPeerChannel',
        channelId: stableId(peerTlSeed(session.platformSessionId, '280405790')),
        accessHash: Long.ZERO,
      }
      const history = await rpc.getHistory({
        _: 'messages.getHistory', peer: fromPeer,
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20, maxId: 0, minId: 0, hash: Long.ZERO,
      }) as tl.messages.RawChannelMessages
      const albumIds = history.messages
        .filter((item): item is tl.RawMessage => item._ === 'message')
        .map((item) => item.id)
        .sort((left, right) => left - right)
      expect(albumIds).toHaveLength(2)

      // 1. dropAuthor=true forwarding a 2-image album issues ONE POST /v1/messages with 2 images (not 2 sends / 4 images).
      const copied = await rpc.forwardMessages({
        _: 'messages.forwardMessages', fromPeer, toPeer,
        id: albumIds, randomId: [Long.fromNumber(1), Long.fromNumber(2)], dropAuthor: true,
      }) as tl.RawUpdates
      expect(sendCalls).toEqual([{
        conversationId: '280405790', partsCount: 2, mediaNames: ['img-a.png', 'img-b.png'],
      }])
      expect(forwardCalls).toEqual([])
      expect(copied.updates.filter((update) => update._ === 'updateNewChannelMessage')).toHaveLength(2)

      // 2. Native forward (dropAuthor omitted) issues ONE POST /v1/messages/forward with merged=false and 1 ID.
      const native = await rpc.forwardMessages({
        _: 'messages.forwardMessages', fromPeer, toPeer,
        id: albumIds, randomId: [Long.fromNumber(3), Long.fromNumber(4)],
      }) as tl.RawUpdates
      expect(forwardCalls).toEqual([{
        from: '662499937', to: '280405790', messageIds: ['7714181511122677670'], merged: false,
      }])
      expect(native.updates.filter((update) => update._ === 'updateNewChannelMessage')).toHaveLength(2)

      // 3. Partial album forward (only 2nd image) issues ONE POST /v1/messages with ONLY img-b.png.
      const partial = await rpc.forwardMessages({
        _: 'messages.forwardMessages', fromPeer, toPeer,
        id: [albumIds[1]!], randomId: [Long.fromNumber(5)],
      }) as tl.RawUpdates
      expect(sendCalls).toHaveLength(2)
      expect(sendCalls[1]).toEqual({
        conversationId: '280405790', partsCount: 1, mediaNames: ['img-b.png'],
      })
      expect(partial.updates.filter((update) => update._ === 'updateNewChannelMessage')).toHaveLength(1)
    } finally {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as { dispose?: () => unknown }).dispose?.())
    }
  })
})
