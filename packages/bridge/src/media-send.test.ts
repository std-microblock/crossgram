import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import { DialogRpc } from './rpc/index.js'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import { IMMessageSendRejectedError } from './platform.js'
import type {
  IMConversation, IMMedia, IMMessage, IMMessageInput, IMPlatform, IMTransferOptions, PlatformSession,
} from './platform.js'
import { UploadManager } from './upload-manager.js'
import { SystemPeerService, type SystemPeerProvider } from './system-peer.js'

const session: PlatformSession = {
  platformSessionId: 'send-media-session', platformId: 'streaming', userId: 'self', credentials: {}, metadata: {},
}
const conversation: IMConversation = { id: 'peer', kind: 'direct', title: 'Peer' }
const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createHarness(failSends = 0, systemPeerProvider?: SystemPeerProvider) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  const directory = await mkdtemp(join(tmpdir(), 'bridge-media-send-'))
  const uploads = new UploadManager(directory)
  const consumed: Uint8Array[][] = []
  const remoteFiles: Uint8Array[] = []
  const inputs: IMMessageInput[] = []
  const historyMessages: IMMessage[] = []
  let sequence = 0
  const platform: IMPlatform = {
    capabilities: {
      history: true,
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
      conversations: { groups: true, channels: true, subchannels: true },
    },
    async subscribe() { return () => {} },
    async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0 }] } },
    async getHistory() { return { messages: historyMessages } },
    async getUser(_session, id) { return { id, firstName: id } },
    async sendMessage(_session, target, content, options): Promise<IMMessage> {
      inputs.push(content)
      const outputParts: IMMessage['content']['parts'] = []
      let mediaIndex = 0
      for (const part of content.parts) {
        if (part.type === 'text') {
          outputParts.push(part)
          continue
        }
        if (part.type !== 'media') throw new Error('sticker input is not supported by this harness')
        const chunks: Uint8Array[] = []
        let transferredBytes = 0
        for await (const chunk of part.media.source.stream({ signal: options?.signal })) {
          chunks.push(chunk)
          transferredBytes += chunk.length
          await options?.onProgress?.({
            phase: 'upload', mediaIndex, transferredBytes, totalBytes: part.media.source.size,
          })
        }
        consumed.push(chunks)
        const remote = new Uint8Array(transferredBytes)
        let remoteOffset = 0
        for (const chunk of chunks) {
          remote.set(chunk, remoteOffset)
          remoteOffset += chunk.length
        }
        remoteFiles.push(remote)
        const media: IMMedia = {
          id: `remote-${mediaIndex}`, kind: part.media.kind, name: part.media.name,
          mimeType: part.media.mimeType, size: part.media.size,
          width: part.media.width, height: part.media.height,
          locator: { remote: mediaIndex },
        }
        outputParts.push({ type: 'media', media })
        mediaIndex++
      }
      if (failSends > 0) {
        failSends--
        throw new Error('simulated platform upload failure')
      }
      return {
        id: `sent-${++sequence}`, conversationId: target.id, senderId: 'self', outgoing: true,
        timestamp: 1_800_000_000 + sequence, replyToId: content.replyToId,
        content: { parts: outputParts },
      }
    },
    async *downloadMedia(_session, media, options) {
      const index = Number(media.id.replace('remote-', ''))
      const source = remoteFiles[index] ?? new Uint8Array()
      const offset = options?.offset ?? 0
      const bytes = source.subarray(offset, offset + (options?.limit ?? source.length))
      for (let position = 0; position < bytes.length; position += 4) {
        const chunk = bytes.subarray(position, position + 4)
        await options?.onProgress?.({
          phase: 'download', mediaIndex: index,
          transferredBytes: Math.min(position + chunk.length, bytes.length), totalBytes: bytes.length,
        })
        yield chunk
      }
    },
    async resolveMediaUrl(_session, media) {
      const locator = media.locator as { remote?: number } | undefined
      if (locator?.remote === undefined) return
      return {
        url: `https://cdn.example.test/media/${locator.remote}`,
        expiresAt: Date.now() + 60_000,
        supportsRange: true,
      }
    },
  }
  const progress: Array<{ mediaIndex: number, transferredBytes: number }> = []
  const store = new MessageStore(ctx.database)
  const peerId = (await store.upsertUser(session, { id: conversation.id, firstName: conversation.title })).id
  const systemPeers = systemPeerProvider ? new SystemPeerService(ctx) : undefined
  if (systemPeers && systemPeerProvider) systemPeers.register(systemPeerProvider)
  const rpc = new DialogRpc(platform, session, store, {
        uploads: uploads,
        onTransferProgress: (_session, event) => {
    progress.push({ mediaIndex: event.mediaIndex, transferredBytes: event.transferredBytes })
  },
        dcId: 1,
        systemPeers: systemPeers,
      })
  disposals.push(async () => {
    await rm(directory, { recursive: true, force: true })
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  return { rpc, platform, uploads, store, consumed, inputs, progress, peerId, historyMessages }
}

function inputFile(id: number, parts: number, name: string): tl.RawInputFile {
  return { _: 'inputFile', id: Long.fromNumber(id), parts, name, md5Checksum: '' }
}

function peer(userId: number): tl.RawInputPeerUser {
  return { _: 'inputPeerUser', userId, accessHash: Long.ZERO }
}

function wireRoundTrip<T>(object: T): T {
  const bytes = TlBinaryWriter.serializeObject(__tlWriterMap, object as tl.TlObject)
  return new TlBinaryReader(__tlReaderMap, bytes).object() as T
}

describe('media send streaming', () => {
  it('delivers uploaded files to a system peer without calling the backing platform', async () => {
    const received: Uint8Array[] = []
    const provider: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: async (_session, conversationId) => conversationId === conversation.id
        ? { id: conversation.id, conversation }
        : undefined,
      receive: async (_session, _peer, message, _peers, input) => {
        expect(message.content.parts).toMatchObject([{ type: 'media', media: { id: expect.stringMatching(/^bridge:system-peer-media:/) } }])
        const media = input?.parts.find((part) => part.type === 'media')
        if (!media || media.type !== 'media') throw new Error('missing system-peer media input')
        for await (const chunk of media.media.source.stream()) received.push(chunk)
      },
    }
    const { rpc, uploads, inputs, store, peerId } = await createHarness(0, provider)
    await uploads.savePart(session.platformSessionId, '314', 0, new TextEncoder().encode('flash-me'))

    const result = await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(314), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(314, 1, 'flash.txt'), mimeType: 'text/plain',
        attributes: [{ _: 'documentAttributeFilename', fileName: 'flash.txt' }],
      },
    })

    expect(result._).toBe('updates')
    expect(new TextDecoder().decode(Buffer.concat(received.map((chunk) => Buffer.from(chunk))))).toBe('flash-me')
    expect(inputs).toEqual([])
    await expect(uploads.open(session.platformSessionId, '314', 1)).rejects.toThrow('part is missing')

    const persisted = await store.readHistory(session.platformSessionId, conversation.id, { limit: 20 })
    const outgoing = persisted.find((message) => message.outgoing)
    const persistedMedia = outgoing?.content.parts.find((part) => part.type === 'media')
    expect(persistedMedia).toMatchObject({ type: 'media', media: { kind: 'file' } })
    if (persistedMedia?.type !== 'media') throw new Error('missing persisted system-peer media')
    expect(persistedMedia.media.locator).toBeUndefined()
    const update = (result as tl.RawUpdates).updates.find((item) => item._ === 'updateNewMessage') as tl.RawUpdateNewMessage
    const document = (update.message as tl.RawMessage).media
    if (document?._ !== 'messageMediaDocument' || document.document?._ !== 'document') {
      throw new Error('missing persisted system-peer document')
    }
    await expect(rpc.getFile({
      _: 'upload.getFile', offset: 0, limit: 1024,
      location: {
        _: 'inputDocumentFileLocation', id: document.document.id, accessHash: document.document.accessHash,
        fileReference: document.document.fileReference, thumbSize: '',
      },
    })).rejects.toThrow('FILE_DOWNLOAD_UNAVAILABLE')
  })

  it('forwards existing platform media to a system peer with its reusable native origin', async () => {
    const received: IMMessageInput[] = []
    const provider: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: async (_session, conversationId) => conversationId === conversation.id
        ? { id: conversation.id, conversation }
        : undefined,
      receive: async (_session, _peer, _message, _peers, input) => {
        if (input) received.push(input)
      },
    }
    const { rpc, store, peerId } = await createHarness(0, provider)
    const origin: IMMedia = {
      id: 'remote-qq-file', kind: 'file', name: 'existing.bin', size: 4,
      locator: {
        messageId: 'qq-message', elementId: 'qq-element', chatType: 1,
        peerUid: 'friend', kind: 'file', fileName: 'existing.bin', filePath: '/qq/cache/existing.bin',
      },
    }
    const seeded = await store.ingest(session, conversation, {
      id: 'qq-message', conversationId: conversation.id, senderId: 'friend', timestamp: 100,
      content: { parts: [{ type: 'media', media: origin }] },
    })

    const result = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: peer(peerId), toPeer: peer(peerId),
      id: [seeded.projection[0]!.tlMessageId], randomId: [Long.fromNumber(4_001)],
    })

    const forwarded = received[0]?.parts.find((part) => part.type === 'media')
    expect(forwarded).toMatchObject({
      type: 'media',
      media: { name: 'existing.bin', size: 4, origin: { id: 'remote-qq-file', locator: origin.locator } },
    })
    const persisted = await store.readHistory(session.platformSessionId, conversation.id, { limit: 20 })
    const persistedMedia = persisted.find((message) => message.outgoing)?.content.parts.find((part) => part.type === 'media')
    expect(persistedMedia).toMatchObject({ type: 'media', media: { locator: origin.locator } })
    expect(result._).toBe('updates')
    expect((result as tl.RawUpdates).updates).toContainEqual(expect.objectContaining({
      _: 'updateMessageID', randomId: Long.fromNumber(4_001),
    }))
  })

  it('resolves a persisted bridge document reference as reusable platform media', async () => {
    const received: IMMessageInput[] = []
    const provider: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: async (_session, conversationId) => conversationId === conversation.id
        ? { id: conversation.id, conversation }
        : undefined,
      receive: async (_session, _peer, _message, _peers, input) => {
        if (input) received.push(input)
      },
    }
    const { rpc, store, peerId } = await createHarness(0, provider)
    const origin: IMMedia = {
      id: 'remote-qq-document', kind: 'file', name: 'persisted.bin', size: 3,
      locator: {
        messageId: 'persisted-message', elementId: 'persisted-element', chatType: 2,
        peerUid: 'group', kind: 'file', fileName: 'persisted.bin', filePath: '/qq/cache/persisted.bin',
      },
    }
    const seeded = await store.ingest(session, conversation, {
      id: 'persisted-message', conversationId: conversation.id, senderId: 'friend', timestamp: 101,
      content: { parts: [{ type: 'media', media: origin }] },
    })
    const mediaId = seeded.projection[0]?.mediaId
    if (!mediaId) throw new Error('missing persisted media id')
    const documentId = Long.fromNumber(mediaId)

    await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(4_002), message: '',
      media: {
        _: 'inputMediaDocument',
        id: {
          _: 'inputDocument', id: documentId, accessHash: documentId,
          fileReference: new TextEncoder().encode(`bridge-media:${mediaId}`),
        },
      },
    })

    expect(received[0]?.parts).toMatchObject([{
      type: 'media', media: { origin: { id: 'remote-qq-document', locator: origin.locator } },
    }])
  })

  it('stages a platform-native hash hit and sends without Telegram upload parts', async () => {
    const { rpc, platform, consumed, inputs, peerId } = await createHarness()
    const prepare = vi.fn(async (_session, _conversation, media) => ({
      media: {
        kind: media.kind,
        name: media.name,
        mimeType: media.mimeType,
        size: media.hashes.size,
        source: { size: media.hashes.size, async *stream() {} },
      },
    }))
    platform.prepareMediaUpload = prepare

    await expect(rpc.prepareMediaUpload({
      peer: peer(peerId), fileId: Long.fromNumber(9_001), name: 'rapid.jpg',
      size: Long.fromNumber(4), kind: 'image', mimeType: 'image/jpeg',
      md5: Uint8Array.from({ length: 16 }, (_, index) => index),
      sha1: Uint8Array.from({ length: 20 }, (_, index) => index + 16),
      file10mMd5: Uint8Array.from({ length: 16 }, (_, index) => index),
      width: 1, height: 1, duration: 0,
    })).resolves.toMatchObject({ _: 'boolTrue' })

    await expect(rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(9_001), message: '',
      media: { _: 'inputMediaUploadedPhoto', file: inputFile(9_001, 1, 'rapid.jpg') },
    })).resolves.toMatchObject({ _: 'updates' })

    expect(prepare).toHaveBeenCalledWith(
      session, { id: conversation.id },
      expect.objectContaining({
        kind: 'image', name: 'rapid.jpg', hashes: {
          size: 4,
          md5: '000102030405060708090a0b0c0d0e0f',
          sha1: '101112131415161718191a1b1c1d1e1f20212223',
          file10MMd5: '000102030405060708090a0b0c0d0e0f',
        },
      }),
    )
    expect(consumed).toEqual([[]])
    expect(inputs[0].parts[0]).toMatchObject({ type: 'media', media: { name: 'rapid.jpg', size: 4 } })
  })

  it('passes V3 video dimensions, duration, size, and thumbnail bytes to native preflight', async () => {
    const { rpc, platform, peerId } = await createHarness()
    const prepare = vi.fn(async (_session, _conversation, media) => ({
      media: {
        kind: media.kind, name: media.name, mimeType: media.mimeType, size: media.hashes.size,
        width: media.width, height: media.height, duration: media.duration,
        source: { size: media.hashes.size, async *stream() {} },
      },
    }))
    platform.prepareMediaUpload = prepare
    const thumbnail = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)

    await expect(rpc.prepareMediaUploadV3({
      peer: peer(peerId), fileId: Long.fromNumber(9_004), name: 'rapid.mp4',
      size: Long.fromNumber(7_340_032), kind: 'video', mimeType: 'video/mp4',
      md5: new Uint8Array(16), sha1: new Uint8Array(20), sha1Checkpoints: new Uint8Array(140),
      file10mMd5: new Uint8Array(16), width: 1920, height: 1080, duration: 37.5,
      thumbnail, thumbnailWidth: 320, thumbnailHeight: 180,
    })).resolves.toMatchObject({ _: 'boolTrue' })

    expect(prepare).toHaveBeenCalledWith(session, { id: conversation.id }, expect.objectContaining({
      kind: 'file', name: 'rapid.mp4', mimeType: 'video/mp4', size: 7_340_032,
      width: 1920, height: 1080, duration: 37.5,
      thumbnail: { bytes: thumbnail, width: 320, height: 180 },
      hashes: expect.objectContaining({ size: 7_340_032 }),
    }))
  })

  it('falls back before platform preparation for a legacy video probe without SHA-1 checkpoints', async () => {
    const { rpc, platform, peerId } = await createHarness()
    platform.prepareMediaUpload = vi.fn(async () => {
      throw new Error('legacy video probes must use the disk-backed upload path')
    })

    await expect(rpc.prepareMediaUpload({
      peer: peer(peerId), fileId: Long.fromNumber(9_004), name: 'legacy-video.mp4',
      size: Long.fromNumber(2 * 1024 * 1024), kind: 'file', mimeType: 'video/mp4',
      md5: new Uint8Array(16), sha1: new Uint8Array(20), file10mMd5: new Uint8Array(16),
      width: 1280, height: 720, duration: 60,
    })).resolves.toMatchObject({ _: 'boolFalse' })
    expect(platform.prepareMediaUpload).not.toHaveBeenCalled()
  })

  it('routes upload preflight through a system peer instead of the backing platform', async () => {
    const prepared = vi.fn(async (_session, _peer, media) => ({
      media: {
        kind: media.kind, name: media.name, size: media.hashes.size,
        source: { size: media.hashes.size, async *stream() {} },
      },
    }))
    const provider: SystemPeerProvider = {
      bootstrap: async () => {},
      resolve: async (_session, conversationId) => conversationId === conversation.id
        ? { id: conversation.id, conversation }
        : undefined,
      prepareMediaUpload: prepared,
    }
    const { rpc, platform, peerId } = await createHarness(0, provider)
    platform.prepareMediaUpload = vi.fn(async () => { throw new Error('must not prepare against platform peer') })

    await expect(rpc.prepareMediaUpload({
      peer: peer(peerId), fileId: Long.fromNumber(9_003), name: 'flash.bin',
      size: Long.fromNumber(4), kind: 'file', mimeType: 'application/octet-stream',
      md5: Uint8Array.from({ length: 16 }, (_, index) => index),
      sha1: Uint8Array.from({ length: 20 }, (_, index) => index),
      file10mMd5: Uint8Array.from({ length: 16 }, (_, index) => index),
      width: 0, height: 0, duration: 0,
    })).resolves.toMatchObject({ _: 'boolTrue' })

    expect(prepared).toHaveBeenCalledOnce()
    expect(prepared.mock.calls[0]?.slice(0, 3)).toEqual([
      session, expect.objectContaining({ id: conversation.id }),
      expect.objectContaining({ name: 'flash.bin', hashes: expect.objectContaining({ size: 4 }) }),
    ])
    expect(platform.prepareMediaUpload).not.toHaveBeenCalled()
  })

  it('keeps a cache-miss native plan, streams ordered parts into its sink, and sends without rereading bytes', async () => {
    const { rpc, platform, uploads, peerId } = await createHarness()
    const bytes = Buffer.from('first-second')
    const parts = [bytes.subarray(0, 6), bytes.subarray(6)]
    const written: Buffer[] = []
    let completed = false
    const stream = vi.fn(async function* (): AsyncIterable<Uint8Array> {
      throw new Error('completed native upload must not be read')
    })
    platform.prepareMediaUpload = vi.fn(async (_session, _conversation, media) => ({
      media: {
        kind: media.kind, name: media.name, mimeType: media.mimeType, size: media.hashes.size,
        source: { size: media.hashes.size, stream },
      },
      sink: {
        async write(chunk) { written.push(Buffer.from(chunk)) },
        async complete() { completed = true },
        abort() {},
      },
    }))
    vi.spyOn(platform, 'sendMessage').mockImplementation(async (_session, target, content) => {
      const output: IMMessage['content']['parts'] = []
      for (const part of content.parts) {
        if (part.type === 'text') output.push(part)
        if (part.type === 'media') output.push({
          type: 'media',
          media: {
            id: 'native-media', kind: part.media.kind, name: part.media.name,
            mimeType: part.media.mimeType, size: part.media.size,
          },
        })
      }
      return {
        id: 'native-sent', conversationId: target.id, senderId: 'self', outgoing: true,
        timestamp: 1_800_000_001, content: { parts: output },
      }
    })
    const md5 = createHash('md5').update(bytes).digest()
    const sha1 = createHash('sha1').update(bytes).digest()

    await expect(rpc.prepareMediaUpload({
      peer: peer(peerId), fileId: Long.fromNumber(9_002), name: 'streamed.bin',
      size: Long.fromNumber(bytes.length), kind: 'file', mimeType: 'application/octet-stream',
      md5, sha1, file10mMd5: md5, width: 0, height: 0, duration: 0,
    })).resolves.toMatchObject({ _: 'boolFalse' })
    await uploads.savePart(session.platformSessionId, '9002', 1, parts[1]!)
    expect(written).toEqual([])
    await uploads.savePart(session.platformSessionId, '9002', 0, parts[0]!)
    expect(Buffer.concat(written)).toEqual(bytes)
    expect(completed).toBe(true)

    await expect(rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(9_002), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(9_002, 2, 'streamed.bin'),
        mimeType: 'application/octet-stream', attributes: [],
      },
    })).resolves.toMatchObject({ _: 'updates' })

    expect(stream).not.toHaveBeenCalled()
    await expect(uploads.open(session.platformSessionId, '9002', 2)).rejects.toThrow('part is missing: 0')
  })

  it('streams file parts into the adapter, reports progressive bytes, persists, and cleans up', async () => {
    const { rpc, uploads, store, consumed, progress, peerId } = await createHarness()
    const priorPush = await store.prepareUpdateDelivery(
      'prior-push', session.platformSessionId, 1, 1_799_999_999,
    )
    expect(priorPush).toMatchObject({ pts: 2, seq: 1 })
    await uploads.savePart(session.platformSessionId, '42', 0, new TextEncoder().encode('first-'))
    await uploads.savePart(session.platformSessionId, '42', 1, new TextEncoder().encode('second'))
    const request: tl.messages.RawSendMediaRequest = {
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(42), message: 'report',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(42, 2, 'report.txt'), mimeType: 'text/plain',
        attributes: [{ _: 'documentAttributeFilename', fileName: 'report.txt' }],
      },
    }

    const result = await rpc.sendMedia(request)
    expect(result._).toBe('updates')
    expect(consumed[0].map((chunk) => new TextDecoder().decode(chunk)).join('')).toBe('first-second')
    expect(progress).toEqual([
      { mediaIndex: 0, transferredBytes: 6 },
      { mediaIndex: 0, transferredBytes: 12 },
    ])
    expect((await store.readHistory(session.platformSessionId, conversation.id, { limit: 10 }))[0])
      .toMatchObject({ id: 'sent-1', content: { parts: [{ type: 'text', text: 'report' }, { type: 'media' }] } })
    await expect(uploads.open(session.platformSessionId, '42', 2)).rejects.toThrow('part is missing')
    expect(() => wireRoundTrip(result)).not.toThrow()

    expect((result as tl.RawUpdates).updates[0]).toEqual({
      _: 'updateMessageID', id: expect.any(Number), randomId: Long.fromNumber(42),
    })
    const update = (result as tl.RawUpdates).updates[1] as tl.RawUpdateNewMessage
    expect(update).toMatchObject({ pts: 3, ptsCount: 1 })
    expect(await store.getUpdateState(session.platformSessionId)).toMatchObject({ pts: 3, seq: 1 })
    const media = (update.message as tl.RawMessage).media as tl.RawMessageMediaDocument
    const document = media.document as tl.RawDocument
    expect(document.accessHash).not.toEqual(Long.ZERO)
    const downloaded = await rpc.getFile({
      _: 'upload.getFile', offset: 6, limit: 6,
      location: {
        _: 'inputDocumentFileLocation', id: document.id, accessHash: document.accessHash,
        fileReference: document.fileReference, thumbSize: '',
      },
    }) as tl.upload.RawFile
    expect(new TextDecoder().decode(downloaded.bytes)).toBe('second')
    expect(progress.slice(2)).toEqual([
      { mediaIndex: 0, transferredBytes: 4 },
      { mediaIndex: 0, transferredBytes: 6 },
    ])
    expect(() => wireRoundTrip(downloaded)).not.toThrow()

    const direct = await rpc.getFileUrl({
      _: 'inputDocumentFileLocation', id: document.id, accessHash: document.accessHash,
      fileReference: document.fileReference, thumbSize: '',
    })
    expect(JSON.parse(direct.data)).toMatchObject({
      url: 'https://cdn.example.test/media/0', supportsRange: true,
    })
    expect(() => wireRoundTrip(direct)).not.toThrow()

    await expect(rpc.getFileUrl({
      _: 'inputDocumentFileLocation', id: document.id, accessHash: document.accessHash,
      fileReference: new TextEncoder().encode('bridge-media:999'), thumbSize: '',
    })).rejects.toThrow('FILE_REFERENCE_INVALID')
  })

  it('echoes the optimistic reply top id in a sent-photo confirmation', async () => {
    const { rpc, uploads, peerId, historyMessages } = await createHarness()
    historyMessages.push({
      id: 'reply-target', conversationId: conversation.id, senderId: 'friend', timestamp: 1_799_999_999,
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    })
    const history = await rpc.getHistory({
      _: 'messages.getHistory', peer: peer(peerId), offsetId: 0, offsetDate: 0,
      addOffset: 0, limit: 10, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages
    const replyToMsgId = (history.messages.find((message) =>
      message._ === 'message' && message.message === 'reply target') as tl.RawMessage).id
    await uploads.savePart(session.platformSessionId, '43', 0, Uint8Array.of(1, 2, 3))

    const result = await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(43), message: '',
      replyTo: { _: 'inputReplyToMessage', replyToMsgId, topMsgId: 1 },
      media: { _: 'inputMediaUploadedPhoto', file: inputFile(43, 1, 'reply.jpg') },
    }) as tl.RawUpdates
    const decoded = wireRoundTrip(result)

    expect(decoded.updates).toMatchObject([
      { _: 'updateMessageID', randomId: Long.fromNumber(43) },
      {
        _: 'updateNewMessage',
        message: {
          replyTo: {
            _: 'messageReplyHeader', replyToMsgId, replyToTopId: 1,
          },
        },
      },
    ])
  })

  it('keeps ordinary document audio non-voice while preserving its duration', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '91', 0, Uint8Array.of(1, 2, 3))
    await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(91), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(91, 1, 'music.mp3'), mimeType: 'audio/mpeg',
        attributes: [
          { _: 'documentAttributeFilename', fileName: 'music.mp3' },
          { _: 'documentAttributeAudio', voice: false, duration: 12 },
        ],
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.parts).toMatchObject([{ type: 'media', media: {
      kind: 'file', name: 'music.mp3', mimeType: 'audio/mpeg', duration: 12, voice: false,
    } }])
  })

  it('relays an animated image document as an image instead of a file', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '92', 0, Uint8Array.of(71, 73, 70))
    await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(92), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(92, 1, '8230e1c2.gif'),
        mimeType: 'image/gif',
        attributes: [
          { _: 'documentAttributeFilename', fileName: '8230e1c2.gif' },
          { _: 'documentAttributeAnimated' },
          { _: 'documentAttributeImageSize', w: 704, h: 1103 },
        ],
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.parts).toMatchObject([{ type: 'media', media: {
      kind: 'image', name: '8230e1c2.gif', mimeType: 'image/gif',
    } }])
  })

  it('keeps a document the client did not mark as animated on the file path', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '93', 0, Uint8Array.of(1, 2, 3))
    await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(93), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(93, 1, 'kept.gif'), mimeType: 'image/gif',
        attributes: [{ _: 'documentAttributeFilename', fileName: 'kept.gif' }],
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.parts).toMatchObject([{ type: 'media', media: {
      kind: 'file', name: 'kept.gif', mimeType: 'image/gif',
    } }])
  })

  it('keeps an animated video document on the file path', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '94', 0, Uint8Array.of(4, 5, 6))
    await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(94), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(94, 1, 'clip.mp4'), mimeType: 'video/mp4',
        attributes: [
          { _: 'documentAttributeFilename', fileName: 'clip.mp4' },
          { _: 'documentAttributeAnimated' },
          { _: 'documentAttributeVideo', w: 320, h: 240, duration: 2, supportsStreaming: true },
        ],
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.parts).toMatchObject([{ type: 'media', media: {
      kind: 'file', name: 'clip.mp4', mimeType: 'video/mp4',
    } }])
  })

  it('sends mixed image and file content through one platform call with independent streams', async () => {
    const { rpc, uploads, inputs, consumed, progress, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '1', 0, new Uint8Array([1, 2]))
    await uploads.savePart(session.platformSessionId, '2', 0, new Uint8Array([3, 4, 5]))
    const result = await rpc.sendMultiMedia({
      _: 'messages.sendMultiMedia', peer: peer(peerId),
      multiMedia: [
        {
          _: 'inputSingleMedia', randomId: Long.ONE, message: 'mixed caption',
          media: { _: 'inputMediaUploadedPhoto', file: inputFile(1, 1, 'photo.png') },
        },
        {
          _: 'inputSingleMedia', randomId: Long.fromNumber(2), message: '',
          media: {
            _: 'inputMediaUploadedDocument', file: inputFile(2, 1, 'data.bin'),
            mimeType: 'application/octet-stream', attributes: [],
          },
        },
      ],
    })

    expect(inputs).toHaveLength(1)
    expect(inputs[0].parts.map((part) => part.type === 'media' ? part.media.kind : part.type))
      .toEqual(['text', 'image', 'file'])
    expect(consumed.map((chunks) => chunks.reduce((size, chunk) => size + chunk.length, 0))).toEqual([2, 3])
    expect(progress).toEqual([
      { mediaIndex: 0, transferredBytes: 2 },
      { mediaIndex: 1, transferredBytes: 3 },
    ])
    expect(result._).toBe('updates')
    expect((result as tl.RawUpdates).updates.map((update) => update._)).toEqual([
      'updateMessageID', 'updateNewMessage', 'updateMessageID', 'updateNewMessage',
    ])
    expect((result as tl.RawUpdates).updates.filter((update) => update._ === 'updateMessageID'))
      .toMatchObject([
        { randomId: Long.ONE },
        { randomId: Long.fromNumber(2) },
      ])
    expect(() => wireRoundTrip(result)).not.toThrow()
  })

  it('stages uploadMedia across connections, serves previews, and sends referenced documents', async () => {
    const { rpc, platform, uploads, store, consumed, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '77', 0, new TextEncoder().encode('large-'))
    await uploads.savePart(session.platformSessionId, '77', 1, new TextEncoder().encode('document'))
    const uploaded = await rpc.uploadMedia({
      _: 'messages.uploadMedia', peer: peer(peerId),
      media: {
        _: 'inputMediaUploadedDocument',
        file: { _: 'inputFileBig', id: Long.fromNumber(77), parts: 2, name: 'large.txt' },
        mimeType: 'text/plain',
        attributes: [{ _: 'documentAttributeFilename', fileName: 'large.txt' }],
      },
    }) as tl.RawMessageMediaDocument
    const document = uploaded.document as tl.RawDocument
    expect(document).toMatchObject({ _: 'document', mimeType: 'text/plain', size: 14 })
    expect(() => wireRoundTrip(uploaded)).not.toThrow()

    const preview = await rpc.getFile({
      _: 'upload.getFile', offset: 6, limit: 8,
      location: {
        _: 'inputDocumentFileLocation', id: document.id, accessHash: document.accessHash,
        fileReference: document.fileReference, thumbSize: '',
      },
    }) as tl.upload.RawFile
    expect(new TextDecoder().decode(preview.bytes)).toBe('document')

    const resumed = new DialogRpc(platform, session, store, {
        uploads: uploads,
      })
    const sent = await resumed.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(77), message: 'two-stage',
      media: {
        _: 'inputMediaDocument',
        id: {
          _: 'inputDocument', id: document.id, accessHash: document.accessHash,
          fileReference: document.fileReference,
        },
      },
    })
    expect(sent._).toBe('updates')
    expect(consumed[0].map((chunk) => new TextDecoder().decode(chunk)).join('')).toBe('large-document')
    await expect(uploads.open(session.platformSessionId, '77', 2)).rejects.toThrow('part is missing')
  })

  it('keeps staged parts after a platform failure and retries the same random ID', async () => {
    const { rpc, uploads, consumed, peerId } = await createHarness(1)
    await uploads.savePart(session.platformSessionId, '88', 0, new TextEncoder().encode('retry-me'))
    const uploaded = await rpc.uploadMedia({
      _: 'messages.uploadMedia', peer: peer(peerId),
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(88, 1, 'retry.txt'),
        mimeType: 'text/plain', attributes: [],
      },
    }) as tl.RawMessageMediaDocument
    const document = uploaded.document as tl.RawDocument
    const request: tl.messages.RawSendMediaRequest = {
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(88), message: '',
      media: {
        _: 'inputMediaDocument',
        id: {
          _: 'inputDocument', id: document.id, accessHash: document.accessHash,
          fileReference: document.fileReference,
        },
      },
    }

    await expect(rpc.sendMedia(request)).rejects.toThrow('simulated platform upload failure')
    expect(new TextDecoder().decode(await collectSource(
      (await uploads.open(session.platformSessionId, '88', 1)).source,
    ))).toBe('retry-me')
    await expect(rpc.sendMedia(request)).resolves.toMatchObject({ _: 'updates' })
    expect(consumed).toHaveLength(2)
    await expect(uploads.open(session.platformSessionId, '88', 1)).rejects.toThrow('part is missing')
  })

  it('maps permanent media send rejection without downgrading transient platform failures', async () => {
    const { rpc, platform, uploads, peerId } = await createHarness()
    const send = vi.spyOn(platform, 'sendMessage')
      .mockRejectedValueOnce(new IMMessageSendRejectedError(
        'permission-denied',
        'QQNT bridge 403: QQ message send rejected',
      ))
      .mockRejectedValueOnce(new IMMessageSendRejectedError(
        'platform-rejected',
        'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
      ))
      .mockRejectedValueOnce(new Error('QQNT bridge 500: temporary media send failure'))
    await uploads.savePart(session.platformSessionId, '188', 0, new TextEncoder().encode('keep-me'))
    const request = (randomId: number): tl.messages.RawSendMediaRequest => ({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(randomId), message: '',
      media: {
        _: 'inputMediaUploadedDocument', file: inputFile(188, 1, 'retry.txt'),
        mimeType: 'text/plain', attributes: [],
      },
    })

    await expect(rpc.sendMedia(request(18_801)))
      .rejects.toMatchObject({ code: 403, text: 'CHAT_WRITE_FORBIDDEN' })
    await expect(rpc.sendMedia(request(18_802)))
      .rejects.toMatchObject({
        code: 400,
        text: 'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
      })
    await expect(rpc.sendMedia(request(18_803)))
      .rejects.toThrow('QQNT bridge 500: temporary media send failure')
    expect(new TextDecoder().decode(await collectSource(
      (await uploads.open(session.platformSessionId, '188', 1)).source,
    ))).toBe('keep-me')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('stages photos with the configured media DC and sends them by reference', async () => {
    const { platform, uploads, store, consumed, inputs, peerId } = await createHarness()
    const rpc = new DialogRpc(platform, session, store, {
        uploads: uploads,
        dcId: 5,
      })
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    new DataView(png.buffer).setUint32(16, 1096)
    new DataView(png.buffer).setUint32(20, 892)
    await uploads.savePart(session.platformSessionId, '89', 0, png)
    const uploaded = await rpc.uploadMedia({
      _: 'messages.uploadMedia', peer: peer(peerId),
      media: { _: 'inputMediaUploadedPhoto', file: inputFile(89, 1, 'photo.png') },
    }) as tl.RawMessageMediaPhoto
    const photo = uploaded.photo as tl.RawPhoto
    expect(photo).toMatchObject({ _: 'photo', dcId: 5 })
    expect(photo.sizes[0]).toMatchObject({ _: 'photoSize', w: 1096, h: 892 })

    const sent = await rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(89), message: 'photo',
      media: {
        _: 'inputMediaPhoto',
        id: {
          _: 'inputPhoto', id: photo.id, accessHash: photo.accessHash,
          fileReference: photo.fileReference,
        },
      },
    })
    expect(sent).toMatchObject({
      _: 'updates',
      updates: [
        { _: 'updateMessageID', randomId: Long.fromNumber(89) },
        { _: 'updateNewMessage', message: {
          media: { _: 'messageMediaPhoto', photo: { sizes: [{ w: 1096, h: 892 }] } },
        } },
      ],
    })
    expect(inputs[0].parts).toContainEqual(expect.objectContaining({
      type: 'media', media: expect.objectContaining({ width: 1096, height: 892 }),
    }))
    expect([...consumed[0][0]]).toEqual([...png])
  })

  it('rejects missing parts before invoking the platform', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    await uploads.savePart(session.platformSessionId, '9', 0, new Uint8Array([1]))
    await expect(rpc.sendMedia({
      _: 'messages.sendMedia', peer: peer(peerId), randomId: Long.fromNumber(9), message: '',
      media: { _: 'inputMediaUploadedPhoto', file: inputFile(9, 2, 'broken.jpg') },
    })).rejects.toMatchObject({ code: 400 })
    expect(inputs).toEqual([])
  })
})

