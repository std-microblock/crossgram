import { EventEmitter } from 'node:events'
import { Context, type Logger } from 'cordis'
import { Collection, type Client } from 'discord.js-selfbot-v13'
import { describe, expect, it, vi } from 'vitest'
import { IMPlatformService, type IMEvent, type IMMedia, type PlatformSession } from '@mtproto-relay/bridge'
import { apply, Config, DiscordPlatform, type DiscordMediaLocator } from './index.js'

const session: PlatformSession = {
  platformSessionId: 'discord-user-session', platformId: 'discord', userId: '100',
  credentials: {}, metadata: {},
}

function user(id: string, name: string, bot = false) {
  return {
    id, username: name.toLowerCase(), globalName: name, displayName: name, discriminator: '0',
    avatar: `avatar-${id}`, bot,
    displayAvatarURL: () => `https://cdn.example/avatar/${id}.png`,
  }
}

function message(channel: any, options: Partial<any> = {}) {
  const author = Object.hasOwn(options, 'author') ? options.author : user('200', 'Alice')
  const value = {
    id: options.id ?? '900000000000000001', channelId: channel.id, channel, author,
    member: options.member ?? null, nonce: options.nonce ?? null,
    content: options.content ?? 'hello', cleanContent: options.content ?? 'hello',
    attachments: options.attachments ?? new Collection(), stickers: options.stickers ?? new Collection(),
    reactions: options.reactions ?? { cache: new Collection() },
    mentions: options.mentions ?? {
      users: new Collection(), members: new Collection(), channels: new Collection(),
    },
    embeds: options.embeds ?? [], system: options.system ?? false, type: options.type ?? 'DEFAULT',
    createdTimestamp: options.createdTimestamp ?? 1_900_000_000_000,
    editedTimestamp: options.editedTimestamp ?? null, reference: options.reference ?? null,
    partial: false,
    fetch: vi.fn(), edit: vi.fn(), delete: vi.fn(), forward: vi.fn(), markRead: vi.fn(),
    react: vi.fn(),
  }
  value.fetch.mockResolvedValue(value)
  return value
}

function dmChannel(id = '800000000000000001') {
  const recipient = user('200', 'Alice')
  const channel: any = {
    id, type: 'DM', recipient, lastMessageId: null,
    messages: { cache: new Collection(), fetch: vi.fn(), delete: vi.fn() },
    send: vi.fn(),
  }
  return channel
}

function fakeClient(channels: any[] = []) {
  const emitter = new EventEmitter() as any
  emitter.user = user('100', 'Self')
  emitter.channels = {
    cache: new Collection(channels.map((channel) => [channel.id, channel])),
    fetch: vi.fn(async (id: string) => emitter.channels.cache.get(id) ?? null),
  }
  emitter.users = { fetch: vi.fn(async (id: string) => id === emitter.user.id ? emitter.user : user(id, `User ${id}`)) }
  emitter.relationships = { fetch: vi.fn(), friendCache: new Collection([['200', user('200', 'Alice')]]) }
  emitter.guilds = { cache: new Collection(channels.flatMap((channel) =>
    channel.guild ? [[channel.guild.id, channel.guild] as const] : [])) }
  emitter.isReady = vi.fn(() => true)
  emitter.login = vi.fn(async () => 'token')
  emitter.destroy = vi.fn()
  emitter.refreshAttachmentURL = vi.fn(async (url: string) => [{ original: url, refreshed: `${url}?renewed=1` }])
  return emitter as Client
}

function guildChannels(childCount: number) {
  const guild: any = {
    id: '700000000000000001', name: 'Large guild', systemChannelId: '800000000000000000',
    memberCount: 42, iconURL: () => null, channels: { cache: new Collection() },
  }
  const channels = Array.from({ length: childCount + 1 }, (_, index) => {
    const id = `8${String(index).padStart(17, '0')}`
    return {
      id, type: 'GUILD_TEXT', guild, name: index === 0 ? 'general' : `channel-${index}`,
      parent: null, rawPosition: index, viewable: true, lastMessageId: null,
      createdTimestamp: 1_900_000_000_000 + index,
      messages: { cache: new Collection(), fetch: vi.fn(), delete: vi.fn() },
      permissionsFor: () => ({ has: () => true }), isThread: () => false,
    }
  })
  guild.channels.cache = new Collection(channels.map((channel) => [channel.id, channel]))
  return { guild, channels }
}

