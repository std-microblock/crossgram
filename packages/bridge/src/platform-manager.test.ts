import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { DialogRpc } from './rpc/index.js'
import { defineModels } from './models.js'
import { MessageStore } from './message-store.js'
import {
  IMPlatformService, resolvePlatformPluginId, type PlatformLookup,
} from './platform-service.js'
import { PlatformDataService } from './platform-data.js'
import { PlatformSubscriptionManager, type CommittedPlatformEvent } from './platform-subscriptions.js'
import { UpdateManager } from './update-manager.js'
import type {
  IMConversation, IMEvent, IMMessage, IMMessageInput, IMPlatform, IMRequest, PlatformCapabilities,
  PlatformSession, Unsubscribe,
} from './platform.js'

const capabilities: PlatformCapabilities = {
  history: false,
  send: { text: true, images: true, files: true, mixed: true, maxTextLength: 10_000, maxMedia: 10 },
  conversations: { groups: true, channels: true, subchannels: true },
}

const session: PlatformSession = {
  platformSessionId: 'session-one', platformId: 'push', userId: 'self', credentials: {}, metadata: {},
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createDatabase() {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  return ctx.database
}

class PushPlatform implements IMPlatform {
  readonly capabilities: PlatformCapabilities = {
    ...capabilities,
    send: { ...capabilities.send },
    conversations: { ...capabilities.conversations },
  }
  subscribeCalls = 0
  unsubscribeCalls = 0
  getDialogs?: IMPlatform['getDialogs']
  getRequests?: IMPlatform['getRequests']
  getHistory?: IMPlatform['getHistory']
  subscribedSession?: PlatformSession
  private _handler?: (event: IMEvent) => void | Promise<void>

  async subscribe(session: PlatformSession, handler: (event: IMEvent) => void | Promise<void>): Promise<Unsubscribe> {
    this.subscribeCalls++
    this.subscribedSession = session
    this._handler = handler
    return async () => {
      this.unsubscribeCalls++
      this._handler = undefined
    }
  }

  async sendMessage(_session: PlatformSession, conversation: { id: string }, content: IMMessageInput): Promise<IMMessage> {
    return {
      id: 'sent', conversationId: conversation.id, senderId: 'self', content: content as any,
      timestamp: 200, outgoing: true,
    }
  }

  async emit(event: IMEvent): Promise<void> {
    if (!this._handler) throw new Error('not subscribed')
    await this._handler(event)
  }
}

function platformsOf(entries: readonly (readonly [string, IMPlatform])[] = []): PlatformLookup {
  const map = new Map(entries)
  return {
    get: (id) => map.get(id),
    require: (id) => {
      const platform = map.get(id)
      if (!platform) throw new Error(`IM platform is not registered: ${id}`)
      return platform
    },
  }
}

class TombstonePlatform extends PushPlatform {
  constructor() {
    super()
    this.capabilities.recallAsTombstone = true
  }
}

function reorderJsonKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => reorderJsonKeys(item)) as unknown as T
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
    output[key] = reorderJsonKeys((value as Record<string, unknown>)[key])
  }
  return output as T
}

function incoming(id: string, conversationId = 'room'): IMMessage {
  return {
    id, conversationId, senderId: 'alice', timestamp: Number(id.replace(/\D/g, '')) || 1,
    content: { parts: [{ type: 'text', text: `message-${id}` }] },
  }
}

describe('IMPlatformService', () => {
  it('forwards local events and messages through its configured ingress', async () => {
    const service = new IMPlatformService(new Context())
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
    const message = incoming('local', conversation.id)
    const ingest = vi.fn(async () => ({} as never))

    await expect(service.ingestLocalMessage(session, conversation, message)).rejects.toThrow('platform event ingress is not attached')
    service.setIngress(ingest)
    await service.ingestLocalMessage(session, conversation, message)

    expect(ingest).toHaveBeenCalledWith(session, { type: 'message', conversation, message }, undefined)
  })

  it('resolves plugin IDs from fiber entry options and serializes stop before re-register', async () => {
    const ctx = new Context()
    expect(() => resolvePlatformPluginId(ctx)).toThrow('named Cordis config entry')
    expect(resolvePlatformPluginId(ctx, 'fallback')).toBe('fallback')
    ;(ctx.fiber as any).entry = { options: { id: 'qq-main' } }
    expect(resolvePlatformPluginId(ctx)).toBe('qq-main')

    const service = new IMPlatformService(ctx)
    const releaseStop = Promise.withResolvers<void>()
    const events: string[] = []
    ctx.on('im-platform/change', (event, id, platform) => events.push(`${event}:${id}:${(platform as PushPlatform).subscribeCalls}`))
    service.setStopPlatform(async (id) => {
      events.push(`stop-start:${id}`)
      await releaseStop.promise
      events.push(`stop-end:${id}`)
    })

    const first = new PushPlatform()
    first.subscribeCalls = 1
    const second = new PushPlatform()
    second.subscribeCalls = 2
    const unregisterFirst = service.register(first, 'qq')
    expect(service.entries).toEqual([['qq', first]])
    const stopping = unregisterFirst()
    const unregisterSecond = service.register(second, 'qq')
    expect(() => service.register(new PushPlatform(), 'qq')).toThrow('duplicate IM platform ID')
    expect(service.get('qq')).toBeUndefined()
    expect(events).toEqual(['register:qq:1', 'unregister:qq:1', 'stop-start:qq'])

    releaseStop.resolve()
    await stopping
    await vi.waitFor(() => expect(service.get('qq')).toBe(second))
    expect(events).toEqual(['register:qq:1', 'unregister:qq:1', 'stop-start:qq', 'stop-end:qq', 'register:qq:2'])
    await unregisterSecond()
  })

  it('finds active sessions and queries persisted active sessions with virtual phones', async () => {
    const database = await createDatabase()
    const ctx = new Context()
    ;(ctx as any).database = database
    const service = new IMPlatformService(ctx)
    const platform = new PushPlatform()
    service.activateSession('push', platform, session)
    expect(service.findSession(session.platformSessionId)?.platform).toBe(platform)
    expect(service.findSession('missing')).toBeUndefined()

    await database.create('mtproto_platform_session', {
      id: 'active-s', platformId: 'push', userId: 'u1', credentials: {}, metadata: {}, active: true, createdAt: new Date(),
    })
    await database.create('mtproto_platform_session', {
      id: 'inactive-s', platformId: 'push', userId: 'u2', credentials: {}, metadata: {}, active: false, createdAt: new Date(),
    })
    await database.create('mtproto_auth_session', {
      id: 'auth-1', virtualPhone: '8881234', totpSecret: '11'.repeat(20), platformId: 'push', platformSessionId: 'active-s',
    })
    await expect(service.isPersistedSessionActive('active-s')).resolves.toBe(true)
    await expect(service.isPersistedSessionActive('inactive-s')).resolves.toBe(false)
    await expect(service.listPersistedSessions()).resolves.toMatchObject([
      { platformSessionId: 'active-s', virtualPhone: '8881234' },
    ])
  })
})

