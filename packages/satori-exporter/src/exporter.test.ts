import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Http from '@cordisjs/plugin-http'
import Server from '@cordisjs/plugin-server'
import Satori, { h, Universal, type Session } from '@satorijs/core'
import SatoriServer from '@satorijs/plugin-server'
import WebSocket from 'ws'
import { Readable } from 'node:stream'
import { SatoriExporter, type SatoriExportConfig } from './exporter.js'
import type {
  IMConversation, IMConversationMember, IMHistoryPage, IMHistoryQuery, IMMedia, IMMessage, IMMessageInput, IMPlatform, PlatformCapabilities, PlatformSession, Unsubscribe,
} from '@mtproto-relay/bridge'

const session: PlatformSession = {
  platformSessionId: 'qq-session', platformId: 'qqnt', userId: 'self', credentials: {}, metadata: {},
}

const replacementSession: PlatformSession = {
  ...session, platformSessionId: 'qq-session-replacement',
}

const capabilities: PlatformCapabilities = {
  history: false,
  send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4_096, maxMedia: 0 },
  conversations: { groups: true, channels: false, subchannels: false },
}

const guildMember: IMConversationMember = {
  user: { id: 'alice', firstName: 'Alice', lastName: 'Member' },
  role: 'member',
  permissions: {
    manageConversation: false, manageMembers: false, deleteAnyMessage: false,
    editAnyMessage: false, pinMessages: false, inviteMembers: true,
  },
  title: 'Moderator',
  joinedAt: 1_700_000_000,
}

const disposals: Array<{ dispose(): unknown }> = []

afterEach(async () => {
  for (const fiber of disposals.splice(0).reverse()) await Promise.resolve(fiber.dispose())
  vi.restoreAllMocks()
})

class TestPlatform implements IMPlatform {
  readonly capabilities = capabilities
  readonly subscribe = vi.fn(async (): Promise<Unsubscribe> => () => {})
  readonly getConversation = vi.fn(async (_session: PlatformSession, id: string): Promise<IMConversation | null> => ({
    id, kind: id.startsWith('direct:') ? 'direct' as const : 'group' as const, title: id,
  }))
  readonly getConversationMember = vi.fn(async (): Promise<IMConversationMember | null> => null)
  readonly resolveMediaUrl = vi.fn(async (_session: PlatformSession, _media: IMMedia) => ({
    url: 'https://media.test/file', expiresAt: Date.now() + 60_000, supportsRange: true,
  }))
  readonly sendMessage = vi.fn(async (
    _session: PlatformSession,
    conversation: { id: string },
    content: IMMessageInput,
  ): Promise<IMMessage> => ({
    id: 'sent:1', conversationId: conversation.id, senderId: 'self', timestamp: 1_700_000_001,
    outgoing: true, content: content as IMMessage['content'],
  }))
  readonly deleteMessages = vi.fn(async (
    _session: PlatformSession,
    _conversation: { id: string },
    _messageIds: readonly string[],
    _options: { forEveryone: boolean },
  ): Promise<void> => {})
  readonly getHistory = vi.fn(async (
    _session: PlatformSession,
    _conversation: { id: string },
    _query?: IMHistoryQuery,
  ): Promise<IMHistoryPage> => ({ messages: [] }))
  readonly getMessage = vi.fn(async (
    _session: PlatformSession,
    _conversation: { id: string },
    _messageId: string,
  ): Promise<IMMessage | null> => null)
}

async function createExporter(satori: Partial<SatoriExportConfig> = {}, activeSession = session) {
  const ctx = new Context()
  const ingestLocalMessage = vi.fn(async () => ({}))
  const disposePlatform = ctx.provide('imPlatform', { ingestLocalMessage } as never)
  disposals.push({ dispose: disposePlatform })
  const fibers = [ctx.plugin(Http), ctx.plugin(Satori)]
  disposals.push(...fibers)
  await Promise.all(fibers)
  const warnings = vi.fn()
  const exporter = new SatoriExporter(ctx, { platformId: activeSession.platformId, platform: 'qq', ...satori }, { warn: warnings })
  const platform = new TestPlatform()
  exporter.start(platform, activeSession)
  return { ctx, exporter, platform, warnings, ingestLocalMessage }
}

async function openSocket(url: URL): Promise<WebSocket> {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function closedSocket(url: URL, identify: unknown): Promise<{ code: number, reason: string }> {
  const socket = await openSocket(url)
  return await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
    socket.send(JSON.stringify(identify))
  })
}

async function sourceBytes(source: { stream(): AsyncIterable<Uint8Array> }): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of source.stream()) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function pngDataUri(width: number, height: number): string {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
}

async function createSatoriServer(token?: string, limits: { maxRequestBodyBytes?: number, maxWebSocketPayload?: number } = {}) {
  const ctx = new Context()
  const disposePlatform = ctx.provide('imPlatform', { ingestLocalMessage: vi.fn(async () => ({})) } as never)
  disposals.push({ dispose: disposePlatform })
  const fibers = [
    ctx.plugin(Http),
    ctx.plugin(Server, { host: '127.0.0.1', port: 0, maxWebSocketPayload: limits.maxWebSocketPayload }),
    ctx.plugin(Satori),
  ]
  disposals.push(...fibers)
  await Promise.all(fibers)
  const server = ctx.plugin(SatoriServer, {
    path: '/satori', token, webhooks: [], maxRequestBodyBytes: limits.maxRequestBodyBytes,
  })
  disposals.push(server)
  await server
  const exporter = new SatoriExporter(ctx, { platformId: 'qqnt', platform: 'qq' }, { warn: vi.fn() })
  const platform = new TestPlatform()
  exporter.start(platform, session)
  return { ctx, exporter, platform, events: new URL('/satori/v1/events', ctx.server.baseUrl) }
}

function message(id: string, conversationId: string, outgoing = false): IMMessage {
  return {
    id, conversationId, senderId: outgoing ? 'self' : 'alice', timestamp: 1_700_000_000,
    outgoing,
    sender: { id: outgoing ? 'self' : 'alice', firstName: outgoing ? 'Self' : 'Alice' },
    content: { parts: [{ type: 'text', text: `message ${id}` }] },
  }
}