async function collectSource(source: import('./platform.js').IMMediaSource): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of source.stream()) chunks.push(chunk)
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function sendRequest(
  peerId: number,
  overrides: Partial<tl.messages.RawSendMessageRequest>,
): tl.messages.RawSendMessageRequest {
  return {
    _: 'messages.sendMessage', peer: peer(peerId), message: '',
    randomId: Long.fromNumber(900 + peerId), ...overrides,
  }
}

function emptyCaption(): tl.RawPageCaption {
  return { _: 'pageCaption', text: { _: 'textEmpty' }, credit: { _: 'textEmpty' } }
}

/** Upload one image the way an article composer does, and return its reference. */
async function stagePhoto(
  rpc: DialogRpc,
  uploads: UploadManager,
  peerId: number,
  fileId: number,
  name: string,
): Promise<tl.RawInputPhoto> {
  await uploads.savePart(session.platformSessionId, String(fileId), 0, TINY_PNG)
  const media = await rpc.uploadMedia({
    _: 'messages.uploadMedia', peer: peer(peerId),
    media: { _: 'inputMediaUploadedPhoto', file: inputFile(fileId, 1, name) },
  })
  if (media._ !== 'messageMediaPhoto' || media.photo._ !== 'photo') {
    throw new Error('staged photo was not materialised')
  }
  return {
    _: 'inputPhoto', id: media.photo.id, accessHash: media.photo.accessHash,
    fileReference: media.photo.fileReference,
  }
}

