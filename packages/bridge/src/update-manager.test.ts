import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import type { ServerConnection } from '@mtproto-relay/mtproto'
import { DialogRpc, SessionIndex } from './rpc/index.js'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import type { IMConversation, IMMessage, IMPlatform, IMRequest, PlatformSession } from './platform.js'
import { UpdateManager, type UpdateManagerOptions } from './update-manager.js'
import { BlockedPeerStore, type BlockedContentMode } from './blocked-peers.js'
import { customReactionDocumentId, ReactionRpc } from './reaction-rpc.js'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { requestInboxConversation, requestInboxMessage } from './request-inbox.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import { peerTlSeed, stableId } from './util/ids.js'
import { updateToJson } from './util/json.js'

const platformsFor = (id: string, target: IMPlatform) => ({
  get: (key: string) => key === id ? target : undefined,
  require: (key: string) => { if (key !== id) throw new Error(`missing platform ${key}`); return target },
})

const session: PlatformSession = {
  platformSessionId: 'updates-session', platformId: 'updates-platform', userId: 'self',
  credentials: {}, metadata: { firstName: 'Current', phone: 'qq-uin-must-not-project' },
  virtualPhone: '888123456789012',
}

function peerTlId(peerId: string): number {
  return stableId(peerTlSeed(session.platformSessionId, peerId))
}

const platform: IMPlatform = {
  capabilities: {
    history: false,
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
    conversations: { groups: true, channels: true, subchannels: true },
  },
  async subscribe() { return () => {} },
  async sendMessage() { throw new Error('unused') },
  async getUser(_session, id) {
    return {
      id, firstName: `User ${id}`,
      avatar: { id: `avatar-${id}`, kind: 'image' as const, locator: { userId: id } },
    }
  },
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createHarness(
  updateDeliveryRetention?: number,
  targetPlatform: IMPlatform = platform,
  projectSticker?: UpdateManagerOptions['projectSticker'],
  deliveredConnections = 1,
  blockedMode?: BlockedContentMode,
  registerReactions?: UpdateManagerOptions['registerReactions'],
  registerCustomEmoji?: UpdateManagerOptions['registerCustomEmoji'],
) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  await ctx.database.create('mtproto_auth_binding', {
    authKeyId: '0011223344556677', platformId: session.platformId, platformSessionId: session.platformSessionId,
  })
  await ctx.database.create('mtproto_auth_binding', {
    authKeyId: '8899aabbccddeeff', platformId: session.platformId, platformSessionId: 'other-session',
  })
  const sent: Array<{
    authKeyId: Uint8Array
    update: tl.TypeUpdates
    excludeConnection?: ServerConnection
  }> = []
  const messageProjection = new MessageProjectionPipeline(ctx)
  // Share the update store with the test so cases can plant deliveries that no
  // publisher of this process owns, the way a restart leaves them behind.
  const updateStore = new MemoryUpdateStoreBackend({ retention: updateDeliveryRetention })
  const store = new MessageStore(ctx.database, updateDeliveryRetention, updateStore)
  const blockedPeers = blockedMode ? new BlockedPeerStore(ctx.database, blockedMode) : undefined
  const manager = new UpdateManager({
    database: ctx.database,
    platforms: platformsFor(session.platformId, targetPlatform),
    store,
    updateStore,
    sendUpdate: (authKeyId, update, excludeConnection) => {
      sent.push({ authKeyId, update, excludeConnection })
      return deliveredConnections
    },
    dcId: 1,
    projectSticker,
    blockedPeers,
    registerReactions,
    messageProjection,
    registerCustomEmoji,
  })
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  return { ctx, store, manager, sent, blockedPeers, messageProjection, updateStore }
}

function roundTrip<T>(object: T): T {
  const bytes = TlBinaryWriter.serializeObject(__tlWriterMap, object as tl.TlObject)
  return new TlBinaryReader(__tlReaderMap, bytes).object() as T
}

function channelDifferenceRequest(
  channelId: number,
  pts: number,
  limit = 100,
): tl.updates.RawGetChannelDifferenceRequest {
  return {
    _: 'updates.getChannelDifference',
    channel: { _: 'inputChannel', channelId, accessHash: Long.ZERO },
    filter: { _: 'channelMessagesFilterEmpty' },
    pts,
    limit,
  }
}

/** 客户端落后太多时 `DialogRpc.channelDifferenceTooLong` 应当给出的形状。 */
function makeTooLongResponse(channelId: number, latestPts: number): tl.updates.RawChannelDifferenceTooLong {
  return {
    _: 'updates.channelDifferenceTooLong',
    final: true,
    dialog: {
      _: 'dialog',
      peer: { _: 'peerChannel', channelId },
      topMessage: 7,
      readInboxMaxId: 7,
      readOutboxMaxId: 7,
      unreadCount: 0,
      unreadMentionsCount: 0,
      unreadReactionsCount: 0,
      unreadPollVotesCount: 0,
      notifySettings: { _: 'peerNotifySettings' },
      pts: latestPts,
    },
    messages: [],
    chats: [],
    users: [],
  }
}

