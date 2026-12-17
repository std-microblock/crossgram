import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import {
  isBareVector, type RpcResult, type ServerRpcContext,
} from '@mtproto-relay/mtproto'
import { getServerReaderMap } from '../../mtproto/src/rpc/server-reader-map.js'
import { DialogFolderStore } from './dialog-folders.js'
import { DialogRpc } from './rpc/index.js'
import { createTestSyncEngine, QQ_TEST_SYNC_CAPABILITIES, withQqMaskStates } from './rpc/test-helper.js'
import { peerTlSeed, stableId } from './util/ids.js'
import { defineModels } from './models.js'
import { MessageStore } from './message-store.js'
import type { IMDialog, IMPlatform, PlatformSession } from './platform.js'
import { createCordisRpcTestHarness, type CordisRpcTestHarness } from './rpc-test-harness.js'

/** Telegram ids are scoped to the platform session (see `peerTlSeed`). */
function peerChannelId(platformPeerId: string): number {
  return stableId(peerTlSeed(session.platformSessionId, platformPeerId))
}

const RPC_RESULT_ID = 0xf35c6d01
const VECTOR_ID = 0x1cb5c415
const BOOL_TRUE_ID = 0x997275b5
const BOOL_FALSE_ID = 0xbc799737

const session: PlatformSession = {
  platformSessionId: 'folder-session', platformId: 'test', userId: 'self',
  credentials: {}, metadata: {},
}
const sourceDialogs: IMDialog[] = [
  { conversation: { id: 'alice', kind: 'direct', title: 'Alice' }, unreadCount: 0 },
  { conversation: { id: 'group-a', kind: 'group', title: 'Group A' }, unreadCount: 2 },
  { conversation: { id: 'channel-a', kind: 'channel', title: 'Channel A' }, unreadCount: 0 },
]
const platform: IMPlatform = {
  capabilities: {
    history: true,
    send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
    conversations: { groups: true, channels: true, subchannels: false },
  },
  async subscribe() { return () => {} },
  async getDialogs(_session, query) {
    const start = query?.afterId
      ? sourceDialogs.findIndex((dialog) => dialog.conversation.id === query.afterId) + 1
      : 0
    const limit = query?.limit ?? sourceDialogs.length
    const dialogs = sourceDialogs.slice(Math.max(0, start), Math.max(0, start) + limit)
    return { dialogs, total: sourceDialogs.length }
  },
  async getHistory() { return { messages: [] } },
  async sendMessage() { throw new Error('send is disabled') },
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

function makeContext(): ServerRpcContext {
  return {
    connection: {} as ServerRpcContext['connection'], apiLayer: 228,
    authKeyId: new Uint8Array(8), sessionId: Long.ONE, isAuthorized: true,
    sendUpdate() {}, getPlatformData: <T>() => null as T, setPlatformData() {},
  }
}

function createDialog(folders: DialogFolderStore, targetPlatform: IMPlatform, store: MessageStore): DialogRpc {
  return new DialogRpc(targetPlatform, session, store, {
    dcId: 1,
    dialogFolders: folders,
  })
}

function rpcHarnessFor(dialogs: DialogRpc): CordisRpcTestHarness {
  const rpcHarness = createCordisRpcTestHarness()
  rpcHarness.register('messages.getDialogs', async (_context, request) =>
    dialogs.getDialogs(request as tl.messages.RawGetDialogsRequest))
  rpcHarness.register('messages.getPeerDialogs', async (_context, request) =>
    dialogs.getPeerDialogs(request as tl.messages.RawGetPeerDialogsRequest))
  rpcHarness.register('messages.getPinnedDialogs', async (_context, request) =>
    dialogs.getPinnedDialogs((request as tl.messages.RawGetPinnedDialogsRequest).folderId))
  rpcHarness.register('messages.getDialogFilters', async () => dialogs.getDialogFilters())
  rpcHarness.register('messages.updateDialogFilter', async (_context, request) => {
    await dialogs.updateDialogFilter(request as tl.messages.RawUpdateDialogFilterRequest)
    return { _: 'boolTrue' }
  })
  rpcHarness.register('messages.updateDialogFiltersOrder', async (_context, request) => {
    await dialogs.updateDialogFiltersOrder(request as tl.messages.RawUpdateDialogFiltersOrderRequest)
    return { _: 'boolTrue' }
  })
  rpcHarness.register('folders.editPeerFolders', async (_context, request) =>
    dialogs.editPeerFolders(request as tl.folders.RawEditPeerFoldersRequest))
  rpcHarness.register('messages.toggleDialogPin', async (_context, request) => {
    await dialogs.toggleDialogPin(request as tl.messages.RawToggleDialogPinRequest)
    return { _: 'boolTrue' }
  })
  rpcHarness.register('messages.reorderPinnedDialogs', async (_context, request) => {
    await dialogs.reorderPinnedDialogs(request as tl.messages.RawReorderPinnedDialogsRequest)
    return { _: 'boolTrue' }
  })
  return rpcHarness
}

function getDialogs(
  folderId?: number,
  overrides: Partial<tl.messages.RawGetDialogsRequest> = {},
): tl.messages.RawGetDialogsRequest {
  return {
    _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
    offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO, folderId,
    ...overrides,
  }
}

async function roundTripRpc(rpcHarness: CordisRpcTestHarness, query: tl.RpcMethod): Promise<any> {
  const requestBytes = TlBinaryWriter.serializeObject(__tlWriterMap, query)
  const decodedRequest = new TlBinaryReader(getServerReaderMap(), requestBytes).object() as tl.RpcMethod
  const result = await rpcHarness.dispatch(makeContext(), decodedRequest)
  return decodeRpcResult(encodeRpcResult(Long.fromNumber(0x228), result))
}

function encodeRpcResult(requestId: Long, result: RpcResult): Uint8Array {
  let body: Uint8Array
  if (result._ === 'boolTrue' || result._ === 'boolFalse') {
    const writer = TlBinaryWriter.manual(4)
    writer.uint(result._ === 'boolTrue' ? BOOL_TRUE_ID : BOOL_FALSE_ID)
    body = writer.result()
  } else if (isBareVector(result)) {
    const items = result.items.map((item) => TlBinaryWriter.serializeObject(__tlWriterMap, item))
    const writer = TlBinaryWriter.manual(8 + items.reduce((size, item) => size + item.length, 0))
    writer.uint(VECTOR_ID)
    writer.uint(items.length)
    for (const item of items) writer.raw(item)
    body = writer.result()
  } else {
    body = TlBinaryWriter.serializeObject(__tlWriterMap, result)
  }
  const writer = TlBinaryWriter.manual(12 + body.length)
  writer.uint(RPC_RESULT_ID)
  writer.long(requestId)
  writer.raw(body)
  return writer.result()
}

function decodeRpcResult(bytes: Uint8Array): any {
  const reader = new TlBinaryReader(__tlReaderMap, bytes)
  expect(reader.uint()).toBe(RPC_RESULT_ID)
  reader.long(true)
  const constructor = reader.uint()
  if (constructor === BOOL_TRUE_ID) return { _: 'boolTrue' }
  if (constructor === BOOL_FALSE_ID) return { _: 'boolFalse' }
  if (constructor === VECTOR_ID) return reader.vector(reader.object, true)
  reader.pos -= 4
  return reader.object()
}

describe('dialog folders RPC e2e', () => {
  it('discovers and paginates Archive from the desktop pinned-folder response without incoming updates', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })
    const source: IMDialog[] = Array.from({ length: 65 }, (_, index) => {
      const id = 'archive-discovery-' + index
      return {
        conversation: { id, kind: 'group', title: id, metadata: { qqGroupMsgMask: index < 45 ? 2 : 1 } },
        unreadCount: index < 45 ? 2 : 0,
        lastMessage: { id: 'preview-' + index, conversationId: id, senderId: 'self',
          timestamp: 1_700_000_000 - index, content: { parts: [{ type: 'text', text: 'preview' }] } },
      }
    })
    const target: IMPlatform = {
      ...platform, platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs(_session, query) {
        const start = query?.afterId ? source.findIndex(item => item.conversation.id === query.afterId) + 1 : 0
        return { dialogs: withQqMaskStates(source.slice(start, start + (query?.limit ?? 100))), total: source.length }
      },
      async getUser(_session, id) { return { id, firstName: 'Self' } },
    }
    const store = new MessageStore(ctx.database)
    const folders = new DialogFolderStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: target, store, dialogFolders: folders })
    const harness = rpcHarnessFor(new DialogRpc(target, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const main = await roundTripRpc(harness, getDialogs(0, { excludePinned: true, limit: 20 }))
    expect(main.dialogs).toHaveLength(20)
    expect(main.dialogs.every((dialog: tl.RawDialog) => !dialog.folderId)).toBe(true)
    const pinned = await roundTripRpc(harness, { _: 'messages.getPinnedDialogs', folderId: 0 })
    expect(pinned.dialogs).toHaveLength(1)
    expect(pinned.dialogs[0]).toMatchObject({
      _: 'dialogFolder', pinned: true, folder: { _: 'folder', id: 1 },
      unreadMutedPeersCount: 45, unreadMutedMessagesCount: 90,
      unreadUnmutedPeersCount: 0, unreadUnmutedMessagesCount: 0,
    })
    expect(pinned.messages).toMatchObject([{
      id: pinned.dialogs[0].topMessage, peerId: pinned.dialogs[0].peer, date: 1_700_000_000,
    }])
    expect(pinned.chats).toHaveLength(1)
    const first = await roundTripRpc(harness, getDialogs(pinned.dialogs[0].folder.id, { excludePinned: true, limit: 20 }))
    expect(first).toMatchObject({ _: 'messages.dialogsSlice', count: 45 })
    expect(first.dialogs).toHaveLength(20)
    const last = first.dialogs.at(-1) as tl.RawDialog
    const top = first.messages.find((message: tl.RawMessage) => message.id === last.topMessage)
    expect(top.date).toBeGreaterThan(0)
    const rest = await roundTripRpc(harness, getDialogs(1, {
      excludePinned: true, limit: 500, offsetId: last.topMessage, offsetDate: top.date,
      offsetPeer: { _: 'inputPeerChannel', channelId: (last.peer as tl.RawPeerChannel).channelId, accessHash: Long.ONE },
    }))
    expect(rest._).toBe('messages.dialogs')
    const ids = [...first.dialogs, ...rest.dialogs].map((dialog: tl.RawDialog) =>
      (dialog.peer as tl.RawPeerChannel).channelId)
    expect(new Set(ids).size).toBe(45)
    expect(ids).toHaveLength(45)
    expect(await roundTripRpc(harness, { _: 'messages.getPinnedDialogs', folderId: 1 }))
      .toMatchObject({ dialogs: [], messages: [] })
    const refreshed = await roundTripRpc(harness, {
      _: 'messages.getPeerDialogs', peers: [
        { _: 'inputDialogPeerFolder', folderId: 1 },
        { _: 'inputDialogPeerFolder', folderId: 1 },
      ],
    })
    expect(refreshed.dialogs).toHaveLength(1)
    expect(refreshed.dialogs[0]).toMatchObject({ _: 'dialogFolder', folder: { id: 1 }, unreadMutedPeersCount: 45 })
    const unscoped = await roundTripRpc(harness, getDialogs(undefined))
    expect(unscoped.dialogs).toHaveLength(65)
    expect(unscoped.dialogs.every((dialog: tl.TypeDialog) => dialog._ === 'dialog')).toBe(true)
    for (const dialog of source) dialog.conversation.metadata = { qqGroupMsgMask: 1 }
    const cleared = await roundTripRpc(harness, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 1 }],
    })
    expect(cleared.dialogs).toMatchObject([{
      _: 'dialogFolder', folder: { id: 1 }, peer: { _: 'peerUser', userId: 0 }, topMessage: 0,
      unreadMutedPeersCount: 0, unreadUnmutedPeersCount: 0,
    }])
    expect(cleared.messages).toEqual([])
    expect(await roundTripRpc(harness, { _: 'messages.getPinnedDialogs', folderId: 0 }))
      .toMatchObject({ dialogs: [] })
  })

  it('hydrates contact flags before the first dialogs response used by folder filtering', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const uid = 'u_CPrd_HXTXxFc5GsaxvzejA'
    const numericId = '3304697814'
    const contactPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs() {
        return {
          dialogs: [
            { conversation: { id: uid, kind: 'direct', title: 'Shigma' }, unreadCount: 0 },
            { conversation: { id: numericId, kind: 'direct', title: 'Legacy Shigma' }, unreadCount: 0 },
          ],
        }
      },
      async getContacts() {
        return {
          users: [{ id: uid, firstName: 'Shigma', username: numericId, metadata: { qq: numericId } }],
        }
      },
    }
    const rpcHarness = rpcHarnessFor(createDialog(
      new DialogFolderStore(ctx.database), contactPlatform, new MessageStore(ctx.database),
    ))

    const dialogs = await roundTripRpc(rpcHarness, getDialogs())
    expect(dialogs.users).toMatchObject([
      { _: 'user', firstName: 'Shigma', contact: true, mutualContact: true },
      { _: 'user', firstName: 'Legacy Shigma', contact: true, mutualContact: true },
    ])
  })

  it('round-trips custom folders and archive moves through TL and SQLite restarts', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const folders = new DialogFolderStore(ctx.database)
    const rpcHarness = rpcHarnessFor(createDialog(folders, platform, new MessageStore(ctx.database)))
    const groupPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('group-a'), accessHash: Long.ONE,
    }
    const channelPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('channel-a'), accessHash: Long.ONE,
    }
    await roundTripRpc(rpcHarness, getDialogs())

    await expect(roundTripRpc(rpcHarness, {
      _: 'messages.updateDialogFilter', id: 2,
      filter: {
        _: 'dialogFilter', id: 2, groups: true, excludeArchived: true,
        title: {
          _: 'textWithEntities', text: '工作',
          entities: [{
            _: 'messageEntityCustomEmoji', offset: 0, length: 1, documentId: Long.fromNumber(42),
          }],
        },
        pinnedPeers: [groupPeer], includePeers: [groupPeer, channelPeer], excludePeers: [],
      },
    })).resolves.toEqual({ _: 'boolTrue' })
    await expect(roundTripRpc(rpcHarness, {
      _: 'messages.updateDialogFiltersOrder', order: [2, 0],
    })).resolves.toEqual({ _: 'boolTrue' })

    const resumedDialogs = createDialog(new DialogFolderStore(ctx.database), platform, new MessageStore(ctx.database))
    const resumedHarness = rpcHarnessFor(resumedDialogs)
    const filters = await roundTripRpc(resumedHarness, { _: 'messages.getDialogFilters' })
    expect(filters.filters.map((filter: tl.TypeDialogFilter) => filter._)).toEqual([
      'dialogFilter', 'dialogFilterDefault',
    ])
    expect(filters.filters[0]).toMatchObject({
      _: 'dialogFilter', id: 2, groups: true, excludeArchived: true,
      title: {
        _: 'textWithEntities', text: '工作',
        entities: [{ _: 'messageEntityCustomEmoji', documentId: Long.fromNumber(42) }],
      },
      pinnedPeers: [groupPeer], includePeers: [groupPeer, channelPeer],
    })

    const archived = await roundTripRpc(resumedHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })
    expect(archived).toMatchObject({
      _: 'updates', updates: [{
        _: 'updateFolderPeers', ptsCount: 1,
        folderPeers: [{ _: 'folderPeer', folderId: 1 }],
      }],
    })
    await expect(roundTripRpc(resumedHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })).resolves.toMatchObject({
      _: 'updates', updates: [{ _: 'updateFolderPeers', ptsCount: 0 }],
    })

    const main = await roundTripRpc(resumedHarness, getDialogs(0))
    expect(main.dialogs.map((dialog: tl.RawDialog) => dialog.peer)).toEqual([
      { _: 'peerUser', userId: resumedDialogs.peerTlId('alice') },
      { _: 'peerChannel', channelId: peerChannelId('channel-a') },
    ])
    const pinnedArchive = await roundTripRpc(resumedHarness, { _: 'messages.getPinnedDialogs', folderId: 0 })
    expect(pinnedArchive.dialogs).toMatchObject([{
      _: 'dialogFolder', pinned: true, folder: { id: 1 }, topMessage: 0,
      unreadUnmutedPeersCount: 1, unreadUnmutedMessagesCount: 2,
      unreadMutedPeersCount: 0, unreadMutedMessagesCount: 0,
    }])
    expect(pinnedArchive.messages).toEqual([])
    const archive = await roundTripRpc(resumedHarness, getDialogs(1))
    expect(archive.dialogs).toMatchObject([{
      _: 'dialog', peer: { _: 'peerChannel', channelId: peerChannelId('group-a') }, folderId: 1,
    }])
    const peerArchive = await roundTripRpc(resumedHarness, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 1 }],
    })
    expect(peerArchive.dialogs).toMatchObject([{
      _: 'dialogFolder', folder: { _: 'folder', id: 1 },
      peer: { _: 'peerChannel', channelId: peerChannelId('group-a') },
    }])

    const secondRestart = rpcHarnessFor(createDialog(new DialogFolderStore(ctx.database), platform, new MessageStore(ctx.database)))
    await roundTripRpc(secondRestart, getDialogs(1))
    await expect(roundTripRpc(secondRestart, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 0 }],
    })).resolves.toMatchObject({
      _: 'updates', updates: [{ _: 'updateFolderPeers', ptsCount: 1 }],
    })
    const unarchived = await roundTripRpc(secondRestart, getDialogs())
    expect(unarchived.dialogs).toHaveLength(3)
    expect(unarchived.dialogs.every((dialog: tl.RawDialog) => dialog.folderId === undefined)).toBe(true)
  })

  it('keeps an unscoped Android page full when QQ archive conversion removes main-list rows', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const source = Array.from({ length: 130 }, (_, index): IMDialog => {
      const id = `android-dialog-${String(index).padStart(3, '0')}`
      return {
        conversation: {
          id, kind: 'group', title: id,
          metadata: { qqGroupMsgMask: index < 40 ? 2 : 1 },
        },
        unreadCount: 0,
        lastMessage: {
          id: `message-${index}`, conversationId: id, senderId: id,
          timestamp: 2_000_000_000 - index,
          content: { parts: [{ type: 'text', text: id }] },
        },
      }
    })
    const targetPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs(_session, query) {
        const start = query?.afterId
          ? source.findIndex((dialog) => dialog.conversation.id === query.afterId) + 1
          : 0
        const limit = query?.limit ?? source.length
        return {
          dialogs: withQqMaskStates(source.slice(Math.max(0, start), Math.max(0, start) + limit)),
          total: source.length,
        }
      },
      async getHistory() { return { messages: [] } },
    }
    const store = new MessageStore(ctx.database)
    const folders = new DialogFolderStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))

    const first = await roundTripRpc(rpcHarness, getDialogs())
    expect(first).toMatchObject({ _: 'messages.dialogsSlice', count: 130 })
    expect(first.dialogs).toHaveLength(100)
    expect(first.dialogs.slice(0, 40).every((dialog: tl.RawDialog) => dialog.folderId === 1)).toBe(true)
    const last = first.dialogs.at(-1) as tl.RawDialog
    const lastMessage = first.messages.find((message: tl.RawMessage) => message.id === last.topMessage) as tl.RawMessage

    const second = await roundTripRpc(rpcHarness, getDialogs(undefined, {
      offsetPeer: {
        _: 'inputPeerChannel', channelId: peerChannelId('android-dialog-099'), accessHash: Long.ONE,
      },
      offsetId: last.topMessage,
      offsetDate: lastMessage.date,
    }))
    expect(second.dialogs).toHaveLength(30)
    expect(second.dialogs.map((dialog: tl.RawDialog) =>
      (dialog.peer as tl.RawPeerChannel).channelId)).toEqual(
      Array.from({ length: 30 }, (_, index) => peerChannelId(
        `android-dialog-${String(index + 100).padStart(3, '0')}`,
      )),
    )

    const explicitMain = await roundTripRpc(rpcHarness, getDialogs(0))
    expect(explicitMain.dialogs).toHaveLength(90)
    expect(explicitMain.dialogs.every((dialog: tl.RawDialog) => dialog.folderId === undefined)).toBe(true)
  })

  it('reverse-syncs QQ group masks when archive folders change', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const qqGroup = {
      id: 'qq-group', kind: 'group' as const, title: 'QQ group', metadata: { qqGroupMsgMask: 1 },
    }
    const plainGroup = { id: 'plain-group', kind: 'group' as const, title: 'Plain group' }
    const stateCalls: Array<{ conversationId: string, archived?: boolean, muted?: boolean }> = []
    const targetPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs() {
        return { dialogs: withQqMaskStates([
          { conversation: qqGroup, unreadCount: 0 },
          { conversation: plainGroup, unreadCount: 0 },
        ]) }
      },
      async getHistory() { return { messages: [] } },
      async updateConversationState(_session, conversationId, patch) {
        stateCalls.push({ conversationId, archived: patch.archived, muted: patch.mute?.muted })
      },
    }
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const peer = (id: string) => ({
      _: 'inputPeerChannel' as const, channelId: peerChannelId(id), accessHash: Long.ONE,
    })
    await roundTripRpc(rpcHarness, getDialogs())

    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: peer('qq-group'), folderId: 1 }],
    })
    await sync.flushSession(session)
    expect(stateCalls).toEqual([{ conversationId: 'qq-group', archived: true, muted: undefined }])

    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: peer('qq-group'), folderId: 1 }],
    })
    await sync.flushSession(session)
    expect(stateCalls).toHaveLength(1)

    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: peer('qq-group'), folderId: 0 }],
    })
    await sync.flushSession(session)
    expect(stateCalls).toEqual([
      { conversationId: 'qq-group', archived: true, muted: undefined },
      { conversationId: 'qq-group', archived: false, muted: false },
    ])
  })

  it('retries failed QQ group mask syncs after the archive row is persisted', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const group = {
      id: 'retry-group', kind: 'group' as const, title: 'Retry group', metadata: { qqGroupMsgMask: 1 },
    }
    const archiveCalls: boolean[] = []
    let failFirstArchive = true
    const targetPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs() { return { dialogs: withQqMaskStates([{ conversation: group, unreadCount: 0 }]) } },
      async getHistory() { return { messages: [] } },
      async updateConversationState(_session, _conversationId, patch) {
        archiveCalls.push(patch.archived === true)
        if (patch.archived === true && failFirstArchive) {
          failFirstArchive = false
          throw new Error('temporary network timeout')
        }
        group.metadata.qqGroupMsgMask = patch.archived ? 2 : 1
      },
    }
    let nowMs = 1_700_000_000_000
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({
      database: ctx.database, platform: targetPlatform, store, dialogFolders: folders, now: () => nowMs,
    })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const groupPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('retry-group'), accessHash: Long.ONE,
    }
    const archiveRequest = {
      _: 'folders.editPeerFolders' as const,
      folderPeers: [{ _: 'inputFolderPeer' as const, peer: groupPeer, folderId: 1 }],
    }
    await roundTripRpc(rpcHarness, getDialogs())

    await expect(roundTripRpc(rpcHarness, archiveRequest)).resolves.toMatchObject({
      _: 'updates', updates: [{ _: 'updateFolderPeers', ptsCount: 1 }],
    })
    await sync.flushSession(session)
    expect(await folders.archivedPeerIds(session.platformSessionId)).toContain('retry-group')
    expect(group.metadata.qqGroupMsgMask).toBe(1)

    const resumedStore = new MessageStore(ctx.database)
    const resumedEnv = createTestSyncEngine({
      database: ctx.database, platform: targetPlatform, store: resumedStore, dialogFolders: folders, now: () => nowMs,
    })
    const resumedHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, resumedStore, {
      dcId: 1, dialogFolders: folders, notificationSettings: resumedEnv.notificationSettings, sync: resumedEnv.sync,
    }))
    await roundTripRpc(resumedHarness, getDialogs())
    expect(await folders.archivedPeerIds(session.platformSessionId)).toContain('retry-group')

    nowMs += 5_000
    await resumedEnv.sync.flushSession(session)
    expect(archiveCalls).toEqual([true, true])

    await expect(roundTripRpc(resumedHarness, archiveRequest)).resolves.toMatchObject({
      _: 'updates', updates: [{ _: 'updateFolderPeers', ptsCount: 0 }],
    })
    expect(archiveCalls).toEqual([true, true])

    const main = await roundTripRpc(resumedHarness, getDialogs(0))
    expect(main.dialogs).toEqual([])
    const archive = await roundTripRpc(resumedHarness, getDialogs(1))
    expect(archive.dialogs).toMatchObject([{
      _: 'dialog', peer: { _: 'peerChannel', channelId: peerChannelId('retry-group') }, folderId: 1,
    }])
  })

  it('recovers the folder edit queue after an invalid folder request', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const group = {
      id: 'queue-recovery-group', kind: 'group' as const, title: 'Queue recovery group',
      metadata: { qqGroupMsgMask: 1 },
    }
    const archiveCalls: boolean[] = []
    const targetPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs() { return { dialogs: withQqMaskStates([{ conversation: group, unreadCount: 0 }]) } },
      async getHistory() { return { messages: [] } },
      async updateConversationState(_session, _conversationId, patch) {
        archiveCalls.push(patch.archived === true)
      },
    }
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const dialogs = new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync })
    const rpcHarness = rpcHarnessFor(dialogs)
    const groupPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('queue-recovery-group'), accessHash: Long.ONE,
    }

    await expect(dialogs.editPeerFolders({
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 2 }],
    })).rejects.toMatchObject({ code: 400, text: 'FOLDER_ID_INVALID' })

    await expect(roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })).resolves.toMatchObject({
      _: 'updates', updates: [{ _: 'updateFolderPeers', ptsCount: 1 }],
    })
    await sync.flushSession(session)
    expect(archiveCalls).toEqual([true])
  })

  it('does not reverse-sync group masks on non-QQ platforms', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const group = {
      id: 'metadata-group', kind: 'group' as const, title: 'Metadata group', metadata: { qqGroupMsgMask: 1 },
    }
    const stateCalls: Array<{ conversationId: string, archived?: boolean }> = []
    const targetPlatform: IMPlatform = {
      ...platform,
      async getDialogs() { return { dialogs: [{ conversation: group, unreadCount: 0 }] } },
      async getHistory() { return { messages: [] } },
      async updateConversationState(_session, conversationId, patch) {
        stateCalls.push({ conversationId, archived: patch.archived })
      },
    }
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const groupPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('metadata-group'), accessHash: Long.ONE,
    }
    await roundTripRpc(rpcHarness, getDialogs())

    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })
    await sync.flushSession(session)
    expect(stateCalls).toEqual([])
  })

  it('serializes archive and unarchive QQ mask reverse-syncs', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const group = {
      id: 'queued-group', kind: 'group' as const, title: 'Queued group', metadata: { qqGroupMsgMask: 1 },
    }
    const archiveCalls: boolean[] = []
    let releaseArchive!: () => void
    const archiveReleased = new Promise<void>((resolve) => { releaseArchive = resolve })
    let markArchiveStarted!: () => void
    const archiveStarted = new Promise<void>((resolve) => { markArchiveStarted = resolve })
    const targetPlatform: IMPlatform = {
      ...platform,
      platformKind: 'qq',
      capabilities: { ...platform.capabilities, countFilteredFolderTotals: true, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs() { return { dialogs: withQqMaskStates([{ conversation: group, unreadCount: 0 }]) } },
      async getHistory() { return { messages: [] } },
      async updateConversationState(_session, _conversationId, patch) {
        archiveCalls.push(patch.archived === true)
        if (patch.archived === true) {
          markArchiveStarted()
          await archiveReleased
        }
      },
    }
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const groupPeer = {
      _: 'inputPeerChannel' as const, channelId: peerChannelId('queued-group'), accessHash: Long.ONE,
    }
    await roundTripRpc(rpcHarness, getDialogs())

    const archiveResult = await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })
    await archiveStarted
    const unarchiveResult = await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 0 }],
    })
    await Promise.resolve()
    expect(archiveCalls).toEqual([true])

    releaseArchive()
    await sync.flushSession(session)
    expect(archiveCalls).toEqual([true, false])
    expect(archiveResult.updates[0]).toMatchObject({ ptsCount: 1 })
    expect(unarchiveResult.updates[0]).toMatchObject({ ptsCount: 1 })
    expect(archiveResult.updates[0].pts).toBeLessThan(unarchiveResult.updates[0].pts)
    expect(await folders.archivedPeerIds(session.platformSessionId)).toEqual(new Set())

    const main = await roundTripRpc(rpcHarness, getDialogs())
    expect(main.dialogs).toMatchObject([{
      peer: { _: 'peerChannel', channelId: peerChannelId('queued-group') },
    }])
    const archiveDialogs = await roundTripRpc(rpcHarness, getDialogs(1))
    expect(archiveDialogs.dialogs).toEqual([])
  })

  it('uses QQ group masks as transient folder overrides from the first query', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })

    const maskedDialogs: IMDialog[] = [
      { conversation: { id: 'mask-notify', kind: 'group', title: 'Notify', metadata: { qqGroupMsgMask: 1 } }, unreadCount: 0 },
      { conversation: { id: 'mask-assistant', kind: 'group', title: 'Assistant', metadata: { qqGroupMsgMask: 2 } }, unreadCount: 0 },
      { conversation: { id: 'mask-receive', kind: 'group', title: 'Receive', metadata: { qqGroupMsgMask: 4 } }, unreadCount: 0 },
      { conversation: { id: 'mask-unspecified', kind: 'group', title: 'Unspecified', metadata: { qqGroupMsgMask: 0 } }, unreadCount: 0 },
      { conversation: { id: 'mask-shield', kind: 'group', title: 'Shield', metadata: { qqGroupMsgMask: 3 } }, unreadCount: 0 },
    ]
    const targetPlatform: IMPlatform = {
      ...platform,
      capabilities: { ...platform.capabilities, sync: QQ_TEST_SYNC_CAPABILITIES },
      async getDialogs(_session, query) {
        const start = query?.afterId
          ? maskedDialogs.findIndex((dialog) => dialog.conversation.id === query.afterId) + 1
          : 0
        const limit = query?.limit ?? maskedDialogs.length
        return { dialogs: withQqMaskStates(maskedDialogs.slice(Math.max(0, start), Math.max(0, start) + limit)), total: maskedDialogs.length }
      },
      async getHistory() { return { messages: [] } },
    }
    const folders = new DialogFolderStore(ctx.database)
    const store = new MessageStore(ctx.database)
    const { sync, notificationSettings } = createTestSyncEngine({ database: ctx.database, platform: targetPlatform, store, dialogFolders: folders })
    const rpcHarness = rpcHarnessFor(new DialogRpc(targetPlatform, session, store, { dcId: 1, dialogFolders: folders, notificationSettings, sync }))
    const peer = (id: string) => ({
      _: 'inputPeerChannel' as const, channelId: peerChannelId(id), accessHash: Long.ONE,
    })
    const ids = (result: any) => result.dialogs.map((dialog: tl.RawDialog) =>
      (dialog.peer as tl.RawPeerChannel).channelId)

    const initialMain = await roundTripRpc(rpcHarness, getDialogs(0))
    expect(ids(initialMain)).toEqual([
      peerChannelId('mask-notify'), peerChannelId('mask-receive'), peerChannelId('mask-unspecified'),
    ])
    const initialArchive = await roundTripRpc(rpcHarness, getDialogs(1))
    expect(initialArchive.dialogs).toMatchObject([
      { peer: { _: 'peerChannel', channelId: peerChannelId('mask-assistant') }, folderId: 1 },
      { peer: { _: 'peerChannel', channelId: peerChannelId('mask-shield') }, folderId: 1 },
    ])

    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders',
      folderPeers: [
        { _: 'inputFolderPeer', peer: peer('mask-notify'), folderId: 1 },
        { _: 'inputFolderPeer', peer: peer('mask-assistant'), folderId: 0 },
        { _: 'inputFolderPeer', peer: peer('mask-receive'), folderId: 1 },
        { _: 'inputFolderPeer', peer: peer('mask-unspecified'), folderId: 1 },
        { _: 'inputFolderPeer', peer: peer('mask-shield'), folderId: 1 },
      ],
    })
    await sync.flushSession(session)
    const main = await roundTripRpc(rpcHarness, getDialogs(0))
    expect(ids(main)).toEqual([peerChannelId('mask-assistant')])
    const archive = await roundTripRpc(rpcHarness, getDialogs(1))
    expect(ids(archive)).toEqual([
      peerChannelId('mask-notify'), peerChannelId('mask-receive'),
      peerChannelId('mask-unspecified'), peerChannelId('mask-shield'),
    ])
    expect(archive.dialogs[0]).toMatchObject({ folderId: 1 })

    const peerMain = await roundTripRpc(rpcHarness, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 0 }],
    })
    expect(ids(peerMain)).toEqual([peerChannelId('mask-assistant')])
    const peerArchive = await roundTripRpc(rpcHarness, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 1 }],
    })
    expect(peerArchive.dialogs).toHaveLength(1)
    expect(peerArchive.dialogs[0]).toMatchObject({ _: 'dialogFolder', folder: { id: 1 } })
  })

  it('pins dialogs through TL, keeps them out of paginated pages, and survives restarts', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })
    const source: IMDialog[] = Array.from({ length: 30 }, (_, index) => {
      const id = 'pin-' + String(index).padStart(2, '0')
      return {
        conversation: { id, kind: 'group', title: id },
        unreadCount: 0,
        lastMessage: { id: 'preview-' + index, conversationId: id, senderId: 'self',
          timestamp: 1_700_000_000 - index, content: { parts: [{ type: 'text', text: id }] } },
      }
    })
    const target: IMPlatform = {
      ...platform,
      async getDialogs(_session, query) {
        const start = query?.afterId ? source.findIndex(item => item.conversation.id === query.afterId) + 1 : 0
        return { dialogs: source.slice(start, start + (query?.limit ?? 100)), total: source.length }
      },
      async getUser(_session, id) { return { id, firstName: 'Self' } },
    }
    const open = () => {
      const dialogs = createDialog(new DialogFolderStore(ctx.database), target, new MessageStore(ctx.database))
      return { dialogs, harness: rpcHarnessFor(dialogs) }
    }
    const peer = (id: string) => ({
      _: 'inputPeerChannel' as const, channelId: peerChannelId(id), accessHash: Long.ONE,
    })
    const channelIds = (dialogs: tl.TypeDialog[]) =>
      dialogs.map((dialog) => ((dialog as tl.RawDialog).peer as tl.RawPeerChannel).channelId)

    const { dialogs, harness } = open()
    await roundTripRpc(harness, getDialogs(0, { limit: 100 }))
    // pin-25 sits far beyond the first page; pin-03 is pinned last, so it leads.
    for (const id of ['pin-25', 'pin-03']) {
      await expect(roundTripRpc(harness, {
        _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeer', peer: peer(id) },
      })).resolves.toEqual({ _: 'boolTrue' })
    }
    // A repeated pin is idempotent and produces no update for other devices.
    await expect(dialogs.toggleDialogPin({
      _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeer', peer: peer('pin-03') },
    })).resolves.toBeUndefined()

    const restarted = open().harness
    const pinned = await roundTripRpc(restarted, { _: 'messages.getPinnedDialogs', folderId: 0 })
    expect(channelIds(pinned.dialogs)).toEqual([peerChannelId('pin-03'), peerChannelId('pin-25')])
    expect(pinned.dialogs.every((dialog: tl.RawDialog) => dialog.pinned)).toBe(true)
    expect(pinned.messages.map((message: tl.RawMessage) => message.message).sort()).toEqual(['pin-03', 'pin-25'])
    expect(pinned.chats).toHaveLength(2)

    // Desktop (exclude_pinned) pages never repeat a pinned dialog.
    const first = await roundTripRpc(restarted, getDialogs(0, { excludePinned: true, limit: 10 }))
    const last = first.dialogs.at(-1) as tl.RawDialog
    const top = first.messages.find((message: tl.RawMessage) => message.id === last.topMessage)
    const rest = await roundTripRpc(restarted, getDialogs(0, {
      excludePinned: true, limit: 100, offsetId: last.topMessage, offsetDate: top.date,
      offsetPeer: { _: 'inputPeerChannel', channelId: (last.peer as tl.RawPeerChannel).channelId, accessHash: Long.ONE },
    }))
    const paged = channelIds([...first.dialogs, ...rest.dialogs])
    expect(paged).toHaveLength(28)
    expect(new Set(paged).size).toBe(28)
    expect(paged).not.toContain(peerChannelId('pin-03'))
    expect(paged).not.toContain(peerChannelId('pin-25'))
    expect([...first.dialogs, ...rest.dialogs].some((dialog: tl.RawDialog) => dialog.pinned)).toBe(false)

    // Android loads pinned dialogs ahead of the first page instead.
    const android = await roundTripRpc(restarted, getDialogs(undefined, { limit: 10 }))
    expect(channelIds(android.dialogs.slice(0, 3))).toEqual([
      peerChannelId('pin-03'), peerChannelId('pin-25'), peerChannelId('pin-00'),
    ])
    expect(android.dialogs.slice(0, 2).every((dialog: tl.RawDialog) => dialog.pinned)).toBe(true)
    expect(android.dialogs[2].pinned).toBe(false)
    const peerDialogs = await roundTripRpc(restarted, {
      _: 'messages.getPeerDialogs', peers: [
        { _: 'inputDialogPeer', peer: peer('pin-25') }, { _: 'inputDialogPeer', peer: peer('pin-01') },
      ],
    })
    expect(peerDialogs.dialogs.map((dialog: tl.RawDialog) => dialog.pinned)).toEqual([true, false])

    // A forced drag reorder replaces the folder's pinned list; the archive entry takes no slot.
    await expect(roundTripRpc(restarted, {
      _: 'messages.reorderPinnedDialogs', force: true, folderId: 0, order: [
        { _: 'inputDialogPeerFolder', folderId: 1 },
        { _: 'inputDialogPeer', peer: peer('pin-25') },
        { _: 'inputDialogPeer', peer: peer('pin-07') },
      ],
    })).resolves.toEqual({ _: 'boolTrue' })
    const reordered = await roundTripRpc(open().harness, { _: 'messages.getPinnedDialogs', folderId: 0 })
    expect(channelIds(reordered.dialogs)).toEqual([peerChannelId('pin-25'), peerChannelId('pin-07')])

    // Archiving a pinned dialog drops its pin, as Telegram does.
    await roundTripRpc(restarted, {
      _: 'folders.editPeerFolders',
      folderPeers: [{ _: 'inputFolderPeer', peer: peer('pin-07'), folderId: 1 }],
    })
    await expect(roundTripRpc(restarted, {
      _: 'messages.toggleDialogPin', pinned: false, peer: { _: 'inputDialogPeer', peer: peer('pin-25') },
    })).resolves.toEqual({ _: 'boolTrue' })
    const cleared = await roundTripRpc(restarted, { _: 'messages.getPinnedDialogs', folderId: 0 })
    expect(cleared.dialogs.filter((dialog: tl.TypeDialog) => dialog._ === 'dialog')).toEqual([])
  })

  it('keeps every dialog page full when pinned dialogs are pulled out of the stream', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })
    const source: IMDialog[] = Array.from({ length: 25 }, (_, index) => {
      const id = 'full-' + String(index).padStart(2, '0')
      return {
        conversation: { id, kind: 'group', title: id },
        unreadCount: 0,
        lastMessage: { id: 'preview-' + index, conversationId: id, senderId: 'self',
          timestamp: 1_700_000_000 - index, content: { parts: [{ type: 'text', text: id }] } },
      }
    })
    const target: IMPlatform = {
      ...platform,
      async getDialogs(_session, query) {
        const start = query?.afterId ? source.findIndex(item => item.conversation.id === query.afterId) + 1 : 0
        return { dialogs: source.slice(start, start + (query?.limit ?? 100)), total: source.length }
      },
      async getUser(_session, id) { return { id, firstName: 'Self' } },
    }
    const harness = rpcHarnessFor(
      createDialog(new DialogFolderStore(ctx.database), target, new MessageStore(ctx.database)),
    )
    const peer = (id: string) => ({
      _: 'inputPeerChannel' as const, channelId: peerChannelId(id), accessHash: Long.ONE,
    })
    const channelIds = (dialogs: tl.TypeDialog[]) =>
      dialogs.map((dialog) => ((dialog as tl.RawDialog).peer as tl.RawPeerChannel).channelId)
    await roundTripRpc(harness, getDialogs(undefined, { limit: 100 }))
    // Every pin sits inside the first upstream page of 5.
    for (const id of ['full-04', 'full-02', 'full-01', 'full-00']) {
      await roundTripRpc(harness, {
        _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeer', peer: peer(id) },
      })
    }

    // Pages until the client sees a short page or a messages.dialogs result, the
    // way Desktop (exclude_pinned) and Android stop loading.
    const pageThrough = async (request: Partial<tl.messages.RawGetDialogsRequest>) => {
      const seen: number[] = []
      let offset: Partial<tl.messages.RawGetDialogsRequest> = {}
      for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        const page = await roundTripRpc(harness, getDialogs(request.folderId, { ...request, ...offset, limit: 5 }))
        seen.push(...channelIds(page.dialogs))
        if (page._ === 'messages.dialogs' || page.dialogs.length < 5) return { seen, count: page.count }
        const last = page.dialogs.at(-1) as tl.RawDialog
        const top = page.messages.find((message: tl.RawMessage) => message.id === last.topMessage)
        offset = {
          offsetId: last.topMessage, offsetDate: top.date,
          offsetPeer: { _: 'inputPeerChannel', channelId: (last.peer as tl.RawPeerChannel).channelId, accessHash: Long.ONE },
        }
      }
      throw new Error('dialog paging did not terminate')
    }

    const desktop = await pageThrough({ folderId: 0, excludePinned: true })
    expect(desktop.seen).toHaveLength(21)
    expect(new Set(desktop.seen).size).toBe(21)
    const first = await roundTripRpc(harness, getDialogs(0, { excludePinned: true, limit: 5 }))
    expect(first).toMatchObject({ _: 'messages.dialogsSlice', count: 21 })
    expect(first.dialogs).toHaveLength(5)

    const android = await pageThrough({})
    expect(android.seen).toHaveLength(25)
    expect(new Set(android.seen).size).toBe(25)
    expect(android.seen.slice(0, 4)).toEqual(['full-00', 'full-01', 'full-02', 'full-04'].map(peerChannelId))
    const androidFirst = await roundTripRpc(harness, getDialogs(undefined, { limit: 5 }))
    expect(androidFirst).toMatchObject({ _: 'messages.dialogsSlice', count: 25 })
    expect(androidFirst.dialogs).toHaveLength(5)
    expect(androidFirst.dialogs.map((dialog: tl.RawDialog) => dialog.pinned))
      .toEqual([true, true, true, true, false])
  })

  it('serializes pin updates for the account\'s other devices', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })
    const dialogs = createDialog(new DialogFolderStore(ctx.database), platform, new MessageStore(ctx.database))
    await dialogs.getDialogs(getDialogs())
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: peerChannelId('group-a'), accessHash: Long.ONE }
    const aliceUser = { _: 'inputPeerUser' as const, userId: dialogs.peerTlId('alice'), accessHash: Long.ZERO }
    const roundTrip = (update: tl.TypeUpdate) => new TlBinaryReader(
      __tlReaderMap, TlBinaryWriter.serializeObject(__tlWriterMap, update),
    ).object()

    const pinned = await dialogs.toggleDialogPin({
      _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeer', peer: groupPeer },
    })
    expect(roundTrip(pinned!)).toMatchObject({
      _: 'updateDialogPinned', pinned: true,
      peer: { _: 'dialogPeer', peer: { _: 'peerChannel', channelId: peerChannelId('group-a') } },
    })
    const order = await dialogs.reorderPinnedDialogs({
      _: 'messages.reorderPinnedDialogs', force: false, folderId: 0,
      order: [{ _: 'inputDialogPeer', peer: aliceUser }],
    })
    expect(roundTrip(order)).toMatchObject({
      _: 'updatePinnedDialogs',
      order: [
        { _: 'dialogPeer', peer: { _: 'peerUser', userId: dialogs.peerTlId('alice') } },
        { _: 'dialogPeer', peer: { _: 'peerChannel', channelId: peerChannelId('group-a') } },
      ],
    })
    await expect(dialogs.toggleDialogPin({
      _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeerFolder', folderId: 1 },
    })).resolves.toBeUndefined()
    await expect(dialogs.reorderPinnedDialogs({
      _: 'messages.reorderPinnedDialogs', force: true, folderId: 2, order: [],
    })).rejects.toMatchObject({ code: 400, text: 'FOLDER_ID_INVALID' })
  })

  it('serves a custom folder as its own dialog list', async () => {
    const ctx = new Context()
    const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
    await Promise.all(fibers)
    await new Promise((resolve) => setTimeout(resolve, 25))
    defineModels(ctx)
    await ctx.database.prepared()
    disposals.push(async () => {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    })
    const dialogs = createDialog(
      new DialogFolderStore(ctx.database), platform, new MessageStore(ctx.database),
    )
    const rpcHarness = rpcHarnessFor(dialogs)
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: peerChannelId('group-a'), accessHash: Long.ONE }
    const channelPeer = { _: 'inputPeerChannel' as const, channelId: peerChannelId('channel-a'), accessHash: Long.ONE }
    const peers = (page: any) => page.dialogs.map((dialog: tl.RawDialog) => dialog.peer)
    const filter = (id: number, extra: Record<string, unknown>) => ({
      _: 'dialogFilter' as const, id,
      title: { _: 'textWithEntities' as const, text: `folder-${id}`, entities: [] },
      pinnedPeers: [], includePeers: [], excludePeers: [],
      ...extra,
    })
    // 先拉一次主列表，让会话的 Telegram id 映射就位（自定义文件夹用 id 描述成员）。
    await roundTripRpc(rpcHarness, getDialogs())

    // 只勾「群组」：文件夹里只有群。
    await roundTripRpc(rpcHarness, {
      _: 'messages.updateDialogFilter', id: 2, filter: filter(2, { groups: true, excludeArchived: true }),
    })
    expect(peers(await roundTripRpc(rpcHarness, getDialogs(2)))).toEqual([
      { _: 'peerChannel', channelId: peerChannelId('group-a') },
    ])

    // 一个类型都不勾、只给包含列表：只有被包含的会话属于该文件夹。
    await roundTripRpc(rpcHarness, {
      _: 'messages.updateDialogFilter', id: 3, filter: filter(3, { includePeers: [channelPeer] }),
    })
    expect(peers(await roundTripRpc(rpcHarness, getDialogs(3)))).toEqual([
      { _: 'peerChannel', channelId: peerChannelId('channel-a') },
    ])

    // `exclude_read` 只留未读会话。
    await roundTripRpc(rpcHarness, {
      _: 'messages.updateDialogFilter',
      id: 4, filter: filter(4, { excludeRead: true, includePeers: [groupPeer, channelPeer] }),
    })
    expect(peers(await roundTripRpc(rpcHarness, getDialogs(4)))).toEqual([
      { _: 'peerChannel', channelId: peerChannelId('group-a') },
    ])

    // 未定义的 `folder_id` 与官方一致地报错，而不是静默返回空列表。
    expect(await roundTripRpc(rpcHarness, getDialogs(5)))
      .toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'FOLDER_ID_INVALID' })
    expect(await roundTripRpc(rpcHarness, { _: 'messages.getPinnedDialogs', folderId: 5 }))
      .toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'FOLDER_ID_INVALID' })

    // 客户端用 `messages.getPeerDialogs(inputDialogPeerFolder)` 重建整个文件夹。
    const refreshed = await roundTripRpc(rpcHarness, {
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 2 }],
    })
    expect(peers(refreshed)).toEqual([{ _: 'peerChannel', channelId: peerChannelId('group-a') }])

    // 置顶会话在该文件夹里置顶返回，并且 `getPinnedDialogs` 只给属于它的置顶。
    await dialogs.toggleDialogPin({
      _: 'messages.toggleDialogPin', pinned: true, peer: { _: 'inputDialogPeer', peer: groupPeer },
    })
    const firstPage = await roundTripRpc(rpcHarness, getDialogs(2))
    expect(firstPage.dialogs).toMatchObject([{ pinned: true, peer: { _: 'peerChannel', channelId: peerChannelId('group-a') } }])
    const pinned = await roundTripRpc(rpcHarness, { _: 'messages.getPinnedDialogs', folderId: 2 })
    expect(pinned.dialogs).toMatchObject([{ _: 'dialog', pinned: true }])
    // 其他文件夹的置顶不会漏进来：channel-a 不在 folder 2 里。
    expect(peers(await roundTripRpc(rpcHarness, { _: 'messages.getPinnedDialogs', folderId: 3 })))
      .toEqual([])

    // 归档会话默认被 `exclude_archived` 排除。
    await roundTripRpc(rpcHarness, {
      _: 'folders.editPeerFolders', folderPeers: [{ _: 'inputFolderPeer', peer: groupPeer, folderId: 1 }],
    })
    expect((await roundTripRpc(rpcHarness, getDialogs(2))).dialogs).toEqual([])
  })
})