function articleBlocks(photos: readonly tl.RawInputPhoto[]): tl.TypePageBlock[] {
  return [
    { _: 'pageBlockParagraph', text: { _: 'textPlain', text: 'lead' } },
    { _: 'pageBlockPhoto', photoId: photos[0]!.id, caption: emptyCaption() },
    { _: 'pageBlockParagraph', text: { _: 'textPlain', text: 'tail' } },
    { _: 'pageBlockPhoto', photoId: photos[1]!.id, caption: emptyCaption() },
  ]
}

function richRequest(
  peerId: number,
  photos: readonly tl.RawInputPhoto[],
  randomId: number,
): tl.messages.RawSendMessageRequest {
  return sendRequest(peerId, {
    randomId: Long.fromNumber(randomId),
    richMessage: { _: 'inputRichMessage', blocks: articleBlocks(photos), photos: [...photos] },
  })
}

/** Telegram message an updates payload created, in the timeline or as a replacement. */
function newMessage(updates: tl.TypeUpdates): tl.RawMessage {
  const update = (updates as tl.RawUpdates).updates.find((item) =>
    item._ === 'updateNewMessage' || item._ === 'updateNewChannelMessage') as
    | tl.RawUpdateNewMessage
    | tl.RawUpdateNewChannelMessage
    | undefined
  if (!update) throw new Error('updates carried no new message')
  return update.message as tl.RawMessage
}