describe('PlatformSubscriptionManager', () => {
  it('commits events via options callbacks, notifies session lifecycle, and serializes stopPlatform', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const releaseUnsub = Promise.withResolvers<void>()
    const lifecycle: string[] = []
    platform.subscribe = async () => {
      lifecycle.push('sub')
      return async () => {
        lifecycle.push('unsub-start')
        await releaseUnsub.promise
        lifecycle.push('unsub-end')
      }
    }
    const store = new MessageStore(database)
    const committed: CommittedPlatformEvent[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: async (_session, event) => {
        committed.push(event)
        return { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 1 }
      },
      onSessionActivated: (s) => lifecycle.push(`activated:${s.platformSessionId}`),
      onSessionDeactivated: (s) => lifecycle.push(`deactivated:${s.platformSessionId}`),
    })
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
    await manager.ensure(session)
    const result = await manager.ingestLocalEvent(session, { type: 'message', conversation, message: incoming('1', conversation.id) })
    expect(result).toMatchObject({ _: 'updates' })
    expect(committed).toHaveLength(1)

    const stopping = manager.stopPlatform('push')
    const restarting = manager.ensure(session)
    await vi.waitFor(() => expect(lifecycle).toContain('unsub-start'))
    expect(lifecycle.filter((x) => x === 'sub')).toHaveLength(1)
    releaseUnsub.resolve()
    await Promise.all([stopping, restarting])
    expect(lifecycle).toEqual([
      'sub', 'activated:session-one', 'unsub-start', 'unsub-end', 'deactivated:session-one', 'sub', 'activated:session-one',
    ])
    await manager.stop()
  })

  it('delivers voice calls transiently without persisting their exact platform reference', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: unknown[] = []
    const ingest = vi.spyOn(store, 'ingest')
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value) => { committed.push(value) },
    })
    const conversation: IMConversation = { id: 'alice', kind: 'direct', title: 'Alice' }
    await manager.ensure(session)

    await platform.emit({
      type: 'voice-call', callRef: 'exact-opaque-call-ref', signal: 'incoming', media: 'voice',
      conversation, timestamp: 123,
    })

    expect(committed).toEqual([{ event: {
      type: 'voice-call', callRef: 'exact-opaque-call-ref', signal: 'incoming', media: 'voice',
      conversation, timestamp: 123,
    } }])
    expect(ingest).not.toHaveBeenCalled()
    expect(await store.readHistory(session.platformSessionId, conversation.id)).toEqual([])
    await manager.stop()
  })

  it('turns tombstone-recall deletes into idempotent recall edits without strikethrough while other platforms still delete', async () => {
    const database = await createDatabase()
    const qq = new TombstonePlatform()
    const other = new PushPlatform()
    const qqSession = { ...session, platformId: 'qq' }
    const otherSession = { ...session, platformSessionId: 'other-session' }
    const registry = platformsOf([['qq', qq] as const, ['push', other] as const])
    const updateStore = new MemoryUpdateStoreBackend()
    const store = new MessageStore(database, undefined, updateStore)
    const sent: tl.TypeUpdates[] = []
    let throwRecallDelivery = false
    await database.create('mtproto_auth_binding', {
      authKeyId: '0011223344556677', platformId: qqSession.platformId,
      platformSessionId: qqSession.platformSessionId,
    })
    await database.create('mtproto_auth_binding', {
      authKeyId: '8899aabbccddeeff', platformId: otherSession.platformId,
      platformSessionId: otherSession.platformSessionId,
    })
    const updates = new UpdateManager({
      database, platforms: registry, store, updateStore,
      sendUpdate: (_authKeyId, update) => {
        if (throwRecallDelivery && (update as tl.RawUpdates).updates.some((item) =>
          item._ === 'updateEditMessage' || item._ === 'updateEditChannelMessage')) {
          throwRecallDelivery = false
          throw new Error('recall delivery failed')
        }
        sent.push(update)
        return 1
      },
    })
    const manager = new PlatformSubscriptionManager(database, registry, store, {
      onCommit: (activeSession, event, options) => updates.publish(activeSession, event, options),
    })
    const conversation: IMConversation = { id: 'recall-room', kind: 'group', title: 'Recall Room' }
    const recalled: IMMessage = {
      id: 'qq-recalled', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [
        { type: 'text', text: 'first', entities: [{ type: 'bold', offset: 0, length: 5 }] },
        {
          type: 'media',
          media: { id: 'photo', kind: 'image', strippedThumbnail: new Uint8Array([1, 23, 40, 172]) },
        },
        { type: 'text', text: 'second' },
      ] },
    }
    await manager.ensure(qqSession)
    await manager.ensure(otherSession)
    await qq.emit({ type: 'message', conversation, message: recalled })
    await qq.emit({
      type: 'message-delete', eventId: 'qq-recall', conversation,
      messageIds: [recalled.id], timestamp: 2,
    })

    const original = ((sent[0] as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage).message
    const edit = ((sent[1] as tl.RawUpdates).updates[0] as tl.RawUpdateEditChannelMessage).message
    expect(edit).toMatchObject({
      id: original.id,
      message: 'first\nsecond',
      recalled: true,
      recalledVisible: true,
      entities: [{ _: 'messageEntityBold', offset: 0, length: 5 }],
    })
    expect(await store.readHistory(qqSession.platformSessionId, conversation.id)).toMatchObject([{
      id: recalled.id,
      content: { parts: [
        { type: 'text', entities: [{ type: 'bold', offset: 0, length: 5 }] },
        { type: 'media' },
        { type: 'text', text: 'second' },
      ] },
    }])

    await qq.emit({
      type: 'message-delete', eventId: 'qq-recall-duplicate', conversation,
      messageIds: [recalled.id], timestamp: 3,
    })
    expect(sent).toHaveLength(2)

    const multiFirst: IMMessage = {
      id: 'qq-multi-first', conversationId: conversation.id, senderId: 'alice', timestamp: 4,
      content: { parts: [{ type: 'text', text: 'first recall target' }] },
    }
    const multiSecond: IMMessage = {
      id: 'qq-multi-second', conversationId: conversation.id, senderId: 'alice', timestamp: 5,
      content: { parts: [{ type: 'text', text: 'second recall target' }] },
    }
    await qq.emit({ type: 'message', conversation, message: multiFirst })
    await qq.emit({ type: 'message', conversation, message: multiSecond })
    const multiOriginalIds = sent.slice(-2).map((payload) =>
      ((payload as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage).message.id)
    const beforeMultiRecall = sent.length
    await qq.emit({
      type: 'message-delete', eventId: 'qq-multi-recall', conversation,
      messageIds: [multiFirst.id, multiSecond.id], timestamp: 6,
    })
    const multiEdits = sent.slice(beforeMultiRecall).map((payload) =>
      (payload as tl.RawUpdates).updates[0] as tl.RawUpdateEditChannelMessage)
    expect(multiEdits).toHaveLength(2)
    expect(multiEdits.map((update) => update.message.id).sort((left, right) => left - right))
      .toEqual(multiOriginalIds.sort((left, right) => left - right))
    expect(multiEdits.map((update) => (update.message as tl.RawMessage).entities)).toEqual([
      undefined,
      undefined,
    ])
    await qq.emit({
      type: 'message-delete', eventId: 'qq-multi-recall-duplicate', conversation,
      messageIds: [multiFirst.id, multiSecond.id], timestamp: 7,
    })
    expect(sent).toHaveLength(beforeMultiRecall + 2)

    const retry: IMMessage = {
      id: 'qq-retry', conversationId: conversation.id, senderId: 'alice', timestamp: 8,
      content: { parts: [{ type: 'text', text: 'retry me' }] },
    }
    const beforeRetryRecall = sent.length
    await qq.emit({ type: 'message', conversation, message: retry })
    throwRecallDelivery = true
    const retryRecall = {
      type: 'message-delete' as const, eventId: 'qq-retry-recall', conversation,
      messageIds: [retry.id], timestamp: 9,
    }
    await expect(qq.emit(retryRecall)).rejects.toThrow('recall delivery failed')
    expect(sent).toHaveLength(beforeRetryRecall + 1)
    await qq.emit(retryRecall)
    expect(sent).toHaveLength(beforeRetryRecall + 2)
    expect((sent.at(-1) as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateEditChannelMessage', message: { message: 'retry me' },
    }])
    await qq.emit({
      ...retryRecall, eventId: 'qq-retry-recall-duplicate', timestamp: 10,
    })
    expect(sent).toHaveLength(beforeRetryRecall + 2)

    const mediaOnly: IMMessage = {
      id: 'qq-media-only', conversationId: conversation.id, senderId: 'alice', timestamp: 8,
      content: { parts: [{ type: 'media', media: { id: 'photo-only', kind: 'image' } }] },
    }
    await qq.emit({ type: 'message', conversation, message: mediaOnly })
    const mediaOnlyOriginalId = ((sent.at(-1) as tl.RawUpdates).updates[0] as tl.RawUpdateNewChannelMessage).message.id
    const beforeIgnoredDeletes = sent.length
    await qq.emit({
      type: 'message-delete', eventId: 'qq-unmapped', conversation,
      messageIds: ['unmapped'], timestamp: 9,
    })
    expect(sent).toHaveLength(beforeIgnoredDeletes)
    await qq.emit({
      type: 'message-delete', eventId: 'qq-media-only', conversation,
      messageIds: [mediaOnly.id], timestamp: 10,
    })
    expect(sent).toHaveLength(beforeIgnoredDeletes + 1)
    expect((sent.at(-1) as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateEditChannelMessage',
      message: { id: mediaOnlyOriginalId, recalled: true, recalledVisible: true },
    }])
    const storedMediaOnly = (await store.readHistory(qqSession.platformSessionId, conversation.id))
      .find((message) => message.id === mediaOnly.id)
    expect(storedMediaOnly).toMatchObject({
      id: mediaOnly.id, recalled: true, content: { parts: [{ type: 'media' }] },
    })
    await qq.emit({
      type: 'message-delete', eventId: 'qq-media-only-duplicate', conversation,
      messageIds: [mediaOnly.id], timestamp: 11,
    })
    expect(sent).toHaveLength(beforeIgnoredDeletes + 1)

    const localDelete = incoming('qq-local-delete', conversation.id)
    await manager.ingestLocalEvent(qqSession, { type: 'message', conversation, message: localDelete }, {
      deliveredViaRpc: true,
    })
    const localReplacement = incoming('qq-local-replacement', conversation.id)
    await manager.ingestLocalEvent(qqSession, { type: 'message', conversation, message: localReplacement }, {
      deliveredViaRpc: true,
    })
    await manager.ingestLocalEvent(qqSession, {
      type: 'message-delete', eventId: 'local-delete:qq-local-delete', conversation,
      messageIds: [localDelete.id], timestamp: 11,
    }, { deliveredViaRpc: true })
    await manager.ingestLocalEvent(qqSession, {
      type: 'message-delete', eventId: 'local-edit-replace:qq-local-replacement:replacement', conversation,
      messageIds: [localReplacement.id], timestamp: 12,
    }, { deliveredViaRpc: true })
    expect((sent.at(-1) as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateDeleteChannelMessages', messages: expect.any(Array),
    }])
    expect(await store.readHistory(qqSession.platformSessionId, conversation.id)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: localDelete.id }),
      expect.objectContaining({ id: localReplacement.id }),
    ]))

    const normal = incoming('normal-delete', conversation.id)
    await other.emit({ type: 'message', conversation, message: normal })
    await other.emit({
      type: 'message-delete', eventId: 'normal-delete', conversation,
      messageIds: [normal.id], timestamp: 13,
    })
    expect((sent.at(-1) as tl.RawUpdates).updates).toMatchObject([{
      _: 'updateDeleteChannelMessages', messages: expect.any(Array),
    }])
    expect(await store.readHistory(otherSession.platformSessionId, conversation.id)).toEqual([])
    await manager.stop()
  })

  it('hides recalled messages when configured while retaining the recalled marker', async () => {
    const database = await createDatabase()
    const qq = new TombstonePlatform()
    const qqSession = { ...session, platformId: 'qq', platformSessionId: 'qq-hide-session' }
    const registry = platformsOf([['qq', qq] as const])
    const updateStore = new MemoryUpdateStoreBackend()
    const store = new MessageStore(database, undefined, updateStore)
    const sent: tl.TypeUpdates[] = []
    await database.create('mtproto_auth_binding', {
      authKeyId: '0011223344556677', platformId: qqSession.platformId,
      platformSessionId: qqSession.platformSessionId,
    })
    const updates = new UpdateManager({
      database, platforms: registry, store, updateStore, recalledMessageMode: 'hide',
      sendUpdate: (_authKeyId, update) => { sent.push(update); return 1 },
    })
    const manager = new PlatformSubscriptionManager(database, registry, store, {
      onCommit: (activeSession, event, options) => updates.publish(activeSession, event, options),
      recalledMessageMode: 'hide',
    })
    const conversation: IMConversation = { id: 'hide-room', kind: 'group', title: 'Hide room' }
    const message = incoming('qq-hide-target', conversation.id)
    await manager.ensure(qqSession)
    await qq.emit({ type: 'message', conversation, message })
    await qq.emit({ type: 'message-delete', eventId: 'qq-hide', conversation, messageIds: [message.id], timestamp: 2 })
    expect((sent.at(-1) as tl.RawUpdates).updates[0]?._).toBe('updateDeleteChannelMessages')
    await expect(database.get('mtproto_im_message', {})).resolves.toMatchObject([{
      deleted: true, recalled: true,
    }])
    await manager.stop()
  })

  it('subscribes once, persists before resolving, and can stop and restart one platform', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Push room' }

    await Promise.all([manager.ensure(session), manager.ensure(session), manager.ensure(session)])
    expect(platform.subscribeCalls).toBe(1)
    await platform.emit({ type: 'message', conversation, message: incoming('event-1') })

    expect(await store.readHistory(session.platformSessionId, conversation.id)).toMatchObject([
      { id: 'event-1', conversationId: 'room', content: { parts: [{ type: 'text', text: 'message-event-1' }] } },
    ])
    await manager.stopPlatform(session.platformId)
    expect(platform.unsubscribeCalls).toBe(1)
    await manager.ensure(session)
    expect(platform.subscribeCalls).toBe(2)
    await manager.stop()
    expect(platform.unsubscribeCalls).toBe(2)
  })

  it('serializes concurrent callback deliveries and deduplicates repeated platform IDs', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)
    const conversation: IMConversation = { id: 'channel', kind: 'channel', title: 'Channel' }
    await manager.ensure(session)

    await Promise.all([
      platform.emit({ type: 'message', conversation, message: incoming('1', 'channel') }),
      platform.emit({ type: 'message', conversation, message: incoming('2', 'channel') }),
      platform.emit({ type: 'message', conversation, message: incoming('2', 'channel') }),
    ])
    expect((await store.readHistory(session.platformSessionId, 'channel')).map((message) => message.id))
      .toEqual(['2', '1'])
    await manager.stop()
  })

  it('serializes locally produced replacement events with subscribed platform events', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: IMEvent[] = []
    const deliveryOptions: unknown[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value, options) => {
        committed.push(value.event)
        deliveryOptions.push(options)
        return {
          _: 'updates', updates: [], users: [], chats: [],
          date: value.event.type === 'message-delete' ? 1 : 2,
          seq: value.event.type === 'message-delete' ? 1 : 2,
        } satisfies tl.RawUpdates
      },
    })
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
    await manager.ensure(session)
    await platform.emit({ type: 'message', conversation, message: incoming('original') })
    committed.length = 0
    deliveryOptions.length = 0

    const replacement = {
      ...incoming('replacement'), outgoing: true, senderId: 'self',
      content: { parts: [{ type: 'text' as const, text: 'replacement body' }] },
    }
    const options = { excludeAuthKeyId: 'requester', deliveredViaRpc: true }
    const published = await Promise.all([
      manager.ingestLocalEvent(session, {
        type: 'message-delete', eventId: 'local-edit:original:replacement', conversation,
        messageIds: ['original'], timestamp: 2,
      }, options),
      manager.ingestLocalEvent(session, { type: 'message', conversation, message: replacement }, options),
    ])

    expect(committed.map((event) => event.type)).toEqual(['message-delete', 'message'])
    expect(deliveryOptions).toEqual([options, options])
    expect(published).toMatchObject([{ _: 'updates', seq: 1 }, { _: 'updates', seq: 2 }])
    expect(await store.readHistory(session.platformSessionId, conversation.id)).toMatchObject([
      { id: 'replacement', content: { parts: [{ type: 'text', text: 'replacement body' }] } },
    ])
    await manager.stop()
  })

  it('commits platform read events only after resolving their stored Telegram boundary', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: unknown[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, event) => { committed.push(event) },
    })
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
    await manager.ensure(session)
    await platform.emit({ type: 'message', conversation, message: incoming('1') })
    await platform.emit({ type: 'message', conversation, message: incoming('2') })
    committed.length = 0

    await platform.emit({ type: 'read', conversationId: 'room', upToMessageId: '1' })

    expect(committed).toMatchObject([{
      event: { type: 'read', conversationId: 'room', upToMessageId: '1' },
      result: { conversation: { id: 'room' }, message: { id: '1' }, unreadCount: 1 },
    }])
    expect(await store.listDialogs(session.platformSessionId)).toMatchObject([{
      conversation: { id: 'room' }, unreadCount: 1,
    }])
    committed.length = 0
    await platform.emit({ type: 'read', conversationId: 'room', upToMessageId: 'missing' })
    expect(committed).toEqual([])
    await manager.stop()
  })

  it('serializes one thousand concurrent pushed messages without dropping database projections', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const manager = new PlatformSubscriptionManager(
      database, platformsOf([['push', platform]]), new MessageStore(database),
    )
    const conversation: IMConversation = { id: 'burst-group', kind: 'group', title: 'Burst Group' }
    await manager.ensure(session)

    await Promise.all(Array.from({ length: 1_000 }, (_, index) => platform.emit({
      type: 'message',
      conversation,
      message: incoming(String(index + 1), conversation.id),
    })))

    expect(await database.get('mtproto_im_message', {})).toHaveLength(1_000)
    expect(await database.get('mtproto_im_message_alias', {})).toHaveLength(1_000)
    expect(await database.get('mtproto_tl_message_part', {})).toHaveLength(1_000)
    await manager.stop()
  })

  it('starts subscriptions for active persisted sessions only', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    await database.create('mtproto_platform_session', {
      id: session.platformSessionId, platformId: session.platformId, userId: 'self', credentials: {}, metadata: {},
      active: true, createdAt: new Date(),
    })
    await database.create('mtproto_platform_session', {
      id: 'inactive', platformId: session.platformId, userId: 'self', credentials: {}, metadata: {},
      active: false, createdAt: new Date(),
    })
    await database.create('mtproto_auth_session', {
      id: 'active-auth', virtualPhone: '888123456789012', totpSecret: '11'.repeat(20),
      platformId: session.platformId, platformSessionId: session.platformSessionId,
    })
    const manager = new PlatformSubscriptionManager(
      database, platformsOf([['push', platform]]), new MessageStore(database),
    )
    await manager.startActiveSessions()
    expect(platform.subscribeCalls).toBe(1)
    expect(platform.subscribedSession).toMatchObject({
      platformSessionId: session.platformSessionId,
      virtualPhone: '888123456789012',
    })
    await manager.stop()
  })
  it('recovers messages missed before subscription startup through the committed update pipeline', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'restart-room', kind: 'group', title: 'Restart room' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('1', conversation.id))
    platform.getDialogs = vi.fn(async () => ({
      dialogs: [{ conversation, unreadCount: 2, lastMessage: incoming('3', conversation.id) }],
    }))
    platform.getHistory = vi.fn(async () => ({
      messages: [incoming('3', conversation.id), incoming('2', conversation.id)],
    }))
    const committed: Array<{ event: IMEvent }> = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, event) => { committed.push(event) },
    })

    await manager.ensure(session)
    await vi.waitFor(() => expect(committed).toHaveLength(2))

    expect(committed.map(({ event }) => event.type === 'message' ? event.message.id : event.type))
      .toEqual(['2', '3'])
    expect(committed.map(({ event }) => event.type === 'message' ? event.delivery : undefined))
      .toEqual(['recovery', 'recovery'])
    await expect(store.readHistory(session.platformSessionId, conversation.id, { limit: 10 }))
      .resolves.toMatchObject([{ id: '3' }, { id: '2' }, { id: '1' }])
    await manager.stop()
  })

})