describe('DiscordPlatform userbot', () => {
  it('maps the normal user account without attempting a bot login', async () => {
    const client = fakeClient()
    const platform = new DiscordPlatform({ token: 'user-token' }, { client })

    await expect(platform.getAccount()).resolves.toMatchObject({
      credentials: {},
      user: {
        id: '100', firstName: 'Self', username: 'self',
        avatar: { kind: 'image', locator: { url: 'https://cdn.example/avatar/100.png' } },
      },
    })
    expect(client.login).not.toHaveBeenCalled()
  })

  it('logs in lazily with the configured user token and rejects a missing token', async () => {
    const ready = fakeClient()
    ;(ready as any).isReady.mockReturnValue(false)
    const platform = new DiscordPlatform({ token: 'normal-user-token' }, { client: ready })
    await platform.getAccount()
    expect(ready.login).toHaveBeenCalledWith('normal-user-token')

    const missing = fakeClient()
    ;(missing as any).isReady.mockReturnValue(false)
    await expect(new DiscordPlatform({}, { client: missing }).getAccount())
      .rejects.toThrow('user token is required')
  })

  it('paginates private dialogs and restores READY unread/read boundaries', async () => {
    const first = dmChannel('800000000000000001')
    const second = dmChannel('800000000000000002')
    const read = message(second, { id: '900000000000000001', content: 'read' })
    const unread = message(second, { id: '900000000000000002', content: 'unread' })
    second.lastMessageId = unread.id
    second.messages.fetch.mockImplementation(async (input: any) => {
      if (input === read.id) return read
      if (input === unread.id) return unread
      if (input?.after === read.id) return new Collection([[unread.id, unread]])
      return new Collection()
    })
    const client = fakeClient([first, second])
    const platform = new DiscordPlatform({ token: 'token' }, { client })
    ;(client as any).emit('raw', { t: 'READY', d: { read_state: { entries: [{
      id: second.id, last_message_id: read.id, mention_count: 1,
    }] } } })

    await expect(platform.getDialogs(session, { limit: 1 })).resolves.toMatchObject({
      total: 2, nextCursor: '1',
      dialogs: [{
        unreadCount: 1,
        lastMessage: { id: unread.id, content: { parts: [{ type: 'text', text: 'unread' }] } },
        readInboxMaxMessage: { id: read.id },
      }],
    })
    await expect(platform.getDialogs(session, { cursor: '1', limit: 1 })).resolves.toMatchObject({
      dialogs: [{ conversation: { id: first.id, kind: 'direct' } }],
    })
  })

  it('ignores null and authorless messages in dialog and history collections', async () => {
    const channel = dmChannel()
    const read = message(channel, { id: '900000000000000001', content: 'read' })
    const authorless = message(channel, { id: '900000000000000002', author: null, content: 'partial' })
    const unread = message(channel, { id: '900000000000000003', content: 'unread' })
    channel.lastMessageId = unread.id
    channel.messages.cache.set(read.id, read)
    channel.messages.cache.set(authorless.id, authorless)
    channel.messages.cache.set('900000000000000004', null)
    channel.messages.fetch.mockImplementation(async (input: any) => {
      if (input?.after === read.id) return new Collection([
        [authorless.id, authorless], ['900000000000000004', null], [unread.id, unread],
      ])
      return new Collection([
        [authorless.id, authorless], ['900000000000000004', null], [unread.id, unread],
      ])
    })
    const client = fakeClient([channel])
    const platform = new DiscordPlatform({ token: 'token' }, { client })
    ;(client as any).emit('raw', { t: 'READY', d: { read_state: { entries: [{
      id: channel.id, last_message_id: read.id, mention_count: 0,
    }] } } })

    await expect(platform.getDialogs(session)).resolves.toMatchObject({
      dialogs: [{ unreadCount: 1, lastMessage: { id: unread.id }, readInboxMaxMessage: { id: read.id } }],
    })
    await expect(platform.getHistory(session, { id: channel.id }, { limit: 10 })).resolves.toMatchObject({
      messages: [{ id: unread.id }],
    })
    await expect((platform as any).mapDialog(channel, false)).resolves.toMatchObject({
      unreadCount: 1,
    })
  })

  it('coalesces identical concurrent dialog loads and releases the completed flight', async () => {
    const channel = dmChannel()
    const latest = message(channel, { id: '900000000000000010' })
    channel.lastMessageId = latest.id
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    channel.messages.fetch.mockImplementation(async () => {
      await gate
      return latest
    })
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel]) })

    const requests = Array.from({ length: 32 }, () => platform.getDialogs(session, { limit: 25 }))
    await vi.waitFor(() => expect(channel.messages.fetch).toHaveBeenCalledOnce())
    release()
    const pages = await Promise.all(requests)
    expect(pages).toHaveLength(32)
    expect(pages.every((page) => page.dialogs[0]?.lastMessage?.id === latest.id)).toBe(true)

    await platform.getDialogs(session, { limit: 25 })
    expect(channel.messages.fetch).toHaveBeenCalledTimes(2)
  })

  it('bounds Discord channel mapping concurrency', async () => {
    let active = 0
    let maximum = 0
    const channels = Array.from({ length: 24 }, (_, index) => {
      const channel = dmChannel(`800000000000000${String(index).padStart(3, '0')}`)
      const latest = message(channel, { id: `900000000000000${String(index).padStart(3, '0')}` })
      channel.lastMessageId = latest.id
      channel.messages.fetch.mockImplementation(async () => {
        active++
        maximum = Math.max(maximum, active)
        await new Promise((resolve) => setTimeout(resolve, 2))
        active--
        return latest
      })
      return channel
    })
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient(channels) })

    const page = await platform.getDialogs(session, { limit: channels.length })
    expect(page.dialogs).toHaveLength(channels.length)
    expect(maximum).toBeGreaterThan(1)
    expect(maximum).toBeLessThanOrEqual(8)
  })

  it('lists guild channels lazily without prefetching messages or flattening nested threads', async () => {
    const { guild, channels } = guildChannels(250)
    for (const [index, channel] of channels.entries()) {
      channel.lastMessageId = `9${String(index).padStart(17, '0')}`
    }
    const threads = channels.slice(1, 51).map((parent, index) => ({
      id: `7${String(index).padStart(17, '0')}`, type: 'GUILD_PUBLIC_THREAD', guild,
      name: `thread-${index}`, parent, viewable: true, lastMessageId: `6${String(index).padStart(17, '0')}`,
      createdTimestamp: 1_900_000_100_000 + index, memberCount: 2,
      messages: { cache: new Collection(), fetch: vi.fn(), delete: vi.fn() },
      permissionsFor: () => ({ has: () => true }), isThread: () => true,
    }))
    guild.channels.cache = new Collection([...channels, ...threads].map((channel) => [channel.id, channel]))
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([...channels, ...threads]) })

    const roots = await platform.getDialogs(session, { limit: 1 })
    expect(roots).toMatchObject({
      total: 1,
      dialogs: [{ conversation: { id: `discord:guild:${guild.id}`, metadata: { hasSubchannels: true } } }],
    })
    expect(roots.dialogs[0]?.lastMessage).toBeUndefined()
    const first = await platform.getSubdialogs(session, { id: `discord:guild:${guild.id}` }, { limit: 25 })
    const second = await platform.getSubdialogs(
      session,
      { id: `discord:guild:${guild.id}` },
      { cursor: first.nextCursor, limit: 25 },
    )

    expect(first).toMatchObject({ total: 250, nextCursor: '25' })
    expect(first.dialogs).toHaveLength(25)
    expect(second.dialogs).toHaveLength(25)
    expect(new Set([...first.dialogs, ...second.dialogs].map((dialog) => dialog.conversation.id)).size).toBe(50)
    expect([...first.dialogs, ...second.dialogs].every((dialog) =>
      dialog.lastMessage?.id === `discord:topic:${dialog.conversation.id}`)).toBe(true)
    expect([...channels, ...threads].every((channel) => !channel.messages.fetch.mock.calls.length)).toBe(true)
    expect([...first.dialogs, ...second.dialogs].every((dialog) =>
      dialog.conversation.metadata?.discordChannelType !== 'GUILD_PUBLIC_THREAD')).toBe(true)
  })

  it('maps user mentions, channel links, custom emoji, attachments, replies, and sender aliases', async () => {
    const channel = dmChannel()
    const mentioned = user('300', 'Mentioned')
    const linked = dmChannel('800000000000000099')
    const attachment = {
      id: '700000000000000001', name: 'photo.png', contentType: 'image/png', size: 42,
      width: 10, height: 20, duration: null, url: 'https://cdn.example/photo.png',
    }
    const input = message(channel, {
      content: '<@300> see <#800000000000000099> <:party:600000000000000001>',
      member: { displayName: 'Guild Alice' },
      attachments: new Collection([[attachment.id, attachment]]),
      mentions: {
        users: new Collection([[mentioned.id, mentioned]]),
        members: new Collection([[mentioned.id, { displayName: 'Server Mention' }]]),
        channels: new Collection([[linked.id, linked]]),
      },
      reference: { messageId: '900000000000000000' },
    })
    channel.messages.fetch.mockResolvedValue(input)
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel, linked]) })

    const mapped = await platform.getMessage(session, { id: channel.id }, input.id)
    expect(mapped).toMatchObject({
      sender: { firstName: 'Guild Alice' }, replyToId: '900000000000000000',
      content: { parts: [
        {
          type: 'text', text: '@Server Mention see #Alice :party:',
          entities: [
            { type: 'mention', offset: 0, userId: '300' },
            { type: 'conversation-link', conversation: { id: linked.id } },
            { type: 'custom-emoji', definition: { key: 'custom:600000000000000001' } },
          ],
        },
        { type: 'media', media: {
          kind: 'image', size: 42, width: 10, height: 20,
          locator: { url: 'https://cdn.example/photo.png', refreshable: true },
        } },
      ] },
    })
  })

  it('recovers an invalid cached creation time from the Discord snowflake', async () => {
    const channel = dmChannel()
    const input = message(channel, {
      id: '900000000000000001',
      createdTimestamp: Number.NaN,
    })
    channel.messages.fetch.mockResolvedValue(input)
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel]) })

    const mapped = await platform.getMessage(session, { id: channel.id }, input.id)
    const expected = Number(((BigInt(input.id) >> 22n) + 1_420_070_400_000n) / 1_000n)
    expect(mapped?.timestamp).toBe(expected)
    expect(mapped?.nativeOrderKey).toBe('00900000000000000001')
    expect(Number.isSafeInteger(mapped?.timestamp)).toBe(true)
  })

  it('forwards history anchors and returns a stable next cursor', async () => {
    const channel = dmChannel()
    const older = message(channel, { id: '900000000000000001', content: 'older' })
    const newer = message(channel, { id: '900000000000000002', content: 'newer' })
    channel.messages.fetch.mockResolvedValue(new Collection([[older.id, older], [newer.id, newer]]))
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel]) })

    await expect(platform.getHistory(session, { id: channel.id }, {
      before: { id: '900000000000000010', timestamp: 10 }, limit: 2,
    })).resolves.toMatchObject({
      messages: [{ id: newer.id }, { id: older.id }], nextCursor: older.id,
    })
    expect(channel.messages.fetch).toHaveBeenCalledWith({
      limit: 2, before: '900000000000000010', after: undefined,
    })
  })

  it('encodes Telegram mentions and uploads mixed media with progress', async () => {
    const channel = dmChannel()
    const sent = message(channel, { id: '900000000000000003', author: user('100', 'Self'), content: '<@300> hi' })
    channel.send.mockResolvedValue(sent)
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel]) })
    const progress: number[] = []

    await platform.sendMessage(session, { id: channel.id }, { parts: [
      { type: 'text', text: '@Bob hi', entities: [{ type: 'mention', offset: 0, length: 4, userId: '300' }] },
      { type: 'media', media: {
        kind: 'file', name: 'note.txt', size: 5,
        source: { size: 5, async *stream() { yield new Uint8Array([1, 2]); yield new Uint8Array([3, 4, 5]) } },
      } },
    ] }, { onProgress: (item) => { progress.push(item.transferredBytes) } })

    expect(progress).toEqual([2, 5])
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      content: '<@300> hi', allowedMentions: { parse: [], users: ['300'], repliedUser: false },
      files: [{ attachment: Buffer.from([1, 2, 3, 4, 5]), name: 'note.txt' }],
      nonce: expect.any(String),
    }))
  })

  it('publishes gateway message/edit/delete/read events and removes listeners on unsubscribe', async () => {
    const channel = dmChannel()
    const client = fakeClient([channel])
    const platform = new DiscordPlatform({ token: 'token' }, { client })
    const events: IMEvent[] = []
    const unsubscribe = await platform.subscribe(session, (event) => { events.push(event) })
    const created = message(channel)
    const edited = message(channel, { editedTimestamp: 1_900_000_001_000 })

    ;(client as any).emit('messageCreate', created)
    ;(client as any).emit('messageUpdate', created, edited)
    ;(client as any).emit('messageDelete', created)
    ;(client as any).emit('raw', { t: 'MESSAGE_ACK', d: { channel_id: channel.id, message_id: created.id } })
    await vi.waitFor(() => expect(events.map((event) => event.type)).toEqual([
      'message', 'message-edit', 'message-delete', 'read',
    ]))
    await unsubscribe()
    ;(client as any).emit('messageCreate', created)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events).toHaveLength(4)
    expect(client.listenerCount('messageCreate')).toBe(0)
    expect(client.listenerCount('threadUpdate')).toBe(0)
  })

  it('marks an exact Discord message read directly via REST without fetching the message', async () => {
    const channel = dmChannel()
    const target = message(channel)
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ token: null }), { status: 200 }))
    const platform = new DiscordPlatform({ token: 'user-tok' }, { client: fakeClient([channel]), fetch: fetchMock as typeof fetch })

    await platform.markRead(session, { conversationId: channel.id, messageId: target.id })
    expect(channel.messages.fetch).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith(
      `https://discord.com/api/v9/channels/${channel.id}/messages/${target.id}/ack`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'user-tok', 'content-type': 'application/json' }),
        body: JSON.stringify({ token: null }),
      }),
    )
  })

  it('refreshes signed CDN URLs, honors ranges, chunks output, and reports progress', async () => {
    const client = fakeClient()
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => new Response(
      new Uint8Array([3, 4, 5, 6]), { status: 206, headers: { 'content-range': 'bytes 2-5/8' } },
    ))
    const platform = new DiscordPlatform(
      { token: 'token', downloadChunkSize: 2 },
      { client, fetch: fetchMock as typeof fetch },
    )
    const media: IMMedia<DiscordMediaLocator> = {
      id: 'media', kind: 'file', locator: { url: 'https://cdn.example/file', refreshable: true },
    }
    const chunks: number[][] = []
    const progress: number[] = []
    for await (const chunk of platform.downloadMedia(session, media, {
      offset: 2, limit: 4, onProgress: (item) => { progress.push(item.transferredBytes) },
    })) chunks.push([...chunk])

    expect(client.refreshAttachmentURL).toHaveBeenCalledWith('https://cdn.example/file')
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example/file?renewed=1', expect.objectContaining({
      headers: { Range: 'bytes=2-5' },
    }))
    expect(chunks).toEqual([[3, 4], [5, 6]])
    expect(progress).toEqual([2, 4])
  })

  it('removes raw listener and clears nonce timers without destroying an injected client on stop', async () => {
    vi.useFakeTimers()
    try {
      const channel = dmChannel()
      channel.send.mockResolvedValue(message(channel, { id: '900000000000000009', author: user('100', 'Self') }))
      const client = fakeClient([channel])
      const platform = new DiscordPlatform({ token: 'token' }, { client })
      expect(client.listenerCount('raw')).toBe(1)

      await platform.sendMessage(session, { id: channel.id }, { parts: [{ type: 'text', text: 'hi' }] })
      expect(vi.getTimerCount()).toBe(1)

      await platform.stop()
      expect(client.listenerCount('raw')).toBe(0)
      expect(client.destroy).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('destroys a self-owned client and logs unexpected vs expected fetch errors appropriately', async () => {
    const owned = new DiscordPlatform({ token: 'token' })
    const destroySpy = vi.spyOn(owned.client, 'destroy').mockImplementation(() => {})
    await owned.stop()
    expect(destroySpy).toHaveBeenCalledOnce()

    const channel = dmChannel()
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger
    const platform = new DiscordPlatform({ token: 'token' }, { client: fakeClient([channel]) }, logger)
    channel.messages.fetch.mockRejectedValueOnce(Object.assign(new Error('Unknown Message'), { code: 10_008 }))
    await expect(platform.getMessage(session, { id: channel.id }, '1')).resolves.toBeNull()
    expect(logger.debug).toHaveBeenCalledOnce()
    expect(logger.warn).not.toHaveBeenCalled()

    channel.messages.fetch.mockRejectedValueOnce(new Error('boom'))
    await expect(platform.getMessage(session, { id: channel.id }, '2')).resolves.toBeNull()
    expect(logger.warn).toHaveBeenCalledOnce()
  })

  it('unregisters before stopping the platform when the Cordis plugin disposes', async () => {
    const ctx = new Context()
    const service = new IMPlatformService(ctx)
    const order: string[] = []
    service.setStopPlatform(async () => {
      await Promise.resolve()
      order.push('stopPlatform')
    })
    const origStop = DiscordPlatform.prototype.stop
    const stopSpy = vi.spyOn(DiscordPlatform.prototype, 'stop').mockImplementation(async function (this: DiscordPlatform) {
      order.push('platform.stop')
      return origStop.call(this)
    })
    try {
      const fork = await ctx.plugin({ name: 'test-discord', inject: ['imPlatform'], apply }, { token: 'token' })
      expect(service.get('discord')).toBeInstanceOf(DiscordPlatform)
      await fork.dispose()
      expect(order).toEqual(['stopPlatform', 'platform.stop'])
      expect(service.get('discord')).toBeUndefined()
    } finally {
      stopSpy.mockRestore()
    }
  })

  it('defaults sync.block to false and syncs mute, mentions, unreadMark, relationships, and guild folders', async () => {
    const parsed = Config({ token: 'tok' } as any)
    expect(parsed.sync.block).toBe(false)
    expect(parsed.sync.mute).toBe(true)

    const dm = dmChannel('800000000000000999')
    dm.lastMessageId = '900000000000000010'
    const { guild, channels } = guildChannels(1)
    channels[0]!.lastMessageId = '900000000000000020'
    channels[1]!.lastMessageId = '900000000000000030'
    const client = fakeClient([dm, ...channels])
    const calls: Array<{ url: string, method: string, body?: unknown }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      return new Response('{}', { status: 200 })
    })
    const platform = new DiscordPlatform({ token: 'tok' }, { client, fetch: fetchMock as typeof fetch })
    const futureIso = new Date(Date.now() + 3_600_000).toISOString()

    // READY hydration (both entries & array forms)
    ;(client as any).emit('raw', {
      t: 'READY',
      d: {
        read_state: [{ id: dm.id, last_message_id: '900000000000000005', mention_count: 3 }],
        user_guild_settings: {
          entries: [
            {
              guild_id: guild.id,
              muted: true,
              mute_config: { end_time: futureIso },
              channel_overrides: [{ channel_id: channels[1]!.id, muted: false }],
            },
            { guild_id: null, channel_overrides: [{ channel_id: dm.id, muted: true, mute_config: null }] },
          ],
        },
        user_settings: {
          guild_folders: [
            { id: null, name: null, guild_ids: ['700000000000000099'] },
            { id: 42, name: 'Dev', guild_ids: [guild.id], color: null },
          ],
        },
        relationships: [
          { id: '200', type: 1 },
          { id: '300', type: 2 },
        ],
      },
    })

    expect(await platform.getBlockedUsers()).toEqual(['300'])
    expect(await platform.getFolders()).toEqual([{ id: '42', title: 'Dev', memberIds: [`discord:guild:${guild.id}`], order: 0 }])

    const dialogs = await platform.getDialogs(session)
    const dmDialog = dialogs.dialogs.find((d) => d.conversation.id === dm.id)
    expect(dmDialog?.state).toEqual({ mute: { muted: true }, unreadMentions: { count: 3 } })
    const guildDialog = dialogs.dialogs.find((d) => d.conversation.id === `discord:guild:${guild.id}`)
    expect(guildDialog?.state?.mute?.muted).toBe(true)
    expect(guildDialog?.state?.mute?.until).toBeGreaterThan(Math.floor(Date.now() / 1_000))

    // Real-time gateway events
    const events: IMEvent[] = []
    const unsub = await platform.subscribe(session, (e) => { events.push(e) })
    ;(client as any).emit('raw', { t: 'RELATIONSHIP_ADD', d: { user: { id: '400' }, type: 2 } })
    ;(client as any).emit('raw', { t: 'RELATIONSHIP_REMOVE', d: { id: '300', type: 2 } })
    ;(client as any).emit('raw', { t: 'USER_GUILD_SETTINGS_UPDATE', d: { guild_id: guild.id, muted: false, mute_config: null, channel_overrides: [] } })
    await vi.waitFor(() => expect(events).toHaveLength(3))
    expect(events).toEqual([
      { type: 'block', userId: '400', blocked: true },
      { type: 'block', userId: '300', blocked: false },
      { type: 'conversation-state', conversationId: `discord:guild:${guild.id}`, patch: { mute: { muted: false } } },
    ])

    // Outbound REST calls bypass buggy discord.js-selfbot-v13 managers
    await platform.updateConversationState(session, `discord:guild:${guild.id}`, { mute: { muted: true } })
    await platform.updateConversationState(session, dm.id, { mute: { muted: true }, unreadMark: true })
    await platform.clearUnreadMentions(session, dm.id)
    await platform.blockUser(session, dm.id, true)
    await platform.blockUser(session, '400', false)
    await platform.upsertFolder(session, { title: 'Games', memberIds: [guild.id ? `discord:guild:${guild.id}` : ''] })
    await platform.deleteFolder(session, '42')

    expect(calls[0]).toEqual({
      url: `https://discord.com/api/v9/users/@me/guilds/${guild.id}/settings`,
      method: 'PATCH',
      body: { muted: true, mute_config: { selected_time_window: -1, end_time: null } },
    })
    expect(calls[1]).toEqual({
      url: 'https://discord.com/api/v9/users/@me/guilds/@me/settings',
      method: 'PATCH',
      body: { channel_overrides: { [dm.id]: { muted: true, mute_config: { selected_time_window: -1, end_time: null } } } },
    })
    expect(calls[2]).toEqual({
      url: `https://discord.com/api/v9/channels/${dm.id}/messages/900000000000000009/ack`,
      method: 'POST',
      body: { manual: true, mention_count: 0 },
    })
    // Clears mention_count on the current read cursor (900000000000000009) without advancing past unread 900000000000000010.
    expect(calls[3]).toEqual({
      url: `https://discord.com/api/v9/channels/${dm.id}/messages/900000000000000009/ack`,
      method: 'POST',
      body: { manual: true, mention_count: 0 },
    })
    // DM channel ID resolved to recipient user ID '200'
    expect(calls[4]).toEqual({
      url: 'https://discord.com/api/v9/users/@me/relationships/200',
      method: 'PUT',
      body: { type: 2 },
    })
    expect(calls[5]).toEqual({
      url: 'https://discord.com/api/v9/users/@me/relationships/400',
      method: 'DELETE',
      body: undefined,
    })
    expect(calls[6]?.url).toBe('https://discord.com/api/v9/users/@me/settings')
    expect((calls[6]?.body as any)?.guild_folders?.some((f: any) => f.id === null && f.guild_ids[0] === '700000000000000099')).toBe(true)

    await unsub()
  })
})
