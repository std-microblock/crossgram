import { describe, expect, it, vi } from 'vitest'
import type { Bot } from '@satorijs/core'
import type { PlatformSession } from '@mtproto-relay/bridge'
import { apply } from './index.js'
import { SatoriPlatform } from './platform.js'

const session: PlatformSession = {
  platformSessionId: 'session', platformId: 'satori', userId: 'self', credentials: {}, metadata: {},
}

function makeBot(): Bot {
  return {
    sid: 'mock:self', selfId: 'self', userId: 'self', platform: 'mock',
    user: { id: 'self', name: 'Mock Account' },
    features: [
      'message.create', 'message.list', 'message.get', 'message.update', 'message.delete',
      'guild.list', 'channel.list', 'friend.list', 'guild.member.list', 'user.get',
    ],
    getLogin: vi.fn(async () => ({
      sn: 1, adapter: 'mock', platform: 'mock', status: 1, features: [],
      user: { id: 'self', name: 'Mock Account' },
    })),
    getGuildList: vi.fn(async () => ({
      data: [{ id: 'guild', name: 'Guild' }], next: undefined,
    })),
    getChannelList: vi.fn(async () => ({
      data: [
        { id: 'general', type: 0, name: 'General' },
        { id: 'voice', type: 3, name: 'Voice' },
      ],
    })),
    getFriendList: vi.fn(async () => ({ data: [{ user: { id: 'alice', name: 'Alice' } }] })),
    getMessageList: vi.fn(async () => ({
      data: [{ id: 'm1', channel: { id: 'general', type: 0 }, user: { id: 'alice' }, content: 'hello' }],
      next: 'history-next',
    })),
    getMessage: vi.fn(async (channelId: string, id: string) => ({
      id, channel: { id: channelId, type: 0 }, user: { id: 'alice' }, content: 'one',
    })),
    createMessage: vi.fn(async (channelId: string) => ([{
      id: 'sent', channel: { id: channelId, type: 0 }, user: { id: 'self' }, content: 'sent',
    }])),
    createUpload: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(),
  } as unknown as Bot
}

function context(bot: Bot) {
  return {
    bots: [bot],
    logger: () => ({ warn: vi.fn() }),
    on: vi.fn(() => vi.fn()),
    http: { file: vi.fn(), get: vi.fn() },
  } as never
}

describe('SatoriPlatform', () => {
  it('projects one imported bot into account, dialogs, contacts, history, and actions', async () => {
    const bot = makeBot()
    const platform = new SatoriPlatform(context(bot), 'mock:self')

    await expect(platform.getAccount()).resolves.toMatchObject({
      user: { id: 'self', firstName: 'Mock Account' },
      credentials: { satoriBotSid: 'mock:self' },
    })
    expect(platform.capabilities).toMatchObject({
      history: true,
      messageActions: { delete: { own: { supported: true } }, edit: { mode: 'native' } },
    })
    await expect(platform.getDialogs(session)).resolves.toMatchObject({
      dialogs: [{ conversation: { id: 'general', kind: 'channel', title: 'General', spaceId: 'guild' } }],
    })
    await expect(platform.getContacts(session)).resolves.toMatchObject({
      users: [{ id: 'alice', firstName: 'Alice' }],
    })
    await expect(platform.getHistory(session, { id: 'general' }, { limit: 20 })).resolves.toMatchObject({
      messages: [{ id: 'm1', conversationId: 'general', senderId: 'alice' }],
      nextCursor: 'history-next',
    })
    await expect(platform.sendMessage(session, { id: 'general' }, {
      parts: [{ type: 'text', text: 'sent' }],
    })).resolves.toMatchObject({ id: 'sent', outgoing: true, sourceIds: ['sent'] })
    await platform.editMessage(session, {
      conversationId: 'general', messageId: 'm1', targetId: 'm1',
    }, { parts: [{ type: 'text', text: 'edited' }] })
    await platform.deleteMessages(session, { id: 'general' }, ['m1', 'm2'])
    expect(bot.editMessage).toHaveBeenCalledOnce()
    expect(bot.deleteMessage).toHaveBeenCalledTimes(2)
  })

  it('requires an explicit SID when more than one imported bot exists', () => {
    const first = makeBot()
    const second = { ...makeBot(), sid: 'mock:second' } as Bot
    const platform = new SatoriPlatform(context(first))
    ;(platform as any).ctx.bots.push(second)
    expect(() => platform.requireBot()).toThrow(/exactly one bot.*mock:self, mock:second/)
  })

  it('guards capabilities when no bot is present and forwards before/after cursors in getHistory', async () => {
    const bot = makeBot()
    const ctx = context(bot) as unknown as { bots: Bot[] }
    const platform = new SatoriPlatform(ctx as never, 'mock:self')
    await platform.getHistory(session, { id: 'general' }, { before: { id: 'm10', timestamp: 1 }, limit: 5 })
    await platform.getHistory(session, { id: 'general' }, { after: { id: 'm20', timestamp: 2 }, limit: 5 })
    expect(bot.getMessageList).toHaveBeenNthCalledWith(1, 'general', 'm10', 'before', 5, 'desc')
    expect(bot.getMessageList).toHaveBeenNthCalledWith(2, 'general', 'm20', 'after', 5, 'desc')

    ctx.bots = []
    expect(platform.capabilities).toMatchObject({
      history: false,
      members: undefined,
      messageActions: { edit: { mode: 'unsupported' }, delete: { own: { supported: false } } },
    })
  })

  it('handles limit=0 without requesting Range and slices HTTP 200 responses', async () => {
    const bot = makeBot()
    const httpGet = vi.fn(async () => new Response(new Uint8Array([0, 1, 2, 3, 4, 5]), { status: 200 }))
    const ctx = { ...(context(bot) as object), http: { file: vi.fn(), get: httpGet } }
    const platform = new SatoriPlatform(ctx as never, 'mock:self')

    const empty: Uint8Array[] = []
    for await (const chunk of platform.downloadMedia(session, { id: 'a', kind: 'file', locator: { url: 'https://cdn.test/f' } }, { limit: 0 })) {
      empty.push(chunk)
    }
    expect(empty).toEqual([])
    expect(httpGet).not.toHaveBeenCalled()

    const bytes: number[] = []
    for await (const chunk of platform.downloadMedia(session, { id: 'a', kind: 'file', locator: { url: 'https://cdn.test/f' } }, { offset: 2, limit: 3 })) {
      bytes.push(...chunk)
    }
    expect(bytes).toEqual([2, 3, 4])
    expect(httpGet).toHaveBeenCalledWith('https://cdn.test/f', expect.objectContaining({ headers: { Range: 'bytes=2-4' } }))
  })

  it('unregisters and clears state on login-removed', () => {
    const bot = makeBot()
    const listeners = new Map<string, Array<(session: unknown) => void>>()
    const dispose = vi.fn()
    const register = vi.fn(() => dispose)
    const ctx = {
      fiber: {},
      bots: [bot],
      logger: () => ({ warn: vi.fn() }),
      imPlatform: { register },
      on: (event: string, fn: (session: unknown) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
    }
    apply(ctx as never, { bot: 'mock:self' })
    expect(register).toHaveBeenCalledOnce()
    ctx.bots = []
    for (const fn of listeners.get('login-removed') ?? []) fn({ bot })
    expect(dispose).toHaveBeenCalledOnce()
  })
})
