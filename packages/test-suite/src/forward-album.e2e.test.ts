import { describe, expect, it } from 'vitest'
import Long from 'long'
import { parseMarkedPeerId, type Dialog, type tl } from '@mtcute/core'
import { addPublicKey } from '@mtcute/core/utils.js'
import { MemoryStorage, TelegramClient } from '@mtcute/node'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import * as bridge from '@mtproto-relay/bridge'
import { startApp } from './harness.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
)

async function step<T>(name: string, work: Promise<T>, timeoutMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`forward album e2e stalled in ${name}`)), timeoutMs)
      timer.unref?.()
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

describe('bridge album forward e2e', () => {
  it('forwards a multi-image album once without duplicating photos across dropAuthor, native, partial, and captionless modes', async () => {
    const sourceConversation: bridge.IMConversation = { id: 'group-from', kind: 'group', title: 'Source Group' }
    const targetConversation: bridge.IMConversation = { id: 'group-to', kind: 'group', title: 'Target Group' }
    const initialAlbum: bridge.IMMessage = {
      id: 'qq-album-source',
      conversationId: sourceConversation.id,
      senderId: 'alice',
      timestamp: 1_700_001_000,
      content: {
        parts: [
          { type: 'text', text: 'two photos caption' },
          {
            type: 'media',
            media: {
              id: 'source-img-1', kind: 'image', name: 'img-1.png', mimeType: 'image/png',
              size: TINY_PNG.length, width: 633, height: 840, locator: { key: 'img-1' },
            },
          },
          {
            type: 'media',
            media: {
              id: 'source-img-2', kind: 'image', name: 'img-2.png', mimeType: 'image/png',
              size: TINY_PNG.length, width: 635, height: 522, locator: { key: 'img-2' },
            },
          },
        ],
      },
    }

    const historyByConversation = new Map<string, bridge.IMMessage[]>([
      [sourceConversation.id, [initialAlbum]],
      [targetConversation.id, []],
    ])
    const forwardCalls: Array<{
      ids: string[]
      dropAuthor?: boolean
      copiedParts: bridge.IMMessageContent['parts'][]
    }> = []
    let sequence = 0

    const adapter: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
        conversations: { groups: true, channels: true, subchannels: false },
        members: { list: false, administrators: false, permissions: false, updateRoles: false },
        messageActions: {
          delete: { own: { supported: true }, others: { supported: true } },
          edit: { mode: 'native' },
          forward: { mode: 'native', preservesAuthor: true },
        },
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return {
          dialogs: [sourceConversation, targetConversation].map((conversation) => ({
            conversation,
            unreadCount: 0,
            lastMessage: historyByConversation.get(conversation.id)?.at(-1),
          })),
        }
      },
      async getHistory(_session, target) {
        return { messages: [...(historyByConversation.get(target.id) ?? [])] }
      },
      async getUser(_session, id) {
        return { id, firstName: id === 'self' ? 'Self' : 'Alice' }
      },
      async sendMessage(_session, target, content) {
        const message: bridge.IMMessage = {
          id: `sent-${++sequence}`,
          conversationId: target.id,
          senderId: 'self',
          outgoing: true,
          timestamp: 1_700_001_000 + sequence,
          content: {
            parts: content.parts.map((part, index) => part.type === 'text'
              ? { type: 'text' as const, text: part.text }
              : part.type === 'media'
                ? {
                    type: 'media' as const,
                    media: {
                      id: `sent-media-${sequence}-${index}`,
                      kind: part.media.kind,
                      name: part.media.name,
                      mimeType: part.media.mimeType,
                      size: part.media.size,
                      width: part.media.width,
                      height: part.media.height,
                      locator: { key: `sent-${sequence}-${index}` },
                    },
                  }
                : { type: 'text' as const, text: '' }),
          },
        }
        historyByConversation.get(target.id)!.push(message)
        return message
      },
      async forwardMessages(_session, from, messageIds, to, options = {}) {
        forwardCalls.push({
          ids: [...messageIds],
          dropAuthor: options.dropAuthor,
          copiedParts: (options.sourceMessages ?? []).map((item) => item.content.parts),
        })
        const outputs = messageIds.map((id, index) => {
          const source = options.sourceMessages?.[index]
            ?? historyByConversation.get(from.id)?.find((item) => item.id === id)
          if (!source) throw new Error(`missing source ${id}`)
          const created: bridge.IMMessage = {
            id: `fwd-${++sequence}`,
            conversationId: to.id,
            senderId: 'self',
            outgoing: true,
            timestamp: 1_700_001_010 + sequence,
            content: {
              parts: source.content.parts.map((part, partIndex) => part.type === 'media'
                ? { ...part, media: { ...part.media, id: `fwd-${sequence}-media-${partIndex}` } }
                : part),
            },
          }
          historyByConversation.get(to.id)!.push(created)
          return created
        })
        return outputs
      },
      async *downloadMedia() {
        yield TINY_PNG
      },
    }

    const { ctx, port, rsaKey, stop } = await startApp({
      platform: { id: 'qqnt-mock', adapter },
    })
    try {
      const platformSessionId = 'forward-album-e2e-session'
      const virtualPhone = '88800999'
      const totpSecret = '66'.repeat(20)
      await ctx.database.create('mtproto_platform_session', {
        id: platformSessionId, platformId: 'qqnt-mock', userId: 'self', credentials: {},
        metadata: { firstName: 'Self' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'forward-album-e2e-auth', virtualPhone, totpSecret, platformId: 'qqnt-mock', platformSessionId,
      })
      addPublicKey(new NodeCryptoProvider(), rsaKey.publicKeyPem, false)
      const dc = { id: 1, ipAddress: '127.0.0.1', port }
      const client = new TelegramClient({
        apiId: 1,
        apiHash: 'crossgram-forward-album-e2e',
        storage: new MemoryStorage(),
        defaultDcs: { main: dc, media: dc },
        updates: {},
        logLevel: 0,
        initConnectionOptions: {
          deviceModel: 'Crossgram album forward E2E',
          systemVersion: `${process.platform} ${process.arch}`,
          appVersion: '0.1.0',
          systemLangCode: 'en',
          langPack: '',
          langCode: 'en',
        },
      })
      try {
        await step('login', client.start({
          phone: `+${virtualPhone}`,
          code: () => bridge.generateLoginCode(totpSecret),
        }))

        const dialogs: Dialog[] = []
        await step('dialogs', (async () => {
          for await (const dialog of client.iterDialogs({ limit: 100 })) dialogs.push(dialog)
        })())
        const fromDialog = dialogs.find((dialog) => dialog.peer.displayName === 'Source Group')
        const toDialog = dialogs.find((dialog) => dialog.peer.displayName === 'Target Group')
        expect(fromDialog).toBeDefined()
        expect(toDialog).toBeDefined()
        const [, fromChannelId] = parseMarkedPeerId(fromDialog!.peer.id)
        const [, toChannelId] = parseMarkedPeerId(toDialog!.peer.id)
        const fromPeer: tl.RawInputPeerChannel = {
          _: 'inputPeerChannel', channelId: fromChannelId, accessHash: Long.ZERO,
        }
        const toPeer: tl.RawInputPeerChannel = {
          _: 'inputPeerChannel', channelId: toChannelId, accessHash: Long.ZERO,
        }

        const sourceHistory = await step('source history', client.call({
          _: 'messages.getHistory', peer: fromPeer,
          offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20, maxId: 0, minId: 0, hash: Long.ZERO,
        })) as tl.messages.RawChannelMessages
        const sourceAlbumMessages = sourceHistory.messages
          .filter((item): item is tl.RawMessage => item._ === 'message')
          .sort((left, right) => left.id - right.id)
        expect(sourceAlbumMessages).toHaveLength(2)
        expect(sourceAlbumMessages[0]!.groupedId).toBeDefined()
        expect(sourceAlbumMessages[0]!.groupedId).toEqual(sourceAlbumMessages[1]!.groupedId)
        const albumIds = sourceAlbumMessages.map((item) => item.id)

        // 1. Reproduce production bug: forward 2-photo album with dropAuthor=true.
        const dropAuthorUpdates = await step('forward dropAuthor', client.call({
          _: 'messages.forwardMessages',
          fromPeer, toPeer,
          id: albumIds,
          randomId: [Long.fromNumber(10_001), Long.fromNumber(10_002)],
          dropAuthor: true,
        })) as tl.RawUpdates
        const dropAuthorNew = dropAuthorUpdates.updates.filter(
          (update): update is tl.RawUpdateNewChannelMessage => update._ === 'updateNewChannelMessage',
        )
        expect(dropAuthorNew).toHaveLength(2)
        expect((dropAuthorNew[0]!.message as tl.RawMessage).groupedId)
          .toEqual((dropAuthorNew[1]!.message as tl.RawMessage).groupedId)
        expect(forwardCalls[0]).toMatchObject({ ids: ['qq-album-source'], dropAuthor: true })
        expect(historyByConversation.get(targetConversation.id)).toHaveLength(1)

        // 2. Native forward (dropAuthor omitted) forwards the single physical message without duplicate IDs.
        const nativeUpdates = await step('forward native', client.call({
          _: 'messages.forwardMessages',
          fromPeer, toPeer,
          id: albumIds,
          randomId: [Long.fromNumber(10_003), Long.fromNumber(10_004)],
        })) as tl.RawUpdates
        expect(nativeUpdates.updates.filter((update) => update._ === 'updateNewChannelMessage')).toHaveLength(2)
        expect(forwardCalls[1]).toMatchObject({ ids: ['qq-album-source'], dropAuthor: false })

        // 3. Partial album forward (only photo #2) copies only photo #2 with no caption.
        const partialUpdates = await step('forward partial', client.call({
          _: 'messages.forwardMessages',
          fromPeer, toPeer,
          id: [albumIds[1]!],
          randomId: [Long.fromNumber(10_005)],
        })) as tl.RawUpdates
        const partialNew = partialUpdates.updates.filter(
          (update): update is tl.RawUpdateNewChannelMessage => update._ === 'updateNewChannelMessage',
        )
        expect(partialNew).toHaveLength(1)
        expect((partialNew[0]!.message as tl.RawMessage).message).toBe('')
        expect(forwardCalls[2]).toMatchObject({
          ids: ['qq-album-source'],
          dropAuthor: true,
          copiedParts: [[{ type: 'media', media: { id: 'source-img-2' } }]],
        })

        // 4. Captionless album forward strips caption while keeping both photos.
        const noCaptionUpdates = await step('forward dropMediaCaptions', client.call({
          _: 'messages.forwardMessages',
          fromPeer, toPeer,
          id: albumIds,
          randomId: [Long.fromNumber(10_006), Long.fromNumber(10_007)],
          dropMediaCaptions: true,
        })) as tl.RawUpdates
        const noCaptionNew = noCaptionUpdates.updates.filter(
          (update): update is tl.RawUpdateNewChannelMessage => update._ === 'updateNewChannelMessage',
        )
        expect(noCaptionNew).toHaveLength(2)
        expect((noCaptionNew[0]!.message as tl.RawMessage).message).toBe('')
        expect(forwardCalls[3]).toMatchObject({
          ids: ['qq-album-source'],
          dropAuthor: true,
          copiedParts: [[
            { type: 'media', media: { id: 'source-img-1' } },
            { type: 'media', media: { id: 'source-img-2' } },
          ]],
        })
      } finally {
        await client.destroy()
      }
    } finally {
      await stop()
    }
  }, 30_000)
})
