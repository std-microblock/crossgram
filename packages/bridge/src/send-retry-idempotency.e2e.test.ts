import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import type { IMConversation, IMMessage, IMMessagePart, IMPlatform, PlatformSession } from './platform.js'
import { PlatformSubscriptionManager } from './platform-subscriptions.js'
import { DialogRpc, SessionIndex } from './rpc/index.js'
import { SendEchoes } from './send-echoes.js'
import { UpdateManager } from './update-manager.js'
import { UploadManager } from './upload-manager.js'
import { peerTlSeed, stableId } from './util/ids.js'

const session: PlatformSession = {
  platformSessionId: 'send-retry-e2e-session',
  platformId: 'send-retry-e2e',
  userId: 'self',
  virtualPhone: '888123456789012',
  credentials: {},
  metadata: { firstName: 'Current' },
}

const group: IMConversation = { id: 'group-1', kind: 'group', title: 'Test Group' }

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

const platformsFor = (id: string, target: IMPlatform) => ({
  get: (key: string) => key === id ? target : undefined,
  require: (key: string) => {
    if (key !== id) throw new Error(`missing platform ${key}`)
    return target
  },
})

function channelPeer(conversationId: string): tl.RawInputPeerChannel {
  return {
    _: 'inputPeerChannel',
    channelId: stableId(peerTlSeed(session.platformSessionId, conversationId)),
    accessHash: Long.ZERO,
  }
}

async function createHarness(overrides: Partial<IMPlatform> = {}) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()

  const uploadRoot = await mkdtemp(join(tmpdir(), 'crossgram-send-retry-'))
  const uploads = new UploadManager(uploadRoot)

  let sequence = 0
  const sendCalls: Array<{ conversationId: string, parts: unknown[] }> = []
  const forwardCalls: Array<{ from: string, ids: string[], to: string }> = []
  const platform: IMPlatform = {
    capabilities: {
      history: true,
      conversations: { groups: true, channels: false, subchannels: false },
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 9 },
      messageActions: {
        delete: { own: { supported: false }, others: { supported: false } },
        edit: { mode: 'unsupported' },
        forward: { mode: 'native', preservesAuthor: true },
      },
    },
    async subscribe() {
      return async () => {}
    },
    async getDialogs() {
      return { dialogs: [{ conversation: group, unreadCount: 0 }] }
    },
    async sendMessage(_session, target, content) {
      sendCalls.push({ conversationId: target.id, parts: content.parts })
      return {
        id: `sent-${++sequence}`,
        conversationId: target.id,
        senderId: session.userId,
        outgoing: true,
        timestamp: 1_000 + sequence,
        content: {
          parts: content.parts.flatMap<IMMessagePart>((part) => part.type === 'media'
            ? [{
                type: 'media',
                media: {
                  id: `media-${sequence}`,
                  kind: part.media.kind,
                  name: part.media.name,
                  mimeType: part.media.mimeType,
                  size: part.media.size,
                },
              }]
            : part.type === 'text' ? [part] : []),
        },
      }
    },
    async forwardMessages(_session, from, ids, to, options) {
      forwardCalls.push({ from: from.id, ids: [...ids], to: to.id })
      return ids.map((_id, index) => ({
        id: `fwd-${++sequence}`,
        conversationId: to.id,
        senderId: session.userId,
        outgoing: true,
        timestamp: 2_000 + sequence,
        content: options?.sourceMessages?.[index]?.content ?? { parts: [{ type: 'text', text: 'forwarded' }] },
      }))
    },
    ...overrides,
  }

  const updateStore = new MemoryUpdateStoreBackend()
  const store = new MessageStore(ctx.database, 1_000, updateStore)
  const platforms = platformsFor(session.platformId, platform)
  const sendEchoes = new SendEchoes()
  const updates = new UpdateManager({
    database: ctx.database,
    platforms,
    store,
    updateStore,
    sendEchoes,
    sendUpdate: () => 0,
  })
  const subscriptions = new PlatformSubscriptionManager(ctx.database, platforms, store, {
    onCommit: (s, committed, opts) => updates.publish(s, committed, opts),
  })
  await subscriptions.ensure(session)

  disposals.push(async () => {
    await subscriptions.stop()
    await rm(uploadRoot, { recursive: true, force: true })
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })

  const sharedState = new SessionIndex()
  const makeRpc = (
    authKeyId = 'device-a',
    onLocalEvent: (s: PlatformSession, ev: any, opts?: any) => Promise<any> = (s, ev, opts) => subscriptions.ingestLocalEvent(s, ev, opts),
  ) => new DialogRpc(platform, session, store, {
    uploads,
    sendEchoes,
    authKeyId,
    sharedState,
    onLocalEvent,
  })

  await store.upsertUser(session, { id: session.userId, firstName: 'Self' })
  await store.upsertConversation(session, group)

  return {
    ctx, store, updates, subscriptions, uploads, sharedState, platform, sendCalls, forwardCalls, makeRpc,
  }
}

