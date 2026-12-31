import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import type { IMConversation, IMEvent, IMMessage, IMPlatform, PlatformCapabilities, PlatformSession, Unsubscribe } from './platform.js'
import { IMPlatformService } from './platform-service.js'
import { PlatformSubscriptionManager } from './platform-subscriptions.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import { SessionIndex } from './rpc/index.js'
import { UpdateManager } from './update-manager.js'

const capabilities: PlatformCapabilities = {
  history: false,
  send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
  conversations: { groups: true, channels: true, subchannels: false },
}

class ContactsPlatform implements IMPlatform {
  readonly capabilities = capabilities
  private handler?: (event: IMEvent) => void | Promise<void>

  constructor(readonly getContacts: IMPlatform['getContacts']) {}

  async subscribe(_session: PlatformSession, handler: (event: IMEvent) => void | Promise<void>): Promise<Unsubscribe> {
    this.handler = handler
    return async () => { this.handler = undefined }
  }

  async emit(event: IMEvent): Promise<void> {
    if (!this.handler) throw new Error('platform session is not subscribed')
    await this.handler(event)
  }

  async sendMessage(): Promise<IMMessage> { throw new Error('send is disabled') }
}

const session: PlatformSession = {
  platformId: 'contacts-e2e', platformSessionId: 'contacts-e2e-session', userId: 'self',
  credentials: {}, metadata: {},
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createBridge(platform: ContactsPlatform) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  const updateStore = new MemoryUpdateStoreBackend()
  const store = new MessageStore(ctx.database, undefined, updateStore)
  const platforms = new IMPlatformService(ctx)
  platforms.register(platform, session.platformId)
  const projection = new MessageProjectionPipeline(ctx)
  const updates = new UpdateManager({
    database: ctx.database,
    platforms,
    store,
    updateStore,
    sendUpdate: () => 1,
    messageProjection: projection,
    sharedStates: new Map([[session.platformSessionId, new SessionIndex()]]),
  })
  const subscriptions = new PlatformSubscriptionManager(ctx.database, platforms, store, {
    onCommit: (committedSession, committedEvent) => updates.publish(committedSession, committedEvent),
    onSessionActivated: (activeSession) => { void updates.warmContacts(activeSession) },
  })
  disposals.push(() => subscriptions.stop())
  await subscriptions.ensure(session)
  return { ctx, store, updates, subscriptions, platforms }
}

function messageEvent(conversation: IMConversation, id: string, timestamp: number): IMEvent {
  return {
    type: 'message',
    conversation,
    message: {
      id, conversationId: conversation.id, senderId: 'alice', timestamp,
      sender: { id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } },
      content: { parts: [{ type: 'text', text: id }] },
    },
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ])
}

describe('contacts hydration while publishing live updates', () => {
  it('delivers live events through a slow contacts fetch without waiting for the address book', async () => {
    let releaseContacts!: () => void
    const contactsGate = new Promise<void>((resolve) => { releaseContacts = resolve })
    const getContacts = vi.fn(async () => {
      await contactsGate
      return { users: [{ id: 'alice', firstName: 'Alice', metadata: { qq: '1345040061' } }] }
    })
    const { platforms } = await createBridge(new ContactsPlatform(getContacts))
    const conversation: IMConversation = {
      id: '1:alice', kind: 'direct', title: 'Alice', metadata: { qqPeerUid: 'alice', qq: '1345040061' },
    }
    // Activation starts the address book warmup, which is still waiting for the upstream response.
    expect(getContacts).toHaveBeenCalledTimes(1)
    const platform = platforms.require(session.platformId) as ContactsPlatform
    await withTimeout(platform.emit(messageEvent(conversation, 'live-1', 100)), 500, 'live message')
    await withTimeout(platform.emit(messageEvent(conversation, 'live-2', 101)), 500, 'second live message')
    expect(getContacts).toHaveBeenCalledTimes(1)
    releaseContacts()
  })

  it('backs off a failed contacts warmup across published events and difference requests', async () => {
    const getContacts = vi.fn(async () => { throw new Error('QQNT bridge request timed out after 20000ms') })
    const { platforms, updates } = await createBridge(new ContactsPlatform(getContacts))
    const conversation: IMConversation = {
      id: '1:alice', kind: 'direct', title: 'Alice', metadata: { qqPeerUid: 'alice', qq: '1345040061' },
    }
    const platform = platforms.require(session.platformId) as ContactsPlatform
    await withTimeout(platform.emit(messageEvent(conversation, 'failed-1', 100)), 500, 'first live message')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getContacts).toHaveBeenCalledTimes(1)

    await withTimeout(platform.emit(messageEvent(conversation, 'failed-2', 101)), 500, 'second live message')
    const difference = await withTimeout(updates.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
    } as tl.updates.RawGetDifferenceRequest, session), 500, 'getDifference')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getContacts).toHaveBeenCalledTimes(1)
    expect(['updates.difference', 'updates.differenceEmpty', 'updates.differenceSlice']).toContain(difference._)
  })
})