describe('rich message send', () => {
  it('relays an article as one ordered message and projects it back as an article', async () => {
    const { rpc, uploads, inputs, peerId } = await createHarness()
    const photos = [
      await stagePhoto(rpc, uploads, peerId, 101, 'first.png'),
      await stagePhoto(rpc, uploads, peerId, 102, 'second.png'),
    ]

    const message = newMessage(await rpc.sendMessage(richRequest(peerId, photos, 17)))

    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.parts.map((part) => part.type)).toEqual(['text', 'media', 'text', 'media'])
    expect(inputs[0]!.parts.flatMap((part) => part.type === 'text' ? [part.text] : []))
      .toEqual(['lead', 'tail'])
    expect(message.media).toBeUndefined()
    expect(message.richMessage?.blocks.map((block) => block._)).toEqual([
      'pageBlockParagraph', 'pageBlockPhoto', 'pageBlockParagraph', 'pageBlockPhoto',
    ])
    expect(message.richMessage?.photos).toHaveLength(2)
    // A successful send releases the staged uploads it consumed.
    await expect(uploads.open(session.platformSessionId, '101', 1)).rejects.toThrow('part is missing')
  })

  it('reports an article whose declared photo was never uploaded', async () => {
    const { rpc, peerId } = await createHarness()
    await expect(rpc.sendMessage(sendRequest(peerId, {
      randomId: Long.fromNumber(18),
      richMessage: {
        _: 'inputRichMessage',
        blocks: [{ _: 'pageBlockPhoto', photoId: Long.fromNumber(404), caption: emptyCaption() }],
        photos: [{
          _: 'inputPhoto', id: Long.fromNumber(404), accessHash: Long.fromNumber(404),
          fileReference: new TextEncoder().encode('bridge-staged:404'),
        }],
      },
    }))).rejects.toThrow('MEDIA_INVALID')
  })

  it('replaces an edited article with the edited body order', async () => {
    const { rpc, platform, uploads, inputs, peerId } = await createHarness()
    const before = [
      await stagePhoto(rpc, uploads, peerId, 201, 'before-a.png'),
      await stagePhoto(rpc, uploads, peerId, 202, 'before-b.png'),
    ]
    const messageId = newMessage(await rpc.sendMessage(richRequest(peerId, before, 19))).id

    platform.capabilities.messageActions = {
      delete: { own: { supported: true }, others: { supported: true } },
      edit: { mode: 'delete-and-resend' },
      forward: { mode: 'unsupported', preservesAuthor: false },
    }
    platform.deleteMessages = async () => {}

    const after = [
      await stagePhoto(rpc, uploads, peerId, 203, 'after-a.png'),
      await stagePhoto(rpc, uploads, peerId, 204, 'after-b.png'),
    ]
    const edited = await rpc.editMessage({
      _: 'messages.editMessage', peer: peer(peerId), id: messageId, message: '',
      richMessage: { _: 'inputRichMessage', blocks: articleBlocks(after), photos: [...after] },
    })

    expect(inputs).toHaveLength(2)
    expect(inputs[1]!.parts.map((part) => part.type)).toEqual(['text', 'media', 'text', 'media'])
    expect(newMessage(edited).richMessage?.photos).toHaveLength(2)
  })

  it('refuses an article edit whose target was split into several upstream messages', async () => {
    const { rpc, platform, store, uploads, peerId } = await createHarness()
    const photos = [
      await stagePhoto(rpc, uploads, peerId, 301, 'first.png'),
      await stagePhoto(rpc, uploads, peerId, 302, 'second.png'),
    ]
    const messageId = newMessage(await rpc.sendMessage(richRequest(peerId, photos, 20))).id
    platform.capabilities.messageActions = {
      delete: { own: { supported: true }, others: { supported: true } },
      edit: { mode: 'delete-and-resend' },
      forward: { mode: 'unsupported', preservesAuthor: false },
    }
    platform.deleteMessages = async () => {}
    // A caption plus an ordinary QQ file relays as several physical messages,
    // and only one of them could be replaced.
    const original = store.findProjectedByTlId.bind(store)
    store.findProjectedByTlId = (async (...args: Parameters<typeof original>) => {
      const projected = await original(...args)
      return projected
        ? { ...projected, source: { ...projected.source, sourceIds: ['physical-a', 'physical-b'] } }
        : projected
    }) as typeof store.findProjectedByTlId

    await expect(rpc.editMessage({
      _: 'messages.editMessage', peer: peer(peerId), id: messageId, message: '',
      richMessage: { _: 'inputRichMessage', blocks: articleBlocks(photos), photos: [...photos] },
    })).rejects.toThrow('MESSAGE_EDIT_UNSUPPORTED')
  })
})