describe('send and forward retry idempotency E2E', () => {
  it('never re-forwards upstream when a forwardMessages retry follows a post-send local publish failure (even across reconnect)', async () => {
    const h = await createHarness()
    const seed = await h.store.ingest(session, group, {
      id: 'orig-sticker-1',
      conversationId: group.id,
      senderId: 'alice',
      timestamp: 500,
      content: { parts: [{ type: 'text', text: 'repeat me' }] },
    })
    const sourceTlId = seed.projection[0]!.tlMessageId

    // Simulate the exact production incident:
    // 1) Upstream forwardMessages succeeds,
    // 2) Concurrent ingestDialogs persists the forwarded message,
    // 3) Local publishLocalMessage fails with a deadlock error on attempt 1.
    let failOnce = true
    const failingLocalEvent = async (s: PlatformSession, ev: any, opts?: any) => {
      if (failOnce && ev.type === 'message') {
        failOnce = false
        await h.store.ingestDialogs(s, [{ conversation: group, unreadCount: 0, lastMessage: ev.message }])
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      }
      return h.subscriptions.ingestLocalEvent(s, ev, opts)
    }

    const peer = channelPeer(group.id)
    const randomId = Long.fromNumber(99_001)
    const request: tl.messages.RawForwardMessagesRequest = {
      _: 'messages.forwardMessages',
      fromPeer: peer,
      toPeer: peer,
      id: [sourceTlId],
      randomId: [randomId],
      dropAuthor: true,
    }

    const firstConnRpc = h.makeRpc('device-a', failingLocalEvent)
    await expect(firstConnRpc.forwardMessages(request)).rejects.toThrow('deadlock detected')
    expect(h.forwardCalls).toHaveLength(1)

    // Client retries the exact same randomId after reconnecting on a new DialogRpc sharing SessionIndex.
    const reconnectedRpc = h.makeRpc('device-a')
    const retried = await reconnectedRpc.forwardMessages(request) as tl.RawUpdates

    expect(h.forwardCalls).toHaveLength(1)
    const newMessages = retried.updates.filter((u): u is tl.RawUpdateNewChannelMessage => u._ === 'updateNewChannelMessage')
    const msgIds = retried.updates.filter((u): u is tl.RawUpdateMessageID => u._ === 'updateMessageID')
    expect(newMessages).toHaveLength(1)
    expect(msgIds).toEqual([{ _: 'updateMessageID', id: newMessages[0]!.message.id, randomId }])

    // Another retry returns the exact cached Updates without touching upstream.
    const third = await reconnectedRpc.forwardMessages(request)
    expect(third).toBe(retried)
    expect(h.forwardCalls).toHaveLength(1)
  })

  it('automatically recovers from a transient 40P01 deadlock inside MessageStore during forwardMessages on the first attempt', async () => {
    const h = await createHarness()
    const seed = await h.store.ingest(session, group, {
      id: 'orig-2',
      conversationId: group.id,
      senderId: 'alice',
      timestamp: 600,
      content: { parts: [{ type: 'text', text: 'deadlock test' }] },
    })
    const sourceTlId = seed.projection[0]!.tlMessageId

    const origTx = h.ctx.database.withTransaction.bind(h.ctx.database)
    let injected = false
    vi.spyOn(h.ctx.database, 'withTransaction').mockImplementation(async (callback) => {
      if (!injected) {
        injected = true
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      }
      return origTx(callback)
    })

    const peer = channelPeer(group.id)
    const randomId = Long.fromNumber(99_002)
    const rpc = h.makeRpc('device-a')
    const result = await rpc.forwardMessages({
      _: 'messages.forwardMessages',
      fromPeer: peer,
      toPeer: peer,
      id: [sourceTlId],
      randomId: [randomId],
      dropAuthor: true,
    }) as tl.RawUpdates

    expect(injected).toBe(true)
    expect(h.forwardCalls).toHaveLength(1)
    const msgIds = result.updates.filter((u): u is tl.RawUpdateMessageID => u._ === 'updateMessageID')
    expect(msgIds).toHaveLength(1)
    expect(msgIds[0]!.randomId).toEqual(randomId)
  })

  it('never re-sends sendMessage after post-send publish failure, but retries when upstream itself failed', async () => {
    let failUpstreamOnce = true
    const h = await createHarness({
      async sendMessage(_s, target, content) {
        h.sendCalls.push({ conversationId: target.id, parts: content.parts })
        if (failUpstreamOnce) {
          failUpstreamOnce = false
          throw new Error('upstream temporary timeout')
        }
        return {
          id: 'sent-text-1',
          conversationId: target.id,
          senderId: session.userId,
          outgoing: true,
          timestamp: 1_500,
          content: { parts: content.parts as any },
        }
      },
    })

    let failPublishOnce = true
    const flakyPublish = async (s: PlatformSession, ev: any, opts?: any) => {
      if (failPublishOnce && ev.type === 'message') {
        failPublishOnce = false
        throw new Error('transient local publish failure')
      }
      return h.subscriptions.ingestLocalEvent(s, ev, opts)
    }

    const peer = channelPeer(group.id)
    const randomId = Long.fromNumber(99_003)
    const req: tl.messages.RawSendMessageRequest = {
      _: 'messages.sendMessage',
      peer,
      message: 'hello once',
      randomId,
    }

    const rpc = h.makeRpc('device-a', flakyPublish)
    // Attempt 1: upstream itself fails -> should allow retry to call upstream again.
    await expect(rpc.sendMessage(req)).rejects.toThrow('upstream temporary timeout')
    expect(h.sendCalls).toHaveLength(1)

    // Attempt 2: upstream succeeds, local publish fails -> upstream result is now locked by randomId.
    await expect(rpc.sendMessage(req)).rejects.toThrow('transient local publish failure')
    expect(h.sendCalls).toHaveLength(2)

    // Attempt 3 (on a reconnected connection for the same device): reuses dispatched message without re-sending upstream.
    const reconnected = h.makeRpc('device-a')
    const result = await reconnected.sendMessage(req) as tl.RawUpdates
    expect(h.sendCalls).toHaveLength(2)
    const newMessages = result.updates.filter((u): u is tl.RawUpdateNewChannelMessage => u._ === 'updateNewChannelMessage')
    expect(newMessages).toHaveLength(1)
    expect(result.updates).toContainEqual({ _: 'updateMessageID', id: newMessages[0]!.message.id, randomId })
  })

  it('never re-sends sendMedia or sendMultiMedia after post-send publish failure', async () => {
    const h = await createHarness()
    const peer = channelPeer(group.id)

    // 1. sendMedia
    await h.uploads.savePart(session.platformSessionId, '501', 0, Uint8Array.from([1, 2, 3, 4]))
    let failMediaOnce = true
    const mediaRpc = h.makeRpc('device-a', async (s, ev, opts) => {
      if (failMediaOnce && ev.type === 'message') {
        failMediaOnce = false
        throw new Error('local media publish failed')
      }
      return h.subscriptions.ingestLocalEvent(s, ev, opts)
    })
    const mediaRandomId = Long.fromNumber(99_004)
    const mediaReq: tl.messages.RawSendMediaRequest = {
      _: 'messages.sendMedia',
      peer,
      media: {
        _: 'inputMediaUploadedDocument',
        file: { _: 'inputFile', id: Long.fromNumber(501), parts: 1, name: 'doc.bin', md5Checksum: '' },
        mimeType: 'application/octet-stream',
        attributes: [{ _: 'documentAttributeFilename', fileName: 'doc.bin' }],
      },
      message: 'attached',
      randomId: mediaRandomId,
    }
    await expect(mediaRpc.sendMedia(mediaReq)).rejects.toThrow('local media publish failed')
    expect(h.sendCalls).toHaveLength(1)

    const mediaRetry = await h.makeRpc('device-a').sendMedia(mediaReq) as tl.RawUpdates
    expect(h.sendCalls).toHaveLength(1)
    const mediaMsg = mediaRetry.updates.find((u): u is tl.RawUpdateNewChannelMessage => u._ === 'updateNewChannelMessage')
    expect(mediaMsg).toBeDefined()
    expect(mediaRetry.updates).toContainEqual({ _: 'updateMessageID', id: mediaMsg!.message.id, randomId: mediaRandomId })

    // 2. sendMultiMedia
    await h.uploads.savePart(session.platformSessionId, '502', 0, Uint8Array.from([5, 6]))
    await h.uploads.savePart(session.platformSessionId, '503', 0, Uint8Array.from([7, 8]))
    let failMultiOnce = true
    const multiRpc = h.makeRpc('device-a', async (s, ev, opts) => {
      if (failMultiOnce && ev.type === 'message') {
        failMultiOnce = false
        throw new Error('local multi publish failed')
      }
      return h.subscriptions.ingestLocalEvent(s, ev, opts)
    })
    const multiReq: tl.messages.RawSendMultiMediaRequest = {
      _: 'messages.sendMultiMedia',
      peer,
      multiMedia: [
        {
          _: 'inputSingleMedia',
          media: {
            _: 'inputMediaUploadedDocument',
            file: { _: 'inputFile', id: Long.fromNumber(502), parts: 1, name: 'a.bin', md5Checksum: '' },
            mimeType: 'application/octet-stream',
            attributes: [{ _: 'documentAttributeFilename', fileName: 'a.bin' }],
          },
          randomId: Long.fromNumber(99_005),
          message: 'multi',
        },
        {
          _: 'inputSingleMedia',
          media: {
            _: 'inputMediaUploadedDocument',
            file: { _: 'inputFile', id: Long.fromNumber(503), parts: 1, name: 'b.bin', md5Checksum: '' },
            mimeType: 'application/octet-stream',
            attributes: [{ _: 'documentAttributeFilename', fileName: 'b.bin' }],
          },
          randomId: Long.fromNumber(99_006),
          message: '',
        },
      ],
    }
    await expect(multiRpc.sendMultiMedia(multiReq)).rejects.toThrow('local multi publish failed')
    expect(h.sendCalls).toHaveLength(2)

    const multiRetry = await h.makeRpc('device-a').sendMultiMedia(multiReq) as tl.RawUpdates
    expect(h.sendCalls).toHaveLength(2)
    expect(multiRetry.updates.filter((u) => u._ === 'updateMessageID')).toHaveLength(2)
  })

  it('isolates randomId caches across different devices sharing one SessionIndex', async () => {
    const h = await createHarness()
    const peer = channelPeer(group.id)
    const sharedRandomId = Long.fromNumber(99_007)
    const deviceA = h.makeRpc('device-a')
    const deviceB = h.makeRpc('device-b')

    await deviceA.sendMessage({ _: 'messages.sendMessage', peer, message: 'from A', randomId: sharedRandomId })
    await deviceB.sendMessage({ _: 'messages.sendMessage', peer, message: 'from B', randomId: sharedRandomId })

    expect(h.sendCalls).toHaveLength(2)
  })
})