describe('PlatformDataService', () => {
  it('serves persisted dialogs when the upstream bridge is temporarily unavailable', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'offline-dialog-room', kind: 'group', title: 'Offline dialog' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('stored-latest', conversation.id))
    platform.getDialogs = vi.fn(async () => { throw new Error('upstream kernel is not ready') })
    const data = new PlatformDataService(platform, session, store)

    await expect(data.getDialogsPage({ limit: 100 })).resolves.toMatchObject({
      total: 1,
      dialogs: [{
        conversation: { id: conversation.id, title: conversation.title },
        lastMessage: { id: 'stored-latest' },
      }],
    })
  })

  it('waits for the authoritative upstream page instead of returning stale persisted dialogs', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'slow-dialog-room', kind: 'group', title: 'Slow dialog' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('stored-latest', conversation.id))
    const release = Promise.withResolvers<void>()
    platform.getDialogs = vi.fn(async () => {
      await release.promise
      return { dialogs: [{ conversation, unreadCount: 0, lastMessage: incoming('fresh-latest', conversation.id) }] }
    })
    const data = new PlatformDataService(platform, session, store)

    let settled = false
    const pending = data.getDialogsPage({ limit: 100 }).finally(() => { settled = true })
    await vi.waitFor(() => expect(platform.getDialogs).toHaveBeenCalledOnce())
    expect(settled).toBe(false)
    release.resolve()

    await expect(pending).resolves.toMatchObject({
      dialogs: [{ lastMessage: { id: 'fresh-latest' } }],
    })
  })

  it('waits for dialog persistence before returning a fresh page', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'replay-backlog-room', kind: 'group', title: 'Replay backlog' }
    const store = new MessageStore(database)
    const release = Promise.withResolvers<void>()
    vi.spyOn(store, 'ingestDialogs').mockImplementation(async () => release.promise)
    platform.getDialogs = vi.fn(async () => ({
      dialogs: [{ conversation, unreadCount: 0, lastMessage: incoming('fresh-latest', conversation.id) }],
    }))
    const data = new PlatformDataService(platform, session, store)

    let settled = false
    const pending = data.getDialogsPage({ limit: 100 }).finally(() => { settled = true })
    await vi.waitFor(() => expect(store.ingestDialogs).toHaveBeenCalledOnce())
    await Promise.resolve()
    expect(settled).toBe(false)
    release.resolve()
    await expect(pending).resolves.toMatchObject({
      dialogs: [{ lastMessage: { id: 'fresh-latest' } }],
    })
  })

  it('deduplicates duplicate upstream dialog rows before durable upsert', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'duplicate-dialog-room', kind: 'group', title: 'Duplicate' }
    platform.getDialogs = vi.fn(async () => ({
      dialogs: [
        { conversation, unreadCount: 1, lastMessage: incoming('1', conversation.id) },
        { conversation, unreadCount: 2, lastMessage: incoming('2', conversation.id) },
      ],
    }))
    const store = new MessageStore(database)
    const data = new PlatformDataService(platform, session, store)

    await expect(data.getDialogsPage({ limit: 100 })).resolves.toMatchObject({
      dialogs: [{ conversation: { id: conversation.id }, unreadCount: 2, lastMessage: { id: '2' } }],
    })
    await expect(store.readDialogs(session.platformSessionId, [conversation.id]))
      .resolves.toMatchObject([{ unreadCount: 2, lastMessage: { id: '2' } }])
  })

  it('keeps dialog preview and opened history on the same recovered latest message', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'consistent-room', kind: 'group', title: 'Consistent room' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('1', conversation.id))
    platform.getDialogs = vi.fn(async () => ({
      dialogs: [{ conversation, unreadCount: 2, lastMessage: incoming('3', conversation.id) }],
    }))
    platform.getHistory = vi.fn(async () => ({
      messages: [incoming('3', conversation.id), incoming('2', conversation.id)],
    }))
    const recovered: string[] = []
    const data = new PlatformDataService(
      platform, session, store, undefined,
      async (event) => {
        if (event.type !== 'message') return
        recovered.push(event.message.id)
        await store.ingest(session, event.conversation, event.message)
      },
    )

    const dialogs = await data.getDialogsPage({ limit: 100 })
    const history = await data.getHistory(conversation.id, { limit: 10 })

    await vi.waitFor(() => expect(recovered).toEqual(['2', '3']))
    expect(dialogs.dialogs[0]?.lastMessage?.id).toBe('3')
    expect(history.messages[0]?.id).toBe('3')
    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]?.lastMessage?.id).toBe('3')
  })

  it('opens a persisted peer dialog without waiting for an upstream dialog refresh', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    platform.getDialogs = vi.fn(async () => { throw new Error('slow upstream dialogs must not be used') })
    const conversation: IMConversation = { id: 'stored-peer-room', kind: 'group', title: 'Stored peer' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('stored-latest', conversation.id))
    const rpc = new DialogRpc(platform, session, store)

    const result = await rpc.getPeerDialogs({
      _: 'messages.getPeerDialogs',
      peers: [{
        _: 'inputDialogPeer',
        peer: { _: 'inputPeerChannel', channelId: rpc.peerTlId(conversation.id), accessHash: Long.ONE },
      }],
    })

    expect(result).toMatchObject({
      dialogs: [{ peer: { _: 'peerChannel' } }],
      messages: [{ _: 'message', message: 'message-stored-latest' }],
    })
    expect(platform.getDialogs).not.toHaveBeenCalled()
  })

  it('materializes a deep Android channel page at its add_offset=-1 anchor', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'android-page-room', kind: 'group', title: 'Android page room' }
    const messages = Array.from({ length: 120 }, (_, index): IMMessage => ({
      id: `history-${120 - index}`,
      conversationId: conversation.id,
      senderId: 'alice',
      sender: { id: 'alice', firstName: 'Alice' },
      timestamp: 120 - index,
      content: { parts: [{ type: 'text', text: `history ${120 - index}` }] },
    }))
    const store = new MessageStore(database)
    await store.ingestMany(session, conversation, messages, { allocation: 'history' })
    platform.getDialogs = async () => ({
      dialogs: [{ conversation, unreadCount: 0, lastMessage: messages[0] }],
    })
    platform.getHistory = async () => ({ messages: [] })
    const rpc = new DialogRpc(platform, session, store)
    const peer = {
      _: 'inputPeerChannel' as const,
      channelId: rpc.peerTlId(conversation.id),
      accessHash: Long.ONE,
    }
    const first = await rpc.getHistory({
      _: 'messages.getHistory', peer,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 50,
      maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages
    const anchor = first.messages.at(-1)?.id
    expect(anchor).toBeGreaterThan(0)

    const second = await rpc.getHistory({
      _: 'messages.getHistory', peer,
      offsetId: anchor!, offsetDate: 0, addOffset: -1, limit: 50,
      maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages

    expect(second.messages).toHaveLength(50)
    expect(second.messages.every((message) => message.id <= anchor!)).toBe(true)
    expect(second.messages[0]?.id).toBe(anchor)
    expect(second.messages.at(-1)!.id).toBeLessThan(anchor!)
  })

  it('answers an unanchored first page with the newest messages when the store only knows the unread region', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'lagging-store-room', kind: 'group', title: 'Lagging store' }
    const build = (prefix: string, base: number, senderId: string): IMMessage[] =>
      Array.from({ length: 20 }, (_, index) => ({
        id: `${prefix}-${index}`,
        conversationId: conversation.id,
        senderId,
        sender: { id: senderId, firstName: senderId },
        timestamp: base + index,
        content: { parts: [{ type: 'text' as const, text: `${prefix} ${index}` }] },
      }))
    const stored = build('stored', 100, 'alice')
    const unreadWindow = build('unread', 200, 'bob')
    const latestWindow = build('latest', 300, 'carol')
    const store = new MessageStore(database)
    await store.ingestMany(session, conversation, stored, { allocation: 'history' })
    platform.getDialogs = async () => ({
      dialogs: [{ conversation, unreadCount: 5, lastMessage: latestWindow.at(-1) }],
    })
    // platform-qqnt 的现实行为：未锚定且没要 `latest` 的历史请求会被当成「未读窗口」。
    const queries: Array<Record<string, unknown>> = []
    platform.getHistory = async (_session, _conversation, query) => {
      queries.push({ ...query })
      return { messages: query?.latest ? latestWindow : unreadWindow }
    }
    const rpc = new DialogRpc(platform, session, store)
    const peer = {
      _: 'inputPeerChannel' as const,
      channelId: rpc.peerTlId(conversation.id),
      accessHash: Long.ONE,
    }

    const page = await rpc.getHistory({
      _: 'messages.getHistory', peer,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20,
      maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages

    expect(queries.some((query) => query.latest === true)).toBe(true)
    const newest = await store.findProjectedByPlatformId(
      session.platformSessionId, conversation.id, 'latest-19',
    )
    expect(page.messages[0]?.id).toBe(newest!.parts[0].tlMessageId)
  })

  it('fetches one requested history window at a time and persists both windows', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'history-room', kind: 'group', title: 'History room' }
    let dialogCalls = 0
    let historyCalls = 0
    platform.getDialogs = async (_session, query) => {
      dialogCalls++
      if (!query?.cursor) return {
        dialogs: [{ conversation, unreadCount: 4, lastMessage: incoming('2', conversation.id) }],
        nextCursor: 'dialogs-2',
        total: 347,
      }
      return { dialogs: [], nextCursor: undefined }
    }
    platform.getHistory = async (_session, _conversation, query) => {
      historyCalls++
      if (!query?.before) return { messages: [incoming('2', conversation.id)], nextCursor: 'history-2' }
      return { messages: [incoming('1', conversation.id)] }
    }
    const traces: Array<{ format: string, args: unknown[] }> = []
    const trace = (format: string, ...args: unknown[]) => traces.push({ format, args })
    const data = new PlatformDataService(
      platform, session, new MessageStore(database, undefined, undefined, trace), trace,
    )

    const dialogPage = await data.getDialogsPage()
    const dialogs = dialogPage.dialogs
    expect(dialogCalls).toBe(1)
    expect(dialogPage).toMatchObject({ total: 347, nextCursor: 'dialogs-2' })
    expect(dialogs).toMatchObject([{ conversation: { id: 'history-room' }, unreadCount: 4 }])
    await vi.waitFor(async () => expect(await database.get('mtproto_im_conversation', {
      platformConversationId: conversation.id,
    })).toHaveLength(1))
    const [persistedDialog] = await database.get('mtproto_im_conversation', { platformConversationId: conversation.id })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await data.getDialogsPage()
    const [unchangedDialog] = await database.get('mtproto_im_conversation', {
      platformConversationId: conversation.id,
    })
    expect(unchangedDialog.updatedAt).toEqual(persistedDialog.updatedAt)
    const history = await data.getHistory(conversation.id)
    expect(historyCalls).toBe(1)
    expect(history.messages.map((message) => message.id)).toEqual(['2'])
    expect(traces).toEqual(expect.arrayContaining([
      expect.objectContaining({
        format: expect.stringContaining('message store write profile operation=%s queueWaitMs=%d executeMs=%d'),
        args: expect.arrayContaining(['history-ingest']),
      }),
      expect.objectContaining({
        format: expect.stringContaining('history data profile conversation=%s'),
        args: expect.arrayContaining([conversation.id]),
      }),
    ]))
    await data.getHistory(conversation.id, { limit: 1, before: { id: '2', timestamp: 2 } })
    expect(historyCalls).toBe(2)
    expect(await database.get('mtproto_im_message', {})).toHaveLength(2)
  })

  it('reuses a jsonb-round-tripped page instead of rewriting unchanged messages', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = {
      id: 'jsonb-room', kind: 'group', title: 'Jsonb room',
      metadata: { qqGroupCode: '123', muted: false },
    }
    const preview: IMMessage = {
      ...incoming('5', conversation.id),
      content: {
        parts: [{
          type: 'text', text: 'hello', entities: [{ type: 'mention', offset: 0, length: 5, userId: 'self' }],
        }],
      },
      metadata: { qqMsgSeq: '5' },
    }
    // PostgreSQL returns jsonb keys ordered by length and then bytewise, so the
    // same payload read back from the durable column has a different key order
    // than the freshly built upstream payload.
    let reordered = false
    platform.getDialogs = async () => ({
      dialogs: [{
        conversation: reordered ? reorderJsonKeys(conversation) : conversation,
        unreadCount: 0,
        lastMessage: reordered ? reorderJsonKeys(preview) : preview,
      }],
    })
    platform.getHistory = async () => ({ messages: [reordered ? reorderJsonKeys(preview) : preview] })
    const store = new MessageStore(database)
    const data = new PlatformDataService(platform, session, store)

    await data.getDialogsPage()
    await data.getHistory(conversation.id, { limit: 50 })
    reordered = true
    const ingestDialogs = vi.spyOn(store, 'ingestDialogs')
    const upsert = vi.spyOn(database, 'upsert')
    const set = vi.spyOn(database, 'set')

    const secondDialogs = await data.getDialogsPage()
    const secondHistory = await data.getHistory(conversation.id, { limit: 50 })

    expect(secondDialogs.dialogs).toMatchObject([{ conversation: { id: conversation.id }, unreadCount: 0 }])
    expect(secondHistory.messages.map((message) => message.id)).toEqual([preview.id])
    // Rewriting the same page must not rewrite the dialog row or its messages.
    expect(ingestDialogs).not.toHaveBeenCalled()
    expect(upsert.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    expect(set.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    const [stored] = await database.get('mtproto_im_message', { primaryPlatformMessageId: preview.id })
    expect(stored.text).toBe('hello')
    expect(await database.get('mtproto_tl_message_part', {})).toHaveLength(1)
  })

  it('keeps dialog pages unchanged when stored previews carry store-owned fields', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'durable-dialog', kind: 'group', title: 'Durable dialog' }
    const preview = incoming('9', conversation.id)
    platform.getDialogs = async () => ({
      dialogs: [{ conversation, unreadCount: 2, lastMessage: preview }],
    })
    const store = new MessageStore(database)
    const data = new PlatformDataService(platform, session, store)
    await data.getDialogsPage()
    const [stored] = await database.get('mtproto_im_message', { primaryPlatformMessageId: preview.id })
    // Reaction persistence stores its own selection on the same row.
    await database.set('mtproto_im_message', { id: stored.id }, {
      reactionMaxSelected: 20,
    })
    const ingestDialogs = vi.spyOn(store, 'ingestDialogs')

    const page = await data.getDialogsPage()

    expect(page.dialogs).toMatchObject([{ conversation: { id: conversation.id }, unreadCount: 2 }])
    expect(ingestDialogs).not.toHaveBeenCalled()
  })

  it('serves push-only history exclusively from previously ingested events', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const conversation: IMConversation = { id: 'push-room', kind: 'channel', title: 'Push only' }
    await store.ingest(session, conversation, incoming('9', conversation.id))
    const data = new PlatformDataService(platform, session, store)

    expect(await data.getDialogs()).toMatchObject([{ conversation: { id: 'push-room', kind: 'channel' } }])
    expect((await data.getHistory(conversation.id)).messages.map((message) => message.id)).toEqual(['9'])
  })

  it('syncs an upstream history page without performing a discarded stored read', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'sync-room', kind: 'group', title: 'Sync room' }
    platform.getHistory = async () => ({ messages: [incoming('7', conversation.id)] })
    const store = new MessageStore(database)
    await store.upsertConversation(session, conversation)
    const readHistory = vi.spyOn(store, 'readHistory')
    const data = new PlatformDataService(platform, session, store)

    await data.syncHistory(conversation.id, { limit: 50 })

    expect(readHistory).not.toHaveBeenCalled()
    expect(await database.get('mtproto_im_message', {})).toHaveLength(1)
    await expect(data.getHistory(conversation.id, { limit: 50 }))
      .resolves.toMatchObject({ messages: [{ id: '7' }] })
    expect(readHistory).toHaveBeenCalledOnce()
  })

  it('coalesces concurrent history syncs but revalidates the next sequential read', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'revalidated-room', kind: 'group', title: 'Revalidated room' }
    const store = new MessageStore(database)
    await store.upsertConversation(session, conversation)
    const getHistory = vi.fn(async () => ({ messages: [incoming('8', conversation.id)] }))
    platform.getHistory = getHistory
    const data = new PlatformDataService(platform, session, store)

    await Promise.all([
      data.syncHistory(conversation.id, { limit: 50 }),
      data.syncHistory(conversation.id, { limit: 50 }),
      data.syncHistory(conversation.id, { limit: 50 }),
    ])
    expect(getHistory).toHaveBeenCalledOnce()
    expect(await database.get('mtproto_im_message', {})).toHaveLength(1)

    await data.syncHistory(conversation.id, { limit: 50 })
    expect(getHistory).toHaveBeenCalledTimes(2)
  })

  it('checks an upstream history page for recovery candidates in one bulk lookup', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'bulk-history-room', kind: 'group', title: 'Bulk history' }
    const stored = Array.from({ length: 40 }, (_, index) => ({
      ...incoming(String(index + 1), conversation.id),
      sourceIds: [`alias-${index + 1}`],
    }))
    const store = new MessageStore(database)
    await store.ingestMany(session, conversation, stored, { allocation: 'history' })
    const latest = {
      ...incoming('41', conversation.id),
      sourceIds: ['alias-41'],
    }
    platform.getHistory = vi.fn(async () => ({ messages: [latest, ...stored.slice().reverse()] }))
    const readExisting = vi.spyOn(store, 'readExistingPlatformMessageIds')
    const findProjected = vi.spyOn(store, 'findProjectedByPlatformId')
    const recovered: string[] = []
    const data = new PlatformDataService(
      platform, session, store, undefined,
      async (event) => {
        if (event.type !== 'message') return
        recovered.push(event.message.id)
        await store.ingest(session, event.conversation, event.message)
      },
    )

    await data.syncHistory(conversation.id, { limit: 50 })

    expect(readExisting).toHaveBeenCalledOnce()
    expect(readExisting.mock.calls[0]?.[2]).toHaveLength(82)
    expect(findProjected).not.toHaveBeenCalled()
    expect(recovered).toEqual(['41'])
    await expect(store.readHistory(session.platformSessionId, conversation.id, { limit: 50 }))
      .resolves.toHaveLength(41)
  })

  it('revalidates every exact and anchored history window', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'fresh-room', kind: 'group', title: 'Fresh room' }
    const store = new MessageStore(database)
    await store.upsertConversation(session, conversation)
    const getHistory = vi.fn<NonNullable<IMPlatform['getHistory']>>(
      async () => ({ messages: [incoming('8', conversation.id)] }),
    )
    platform.getHistory = getHistory
    const data = new PlatformDataService(platform, session, store)

    await data.syncHistory(conversation.id, { limit: 50 })
    await data.syncHistory(conversation.id, { limit: 50 })
    await data.syncHistory(conversation.id, {
      limit: 50,
      before: { id: '8', timestamp: 8 },
    })

    expect(getHistory).toHaveBeenCalledTimes(3)
    expect(getHistory.mock.calls[2]?.[2]).toMatchObject({ before: { id: '8', timestamp: 8 } })
  })

  it('does not mark a failed history sync as fresh', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'retry-room', kind: 'group', title: 'Retry room' }
    const store = new MessageStore(database)
    await store.upsertConversation(session, conversation)
    const getHistory = vi.fn()
      .mockRejectedValueOnce(new Error('temporary upstream failure'))
      .mockResolvedValueOnce({ messages: [incoming('9', conversation.id)] })
    platform.getHistory = getHistory
    const data = new PlatformDataService(platform, session, store)

    await expect(data.syncHistory(conversation.id, { limit: 50 }))
      .rejects.toThrow('temporary upstream failure')
    await expect(data.syncHistory(conversation.id, { limit: 50 })).resolves.toBeUndefined()

    expect(getHistory).toHaveBeenCalledTimes(2)
  })

  it('does not chase an upstream nextCursor during a single bridge read', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    let calls = 0
    platform.getDialogs = async () => {
      calls++
      return { dialogs: [], nextCursor: 'next' }
    }
    const data = new PlatformDataService(platform, session, new MessageStore(database))
    await expect(data.getDialogs()).resolves.toEqual([])
    expect(calls).toBe(1)
  })

  it('coalesces concurrent dialog reads within one session while keeping services independent', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'shared-dialog-room', kind: 'group', title: 'Shared' }
    const release = Promise.withResolvers<void>()
    const getDialogs = vi.fn(async () => {
      await release.promise
      return { dialogs: [{ conversation, unreadCount: 0, lastMessage: incoming('10', conversation.id) }] }
    })
    platform.getDialogs = getDialogs
    const store = new MessageStore(database)
    const ingestDialogs = vi.spyOn(store, 'ingestDialogs')
    const first = new PlatformDataService(platform, session, store)
    const second = new PlatformDataService(platform, session, store)

    const pages = Promise.all([
      first.getDialogsPage({ limit: 50 }),
      second.getDialogsPage({ limit: 50 }),
      first.getDialogsPage({ limit: 50 }),
    ])
    await vi.waitFor(() => expect(getDialogs).toHaveBeenCalledTimes(2))
    release.resolve()

    await expect(pages).resolves.toHaveLength(3)
    expect(ingestDialogs.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(ingestDialogs.mock.calls.length).toBeLessThanOrEqual(2)
    await vi.waitFor(async () => expect(await database.get('mtproto_im_message', {})).toHaveLength(1))
  })

  it('returns a fresh dialog page before slow missed-message recovery finishes', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const conversation: IMConversation = { id: 'background-recovery-room', kind: 'group', title: 'Background' }
    const store = new MessageStore(database)
    await store.ingest(session, conversation, incoming('1', conversation.id))
    platform.getDialogs = vi.fn(async () => ({
      dialogs: [{ conversation, unreadCount: 2, lastMessage: incoming('3', conversation.id) }],
    }))
    const recoveryStarted = Promise.withResolvers<void>()
    const releaseRecovery = Promise.withResolvers<void>()
    platform.getHistory = vi.fn(async () => {
      recoveryStarted.resolve()
      await releaseRecovery.promise
      return { messages: [incoming('3', conversation.id), incoming('2', conversation.id)] }
    })
    const recovered: string[] = []
    const data = new PlatformDataService(
      platform, session, store, undefined,
      async (event) => {
        if (event.type !== 'message') return
        recovered.push(event.message.id)
        await store.ingest(session, event.conversation, event.message)
      },
    )

    const [first, second] = await Promise.all([
      data.getDialogsPage({ limit: 100 }),
      data.getDialogsPage({ limit: 100 }),
    ])
    expect(first.dialogs[0]?.lastMessage?.id).toBe('3')
    expect(second).toBe(first)
    expect(platform.getDialogs).toHaveBeenCalledOnce()
    await recoveryStarted.promise
    expect(recovered).toEqual([])

    releaseRecovery.resolve()
    await vi.waitFor(() => expect(recovered).toEqual(['2', '3']))
    await expect(store.readHistory(session.platformSessionId, conversation.id, { limit: 10 }))
      .resolves.toMatchObject([{ id: '3' }, { id: '2' }, { id: '1' }])
  })

  it('does not return stale stored dialogs that are absent from an authoritative upstream page', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    await store.upsertConversation(session, { id: '1:legacy-user', kind: 'direct', title: 'Legacy' })
    platform.getDialogs = async () => ({
      dialogs: [{
        conversation: { id: 'raw-user', kind: 'direct', title: 'Current' },
        unreadCount: 0,
      }],
    })
    const data = new PlatformDataService(platform, session, store)

    expect((await data.getDialogs()).map((dialog) => dialog.conversation.id)).toEqual(['raw-user'])
  })

  it('includes cursor in the getDialogsPage SingleFlight dedup key', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const release = Promise.withResolvers<void>()
    platform.getDialogs = vi.fn(async () => { await release.promise; return { dialogs: [] } })
    const data = new PlatformDataService(platform, session, new MessageStore(database))
    const p1 = data.getDialogsPage({ limit: 10, cursor: 'a' })
    const p2 = data.getDialogsPage({ limit: 10, cursor: 'b' })
    const p3 = data.getDialogsPage({ limit: 10, cursor: 'a' })
    await vi.waitFor(() => expect(platform.getDialogs).toHaveBeenCalledTimes(2))
    expect(p3).toBe(p1)
    expect(p2).not.toBe(p1)
    release.resolve()
    await Promise.all([p1, p2, p3])
  })
})

