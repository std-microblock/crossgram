import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import Server from '@cordisjs/plugin-server'
import Timer from '@cordisjs/plugin-timer'
import {
  ACCOUNT_UPDATE_SCOPE, defineModels, IMPlatformService, MessageStore, SystemPeerService, UpdateManager,
  type IMEvent, type PlatformSession,
} from '@mtproto-relay/bridge'
import * as telegramBotApi from './index.js'

const owner: PlatformSession = { platformId: 'static', platformSessionId: 'owner-session', userId: 'owner', credentials: {}, metadata: {} }
const other: PlatformSession = { ...owner, platformSessionId: 'other-session', userId: 'other' }
const platform = { capabilities: { history: false, send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 }, conversations: { groups: false, channels: false, subchannels: false } }, async subscribe() { return () => {} }, async sendMessage() { throw new Error('unused') } }
const fixtures: Array<() => Promise<void>> = []
afterEach(async () => Promise.all(fixtures.splice(0).map((stop) => stop())))

async function createFixture() {
  const ctx = new Context()
  const timer = ctx.plugin(Timer)
  const database = ctx.plugin(Database)
  const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
  const server = ctx.plugin(Server, { host: '127.0.0.1', port: 0 })
  await Promise.all([timer, database, sqlite, server])
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  await ctx.database.create('mtproto_platform_session', {
    id: owner.platformSessionId, platformId: owner.platformId, userId: owner.userId,
    credentials: {}, metadata: {}, active: true, createdAt: new Date(),
  })
  let imPlatform!: IMPlatformService
  const events: IMEvent[] = []
  let peers!: SystemPeerService
  const bridge = await ctx.plugin({
    inject: ['database'],
    apply(sctx) {
      imPlatform = new IMPlatformService(sctx)
      peers = new SystemPeerService(sctx, async (_session, event) => { events.push(event) })
    },
  }).await()
  imPlatform.activateSession('static', platform, owner)
  const api = ctx.plugin(telegramBotApi, { verifierSecret: 'stable-test-secret' })
  fixtures.push(async () => { await api.dispose(); await bridge.dispose(); await server.dispose(); await sqlite.dispose(); await database.dispose(); await timer.dispose() })
  await api
  await peers.bootstrap(owner)
  return { ctx, events, peers }
}

async function startBootstrapUpdate(active: boolean, virtualPhone?: string) {
  const ctx = new Context()
  const timer = ctx.plugin(Timer)
  const database = ctx.plugin(Database)
  const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
  const server = ctx.plugin(Server, { host: '127.0.0.1', port: 0 })
  await Promise.all([timer, database, sqlite, server])
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  await ctx.database.create('mtproto_platform_session', {
    id: owner.platformSessionId, platformId: owner.platformId, userId: owner.userId,
    credentials: {}, metadata: { firstName: 'Owner' }, active: true, createdAt: new Date(),
  })
  if (virtualPhone) {
    await ctx.database.create('mtproto_auth_session', {
      id: 'bootstrap-owner-auth', virtualPhone, totpSecret: '11'.repeat(20),
      platformId: owner.platformId, platformSessionId: owner.platformSessionId,
    })
  }
  const store = new MessageStore(ctx.database)
  let imPlatform!: IMPlatformService
  const bridge = await ctx.plugin({
    inject: ['database'],
    apply(sctx) {
      imPlatform = new IMPlatformService(sctx)
      imPlatform.register(platform, owner.platformId)
      const updates = new UpdateManager({
        database: sctx.database, platforms: imPlatform, store, updateStore: store.updateStore, sendUpdate: () => 0,
      })
      new SystemPeerService(sctx, async (eventSession, event) => {
        if (event.type === 'conversation') {
          await store.upsertConversation(eventSession, event.conversation)
          return
        }
        if (event.type === 'message') {
          const result = await store.ingest(eventSession, event.conversation, event.message)
          return updates.publish(eventSession, { event, result })
        }
      })
    },
  }).await()
  if (active) imPlatform.activateSession('static', platform, owner)
  const api = ctx.plugin(telegramBotApi, { verifierSecret: 'recovery-test-secret' })
  await api
  return {
    store,
    async stop() { await api.dispose(); await bridge.dispose(); await server.dispose(); await sqlite.dispose(); await database.dispose(); await timer.dispose() },
  }
}

