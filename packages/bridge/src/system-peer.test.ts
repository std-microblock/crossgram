import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import type { IMEvent, IMMessage, PlatformSession } from './platform.js'
import { IMPlatformService } from './platform-service.js'
import {
  extractPlainText, makeSystemBotPeer, parseBotCommand, SystemPeerService, type SystemPeerProvider,
} from './system-peer.js'

const session: PlatformSession = {
  platformId: 'test', platformSessionId: 'system-peer-session', userId: 'self', credentials: {}, metadata: {},
}

const message: IMMessage = {
  id: 'source', conversationId: 'bridge:test', senderId: 'bridge:test',
  content: { parts: [{ type: 'text', text: 'callback' }] }, timestamp: 1,
}

describe('SystemPeerService', () => {
  it('keeps callbacks bound to their resolving provider and permits read-only peers', async () => {
    const service = new SystemPeerService(new Context())
    const first: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: vi.fn(async (_session, conversationId) => conversationId === 'bridge:test'
        ? { id: conversationId, conversation: { id: conversationId, kind: 'direct' as const, title: 'First' } }
        : undefined),
      callback: vi.fn(async () => ({ message: 'first callback', cacheTime: 0 })),
    }
    const second: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: vi.fn(async () => ({ id: 'bridge:test', conversation: { id: 'bridge:test', kind: 'direct' as const, title: 'Second' } })),
      callback: vi.fn(async () => ({ message: 'second callback' })),
    }
    service.register(first)
    service.register(second)

    const resolution = await service.resolve(session, 'bridge:test')
    if (!resolution) throw new Error('missing system peer resolution')
    expect(resolution.provider.receive).toBeUndefined()
    await expect(resolution.provider.callback?.(session, resolution.peer, { message, data: 'test' }, service))
      .resolves.toEqual({ message: 'first callback', cacheTime: 0 })
    expect(first.resolve).toHaveBeenCalledTimes(1)
    expect(second.resolve).not.toHaveBeenCalled()
    expect(first.callback).toHaveBeenCalledTimes(1)
    expect(second.callback).not.toHaveBeenCalled()
  })

  it('lists bridge bots, resolves their t.me usernames, and emits system-peer/change', async () => {
    const ctx = new Context()
    const service = new SystemPeerService(ctx)
    const changed = vi.fn()
    ctx.on('system-peer/change', changed)
    const peer = makeSystemBotPeer({
      id: 'bridge:admin', title: 'CrossGram Admin', username: '@CrossGramAdminBot',
      sourcePlugin: '@mtproto-relay/platform-admin-bot',
    })
    const provider: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: vi.fn(async (_session, conversationId) => conversationId === 'bridge:admin' ? peer : undefined),
      listBots: () => [{
        conversationId: peer.id, title: peer.conversation.title, username: 'CrossGramAdminBot',
        sourcePlugin: '@mtproto-relay/platform-admin-bot',
      }],
    }

    const unregister = service.register(provider)
    expect(peer.conversation.metadata).toMatchObject({
      bridgeOwned: true, localOnly: true, bot: true, systemPeer: 'admin', username: 'CrossGramAdminBot',
    })
    expect(await service.listBots()).toEqual([{
      conversationId: 'bridge:admin', title: 'CrossGram Admin', username: 'CrossGramAdminBot',
      sourcePlugin: '@mtproto-relay/platform-admin-bot',
    }])
    await expect(service.resolveUsername(session, '@crossgramadminbot')).resolves.toMatchObject({
      peer: { id: 'bridge:admin' }, provider,
    })
    service.notifyChanged()
    await unregister()
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('extracts plain text, parses bot commands, and routes emit/reply through imPlatform or injected ingress', async () => {
    expect(extractPlainText({
      ...message,
      content: { parts: [{ type: 'text', text: 'a' }, { type: 'media', media: { id: 'm', kind: 'file' } }, { type: 'text', text: 'b' }] },
    })).toBe('a\nb')
    expect(parseBotCommand('/Start@CrossGramAdminBot')).toEqual({ command: 'start', args: '' })
    expect(parseBotCommand('  /import@Bot   https://t.me/addstickers/x  ')).toEqual({
      command: 'import', args: 'https://t.me/addstickers/x',
    })
    expect(parseBotCommand('plain text')).toBeUndefined()
    expect(parseBotCommand('/@bot')).toBeUndefined()

    const ctx = new Context()
    const events: IMEvent[] = []
    const platforms = new IMPlatformService(ctx)
    platforms.setIngress(async (_s, event) => { events.push(event) })
    const service = new SystemPeerService(ctx)
    const peer = makeSystemBotPeer({
      id: 'bridge:echo', title: 'Echo', username: 'EchoBot', sourcePlugin: '@mtproto-relay/test',
    })
    await service.reply(session, peer, 'hi', { replyToId: 'r1', metadata: { k: 'v' } })
    expect(events).toMatchObject([{
      type: 'message',
      message: { conversationId: 'bridge:echo', senderId: 'bridge:echo', outgoing: false, replyToId: 'r1', metadata: { k: 'v' } },
    }])
  })

  it('registers bots with per-session serialization and aborts/drains on unregister', async () => {
    const ctx = new Context()
    const emitted: IMEvent[] = []
    const service = new SystemPeerService(ctx, async (_s, event) => { emitted.push(event) })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let aborted = false
    const order: string[] = []
    const unregister = service.registerBot({
      id: 'bridge:worker', title: 'Worker', username: 'WorkerBot', sourcePlugin: '@mtproto-relay/test',
      welcome: 'hello',
      onMessage: async ({ signal }, msg) => {
        order.push(`start:${msg.id}`)
        if (msg.id === '1') {
          signal.addEventListener('abort', () => { aborted = true; release.resolve() })
          started.resolve()
          await release.promise
        }
        order.push(`end:${msg.id}`)
      },
    })

    await service.bootstrap(session)
    expect(emitted).toMatchObject([
      { type: 'conversation', conversation: { id: 'bridge:worker' } },
      { type: 'message', message: { id: 'bridge:worker:welcome' } },
    ])
    const resolved = await service.resolve(session, 'bridge:worker')
    expect(resolved).toBeDefined()
    const first = resolved!.provider.receive!(session, resolved!.peer, { ...message, id: '1', outgoing: true }, service)
    const second = resolved!.provider.receive!(session, resolved!.peer, { ...message, id: '2', outgoing: true }, service)
    await started.promise
    await unregister()
    await Promise.all([first, second])
    expect(aborted).toBe(true)
    expect(order).toEqual(['start:1', 'end:1'])
    expect(await service.resolve(session, 'bridge:worker')).toBeUndefined()
  })
})