describe('IMPlatformService', () => {
  it('publishes active session replacements and committed events to independent plugins', () => {
    const ctx = new Context()
    const service = new IMPlatformService(ctx)
    const first = new PushPlatform()
    const second = new PushPlatform()
    const replacement = { ...session, platformSessionId: 'session-two' }
    const lifecycle: Array<{ event: string, sessionId: string }> = []
    const committed: string[] = []
    ctx.on('im-platform/session', (event, binding) => {
      lifecycle.push({ event, sessionId: binding.session.platformSessionId })
    })
    ctx.on('im-platform/event-committed', (_activeSession, value) => {
      if (value.event.type === 'message') committed.push(value.event.message.id)
    })

    service.activateSession('push', first, session)
    service.activateSession('push', second, replacement)
    service.emitCommittedEvent(replacement, {
      event: {
        type: 'message', conversation: { id: 'room', kind: 'group', title: 'Room' },
        message: incoming('committed'),
      },
      result: {
        created: true,
        changed: true,
        projection: [],
        addedTlMessageIds: [],
        removedTlMessageIds: [],
        message: {
          id: 1,
          platformSessionId: replacement.platformSessionId,
          conversationId: 1,
          primaryPlatformMessageId: 'committed',
          senderUserId: 1,
          text: 'message-committed',
          content: {},
          timestamp: 1,
          outgoing: false,
          deleted: false,
          platformGroupId: null,
          metadata: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    } as CommittedPlatformEvent)
    service.deactivateSession('push', first)
    expect(service.sessions).toEqual([{ registrationId: 'push', platform: second, session: replacement }])
    service.deactivateSession('push', second)

    expect(lifecycle).toEqual([
      { event: 'activate', sessionId: 'session-one' },
      { event: 'deactivate', sessionId: 'session-one' },
      { event: 'activate', sessionId: 'session-two' },
      { event: 'deactivate', sessionId: 'session-two' },
    ])
    expect(committed).toEqual(['committed'])
    expect(service.sessions).toEqual([])
  })
})

describe('IMPlatformService registration', () => {
  it('rejects duplicate IDs and resolves independent adapters', () => {
    const service = new IMPlatformService(new Context())
    const first = new PushPlatform()
    service.register(first, 'push')
    expect(() => service.register(new PushPlatform(), 'push')).toThrow('duplicate IM platform ID')
    expect(service.require('push')).toBe(first)
    expect(() => service.require('missing')).toThrow('not registered')

    const second = new PushPlatform()
    const unregister = service.register(second, 'second')
    expect(service.ids).toEqual(['push', 'second'])
    unregister()
    expect(service.get('second')).toBeUndefined()
  })

  it('cold-syncs requests without requiring dialog history support', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const request: IMRequest = {
      id: 'cold-request', kind: 'group-join', state: 'pending',
      requester: { id: 'alice', firstName: 'Alice' },
      group: { id: 'group-1', kind: 'group', title: 'Group 1' },
    }
    platform.getRequests = vi.fn(async () => ({ requests: [request] }))
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)

    await manager.ensure(session)
    await vi.waitFor(async () => {
      expect(await store.getRequest(session.platformSessionId, 'cold-request')).toMatchObject({
        id: 'cold-request', state: 'pending',
      })
    })

    expect(platform.getRequests).toHaveBeenCalledWith(session, { limit: 500, cursor: undefined })
    await manager.stop()
  })

  it('does not let stale cold pending requests overwrite a live terminal request', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: IMEvent[] = []
    const cold = Promise.withResolvers<{ requests: IMRequest[] }>()
    platform.getRequests = vi.fn(async () => cold.promise)
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value) => { committed.push(value.event) },
    })
    const pending: IMRequest = {
      id: 'racing-request', kind: 'friend', state: 'pending', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    }

    await manager.ensure(session)
    await vi.waitFor(() => expect(platform.getRequests).toHaveBeenCalledTimes(1))
    await platform.emit({ type: 'request', request: { ...pending, state: 'accepted' } })
    cold.resolve({ requests: [pending] })
    await vi.waitFor(async () => {
      expect(await store.getRequest(session.platformSessionId, pending.id)).toMatchObject({ state: 'accepted' })
    })

    const [inboxMessage] = await store.readHistory(session.platformSessionId, 'bridge:request-inbox')
    expect(inboxMessage).toMatchObject({ metadata: { bridgeRequestId: pending.id } })
    expect(inboxMessage?.content.inlineKeyboard).toBeUndefined()
    expect((await store.readDialogs(session.platformSessionId, ['bridge:request-inbox']))[0]?.unreadCount).toBe(0)
    expect(committed.map((event) => event.type)).toEqual(['message'])
    await manager.stop()
  })

  it('cold-syncs each request ID once and stops on a repeated request cursor', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const first: IMRequest = {
      id: 'cursor-request-1', kind: 'friend', state: 'pending', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    }
    const second: IMRequest = {
      id: 'cursor-request-2', kind: 'group-join', state: 'pending', createdAt: 101,
      requester: { id: 'bob', firstName: 'Bob' },
      group: { id: 'group-2', kind: 'group', title: 'Group 2' },
    }
    platform.getRequests = vi.fn(async (_session, query) => query?.cursor
      ? { requests: [{ ...first, state: 'accepted' as const }, second], nextCursor: 'cursor-2' }
      : { requests: [first], nextCursor: 'cursor-2' })
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)

    await manager.ensure(session)
    await vi.waitFor(async () => {
      expect(await store.getRequest(session.platformSessionId, second.id)).toMatchObject({ state: 'pending' })
    })

    expect(platform.getRequests).toHaveBeenNthCalledWith(1, session, { limit: 500, cursor: undefined })
    expect(platform.getRequests).toHaveBeenNthCalledWith(2, session, { limit: 500, cursor: 'cursor-2' })
    expect(platform.getRequests).toHaveBeenCalledTimes(2)
    expect(await store.getRequest(session.platformSessionId, first.id)).toMatchObject({ state: 'accepted' })
    expect(await store.readHistory(session.platformSessionId, 'bridge:request-inbox')).toHaveLength(2)
    await manager.stop()
  })

  it('re-delivers an unchanged persisted request only through recovery events', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: IMEvent[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value) => { committed.push(value.event) },
    })
    const request: IMRequest = {
      id: 'recovery-request', kind: 'friend', state: 'accepted', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    }
    await store.ingestRequest(session, request)
    await manager.ensure(session)

    await manager.ingestLocalEvent(session, { type: 'request', request })
    expect(committed).toEqual([])
    await manager.ingestLocalEvent(session, { type: 'request', request, delivery: 'recovery' })

    expect(committed).toMatchObject([{
      type: 'message-edit', conversation: { id: 'bridge:request-inbox' }, message: {
        metadata: { bridgeRequestId: request.id },
      },
    }])
    expect((committed[0] as Extract<IMEvent, { type: 'message-edit' }>).message.content.inlineKeyboard)
      .toBeUndefined()
    await manager.stop()
  })

  it('persists and projects request events independently from system messages', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: any[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value) => { committed.push(value) },
    })
    const pending: IMRequest = {
      id: 'request-1', kind: 'friend', state: 'pending',
      requester: { id: 'alice', firstName: 'Alice' }, message: 'hello', createdAt: 100,
    }
    await manager.ensure(session)
    await platform.emit({ type: 'request', request: pending })

    expect(await database.get('mtproto_im_request', {
      platformSessionId: session.platformSessionId, platformRequestId: pending.id,
    })).toMatchObject([{ kind: 'friend', state: 'pending', request: pending }])
    expect(await store.readDialogs(session.platformSessionId, ['bridge:request-inbox'])).toMatchObject([{
      conversation: { id: 'bridge:request-inbox', metadata: { bridgeOwned: true, readOnly: true, requestInbox: true } },
      unreadCount: 1,
    }])
    expect(await store.readHistory(session.platformSessionId, 'bridge:request-inbox')).toMatchObject([{
      id: 'bridge:request:request-1', metadata: { bridgeRequestId: 'request-1' },
      content: { inlineKeyboard: { rows: [{ buttons: [{ text: '接受' }, { text: '拒绝' }] }] } },
    }])
    await platform.emit({ type: 'request', request: pending })
    await platform.emit({ type: 'request', request: { ...pending, state: 'accepted' } })

    expect(committed.map(({ event }) => event.type)).toEqual(['message', 'message-edit'])
    expect((await store.readHistory(session.platformSessionId, 'bridge:request-inbox'))[0].content.inlineKeyboard)
      .toBeUndefined()
    expect((await store.readDialogs(session.platformSessionId, ['bridge:request-inbox']))[0].unreadCount).toBe(1)
    await manager.stop()
  })

  it('persists canonical request state independently across sessions with a stable generated creation time', async () => {
    const database = await createDatabase()
    const store = new MessageStore(database)
    const initial: IMRequest = {
      id: 'stable-request', kind: 'friend', state: 'pending',
      requester: { id: 'alice', firstName: 'Alice' },
    }
    const otherSession = { ...session, platformSessionId: 'session-two' }

    const first = await store.upsertRequest(session, initial)
    expect(first).toMatchObject({ created: true, changed: true, previous: undefined })
    expect(first.request.createdAt).toEqual(expect.any(Number))
    expect(first.request.createdAt).toBeGreaterThan(0)
    const createdAt = first.request.createdAt

    const replay = await store.upsertRequest(session, initial)
    expect(replay).toMatchObject({ created: false, changed: false })
    expect(replay.request.createdAt).toBe(createdAt)
    const transitioned = await store.upsertRequest(session, { ...initial, state: 'accepted' })
    expect(transitioned).toMatchObject({
      created: false, changed: true, previous: { state: 'pending', createdAt },
      request: { state: 'accepted', createdAt },
    })
    await expect(store.upsertRequest(session, initial)).resolves.toMatchObject({
      changed: false, previous: { state: 'accepted' }, request: { state: 'accepted', createdAt },
    })
    await expect(store.upsertRequest(session, { ...initial, state: 'rejected' })).resolves.toMatchObject({
      changed: false, previous: { state: 'accepted' }, request: { state: 'accepted', createdAt },
    })

    await store.upsertRequest(otherSession, { ...initial, state: 'rejected' })
    await expect(store.getRequest(session.platformSessionId, initial.id)).resolves.toMatchObject({
      state: 'accepted', createdAt,
    })
    await expect(store.getRequest(otherSession.platformSessionId, initial.id)).resolves.toMatchObject({
      state: 'rejected', createdAt: expect.any(Number),
    })
  })

  it('repairs a request persisted before its inbox projection without duplicating the replay', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const committed: IMEvent[] = []
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store, {
      onCommit: (_session, value) => { committed.push(value.event) },
    })
    const request: IMRequest = {
      id: 'replay-request', kind: 'friend', state: 'pending',
      requester: { id: 'alice', firstName: 'Alice' },
    }
    await store.upsertRequest(session, request)
    await manager.ensure(session)

    await platform.emit({ type: 'request', request })
    await platform.emit({ type: 'request', request })

    expect(committed.map((event) => event.type)).toEqual(['message'])
    expect((await store.readHistory(session.platformSessionId, 'bridge:request-inbox'))).toHaveLength(1)
    expect((await store.readDialogs(session.platformSessionId, ['bridge:request-inbox']))[0]?.unreadCount).toBe(1)
    await manager.stop()
  })

  it('returns only the inbox at limit one while retaining the upstream dialog total', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    const inboxRequest: IMRequest = {
      id: 'dialog-request', kind: 'friend', state: 'pending', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    }
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)
    await manager.ensure(session)
    await platform.emit({ type: 'request', request: inboxRequest })
    const upstream = {
      conversation: { id: 'upstream-1', kind: 'direct' as const, title: 'Upstream 1' }, unreadCount: 0,
    }
    platform.getDialogs = vi.fn(async () => ({ dialogs: [upstream], total: 7, nextCursor: 'upstream-next' }))
    const data = new PlatformDataService(platform, session, store)

    await expect(data.getDialogsPage({ limit: 1 })).resolves.toMatchObject({
      dialogs: [{ conversation: { id: 'bridge:request-inbox' } }],
      total: 8,
      nextCursor: 'upstream-next',
    })
    await manager.stop()
  })

  it('starts the page after the inbox at the upstream homepage', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    const manager = new PlatformSubscriptionManager(database, platformsOf([['push', platform]]), store)
    await manager.ensure(session)
    await platform.emit({ type: 'request', request: {
      id: 'after-inbox-request', kind: 'friend', state: 'pending', createdAt: 100,
      requester: { id: 'alice', firstName: 'Alice' },
    } })
    platform.getDialogs = vi.fn(async () => ({ dialogs: [{
      conversation: { id: 'upstream-first', kind: 'direct' as const, title: 'Upstream first' }, unreadCount: 0,
    }], total: 1 }))
    const data = new PlatformDataService(platform, session, store)

    await expect(data.getDialogsPage({ limit: 2, afterId: 'bridge:request-inbox' })).resolves.toMatchObject({
      dialogs: [{ conversation: { id: 'upstream-first' } }], total: 2,
    })
    expect(platform.getDialogs).toHaveBeenCalledWith(session, { limit: 2, afterId: undefined })
    await manager.stop()
  })

  it('continues every bridge-owned system dialog before entering upstream pages', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    await store.upsertConversation(session, { id: 'bridge:botfather', kind: 'direct', title: 'BotFather', metadata: { bridgeOwned: true } })
    await store.upsertConversation(session, { id: 'bridge:bot:one', kind: 'direct', title: 'Bot One', metadata: { bridgeOwned: true } })
    await store.upsertConversation(session, { id: 'bridge:bot:two', kind: 'direct', title: 'Bot Two', metadata: { bridgeOwned: true } })
    platform.getDialogs = vi.fn(async () => ({ dialogs: [
      { conversation: { id: 'upstream-1', kind: 'direct' as const, title: 'Upstream 1' }, unreadCount: 0 },
      { conversation: { id: 'upstream-2', kind: 'direct' as const, title: 'Upstream 2' }, unreadCount: 0 },
    ], total: 2 }))
    const data = new PlatformDataService(platform, session, store)
    const first = await data.getDialogsPage({ limit: 1 })
    const second = await data.getDialogsPage({ limit: 1, afterId: first.dialogs[0].conversation.id })
    const third = await data.getDialogsPage({ limit: 1, afterId: second.dialogs[0].conversation.id })
    const upstream = await data.getDialogsPage({ limit: 2, afterId: third.dialogs[0].conversation.id })
    expect([first, second, third].map((page) => page.dialogs[0].conversation.id)).toEqual([
      'bridge:bot:two', 'bridge:bot:one', 'bridge:botfather',
    ])
    expect(first.total).toBe(5)
    expect(upstream.dialogs.map((dialog) => dialog.conversation.id)).toEqual(['upstream-1', 'upstream-2'])
  })

  it('paginates more than 500 bridge-owned dialogs without duplicates', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    for (let index = 0; index < 501; index++) {
      await store.upsertConversation(session, {
        id: `bridge:bot:${String(index).padStart(3, '0')}`,
        kind: 'direct', title: `Bot ${index}`, metadata: { bridgeOwned: true, localOnly: true },
      })
    }
    const sameSecond = new Date(1_700_000_000_000)
    for (const conversation of await database.get('mtproto_im_conversation', { platformSessionId: session.platformSessionId })) {
      await database.set('mtproto_im_conversation', { id: conversation.id }, { updatedAt: sameSecond })
    }
    platform.getDialogs = vi.fn(async () => ({ dialogs: [
      { conversation: { id: 'upstream-1', kind: 'direct' as const, title: 'Upstream 1' }, unreadCount: 0 },
    ], total: 1 }))
    const data = new PlatformDataService(platform, session, store)
    const first = await data.getDialogsPage({ limit: 501 })
    expect(first.dialogs).toHaveLength(501)
    expect(new Set(first.dialogs.map((dialog) => dialog.conversation.id)).size).toBe(501)
    expect(first.dialogs.every((dialog) => dialog.conversation.metadata?.bridgeOwned === true)).toBe(true)
    expect(first.total).toBe(502)

    const localFirstPage = await data.getDialogsPage({ limit: 100 })
    const localSecondPage = await data.getDialogsPage({
      limit: 100, afterId: localFirstPage.dialogs.at(-1)!.conversation.id,
    })
    expect(localSecondPage.dialogs).toHaveLength(100)
    expect(localSecondPage.total).toBe(502)

    const upstream = await data.getDialogsPage({ limit: 1, afterId: first.dialogs.at(-1)!.conversation.id })
    expect(upstream.dialogs.map((dialog) => dialog.conversation.id)).toEqual(['upstream-1'])
    expect(platform.getDialogs).toHaveBeenLastCalledWith(session, { limit: 1, afterId: undefined })
  })

  it('increments unreadCount for live incoming messages without double-counting recovery deliveries', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    const store = new MessageStore(database)
    const manager = new PlatformSubscriptionManager(database, platformsOf([[session.platformId, platform]]), store)
    const conversation: IMConversation = { id: 'dm-unread', kind: 'direct', title: 'DM Unread' }
    await manager.ensure(session)

    await platform.emit({ type: 'message', conversation, message: incoming('m1', conversation.id) })
    await platform.emit({ type: 'message', conversation, message: incoming('m2', conversation.id) })
    await platform.emit({
      type: 'message', delivery: 'recovery', conversation, message: incoming('m3', conversation.id),
    })

    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]?.unreadCount).toBe(2)
    await manager.stop()
  })

  it('publishes an upstream read recovery event when dialog refresh sees unreadCount drop to zero', async () => {
    const database = await createDatabase()
    const platform = new PushPlatform()
    platform.capabilities.history = true
    const store = new MessageStore(database)
    const conversation: IMConversation = { id: 'qq-read-sync', kind: 'group', title: 'QQ Read Sync' }
    const latest = incoming('m1', conversation.id)
    await store.ingestDialogs(session, [{ conversation, unreadCount: 1, lastMessage: latest }])

    platform.getDialogs = vi.fn(async () => ({
      dialogs: [{ conversation, unreadCount: 0, lastMessage: latest }],
    }))
    const recovered: IMEvent[] = []
    const data = new PlatformDataService(
      platform, session, store, undefined,
      async (event) => { recovered.push(event) },
    )

    await data.getDialogsPage({ limit: 100 })
    await vi.waitFor(() => expect(recovered).toEqual([{
      type: 'read',
      conversationId: conversation.id,
      upToMessageId: latest.id,
      clearMentions: true,
    }]))
  })
})
