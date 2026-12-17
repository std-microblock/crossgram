import { afterEach, describe, expect, it, vi } from 'vitest'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { MessageStore } from './message-store.js'
import { MUTE_FOREVER } from './notification-settings.js'
import type {
  IMConversation, IMConversationFolder, IMDraft, IMEvent, IMMessage, IMPlatform, IMReadTarget,
  PlatformSession, PlatformSyncCapabilities,
} from './platform.js'
import { PlatformSubscriptionManager } from './platform-subscriptions.js'
import { DialogRpc, SessionIndex } from './rpc/index.js'
import { createTestDialogStore, createTestSyncEngine } from './rpc/test-helper.js'
import type { SyncConfig } from './sync-policy.js'
import { UpdateManager } from './update-manager.js'
import { peerTlSeed, stableId } from './util/ids.js'

const session: PlatformSession = {
  platformSessionId: 'sync-sid',
  platformId: 'sync-plat',
  userId: 'self',
  credentials: {},
  metadata: { firstName: 'Self' },
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const FULL_CAPS: PlatformSyncCapabilities = {
  readState: { read: true, write: true, events: true, partial: true, markAll: true },
  unreadMentions: { read: true, clear: true, events: true },
  unreadMark: { read: true, write: true, events: true },
  mute: { read: true, write: true, events: true, direct: true, group: true, topic: true },
  archive: { read: true, write: true, events: true, group: true, couplesArchiveWithMute: true },
  pin: { read: true, write: true, events: true, ordered: true },
  folders: { read: true, write: true, events: true, memberKinds: ['direct'], mutuallyExclusive: true },
  block: { read: true, write: true, events: true },
  favoriteStickers: { read: true, write: true, events: true },
  drafts: { read: true, write: true, events: true },
}

async function setup(options: {
  syncConfig?: Partial<SyncConfig>
  syncCaps?: PlatformSyncCapabilities
  extraPlatform?: Partial<IMPlatform>
} = {}) {
  const env = await createTestDialogStore()
  cleanups.push(env.dispose)
  let nowMs = 1_700_000_000_000
  const updateStore = new MemoryUpdateStoreBackend({ retention: 500 })
  const store = new MessageStore(env.database, 500, updateStore)
  const sent: Array<{ authKeyId: string, update: tl.TypeUpdates }> = []
  const markReadCalls: IMReadTarget[] = []
  const stateCalls: Array<{ conversationId: string, patch: Record<string, unknown> }> = []
  const blockCalls: Array<{ userId: string, blocked: boolean }> = []
  const draftCalls: Array<{ conversationId: string, draft: IMDraft | null }> = []
  const folderUpserts: Array<{ id?: string, title: string, memberIds: readonly string[] }> = []
  const folderDeletes: string[] = []
  const folderReorders: Array<readonly string[]> = []
  const clearMentionCalls: string[] = []
  let nextFolderId = 100

  await env.database.create('mtproto_auth_binding', {
    authKeyId: '0011223344556677',
    platformId: session.platformId,
    platformSessionId: session.platformSessionId,
  })
  await env.database.create('mtproto_auth_binding', {
    authKeyId: '8899aabbccddeeff',
    platformId: session.platformId,
    platformSessionId: session.platformSessionId,
  })

  let subscriber: ((event: IMEvent) => void | Promise<void>) | undefined
  const platform: IMPlatform = {
    capabilities: {
      history: true,
      sync: options.syncCaps ?? FULL_CAPS,
      send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
      conversations: { groups: true, channels: true, subchannels: true },
    },
    async subscribe(_s, handler) {
      subscriber = handler
      return () => { subscriber = undefined }
    },
    async sendMessage(_s, conv, content) {
      const text = content.parts.find((p) => p.type === 'text')
      return {
        id: `sent-${Date.now()}`,
        conversationId: conv.id,
        senderId: session.userId,
        timestamp: Math.floor(nowMs / 1000),
        outgoing: true,
        content: { parts: text ? [{ type: 'text', text: text.text }] : [] },
      }
    },
    async getUser(_s, id) { return { id, firstName: id } },
    async markRead(_s, target) { markReadCalls.push(target) },
    async clearUnreadMentions(_s, cid) { clearMentionCalls.push(cid) },
    async updateConversationState(_s, cid, patch) { stateCalls.push({ conversationId: cid, patch: { ...patch } }) },
    async blockUser(_s, userId, blocked) { blockCalls.push({ userId, blocked }) },
    async setDraft(_s, cid, draft) { draftCalls.push({ conversationId: cid, draft }) },
    async upsertFolder(_s, input) {
      folderUpserts.push(input)
      return { id: input.id ?? `pf-${++nextFolderId}`, title: input.title, memberIds: [...input.memberIds] }
    },
    async deleteFolder(_s, id) { folderDeletes.push(id) },
    async reorderFolders(_s, ids) { folderReorders.push(ids) },
    ...options.extraPlatform,
  }

  const platforms = { get: () => platform, require: () => platform }
  const syncEnv = createTestSyncEngine({
    database: env.database,
    platform,
    store,
    syncConfig: options.syncConfig,
    now: () => nowMs,
  })
  const updates = new UpdateManager({
    database: env.database,
    platforms,
    store,
    updateStore,
    blockedPeers: syncEnv.blockedPeers,
    sendUpdate: (authKeyId, update) => {
      sent.push({ authKeyId: Buffer.from(authKeyId).toString('hex'), update })
      return 1
    },
  })
  // Attach updates onto SyncEngine via clean helper constructor
  const sharedState = new SessionIndex()
  const syncWithUpdates = createTestSyncEngine({
    database: env.database,
    platform,
    store,
    notificationSettings: syncEnv.notificationSettings,
    dialogFolders: syncEnv.dialogFolders,
    blockedPeers: syncEnv.blockedPeers,
    drafts: syncEnv.drafts,
    syncConfig: options.syncConfig,
    updates,
    now: () => nowMs,
  })
  const subscriptions = new PlatformSubscriptionManager(env.database, platforms, store, {
    sync: syncWithUpdates.sync,
    onConversationUpdated: (_sid, conv) => { sharedState.conversations.set(conv.id, conv) },
    onCommit: (s, ev, opts) => updates.publish(s, ev, opts),
  })
  await subscriptions.ensure(session)
  cleanups.push(() => subscriptions.stop())
  cleanups.push(async () => syncWithUpdates.sync.stop())

  const rpc = new DialogRpc(platform, session, store, {
    authKeyId: '0011223344556677',
    notificationSettings: syncEnv.notificationSettings,
    dialogFolders: syncEnv.dialogFolders,
    blockedPeers: syncEnv.blockedPeers,
    drafts: syncEnv.drafts,
    sync: syncWithUpdates.sync,
    sharedState,
    onLocalEvent: (s, ev, opts) => subscriptions.ingestLocalEvent(s, ev, opts),
    onDraftUpdate: (s, u, ex) => updates.publishDraft(s, u, ex),
    publishFolderPeers: (s, fp, c, opts) => updates.publishFolderPeers(s, fp, c, opts),
  })

  return {
    ...syncWithUpdates,
    database: env.database,
    store,
    updateStore,
    updates,
    subscriptions,
    platform,
    rpc,
    sharedState,
    sent,
    markReadCalls,
    stateCalls,
    blockCalls,
    draftCalls,
    folderUpserts,
    folderDeletes,
    folderReorders,
    clearMentionCalls,
    emit: (event: IMEvent) => subscriber!(event),
    advanceMs: (ms: number) => { nowMs += ms },
    nowSec: () => Math.floor(nowMs / 1000),
    channelPeer: (cid: string): tl.RawInputPeerChannel => ({
      _: 'inputPeerChannel', channelId: stableId(peerTlSeed(session.platformSessionId, cid)), accessHash: Long.ONE,
    }),
    inputChannel: (cid: string): tl.RawInputChannel => ({
      _: 'inputChannel', channelId: stableId(peerTlSeed(session.platformSessionId, cid)), accessHash: Long.ONE,
    }),
  }
}

function msg(cid: string, id: string, timestamp: number, opts: Partial<IMMessage> = {}): IMMessage {
  return {
    id, conversationId: cid, senderId: 'alice', timestamp,
    content: { parts: [{ type: 'text', text: id }] },
    ...opts,
  }
}

describe('SyncEngine & bidirectional bridge sync', () => {
  it('enforces archive precedence over mute (A5) and preserves unarchivedMuted across mute/archive edits', async () => {
    const h = await setup()
    const group: IMConversation = { id: 'g1', kind: 'group', title: 'Group 1' }
    await h.store.upsertConversation(session, group)
    // Initially in QQ assistant (2) with unknown unarchivedMuted
    await h.emit({ type: 'conversation-state', conversationId: 'g1', conversation: group, patch: { archived: true, mute: { muted: true } } })
    expect((await h.dialogFolders.archivedPeerIds(session.platformSessionId)).has('g1')).toBe(true)

    const peer = h.channelPeer('g1')
    // While archived, user toggles mute OFF in TG: must NOT kick group out of QQ assistant (no outbound call)
    await h.rpc.updateNotifySettings({
      _: 'account.updateNotifySettings',
      peer: { _: 'inputNotifyPeer', peer },
      settings: { _: 'inputPeerNotifySettings', muteUntil: 0 },
    })
    await h.sync.flushSession(session)
    expect(h.stateCalls).toEqual([])
    expect((await h.sync.getConversationSyncState(session.platformSessionId, 'g1'))?.unarchivedMuted).toBe(false)

    // Unchanging QQ snapshot (still assistant) must not wipe the user's TG mute override
    await h.emit({ type: 'conversation-state', conversationId: 'g1', patch: { archived: true, mute: { muted: true } } })
    expect((await h.rpc.getNotifySettings({ _: 'account.getNotifySettings', peer: { _: 'inputNotifyPeer', peer } })).muteUntil).toBe(0)

    // Unarchive restores mute: false (notify = 1) in a single atomic patch
    await h.rpc.editPeerFolders({ _: 'folders.editPeerFolders', folderPeers: [{ _: 'inputFolderPeer', peer, folderId: 0 }] })
    await h.sync.flushSession(session)
    expect(h.stateCalls).toEqual([{ conversationId: 'g1', patch: { archived: false, mute: { muted: false } } }])

    // Second group initially in assistant (2) with untouched unarchivedMuted defaults to muted (4) on unarchive
    const g2: IMConversation = { id: 'g2', kind: 'group', title: 'Group 2' }
    await h.store.upsertConversation(session, g2)
    await h.emit({ type: 'conversation-state', conversationId: 'g2', conversation: g2, patch: { archived: true, mute: { muted: true } } })
    await h.rpc.editPeerFolders({ _: 'folders.editPeerFolders', folderPeers: [{ _: 'inputFolderPeer', peer: h.channelPeer('g2'), folderId: 0 }] })
    await h.sync.flushSession(session)
    expect(h.stateCalls.at(-1)).toEqual({ conversationId: 'g2', patch: { archived: false, mute: { muted: true } } })
  })

  it('merges partial notification updates without overwriting muteUntil or triggering mute sync', async () => {
    const h = await setup()
    const group: IMConversation = { id: 'g-merge', kind: 'group', title: 'Merge' }
    await h.store.upsertConversation(session, group)
    const peer = h.channelPeer('g-merge')

    await h.rpc.updateNotifySettings({
      _: 'account.updateNotifySettings',
      peer: { _: 'inputNotifyPeer', peer },
      settings: { _: 'inputPeerNotifySettings', muteUntil: MUTE_FOREVER, showPreviews: true },
    })
    await h.sync.flushSession(session)
    expect(h.stateCalls).toHaveLength(1)

    // Omitting muteUntil while toggling showPreviews must keep muteUntil and emit no platform mute call
    await h.rpc.updateNotifySettings({
      _: 'account.updateNotifySettings',
      peer: { _: 'inputNotifyPeer', peer },
      settings: { _: 'inputPeerNotifySettings', showPreviews: false },
    })
    await h.sync.flushSession(session)
    expect(h.stateCalls).toHaveLength(1)
    expect(await h.rpc.getNotifySettings({ _: 'account.getNotifySettings', peer: { _: 'inputNotifyPeer', peer } }))
      .toMatchObject({ muteUntil: MUTE_FOREVER, showPreviews: false })
  })

  it('counts same-second messages accurately and avoids regressing read boundary tlMessageId', async () => {
    const h = await setup()
    const group: IMConversation = { id: 'g-sec', kind: 'group', title: 'SameSec' }
    await h.store.ingestMany(session, group, [
      msg('g-sec', 'm1', 1000, { nativeSequence: 1 }),
      msg('g-sec', 'm2', 1000, { nativeSequence: 2 }),
      msg('g-sec', 'm3', 1000, { nativeSequence: 3 }),
    ], { incrementUnread: true })

    const r1 = await h.store.markRead(session, 'g-sec', 'm1')
    expect(r1?.unreadCount).toBe(2)

    const r3 = await h.store.markRead(session, 'g-sec', 'm3')
    expect(r3?.unreadCount).toBe(0)

    // Re-marking older m1 must keep boundary tlMessageId at m3
    const rStale = await h.store.markRead(session, 'g-sec', 'm1')
    expect(rStale?.tlMessageId).toBe(r3?.tlMessageId)
    expect(rStale?.unreadCount).toBe(0)
  })

  it('handles local-only readState when disabled, missing-message fallback, and pendingReadUpToSeq', async () => {
    const h = await setup({ syncConfig: { readState: false } })
    const group: IMConversation = { id: 'g-local', kind: 'group', title: 'LocalRead' }
    await h.store.ingest(session, group, msg('g-local', 'm1', 1000, { nativeSequence: 1 }), { incrementUnread: true })
    await h.rpc.readChannelHistory({ _: 'channels.readHistory', channel: h.inputChannel('g-local'), maxId: 0x7fffffff })
    await h.sync.flushSession(session)
    expect(h.markReadCalls).toEqual([])
    expect((await h.store.readDialogs(session.platformSessionId, ['g-local']))[0]?.unreadCount).toBe(0)

    // Re-enable in a new harness and test pendingReadUpToSeq + dirty guard
    let fail = true
    const h2 = await setup({
      extraPlatform: {
        async markRead(_s, target) {
          h2.markReadCalls.push(target)
          if (fail) throw new Error('network timeout')
        },
      },
    })
    const g: IMConversation = { id: 'g-retry', kind: 'group', title: 'Retry' }
    await h2.store.ingest(session, g, msg('g-retry', 'm1', 1000, { nativeSequence: 10 }), { incrementUnread: true })
    await h2.rpc.readChannelHistory({ _: 'channels.readHistory', channel: h2.inputChannel('g-retry'), maxId: 0 })
    await h2.sync.flushSession(session)
    expect(h2.markReadCalls).toEqual([{ conversationId: 'g-retry', messageId: 'm1', markAll: true }])

    // While outbox is dirty, stale dialog snapshot must NOT resurrect unreadCount
    const filtered = await h2.sync.filterDialogSnapshot(
      session,
      [{ conversation: g, unreadCount: 5 }],
      await h2.store.readDialogs(session.platformSessionId, ['g-retry']),
    )
    expect(filtered.dialogs[0]?.unreadCount).toBe(0)

    // Backoff retry succeeds
    fail = false
    h2.advanceMs(5_000)
    await h2.sync.flushSession(session)
    expect(h2.markReadCalls).toHaveLength(2)

    // Inbound read ahead of stored messages records pendingReadUpToSeq so arriving old messages stay read
    await h2.emit({ type: 'read', conversationId: 'g-retry', nativeSequence: '25', unreadCount: 0 })
    await h2.store.ingest(session, g, msg('g-retry', 'm2', 1005, { nativeSequence: 20 }), { incrementUnread: true })
    expect((await h2.store.readDialogs(session.platformSessionId, ['g-retry']))[0]?.unreadCount).toBe(0)
  })

  it('supports unreadMark RPCs, clearing on new message, and read -> unread -> read revisions', async () => {
    const h = await setup()
    const group: IMConversation = { id: 'g-um', kind: 'group', title: 'UnreadMark' }
    await h.store.ingest(session, group, msg('g-um', 'm1', 1000))
    const peer = h.channelPeer('g-um')

    const u = await h.rpc.markDialogUnread({
      _: 'messages.markDialogUnread', unread: true, peer: { _: 'inputDialogPeer', peer },
    })
    expect(u?._).toBe('updateDialogUnreadMark')
    await h.sync.flushSession(session)
    expect(h.stateCalls).toEqual([{ conversationId: 'g-um', patch: { unreadMark: true } }])
    expect(await h.rpc.getDialogUnreadMarks({ _: 'messages.getDialogUnreadMarks' })).toHaveLength(1)

    // First read
    await h.emit({ type: 'read', conversationId: 'g-um', upToMessageId: 'm1', unreadCount: 0, clearUnreadMark: true })
    expect(await h.store.getUnreadMark(session.platformSessionId, 'g-um')).toBe(false)
    const countAfterFirst = h.sent.length

    // Mark unread again then read SAME message m1 — must not be swallowed by eventKey dedup
    await h.emit({ type: 'conversation-state', conversationId: 'g-um', patch: { unreadMark: true } })
    await h.emit({ type: 'read', conversationId: 'g-um', upToMessageId: 'm1', unreadCount: 0, clearUnreadMark: true })
    expect(h.sent.length).toBeGreaterThan(countAfterFirst)

    // New incoming message clears unreadMark
    await h.emit({ type: 'conversation-state', conversationId: 'g-um', patch: { unreadMark: true } })
    await h.store.ingest(session, group, msg('g-um', 'm2', 1001), { incrementUnread: true })
    expect(await h.store.getUnreadMark(session.platformSessionId, 'g-um')).toBe(false)
  })

  it('syncs folders bidirectionally with 12-char truncation guard, mutual exclusion, and local rule isolation', async () => {
    const h = await setup({ syncConfig: { folders: true } })
    const alice = await h.store.upsertUser(session, { id: 'alice', firstName: 'Alice' })
    const bob = await h.store.upsertUser(session, { id: 'bob', firstName: 'Bob' })
    await h.store.upsertConversation(session, { id: 'alice', kind: 'direct', title: 'Alice' })
    await h.store.upsertConversation(session, { id: 'bob', kind: 'direct', title: 'Bob' })

    const longTitle = '这是一个非常非常长的平台分组名称超过十二字'
    const incoming: IMConversationFolder[] = [
      { id: 'pf-sys', title: '我的好友', memberIds: ['alice'], system: true, order: 0 },
      { id: 'pf-long', title: longTitle, memberIds: ['bob'], order: 1 },
    ]
    await h.emit({ type: 'folders-snapshot', folders: incoming })
    const filters = await h.dialogFolders.listFilters(session.platformSessionId)
    const sys = filters.find((f) => f.platformFolderId === 'pf-sys')!
    const longF = filters.find((f) => f.platformFolderId === 'pf-long')!
    expect(sys).toBeDefined()
    expect(longF).toBeDefined()

    // Deleting system folder is rejected
    await expect(h.rpc.updateDialogFilter({ _: 'messages.updateDialogFilter', id: sys.filterId })).rejects.toMatchObject({
      code: 400, text: 'FILTER_NOT_SUPPORTED',
    })

    // Moving alice into longF with truncated 12-char title keeps original longTitle and removes alice from sys
    const extras: tl.RawUpdateDialogFilter[] = []
    await h.rpc.updateDialogFilter({
      _: 'messages.updateDialogFilter',
      id: longF.filterId,
      filter: {
        _: 'dialogFilter',
        id: longF.filterId,
        title: { _: 'textWithEntities', text: [...longTitle].slice(0, 12).join(''), entities: [] },
        pinnedPeers: [],
        includePeers: [
          { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
          { _: 'inputPeerUser', userId: bob.id, accessHash: Long.ZERO },
        ],
        excludePeers: [],
      },
    }, (u) => extras.push(u))
    await h.sync.flushSession(session)
    expect(h.folderUpserts).toHaveLength(1)
    expect(h.folderUpserts[0]?.title).toBe(longTitle)
    expect(h.folderUpserts[0]?.memberIds.slice().sort()).toEqual(['alice', 'bob'])
    expect(extras.some((u) => u.id === sys.filterId)).toBe(true)
    expect((await h.dialogFolders.getFilter(session.platformSessionId, sys.filterId))?.includePeerIds).toEqual([])

    // Rule-based filter stays strictly local
    await h.rpc.updateDialogFilter({
      _: 'messages.updateDialogFilter',
      id: 10,
      filter: {
        _: 'dialogFilter', id: 10, groups: true,
        title: { _: 'textWithEntities', text: 'AllGroups', entities: [] },
        pinnedPeers: [], includePeers: [], excludePeers: [],
      },
    })
    await h.sync.flushSession(session)
    expect(h.folderUpserts).toHaveLength(1)
  })

  it('isolates local blocks when sync.block is false and takes union on initial enable', async () => {
    const h = await setup({ syncConfig: { block: false } })
    const alice = await h.store.upsertUser(session, { id: 'alice', firstName: 'Alice' })
    await h.store.upsertConversation(session, { id: 'alice', kind: 'direct', title: 'Alice' })
    await h.rpc.blockPeer({ _: 'contacts.block', id: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO } })
    await h.sync.flushSession(session)
    expect(h.blockCalls).toEqual([])
    expect(h.blockedPeers.isBlocked(session.platformSessionId, 'alice')).toBe(true)

    // Enable block sync and apply initial snapshot containing only 'bob' -> union keeps 'alice' + 'bob'
    h.config.block = true
    await h.emit({ type: 'blocks-snapshot', userIds: ['bob'] })
    expect(h.blockedPeers.isBlocked(session.platformSessionId, 'alice')).toBe(true)
    expect(h.blockedPeers.isBlocked(session.platformSessionId, 'bob')).toBe(true)
  })

  it('persists updateFolderPeers and coalesces ptsless account updates in updates.getDifference', async () => {
    const h = await setup()
    const group: IMConversation = { id: 'g-diff', kind: 'group', title: 'Diff' }
    await h.store.upsertConversation(session, group)
    const cursor = await h.updates.getState(session.platformSessionId)
    const peer = h.channelPeer('g-diff')

    await h.rpc.editPeerFolders({ _: 'folders.editPeerFolders', folderPeers: [{ _: 'inputFolderPeer', peer, folderId: 1 }] })
    await h.updates.publishDraft(session, {
      _: 'updateDraftMessage', peer: { _: 'peerChannel', channelId: peer.channelId },
      draft: { _: 'draftMessage', message: 'first', date: cursor.date },
    })
    await h.updates.publishDraft(session, {
      _: 'updateDraftMessage', peer: { _: 'peerChannel', channelId: peer.channelId },
      draft: { _: 'draftMessage', message: 'second', date: cursor.date },
    })

    const diff = await h.updates.getDifference(session.platformSessionId, {
      _: 'updates.getDifference', pts: cursor.pts, date: cursor.date, qts: 0,
    })
    if (diff._ !== 'updates.difference') throw new Error(`expected difference, got ${diff._}`)
    expect(diff.otherUpdates.some((u) => u._ === 'updateFolderPeers')).toBe(true)
    const drafts = diff.otherUpdates.filter((u): u is tl.RawUpdateDraftMessage => u._ === 'updateDraftMessage')
    expect(drafts).toHaveLength(1)
    expect((drafts[0]!.draft as tl.RawDraftMessage).message).toBe('second')
  })

  it('populates real unread/mentions on Forum Topics and fullChannel, and supports readDiscussion', async () => {
    const h = await setup()
    const parent: IMConversation = { id: 'guild:1', kind: 'channel', title: 'Guild', metadata: { hasSubchannels: true } }
    const child: IMConversation = { id: 'chan:1', kind: 'channel', title: 'general', parentId: 'guild:1' }
    await h.store.upsertUser(session, { id: 'alice', firstName: 'Alice' })
    await h.store.upsertConversation(session, parent)
    await h.store.ingest(session, child, msg('chan:1', 'c1', 1000, {
      content: { parts: [{ type: 'text', text: '@self hi', entities: [{ type: 'mention', offset: 0, length: 5, userId: 'self' }] }] },
    }), { incrementUnread: true })
    await h.emit({ type: 'conversation-state', conversationId: 'chan:1', patch: { unreadMentions: { count: 3 } } })

    const topics = await h.rpc.getForumTopics({
      _: 'messages.getForumTopics', peer: h.channelPeer('guild:1'), offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 10,
    })
    const topic = topics.topics[0] as tl.RawForumTopic
    expect(topic.unreadCount).toBe(1)
    expect(topic.unreadMentionsCount).toBe(3)
    expect(topic.readInboxMaxId).toBe(0)

    await h.rpc.readDiscussion({
      _: 'messages.readDiscussion', peer: h.channelPeer('guild:1'), msgId: topic.id, readMaxId: topic.topMessage,
    })
    await h.sync.flushSession(session)
    expect(h.markReadCalls).toEqual([{ conversationId: 'chan:1', messageId: 'c1' }])
    expect(h.sent.some((s) => s.update._ === 'updates' && s.update.updates.some((u) => u._ === 'updateReadChannelDiscussionInbox'))).toBe(true)

    const full = await h.rpc.getFullChannel({ _: 'channels.getFullChannel', channel: h.inputChannel('guild:1') })
    expect((full.fullChat as tl.RawChannelFull).unreadCount).toBe(0)
  })

  it('refreshes SessionIndex on conversation events and skips syncing rich-media drafts', async () => {
    const h = await setup({ syncConfig: { drafts: true } })
    const group: IMConversation = { id: 'g-cache', kind: 'group', title: 'Old Title' }
    await h.store.upsertConversation(session, group)
    h.sharedState.conversations.set('g-cache', group)
    await h.emit({ type: 'conversation', conversation: { ...group, title: 'New Title' } })
    expect(h.sharedState.conversations.get('g-cache')?.title).toBe('New Title')

    await h.rpc.saveDraft({
      _: 'messages.saveDraft', peer: h.channelPeer('g-cache'), message: 'plain text',
    })
    await vi.waitFor(() => expect(h.draftCalls).toHaveLength(1))
    expect(h.draftCalls[0]?.draft?.text).toBe('plain text')

    // Rich draft with effect stays local
    await h.rpc.saveDraft({
      _: 'messages.saveDraft', peer: h.channelPeer('g-cache'), message: 'fancy', effect: Long.fromNumber(9),
    })
    await h.sync.flushSession(session)
    expect(h.draftCalls).toHaveLength(1)
  })
})
