import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import {
  IMPlatformService, SystemPeerService,
  type IMEvent, type IMMessage, type IMMessageInput, type IMPlatform, type PlatformSession,
} from '@mtproto-relay/bridge'
import * as bot from './index.js'

const session: PlatformSession = {
  platformId: 'qqnt', platformSessionId: 'qq-session', userId: 'self', credentials: {}, metadata: {},
}

function outgoing(): IMMessage {
  return {
    id: 'outgoing', conversationId: bot.QQ_FLASH_TRANSFER_CONVERSATION_ID,
    senderId: session.userId, timestamp: 1, outgoing: true, content: { parts: [] },
  }
}

async function fixture(config: bot.Config = {}, options: { flashTransfer?: boolean } = {}) {
  const ctx = new Context()
  const platforms = new IMPlatformService(ctx)
  const events: IMEvent[] = []
  const peers = new SystemPeerService(ctx, async (_session, event) => { events.push(event); return {} as never })
  const create = vi.fn(async () => ({
    fileSetId: 'fileset-1', shareLink: 'https://qq.example/flash/code', expiresAt: 2_000_000_000_000,
  }))
  const prepareUpload = vi.fn(async (_session, media) => ({
    media: {
      kind: media.kind, name: media.name, size: media.hashes.size,
      source: { size: media.hashes.size, async *stream() {} },
    },
  }))
  const platform: IMPlatform = {
    platformKind: 'qq',
    capabilities: {
      history: true,
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 9 },
      conversations: { groups: true, channels: false, subchannels: false },
    },
    ...(options.flashTransfer === false ? {} : { flashTransfer: { create, prepareUpload } }),
    async subscribe() { return () => {} },
    async sendMessage() { throw new Error('not used') },
  }
  platforms.activateSession('qqnt', platform, session)
  const plugin = ctx.plugin(bot, config)
  await plugin
  const resolution = await peers.resolve(session, bot.QQ_FLASH_TRANSFER_CONVERSATION_ID)
  if (!resolution) throw new Error('missing QQ Flash Transfer bot')
  return { plugin, peers, events, create, prepareUpload, resolution }
}