describe('UpdateManager', () => {
  it('hydrates only referenced users when broadcasting to several devices', async () => {
    const { ctx, store, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: 'aabbccddeeff0011', platformId: session.platformId, platformSessionId: session.platformSessionId,
    })
    await store.upsertUsers(session, Array.from({ length: 1000 }, (_, i) => ({ id: 'unrelated-' + i, firstName: 'Unrelated' })))
    const bob = await store.upsertUser(session, { id: 'bob', firstName: 'Bob' })
    const carol = await store.upsertUser(session, { id: 'carol', firstName: 'Carol' })
    const conversation: IMConversation = { id: 'bounded-users', kind: 'group', title: 'Bounded' }
    const message: IMMessage = {
      id: 'bounded', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      content: { parts: [{ type: 'text', text: '@Bob', entities: [{ type: 'mention', offset: 0, length: 4, userId: 'bob' }] }] },
    }
    const result = await store.ingest(session, conversation, message)
    // Middleware may introduce a reference not present in the original event.
    ctx.on('bridge/message/project', async (input, next) => {
      input.draft.source = { ...input.draft.source, content: { parts: [{ type: 'text', text: '@Bob @Carol', entities: [
        { type: 'mention', offset: 0, length: 4, userId: 'bob' },
        { type: 'mention', offset: 5, length: 6, userId: 'carol' },
      ] }] } }
      return next()
    })
    const scan = vi.spyOn(store, 'listUsers').mockRejectedValue(new Error('full user scan'))
    const read = vi.spyOn(store, 'readUsers')
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    expect(scan).not.toHaveBeenCalled()
    // bob 由 _hydrateMentionUsers 预先解析，fallback 只需补投影中间件引入的 carol。
    expect(read).toHaveBeenCalledWith(session.platformId, ['carol'])
    expect(sent).toHaveLength(2)
    for (const push of sent) expect(push.update).toMatchObject({ updates: [{ message: { entities: [
      { _: 'messageEntityMentionName', userId: bob.id }, { _: 'messageEntityMentionName', userId: carol.id },
    ] } }] })
    expect(sent[0].update).toEqual(sent[1].update)
  })

  it('only requests immediate channel pagination while another durable page is available', async () => {
    const { store, updateStore, manager } = await createHarness()
    const channelId = 1234
    const request = {
      _: 'updates.getChannelDifference' as const,
      channel: { _: 'inputChannel' as const, channelId, accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' as const }, pts: 1, limit: 1,
    }
    expect(roundTrip(await manager.getChannelDifference(session.platformSessionId, request)))
      .toMatchObject({ _: 'updates.channelDifferenceEmpty', final: true, timeout: 30, pts: 1 })
    for (let i = 0; i < 3; i++) {
      const key = 'pagination-' + i
      const delivery = await store.prepareUpdateDelivery(key, session.platformSessionId, 1, 100 + i, channelId)
      if (i < 2) await updateStore.setPayload(key, { _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq })
    }
    expect(await manager.getChannelDifference(session.platformSessionId, request))
      .toMatchObject({ final: false, pts: 2 })
    expect(roundTrip(await manager.getChannelDifference(session.platformSessionId, { ...request, pts: 2 })))
      .toMatchObject({ final: true, pts: 3, timeout: 1 })
    expect(roundTrip(await manager.getChannelDifference(session.platformSessionId, { ...request, pts: 3 })))
      .toMatchObject({ final: true, pts: 3, timeout: 1 })
    const pending = await updateStore.get('pagination-2')
    await updateStore.setPayload('pagination-2', { _: 'updates', updates: [], users: [], chats: [], date: pending!.date, seq: pending!.seq })
    expect(await manager.getChannelDifference(session.platformSessionId, { ...request, pts: 3 }))
      .toMatchObject({ final: true, pts: 4, timeout: 30 })
  })

  it('asks the client to reset a channel whose updates fell out of the retained window', async () => {
    // 每个频道只保留两条 delivery：更旧的更新被清理后，客户端手上的 pts 已经补不上连续的一段。
    const { store, updateStore, manager } = await createHarness(2)
    const channelId = 4321
    for (let index = 0; index < 4; index++) {
      const key = `retained-${index}`
      const delivery = await store.prepareUpdateDelivery(key, session.platformSessionId, 1, 100 + index, channelId)
      await updateStore.setPayload(key, {
        _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq,
      })
    }
    const buildTooLong = vi.fn(async (requestedChannel: number, latestPts: number) =>
      makeTooLongResponse(requestedChannel, latestPts))

    const result = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 1),
      buildTooLong,
    )

    expect(result._).toBe('updates.channelDifferenceTooLong')
    expect(buildTooLong).toHaveBeenCalledWith(channelId, 5)
  })

  it('keeps a channel cursor in place when a reset is needed but the dialog cannot be built', async () => {
    const { store, updateStore, manager } = await createHarness(2)
    const channelId = 4326
    for (let index = 0; index < 4; index++) {
      const key = `no-reset-${index}`
      const delivery = await store.prepareUpdateDelivery(key, session.platformSessionId, 1, 100 + index, channelId)
      await updateStore.setPayload(key, {
        _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq,
      })
    }
    const buildTooLong = vi.fn(async () => undefined)

    const result = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 1),
      buildTooLong,
    )

    // 不能返回 state.pts（5）：客户端会直接把本地频道 pts 跳到 5，静默跳过中间这段消息。
    expect(result).toMatchObject({
      _: 'updates.channelDifferenceEmpty', final: true, pts: 1, timeout: 1,
    })
  })

  it('keeps streaming a contiguous window instead of asking for a reset', async () => {
    const { store, updateStore, manager } = await createHarness()
    const channelId = 4322
    for (let index = 0; index < 3; index++) {
      const key = `contiguous-${index}`
      const delivery = await store.prepareUpdateDelivery(key, session.platformSessionId, 1, 100 + index, channelId)
      await updateStore.setPayload(key, {
        _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq,
      })
    }
    const buildTooLong = vi.fn(async (requestedChannel: number, latestPts: number) =>
      makeTooLongResponse(requestedChannel, latestPts))

    const result = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 1),
      buildTooLong,
    )

    expect(result).toMatchObject({ _: 'updates.channelDifference', final: true, pts: 4 })
    expect(buildTooLong).not.toHaveBeenCalled()
  })

  it('asks for a reset once the backlog exceeds one catch-up window', async () => {
    const { store, updateStore, manager } = await createHarness()
    const channelId = 4323
    const delivery = await store.prepareUpdateDelivery(
      'backlog', session.platformSessionId, 1_002, 100, channelId,
    )
    await updateStore.setPayload('backlog', {
      _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq,
    })
    const buildTooLong = vi.fn(async (requestedChannel: number, latestPts: number) =>
      makeTooLongResponse(requestedChannel, latestPts))

    const result = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 1),
      buildTooLong,
    )

    // 连续可补，但逐页灌 1000+ 条会让客户端长时间「加载中」，并反复把视图拉到底部。
    expect(result._).toBe('updates.channelDifferenceTooLong')
    expect(buildTooLong).toHaveBeenCalledWith(channelId, 1_003)
  })

  it('asks for a reset when the client pts is newer than the relay journal', async () => {
    const { store, updateStore, manager } = await createHarness()
    const channelId = 4324
    const delivery = await store.prepareUpdateDelivery(
      'client-ahead', session.platformSessionId, 1, 100, channelId,
    )
    await updateStore.setPayload('client-ahead', {
      _: 'updates', updates: [], users: [], chats: [], date: delivery.date, seq: delivery.seq,
    })
    const buildTooLong = vi.fn(async (requestedChannel: number, latestPts: number) =>
      makeTooLongResponse(requestedChannel, latestPts))

    const result = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 5),
      buildTooLong,
    )

    expect(result._).toBe('updates.channelDifferenceTooLong')
    expect(buildTooLong).toHaveBeenCalledWith(channelId, 2)
  })

  it('routes live messages through the shared Cordis projection waterfall', async () => {
    const { ctx, store, manager, sent } = await createHarness()
    const middleware = vi.fn(async (input, next) => {
      expect(input.mode).toBe('update')
      input.draft.source = {
        ...input.draft.source,
        content: { parts: [{ type: 'text', text: 'projected live message' }] },
      }
      return next()
    })
    ctx.on('bridge/message/project', middleware)
    const conversation: IMConversation = { id: 'live-projection', kind: 'group', title: 'Projection' }
    const message: IMMessage = {
      id: 'live-projection-message', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      content: { parts: [{ type: 'text', text: 'original' }] },
    }
    const result = await store.ingest(session, conversation, message)

    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    expect(middleware).toHaveBeenCalledOnce()
    // Features addressing virtual peers by stored message receive its row.
    expect(middleware.mock.calls[0]![0]).toMatchObject({ storedMessageId: result.message.id })
    await expect(store.readMessageByRowId(session.platformSessionId, result.message.id))
      .resolves.toMatchObject({ id: message.id, conversationId: conversation.id })
    await expect(store.readMessageByRowId('other-session', result.message.id)).resolves.toBeUndefined()
    await expect(store.readMessageByRowId(session.platformSessionId, 0)).resolves.toBeUndefined()
    expect(sent[0].update).toMatchObject({
      updates: [{ message: { _: 'message', message: 'projected live message' } }],
    })
  })

  it('publishes a live message that was already persisted by a concurrent history read', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'history-live-race', kind: 'group', title: 'History/live race' }
    const message: IMMessage = {
      id: 'history-live-race-message', conversationId: conversation.id, senderId: 'alice', timestamp: 101,
      content: { parts: [{ type: 'text', text: 'arrived while history was loading' }] },
    }

    await store.ingest(session, conversation, message, { allocation: 'history' })
    const liveResult = await store.ingest(session, conversation, message)
    expect(liveResult).toMatchObject({ created: false, changed: false })

    await manager.publish(session, { event: { type: 'message', conversation, message }, result: liveResult })

    expect(sent).toHaveLength(1)
    expect(sent[0].update).toMatchObject({
      _: 'updates', updates: [{ _: 'updateNewChannelMessage', message: { message: 'arrived while history was loading' } }],
    })
  })

  it('does not publish transient platform voice control events as Telegram messages', async () => {
    const { manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'caller', kind: 'direct', title: 'Caller' }

    await manager.publish(session, { event: {
      type: 'voice-call', callRef: 'opaque-source-ref', signal: 'incoming', media: 'voice',
      conversation, timestamp: 1,
    } })

    expect(sent).toEqual([])
  })

  it('forces one unchanged request recovery edit while deduplicating later retries', async () => {
    const { store, manager, sent } = await createHarness()
    const pending: IMRequest = {
      id: 'request-recovery', kind: 'friend', state: 'pending', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    }
    await store.ingestRequest(session, pending)
    const terminal = await store.ingestRequest(session, { ...pending, state: 'accepted' })
    const replay = await store.ingestRequest(session, terminal.request)
    const event = {
      type: 'message-edit' as const,
      eventId: 'bridge-request:request-recovery:terminal',
      conversation: requestInboxConversation(),
      message: requestInboxMessage(terminal.request),
    }

    await manager.publish(session, { event, result: replay.message })
    expect(sent).toEqual([])
    await manager.publish(session, { event, result: replay.message }, { forceDelivery: true })
    await manager.publish(session, { event, result: replay.message }, { forceDelivery: true })

    expect(sent).toHaveLength(1)
  })

  it('gives a paginated channel dialog the durable pts baseline for its next live update', async () => {
    const upperConversation: IMConversation = { id: 'upper-group', kind: 'group', title: 'Upper Group' }
    const lowerConversation: IMConversation = { id: 'lower-group', kind: 'group', title: 'Lower Group' }
    const upperMessage: IMMessage = {
      id: 'upper-message', conversationId: upperConversation.id, senderId: 'alice', timestamp: 200,
      content: { parts: [{ type: 'text', text: 'upper' }] },
    }
    let lowerMessage: IMMessage = {
      id: 'lower-first', conversationId: lowerConversation.id, senderId: 'bob', timestamp: 100,
      content: { parts: [{ type: 'text', text: 'lower first' }] },
    }
    const paginatedPlatform: IMPlatform = {
      ...platform,
      capabilities: { ...platform.capabilities, history: true },
      async getDialogs(_session, query) {
        const dialogs = [
          { conversation: upperConversation, unreadCount: 0, lastMessage: upperMessage },
          { conversation: lowerConversation, unreadCount: 1, lastMessage: lowerMessage },
        ]
        const start = query.afterId
          ? Math.max(0, dialogs.findIndex((dialog) => dialog.conversation.id === query.afterId) + 1)
          : 0
        const limit = query.limit ?? 100
        return {
          dialogs: dialogs.slice(start, start + limit), total: dialogs.length,
          nextCursor: start + limit < dialogs.length ? String(start + limit) : undefined,
        }
      },
      async getHistory(_session, conversation) {
        return { messages: conversation.id === upperConversation.id ? [upperMessage] : [lowerMessage] }
      },
    }
    const { store, manager, sent } = await createHarness(undefined, paginatedPlatform)
    for (const [id, text, timestamp] of [
      ['lower-first', 'lower first', 100],
      ['lower-second', 'lower second', 101],
    ] as const) {
      lowerMessage = {
        id, conversationId: lowerConversation.id, senderId: 'bob', timestamp,
        content: { parts: [{ type: 'text', text }] },
      }
      const result = await store.ingest(session, lowerConversation, lowerMessage)
      await manager.publish(session, { event: { type: 'message', conversation: lowerConversation, message: lowerMessage }, result })
    }

    const rpc = new DialogRpc(paginatedPlatform, session, store)
    const firstPage = await rpc.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 1, hash: Long.ZERO,
    }) as tl.messages.RawDialogsSlice
    const upperChannelId = peerTlId(upperConversation.id)
    const lowerChannelId = peerTlId(lowerConversation.id)
    expect(firstPage.dialogs).toMatchObject([{ peer: { _: 'peerChannel', channelId: upperChannelId } }])

    const secondPage = await rpc.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerChannel', channelId: upperChannelId, accessHash: Long.ONE },
      limit: 1, hash: Long.ZERO,
    }) as tl.messages.RawDialogsSlice
    const lowerDialog = secondPage.dialogs[0] as tl.RawDialog
    expect(lowerDialog).toMatchObject({
      peer: { _: 'peerChannel', channelId: lowerChannelId },
      pts: 3,
    })
    expect(roundTrip(secondPage)).toMatchObject({ dialogs: [{ pts: 3 }] })

    const full = await rpc.getFullChannel({
      _: 'channels.getFullChannel',
      channel: { _: 'inputChannel', channelId: lowerChannelId, accessHash: Long.ONE },
    })
    expect(full.fullChat).toMatchObject({ _: 'channelFull', pts: lowerDialog.pts })

    lowerMessage = {
      id: 'lower-third', conversationId: lowerConversation.id, senderId: 'bob', timestamp: 102,
      content: { parts: [{ type: 'text', text: 'lower third' }] },
    }
    const result = await store.ingest(session, lowerConversation, lowerMessage)
    await manager.publish(session, { event: { type: 'message', conversation: lowerConversation, message: lowerMessage }, result })
    const nextUpdate = (sent.at(-1)!.update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect(nextUpdate).toMatchObject({ _: 'updateNewChannelMessage', pts: lowerDialog.pts! + 1, ptsCount: 1 })
  })

  it('registers live custom reactions with the same document ID used by history RPCs', async () => {
    let reactionRpc!: ReactionRpc
    const harness = await createHarness(
      undefined, platform, undefined, 1, undefined,
      (_session, message) => reactionRpc.registerContext(message.conversationId, message.reactionContext),
    )
    reactionRpc = new ReactionRpc({
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: true, actorList: false, maxSelected: 20 },
      },
    }, session, harness.ctx.database)
    const conversation: IMConversation = { id: 'custom-reaction-group', kind: 'group', title: 'Custom' }
    const definition = {
      key: 'custom:wave',
      presentation: {
        type: 'custom' as const, alt: '👋',
        resource: {
          version: 7, format: 'static' as const, mimeType: 'image/webp' as const,
          width: 100, height: 100, size: 4,
        },
      },
    }
    const message: IMMessage = {
      id: 'custom-message', conversationId: conversation.id, senderId: 'alice', timestamp: 200,
      content: { parts: [{ type: 'text', text: 'custom reaction' }] },
      reactionContext: {
        available: [definition],
        reactions: [{ key: definition.key, count: 1 }],
        maxSelected: 20,
      },
    }
    const result = await harness.store.ingest(session, conversation, message)

    await harness.manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const pushed = ((harness.sent[0]!.update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage)
      .message as tl.RawMessage
    const pushedReaction = pushed.reactions!.results[0]!.reaction
    const historyReaction = reactionRpc.toTlReaction(conversation.id, definition)
    expect(pushedReaction).toEqual(historyReaction)
    if (pushedReaction._ !== 'reactionCustomEmoji') throw new Error('expected custom reaction')
    expect(reactionRpc.getCustomEmojiDocuments([pushedReaction.documentId])).toHaveLength(1)
  })

  it('hydrates every referenced user before channels.getMessages projection', async () => {
    const conversation: IMConversation = { id: 'reaction-users-group', kind: 'group', title: 'Reaction Users' }
    const message: IMMessage = {
      id: 'reaction-users-message', conversationId: conversation.id, senderId: 'alice', timestamp: 300,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [{
        type: 'text', text: '@Bob hello',
        entities: [{ type: 'mention', offset: 0, length: 4, userId: 'bob' }],
      }] },
      reactionContext: {
        available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
        reactions: [{ key: 'like', count: 1, recentActors: [{ userId: 'carol' }] }],
        maxSelected: 20,
      },
    }
    const targetPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        history: true,
        conversations: { groups: true, channels: true, subchannels: false },
        reactions: { read: true, write: false, events: true, actorList: true, maxSelected: 20 },
      },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: message }] } },
      async getHistory() { return { messages: [message] } },
    }
    const harness = await createHarness(undefined, targetPlatform)
    const ingested = await harness.store.ingest(session, conversation, message)
    const reactions = new ReactionRpc(targetPlatform, session, harness.ctx.database)
    const rpc = new DialogRpc(targetPlatform, session, harness.store, {
        dcId: 1,
        reactions: reactions,
      })

    const response = await rpc.getChannelMessages({
      _: 'channels.getMessages',
      channel: { _: 'inputChannel', channelId: peerTlId(conversation.id), accessHash: Long.ONE },
      id: [{ _: 'inputMessageID', id: ingested.projection[0]!.tlMessageId }],
    }) as tl.messages.RawChannelMessages

    expect(response.messages).toMatchObject([{ _: 'message', message: '@Bob hello' }])
    expect(response.users.filter((user): user is tl.RawUser => user._ === 'user').map((user) => user.firstName))
      .toEqual(expect.arrayContaining(['Alice', 'User bob', 'User carol', 'User self']))
    expect(() => roundTrip(response)).not.toThrow()
  })

  it('deletes cached blocked content and suppresses later live messages from that user', async () => {
    const harness = await createHarness(undefined, platform, undefined, 1, 'hide-user')
    const conversation: IMConversation = { id: 'blocked-group', kind: 'group', title: 'Blocked Group' }
    const first: IMMessage = {
      id: 'blocked-first', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_000,
      content: { parts: [{ type: 'text', text: 'hide me' }] },
    }
    await harness.store.ingest(session, conversation, first)
    const reacted: IMMessage = {
      id: 'visible-reaction', conversationId: conversation.id, senderId: 'bob', timestamp: 1_800_000_001,
      content: { parts: [{ type: 'text', text: 'keep me' }] },
      reactionContext: {
        available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
        reactions: [{
          key: 'like', count: 2,
          recentActors: [{ userId: 'alice' }, { userId: 'bob' }],
        }],
        maxSelected: 1,
      },
    }
    const reactedResult = await harness.store.ingest(session, conversation, reacted)
    const alice = await harness.store.getUser(session.platformId, 'alice')
    await harness.blockedPeers!.block(session.platformSessionId, 'alice')

    const listScan = vi.spyOn(harness.store, 'listProjectedMessages')
    await harness.manager.publishPeerBlocked(session, alice!.id, true, new Date(1_800_000_000_000))
    expect(listScan).not.toHaveBeenCalled()
    expect(harness.sent).toHaveLength(2)
    expect(harness.sent.map(({ update }) => (update as tl.RawUpdates).updates[0])).toMatchObject([
      { _: 'updatePeerBlocked', blocked: true, peerId: { _: 'peerUser', userId: alice!.id } },
      { _: 'updateDeleteChannelMessages', messages: expect.any(Array) },
    ])
    expect((harness.sent[1]!.update as tl.RawUpdates).updates).toContainEqual(expect.objectContaining({
      _: 'updateMessageReactions',
      msgId: reactedResult.projection[0]!.tlMessageId,
      reactions: expect.objectContaining({
        results: [expect.objectContaining({ count: 1 })],
      }),
    }))

    const second: IMMessage = {
      ...first, id: 'blocked-second', timestamp: first.timestamp + 1,
      content: { parts: [{ type: 'text', text: 'do not push me' }] },
    }
    const result = await harness.store.ingest(session, conversation, second)
    await harness.manager.publish(session, { event: { type: 'message', conversation, message: second }, result })
    expect(harness.sent).toHaveLength(2)
  })

  it('pushes draft updates only to other auth keys of the same bridge account', async () => {
    const { ctx, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687',
      platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })

    await manager.publishDraft(session, {
      _: 'updateDraftMessage',
      peer: { _: 'peerUser', userId: 42 },
      draft: { _: 'draftMessage', message: 'local draft', date: 1_800_000_000 },
    }, '0011223344556677')

    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0]!.authKeyId).toString('hex')).toBe('1021324354657687')
    expect(roundTrip(sent[0]!.update)).toMatchObject({
      _: 'updates',
      updates: [{
        _: 'updateDraftMessage', peer: { _: 'peerUser', userId: 42 },
        draft: { _: 'draftMessage', message: 'local draft' },
      }],
    })
  })

  it('fans folder changes out to the other auth keys of the same bridge account', async () => {
    const { ctx, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687',
      platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })

    await manager.publishAccountUpdates(session, [{
      _: 'updateDialogFilterOrder', order: [2, 0],
    }], '0011223344556677')

    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0]!.authKeyId).toString('hex')).toBe('1021324354657687')
    expect(roundTrip(sent[0]!.update)).toMatchObject({
      _: 'updates', updates: [{ _: 'updateDialogFilterOrder', order: [2, 0] }],
    })
  })

  it('replays an in-memory phone snapshot only to its reconnecting authorized binding', async () => {
    const { ctx, manager, sent, updateStore } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687', platformId: session.platformId, platformSessionId: session.platformSessionId,
    })
    const update: tl.RawUpdatePhoneCall = {
      _: 'updatePhoneCall', phoneCall: {
        _: 'phoneCallRequested', id: Long.ONE, accessHash: Long.fromInt(2), date: 1,
        adminId: 1, participantId: 2, gAHash: Uint8Array.of(1), protocol: {
          _: 'phoneCallProtocol', udpP2p: false, udpReflector: false, minLayer: 100, maxLayer: 100, libraryVersions: [],
        },
      },
    }

    expect(await manager.replayPhoneCall(session, update, '1021324354657687')).toBe(1)
    expect(await manager.replayPhoneCall(session, update, '8899aabbccddeeff')).toBe(0)

    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0]!.authKeyId).toString('hex')).toBe('1021324354657687')
    expect(roundTrip(sent[0]!.update)).toMatchObject({ _: 'updateShort', update })
    expect(await manager.publishPhoneCall(session, update, '0011223344556677')).toBe(1)
    expect(sent).toHaveLength(2)
    expect(await updateStore.getPending(session.platformSessionId)).toEqual([])
  })

  it('advances persisted state and targets only auth keys bound to the source platform session', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = {
      id: 'group', kind: 'group', title: 'Group',
      avatar: { id: 'avatar-group', kind: 'image', locator: { conversationId: 'group' } },
    }
    const message: IMMessage = {
      id: 'incoming', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_000,
      sender: {
        id: 'alice',
        firstName: 'Profile Name',
        avatar: { id: 'avatar-alias', kind: 'image', locator: { userId: 'alice' } },
      },
      senderTitle: 'Group Alias',
      content: { parts: [{ type: 'text', text: 'pushed' }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0].authKeyId).toString('hex')).toBe('0011223344556677')
    expect(sent[0].update).toMatchObject({
      _: 'updates', seq: 1,
      updates: [{
        _: 'updateNewChannelMessage', pts: 2, ptsCount: 1,
        message: { message: 'pushed', fromRank: 'Group Alias' },
      }],
      chats: [{
        _: 'channel', title: 'Group', megagroup: true, accessHash: Long.ONE,
        defaultBannedRights: { _: 'chatBannedRights', untilDate: 0 },
        photo: { _: 'chatPhoto', dcId: 1 },
      }],
      users: [
        { _: 'user', self: true, accessHash: Long.ONE },
        {
          _: 'user', firstName: 'Profile Name', accessHash: Long.ONE,
          photo: { _: 'userProfilePhoto', dcId: 1 },
        },
      ],
    })
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 1, seq: 1 })
    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    const chat = payload.chats[0] as tl.RawChannel
    expect(chat.defaultBannedRights).toMatchObject({
      _: 'chatBannedRights', untilDate: 0,
      viewMessages: false, sendMessages: false, sendMedia: false,
    })

    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    expect(sent).toHaveLength(1)
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 1, seq: 1 })
  })

  it('keeps the self and premium flags on outgoing live-update users', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'outgoing-group', kind: 'group', title: 'Outgoing Group' }
    const message: IMMessage = {
      id: 'outgoing', conversationId: conversation.id, senderId: session.userId,
      timestamp: 1_800_000_001, outgoing: true,
      content: { parts: [{ type: 'text', text: 'sent by current user' }] },
    }
    const result = await store.ingest(session, conversation, message)

    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    expect(payload.users).toHaveLength(1)
    expect(payload.users[0]).toMatchObject({
      _: 'user', self: true, premium: true, firstName: 'User self', phone: '888123456789012',
    })
    expect((payload.updates[0] as tl.RawUpdateNewChannelMessage).message).toMatchObject({
      fromId: { _: 'peerUser', userId: (payload.users[0] as tl.RawUser).id },
    })
  })

  it('correlates observer-auth-key pushes with the sending client random ID', async () => {
    const { ctx, store, updateStore, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1122334455667788',
      platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })
    const conversation: IMConversation = {
      id: 'parallel-auth-key-send', kind: 'group', title: 'Parallel Auth Key Send',
    }
    const target: IMMessage = {
      id: 'parallel-auth-key-target', conversationId: conversation.id,
      senderId: 'friend', timestamp: 1_800_000_001,
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const replyToMsgId = targetResult.projection[0]!.tlMessageId
    const message: IMMessage = {
      id: 'parallel-auth-key-message', conversationId: conversation.id,
      senderId: session.userId, timestamp: 1_800_000_002, outgoing: true,
      replyToId: target.id,
      content: { parts: [{ type: 'text', text: 'replace the optimistic item' }] },
    }
    const result = await store.ingest(session, conversation, message)
    const randomId = Long.fromNumber(70_001)

    const response = await manager.publish(session, {
      event: { type: 'message', conversation, message }, result,
    }, {
      excludeAuthKeyId: '0011223344556677',
      deliveredViaRpc: true,
      messageRandomIds: [randomId],
      messageReplyToTopId: 1,
    }) as tl.RawUpdates

    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0].authKeyId).toString('hex')).toBe('1122334455667788')
    expect(roundTrip(sent[0].update)).toMatchObject({
      _: 'updates',
      updates: [
        { _: 'updateMessageID', randomId },
        { _: 'updateNewChannelMessage', message: {
          message: 'replace the optimistic item',
          replyTo: { _: 'messageReplyHeader', replyToMsgId, replyToTopId: 1 },
        } },
      ],
    })
    expect(response.updates).toMatchObject([
      { _: 'updateMessageID', randomId },
      { _: 'updateNewChannelMessage', message: {
        replyTo: { _: 'messageReplyHeader', replyToMsgId, replyToTopId: 1 },
      } },
    ])
    const delivery = await updateStore.get(
      `${session.platformSessionId}:message:${result.message.id}`,
    )
    expect(delivery?.payload).toMatchObject({
      updates: [{
        _: 'updateNewChannelMessage',
        message: { replyTo: { _: 'messageReplyHeader', replyToMsgId } },
      }],
    })
    expect((delivery?.payload as any).updates[0].message.replyTo.replyToTopId).toBeUndefined()
    expect((delivery?.payload as any).updates).toHaveLength(1)
  })

  it('returns RPC-delivered replacements while excluding only the requester connection', async () => {
    const { ctx, store, updateStore, manager, sent } = await createHarness(undefined, platform, undefined, 1)
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1122334455667788',
      platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })
    const conversation: IMConversation = { id: 'replacement-room', kind: 'group', title: 'Replacement Room' }
    const original: IMMessage = {
      id: 'original', conversationId: conversation.id, senderId: session.userId,
      timestamp: 1_800_000_010, outgoing: true,
      content: { parts: [{ type: 'text', text: 'before edit' }] },
    }
    const created = await store.ingest(session, conversation, original)
    const deleted = await store.deleteMessages(session, conversation, [original.id])
    const requester = {} as ServerConnection
    const options = {
      excludeAuthKeyId: '0011223344556677', excludeConnection: requester, deliveredViaRpc: true,
    }
    const deletePayload = await manager.publish(session, {
      event: {
        type: 'message-delete', eventId: 'local-edit:original:replacement', conversation,
        messageIds: [original.id], timestamp: original.timestamp + 1,
      },
      result: deleted,
    }, options) as tl.RawUpdates

    const replacement: IMMessage = {
      ...original, id: 'replacement', timestamp: original.timestamp + 1,
      content: { parts: [{ type: 'text', text: 'after edit' }] },
    }
    const replacementResult = await store.ingest(session, conversation, replacement)
    const replacementPayload = await manager.publish(session, {
      event: { type: 'message', conversation, message: replacement },
      result: replacementResult,
    }, options) as tl.RawUpdates

    expect(sent).toHaveLength(4)
    expect(sent.map(({ authKeyId }) => Buffer.from(authKeyId).toString('hex')))
      .toEqual([
        '0011223344556677', '1122334455667788',
        '0011223344556677', '1122334455667788',
      ])
    expect(sent.every(({ excludeConnection }) => excludeConnection === requester)).toBe(true)
    expect(deletePayload.updates).toMatchObject([{
      _: 'updateDeleteChannelMessages', messages: [created.projection[0].tlMessageId], ptsCount: 1,
    }])
    expect(replacementPayload.updates).toMatchObject([{
      _: 'updateNewChannelMessage', ptsCount: 1, message: { message: 'after edit', out: true },
    }])
    expect(replacementPayload.updates[0]).toMatchObject({
      pts: (deletePayload.updates[0] as tl.RawUpdateDeleteChannelMessages).pts + 1,
    })
    expect(sent.slice(0, 2).every(({ update }) => update === deletePayload)).toBe(true)
    expect(sent.slice(2).every(({ update }) => update === replacementPayload)).toBe(true)
    expect(await updateStore.getPending(session.platformSessionId)).toEqual([])
  })


  it('preserves UTF-16 mention offsets after supplementary-plane characters in live updates', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'emoji-mentions', kind: 'group', title: 'Emoji Mentions' }
    // 两个 emoji 各占 2 个 UTF-16 码元：IMTextEntity.offset 按 UTF-16 码元计数，2 emoji + 1 空格 = 5。
    const text = '😀😀 @Bob 加群'
    const message: IMMessage = {
      id: 'emoji-mention-live', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_000,
      content: { parts: [{ type: 'text', text, entities: [
        { type: 'mention', offset: 5, length: 4, userId: 'bob' },
      ] }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    expect((update.message as tl.RawMessage).entities).toEqual([
      { _: 'messageEntityMentionName', offset: 5, length: 4, userId: expect.any(Number) },
    ])
  })

  it('ships mention users inside the update payload so clients can resolve profile links', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'mention-users', kind: 'group', title: 'Mention Users' }
    const message: IMMessage = {
      id: 'mention-user-live', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_004,
      content: { parts: [{ type: 'text', text: 'welcome @Bob', entities: [
        { type: 'mention', offset: 8, length: 4, userId: 'bob' },
      ] }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    const entity = (update.message as tl.RawMessage).entities?.[0]
    const mentionedId = (entity as tl.RawMessageEntityMentionName | undefined)?.userId
    expect(mentionedId).toBeTypeOf('number')
    expect(payload.users.map((user) => user.id)).toContain(mentionedId)
  })

  it('includes clickable URL entities in live updates', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'links', kind: 'group', title: 'Links' }
    const qqGroupUrl = 'https://qm.qq.com/cgi-bin/qm/qr?k=Abc%2BDef%2Fghi%3D%3D&authKey=tok%252Fvalue%253D&noverify=0'
    const text = `入口：${qqGroupUrl}，备用 example.org/docs。`
    const message: IMMessage = {
      id: 'linked-live', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_001,
      content: { parts: [{ type: 'text', text }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    expect(update.message).toMatchObject({
      _: 'message', message: text,
      entities: [
        {
          _: 'messageEntityUrl', offset: text.indexOf(qqGroupUrl), length: qqGroupUrl.length,
        },
        {
          _: 'messageEntityUrl', offset: text.indexOf('example.org'),
          length: 'example.org/docs'.length,
        },
      ],
    })
  })

  it('includes native WebPage previews in live structured-card updates', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'cards', kind: 'group', title: 'Cards' }
    const message: IMMessage = {
      id: 'card-live', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_002,
      content: { parts: [{ type: 'card', card: {
        kind: 'link', source: '示例资讯', title: '实时卡片', description: '实时卡片摘要',
        url: 'https://example.com/live',
      } }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0].update) as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    expect(update.message).toMatchObject({
      _: 'message', message: '分享 · 示例资讯',
      entities: [{
        _: 'messageEntityTextUrl', offset: 0, length: '分享 · 示例资讯'.length,
        url: 'https://example.com/live',
      }],
      media: { _: 'messageMediaWebPage', manual: true, safe: true, webpage: {
        _: 'webPage', url: 'https://example.com/live', displayUrl: 'example.com',
        siteName: '示例资讯', title: '实时卡片', description: '实时卡片摘要',
      } },
    })
  })

  it('publishes a new article as a native rich message', async () => {
    const definition = {
      key: 'custom:live-article',
      presentation: {
        type: 'custom' as const, alt: '😀', resource: {
          version: 1, format: 'static' as const, mimeType: 'image/webp' as const,
          width: 100, height: 100, size: 4,
        },
      },
    }
    let reactions!: ReactionRpc
    const { ctx, store, manager, sent } = await createHarness(
      undefined, platform, undefined, 1, undefined,
      (_session, message) => reactions.registerContext(message.conversationId, message.reactionContext),
    )
    reactions = new ReactionRpc(platform, session, ctx.database)
    const conversation: IMConversation = { id: 'live-rich-article', kind: 'group', title: 'Live Article' }
    const article: IMMessage = {
      id: 'live-rich-article-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_003,
      content: { parts: [
        { type: 'text', text: '@Bob 😀', entities: [
          { type: 'mention', offset: 0, length: 4, userId: 'bob' },
          { type: 'custom-emoji', offset: 5, length: 2, definition },
        ] },
        { type: 'media', media: { id: 'first', kind: 'image', mimeType: 'image/jpeg', locator: null } },
        { type: 'text', text: 'between images' },
        { type: 'media', media: { id: 'second', kind: 'image', mimeType: 'image/jpeg', locator: null } },
      ] },
      reactionContext: { available: [definition], reactions: [], maxSelected: 1 },
    }
    const result = await store.ingest(session, conversation, article)
    await manager.publish(session, { event: { type: 'message', conversation, message: article }, result })

    const payload = roundTrip(sent[0]!.update) as tl.RawUpdates
    const message = (payload.updates[0] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
    expect(message.media).toBeUndefined()
    expect(message.richMessage).toMatchObject({
      _: 'richMessage',
      blocks: [
        { _: 'pageBlockParagraph' },
        { _: 'pageBlockPhoto' },
        { _: 'pageBlockParagraph', text: { _: 'textPlain', text: 'between images' } },
        { _: 'pageBlockPhoto' },
      ],
    })
    const text = (message.richMessage!.blocks[0] as tl.RawPageBlockParagraph).text as tl.RawTextConcat
    expect(text.texts).toEqual(expect.arrayContaining([
      expect.objectContaining({ _: 'textMentionName', userId: expect.any(Number) }),
      expect.objectContaining({ _: 'textCustomEmoji', alt: '😀' }),
    ]))
    const emoji = text.texts.find((item): item is tl.RawTextCustomEmoji => item._ === 'textCustomEmoji')
    expect(reactions.getCustomEmojiDocuments([emoji!.documentId])).toHaveLength(1)
  })

  it('publishes the canonical inline custom emoji document', async () => {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    const definition = {
      key: '1:14', title: 'QQ 微笑',
      presentation: {
        type: 'custom' as const, alt: '🙂',
        resource: {
          version: 7, format: 'static' as const, mimeType: 'image/png' as const,
          width: 128, height: 128, size: bytes.length, locator: { faceId: '14' },
        },
      },
    }
    const emojiPlatform: IMPlatform = {
      ...platform,
      async *downloadReactionResource(
        _session: PlatformSession,
        _resource: import('./platform.js').IMReactionResource,
        options: { offset?: number, limit?: number } = {},
      ) {
        const start = options.offset ?? 0
        yield bytes.subarray(start, start + (options.limit ?? bytes.length))
      },
    }
    let reactions!: ReactionRpc
    const { ctx, store, manager, sent } = await createHarness(
      undefined, emojiPlatform, undefined, 1, undefined, undefined,
      (_session, conversationId, item) => reactions.registerInlineCustomEmoji(conversationId, item),
    )
    reactions = new ReactionRpc(emojiPlatform, session, ctx.database)
    const conversation: IMConversation = { id: 'live-face', kind: 'group', title: 'Live Face' }
    const message: IMMessage = {
      id: 'live-face-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_004,
      content: { parts: [{
        type: 'text', text: '🙂',
        entities: [{ type: 'custom-emoji', offset: 0, length: 2, definition }],
      }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = roundTrip(sent[0]!.update) as tl.RawUpdates
    const published = (payload.updates[0] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
    const entity = published.entities![0] as tl.RawMessageEntityCustomEmoji
    // The update path must share the identity every lookup uses, otherwise the
    // client receives a document id the relay itself cannot answer.
    expect(entity.documentId.toNumber())
      .toBe(customReactionDocumentId(session.platformSessionId, definition))
    expect(reactions.getCustomEmojiDocuments([entity.documentId])).toMatchObject([
      { size: bytes.length, mimeType: 'image/png' },
    ])

    await expect(reactions.getFile(entity.documentId.toNumber(), 0, bytes.length)).resolves.toMatchObject({
      mimeType: 'image/png',
    })
  })

  it('journals forwarded messages and pushes them to a different authorized device', async () => {
    const sourceConversation: IMConversation = { id: 'forward-sync-source', kind: 'group', title: 'Source' }
    const targetConversation: IMConversation = { id: 'forward-sync-target', kind: 'group', title: 'Target' }
    const source: IMMessage = {
      id: 'forward-sync-source-message', conversationId: sourceConversation.id,
      senderId: 'alice', timestamp: 1_800_000_100,
      content: { parts: [{ type: 'text', text: 'forward me' }] },
    }
    const forwardedOutput: IMMessage = {
      ...source, id: 'forward-sync-output', conversationId: targetConversation.id,
      senderId: session.userId, outgoing: true, timestamp: 1_800_000_101,
    }
    const targetPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        messageActions: {
          delete: { own: { supported: true }, others: { supported: true } },
          edit: { mode: 'native' }, forward: { mode: 'native', preservesAuthor: true },
        },
      },
      async forwardMessages(_session, _from, _ids, to) {
        return [{ ...forwardedOutput, conversationId: to.id }]
      },
    }
    const { ctx, store, manager, sent } = await createHarness(undefined, targetPlatform)
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687', platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })
    const sourceProjection = await store.ingest(session, sourceConversation, source)
    await store.upsertConversation(session, targetConversation)
    // Reproduce the production race: QQNT's WebSocket echo is ingested just
    // before the native forward HTTP request resolves, but has not published a
    // durable update yet. The RPC path must force that unchanged row through.
    await store.ingest(session, targetConversation, forwardedOutput)
    const rpc = new DialogRpc(targetPlatform, session, store, {
        dcId: 1,
        onLocalEvent: async (localSession, event, options) => {
        if (event.type !== 'message') return
        const result = await store.ingest(localSession, event.conversation, event.message)
        return manager.publish(localSession, { event, result }, options)
      },
        authKeyId: '0011223344556677',
    }
    )
    const requester = {} as ServerConnection

    const forwarded = await rpc.forwardMessages({
      _: 'messages.forwardMessages',
      fromPeer: {
        _: 'inputPeerChannel', channelId: peerTlId(sourceConversation.id), accessHash: Long.ONE,
      },
      toPeer: {
        _: 'inputPeerChannel', channelId: peerTlId(targetConversation.id), accessHash: Long.ONE,
      },
      id: [sourceProjection.projection[0].tlMessageId], randomId: [Long.fromNumber(701)],
    }, requester) as tl.RawUpdates

    expect(forwarded).toMatchObject({
      _: 'updates', seq: 0,
      updates: [
        { _: 'updateMessageID', randomId: Long.fromNumber(701) },
        { _: 'updateNewChannelMessage', message: { message: 'forward me', out: true } },
      ],
    })
    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0].authKeyId).toString('hex')).toBe('1021324354657687')
    expect(sent[0].excludeConnection).toBeUndefined()
    expect(sent[0].update).toMatchObject({
      _: 'updates', updates: [{
        _: 'updateNewChannelMessage', message: { message: 'forward me', out: true },
      }],
    })
    await expect(manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: {
        _: 'inputChannel', channelId: peerTlId(targetConversation.id), accessHash: Long.ZERO,
      },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })).resolves.toMatchObject({
      _: 'updates.channelDifference', final: true,
      newMessages: [{ message: 'forward me', out: true }],
    })
  })

  it('keeps account and per-channel pts domains independent and replays each channel separately', async () => {
    const { store, manager, sent } = await createHarness()
    const alpha: IMConversation = { id: 'alpha', kind: 'group', title: 'Alpha' }
    const beta: IMConversation = { id: 'beta', kind: 'channel', title: 'Beta' }
    const direct: IMConversation = { id: 'direct-peer', kind: 'direct', title: 'Direct' }
    const publish = async (conversation: IMConversation, id: string, timestamp: number) => {
      const message: IMMessage = {
        id, conversationId: conversation.id, senderId: 'alice', timestamp,
        content: { parts: [{ type: 'text', text: id }] },
      }
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }

    await publish(alpha, 'alpha-1', 10)
    await publish(beta, 'beta-1', 11)
    await publish(alpha, 'alpha-2', 12)
    await publish(direct, 'direct-1', 13)

    expect(sent.map(({ update }) => (update as tl.RawUpdates).updates[0])).toMatchObject([
      { _: 'updateNewChannelMessage', pts: 2 },
      { _: 'updateNewChannelMessage', pts: 2 },
      { _: 'updateNewChannelMessage', pts: 3 },
      { _: 'updateNewMessage', pts: 2 },
    ])
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 2, seq: 4 })
    expect(await store.getChannelUpdateState(session.platformSessionId, peerTlId('alpha')))
      .toMatchObject({ pts: 3 })
    expect(await store.getChannelUpdateState(session.platformSessionId, peerTlId('beta')))
      .toMatchObject({ pts: 2 })

    const alphaDifference = await manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId: peerTlId('alpha'), accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })
    expect(alphaDifference).toMatchObject({
      _: 'updates.channelDifference', final: true, pts: 3,
      newMessages: [{ message: 'alpha-1' }, { message: 'alpha-2' }],
    })
    expect(() => roundTrip(alphaDifference)).not.toThrow()

    const accountDifference = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })
    expect(accountDifference).toMatchObject({
      _: 'updates.difference',
      newMessages: [
        { message: 'direct-1' },
        { message: 'alpha-1' },
        { message: 'beta-1' },
        { message: 'alpha-2' },
      ],
      otherUpdates: [
        { _: 'updateChannelTooLong', channelId: peerTlId('alpha'), pts: 3 },
        { _: 'updateChannelTooLong', channelId: peerTlId('beta'), pts: 2 },
      ],
      state: { pts: 2, seq: 4 },
    })
  })

  it('announces every channel changed since an offline client server-date cursor', async () => {
    const { store, manager } = await createHarness()
    const alpha: IMConversation = { id: 'offline-alpha', kind: 'group', title: 'Offline Alpha' }
    const beta: IMConversation = { id: 'offline-beta', kind: 'group', title: 'Offline Beta' }
    const publish = async (conversation: IMConversation, id: string, timestamp: number) => {
      const message: IMMessage = {
        id, conversationId: conversation.id, senderId: 'alice', timestamp,
        content: { parts: [{ type: 'text', text: id }] },
      }
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }

    const before = await manager.getState(session.platformSessionId)
    await publish(alpha, 'offline-alpha-message', before.date + 1)
    await publish(beta, 'offline-beta-message', before.date + 2)

    const difference = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: before.pts, date: before.date, qts: before.qts,
    })
    expect(difference).toMatchObject({
      _: 'updates.difference',
      // The channel messages ride along so a device without a local dialog can
      // resolve the channel before processing the too-long markers.
      newMessages: [
        { message: 'offline-alpha-message' },
        { message: 'offline-beta-message' },
      ],
      otherUpdates: [
        { _: 'updateChannelTooLong', channelId: peerTlId('offline-alpha'), pts: 2 },
        { _: 'updateChannelTooLong', channelId: peerTlId('offline-beta'), pts: 2 },
      ],
      chats: [
        { _: 'channel', title: 'Offline Alpha' },
        { _: 'channel', title: 'Offline Beta' },
      ],
    })
  })

  it('bounds the channel mirror of a difference whose cursor predates the journal', async () => {
    const { store, updateStore, manager } = await createHarness()
    const channels: IMConversation[] = Array.from({ length: 5 }, (_, index) => ({
      id: `stale-${index}`, kind: 'channel', title: `Stale ${index}`,
    }))
    const publish = async (conversation: IMConversation, id: string, timestamp: number) => {
      const message: IMMessage = {
        id, conversationId: conversation.id, senderId: 'alice', timestamp,
        content: { parts: [{ type: 'text', text: id }] },
      }
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }

    // 300 channel deliveries across 5 channels, all newer than the cursor the
    // client sends: exactly the shape that used to decode the whole journal.
    const before = await manager.getState(session.platformSessionId)
    const perChannel = 60
    let timestamp = before.date + 1
    for (const conversation of channels) {
      for (let index = 0; index < perChannel; index += 1) {
        await publish(conversation, `${conversation.id}-${index}`, timestamp)
        timestamp += 1
      }
    }

    const since = vi.spyOn(updateStore, 'getSince')
    const response = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: before.pts, date: before.date, qts: before.qts,
    })

    // The ride-along is one page, never the journal.
    expect(since).toHaveBeenCalledTimes(1)
    expect(since.mock.calls[0]![2]).toBe(100)
    expect(response._).toBe('updates.difference')
    const difference = response as tl.updates.RawDifference
    const texts = (difference.newMessages as tl.RawMessage[]).map((message) => message.message!)
    expect(texts).toHaveLength(100 + (channels.length - 2))
    // Every announced channel carries a message: a marker for a channel the
    // client never loaded is dropped by Telegram Desktop.
    const mirrored = new Set(texts.map((text) => text.slice(0, text.lastIndexOf('-'))))
    expect([...mirrored].sort()).toEqual(channels.map((conversation) => conversation.id).sort())
    // Every changed channel is still announced, with its newest pts.
    const markers = (difference.otherUpdates as tl.RawUpdateChannelTooLong[])
      .filter((update) => update._ === 'updateChannelTooLong')
    expect(markers.map((update) => String(update.channelId)).sort())
      .toEqual(channels.map((conversation) => String(peerTlId(conversation.id))).sort())
    expect(markers.every((update) => (update.pts ?? 0) > 0)).toBe(true)
  })

  it('does not create a channel pts gap between a reaction update and the next message', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'reaction-pts', kind: 'group', title: 'Reaction Pts' }
    const first: IMMessage = {
      id: 'reaction-target', conversationId: conversation.id, senderId: 'alice', timestamp: 20,
      content: { parts: [{ type: 'text', text: 'target' }] },
    }
    const created = await store.ingest(session, conversation, first)
    await manager.publish(session, { event: { type: 'message', conversation, message: first }, result: created })
    const channelId = peerTlId(conversation.id)
    expect(await store.getChannelUpdateState(session.platformSessionId, channelId)).toMatchObject({ pts: 2 })

    const target = {
      conversationId: conversation.id,
      messageId: first.id,
      targetId: first.id,
    }
    const context = {
      available: [{ key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } }],
      reactions: [{ key: 'like', count: 1, selected: true, selectedOrder: 1 }],
      maxSelected: 1,
    }
    const reacted = await store.setReactions(session, conversation, target, context)
    await manager.publish(session, {
      event: {
        type: 'message-reactions', eventId: 'reaction-pts-update', conversation,
        target, context, timestamp: 21,
      },
      result: reacted,
    })

    expect((sent[1]!.update as tl.RawUpdates).updates).toMatchObject([{ _: 'updateMessageReactions' }])
    expect(await store.getChannelUpdateState(session.platformSessionId, channelId)).toMatchObject({ pts: 2 })

    const second: IMMessage = {
      id: 'after-reaction', conversationId: conversation.id, senderId: 'bob', timestamp: 22,
      content: { parts: [{ type: 'text', text: 'after reaction' }] },
    }
    const next = await store.ingest(session, conversation, second)
    await manager.publish(session, { event: { type: 'message', conversation, message: second }, result: next })

    expect((sent[2]!.update as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateNewChannelMessage', pts: 3, ptsCount: 1,
      message: { message: 'after reaction' },
    }])
    await expect(manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId, accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 2, limit: 100,
    })).resolves.toMatchObject({
      _: 'updates.channelDifference', final: true, pts: 3,
      newMessages: [{ message: 'after reaction' }],
      otherUpdates: [],
    })
  })

  it('pushes complete reaction counts, recent actors, and actor users together', async () => {
    const reactionPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: true, actorList: true, maxSelected: 20 },
      },
    }
    const { store, manager, sent } = await createHarness(undefined, reactionPlatform)
    const conversation: IMConversation = { id: 'reaction-actors', kind: 'group', title: 'Reaction Actors' }
    const message: IMMessage = {
      id: 'reaction-actors-target',
      conversationId: conversation.id,
      senderId: 'alice',
      timestamp: 30,
      content: { parts: [{ type: 'text', text: 'target' }] },
    }
    const created = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result: created })
    const target = {
      conversationId: conversation.id,
      messageId: message.id,
      targetId: message.id,
    }
    const context = {
      available: [{ key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } }],
      reactions: [{
        key: 'like',
        count: 3,
        recentActors: [{ userId: 'self' }, { userId: 'bob' }, { userId: 'carol' }],
      }],
      maxSelected: 20,
    }
    const reacted = await store.setReactions(session, conversation, target, context)

    await manager.publish(session, {
      event: {
        type: 'message-reactions', eventId: 'reaction-actors-update', conversation,
        target, context, timestamp: 31,
      },
      result: reacted,
    })

    const payload = sent[1]!.update as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateMessageReactions
    expect(update.reactions).toMatchObject({
      canSeeList: true,
      results: [{ count: 3 }],
      recentReactions: [
        { my: true, peerId: { _: 'peerUser' } },
        { peerId: { _: 'peerUser' } },
        { peerId: { _: 'peerUser' } },
      ],
    })
    expect(payload.users).toHaveLength(3)
    expect(payload.users).toEqual(expect.arrayContaining([
      expect.objectContaining({
        _: 'user', self: true, firstName: 'User self', phone: '888123456789012', photo: expect.any(Object),
      }),
      expect.objectContaining({ _: 'user', firstName: 'User bob', photo: expect.any(Object) }),
      expect.objectContaining({ _: 'user', firstName: 'User carol', photo: expect.any(Object) }),
    ]))
    expect(new Set(update.reactions.recentReactions!.map((item) => item.peerId._ === 'peerUser'
      ? item.peerId.userId
      : 0))).toEqual(new Set(payload.users.map((user) => user.id)))
    expect(() => roundTrip(payload)).not.toThrow()
  })

  it('projects platform read events into direct and channel inbox updates', async () => {
    const { store, manager, sent } = await createHarness()
    const direct: IMConversation = { id: 'alice', kind: 'direct', title: 'Alice' }
    const group: IMConversation = { id: 'group-read', kind: 'group', title: 'Group Read' }
    const directMessage: IMMessage = {
      id: 'direct-read', conversationId: direct.id, senderId: 'alice', timestamp: 40,
      content: { parts: [{ type: 'text', text: 'direct' }] },
    }
    const groupMessage: IMMessage = {
      id: 'group-read', conversationId: group.id, senderId: 'alice', timestamp: 41,
      content: { parts: [{ type: 'text', text: 'group' }] },
    }
    await store.ingest(session, direct, directMessage)
    await store.ingest(session, group, groupMessage)
    const directResult = await store.markRead(session, direct.id, directMessage.id)
    const groupResult = await store.markRead(session, group.id, groupMessage.id)
    if (!directResult || !groupResult) throw new Error('missing read projections')

    await manager.publish(session, {
      event: { type: 'read', conversationId: direct.id, upToMessageId: directMessage.id },
      result: directResult,
    })
    await manager.publish(session, {
      event: { type: 'read', conversationId: group.id, upToMessageId: groupMessage.id },
      result: groupResult,
    })

    expect(sent.map(({ update }) => (update as tl.RawUpdates).updates[0])).toMatchObject([{
      _: 'updateReadHistoryInbox', peer: { _: 'peerUser' },
      maxId: directResult.tlMessageId, stillUnreadCount: 0, pts: 2, ptsCount: 1,
    }, {
      _: 'updateReadChannelInbox', channelId: peerTlId('group-read'),
      maxId: groupResult.tlMessageId, stillUnreadCount: 0, pts: 2,
    }])
    for (const item of sent) expect(() => roundTrip(item.update)).not.toThrow()
  })

  it('fans a local read update out through every bound auth key except the requesting connection', async () => {
    const { ctx, store, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687',
      platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })
    const conversation: IMConversation = { id: 'read-fanout', kind: 'group', title: 'Read Fanout' }
    const message: IMMessage = {
      id: 'read-fanout-message', conversationId: conversation.id, senderId: 'alice', timestamp: 42,
      content: { parts: [{ type: 'text', text: 'read me everywhere' }] },
    }
    await store.ingest(session, conversation, message)
    const result = await store.markRead(session, conversation.id, message.id)
    if (!result) throw new Error('missing read projection')
    const requester = {} as ServerConnection

    await manager.publish(session, {
      event: { type: 'read', conversationId: conversation.id, upToMessageId: message.id },
      result,
    }, { excludeConnection: requester, deliveredViaRpc: true })

    expect(sent.map(({ authKeyId }) => Buffer.from(authKeyId).toString('hex')).sort()).toEqual([
      '0011223344556677', '1021324354657687',
    ])
    expect(sent.every(({ excludeConnection }) => excludeConnection === requester)).toBe(true)
    expect(sent.map(({ update }) => (update as tl.RawUpdates).updates[0])).toMatchObject([
      { _: 'updateReadChannelInbox', maxId: result.tlMessageId, stillUnreadCount: 0 },
      { _: 'updateReadChannelInbox', maxId: result.tlMessageId, stillUnreadCount: 0 },
    ])
  })

  it('keeps a locally acknowledged read update available for an offline device difference', async () => {
    const { store, manager, sent } = await createHarness(undefined, platform, undefined, 0)
    const conversation: IMConversation = { id: 'offline-read', kind: 'direct', title: 'Offline Read' }
    const message: IMMessage = {
      id: 'offline-read-message', conversationId: conversation.id, senderId: conversation.id, timestamp: 43,
      content: { parts: [{ type: 'text', text: 'catch up later' }] },
    }
    await store.ingest(session, conversation, message)
    const result = await store.markRead(session, conversation.id, message.id)
    if (!result) throw new Error('missing read projection')

    await manager.publish(session, {
      event: { type: 'read', conversationId: conversation.id, upToMessageId: message.id },
      result,
    }, { excludeAuthKeyId: '0011223344556677', deliveredViaRpc: true })

    expect(sent).toEqual([])
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference',
      otherUpdates: [{
        _: 'updateReadHistoryInbox', maxId: result.tlMessageId, stillUnreadCount: 0,
      }],
      state: { pts: 2 },
    })
  })

  it('fans mention acknowledgements out to other devices and retains account difference recovery', async () => {
    const { ctx, manager, sent } = await createHarness()
    await ctx.database.create('mtproto_auth_binding', {
      authKeyId: '1021324354657687', platformId: session.platformId,
      platformSessionId: session.platformSessionId,
    })
    const requester = {} as ServerConnection
    const conversation: IMConversation = { id: 'mention-direct', kind: 'direct', title: 'Mention Direct' }

    await expect(manager.publishMentionRead(
      session, conversation, [31, 17, 31], undefined, requester,
    )).resolves.toEqual({ pts: 3, ptsCount: 2 })

    expect(sent.map(({ authKeyId }) => Buffer.from(authKeyId).toString('hex')).sort()).toEqual([
      '0011223344556677', '1021324354657687',
    ])
    expect(sent.every(({ excludeConnection }) => excludeConnection === requester)).toBe(true)
    expect(sent.map(({ update }) => (update as tl.RawUpdates).updates[0])).toMatchObject([
      { _: 'updateReadMessagesContents', messages: [17, 31], pts: 3, ptsCount: 2 },
      { _: 'updateReadMessagesContents', messages: [17, 31], pts: 3, ptsCount: 2 },
    ])
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference',
      otherUpdates: [{ _: 'updateReadMessagesContents', messages: [17, 31], pts: 3, ptsCount: 2 }],
      state: { pts: 3 },
    })
    expect(() => roundTrip(sent[0].update)).not.toThrow()
  })

  it('does not consume channel pts for mention acknowledgements', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'mention-channel', kind: 'group', title: 'Mention Channel' }
    const channelId = peerTlId(conversation.id)

    await expect(manager.publishMentionRead(
      session, conversation, [44], undefined,
    )).resolves.toEqual({ pts: 1, ptsCount: 0 })
    expect(sent[0].update).toMatchObject({
      _: 'updates',
      updates: [{ _: 'updateChannelReadMessagesContents', channelId, messages: [44] }],
    })
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      // 频道提及已读不推进频道 pts，但仍通过账号级 difference 的 otherUpdates 补发给离线设备。
      _: 'updates.difference',
      newMessages: [],
      otherUpdates: [{ _: 'updateChannelReadMessagesContents', channelId, messages: [44] }],
      state: { pts: 1 },
    })

    const message: IMMessage = {
      id: 'after-mention-read', conversationId: conversation.id, senderId: 'alice', timestamp: 45,
      content: { parts: [{ type: 'text', text: 'after mention read' }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    await expect(manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId, accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })).resolves.toMatchObject({
      _: 'updates.channelDifference', pts: 2,
      newMessages: [{ message: 'after mention read' }],
    })
    expect(() => roundTrip(sent[0].update)).not.toThrow()
  })

  it('emits one update per mixed-media projection without an invalid Telegram album', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'channel', kind: 'channel', title: 'Channel' }
    const message: IMMessage = {
      id: 'album', conversationId: conversation.id, senderId: 'alice', timestamp: 10,
      content: {
        parts: [
          { type: 'text', text: 'caption' },
          { type: 'media', media: { id: 'one', kind: 'image', locator: null } },
          { type: 'media', media: { id: 'two', kind: 'file', name: 'two.bin', locator: null } },
        ],
      },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    const payload = sent[0].update as tl.RawUpdates
    expect(payload.updates).toHaveLength(2)
    expect(payload.updates.map((update) => update._)).toEqual([
      'updateNewChannelMessage', 'updateNewChannelMessage',
    ])
    const messages = payload.updates.map((update) => (update as tl.RawUpdateNewChannelMessage).message as tl.RawMessage)
    expect(messages.map((item) => item.groupedId)).toEqual([undefined, undefined])
    expect(messages.map((item) => item.message)).toEqual(['caption', ''])
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 1, seq: 1 })
  })

  it('projects live stickers through the same Telegram message path as history', async () => {
    const stickerMedia = {
      _: 'messageMediaDocument',
      document: { _: 'documentEmpty', id: 42 as never },
    } as tl.TypeMessageMedia
    const projected: string[] = []
    const { store, manager, sent } = await createHarness(undefined, platform, (_session, sticker) => {
      projected.push(sticker.stickerId)
      return stickerMedia
    })
    const conversation: IMConversation = { id: 'stickers', kind: 'group', title: 'Stickers' }
    const message: IMMessage = {
      id: 'live-sticker', conversationId: conversation.id, senderId: 'alice', timestamp: 20,
      content: { parts: [{ type: 'sticker', sticker: {
        providerId: 'qq', stickerId: 'favorite:wave', format: 'animated', mimeType: 'image/apng',
      } }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect(projected).toEqual(['favorite:wave'])
    expect((update.message as tl.RawMessage).media).toBe(stickerMedia)
    expect((update.message as tl.RawMessage).media?._).toBe('messageMediaDocument')
  })

  it('demotes a companion sticker so the message text stays visible in Telegram', async () => {
    // Telegram clients lay out no caption on a sticker message, and QQ sends a
    // big face (`大表情`) as its own sticker part beside the bubble's text.
    const stickerMedia = {
      _: 'messageMediaDocument',
      document: {
        _: 'document', id: 43 as never, accessHash: 43 as never, fileReference: new Uint8Array(),
        date: 1, mimeType: 'image/apng', size: 128, dcId: 1,
        attributes: [
          { _: 'documentAttributeSticker', alt: '', stickerset: { _: 'inputStickerSetEmpty' } },
          { _: 'documentAttributeImageSize', w: 240, h: 240 },
        ],
      },
    } as tl.TypeMessageMedia
    const { store, manager, sent } = await createHarness(undefined, platform, () => stickerMedia)
    const conversation: IMConversation = { id: 'face-and-text', kind: 'group', title: 'Faces' }
    const message: IMMessage = {
      id: 'face-with-text', conversationId: conversation.id, senderId: 'alice', timestamp: 21,
      content: {
        parts: [
          { type: 'sticker', sticker: {
            providerId: 'qq', stickerId: 'sysface:476', format: 'animated', mimeType: 'image/apng',
          } },
          { type: 'text', text: '挂的啥科室' },
        ],
      },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    const projected = update.message as tl.RawMessage
    expect(projected.message).toBe('挂的啥科室')
    const document = (projected.media as tl.RawMessageMediaDocument).document as tl.RawDocument
    expect(document.id.equals(Long.fromNumber(43))).toBe(false)
    expect(document.attributes.map((attribute) => attribute._)).toEqual([
      'documentAttributeImageSize', 'documentAttributeAnimated', 'documentAttributeFilename',
    ])

    // Static companion sticker demotes to a photo with a distinct ID so cached solo stickers
    // cannot keep the message as a captionless sticker bubble on Telegram Desktop.
    const staticStickerMedia = {
      _: 'messageMediaDocument',
      document: {
        _: 'document', id: Long.fromNumber(44), accessHash: Long.fromNumber(44), fileReference: new Uint8Array(),
        date: 1, mimeType: 'image/jpeg', size: 150_822, dcId: 1,
        attributes: [
          { _: 'documentAttributeSticker', alt: '', stickerset: { _: 'inputStickerSetEmpty' } },
          { _: 'documentAttributeImageSize', w: 960, h: 960 },
        ],
      },
    } as tl.TypeMessageMedia
    const staticHarness = await createHarness(undefined, platform, () => staticStickerMedia)
    const staticMessage: IMMessage = {
      id: 'fav-with-text', conversationId: conversation.id, senderId: 'alice', timestamp: 22,
      content: {
        parts: [
          { type: 'sticker', sticker: {
            providerId: 'qq', stickerId: 'favorite:9b3c', format: 'static', mimeType: 'image/jpeg',
          } },
          { type: 'text', text: '哪里有 qwen3.8-27b 用呢...' },
        ],
      },
    }
    const staticResult = await staticHarness.store.ingest(session, conversation, staticMessage)
    await staticHarness.manager.publish(session, { event: { type: 'message', conversation, message: staticMessage }, result: staticResult })
    const staticProjected = ((staticHarness.sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
    expect(staticProjected.message).toBe('哪里有 qwen3.8-27b 用呢...')
    const photo = (staticProjected.media as tl.RawMessageMediaPhoto).photo as tl.RawPhoto
    expect(photo._).toBe('photo')
    expect(photo.id.equals(Long.fromNumber(44))).toBe(false)
  })

  it('backfills an uncached reply target before publishing the live reply', async () => {
    const conversation: IMConversation = { id: 'reply-group', kind: 'group', title: 'Replies' }
    const target: IMMessage = {
      id: 'opaque-target', conversationId: conversation.id, senderId: 'bob', timestamp: 20,
      content: { parts: [{ type: 'text', text: 'target' }] },
    }
    const getMessage = async (_session: PlatformSession, _conversation: { id: string }, id: string) =>
      id === target.id ? target : null
    const replyPlatform: IMPlatform = { ...platform, getMessage }
    const { store, manager, sent } = await createHarness(undefined, replyPlatform)
    const reply: IMMessage = {
      id: 'live-reply', conversationId: conversation.id, senderId: 'alice', timestamp: 21,
      replyToId: target.id,
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const result = await store.ingest(session, conversation, reply)
    await manager.publish(session, { event: { type: 'message', conversation, message: reply }, result })

    const storedTarget = await store.findProjectedByPlatformId(
      session.platformSessionId, conversation.id, target.id,
    )
    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect(storedTarget).toBeDefined()
    expect((update.message as tl.RawMessage).replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: storedTarget!.parts[0].tlMessageId,
    })
  })

  it('publishes a QQ reply against content instead of a gray tip sharing the target msgSeq', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'qq-shared-sequence', kind: 'group', title: 'QQ Replies' }
    const target: IMMessage = {
      id: 'content-490124', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const grayTip: IMMessage = {
      id: 'gray-tip-490124', conversationId: conversation.id, senderId: 'system', timestamp: 104,
      metadata: { qqMsgSeq: '490124' },
      content: {
        parts: [],
        serviceAction: { type: 'custom', text: 'Alice poked Bob' },
      },
    }
    const reply: IMMessage = {
      id: 'reply-490125', conversationId: conversation.id, senderId: 'bob', timestamp: 105,
      metadata: { qqMsgSeq: '490125', qqReplyToMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const grayTipResult = await store.ingest(session, conversation, grayTip)
    const replyResult = await store.ingest(session, conversation, reply)

    await manager.publish(session, {
      event: { type: 'message', conversation, message: reply }, result: replyResult,
    })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect((update.message as tl.RawMessage).replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: targetResult.projection[0].tlMessageId,
    })
    expect((update.message as tl.RawMessage).replyTo).not.toMatchObject({
      replyToMsgId: grayTipResult.projection[0].tlMessageId,
    })
  })

  it('publishes an exact QQ msgId reply target ahead of conflicting sequence metadata', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'qq-exact-reply', kind: 'group', title: 'QQ Exact Reply' }
    const sequenceTarget: IMMessage = {
      id: 'sequence-target', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'sequence target' }] },
    }
    const exactTarget: IMMessage = {
      id: 'exact-msg-id-target', conversationId: conversation.id, senderId: 'alice', timestamp: 101,
      metadata: { qqMsgSeq: '490123' },
      content: { parts: [{ type: 'text', text: 'exact target' }] },
    }
    const reply: IMMessage = {
      id: 'reply', conversationId: conversation.id, senderId: 'bob', timestamp: 102,
      replyToId: exactTarget.id,
      metadata: { qqMsgSeq: '490125', qqReplyToMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const sequenceResult = await store.ingest(session, conversation, sequenceTarget)
    const exactResult = await store.ingest(session, conversation, exactTarget)
    const replyResult = await store.ingest(session, conversation, reply)

    await manager.publish(session, {
      event: { type: 'message', conversation, message: reply }, result: replyResult,
    })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect((update.message as tl.RawMessage).replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: exactResult.projection[0].tlMessageId,
    })
    expect((update.message as tl.RawMessage).replyTo).not.toMatchObject({
      replyToMsgId: sequenceResult.projection[0].tlMessageId,
    })
  })

  it('publishes a gray-tip reply target as the content message owning the QQ sequence', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'qq-sidecar-reply', kind: 'group', title: 'QQ Sidecar Reply' }
    const target: IMMessage = {
      id: 'content-46513', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '46513' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const grayTip: IMMessage = {
      id: 'poke-46513', conversationId: conversation.id, senderId: 'system', timestamp: 104,
      metadata: { qqMsgSeq: '46513' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const reply: IMMessage = {
      id: 'reply-46514', conversationId: conversation.id, senderId: 'bob', timestamp: 105,
      replyToId: grayTip.id,
      metadata: { qqMsgSeq: '46514', qqReplyToMsgSeq: '46513' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const grayTipResult = await store.ingest(session, conversation, grayTip)
    const replyResult = await store.ingest(session, conversation, reply)

    await manager.publish(session, {
      event: { type: 'message', conversation, message: reply }, result: replyResult,
    })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
    expect((update.message as tl.RawMessage).replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: targetResult.projection[0].tlMessageId,
    })
    expect((update.message as tl.RawMessage).replyTo).not.toMatchObject({
      replyToMsgId: grayTipResult.projection[0].tlMessageId,
    })
  })

  it('sets the Telegram mentioned flag for live self mentions and replies to outgoing messages only', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'muted-group', kind: 'group', title: 'Muted Group' }
    const outgoing: IMMessage = {
      id: 'outgoing-target', conversationId: conversation.id, senderId: session.userId,
      outgoing: true, timestamp: 30,
      content: { parts: [{ type: 'text', text: 'my message' }] },
    }
    const incomingTarget: IMMessage = {
      id: 'incoming-target', conversationId: conversation.id, senderId: 'bob', timestamp: 31,
      content: { parts: [{ type: 'text', text: 'bob message' }] },
    }
    const outgoingResult = await store.ingest(session, conversation, outgoing)
    const outgoingTlId = outgoingResult.projection[0].tlMessageId
    await store.ingest(session, conversation, incomingTarget)

    const cases: Array<{ message: IMMessage, mentioned: boolean }> = [{
      message: {
        id: 'explicit-self-mention', conversationId: conversation.id, senderId: 'alice', timestamp: 32,
        content: { parts: [{
          type: 'text', text: '@Current',
          entities: [{ type: 'mention', offset: 0, length: 8, userId: session.userId }],
        }] },
      },
      mentioned: true,
    }, {
      message: {
        id: 'native-reply-to-self', conversationId: conversation.id, senderId: 'alice', timestamp: 33,
        metadata: { telegramReplyToMessageId: outgoingTlId },
        content: { parts: [{ type: 'text', text: 'native reply' }] },
      },
      mentioned: true,
    }, {
      message: {
        id: 'reply-to-other', conversationId: conversation.id, senderId: 'alice', timestamp: 34,
        replyToId: incomingTarget.id,
        content: { parts: [{ type: 'text', text: 'not for self' }] },
      },
      mentioned: false,
    }, {
      message: {
        id: 'mention-other', conversationId: conversation.id, senderId: 'alice', timestamp: 35,
        content: { parts: [{
          type: 'text', text: '@Bob',
          entities: [{ type: 'mention', offset: 0, length: 4, userId: 'bob' }],
        }] },
      },
      mentioned: false,
    }]

    for (const item of cases) {
      const result = await store.ingest(session, conversation, item.message)
      await manager.publish(session, {
        event: { type: 'message', conversation, message: item.message }, result,
      })
    }

    const liveMessages = sent.map(({ update }) => {
      const pushed = (update as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage
      return roundTrip(pushed.message) as tl.RawMessage
    })
    expect(liveMessages.map((message) => [
      message.message, message.mentioned ?? false, message.mediaUnread ?? false,
    ])).toEqual([
      ['@Current', true, true],
      ['native reply', true, true],
      ['not for self', false, false],
      ['@Bob', false, false],
    ])
    expect(liveMessages[1].replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: outgoingTlId,
    })
  })

  it('does not expose private-chat replies as Telegram unread mentions', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'private-reply', kind: 'direct', title: 'Private Reply' }
    const outgoing: IMMessage = {
      id: 'private-outgoing', conversationId: conversation.id, senderId: session.userId,
      outgoing: true, timestamp: 36,
      content: { parts: [{ type: 'text', text: 'private question' }] },
    }
    const reply: IMMessage = {
      id: 'private-reply', conversationId: conversation.id, senderId: 'alice',
      replyToId: outgoing.id, timestamp: 37,
      content: { parts: [{ type: 'text', text: 'private answer' }] },
    }
    await store.ingest(session, conversation, outgoing)
    const result = await store.ingest(session, conversation, reply)

    await manager.publish(session, {
      event: { type: 'message', conversation, message: reply }, result,
    })

    const update = (sent[0].update as tl.RawUpdates).updates[0] as tl.RawUpdateNewMessage
    const message = roundTrip(update.message) as tl.RawMessage
    expect(message).toMatchObject({
      _: 'message', message: 'private answer',
      mentioned: false, mediaUnread: false,
    })
    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(0)
  })

  it('lists, paginates, acknowledges, and durably clears unread mentions after live delivery', async () => {
    const conversation: IMConversation = { id: 'mention-navigation', kind: 'group', title: 'Mention Navigation' }
    const own: IMMessage = {
      id: 'own', conversationId: conversation.id, senderId: session.userId,
      outgoing: true, timestamp: 40, content: { parts: [{ type: 'text', text: 'question' }] },
    }
    const explicit: IMMessage = {
      id: 'explicit', conversationId: conversation.id, senderId: 'alice', timestamp: 41,
      content: { parts: [{
        type: 'text', text: '@Current answer',
        entities: [{ type: 'mention', offset: 0, length: 8, userId: session.userId }],
      }] },
    }
    const reply: IMMessage = {
      id: 'reply', conversationId: conversation.id, senderId: 'bob', replyToId: own.id,
      timestamp: 42, content: { parts: [{ type: 'text', text: 'reply answer' }] },
    }
    const ordinary: IMMessage = {
      id: 'ordinary', conversationId: conversation.id, senderId: 'carol', timestamp: 43,
      content: { parts: [{ type: 'text', text: 'ordinary newest message' }] },
    }
    const messages = [own, explicit, reply, ordinary]
    const mentionPlatform: IMPlatform = {
      ...platform,
      capabilities: { ...platform.capabilities, history: true },
      async getDialogs() {
        return { dialogs: [{
          conversation, unreadCount: 3, lastMessage: ordinary, readInboxMaxMessage: own,
        }] }
      },
      async getHistory() { return { messages } },
    }
    const { store, manager } = await createHarness(undefined, mentionPlatform)
    await store.ingest(session, conversation, own)
    for (const message of [explicit, reply, ordinary]) {
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }

    const rpc = new DialogRpc(mentionPlatform, session, store)
    const dialogs = await rpc.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    }) as tl.messages.RawDialogs
    expect(dialogs.dialogs[0]).toMatchObject({ unreadCount: 3, unreadMentionsCount: 2 })
    const peer = {
      _: 'inputPeerChannel' as const,
      channelId: peerTlId(conversation.id), accessHash: Long.ONE,
    }
    const request: tl.messages.RawGetUnreadMentionsRequest = {
      _: 'messages.getUnreadMentions', peer,
      offsetId: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0,
    }
    const unread = await rpc.getUnreadMentions(request) as tl.messages.RawMessages
    expect(unread.messages).toMatchObject([
      { _: 'message', message: 'reply answer', mentioned: true },
      { _: 'message', message: '@Current answer', mentioned: true },
    ])
    const newestMentionId = (unread.messages[0] as tl.RawMessage).id
    const older = await rpc.getUnreadMentions({
      ...request, offsetId: newestMentionId, limit: 1,
    }) as tl.messages.RawMessages
    expect(older.messages).toMatchObject([{ message: '@Current answer', mentioned: true }])

    await expect(rpc.readMentions({ _: 'messages.readMentions', peer })).resolves.toMatchObject({
      _: 'messages.affectedHistory', ptsCount: 0, offset: 0,
    })
    await expect(rpc.getUnreadMentions(request)).resolves.toMatchObject({ messages: [] })

    const resumed = new DialogRpc(mentionPlatform, session, store)
    const resumedDialogs = await resumed.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    }) as tl.messages.RawDialogs
    expect(resumedDialogs.dialogs[0]).toMatchObject({ unreadMentionsCount: 0 })
    await expect(resumed.getUnreadMentions(request)).resolves.toMatchObject({ messages: [] })
  })

  it('publishes subchannel events through the parent forum and topic root', async () => {
    const { store, manager, sent } = await createHarness()
    const parent: IMConversation = { id: 'general', kind: 'channel', title: 'General' }
    const thread: IMConversation = {
      id: 'support', kind: 'channel', title: 'Support', parentId: parent.id, spaceId: 'guild',
    }
    await store.upsertConversation(session, parent)
    const root: IMMessage = {
      id: 'thread-root', conversationId: thread.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: 'root' }] },
    }
    const rootResult = await store.ingest(session, thread, root)
    await manager.publish(session, { event: { type: 'message', conversation: thread, message: root }, result: rootResult })
    const reply: IMMessage = {
      id: 'thread-reply', conversationId: thread.id, senderId: 'alice', timestamp: 11,
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const replyResult = await store.ingest(session, thread, reply)
    await manager.publish(session, { event: { type: 'message', conversation: thread, message: reply }, result: replyResult })

    const rootId = rootResult.projection[0].tlMessageId
    expect(sent[0].update).toMatchObject({
      updates: [{
        _: 'updateNewChannelMessage',
        message: { id: rootId, peerId: { _: 'peerChannel', channelId: peerTlId('general') } },
      }],
      chats: [{ _: 'channel', id: peerTlId('general'), title: 'General', forum: true }],
    })
    expect(sent[1].update).toMatchObject({
      updates: [{
        _: 'updateNewChannelMessage',
        message: {
          peerId: { _: 'peerChannel', channelId: peerTlId('general') },
          replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: rootId },
        },
      }],
    })
    expect(() => roundTrip(sent[1].update)).not.toThrow()
  })

  it('persists edits, tombstones deletes, and publishes each mutation exactly once', async () => {
    const { ctx, store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'mutations', kind: 'group', title: 'Mutations' }
    const original: IMMessage = {
      id: 'mutable-message', conversationId: conversation.id, senderId: 'alice', timestamp: 30,
      content: { parts: [{ type: 'text', text: 'original' }] },
    }
    const created = await store.ingest(session, conversation, original)
    await manager.publish(session, { event: { type: 'message', conversation, message: original }, result: created })
    const tlMessageId = created.projection[0].tlMessageId

    const edited: IMMessage = {
      ...original,
      content: { parts: [{ type: 'text', text: 'edited' }] },
      metadata: { revision: 2 },
    }
    const editResult = await store.ingest(session, conversation, edited)
    expect(editResult).toMatchObject({ created: false, changed: true })
    await manager.publish(session, {
      event: { type: 'message-edit', eventId: 'edit-2', conversation, message: edited },
      result: editResult,
    })
    expect((sent[1].update as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateEditChannelMessage', pts: 3, ptsCount: 1,
      message: { id: tlMessageId, message: 'edited' },
    }])
    expect((await store.readHistory(session.platformSessionId, conversation.id))[0])
      .toMatchObject({ id: original.id, content: edited.content })

    const duplicateEdit = await store.ingest(session, conversation, edited)
    expect(duplicateEdit.changed).toBe(false)
    await manager.publish(session, {
      event: { type: 'message-edit', eventId: 'edit-2', conversation, message: edited },
      result: duplicateEdit,
    })
    expect(sent).toHaveLength(2)

    const deleted = await store.deleteMessages(session, conversation, [original.id])
    expect(deleted).toMatchObject({ changed: true, tlMessageIds: [tlMessageId] })
    await manager.publish(session, {
      event: {
        type: 'message-delete', eventId: 'delete-1', conversation,
        messageIds: [original.id], timestamp: 31,
      },
      result: deleted,
    })
    expect((sent[2].update as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateDeleteChannelMessages', messages: [tlMessageId], pts: 4, ptsCount: 1,
    }])
    expect(await store.readHistory(session.platformSessionId, conversation.id)).toEqual([])
    expect(await store.findProjectedByTlId(session.platformSessionId, tlMessageId, conversation.id)).toBeUndefined()
    const [stored] = await ctx.database.get('mtproto_im_message', { id: created.message.id })
    expect(stored).toMatchObject({ text: 'edited', deleted: true })

    const duplicateDelete = await store.deleteMessages(session, conversation, [original.id])
    expect(duplicateDelete).toMatchObject({ changed: false, tlMessageIds: [tlMessageId] })
    await manager.publish(session, {
      event: {
        type: 'message-delete', eventId: 'delete-1', conversation,
        messageIds: [original.id], timestamp: 31,
      },
      result: duplicateDelete,
    })
    await manager.publish(session, {
      event: {
        type: 'message-delete', eventId: 'delete-duplicate', conversation,
        messageIds: [original.id], timestamp: 31,
      },
      result: duplicateDelete,
    })
    expect(sent).toHaveLength(3)
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 1, seq: 3 })
  })

  it('reconciles album and article projection edits with Telegram creates and deletes', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'article-edit', kind: 'group', title: 'Article edit' }
    const album: IMMessage = {
      id: 'article-edit-message', conversationId: conversation.id, senderId: 'alice', timestamp: 40,
      content: { parts: [
        { type: 'text', text: 'album caption' },
        { type: 'media', media: { id: 'first', kind: 'image', mimeType: 'image/jpeg', locator: null } },
        { type: 'media', media: { id: 'second', kind: 'image', mimeType: 'image/jpeg', locator: null } },
      ] },
    }
    const created = await store.ingest(session, conversation, album)
    await manager.publish(session, { event: { type: 'message', conversation, message: album }, result: created })
    const [firstId, removedId] = created.projection.map((part) => part.tlMessageId)

    const article: IMMessage = {
      ...album,
      content: { parts: [
        { type: 'media', media: { id: 'first', kind: 'image', mimeType: 'image/jpeg', locator: null } },
        { type: 'text', text: 'between images' },
        { type: 'media', media: { id: 'second', kind: 'image', mimeType: 'image/jpeg', locator: null } },
      ] },
    }
    const articleEdit = await store.ingest(session, conversation, article)
    expect(articleEdit).toMatchObject({ addedTlMessageIds: [], removedTlMessageIds: [removedId] })
    await manager.publish(session, {
      event: { type: 'message-edit', eventId: 'album-to-article', conversation, message: article }, result: articleEdit,
    })
    expect((sent[1].update as tl.RawUpdates).updates).toMatchObject([
      { _: 'updateEditChannelMessage', message: { id: firstId } },
      { _: 'updateDeleteChannelMessages', messages: [removedId], ptsCount: 1 },
    ])
    const articleMessage = ((sent[1].update as tl.RawUpdates).updates[0] as tl.RawUpdateEditChannelMessage)
      .message as tl.RawMessage
    expect(articleMessage.media).toBeUndefined()
    expect(articleMessage.richMessage).toMatchObject({
      _: 'richMessage',
      blocks: [
        { _: 'pageBlockPhoto' },
        { _: 'pageBlockParagraph', text: { _: 'textPlain', text: 'between images' } },
        { _: 'pageBlockPhoto' },
      ],
      photos: [{ _: 'photo' }, { _: 'photo' }],
    })
    const photos = articleMessage.richMessage!.photos as tl.RawPhoto[]
    const photoBlocks = articleMessage.richMessage!.blocks
      .filter((block): block is tl.RawPageBlockPhoto => block._ === 'pageBlockPhoto')
    expect(photoBlocks.map((block) => block.photoId)).toEqual(photos.map((photo) => photo.id))
    const roundTripped = roundTrip(sent[1].update) as tl.RawUpdates
    const roundTrippedArticle = (roundTripped.updates[0] as tl.RawUpdateEditChannelMessage)
      .message as tl.RawMessage
    expect(roundTrippedArticle).toMatchObject({ richMessage: { _: 'richMessage' }, media: undefined })
    expect(await store.findProjectedByTlId(session.platformSessionId, removedId, conversation.id)).toBeUndefined()

    const albumEdit = await store.ingest(session, conversation, album)
    expect(albumEdit.addedTlMessageIds).toHaveLength(1)
    await manager.publish(session, {
      event: { type: 'message-edit', eventId: 'article-to-album', conversation, message: album }, result: albumEdit,
    })
    expect((sent[2].update as tl.RawUpdates).updates.map((update) => update._)).toEqual([
      'updateEditChannelMessage', 'updateNewChannelMessage',
    ])
  })

  it('reuses the reserved pts and retries delivery after a send failure', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const platforms = platformsFor(session.platformId, platform)
    const conversation: IMConversation = { id: 'retry', kind: 'direct', title: 'Retry' }
    const message: IMMessage = {
      id: 'retry-message', conversationId: conversation.id, senderId: 'alice', timestamp: 20,
      content: { parts: [{ type: 'text', text: 'retry me' }] },
    }
    const result = await store.ingest(session, conversation, message)
    const failing = new UpdateManager({
      database: ctx.database, platforms, store, updateStore, sendUpdate: () => { throw new Error('socket failed') },
    })
    await expect(failing.publish(session, { event: { type: 'message', conversation, message }, result }))
      .rejects.toThrow('socket failed')
    expect(await failing.getState(session.platformSessionId)).toMatchObject({ pts: 2, seq: 1 })

    const retried: tl.TypeUpdates[] = []
    const retrying = new UpdateManager({
      database: ctx.database, platforms, store, updateStore, sendUpdate: (_key, update) => retried.push(update),
    })
    await retrying.publish(session, { event: { type: 'message', conversation, message }, result })
    expect(retried).toMatchObject([{ _: 'updates', seq: 1, updates: [{ pts: 2 }] }])
    expect(await retrying.getState(session.platformSessionId)).toMatchObject({ pts: 2, seq: 1 })
  })

  it('keeps offline updates pending and replays them when a bound connection returns', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const platforms = platformsFor(session.platformId, platform)
    const sent: tl.TypeUpdates[] = []
    let online = false
    const manager = new UpdateManager({
      database: ctx.database, platforms, store, updateStore,
      sendUpdate: (_key, update) => {
        if (!online) return 0
        sent.push(update)
        return 1
      },
    })
    const conversation: IMConversation = { id: 'offline', kind: 'group', title: 'Offline' }
    const message: IMMessage = {
      id: 'offline-message', conversationId: conversation.id, senderId: 'alice', timestamp: 40,
      content: { parts: [{ type: 'text', text: 'persist before push' }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    expect(sent).toHaveLength(0)
    expect(await updateStore.getPending(session.platformSessionId)).toMatchObject([{
      published: false, pts: 2, payload: expect.objectContaining({ _: 'updates' }),
    }])
    online = true
    manager.requestRecovery({ connection: { closed: false } as ServerConnection, sendUpdate: update => sent.push(update) })
    expect(sent).toEqual([{ _: 'updatesTooLong' }])
    await expect(manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', channel: { _: 'inputChannel', channelId: peerTlId('offline'), accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })).resolves.toMatchObject({
      _: 'updates.channelDifference', final: true, pts: 2,
      newMessages: [{ message: 'persist before push' }],
    })
    expect(await updateStore.getPending(session.platformSessionId)).toEqual([])
  })

  it('recovers journaled messages and mutations through updates.getDifference', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const manager = new UpdateManager({
      database: ctx.database, platforms: platformsFor(session.platformId, platform), store, updateStore, sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'difference', kind: 'direct', title: 'Difference' }
    const original: IMMessage = {
      id: 'difference-message', conversationId: conversation.id, senderId: 'alice', timestamp: 50,
      content: { parts: [{ type: 'text', text: 'original' }] },
    }
    const created = await store.ingest(session, conversation, original)
    await manager.publish(session, { event: { type: 'message', conversation, message: original }, result: created })
    const edited = { ...original, content: { parts: [{ type: 'text' as const, text: 'edited' }] } }
    const changed = await store.ingest(session, conversation, edited)
    await manager.publish(session, {
      event: { type: 'message-edit', eventId: 'difference-edit', conversation, message: edited }, result: changed,
    })

    const difference = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })
    expect(difference).toMatchObject({
      _: 'updates.difference',
      newMessages: [{ _: 'message', message: 'original' }],
      otherUpdates: [{ _: 'updateEditMessage', message: { message: 'edited' } }],
      state: { pts: 3, seq: 2 },
    })
    expect(() => roundTrip(difference)).not.toThrow()
  })

  it('does not advance account difference past a delivery whose payload is still being prepared', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const manager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, platform),
      store,
      updateStore,
      sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'pending-direct', kind: 'direct', title: 'Pending Direct' }
    const message: IMMessage = {
      id: 'pending-direct-message', conversationId: conversation.id, senderId: 'alice', timestamp: 55,
      content: { parts: [{ type: 'text', text: 'payload commits later' }] },
    }
    const result = await store.ingest(session, conversation, message)
    const eventKey = `${session.platformSessionId}:message:${result.message.id}`
    await store.prepareUpdateDelivery(eventKey, session.platformSessionId, 1, message.timestamp)

    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.differenceSlice', newMessages: [], otherUpdates: [],
      intermediateState: { pts: 1, qts: 0, date: 0, seq: 0 },
    })
    await expect(updateStore.get(eventKey)).resolves.toMatchObject({
      pts: 2, published: false, payload: null,
    })

    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference', newMessages: [{ message: 'payload commits later' }],
      state: { pts: 2, seq: 1 },
    })
  })

  it('releases the reserved pts when a publish fails before its payload is durable', async () => {
    const failingPlatform: IMPlatform = {
      ...platform,
      async getUser() { throw new Error('QQNT bridge 503: QQNT kernel is not ready') },
    }
    const { store, updateStore, manager } = await createHarness(undefined, failingPlatform)
    const conversation: IMConversation = { id: 'failed-direct', kind: 'direct', title: 'Failed' }
    const message: IMMessage = {
      id: 'failed-message', conversationId: conversation.id, senderId: 'alice', timestamp: 54,
      content: { parts: [{ type: 'text', text: 'never published' }] },
    }
    const result = await store.ingest(session, conversation, message)
    const eventKey = `${session.platformSessionId}:message:${result.message.id}`

    await expect(manager.publish(session, { event: { type: 'message', conversation, message }, result }))
      .rejects.toThrow('QQNT kernel is not ready')
    // The reservation is gone, so the next difference cannot stall on it.
    await expect(updateStore.get(eventKey)).resolves.toBeUndefined()
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference', newMessages: [], otherUpdates: [],
      state: { pts: 2 },
    })
  })

  it('skips a reservation that no live publisher can complete', async () => {
    const { store, manager, updateStore } = await createHarness()
    const conversation: IMConversation = { id: 'abandoned-direct', kind: 'direct', title: 'Abandoned' }
    const message: IMMessage = {
      id: 'abandoned-later-message', conversationId: conversation.id, senderId: 'alice', timestamp: 53,
      content: { parts: [{ type: 'text', text: 'after the abandoned reservation' }] },
    }
    const result = await store.ingest(session, conversation, message)
    // A publisher that fails normally releases its reservation. One that died
    // before cleanup ran first — the production stall — leaves an unclaimed row
    // in front of every later delivery, so clients replay the same difference
    // forever until a reader releases it.
    const stalled = `${session.platformSessionId}:message:stalled`
    await store.advanceUpdateState(session.platformSessionId, 1, 1)
    await updateStore.create({
      eventKey: stalled, platformSessionId: session.platformSessionId, scope: 'account',
      pts: 2, ptsCount: 1, seq: 1, date: 1, published: false, claimedAt: null, payload: null,
    })
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference',
      newMessages: [{ message: 'after the abandoned reservation' }],
      state: { pts: 3, seq: 2 },
    })
    await expect(updateStore.get(stalled)).resolves.toBeUndefined()
  })

  it('skips a channel reservation whose publisher hung', async () => {
    const { store, manager, updateStore } = await createHarness()
    const conversation: IMConversation = { id: 'abandoned-channel', kind: 'group', title: 'Abandoned channel' }
    const channelId = peerTlId(conversation.id)
    const message: IMMessage = {
      id: 'abandoned-channel-message', conversationId: conversation.id, senderId: 'alice', timestamp: 52,
      content: { parts: [{ type: 'text', text: 'channel payload follows' }] },
    }
    const result = await store.ingest(session, conversation, message)
    // A claimed reservation blocks readers only while the claim is fresh: a
    // publisher that hangs past the grace window must not freeze the channel.
    const stalled = `${session.platformSessionId}:message:stalled-channel`
    await store.prepareUpdateDelivery(stalled, session.platformSessionId, 1, 1, channelId)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    vi.setSystemTime(Date.now() + 31_000)
    try {
      await expect(manager.getChannelDifference(session.platformSessionId, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
      })).resolves.toMatchObject({
        _: 'updates.channelDifference', final: true, pts: 3,
        newMessages: [{ message: 'channel payload follows' }],
      })
      await expect(updateStore.get(stalled)).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not advance channel difference past a delivery whose payload is still being prepared', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const manager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, platform),
      store,
      updateStore,
      sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'pending-channel', kind: 'group', title: 'Pending Channel' }
    const channelId = peerTlId(conversation.id)
    const request = {
      _: 'updates.getChannelDifference' as const, force: true,
      channel: { _: 'inputChannel' as const, channelId, accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' as const }, pts: 1, limit: 100,
    }
    const message: IMMessage = {
      id: 'pending-channel-message', conversationId: conversation.id, senderId: 'alice', timestamp: 56,
      content: { parts: [{ type: 'text', text: 'channel payload commits later' }] },
    }
    const result = await store.ingest(session, conversation, message)
    const eventKey = `${session.platformSessionId}:message:${result.message.id}`
    await store.prepareUpdateDelivery(eventKey, session.platformSessionId, 1, message.timestamp, channelId)

    await expect(manager.getChannelDifference(session.platformSessionId, request)).resolves.toMatchObject({
      _: 'updates.channelDifferenceEmpty', final: true, pts: 1, timeout: 1,
    })
    await expect(updateStore.get(eventKey)).resolves.toMatchObject({
      pts: 2, published: false, payload: null,
    })

    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    await expect(manager.getChannelDifference(session.platformSessionId, request)).resolves.toMatchObject({
      _: 'updates.channelDifference', final: true, pts: 2,
      newMessages: [{ message: 'channel payload commits later' }],
    })
  })

  it('replays and deletes the same Telegram ID after QQ finalizes a live msgSeq', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const manager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, platform),
      store,
      updateStore,
      sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'final-sequence', kind: 'group', title: 'Final sequence' }
    const make = (id: string, sequence: number, text: string): IMMessage => ({
      id, conversationId: conversation.id, senderId: 'alice', timestamp: 70,
      metadata: { qqMsgSeq: String(sequence) },
      content: { parts: [{ type: 'text', text }] },
    })

    await store.ingest(session, conversation, make('previous', 100, 'previous'))
    const target = make('target', 99, 'target')
    const created = await store.ingest(session, conversation, target)
    await manager.publish(session, { event: { type: 'message', conversation, message: target }, result: created })
    const pushedId = created.projection[0].tlMessageId

    await store.ingest(session, conversation, make('target', 101, 'target'), { allocation: 'history' })
    const deleted = await store.deleteMessages(session, conversation, ['target'])
    await manager.publish(session, {
      event: {
        type: 'message-delete', eventId: 'recall-target', conversation,
        messageIds: ['target'], timestamp: 71,
      },
      result: deleted,
    })

    const difference = await manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId: peerTlId('final-sequence'), accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })
    expect(difference).toMatchObject({
      _: 'updates.channelDifference',
      newMessages: [{ id: pushedId, message: 'target' }],
      otherUpdates: [{ _: 'updateDeleteChannelMessages', messages: [pushedId] }],
    })
  })

  it('pushes and replays content.serviceAction through updates.getChannelDifference', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'service-group', kind: 'group', title: 'Service Group' }
    const message: IMMessage = {
      id: 'joined', conversationId: conversation.id, senderId: 'alice', timestamp: 60,
      content: { serviceAction: { type: 'custom', text: 'Alice joined the group' }, parts: [] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    expect(sent[0].update).toMatchObject({
      _: 'updates',
      updates: [{
        _: 'updateNewChannelMessage',
        message: { _: 'messageService', action: { _: 'messageActionCustomAction', message: 'Alice joined the group' } },
      }],
    })
    const difference = await manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId: peerTlId('service-group'), accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })
    expect(difference).toMatchObject({
      _: 'updates.channelDifference',
      newMessages: [{ _: 'messageService', action: { _: 'messageActionCustomAction', message: 'Alice joined the group' } }],
    })
    expect(() => roundTrip(sent[0].update)).not.toThrow()
    expect(() => roundTrip(difference)).not.toThrow()
  })

  it('publishes group join notices as native join service messages', async () => {
    const { store, manager, sent } = await createHarness()
    const conversation: IMConversation = { id: 'join-group', kind: 'group', title: 'Join Group' }
    const message: IMMessage = {
      id: 'join-1', conversationId: conversation.id, senderId: 'alice', timestamp: 60,
      sender: { id: 'alice', firstName: 'Alice' },
      content: {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })

    const payload = sent[0].update as tl.RawUpdates
    const update = payload.updates[0] as tl.RawUpdateNewChannelMessage
    const alice = await store.getUser(session.platformId, 'alice')
    const bob = await store.getUser(session.platformId, 'bob')
    expect(update.message).toMatchObject({
      _: 'messageService',
      fromId: { _: 'peerUser', userId: alice!.id },
      action: { _: 'messageActionChatAddUser', users: [bob!.id] },
    })
    // The joined member is not the notice's sender, so the payload has to carry
    // the member itself for clients to resolve the linked name.
    expect(payload.users.map((user) => user.id)).toEqual(expect.arrayContaining([alice!.id, bob!.id]))
    expect(() => roundTrip(payload)).not.toThrow()

    const difference = await manager.getChannelDifference(session.platformSessionId, {
      _: 'updates.getChannelDifference', force: true,
      channel: { _: 'inputChannel', channelId: peerTlId('join-group'), accessHash: Long.ZERO },
      filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
    })
    expect(difference).toMatchObject({
      _: 'updates.channelDifference',
      newMessages: [{
        _: 'messageService', action: { _: 'messageActionChatAddUser', users: [bob!.id] },
      }],
    })
    expect(() => roundTrip(difference)).not.toThrow()
  })

  it('recovers retained updates without returning unsupported differenceTooLong across a pruned pts gap', async () => {
    const { ctx, store, updateStore } = await createHarness(3)
    const manager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, platform),
      store,
      updateStore,
      sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'bounded', kind: 'direct', title: 'Bounded' }
    for (let index = 1; index <= 4; index++) {
      const message: IMMessage = {
        id: `bounded-${index}`,
        conversationId: conversation.id,
        senderId: 'alice',
        timestamp: 100 + index,
        content: { parts: [{ type: 'text', text: `message ${index}` }] },
      }
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }

    const retained = await updateStore.getAfter(session.platformSessionId, 'account', 1, 101)
    expect(retained.map((delivery) => delivery.pts)).toEqual([3, 4, 5])
    await expect(manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference',
      newMessages: [{ message: 'message 2' }, { message: 'message 3' }, { message: 'message 4' }],
      state: { pts: 5, seq: 4 },
    })
  })

  it('realigns state with a supported empty difference after the in-memory journal is restarted', async () => {
    const { ctx, store, updateStore } = await createHarness()
    const manager = new UpdateManager({
      database: ctx.database, platforms: platformsFor(session.platformId, platform), store, updateStore, sendUpdate: () => 0,
    })
    const conversation: IMConversation = { id: 'restart-gap', kind: 'direct', title: 'Restart Gap' }
    const message: IMMessage = {
      id: 'restart-gap-message', conversationId: conversation.id, senderId: 'alice', timestamp: 200,
      content: { parts: [{ type: 'text', text: 'lost with process memory' }] },
    }
    const result = await store.ingest(session, conversation, message)
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    expect(await manager.getState(session.platformSessionId)).toMatchObject({ pts: 2, seq: 1 })

    const restartedUpdateStore = new MemoryUpdateStoreBackend()
    const restartedStore = new MessageStore(ctx.database, undefined, restartedUpdateStore)
    const restarted = new UpdateManager({
      database: ctx.database, platforms: platformsFor(session.platformId, platform),
      store: restartedStore, updateStore: restartedUpdateStore, sendUpdate: () => 0,
    })
    expect(await restartedUpdateStore.getAfter(session.platformSessionId, 'account', 1, 101)).toEqual([])
    await expect(restarted.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })).resolves.toMatchObject({
      _: 'updates.difference', newMessages: [], otherUpdates: [], state: { pts: 2, seq: 1 },
    })
  })

  it('recovers channel reads and mention reads in getDifference even after busy traffic in other channels', async () => {
    const { store, manager } = await createHarness()
    const quietGroup: IMConversation = { id: 'quiet-group', kind: 'group', title: 'Quiet Group' }
    const noisyGroup: IMConversation = { id: 'noisy-group', kind: 'group', title: 'Noisy Group' }
    const quietChannelId = peerTlId(quietGroup.id)

    const m1: IMMessage = {
      id: 'q1', conversationId: quietGroup.id, senderId: 'alice', timestamp: 100,
      content: { parts: [{ type: 'text', text: '@全体成员 通知', entities: [{ type: 'mention-all', offset: 0, length: 5 }] }] },
    }
    const m2: IMMessage = {
      id: 'q2', conversationId: quietGroup.id, senderId: 'bob', timestamp: 101,
      content: { parts: [{ type: 'text', text: '@10000 看看', entities: [{ type: 'mention', offset: 0, length: 6, userId: '10000' }] }] },
    }
    const numericSession: PlatformSession = { ...session, metadata: { firstName: 'Self', qq: '10000' } }
    const r1 = await store.ingest(numericSession, quietGroup, m1, { incrementUnread: true })
    await manager.publish(numericSession, { event: { type: 'message', conversation: quietGroup, message: m1 }, result: r1 })
    const r2 = await store.ingest(numericSession, quietGroup, m2, { incrementUnread: true })
    await manager.publish(numericSession, { event: { type: 'message', conversation: quietGroup, message: m2 }, result: r2 })
    expect(await store.countUnreadMentions(numericSession.platformSessionId, quietGroup.id)).toBe(2)

    const offlineCursor = await manager.getState(numericSession.platformSessionId)

    // 其它群涌入超过 CHANNEL_MIRROR_PAGE (100) 条消息，验证不会挤掉 quietGroup 的已读与 @ 已读同步。
    for (let i = 1; i <= 115; i++) {
      const msg: IMMessage = {
        id: `n-${i}`, conversationId: noisyGroup.id, senderId: 'carol', timestamp: offlineCursor.date + 1,
        content: { parts: [{ type: 'text', text: `noise ${i}` }] },
      }
      const res = await store.ingest(numericSession, noisyGroup, msg, { incrementUnread: true })
      await manager.publish(numericSession, { event: { type: 'message', conversation: noisyGroup, message: msg }, result: res })
    }

    // 上游 QQ 侧把 quietGroup 整会话读完，自动清理已读 + 2 条 @ 提及。
    const readResult = await store.markRead(numericSession, quietGroup.id, m2.id, { clearMentions: true })
    if (!readResult) throw new Error('missing read result')
    expect(readResult.clearedMentionTlIds).toEqual([r1.projection[0].tlMessageId, r2.projection[0].tlMessageId])
    await manager.publish(numericSession, {
      event: { type: 'read', conversationId: quietGroup.id, upToMessageId: m2.id, clearMentions: true },
      result: readResult,
    })

    const difference = await manager.getDifference(numericSession.platformSessionId, {
      _: 'updates.getDifference', pts: offlineCursor.pts, date: offlineCursor.date, qts: 0,
    }) as tl.updates.RawDifference
    expect(difference._).toBe('updates.difference')
    expect(difference.otherUpdates).toContainEqual({
      _: 'updateReadChannelInbox',
      channelId: quietChannelId,
      maxId: r2.projection[0].tlMessageId,
      stillUnreadCount: 0,
      pts: 3,
    })
    expect(difference.otherUpdates).toContainEqual({
      _: 'updateChannelReadMessagesContents',
      channelId: quietChannelId,
      messages: [r1.projection[0].tlMessageId, r2.projection[0].tlMessageId],
    })
  })

  it('refreshes stillUnreadCount on replayed updateReadChannelInbox when newer channel messages arrived later', async () => {
    const { store, manager } = await createHarness()
    const group: IMConversation = { id: 'read-then-new', kind: 'group', title: 'Read Then New' }
    const channelId = peerTlId(group.id)
    const now = Math.floor(Date.now() / 1000)

    const m1: IMMessage = {
      id: 'm1', conversationId: group.id, senderId: 'alice', timestamp: now - 10,
      content: { parts: [{ type: 'text', text: 'first' }] },
    }
    const r1 = await store.ingest(session, group, m1, { incrementUnread: true })
    await manager.publish(session, { event: { type: 'message', conversation: group, message: m1 }, result: r1 })
    const cursor = await manager.getState(session.platformSessionId)

    const readResult = await store.markRead(session, group.id, m1.id)
    if (!readResult) throw new Error('missing read result')
    await manager.publish(session, {
      event: { type: 'read', conversationId: group.id, upToMessageId: m1.id },
      result: readResult,
    })

    const m2: IMMessage = {
      id: 'm2', conversationId: group.id, senderId: 'bob', timestamp: now + 5,
      content: { parts: [{ type: 'text', text: 'after read' }] },
    }
    const r2 = await store.ingest(session, group, m2, { incrementUnread: true })
    await manager.publish(session, { event: { type: 'message', conversation: group, message: m2 }, result: r2 })

    const difference = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: cursor.pts, date: cursor.date, qts: 0,
    }) as tl.updates.RawDifference
    expect(difference.otherUpdates).toContainEqual({
      _: 'updateReadChannelInbox',
      channelId,
      maxId: r1.projection[0].tlMessageId,
      stillUnreadCount: 1,
      pts: 3,
    })
  })

  it('wakes a waiting getDifference immediately when an in-process publish writes the pending payload', async () => {
    const { store, manager } = await createHarness(undefined, platform, undefined, 0)
    const conversation: IMConversation = { id: 'wake-direct', kind: 'direct', title: 'Wake Direct' }
    const message: IMMessage = {
      id: 'wake-message', conversationId: conversation.id, senderId: 'alice', timestamp: 55,
      content: { parts: [{ type: 'text', text: 'woken' }] },
    }
    const result = await store.ingest(session, conversation, message)
    await store.prepareUpdateDelivery(`${session.platformSessionId}:message:${result.message.id}`, session.platformSessionId, 1, message.timestamp)

    const startedAt = Date.now()
    const pendingDiff = manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    const difference = await pendingDiff
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(difference).toMatchObject({ _: 'updates.difference', newMessages: [{ message: 'woken' }] })
  })

  it('reuses the persisted self user row instead of calling platform.getUser on every published message', async () => {
    const getUser = vi.fn(platform.getUser!)
    const { store, manager } = await createHarness(undefined, { ...platform, getUser })
    const conversation: IMConversation = { id: 'self-cache', kind: 'group', title: 'Self Cache' }
    for (const id of ['m1', 'm2', 'm3']) {
      const message: IMMessage = {
        id, conversationId: conversation.id, senderId: session.userId, outgoing: true, timestamp: 100,
        content: { parts: [{ type: 'text', text: id }] },
      }
      const result = await store.ingest(session, conversation, message)
      await manager.publish(session, { event: { type: 'message', conversation, message }, result })
    }
    expect(getUser.mock.calls.filter(([, userId]) => userId === session.userId)).toHaveLength(1)
  })

  it('preserves authoritative contact and bot flags in live updates and shares SessionIndex with DialogRpc', async () => {
    let contactIds = ['alice']
    const sharedStates = new Map<string, SessionIndex>()
    const contactsPlatform: IMPlatform = {
      ...platform,
      async getContacts() {
        return {
          users: contactIds.map((id) => ({
            id,
            firstName: id === 'alice' ? 'Alice' : 'Stranger',
            displayId: id === 'alice' ? '1345040061' : '999999',
            metadata: id === 'alice' ? { qq: '1345040061' } : { qq: '999999' },
          })),
        }
      },
      async getUser(_session, id) {
        if (id === 'helper-bot') return { id, firstName: 'Helper', metadata: { bot: true } }
        if (id === 'alice') return { id, firstName: 'Alice', metadata: { qq: '1345040061' } }
        if (id === 'stranger') return { id, firstName: 'Stranger', metadata: { qq: '999999' } }
        return { id, firstName: id === session.userId ? 'Current' : id }
      },
    }

    const { ctx, store, updateStore } = await createHarness(undefined, contactsPlatform)
    const sent: Array<{ authKeyId: Uint8Array, update: tl.TypeUpdates }> = []
    const manager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, contactsPlatform),
      store,
      updateStore,
      sendUpdate: (authKeyId, update) => {
        sent.push({ authKeyId, update })
        return 1
      },
      dcId: 1,
      sharedStates,
    })

    // Cold start: neither getDialogs nor getContacts has been called yet; session activation warms the address book.
    await manager.warmContacts(session)
    const aliceConv: IMConversation = { id: 'alice', kind: 'direct', title: 'Alice' }
    const incomingFromAlice: IMMessage = {
      id: 'alice-in-1', conversationId: aliceConv.id, senderId: 'alice', timestamp: 100,
      sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
      content: { parts: [{ type: 'text', text: 'hello from contact' }] },
    }
    await manager.publish(session, {
      event: { type: 'message', conversation: aliceConv, message: incomingFromAlice },
      result: await store.ingest(session, aliceConv, incomingFromAlice),
    })

    const aliceUpdate = roundTrip(sent[0].update) as tl.RawUpdates
    const aliceUser = aliceUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Alice')
    const selfUser = aliceUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && Boolean(u.self))
    expect(aliceUser).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(selfUser?.contact).toBeFalsy()
    expect(selfUser?.mutualContact).toBeFalsy()

    // Outgoing direct message also carries the contact peer with contact flags.
    const outgoingToAlice: IMMessage = {
      id: 'alice-out-1', conversationId: aliceConv.id, senderId: session.userId, outgoing: true, timestamp: 101,
      content: { parts: [{ type: 'text', text: 'reply to contact' }] },
    }
    await manager.publish(session, {
      event: { type: 'message', conversation: aliceConv, message: outgoingToAlice },
      result: await store.ingest(session, aliceConv, outgoingToAlice),
    })
    const outUpdate = roundTrip(sent[1].update) as tl.RawUpdates
    expect(outUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Alice'))
      .toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })

    // Incoming message from a non-contact must not set contact flags.
    const strangerConv: IMConversation = { id: 'stranger', kind: 'direct', title: 'Stranger' }
    const incomingFromStranger: IMMessage = {
      id: 'stranger-in-1', conversationId: strangerConv.id, senderId: 'stranger', timestamp: 102,
      sender: { id: 'stranger', firstName: 'Stranger', metadata: { qq: '999999' } },
      content: { parts: [{ type: 'text', text: 'hello from stranger' }] },
    }
    await manager.publish(session, {
      event: { type: 'message', conversation: strangerConv, message: incomingFromStranger },
      result: await store.ingest(session, strangerConv, incomingFromStranger),
    })
    const strangerUpdate = roundTrip(sent[2].update) as tl.RawUpdates
    const strangerUser = strangerUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Stranger')
    expect(strangerUser?.contact).toBeFalsy()
    expect(strangerUser?.mutualContact).toBeFalsy()

    // Group message from a contact mentioning a bot preserves both contact and bot flags.
    const groupConv: IMConversation = { id: 'shared-group', kind: 'group', title: 'Shared Group' }
    const groupMsg: IMMessage = {
      id: 'group-in-1', conversationId: groupConv.id, senderId: 'alice', timestamp: 103,
      sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
      content: {
        parts: [{
          type: 'text',
          text: '@Helper check',
          entities: [{ type: 'mention', offset: 0, length: 7, userId: 'helper-bot' }],
        }],
      },
    }
    await manager.publish(session, {
      event: { type: 'message', conversation: groupConv, message: groupMsg },
      result: await store.ingest(session, groupConv, groupMsg),
    })
    const groupUpdate = roundTrip(sent[3].update) as tl.RawUpdates
    expect(groupUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Alice'))
      .toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(groupUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Helper'))
      .toMatchObject({ firstName: 'Helper', bot: true })

    // Refreshing contacts via DialogRpc sharing the same SessionIndex updates subsequent live updates.
    const rpc = new DialogRpc(contactsPlatform, session, store, { sharedState: sharedStates.get(session.platformSessionId) })
    contactIds = ['stranger']
    await rpc.getContacts()

    const incomingFromStranger2: IMMessage = {
      id: 'stranger-in-2', conversationId: strangerConv.id, senderId: 'stranger', timestamp: 104,
      sender: { id: 'stranger', firstName: 'Stranger', metadata: { qq: '999999' } },
      content: { parts: [{ type: 'text', text: 'now a contact' }] },
    }
    await manager.publish(session, {
      event: { type: 'message', conversation: strangerConv, message: incomingFromStranger2 },
      result: await store.ingest(session, strangerConv, incomingFromStranger2),
    })
    const refreshedUpdate = roundTrip(sent[4].update) as tl.RawUpdates
    expect(refreshedUpdate.users.find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Stranger'))
      .toMatchObject({ firstName: 'Stranger', contact: true, mutualContact: true })
  })

  it('reconciles stale contact flags in getDifference and getChannelDifference', async () => {
    const contactsPlatform: IMPlatform = {
      ...platform,
      async getContacts() {
        return { users: [{ id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } }] }
      },
    }
    const { store, manager, updateStore } = await createHarness(undefined, contactsPlatform)
    await manager.warmContacts(session)
    const aliceRow = await store.upsertUser(session, { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } })
    const bobRow = await store.upsertUser(session, { id: 'bob', firstName: 'Bob' })
    const selfRow = await store.upsertUser(session, { id: session.userId, firstName: 'Current' })

    // Plant a legacy account delivery whose persisted payload omitted contact flags on Alice.
    const accountKey = `${session.platformSessionId}:legacy-direct`
    const accountDelivery = await store.prepareUpdateDelivery(accountKey, session.platformSessionId, 1, 200)
    await updateStore.setPayload(accountKey, updateToJson({
      _: 'updates',
      updates: [{
        _: 'updateNewMessage',
        pts: accountDelivery.pts,
        ptsCount: 1,
        message: {
          _: 'message', id: 10, date: 200, message: 'legacy dm',
          fromId: { _: 'peerUser', userId: aliceRow.id },
          peerId: { _: 'peerUser', userId: aliceRow.id },
        },
      }],
      chats: [],
      users: [
        { _: 'user', id: selfRow.id, self: true, firstName: 'Current', accessHash: Long.ONE },
        { _: 'user', id: aliceRow.id, firstName: 'Alice', accessHash: Long.ONE },
        { _: 'user', id: bobRow.id, firstName: 'Bob', contact: true, mutualContact: true, accessHash: Long.ONE },
      ],
      date: 200,
      seq: accountDelivery.seq,
    }))

    const diff = await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    }, session) as tl.updates.RawDifference
    const diffAlice = diff.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === aliceRow.id)
    const diffBob = diff.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === bobRow.id)
    expect(diffAlice).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(diffBob?.contact).toBeUndefined()
    expect(diffBob?.mutualContact).toBeUndefined()

    // Plant a legacy channel delivery with stale contact flags too.
    const channelId = peerTlId('legacy-group')
    const channelKey = `${session.platformSessionId}:legacy-channel`
    const channelDelivery = await store.prepareUpdateDelivery(channelKey, session.platformSessionId, 1, 201, channelId)
    await updateStore.setPayload(channelKey, updateToJson({
      _: 'updates',
      updates: [{
        _: 'updateNewChannelMessage',
        pts: channelDelivery.pts,
        ptsCount: 1,
        message: {
          _: 'message', id: 20, date: 201, message: 'legacy group msg',
          fromId: { _: 'peerUser', userId: aliceRow.id },
          peerId: { _: 'peerChannel', channelId },
        },
      }],
      chats: [],
      users: [
        { _: 'user', id: aliceRow.id, firstName: 'Alice', accessHash: Long.ONE },
      ],
      date: 201,
      seq: channelDelivery.seq,
    }))

    const channelDiff = await manager.getChannelDifference(
      session.platformSessionId,
      channelDifferenceRequest(channelId, 1),
      undefined,
      session,
    ) as tl.updates.RawChannelDifference
    const chanAlice = channelDiff.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === aliceRow.id)
    expect(chanAlice).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
  })

  it('does not block live updates on a slow contacts fetch and applies flags once hydration completes', async () => {
    let releaseContacts!: () => void
    const contactsGate = new Promise<void>((resolve) => { releaseContacts = resolve })
    const getContacts = vi.fn(async () => {
      await contactsGate
      return { users: [{ id: 'alice', firstName: 'Alice', displayId: '1345040061', metadata: { qq: '1345040061' } }] }
    })
    const contactsPlatform: IMPlatform = { ...platform, getContacts }
    const { store, manager, sent } = await createHarness(undefined, contactsPlatform)
    const aliceConv: IMConversation = {
      id: '1:alice', kind: 'direct', title: 'Alice', metadata: { qqPeerUid: 'alice', qq: '1345040061' },
    }
    const incoming = (id: string, timestamp: number): IMMessage => ({
      id, conversationId: aliceConv.id, senderId: 'alice', timestamp,
      sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
      content: { parts: [{ type: 'text', text: id }] },
    })
    const first = incoming('slow-contact-1', 100)
    // The contact list request is still pending, but message publication must return immediately.
    await manager.publish(session, {
      event: { type: 'message', conversation: aliceConv, message: first },
      result: await store.ingest(session, aliceConv, first),
    })
    const firstUser = (roundTrip(sent[0].update) as tl.RawUpdates).users
      .find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Alice')
    expect(firstUser?.contact).toBeFalsy()
    expect(getContacts).toHaveBeenCalledTimes(1)

    releaseContacts()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = incoming('slow-contact-2', 101)
    await manager.publish(session, {
      event: { type: 'message', conversation: aliceConv, message: second },
      result: await store.ingest(session, aliceConv, second),
    })
    const secondUser = (roundTrip(sent[1].update) as tl.RawUpdates).users
      .find((u): u is tl.RawUser => u._ === 'user' && u.firstName === 'Alice')
    expect(secondUser).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(getContacts).toHaveBeenCalledTimes(1)
  })

  it('backs off failed contacts hydration instead of retrying on every live update and difference', async () => {
    const getContacts = vi.fn(async () => { throw new Error('QQNT bridge request timed out after 20000ms') })
    const contactsPlatform: IMPlatform = { ...platform, getContacts }
    const { store, manager, updateStore } = await createHarness(undefined, contactsPlatform)
    const aliceConv: IMConversation = { id: '1:alice', kind: 'direct', title: 'Alice', metadata: { qqPeerUid: 'alice' } }
    const ingest = async (id: string, timestamp: number) => {
      const message: IMMessage = {
        id, conversationId: aliceConv.id, senderId: 'alice', timestamp,
        sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
        content: { parts: [{ type: 'text', text: id }] },
      }
      await manager.publish(session, {
        event: { type: 'message', conversation: aliceConv, message },
        result: await store.ingest(session, aliceConv, message),
      })
    }
    await ingest('failed-contact-1', 100)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getContacts).toHaveBeenCalledTimes(1)

    await ingest('failed-contact-2', 101)
    await manager.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    }, session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getContacts).toHaveBeenCalledTimes(1)
    expect(await updateStore.getAfter(session.platformSessionId, 'account', 0, 100)).not.toHaveLength(0)
  })

  it('matches QQ direct conversation ids against cached contacts without forcing a recheck', async () => {
    const sharedStates = new Map<string, SessionIndex>()
    const getContacts = vi.fn(async () => ({
      users: [{ id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } }],
    }))
    const contactsPlatform: IMPlatform = { ...platform, getContacts }
    const { ctx, store, updateStore } = await createHarness(undefined, contactsPlatform)
    const index = new SessionIndex()
    sharedStates.set(session.platformSessionId, index)
    const sharedManager = new UpdateManager({
      database: ctx.database,
      platforms: platformsFor(session.platformId, contactsPlatform),
      store,
      updateStore,
      sendUpdate: () => 1,
      dcId: 1,
      sharedStates,
    })
    await sharedManager.warmContacts(session)
    expect(getContacts).toHaveBeenCalledTimes(1)
    index.contactsHydratedAt = Date.now() - 120_000
    const conversation: IMConversation = {
      id: '1:alice', kind: 'direct', title: 'Alice', metadata: { qqPeerUid: 'alice', qq: '1345040061' },
    }
    const message: IMMessage = {
      id: 'qq-direct-1', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
      content: { parts: [{ type: 'text', text: 'hello' }] },
    }
    await sharedManager.publish(session, {
      event: { type: 'message', conversation, message },
      result: await store.ingest(session, conversation, message),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getContacts).toHaveBeenCalledTimes(1)
  })
})