describe('SatoriExporter', () => {
  it('dispatches only newly created incoming messages with QQ direct and group channel IDs', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }
    const direct: IMConversation = { id: 'direct:7', kind: 'direct', title: 'Alice' }

    exporter.handleMessage(session, group, message('replayed', group.id), { created: false })
    exporter.handleMessage(session, group, message('outgoing', group.id, true), { created: true })
    exporter.handleMessage(session, group, message('incoming', group.id), { created: true })
    exporter.handleMessage(session, direct, message('direct', direct.id), { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events.map((event) => event.event)).toMatchObject([
      {
        channel: { id: group.id, type: 0, name: group.title },
        guild: { id: group.spaceId, name: group.title },
        user: { id: 'alice', name: 'Alice' },
        message: { id: 'incoming', content: 'message incoming' },
      },
      {
        channel: { id: direct.id, type: 1, name: direct.title },
        user: { id: 'alice', name: 'Alice' },
        message: { id: 'direct', content: 'message direct' },
      },
    ])
    expect(events[1]?.event.guild).toBeUndefined()
    expect(platform.subscribe).not.toHaveBeenCalled()
  })
  it('dispatches message-deleted for committed platform deletions', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-deleted', (event) => { events.push(event) })
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }

    exporter.handleDelete(session, group, ['m1', 'm2'], 1_700_000_002_000)

    expect(events.map((event) => event.event)).toMatchObject([
      { type: 'message-deleted', timestamp: 1_700_000_002_000, channel: { id: group.id }, guild: { id: group.spaceId }, message: { id: 'm1' } },
      { type: 'message-deleted', timestamp: 1_700_000_002_000, channel: { id: group.id }, guild: { id: group.spaceId }, message: { id: 'm2' } },
    ])
  })


  it('dispatches guild-member-added for members-joined service messages', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('guild-member-added', (event) => { events.push(event) })
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }
    const direct: IMConversation = { id: 'direct:7', kind: 'direct', title: 'Alice' }
    const joined = (id: string, members: Array<{ id: string, name?: string }>): IMMessage => ({
      ...message(id, group.id),
      content: {
        parts: [],
        serviceAction: { type: 'members-joined', text: '欢迎加入', members, actor: { id: 'u:carol', name: 'Carol' } },
      },
    })

    exporter.handleMemberAdded(session, group, joined('replayed', [{ id: 'u:bob', name: 'Bob' }]), { created: false })
    exporter.handleMemberAdded(session, group, { ...joined('outgoing', [{ id: 'u:bob', name: 'Bob' }]), outgoing: true, senderId: 'self' }, { created: true })
    exporter.handleMemberAdded(session, direct, joined('directed', [{ id: 'u:bob', name: 'Bob' }]), { created: true })
    exporter.handleMemberAdded(session, group, message('plain', group.id), { created: true })
    exporter.handleMemberAdded(session, group, joined('joined', [{ id: 'u:bob', name: 'Bob' }, { id: 'u:dave' }]), { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events.map((event) => event.event)).toMatchObject([
      {
        type: 'guild-member-added',
        timestamp: 1_700_000_000_000,
        channel: { id: group.id, type: 0, name: group.title },
        guild: { id: group.spaceId, name: group.title },
        member: { user: { id: 'u:bob', name: 'Bob', nick: 'Bob' }, name: 'Bob', nick: 'Bob' },
        operator: { id: 'u:carol', name: 'Carol', nick: 'Carol' },
      },
      {
        type: 'guild-member-added',
        channel: { id: group.id, type: 0, name: group.title },
        guild: { id: group.spaceId, name: group.title },
        member: { user: { id: 'u:dave', name: 'u:dave', nick: 'u:dave' } },
        operator: { id: 'u:carol' },
      },
    ])
  })

  it('exposes the sender avatar and group card through session.author', async () => {
    const { ctx, exporter, platform } = await createExporter()
    platform.resolveMediaUrl.mockImplementation(async (_session, media) => ({
      url: `https://q1.qlogo.cn/g?b=qq&nk=${String(media.id)}&s=640`, expiresAt: Date.now() + 60_000, supportsRange: true,
    }))
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }
    const avatar = { id: '10001', kind: 'image' as const }

    exporter.handleMessage(session, group, {
      ...message('carded', group.id),
      sender: { id: 'alice', firstName: 'Alice', avatar },
      senderTitle: '  群名片  ',
    }, { created: true })
    exporter.handleMessage(session, group, {
      ...message('uncarded', group.id),
      sender: { id: 'alice', firstName: 'Alice', avatar },
    }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(2))
    const url = 'https://q1.qlogo.cn/g?b=qq&nk=10001&s=640'
    expect(events[0]!.event.user).toEqual({ id: 'alice', name: 'Alice', nick: 'Alice', avatar: url })
    expect(events[0]!.event.member).toEqual({ name: '群名片', nick: '群名片', avatar: url })
    expect(events[0]!.event.message?.member).toEqual({ name: '群名片', nick: '群名片', avatar: url })
    expect(events[0]!.author).toMatchObject({
      id: 'alice', userId: 'alice', username: 'Alice', nickname: '群名片', name: '群名片', avatar: url,
    })
    expect(events[1]!.author).toMatchObject({ nickname: 'Alice', avatar: url })
    expect(platform.resolveMediaUrl).toHaveBeenCalledWith(session, avatar)
  })

  it('exports senders and mentions under their numeric QQ account', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(session, group, {
      ...message('numeric', group.id),
      sender: { id: 'u_alice_ntid', firstName: 'Alice', username: '10001', metadata: { qq: '10001' } },
      content: {
        parts: [{
          type: 'text', text: '@Alice hi',
          entities: [{ type: 'mention', offset: 0, length: 6, userId: 'u_alice_ntid', numericId: '10001' }],
        }],
      },
    }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.user).toMatchObject({ id: '10001', name: 'Alice' })
    expect(events[0]!.author).toMatchObject({ id: '10001', userId: '10001' })
    expect(events[0]!.event.message?.content).toContain('<at id="10001"')
  })

  it('exports user IDs in the NT uid space when configured', async () => {
    const numericSession: PlatformSession = { ...session, metadata: { qq: '10000' } }
    const { ctx, exporter } = await createExporter({ userIdSpace: 'uid' }, numericSession)
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(numericSession, group, {
      ...message('numeric-uid', group.id),
      senderId: 'u_alice_ntid',
      sender: { id: 'u_alice_ntid', firstName: 'Alice', username: '10001', metadata: { qq: '10001' } },
      content: {
        parts: [{
          type: 'text', text: '@Alice hi',
          entities: [{ type: 'mention', offset: 0, length: 6, userId: 'u_alice_ntid', numericId: '10001' }],
        }],
      },
    }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.user).toMatchObject({ id: 'u_alice_ntid', name: 'Alice' })
    expect(events[0]!.event.message?.content).toContain('<at id="u_alice_ntid"')
    const bot = (exporter as unknown as { _bot: { user: Universal.User } })._bot
    expect(bot.user).toEqual({ id: 'self', name: 'self' })
  })

  it('keeps the opaque sender ID when no numeric QQ account is known', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(session, group, message('opaque', group.id), { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.user).toMatchObject({ id: 'alice', name: 'Alice' })
  })

  it('identifies the bot by its numeric QQ account', async () => {
    const numericSession: PlatformSession = { ...session, metadata: { qq: '10000' } }
    const { ctx, exporter } = await createExporter({}, numericSession)
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(numericSession, group, message('m', group.id), { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    const bot = (exporter as unknown as { _bot: { user: Universal.User } })._bot
    expect(bot.user).toEqual({ id: '10000', name: '10000' })
  })

  it('exports the bridge robot flag as the Satori user isBot field', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(session, group, {
      ...message('from-bot', group.id),
      senderId: 'robot',
      sender: { id: 'robot', firstName: 'Robot', metadata: { bot: true } },
    }, { created: true })
    exporter.handleMessage(session, group, {
      ...message('from-human', group.id),
      sender: { id: 'alice', firstName: 'Alice', metadata: { bot: false } },
    }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events[0]!.event.user).toEqual({ id: 'robot', name: 'Robot', nick: 'Robot', isBot: true })
    expect(events[0]!.author).toMatchObject({ id: 'robot', isBot: true })
    expect(events[1]!.event.user).not.toHaveProperty('isBot')
  })

  it('keeps direct-message authors free of a guild member', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const direct: IMConversation = { id: 'u_alice', kind: 'direct', title: 'Alice' }

    exporter.handleMessage(session, direct, {
      ...message('direct', direct.id),
      sender: { id: 'alice', firstName: 'Alice', avatar: { id: 'avatar', kind: 'image' } },
    }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.member).toBeUndefined()
    expect(events[0]!.event.message?.member).toBeUndefined()
    expect(events[0]!.author).toMatchObject({ id: 'alice', username: 'Alice', avatar: 'https://media.test/file' })
  })

  it('still delivers a message whose sender avatar cannot be resolved', async () => {
    const { ctx, exporter, platform, warnings } = await createExporter()
    platform.resolveMediaUrl
      .mockRejectedValueOnce(new Error('no avatar url'))
      .mockResolvedValueOnce(undefined as never)
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }
    const sender = { id: 'alice', firstName: 'Alice', avatar: { id: 'avatar:user:alice', kind: 'image' as const } }

    exporter.handleMessage(session, group, { ...message('failed', group.id), sender }, { created: true })
    exporter.handleMessage(session, group, { ...message('missing', group.id), sender }, { created: true })
    exporter.handleMessage(session, group, message('none', group.id), { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(3))
    for (const event of events) {
      expect(event.event.user).toEqual({ id: 'alice', name: 'Alice', nick: 'Alice' })
      expect(event.event.member).toEqual({ name: 'Alice', nick: 'Alice' })
    }
    expect(platform.resolveMediaUrl).toHaveBeenCalledTimes(2)
    expect(warnings).toHaveBeenCalledWith(
      'Satori avatar export unavailable user=%s media=%s error=%s', 'alice', 'avatar:user:alice', expect.stringContaining('no avatar url'),
    )
  })

  it('names an unnamed sender after its ID in the exported member', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: '42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(session, group, { ...message('anonymous', group.id), sender: undefined }, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.author).toMatchObject({ id: 'alice', username: 'alice', nickname: 'alice' })
  })

  it('exports gray-tip service messages with a system sender label', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }
    const grayTip: IMMessage = {
      ...message('gray-tip', group.id),
      senderId: '0',
      sender: { id: '0', firstName: '0' },
      content: { parts: [], serviceAction: { type: 'custom', text: '小红邀请小明加入了群聊。' } },
    }
    const attributed: IMMessage = {
      ...message('revoked', group.id),
      content: { parts: [], serviceAction: { type: 'custom', text: '小红撤回了一条消息' } },
    }

    exporter.handleMessage(session, group, grayTip, { created: true })
    exporter.handleMessage(session, group, attributed, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events.map((event) => ({ user: event.event.user, content: event.event.message?.content }))).toMatchObject([
      { user: { id: '0', name: '系统消息' }, content: '小红邀请小明加入了群聊。' },
      { user: { id: 'alice', name: 'Alice' }, content: '小红撤回了一条消息' },
    ])
  })

  it('stays silent on service messages without renderable content', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }
    const phoneCall: IMMessage = {
      ...message('call', group.id),
      senderId: '0',
      content: { parts: [], serviceAction: { type: 'phone-call', duration: 42 } },
    }

    exporter.handleMessage(session, group, phoneCall, { created: true })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toHaveLength(0)
  })

  it('returns a cached guild with its conversation title', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    exporter.handleMessage(session, conversation, message('cached', conversation.id), { created: true })

    await expect(ctx.bots[0]!.getGuild('group:42')).resolves.toEqual({
      id: 'group:42', name: 'QQ Group',
    })
    expect(platform.getConversation).not.toHaveBeenCalled()
  })

  it('does not use a cached channel title as its guild name', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const channel: IMConversation = { id: 'channel:42', kind: 'channel', spaceId: 'guild:7', title: 'General' }
    exporter.handleMessage(session, channel, message('cached', channel.id), { created: true })
    platform.getConversation.mockResolvedValueOnce({ id: 'guild:7', kind: 'group', title: 'Guild 7' })

    await expect(ctx.bots[0]!.getGuild('guild:7')).resolves.toEqual({
      id: 'guild:7', name: 'Guild 7',
    })
    expect(platform.getConversation).toHaveBeenCalledWith(session, 'guild:7')
  })

  it('resolves and caches a guild before its first message', async () => {
    const { ctx, platform } = await createExporter()
    platform.getConversation.mockResolvedValueOnce({ id: 'group:42', kind: 'group', title: 'QQ Group' })

    await expect(ctx.bots[0]!.getGuild('group:42')).resolves.toEqual({
      id: 'group:42', name: 'QQ Group',
    })
    await expect(ctx.bots[0]!.getGuild('group:42')).resolves.toEqual({
      id: 'group:42', name: 'QQ Group',
    })
    expect(platform.getConversation).toHaveBeenCalledOnce()
    expect(platform.getConversation).toHaveBeenCalledWith(session, 'group:42')
  })

  it.each([
    ['an unavailable conversation', null],
    ['a direct conversation', { id: 'group:42', kind: 'direct' as const, title: 'Alice' }],
    ['a different guild', { id: 'channel:42', kind: 'group' as const, spaceId: 'guild:8', title: 'Channel' }],
  ])('fails guild lookup for %s', async (_name, resolved) => {
    const { ctx, platform } = await createExporter()
    platform.getConversation.mockResolvedValueOnce(resolved)

    await expect(ctx.bots[0]!.getGuild('group:42'))
      .rejects.toThrow('Satori exporter cannot resolve guild: group:42')
  })

  it('rejects a guild lookup after its bot session is replaced', async () => {
    const { ctx, exporter, platform } = await createExporter()
    let resolveConversation!: (conversation: IMConversation | null) => void
    const pendingConversation = new Promise<IMConversation | null>((resolve) => { resolveConversation = resolve })
    platform.getConversation.mockReturnValueOnce(pendingConversation)

    const lookup = ctx.bots[0]!.getGuild('group:42')
    await vi.waitFor(() => expect(platform.getConversation).toHaveBeenCalledOnce())
    exporter.stop('qqnt')
    exporter.start(platform, replacementSession)
    resolveConversation({ id: 'group:42', kind: 'group', title: 'QQ Group' })

    await expect(lookup).rejects.toThrow('Satori exporter bot is no longer active')
  })

  it.each([
    ['a truly empty fragment', []],
    ['normalized empty text and containers', [h.text(''), h('p')]],
    ['quote-only content', [h.quote('reply:1')]],
  ])('silently ignores %s', async (_name, content) => {
    const { ctx, platform, warnings } = await createExporter()

    await expect(ctx.bots[0]!.createMessage('group:42', content)).resolves.toEqual([])

    expect(platform.sendMessage).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
  })

  it.each([
    ['an empty fragment', []],
    ['a normalized empty container', [h('p')]],
    ['quote-only content', [h.quote('reply:1')]],
  ])('ignores %s before resolving an unknown channel', async (_name, content) => {
    const { ctx, platform, warnings } = await createExporter()
    const getConversation = platform.getConversation
    Object.assign(platform, { getConversation: undefined })

    await expect(ctx.bots[0]!.createMessage('unknown:42', content)).resolves.toEqual([])

    expect(getConversation).not.toHaveBeenCalled()
    expect(platform.sendMessage).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
  })

  it('maps guild members through their cached non-direct conversation', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const conversation: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'Guild 7' }
    exporter.handleMessage(session, conversation, message('cached', conversation.id), { created: true })
    platform.getConversationMember.mockResolvedValueOnce(guildMember)

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice')).resolves.toEqual({
      user: { id: 'alice', name: 'Alice Member', nick: 'Alice Member' },
      name: 'Moderator', nick: 'Moderator', title: 'Moderator', joinedAt: 1_700_000_000_000,
    })
    expect(platform.getConversationMember).toHaveBeenCalledWith(session, { id: 'group:42' }, 'alice')
  })

  it('exports a guild member avatar, falling back to its global name without a card', async () => {
    const { ctx, platform, warnings } = await createExporter()
    platform.getConversationMember.mockResolvedValueOnce({
      ...guildMember, title: undefined,
      user: { ...guildMember.user, avatar: { id: 'avatar:user:alice', kind: 'image' } },
    })

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice')).resolves.toEqual({
      user: { id: 'alice', name: 'Alice Member', nick: 'Alice Member', avatar: 'https://media.test/file' },
      name: 'Alice Member', nick: 'Alice Member', avatar: 'https://media.test/file', joinedAt: 1_700_000_000_000,
    })
    expect(warnings).not.toHaveBeenCalled()
  })

  it('exports the robot flag on guild member users', async () => {
    const { ctx, platform } = await createExporter()
    platform.getConversationMember.mockResolvedValueOnce({
      ...guildMember, user: { ...guildMember.user, metadata: { bot: true } },
    })

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice')).resolves.toMatchObject({
      user: { id: 'alice', isBot: true },
    })
  })

  it('returns a guild member even when its avatar URL fails', async () => {
    const { ctx, platform, warnings } = await createExporter()
    platform.resolveMediaUrl.mockRejectedValueOnce(new Error('avatar offline'))
    platform.getConversationMember.mockResolvedValueOnce({
      ...guildMember, user: { ...guildMember.user, avatar: { id: 'avatar:user:alice', kind: 'image' } },
    })

    const member = await ctx.bots[0]!.getGuildMember('guild:7', 'alice')
    expect(member).toMatchObject({ name: 'Moderator', user: { id: 'alice' } })
    expect(member.avatar).toBeUndefined()
    expect(member.user?.avatar).toBeUndefined()
    expect(warnings).toHaveBeenCalledTimes(1)
  })

  it('uses the QQNT guild ID directly when no cached conversation exists', async () => {
    const { ctx, platform } = await createExporter()
    platform.getConversationMember.mockResolvedValueOnce(guildMember)

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice')).resolves.toMatchObject({
      user: { id: 'alice', name: 'Alice Member' },
    })
    expect(platform.getConversationMember).toHaveBeenCalledWith(session, { id: 'guild:7' }, 'alice')
  })

  it('fails guild member lookups when the guild cannot be resolved', async () => {
    const discordSession: PlatformSession = { ...session, platformId: 'discord', platformSessionId: 'discord-session' }
    const { ctx, platform } = await createExporter({}, discordSession)
    Object.assign(platform, { capabilities: { ...capabilities, conversations: { groups: true, channels: true, subchannels: true } } })

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice'))
      .rejects.toThrow('Satori exporter cannot resolve guild: guild:7')
    expect(platform.getConversationMember).not.toHaveBeenCalled()
  })

  it('uses the guild ID directly for flat-group platforms regardless of platformId', async () => {
    const secondarySession: PlatformSession = { ...session, platformId: 'qq-secondary', platformSessionId: 'qq-secondary-session' }
    const { ctx, platform } = await createExporter({}, secondarySession)
    platform.getConversationMember.mockResolvedValueOnce(guildMember)

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice')).resolves.toMatchObject({
      user: { id: 'alice', name: 'Alice Member' },
    })
    expect(platform.getConversationMember).toHaveBeenCalledWith(secondarySession, { id: 'guild:7' }, 'alice')
  })

  it('fails guild member lookups when the member is unavailable', async () => {
    const { ctx, platform } = await createExporter()

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'missing'))
      .rejects.toThrow('Satori exporter cannot find guild member: guild:7/missing')
    expect(platform.getConversationMember).toHaveBeenCalledWith(session, { id: 'guild:7' }, 'missing')
  })

  it('fails guild member lookups when the platform does not support them', async () => {
    const { ctx, platform } = await createExporter()
    const getConversationMember = platform.getConversationMember
    Object.assign(platform, { getConversationMember: undefined })

    await expect(ctx.bots[0]!.getGuildMember('guild:7', 'alice'))
      .rejects.toThrow('Satori exporter platform does not support guild member lookup')
    expect(getConversationMember).not.toHaveBeenCalled()
  })

  it('rejects a guild member lookup after its bot session is replaced', async () => {
    const { ctx, exporter, platform } = await createExporter()
    let resolveMember!: (member: IMConversationMember | null) => void
    const pendingMember = new Promise<IMConversationMember | null>((resolve) => { resolveMember = resolve })
    platform.getConversationMember.mockReturnValueOnce(pendingMember)

    const lookup = ctx.bots[0]!.getGuildMember('guild:7', 'alice')
    await vi.waitFor(() => expect(platform.getConversationMember).toHaveBeenCalledOnce())
    exporter.stop('qqnt')
    exporter.start(platform, replacementSession)
    resolveMember(guildMember)

    await expect(lookup).rejects.toThrow('Satori exporter bot is no longer active')
  })

  it('sends media and native stickers without accompanying text', async () => {
    const { ctx, platform } = await createExporter()
    const sticker = {
      providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png',
    }
    const plan = { type: 'native' as const, providerId: sticker.providerId, stickerId: sticker.stickerId, packId: sticker.packId, reference: { asset: 'a' } }
    Object.assign(ctx, { imSticker: {
      get: () => ({ capabilities: { ownerPlatformId: 'qqnt' }, getSticker: async () => sticker, prepareSend: async () => plan }),
    } })

    await ctx.bots[0]!.createMessage('group:42', [
      h.img('data:image/png;base64,iVBORw0KGgo='),
      h('img', {
        src: 'internal:qq/self/sticker.png',
        'data-crossgram-sticker-provider': sticker.providerId, 'data-crossgram-sticker-id': sticker.stickerId,
        'data-crossgram-sticker-pack': sticker.packId, 'data-crossgram-sticker-name': 'Smile',
        'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEifQ',
      }),
    ])

    expect(platform.sendMessage).toHaveBeenCalledWith(session, { id: 'group:42' }, {
      parts: [
        { type: 'media', media: expect.objectContaining({ kind: 'image' }) },
        { type: 'sticker', sticker: plan },
      ],
    })
  })

  it('sends pure text through the canonical session and ingests the forced outgoing result', async () => {
    const { ctx, platform, ingestLocalMessage } = await createExporter()
    platform.sendMessage.mockResolvedValueOnce({
      id: 'sent:1', conversationId: 'provider:wrong', senderId: 'self', timestamp: 1_700_000_001,
      outgoing: false, content: { parts: [{ type: 'text', text: 'hello' }] },
    })

    await expect(ctx.bots[0]!.createMessage('group:42', [h.text('hello')]))
      .resolves.toMatchObject([{ id: 'sent:1', channel: { id: 'group:42' } }])
    expect(platform.sendMessage).toHaveBeenCalledWith(
      session,
      { id: 'group:42' },
      { parts: [{ type: 'text', text: 'hello' }] },
    )
    expect(ingestLocalMessage).toHaveBeenCalledWith(session, {
      id: 'group:42', kind: 'group', title: 'group:42',
    }, expect.objectContaining({
      id: 'sent:1', conversationId: 'group:42', outgoing: true,
    }))
    expect(platform.getConversation).toHaveBeenCalledWith(session, 'group:42')
    expect(platform.subscribe).not.toHaveBeenCalled()
  })

  it('reports the sent message author with its avatar and group member', async () => {
    const { ctx, platform } = await createExporter()
    platform.sendMessage.mockResolvedValueOnce({
      id: 'sent:2', conversationId: 'group:42', senderId: 'self', timestamp: 1_700_000_001, outgoing: true,
      sender: { id: 'self', firstName: 'Self', avatar: { id: 'avatar:user:self', kind: 'image' } },
      senderTitle: '机器人',
      content: { parts: [{ type: 'text', text: 'hello' }] },
    })

    await expect(ctx.bots[0]!.createMessage('group:42', [h.text('hello')])).resolves.toEqual([{
      id: 'sent:2', content: 'hello', createdAt: 1_700_000_001_000,
      channel: { id: 'group:42', type: 0, name: 'group:42' },
      guild: { id: 'group:42', name: 'group:42' },
      member: { name: '机器人', nick: '机器人', avatar: 'https://media.test/file' },
      user: { id: 'self', name: 'Self', nick: 'Self', avatar: 'https://media.test/file' },
    }])
  })

  it('resolves a direct conversation before its first outbound message', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('direct:7', [h.text('hello')])

    expect(platform.getConversation).toHaveBeenCalledWith(session, 'direct:7')
    expect(platform.sendMessage).toHaveBeenCalledWith(session, { id: 'direct:7' }, { parts: [{ type: 'text', text: 'hello' }] })
  })

  it('maps Satori mentions, quotes, emoji, images, and files to canonical input', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [
      h.at('bob', { name: 'Bob' }), h('br'), h.emoji('1:14', { name: '[smile]' }), h.quote('reply:1'),
      h('img', { src: 'https://example.test/image.png', title: 'image.png', type: 'image/png' }),
      h('file', { src: 'https://example.test/file.txt', title: 'file.txt', type: 'text/plain' }),
    ])
    const input = platform.sendMessage.mock.calls[0]?.[2]!
    expect(input).toMatchObject({
      replyToId: 'reply:1',
      parts: [
        { type: 'text', text: '@Bob\n[smile]', entities: [
          { type: 'mention', userId: 'bob', offset: 0, length: 4 },
          { type: 'custom-emoji', definition: { key: '1:14' } },
        ] },
        { type: 'media', media: { kind: 'image', name: 'image.png', mimeType: 'image/png' } },
        { type: 'media', media: { kind: 'file', name: 'file.txt', mimeType: 'text/plain' } },
      ],
    })
  })

  it.each([
    'http://outside.test/asset',
    'http://localhost/asset',
    'https://[64:ff9b::7f00:1]/asset',
    'file:///etc/passwd',
  ])('rejects unsupported external media before opening a connection: %s', async (url) => {
    const { ctx, platform } = await createExporter()
    const get = vi.spyOn(ctx.http, 'get')

    await ctx.bots[0]!.createMessage('group:42', [h.img(url)])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    await expect(sourceBytes(source)).rejects.toThrow('unsupported media source')
    expect(get).not.toHaveBeenCalled()
  })

  it('streams HTTPS media and reopens the URL for each consumption', async () => {
    const { ctx, platform } = await createExporter()
    const get = vi.spyOn(ctx.http, 'get').mockImplementation(async () =>
      Readable.from([Buffer.from([4, 5]), Buffer.from([6])]) as never)

    await ctx.bots[0]!.createMessage('group:42', [h.img('https://outside.test/asset', { width: 2, height: 3 })])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(get).toHaveBeenNthCalledWith(1, 'https://outside.test/asset', { responseType: 'stream', signal: undefined })
    expect(get).toHaveBeenNthCalledWith(2, 'https://outside.test/asset', { responseType: 'stream', signal: undefined })
  })

  it('enforces the configured size limit while streaming HTTPS media', async () => {
    const { ctx, platform } = await createExporter({ maxMediaBytes: 2 })
    vi.spyOn(ctx.http, 'get').mockResolvedValue(Readable.from([Buffer.from([1, 2, 3])]) as never)

    await ctx.bots[0]!.createMessage('group:42', [h.img('https://outside.test/asset', { width: 1, height: 1 })])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    await expect(sourceBytes(source)).rejects.toThrow('Satori media exceeds size limit')
  })

  it('reopens base64 data media for each stream consumption', async () => {
    const { ctx, platform } = await createExporter()
    const get = vi.spyOn(ctx.http, 'get')

    await ctx.bots[0]!.createMessage('group:42', [h.img('data:application/octet-stream;base64,BAUG')])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(get).not.toHaveBeenCalled()
  })

  it('infers missing dimensions from a non-square data URI without consuming its source', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [h.img(pngDataUri(640, 480))])

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'image', width: 640, height: 480 })
    expect(await sourceBytes(media.source!)).toHaveLength(24)
    expect(await sourceBytes(media.source!)).toHaveLength(24)
  })

  it('keeps explicit image dimensions over intrinsic dimensions', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [h.img(pngDataUri(640, 480), { width: 12, height: 34 })])

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'image', width: 12, height: 34 })
  })

  it('fills only the missing dimension of an image element', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [h('image', { src: pngDataUri(640, 480), width: 12 })])

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'image', width: 12, height: 480 })
  })

  it.each([
    ['zero width', { width: 0, height: 60 }, { width: 640, height: 60 }],
    ['negative height', { width: 50, height: -1 }, { width: 50, height: 480 }],
    ['non-finite dimensions', { width: Infinity, height: NaN }, { width: 640, height: 480 }],
  ])('treats %s as missing image dimensions', async (_name, attributes, expected) => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [h.img(pngDataUri(640, 480), attributes)])

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'image', ...expected })
  })

  it.each([
    ['unrecognized image bytes', 'data:image/png;base64,AAAA'],
    ['unsupported image source', 'https://outside.test/image.png'],
  ])('does not reject %s while probing dimensions', async (_name, src) => {
    const { ctx, platform } = await createExporter()

    await expect(ctx.bots[0]!.createMessage('group:42', [h.img(src)])).resolves.toHaveLength(1)

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'image', width: undefined, height: undefined })
  })

  it.each(['file', 'audio', 'video'])('preserves %s dimensions without reading its source', async (type) => {
    const { ctx, platform } = await createExporter()
    const file = vi.spyOn(ctx.http, 'file')

    await ctx.bots[0]!.createMessage('group:42', [h(type, {
      src: 'internal:qq/self/asset', width: 0, height: 0,
    })])

    const media = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media
    expect(media).toMatchObject({ kind: 'file', width: 0, height: 0 })
    expect(file).not.toHaveBeenCalled()
  })

  it('rejects base64 data media exceeding the configured byte limit', async () => {
    const { ctx, platform } = await createExporter({ maxMediaBytes: 2 })

    await ctx.bots[0]!.createMessage('group:42', [h.img('data:application/octet-stream;base64,AQID')])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    await expect(sourceBytes(source)).rejects.toThrow('Satori media exceeds size limit')
  })

  it('copies internal media bytes for each stream consumption', async () => {
    const { ctx, platform } = await createExporter()
    vi.spyOn(ctx.http, 'file').mockResolvedValue({ data: Uint8Array.of(4, 5, 6) } as never)

    await ctx.bots[0]!.createMessage('group:42', [h.img('internal:qq/self/asset.png')])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(Array.from(await sourceBytes(source))).toEqual([4, 5, 6])
    expect(ctx.http.file).toHaveBeenCalledTimes(3)
  })

  it('limits intrinsic dimension probing to the configured media byte limit', async () => {
    const { ctx, platform } = await createExporter({ maxMediaBytes: 2 })
    vi.spyOn(ctx.http, 'file').mockResolvedValue({ data: Uint8Array.of(4, 5, 6) } as never)

    await ctx.bots[0]!.createMessage('group:42', [h.img('internal:qq/self/asset.png')])
    const source = (platform.sendMessage.mock.calls[0]![2].parts[0] as Extract<IMMessageInput['parts'][number], { type: 'media' }>).media.source!

    expect(ctx.http.file).toHaveBeenCalledTimes(1)
    await expect(sourceBytes(source)).rejects.toThrow('Satori media exceeds size limit')
  })

  it('maps canonical mention entities to Satori at elements without changing surrounding text', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('mention', conversation.id)
    incoming.content = { parts: [{
      type: 'text', text: 'before @Alice after',
      entities: [{ type: 'mention', userId: 'alice', offset: 7, length: 6 }],
    }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toBe('before <at id="alice" name="Alice"/> after')
  })

  it('maps canonical image media to an exact Satori img element', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    platform.resolveMediaUrl.mockResolvedValueOnce({ url: 'https://media.test/photo.png', expiresAt: Date.now(), supportsRange: true })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('image', conversation.id)
    incoming.content = { parts: [{ type: 'media', media: {
      id: 'photo', kind: 'image', name: 'photo.png', mimeType: 'image/png', width: 20, height: 10,
    } }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toBe('<img src="https://media.test/photo.png" title="photo.png" type="image/png" width="20" height="10"/>')
  })

  it('maps canonical file media to an exact Satori file element', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    platform.resolveMediaUrl.mockResolvedValueOnce({ url: 'https://media.test/report.pdf', expiresAt: Date.now(), supportsRange: true })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('file', conversation.id)
    incoming.content = { parts: [{ type: 'media', media: {
      id: 'report', kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 12,
    } }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toBe('<file src="https://media.test/report.pdf" title="report.pdf" type="application/pdf" size="12"/>')
  })

  it('maps Satori img input to ordinary image media rather than a native sticker', async () => {
    const { ctx, platform } = await createExporter()

    await ctx.bots[0]!.createMessage('group:42', [h.img('https://media.test/portable.png', { title: 'portable.png', type: 'image/png' })])

    expect(platform.sendMessage).toHaveBeenCalledWith(session, { id: 'group:42' }, {
      parts: [{ type: 'media', media: expect.objectContaining({ kind: 'image', name: 'portable.png', mimeType: 'image/png' }) }],
    })
    expect(platform.sendMessage.mock.calls[0]![2].parts[0]).not.toHaveProperty('sticker')
  })

  it('maps QQ custom emoji entities to Satori emoji elements', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('emoji', conversation.id)
    incoming.content = { parts: [{
      type: 'text', text: '[smile]', entities: [{
        type: 'custom-emoji', offset: 0, length: 7,
        definition: { key: '1:14', presentation: { type: 'emoji', emoticon: '[smile]' } },
      }],
    }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toContain('<emoji id="1:14" name="[smile]"/>')
  })

  it('maps inbound replies to Satori quote elements', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('reply', conversation.id)
    incoming.replyToId = 'original:1'

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toContain('<quote id="original:1"/>')
  })

  it('exports a resolved sticker as a Satori image', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const resolveAssetUrl = vi.fn(async () => ({ url: 'https://media.test/sticker.png' }))
    Object.assign(ctx, { imSticker: { get: () => ({ resolveAssetUrl }) } })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('sticker', conversation.id)
    incoming.content = { parts: [{ type: 'sticker', sticker: {
      providerId: 'qq', stickerId: 's1', title: 'Smile', format: 'static', mimeType: 'image/png',
    } }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(resolveAssetUrl).toHaveBeenCalledOnce()
    expect(events[0]!.event.message!.content).toMatch(/<img\b[^>]*\bsrc="https:\/\/media\.test\/sticker\.png"[^>]*>/u)
  })

  it('round-trips a native sticker through standard Satori img metadata', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const reference = { asset: 'a', kind: 'sysface' }
    const sticker = {
      providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', title: 'Smile', format: 'static' as const, mimeType: 'image/png',
    }
    const plan = { type: 'native' as const, providerId: sticker.providerId, stickerId: sticker.stickerId, packId: sticker.packId, reference }
    const getSticker = vi.fn(async () => sticker)
    const prepareSend = vi.fn(async () => plan)
    Object.assign(ctx, { imSticker: {
      get: vi.fn(() => ({
        capabilities: { ownerPlatformId: 'qqnt' }, getSticker, prepareSend,
        resolveAssetUrl: async () => ({ url: 'https://media.test/sticker.png' }),
      })),
    } })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('sticker', conversation.id)
    incoming.content = { parts: [{ type: 'sticker', sticker }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    const content = events[0]!.event.message!.content!
    expect(content).toBe('<img src="https://media.test/sticker.png" title="Smile" type="image/png" data-crossgram-sticker-provider="qq-native" data-crossgram-sticker-id="s1" data-crossgram-sticker-pack="pack:1" data-crossgram-sticker-name="Smile" data-crossgram-sticker-reference="eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9"/>')
    const parsed = h.parse(content)
    expect(parsed[0]!.attrs).toMatchObject({
      dataCrossgramStickerProvider: 'qq-native',
      dataCrossgramStickerId: 's1',
      dataCrossgramStickerPack: 'pack:1',
      dataCrossgramStickerName: 'Smile',
      dataCrossgramStickerReference: 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    })
    expect(parsed.join('')).toBe(content)

    await ctx.bots[0]!.createMessage('group:42', parsed)

    expect(getSticker).toHaveBeenCalledWith(expect.objectContaining({ session, conversation: { id: 'group:42' } }), 's1')
    expect(platform.sendMessage).toHaveBeenLastCalledWith(session, { id: 'group:42' }, { parts: [{ type: 'sticker', sticker: plan }] })
  })

  it('restores a valid native reference beyond the generic attribute limit', async () => {
    const { ctx, platform } = await createExporter()
    const reference = 'x'.repeat(192)
    const encodedReference = Buffer.from(JSON.stringify(reference)).toString('base64url')
    expect(encodedReference.length).toBeGreaterThan(256)
    const sticker = {
      providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png',
    }
    const plan = { type: 'native' as const, providerId: sticker.providerId, stickerId: sticker.stickerId, packId: sticker.packId, reference }
    Object.assign(ctx, { imSticker: {
      get: () => ({ capabilities: { ownerPlatformId: 'qqnt' }, getSticker: async () => sticker, prepareSend: async () => plan }),
    } })

    await ctx.bots[0]!.createMessage('group:42', [h('img', {
      src: 'internal:qq/self/sticker.png',
      'data-crossgram-sticker-provider': sticker.providerId, 'data-crossgram-sticker-id': sticker.stickerId,
      'data-crossgram-sticker-pack': sticker.packId, 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': encodedReference,
    })])

    expect(platform.sendMessage).toHaveBeenCalledWith(session, { id: 'group:42' }, { parts: [{ type: 'sticker', sticker: plan }] })
  })

  it('rejects mixed-case CrossGram metadata rather than treating it as ordinary media', async () => {
    const { ctx, platform } = await createExporter()
    const image = h('img', { src: 'internal:qq/self/sticker.png' })
    image.attrs['DATA-CROSSGRAM-STICKER-PROVIDER'] = 'qq-native'

    await expect(ctx.bots[0]!.createMessage('group:42', [image])).rejects.toThrow('Satori sticker')

    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['partial metadata', { 'data-crossgram-sticker-provider': 'qq-native' }],
    ['malformed reference', {
      'data-crossgram-sticker-provider': 'qq-native', 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile', 'data-crossgram-sticker-reference': 'a',
    }],
    ['oversized reference', {
      'data-crossgram-sticker-provider': 'qq-native', 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile', 'data-crossgram-sticker-reference': 'a'.repeat(4_097),
    }],
    ['oversized provider', {
      'data-crossgram-sticker-provider': 'q'.repeat(257), 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    }],
    ['non-string provider', {
      'data-crossgram-sticker-provider': 1, 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    }],
  ])('rejects %s instead of treating the image as ordinary media', async (_name, attributes) => {
    const { ctx, platform } = await createExporter()

    await expect(ctx.bots[0]!.createMessage('group:42', [h('img', {
      src: 'internal:qq/self/sticker.png', ...attributes,
    })])).rejects.toThrow('Satori sticker')

    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it('rejects native sticker metadata from a provider outside the current account', async () => {
    const { ctx, platform } = await createExporter()
    const getSticker = vi.fn()
    Object.assign(ctx, { imSticker: {
      get: vi.fn(() => ({ capabilities: { ownerPlatformId: 'another-account' }, getSticker })),
    } })

    await expect(ctx.bots[0]!.createMessage('group:42', [h('img', {
      src: 'internal:qq/self/sticker.png',
      'data-crossgram-sticker-provider': 'qq-native', 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    })])).rejects.toThrow('unavailable for this account')

    expect(getSticker).not.toHaveBeenCalled()
    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['a non-native send plan', {
      sticker: { providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png' },
      plan: { type: 'upload' as const },
    }],
    ['a sticker from a different provider', {
      sticker: { providerId: 'other-provider', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png' },
      plan: { type: 'native' as const, providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', reference: { asset: 'a', kind: 'sysface' } },
    }],
    ['a send plan from a different provider', {
      sticker: { providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png' },
      plan: { type: 'native' as const, providerId: 'other-provider', stickerId: 's1', packId: 'pack:1', reference: { asset: 'a', kind: 'sysface' } },
    }],
  ])('rejects metadata when the provider returns %s', async (_name, { sticker, plan }) => {
    const { ctx, platform } = await createExporter()
    const getSticker = vi.fn(async () => sticker)
    const prepareSend = vi.fn(async () => plan)
    Object.assign(ctx, { imSticker: {
      get: vi.fn(() => ({ capabilities: { ownerPlatformId: 'qqnt' }, getSticker, prepareSend })),
    } })

    await expect(ctx.bots[0]!.createMessage('group:42', [h('img', {
      src: 'internal:qq/self/sticker.png',
      'data-crossgram-sticker-provider': 'qq-native', 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    })])).rejects.toThrow(/Satori sticker/u)

    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it('rejects native sticker metadata that does not match the current provider plan', async () => {
    const { ctx, platform } = await createExporter()
    const getSticker = vi.fn(async () => ({
      providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', format: 'static' as const, mimeType: 'image/png',
    }))
    Object.assign(ctx, { imSticker: {
      get: vi.fn(() => ({
        capabilities: { ownerPlatformId: 'qqnt' }, getSticker,
        prepareSend: async () => ({
          type: 'native' as const, providerId: 'qq-native', stickerId: 's1', packId: 'pack:1', reference: { asset: 'different' },
        }),
      })),
    } })

    await expect(ctx.bots[0]!.createMessage('group:42', [h('img', {
      src: 'internal:qq/self/sticker.png',
      'data-crossgram-sticker-provider': 'qq-native', 'data-crossgram-sticker-id': 's1',
      'data-crossgram-sticker-pack': 'pack:1', 'data-crossgram-sticker-name': 'Smile',
      'data-crossgram-sticker-reference': 'eyJhc3NldCI6ImEiLCJraW5kIjoic3lzZmFjZSJ9',
    })])).rejects.toThrow('does not match the provider')

    expect(getSticker).toHaveBeenCalledOnce()
    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it('uses a text placeholder and warning for an unresolved sticker', async () => {
    const { ctx, exporter, warnings } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    Object.assign(ctx, { imSticker: { get: () => ({ resolveAssetUrl: async () => undefined }) } })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('sticker', conversation.id)
    incoming.content = { parts: [{ type: 'sticker', sticker: {
      providerId: 'qq', stickerId: 's1', title: 'Smile', format: 'static', mimeType: 'image/png',
    } }] }

    exporter.handleMessage(session, conversation, incoming, { created: true })

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.event.message!.content).toBe('[sticker: Smile]')
    expect(warnings).toHaveBeenCalledWith('Satori sticker export unavailable provider=%s sticker=%s', 'qq', 's1')
  })

  describe('message.list', () => {
    const group: IMConversation = { id: 'group:42', kind: 'group', spaceId: 'guild:7', title: 'QQ Group' }
    const at = (id: string, timestamp: number): IMMessage => ({ ...message(id, group.id), timestamp })

    it('starts an unanchored page at the newest messages and trims a wide first screen to the limit', async () => {
      const { ctx, platform } = await createExporter()
      platform.getConversation.mockResolvedValueOnce(group)
      platform.getHistory.mockResolvedValueOnce({
        messages: [at('m5', 5), at('m1', 1), at('m4', 4), at('m3', 3), at('m2', 2)],
      })

      const page = await ctx.bots[0]!.getMessageList(group.id, undefined, undefined, 2)

      expect(platform.getHistory).toHaveBeenCalledWith(session, { id: group.id }, { latest: true, limit: 2 })
      expect(page.data.map((item) => item.id)).toEqual(['m4', 'm5'])
      expect(page).toMatchObject({ prev: 'm4', next: 'm4' })
      expect(page.data[0]).toMatchObject({
        content: 'message m4',
        createdAt: 4_000,
        channel: { id: group.id, type: 0, name: group.title },
        guild: { id: 'guild:7', name: group.title },
        user: { id: 'alice', name: 'Alice' },
        member: { name: 'Alice' },
      })
    })

    it('pages before an anchor, excluding the anchor and keeping the messages nearest it', async () => {
      const { ctx, platform } = await createExporter()
      platform.getHistory.mockResolvedValueOnce({
        messages: [at('m1', 1), at('m2', 2), at('m3', 3), at('m4', 4)],
      })

      const page = await ctx.bots[0]!.getMessageList(group.id, 'm4', 'before', 2)

      expect(platform.getHistory).toHaveBeenCalledWith(session, { id: group.id }, {
        before: { id: 'm4', timestamp: 0 }, limit: 2,
      })
      expect(page.data.map((item) => item.id)).toEqual(['m2', 'm3'])
      expect(page).toMatchObject({ prev: 'm2', next: 'm2' })
    })

    it('pages after an anchor toward newer messages', async () => {
      const { ctx, platform } = await createExporter()
      platform.getHistory.mockResolvedValueOnce({
        messages: [at('m4', 4), at('m3', 3), at('m2', 2)],
      })

      const page = await ctx.bots[0]!.getMessageList(group.id, 'm1', 'after', 2)

      expect(platform.getHistory).toHaveBeenCalledWith(session, { id: group.id }, {
        after: { id: 'm1', timestamp: 0 }, limit: 2,
      })
      expect(page.data.map((item) => item.id)).toEqual(['m2', 'm3'])
      expect(page).toMatchObject({ prev: 'm3', next: 'm3' })
    })

    it('keeps a pagination token for a short page whose upstream items were filtered', async () => {
      const { ctx, platform } = await createExporter()
      platform.getHistory.mockResolvedValueOnce({ messages: [at('m2', 2)] })

      const page = await ctx.bots[0]!.getMessageList(group.id, 'm9', 'before', 50)

      expect(page).toMatchObject({ prev: 'm2', next: 'm2' })
    })

    it('ends pagination on an empty upstream page', async () => {
      const { ctx } = await createExporter()

      const page = await ctx.bots[0]!.getMessageList(group.id, 'm1', 'before', 10)

      expect(page).toEqual({ data: [] })
    })

    it('loads both sides and the anchor itself around a message', async () => {
      const { ctx, platform } = await createExporter()
      platform.getHistory
        .mockResolvedValueOnce({ messages: [at('m1', 1), at('m2', 2)] })
        .mockResolvedValueOnce({ messages: [at('m4', 4), at('m5', 5)] })
      platform.getMessage.mockResolvedValueOnce(at('m3', 3))

      const page = await ctx.bots[0]!.getMessageList(group.id, 'm3', 'around', 5)

      expect(platform.getHistory).toHaveBeenNthCalledWith(1, session, { id: group.id }, {
        before: { id: 'm3', timestamp: 0 }, limit: 2,
      })
      expect(platform.getHistory).toHaveBeenNthCalledWith(2, session, { id: group.id }, {
        after: { id: 'm3', timestamp: 0 }, limit: 2,
      })
      expect(page.data.map((item) => item.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
      expect(page).toMatchObject({ prev: 'm1', next: 'm5' })
    })

    it('orders descending on request and skips recalled tombstones', async () => {
      const { ctx, platform } = await createExporter()
      platform.getHistory.mockResolvedValueOnce({
        messages: [at('m1', 1), { ...at('m2', 2), recalled: true }, at('m3', 3)],
      })

      const page = await ctx.bots[0]!.getMessageList(group.id, undefined, 'before', 10, 'desc')

      expect(page.data.map((item) => item.id)).toEqual(['m3', 'm1'])
      expect(page.prev).toBe('m1')
    })

    it('defaults the limit to 50 and caps it at 100', async () => {
      const { ctx, platform } = await createExporter()

      await ctx.bots[0]!.getMessageList(group.id)
      await ctx.bots[0]!.getMessageList(group.id, undefined, 'before', 1_000)

      expect(platform.getHistory.mock.calls.map(([, , query]) => query?.limit)).toEqual([50, 100])
    })

    it('degrades a message with unresolvable media to its text instead of failing the page', async () => {
      const { ctx, platform, warnings } = await createExporter()
      platform.resolveMediaUrl.mockResolvedValue(undefined as never)
      platform.getHistory.mockResolvedValueOnce({ messages: [{
        ...at('m1', 1),
        content: { parts: [
          { type: 'text', text: 'caption' },
          { type: 'media', media: { id: 'photo', kind: 'image' } },
        ] },
      }] })

      const page = await ctx.bots[0]!.getMessageList(group.id)

      expect(page.data[0]!.content).toBe('caption[media]')
      expect(warnings).toHaveBeenCalledWith(
        'Satori history message render degraded conversation=%s message=%s error=%s',
        group.id, 'm1', expect.stringContaining('cannot resolve media URL'),
      )
    })

    it('fails when the platform has no history support', async () => {
      const { ctx, platform } = await createExporter()
      ;(platform as { getHistory?: unknown }).getHistory = undefined

      await expect(ctx.bots[0]!.getMessageList(group.id)).rejects.toThrow('does not support message history')
    })

    it('rejects a page that resolves after its bot session is replaced', async () => {
      const { ctx, exporter, platform } = await createExporter()
      const bot = ctx.bots[0]!
      let resolve!: (page: IMHistoryPage) => void
      platform.getHistory.mockReturnValueOnce(new Promise((done) => { resolve = done }))

      const pending = bot.getMessageList(group.id)
      await vi.waitFor(() => expect(platform.getHistory).toHaveBeenCalled())
      exporter.start(platform, replacementSession)
      resolve({ messages: [at('m1', 1)] })

      await expect(pending).rejects.toThrow('no longer active')
    })
  })

  describe('message.get', () => {
    it('returns a single message with its author and channel', async () => {
      const { ctx, platform } = await createExporter()
      platform.getMessage.mockResolvedValueOnce(message('m1', 'direct:7'))

      await expect(ctx.bots[0]!.getMessage('direct:7', 'm1')).resolves.toMatchObject({
        id: 'm1', content: 'message m1', channel: { id: 'direct:7', type: 1 }, user: { id: 'alice' },
      })
      expect(platform.getMessage).toHaveBeenCalledWith(session, { id: 'direct:7' }, 'm1')
    })

    it('fails for missing and recalled messages', async () => {
      const { ctx, platform } = await createExporter()
      platform.getMessage.mockResolvedValueOnce({ ...message('m2', 'group:42'), recalled: true })

      await expect(ctx.bots[0]!.getMessage('group:42', 'm1')).rejects.toThrow('cannot find message')
      await expect(ctx.bots[0]!.getMessage('group:42', 'm2')).rejects.toThrow('cannot find message')
    })
  })

  it('rejects outbound messages after the exporter session stops', async () => {
    const { ctx, exporter } = await createExporter()
    const bot = ctx.bots[0]!
    exporter.handleDelete(session, { id: 'group:cached', kind: 'group', title: 'Cached' }, [])
    const cache = (exporter as unknown as { _conversations: Map<string, IMConversation> & { maxSize: number } })._conversations
    expect(cache.maxSize).toBeGreaterThan(0)
    expect(cache.size).toBe(1)

    exporter.stop('qqnt')

    expect(cache.size).toBe(0)
    expect(ctx.bots).toHaveLength(0)
    await expect(bot.createMessage('group:42', [h.text('offline')])).rejects.toThrow('not ready')
  })

  it('drops an in-flight session A media event after session B replaces it', async () => {
    const { ctx, exporter, platform } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    let resolveMedia!: (value: { url: string, expiresAt: number, supportsRange: boolean }) => void
    const media = new Promise<{ url: string, expiresAt: number, supportsRange: boolean }>((resolve) => { resolveMedia = resolve })
    platform.resolveMediaUrl.mockReturnValueOnce(media)
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }
    const incoming = message('in-flight', conversation.id)
    incoming.content = { parts: [{ type: 'media', media: { id: 'photo', kind: 'image', name: 'photo.png' } }] }
    const oldBot = ctx.bots[0]!

    exporter.handleMessage(session, conversation, incoming, { created: true })
    await vi.waitFor(() => expect(platform.resolveMediaUrl).toHaveBeenCalledWith(session, expect.objectContaining({ id: 'photo', kind: 'image' })))
    exporter.stop('qqnt')
    exporter.start(platform, replacementSession)
    resolveMedia({ url: 'https://media.test/a.png', expiresAt: Date.now(), supportsRange: true })

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(events).toHaveLength(0)
    expect(platform.resolveMediaUrl).toHaveBeenCalledTimes(1)
    await expect(oldBot.createMessage('group:42', [h.text('stale')])).rejects.toThrow('not ready')
    expect(platform.sendMessage).not.toHaveBeenCalled()
  })

  it('ignores events from another session of the exported platform', async () => {
    const { ctx, exporter } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(replacementSession, conversation, message('wrong-session', conversation.id), { created: true })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(events).toHaveLength(0)
  })

  it('logs failed dispatches without blocking a later bridge callback', async () => {
    const { ctx, exporter, warnings } = await createExporter()
    const events: Session[] = []
    ctx.on('message-created', (event) => { events.push(event) })
    const bot = ctx.bots[0]!
    vi.spyOn(bot, 'dispatch').mockImplementationOnce(() => { throw new Error('listener failed') })
    const conversation: IMConversation = { id: 'group:42', kind: 'group', title: 'QQ Group' }

    exporter.handleMessage(session, conversation, message('broken', conversation.id), { created: true })
    exporter.handleMessage(session, conversation, message('later', conversation.id), { created: true })

    await vi.waitFor(() => expect(warnings).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]?.event.message?.id).toBe('later')
  })

  it('rejects WebSocket identify when server token configuration is absent', async () => {
    const { events } = await createSatoriServer()

    await expect(closedSocket(events, { op: Universal.Opcode.IDENTIFY, body: {} })).resolves.toMatchObject({
      code: 4004, reason: 'invalid token',
    })
  })

  it('rejects WebSocket identify without the configured token', async () => {
    const { events } = await createSatoriServer('test-token')

    await expect(closedSocket(events, { op: Universal.Opcode.IDENTIFY, body: {} })).resolves.toMatchObject({
      code: 4004, reason: 'invalid token',
    })
  })

  it('rejects WebSocket identify with an invalid configured token', async () => {
    const { events } = await createSatoriServer('test-token')

    await expect(closedSocket(events, {
      op: Universal.Opcode.IDENTIFY, body: { token: 'wrong-token' },
    })).resolves.toMatchObject({ code: 4004, reason: 'invalid token' })
  })

  it('closes the socket before Satori identify parsing when a frame exceeds the configured cap', async () => {
    const { events } = await createSatoriServer('test-token', { maxWebSocketPayload: 64 })
    const socket = await openSocket(events)
    const outcome = await new Promise<{ code?: number, error?: Error }>((resolve) => {
      socket.once('close', (code) => resolve({ code }))
      socket.once('error', (error) => resolve({ error }))
      socket.send('x'.repeat(128))
    })

    expect(outcome.code === 1009 || outcome.error).toBeTruthy()
  })

  it('sends READY and META through the real authenticated events socket', async () => {
    const { ctx, events } = await createSatoriServer('test-token', { maxWebSocketPayload: 64 })
    const socket = await openSocket(events)
    const payloads: Array<{ op: Universal.Opcode, body: Record<string, unknown> }> = []
    socket.on('message', (data) => payloads.push(JSON.parse(data.toString())))
    socket.send(JSON.stringify({ op: Universal.Opcode.IDENTIFY, body: { token: 'test-token' } }))

    await vi.waitFor(() => expect(payloads).toHaveLength(1))
    expect(payloads[0]).toMatchObject({ op: Universal.Opcode.READY, body: { logins: [{ platform: 'qq', self_id: 'self' }] } })
    ctx.emit('satori/meta')
    await vi.waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]).toMatchObject({ op: Universal.Opcode.META, body: { proxy_urls: [] } })
    socket.close()
  })

  it('pushes the sender avatar and group card over the authenticated events socket', async () => {
    const { exporter, events } = await createSatoriServer('test-token')
    const socket = await openSocket(events)
    const payloads: Array<{ op: Universal.Opcode, body: Record<string, unknown> }> = []
    socket.on('message', (data) => payloads.push(JSON.parse(data.toString())))
    socket.send(JSON.stringify({ op: Universal.Opcode.IDENTIFY, body: { token: 'test-token' } }))
    await vi.waitFor(() => expect(payloads).toHaveLength(1))

    exporter.handleMessage(session, { id: '42', kind: 'group', title: 'QQ Group' }, {
      ...message('socket', '42'),
      sender: { id: 'alice', firstName: 'Alice', avatar: { id: 'avatar:user:alice', kind: 'image' } },
      senderTitle: '群名片',
    }, { created: true })

    await vi.waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]).toMatchObject({
      op: Universal.Opcode.EVENT,
      body: {
        type: 'message-created',
        user: { id: 'alice', name: 'Alice', nick: 'Alice', avatar: 'https://media.test/file' },
        member: { name: '群名片', nick: '群名片', avatar: 'https://media.test/file' },
        message: { id: 'socket', content: 'message socket' },
      },
    })
    socket.close()
  })

  it('serializes the robot flag as is_bot on the events socket wire', async () => {
    const { exporter, events } = await createSatoriServer('test-token')
    const socket = await openSocket(events)
    const raw: string[] = []
    socket.on('message', (data) => raw.push(data.toString()))
    socket.send(JSON.stringify({ op: Universal.Opcode.IDENTIFY, body: { token: 'test-token' } }))
    await vi.waitFor(() => expect(raw).toHaveLength(1))

    exporter.handleMessage(session, { id: '42', kind: 'group', title: 'QQ Group' }, {
      ...message('robot-socket', '42'),
      senderId: 'robot',
      sender: { id: 'robot', firstName: 'Robot', metadata: { bot: true } },
    }, { created: true })

    await vi.waitFor(() => expect(raw).toHaveLength(2))
    const payload = JSON.parse(raw[1]!) as { body: { user: Record<string, unknown> } }
    expect(payload.body.user).toMatchObject({ id: 'robot', is_bot: true })
    expect(payload.body.user).not.toHaveProperty('isBot')
    socket.close()
  })

  it('does not register the unsupported public proxy route', async () => {
    const { ctx } = await createSatoriServer('test-token')

    const response = await fetch(new URL('/satori/v1/proxy/http://upstream.test/file', ctx.server.baseUrl), {
      headers: { authorization: 'Bearer test-token' },
    })

    expect(response.status).toBe(404)
  })

  it('forwards JSON raw body once to an internal Satori handler', async () => {
    const { ctx } = await createSatoriServer('test-token')
    const expected = Buffer.from('{"message":"你好"}')
    let received: Buffer | undefined
    ctx.bots[0]!.defineInternalRoute('/capture', async ({ body }) => {
      received = Buffer.from(body)
      return { status: 200, body }
    })

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: expected,
    })

    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected)
    expect(received).toEqual(expected)
  })

  it('forwards multipart raw body once to an internal Satori handler', async () => {
    const { ctx } = await createSatoriServer('test-token')
    const expected = Buffer.from('--boundary\r\nContent-Disposition: form-data; name="file"\r\n\r\npayload\r\n--boundary--\r\n')
    let received: Buffer | undefined
    ctx.bots[0]!.defineInternalRoute('/capture', async ({ body }) => {
      received = Buffer.from(body)
      return { status: 200, body }
    })

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'multipart/form-data; boundary=boundary' }, body: expected,
    })

    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected)
    expect(received).toEqual(expected)
  })

  it('returns 413 for oversized JSON and multipart requests before parsing them', async () => {
    const { ctx } = await createSatoriServer('test-token', { maxRequestBodyBytes: 32 })
    const headers = { authorization: 'Bearer test-token' }
    const json = await fetch(new URL('/satori/v1/message.create', ctx.server.baseUrl), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'x'.repeat(64) }),
    })
    const form = new FormData()
    form.append('file', new Blob([Buffer.alloc(64)]), 'large.bin')
    const multipart = await fetch(new URL('/satori/v1/message.create', ctx.server.baseUrl), {
      method: 'POST', headers, body: form,
    })

    expect(json.status).toBe(413)
    expect(multipart.status).toBe(413)
  })

  it('returns 413 for an oversized chunked internal body without invoking its handler', async () => {
    const { ctx } = await createSatoriServer('test-token', { maxRequestBodyBytes: 8 })
    const handler = vi.fn(async () => ({ status: 200 }))
    ctx.bots[0]!.defineInternalRoute('/capture', handler)
    const body = Readable.from([Buffer.alloc(5), Buffer.alloc(5)])

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/octet-stream' },
      body: body as never,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('accepts an internal body exactly at the configured limit', async () => {
    const { ctx } = await createSatoriServer('test-token', { maxRequestBodyBytes: 8 })
    const expected = Buffer.alloc(8, 1)
    let received: Buffer | undefined
    ctx.bots[0]!.defineInternalRoute('/capture', async ({ body }) => {
      received = Buffer.from(body)
      return { status: 200 }
    })

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer test-token' }, body: expected,
    })

    expect(response.status).toBe(200)
    expect(received).toEqual(expected)
  })

  it('rejects an unauthorized oversized body before consuming it', async () => {
    const { ctx } = await createSatoriServer('test-token', { maxRequestBodyBytes: 8 })

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(64),
    })

    expect(response.status).toBe(403)
  })

  it('forwards binary raw body and content type to an internal Satori handler', async () => {
    const { ctx } = await createSatoriServer('test-token')
    const expected = Buffer.from([0, 255, 1, 128])
    let received: Buffer | undefined
    let contentType: string | null
    ctx.bots[0]!.defineInternalRoute('/capture', async ({ body, headers }) => {
      received = Buffer.from(body)
      contentType = new Headers(headers).get('content-type')
      return { status: 200, body }
    })

    const response = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/octet-stream' }, body: expected,
    })

    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected)
    expect(received).toEqual(expected)
    expect(contentType!).toBe('application/octet-stream')
  })

  it('rejects unauthenticated internal traffic before reaching its handler', async () => {
    const { ctx } = await createSatoriServer('test-token')
    const handler = vi.fn(async () => ({ status: 200 }))
    ctx.bots[0]!.defineInternalRoute('/capture', handler)

    const missing = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), { method: 'POST', body: 'body' })
    const invalid = await fetch(new URL('/satori/v1/internal/qq/self/capture', ctx.server.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer wrong' }, body: 'body',
    })

    expect(missing.status).toBe(403)
    expect(invalid.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })

  it('serves guild.get with the group name through the authenticated Satori HTTP route', async () => {
    const { ctx, platform } = await createSatoriServer('test-token')
    platform.getConversation.mockResolvedValueOnce({ id: 'group:42', kind: 'group', title: 'QQ Group' })

    const response = await fetch(new URL('/satori/v1/guild.get', ctx.server.baseUrl), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'satori-platform': 'qq',
        'satori-user-id': 'self',
      },
      body: JSON.stringify({ guild_id: 'group:42' }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ id: 'group:42', name: 'QQ Group' })
    expect(platform.getConversation).toHaveBeenCalledWith(session, 'group:42')
  })

  it('serves guild.member.get through the authenticated Satori HTTP route', async () => {
    const { ctx, platform } = await createSatoriServer('test-token')
    platform.getConversationMember.mockResolvedValueOnce(guildMember)

    const response = await fetch(new URL('/satori/v1/guild.member.get', ctx.server.baseUrl), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'satori-platform': 'qq',
        'satori-user-id': 'self',
      },
      body: JSON.stringify({ guild_id: 'guild:7', user_id: 'alice' }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      user: { id: 'alice', name: 'Alice Member', nick: 'Alice Member' },
      name: 'Moderator', nick: 'Moderator', title: 'Moderator', joined_at: 1_700_000_000_000,
    })
    expect(platform.getConversationMember).toHaveBeenCalledWith(session, { id: 'guild:7' }, 'alice')
  })

  it('serves message.list pages with snake_case fields through the authenticated Satori HTTP route', async () => {
    const { ctx, platform } = await createSatoriServer('test-token')
    platform.getHistory
      .mockResolvedValueOnce({ messages: [3, 2, 1].map((n) => ({ ...message(`m${n}`, 'group:42'), timestamp: n })) })
      .mockResolvedValueOnce({ messages: [] })
    const list = (body: object) => fetch(new URL('/satori/v1/message.list', ctx.server.baseUrl), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'satori-platform': 'qq',
        'satori-user-id': 'self',
      },
      body: JSON.stringify(body),
    })

    const first = await list({ channel_id: 'group:42', limit: 2 })
    expect(first.status).toBe(200)
    await expect(first.json()).resolves.toMatchObject({
      data: [
        { id: 'm2', content: 'message m2', created_at: 2_000, channel: { id: 'group:42' }, user: { id: 'alice' } },
        { id: 'm3', created_at: 3_000 },
      ],
      prev: 'm2',
      next: 'm2',
    })
    const last = await list({ channel_id: 'group:42', next: 'm2', limit: 2 })
    await expect(last.json()).resolves.toEqual({ data: [] })
    expect(platform.getHistory).toHaveBeenNthCalledWith(1, session, { id: 'group:42' }, { latest: true, limit: 2 })
    expect(platform.getHistory).toHaveBeenNthCalledWith(2, session, { id: 'group:42' }, {
      before: { id: 'm2', timestamp: 0 }, limit: 2,
    })
  })

  it('serves Satori meta and message.create through the patched server plugin', async () => {
    const ctx = new Context()
    const disposePlatform = ctx.provide('imPlatform', { ingestLocalMessage: vi.fn(async () => ({})) } as never)
    disposals.push({ dispose: disposePlatform })
    const fibers = [
      ctx.plugin(Http),
      ctx.plugin(Server, { host: '127.0.0.1', port: 0 }),
      ctx.plugin(Satori),
    ]
    disposals.push(...fibers)
    await Promise.all(fibers)
    const satoriServer = ctx.plugin(SatoriServer, { path: '/satori', token: 'test-token', webhooks: [] })
    disposals.push(satoriServer)
    await satoriServer
    await new Promise((resolve) => setTimeout(resolve, 50))
    const platform = new TestPlatform()
    const exporter = new SatoriExporter(ctx, { platformId: 'qqnt', platform: 'qq' }, { warn: vi.fn() })
    exporter.start(platform, session)

    const endpoint = new URL('/satori/v1/meta', ctx.server.baseUrl)
    await expect(fetch(endpoint, { method: 'POST' })).resolves.toMatchObject({ status: 403 })
    await expect(fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer wrong' } }))
      .resolves.toMatchObject({ status: 403 })
    const meta = await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer test-token' } })
    expect(meta.status).toBe(200)
    await expect(meta.json()).resolves.toMatchObject({
      logins: [{ platform: 'qq', self_id: 'self' }],
    })

    const created = await fetch(new URL('/satori/v1/message.create', ctx.server.baseUrl), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'satori-platform': 'qq',
        'satori-user-id': 'self',
      },
      body: JSON.stringify({ channel_id: 'group:42', content: 'hello from Koishi' }),
    })
    expect(created.status).toBe(200)
    await expect(created.json()).resolves.toMatchObject([{ id: 'sent:1', channel: { id: 'group:42' } }])
    expect(platform.sendMessage).toHaveBeenCalledWith(
      session, { id: 'group:42' }, { parts: [{ type: 'text', text: 'hello from Koishi' }] },
    )
    const deleted = await fetch(new URL('/satori/v1/message.delete', ctx.server.baseUrl), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'satori-platform': 'qq',
        'satori-user-id': 'self',
      },
      body: JSON.stringify({ channel_id: 'group:42', message_id: 'sent:1' }),
    })
    expect(deleted.status).toBe(200)
    await expect(deleted.text()).resolves.toBe('')
    expect(platform.deleteMessages).toHaveBeenCalledWith(
      session, { id: 'group:42' }, ['sent:1'], { forEveryone: true },
    )
  })
})