describe('QQ Flash Transfer bot', () => {
  it('delegates upload preflight to the QQ flash-transfer provider', async () => {
    const { plugin, peers, prepareUpload, resolution } = await fixture()
    const probe = {
      kind: 'file' as const, name: 'preflight.bin', size: 4,
      hashes: { size: 4, md5: '11'.repeat(16), sha1: '22'.repeat(20), file10MMd5: '11'.repeat(16) },
    }

    await expect(resolution.provider.prepareMediaUpload?.(session, resolution.peer, probe, peers)).resolves.toMatchObject({
      media: { name: 'preflight.bin', size: 4 },
    })
    expect(prepareUpload).toHaveBeenCalledWith(session, probe)
    await plugin.dispose()
  })

  it('uses the caption as the set name and returns a clickable share link', async () => {
    const { plugin, peers, events, create, resolution } = await fixture()
    events.length = 0
    const input: IMMessageInput = { parts: [{ type: 'text', text: 'Release files' }, {
      type: 'media', media: {
        kind: 'file', name: 'release.zip', size: 4,
        source: { size: 4, async *stream() { yield Uint8Array.of(1, 2, 3, 4) } },
      },
    }] }
    const file = input.parts[1]
    if (!file || file.type !== 'media') throw new Error('missing file input')

    await resolution.provider.receive?.(session, resolution.peer, outgoing(), peers, input)

    expect(create).toHaveBeenCalledWith(session, [file.media], expect.objectContaining({
      name: 'Release files', signal: expect.any(AbortSignal),
    }))
    const messages = events.filter((event): event is Extract<IMEvent, { type: 'message' }> => event.type === 'message')
    expect(messages).toHaveLength(2)
    expect(messages[0]!.message.content.parts[0]).toMatchObject({
      text: expect.stringContaining('上传 1 个新文件'),
    })
    expect(messages[1]!.message.content.parts[0]).toMatchObject({
      text: expect.stringContaining('https://qq.example/flash/code'),
      entities: [{ type: 'text-link', url: 'https://qq.example/flash/code' }],
    })
    await plugin.dispose()
  })

  it('is available for non-QQ platform sessions that expose flashTransfer', async () => {
    const ctx = new Context()
    const platforms = new IMPlatformService(ctx)
    const peers = new SystemPeerService(ctx, async () => ({} as never))
    const platform: IMPlatform = {
      platformKind: 'discord',
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 9 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      flashTransfer: { async create() { throw new Error('must not be called') } },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('not used') },
    }
    const discordSession = { ...session, platformId: 'discord', platformSessionId: 'discord-session' }
    platforms.activateSession('discord', platform, discordSession)
    const plugin = ctx.plugin(bot)
    await plugin

    await expect(peers.resolve(discordSession, bot.QQ_FLASH_TRANSFER_CONVERSATION_ID))
      .resolves.toMatchObject({ peer: { id: bot.QQ_FLASH_TRANSFER_CONVERSATION_ID } })
    await plugin.dispose()
  })

  it('enforces the configured file-count limit before calling the platform', async () => {
    const { plugin, peers, events, create, resolution } = await fixture({ maxFiles: 1 })
    events.length = 0
    const media = (name: string): IMMessageInput['parts'][number] => ({
      type: 'media', media: { kind: 'file', name, size: 1, source: { size: 1, async *stream() { yield Uint8Array.of(1) } } },
    })

    await resolution.provider.receive?.(session, resolution.peer, outgoing(), peers, { parts: [media('a'), media('b')] })

    expect(create).not.toHaveBeenCalled()
    expect(events).toMatchObject([{ type: 'message', message: { content: { parts: [{ text: expect.stringContaining('最多') }] } } }])
    await plugin.dispose()
  })

  it('explains when a forwarded QQ file lacks reusable remote hashes', async () => {
    const { plugin, peers, events, create, resolution } = await fixture()
    events.length = 0
    create.mockRejectedValueOnce(new Error(
      'QQNT bridge 502: QQ remote media has no reusable MD5/SHA-1 identity: archived.zip',
    ))
    await resolution.provider.receive?.(session, resolution.peer, outgoing(), peers, { parts: [{
      type: 'media',
      media: {
        kind: 'file', name: 'archived.zip', size: 10,
        source: { size: 10, async *stream() { throw new Error('must not stream') } },
        origin: {
          id: 'qq-file', kind: 'file', name: 'archived.zip', size: 10,
          locator: { messageId: 'm1', elementId: 'e1', chatType: 1, peerUid: 'friend' },
        },
      },
    }] })

    const messages = events.filter((event): event is Extract<IMEvent, { type: 'message' }> => event.type === 'message')
    expect(messages.at(-1)?.message.content.parts[0]).toMatchObject({
      text: expect.stringContaining('缺少可复用的远端 MD5/SHA-1 元数据'),
    })
    await plugin.dispose()
  })

  it('is unavailable when the platform does not expose flashTransfer', async () => {
    const ctx = new Context()
    const platforms = new IMPlatformService(ctx)
    const events: IMEvent[] = []
    const peers = new SystemPeerService(ctx, async (_session, event) => { events.push(event); return {} as never })
    const platform: IMPlatform = {
      platformKind: 'qq',
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 9 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('not used') },
    }
    platforms.activateSession('qqnt', platform, session)
    const plugin = ctx.plugin(bot)
    await plugin

    await expect(peers.resolve(session, bot.QQ_FLASH_TRANSFER_CONVERSATION_ID)).resolves.toBeUndefined()
    await peers.bootstrap(session)
    expect(events).toEqual([])
    await plugin.dispose()
  })
})