async function bootstrapPayload(active: boolean, virtualPhone?: string) {
  const fixture = await startBootstrapUpdate(active, virtualPhone)
  try {
    await vi.waitFor(async () => {
      expect(await fixture.store.updateStore.getAfter(owner.platformSessionId, ACCOUNT_UPDATE_SCOPE, 0, 100)).toHaveLength(1)
    })
    return (await fixture.store.updateStore.getAfter(owner.platformSessionId, ACCOUNT_UPDATE_SCOPE, 0, 100))[0]?.payload
  } finally {
    await fixture.stop()
  }
}

function userMessage(text: string) {
  return { id: `user:${text}`, conversationId: telegramBotApi.BOT_FATHER_CONVERSATION_ID, senderId: owner.userId, content: { parts: [{ type: 'text' as const, text }] }, timestamp: 1_700_000_000, outgoing: true }
}

describe('BotRegistry and BotFather system peer', () => {
  it('stores only an HMAC verifier and rejects invalid tokens', async () => {
    const { ctx } = await createFixture()
    const issued = await ctx.botRegistry.create(owner, 'First bot', 'first_bot')
    expect(issued.token).toMatch(/^\d+:[A-Za-z0-9_-]{43}$/u)
    expect(await ctx.botRegistry.verifyToken(issued.token)).toMatchObject({ username: 'first_bot' })
    expect(await ctx.botRegistry.verifyToken('999:wrong')).toBeUndefined()
    const [row] = await ctx.database.get('mtproto_bot_identity', { id: issued.bot.id })
    expect(JSON.stringify(row)).not.toContain(issued.token)
    expect(row.tokenVerifier).not.toBe(issued.token)
  })

  it('persists reset and revoke state and prevents cross-session ownership', async () => {
    const { ctx } = await createFixture()
    const issued = await ctx.botRegistry.create(owner, 'First bot', 'first_bot')
    const replacement = await ctx.botRegistry.reset(owner, 'FIRST_BOT')
    expect(replacement).toBeDefined()
    expect(await ctx.botRegistry.verifyToken(issued.token)).toBeUndefined()
    expect(await ctx.botRegistry.verifyToken(replacement!.token)).toMatchObject({ id: issued.bot.id })
    expect(await ctx.botRegistry.reset(other, 'first_bot')).toBeUndefined()
    expect(await ctx.botRegistry.revoke(other, 'first_bot')).toBeUndefined()
    await ctx.botRegistry.revoke(owner, 'first_bot')
    expect(await ctx.botRegistry.verifyToken(replacement!.token)).toBeUndefined()
  })

  it('rejects a bot after its retained platform session is rebound to another user', async () => {
    const { ctx } = await createFixture()
    const issued = await ctx.botRegistry.create(owner, 'Rebound bot', 'rebound_bot')
    await ctx.database.set('mtproto_platform_session', { id: owner.platformSessionId }, { userId: 'replacement' })
    expect(await ctx.botRegistry.verifyToken(issued.token)).toBeUndefined()
    expect(await ctx.botRegistry.byConversation(owner.platformSessionId, issued.bot.conversationId)).toBeUndefined()
    expect(await ctx.botRegistry.reset(owner, 'rebound_bot')).toBeUndefined()
  })

  it('bootstraps BotFather and persists token replies from the per-session newbot flow', async () => {
    const { ctx, events, peers } = await createFixture()
    expect(events.some((event) => event.type === 'message' && event.conversation.id === telegramBotApi.BOT_FATHER_CONVERSATION_ID)).toBe(true)
    const father = await peers.resolve(owner, telegramBotApi.BOT_FATHER_CONVERSATION_ID)
    if (!father) throw new Error('missing BotFather peer')
    expect(father.peer.conversation.metadata).toMatchObject({ bridgeOwned: true, localOnly: true, bot: true })
    const send = (text: string) => father.provider.receive?.(owner, father.peer, userMessage(text), peers)
    await send('/newbot')
    await send('My test bot')
    await send('my_test_bot')
    expect(await ctx.botRegistry.list(owner)).toMatchObject([{ username: 'my_test_bot' }])
    expect(await ctx.botRegistry.list(other)).toEqual([])
    await send('/mybots')
    await send('/token my_test_bot')
    await send('/revoke my_test_bot')
    await send('/cancel')
    await send('/newbot')
    await send('Duplicate')
    await send('my_test_bot')
    expect(await ctx.botRegistry.list(owner)).toHaveLength(1)
    const persistedText = events.filter((event): event is Extract<IMEvent, { type: 'message' }> => event.type === 'message')
      .map((event) => (event.message.content.parts[0] as { text?: string }).text ?? '').join('\n')
    expect(persistedText).toContain('Use this token')
    expect(persistedText).toContain('@my_test_bot')
    expect(persistedText).toContain('Token reset')
    expect(persistedText).toContain('revoked')
    expect(persistedText).toContain('Cancelled')
    expect(persistedText).toContain('already taken')
    expect(persistedText).toMatch(/\d+:[A-Za-z0-9_-]{43}/u)
  })

  it('uses the recovered auth session phone in the persisted BotFather update', async () => {
    await expect(bootstrapPayload(false, '888123456789012')).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ self: true, phone: '888123456789012' })]),
    })
  })

  it('hydrates an active in-memory session from its exact auth row before the welcome update', async () => {
    await expect(bootstrapPayload(true, '888123456789012')).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ self: true, phone: '888123456789012' })]),
    })
  })

  it('emits bot-registry/change on create, reset, and revoke', async () => {
    const { ctx } = await createFixture()
    const seen: Array<{ id: string, tokenVersion: number, enabled: boolean }> = []
    ctx.on('bot-registry/change', (bot) => seen.push({ id: bot.id, tokenVersion: bot.tokenVersion, enabled: bot.enabled }))
    const issued = await ctx.botRegistry.create(owner, 'Event Bot', 'event_bot')
    await ctx.botRegistry.reset(owner, 'event_bot')
    await ctx.botRegistry.revoke(owner, 'event_bot')
    expect(seen).toEqual([
      { id: issued.bot.id, tokenVersion: 1, enabled: true },
      { id: issued.bot.id, tokenVersion: 2, enabled: true },
      { id: issued.bot.id, tokenVersion: 2, enabled: false },
    ])
  })

  it('does not re-bootstrap unrelated systemPeer providers during startup recovery', async () => {
    const ctx = new Context()
    const timer = ctx.plugin(Timer)
    const database = ctx.plugin(Database)
    const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
    const server = ctx.plugin(Server, { host: '127.0.0.1', port: 0 })
    await Promise.all([timer, database, sqlite, server])
    defineModels(ctx)
    await ctx.database.prepared()
    for (const s of [owner, other]) {
      await ctx.database.create('mtproto_platform_session', {
        id: s.platformSessionId, platformId: s.platformId, userId: s.userId,
        credentials: {}, metadata: {}, active: true, createdAt: new Date(),
      })
    }
    let imPlatform!: IMPlatformService
    let peers!: SystemPeerService
    const bridge = await ctx.plugin({
      inject: ['database'],
      apply(sctx) {
        imPlatform = new IMPlatformService(sctx)
        peers = new SystemPeerService(sctx, async () => undefined)
      },
    }).await()
    imPlatform.activateSession('static', platform, owner)
    const unrelatedBootstrap = vi.fn(async () => {})
    peers.register({ bootstrap: unrelatedBootstrap, resolve: async () => undefined })
    await vi.waitFor(() => expect(unrelatedBootstrap).toHaveBeenCalledTimes(1))
    unrelatedBootstrap.mockClear()
    const api = ctx.plugin(telegramBotApi, { verifierSecret: 'isolation-test-secret' })
    fixtures.push(async () => { await api.dispose(); await bridge.dispose(); await server.dispose(); await sqlite.dispose(); await database.dispose(); await timer.dispose() })
    await api
    expect(unrelatedBootstrap).not.toHaveBeenCalled()
  })

  it('omits the self phone when the active session has no auth row', async () => {
    const payload = await bootstrapPayload(true) as { users: Array<{ self?: boolean, phone?: string }> }
    expect(payload.users.find((user) => user.self)).not.toHaveProperty('phone')
  })
})
