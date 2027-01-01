import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import { __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryWriter, TlSerializationCounter } from '@mtcute/tl-runtime'
import Long from 'long'
import { getApiLayerWriterMap } from '@mtproto-relay/mtproto'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { defineModels } from './models.js'
import { ACCOUNT_UPDATE_SCOPE, isRetryableTransactionError, MessageStore } from './message-store.js'
import type { IMConversation, IMMessage, PlatformSession } from './platform.js'

const session: PlatformSession = {
  platformSessionId: 'platform-session',
  platformId: 'test',
  userId: 'self',
  credentials: {},
  metadata: {},
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createStore() {
  const ctx = new Context()
  const fibers = [
    ctx.plugin(Database),
    ctx.plugin(SQLiteDriver, { path: ':memory:' }),
  ]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  const updateStore = new MemoryUpdateStoreBackend()
  return { ctx, store: new MessageStore(ctx.database, undefined, updateStore), updateStore }
}

function reorderJsonKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => reorderJsonKeys(item)) as unknown as T
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
    output[key] = reorderJsonKeys((value as Record<string, unknown>)[key])
  }
  return output as T
}

describe('MessageStore', () => {
  it('preserves conversation moderation state across durable reloads and partial updates', async () => {
    const { ctx, store } = await createStore()
    const selfPermissions = {
      manageConversation: true,
      manageMembers: true,
      deleteAnyMessage: true,
      editAnyMessage: true,
      pinMessages: true,
      inviteMembers: true,
      manageAdministrators: false,
    }
    const conversation: IMConversation = {
      id: 'moderated-group',
      kind: 'group',
      title: 'Moderated group',
      selfRole: 'administrator',
      selfPermissions,
      metadata: { qqSelfRole: 'administrator', marker: 'initial' },
    }

    await store.upsertConversation(session, conversation)
    await expect(store.getConversation(session.platformSessionId, conversation.id)).resolves.toEqual(conversation)

    await store.upsertConversation(session, {
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      metadata: { marker: 'updated' },
    })
    await expect(store.getConversation(session.platformSessionId, conversation.id)).resolves.toEqual({
      ...conversation,
      metadata: { marker: 'updated' },
    })

    const [stored] = await ctx.database.get('mtproto_im_conversation', {
      platformSessionId: session.platformSessionId,
      platformConversationId: conversation.id,
    })
    expect(stored.selfRole).toBe('administrator')
    expect(stored.selfPermissions).toEqual(selfPermissions)
    expect(stored.metadata).toEqual({ marker: 'updated' })

    // Changing selfRole without passing selfPermissions clears stale permissions.
    await store.upsertConversation(session, {
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      selfRole: 'member',
      metadata: { marker: 'demoted' },
    })
    await expect(store.getConversation(session.platformSessionId, conversation.id)).resolves.toEqual({
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      selfRole: 'member',
      metadata: { marker: 'demoted' },
    })
  })

  it('uses the default projection plan for single, album, and mixed media and keeps Telegram IDs stable', async () => {
    const { store } = await createStore()
    const conversation: IMConversation = { id: 'default-plan', kind: 'group', title: 'Default plan' }
    const album: IMMessage = {
      id: 'album-msg', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      content: { parts: [
        { type: 'media', media: { id: 'p1', kind: 'image', locator: { id: 'p1' } } },
        { type: 'media', media: { id: 'p2', kind: 'image', locator: { id: 'p2' } } },
      ] },
    }
    const first = await store.ingest(session, conversation, album, { allocation: 'history' })
    const second = await store.ingest(session, conversation, album, { allocation: 'history' })

    expect(first.projection).toHaveLength(2)
    expect(first.projection.map((part) => part.ordinal)).toEqual([0, 1])
    expect(first.projection[0].groupedId).toBeTruthy()
    expect(first.projection[1].groupedId).toBe(first.projection[0].groupedId)
    expect(second.projection.map((part) => part.tlMessageId))
      .toEqual(first.projection.map((part) => part.tlMessageId))
  })

  it('persists unread mention navigation state and never re-unreads an acknowledged message', async () => {
    const { store } = await createStore()
    const conversation: IMConversation = { id: 'mentions', kind: 'group', title: 'Mentions' }
    const first: IMMessage = {
      id: 'first-mention', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{ type: 'text', text: '@self first' }] },
    }
    const second: IMMessage = {
      id: 'second-mention', conversationId: conversation.id, senderId: 'bob', timestamp: 2,
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const firstResult = await store.ingest(session, conversation, first)
    const secondResult = await store.ingest(session, conversation, second)
    const firstId = firstResult.projection[0].tlMessageId
    const secondId = secondResult.projection[0].tlMessageId

    await store.setMessageMentioned(session.platformSessionId, conversation.id, firstId, true, true)
    await store.setMessageMentioned(session.platformSessionId, conversation.id, secondId, true, true)

    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(2)
    await expect(store.listUnreadMentions(session.platformSessionId, conversation.id)).resolves.toMatchObject([
      { source: { id: second.id }, parts: [{ tlMessageId: secondId, ordinal: 0 }] },
      { source: { id: first.id }, parts: [{ tlMessageId: firstId, ordinal: 0 }] },
    ])
    await expect(store.markMentionsRead(session.platformSessionId, conversation.id))
      .resolves.toEqual([firstId, secondId].sort((left, right) => left - right))
    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(0)

    await store.setMessageMentioned(session.platformSessionId, conversation.id, secondId, true, true)
    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(0)

    await store.setMessageMentioned(session.platformSessionId, conversation.id, secondId, false, false)
    await store.setMessageMentioned(session.platformSessionId, conversation.id, secondId, true, true)
    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(1)

    await store.deleteMessages(session, conversation, [second.id])
    await expect(store.countUnreadMentions(session.platformSessionId, conversation.id)).resolves.toBe(0)
  })

  it('reads only requested dialogs in caller order with their latest stored message', async () => {
    const { store } = await createStore()
    const first = { id: 'first-dialog', kind: 'group' as const, title: 'First' }
    const second = { id: 'second-dialog', kind: 'group' as const, title: 'Second' }
    await store.ingestMany(session, first, [
      {
        id: 'first-old', conversationId: first.id, senderId: 'alice', timestamp: 1,
        content: { parts: [{ type: 'text', text: 'old' }] },
      },
      {
        id: 'first-latest', conversationId: first.id, senderId: 'alice', timestamp: 2,
        content: { parts: [{ type: 'text', text: 'latest' }] },
      },
    ])
    await store.ingest(session, second, {
      id: 'second-only', conversationId: second.id, senderId: 'bob', timestamp: 3,
      content: { parts: [{ type: 'text', text: 'second' }] },
    })

    await expect(store.readDialogs(session.platformSessionId, [second.id, 'missing', first.id]))
      .resolves.toMatchObject([
        { conversation: { id: second.id }, lastMessage: { id: 'second-only' } },
        { conversation: { id: first.id }, lastMessage: { id: 'first-latest' } },
      ])
  })

  it('persists the dialog read boundary and keeps it when the upstream stops reporting one', async () => {
    const { store } = await createStore()
    const conversation: IMConversation = { id: 'unread-dialog', kind: 'group', title: 'Unread' }
    const boundary: IMMessage = {
      id: 'read-boundary', conversationId: conversation.id, senderId: 'alice', timestamp: 20,
      content: { parts: [{ type: 'text', text: 'read so far' }] },
    }
    const latest: IMMessage = {
      id: 'latest-message', conversationId: conversation.id, senderId: 'bob', timestamp: 30,
      content: { parts: [{ type: 'text', text: 'unread' }] },
    }

    await store.ingestDialogs(session, [{
      conversation, unreadCount: 5, lastMessage: latest, readInboxMaxMessage: boundary,
    }])
    const [persisted] = await store.readDialogs(session.platformSessionId, [conversation.id])
    expect(persisted).toMatchObject({
      unreadCount: 5,
      lastMessage: { id: latest.id },
      readInboxMaxMessage: { id: boundary.id },
    })

    // QQ 只在按需拉取未读窗口时才知道已读边界：后续对话列表不带边界时不能把已知边界丢掉，
    // 否则客户端会收到 `read_inbox_max_id = 0`（「一条都没读」）并把整个会话当成未读。
    await store.ingestDialogs(session, [{ conversation, unreadCount: 7, lastMessage: latest }])
    const [kept] = await store.readDialogs(session.platformSessionId, [conversation.id])
    expect(kept).toMatchObject({
      unreadCount: 7,
      readInboxMaxMessage: { id: boundary.id },
    })

    await store.ingestDialogs(session, [{
      conversation, unreadCount: 0, lastMessage: latest, readInboxMaxMessage: latest,
    }])
    const [advanced] = await store.readDialogs(session.platformSessionId, [conversation.id])
    expect(advanced).toMatchObject({
      unreadCount: 0,
      readInboxMaxMessage: { id: latest.id },
    })
  })

  it('revalidates latest rows for a 100-dialog first screen and bulk-hydrates related data', async () => {
    const { ctx, store } = await createStore()
    const conversations = Array.from({ length: 100 }, (_, index) => ({
      id: `bulk-dialog-${index}`, kind: 'group' as const, title: `Bulk ${index}`,
    }))
    await Promise.all(conversations.map((conversation, index) => store.ingest(session, conversation, {
      id: `bulk-message-${index}`,
      sourceIds: [`bulk-alias-${index}`],
      conversationId: conversation.id,
      senderId: `bulk-sender-${index % 5}`,
      timestamp: index + 1,
      content: { parts: [{ type: 'text', text: `message ${index}` }] },
      reactionContext: {
        available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
        reactions: [{ key: 'like', count: 1 }],
        maxSelected: 1,
      },
    })))
    const get = vi.spyOn(ctx.database, 'get')
    const select = vi.spyOn(ctx.database, 'select')

    const dialogs = await store.listDialogs(session.platformSessionId, { limit: 100 })

    expect(dialogs).toHaveLength(100)
    expect(dialogs[0]).toMatchObject({
      conversation: { id: 'bulk-dialog-99' },
      lastMessage: {
        id: 'bulk-message-99', sourceIds: ['bulk-message-99', 'bulk-alias-99'],
        sender: { id: 'bulk-sender-4' },
        reactionContext: { reactions: [{ key: 'like', count: 1 }] },
      },
    })
    const relatedTables = get.mock.calls.map(([table]) => table).filter((table) =>
      table === 'mtproto_im_message_alias'
      || table === 'mtproto_im_message_reaction'
      || table === 'mtproto_im_user')
    expect(relatedTables).toEqual([
      'mtproto_im_message_alias',
      'mtproto_im_message_reaction',
      'mtproto_im_user',
    ])
    expect(select.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toHaveLength(100)

    get.mockClear()
    const projected = await store.readProjectedByPlatformIds(
      session.platformSessionId,
      conversations.map((conversation, index) => ({
        conversationId: conversation.id,
        platformMessageId: `bulk-message-${index}`,
      })),
    )
    expect(projected).toHaveLength(100)
    expect(projected[0]).toMatchObject({
      source: { sourceIds: [expect.stringMatching(/^bulk-message-/), expect.stringMatching(/^bulk-alias-/)] },
      parts: [{ ordinal: 0 }],
    })
    const projectionTables = get.mock.calls.map(([table]) => table)
    expect(projectionTables.filter((table) => table === 'mtproto_im_conversation')).toHaveLength(1)
    expect(projectionTables.filter((table) => table === 'mtproto_im_message_alias')).toHaveLength(2)
    expect(projectionTables.filter((table) => table === 'mtproto_im_message')).toHaveLength(1)
    expect(projectionTables.filter((table) => table === 'mtproto_im_message_reaction')).toHaveLength(1)
    expect(projectionTables.filter((table) => table === 'mtproto_im_user')).toHaveLength(1)
    expect(projectionTables.filter((table) => table === 'mtproto_tl_message_part')).toHaveLength(1)
    expect(projectionTables.filter((table) => table === 'mtproto_im_media')).toHaveLength(1)
  })

  it('checks many platform message aliases without hydrating their projections', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'existing-aliases', kind: 'group' as const, title: 'Existing aliases' }
    await store.ingestMany(session, conversation, Array.from({ length: 40 }, (_, index) => ({
      id: `message-${index}`,
      sourceIds: [`alias-${index}`],
      conversationId: conversation.id,
      senderId: `sender-${index % 4}`,
      timestamp: index + 1,
      content: { parts: [{ type: 'text' as const, text: `message ${index}` }] },
    })), { allocation: 'history' })
    const get = vi.spyOn(ctx.database, 'get')

    const existing = await store.readExistingPlatformMessageIds(
      session.platformSessionId,
      conversation.id,
      ['missing', ...Array.from({ length: 40 }, (_, index) => `alias-${index}`)],
    )

    expect(existing.sort()).toEqual(Array.from({ length: 40 }, (_, index) => `alias-${index}`).sort())
    expect(get.mock.calls.map(([table]) => table)).toEqual([
      'mtproto_im_conversation',
      'mtproto_im_message_alias',
      'mtproto_im_message',
    ])
  })

  it('persists only reaction definitions that are active on the message', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'reaction-write-amplification', kind: 'group' as const, title: 'Group' }
    const base: IMMessage = {
      id: 'reaction-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{ type: 'text', text: 'hello' }] },
      reactionContext: {
        available: [
          { key: 'like', presentation: { type: 'emoji', emoticon: '👍' } },
          { key: 'fire', presentation: { type: 'emoji', emoticon: '🔥' } },
          { key: 'party', presentation: { type: 'emoji', emoticon: '🎉' } },
        ],
        reactions: [{ key: 'fire', count: 2 }],
        maxSelected: 20,
      },
    }

    await store.ingest(session, conversation, base)
    await expect(ctx.database.get('mtproto_im_message_reaction', {})).resolves.toMatchObject([{
      nativeReactionKey: 'fire', count: 2,
    }])

    await store.ingest(session, conversation, {
      ...base,
      reactionContext: { ...base.reactionContext!, reactions: [] },
    })
    await expect(ctx.database.get('mtproto_im_message_reaction', {})).resolves.toEqual([])
  })

  it('retains persisted definitions when a reaction event arrives before catalog warmup', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'reaction-catalog-race', kind: 'group' as const, title: 'Group' }
    const definition = { key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } }
    const message = {
      id: 'reaction-catalog-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{ type: 'text' as const, text: 'hello' }] },
      reactionContext: { available: [definition], reactions: [{ key: 'like', count: 1 }], maxSelected: 20 },
    }
    await store.ingest(session, conversation, message)

    const result = await store.setReactions(session, conversation, {
      conversationId: conversation.id, messageId: message.id, targetId: message.id,
    }, { available: [], reactions: [{ key: 'like', count: 2 }], maxSelected: 20 })

    expect(result?.message.reactionContext).toMatchObject({
      reactions: [{ key: 'like', count: 2 }],
    })
    await expect(ctx.database.get('mtproto_im_message_reaction', {})).resolves.toMatchObject([{
      nativeReactionKey: 'like', count: 2, definition,
    }])
    await expect(store.readHistory(session.platformSessionId, conversation.id, { limit: 1 })).resolves.toMatchObject([{
      reactionContext: { reactions: [{ key: 'like', count: 2 }] },
    }])
  })

  it('ignores reactions for messages outside the stored history window', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'reaction-history-miss', kind: 'group' as const, title: 'Group' }

    await expect(store.setReactions(session, conversation, {
      conversationId: conversation.id, messageId: 'not-stored', targetId: 'not-stored',
    }, {
      available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
      reactions: [{ key: 'like', count: 1 }],
      maxSelected: 20,
    })).resolves.toBeUndefined()

    await expect(ctx.database.get('mtproto_im_message_reaction', {})).resolves.toEqual([])
    await expect(ctx.database.get('mtproto_im_conversation', {})).resolves.toHaveLength(1)
  })

  it('persists a direct peer before projecting an outgoing first event', async () => {
    const { store } = await createStore()
    const conversation = {
      id: 'direct-peer-without-incoming-sender', kind: 'direct' as const, title: 'Direct peer',
    }

    await store.ingest(session, conversation, {
      id: 'outgoing-first', conversationId: conversation.id, senderId: session.userId,
      sender: { id: session.userId, firstName: 'Self' }, outgoing: true, timestamp: 1,
      content: { parts: [{ type: 'text', text: 'hello first' }] },
    })

    await expect(store.getUser(session.platformId, conversation.id)).resolves.toMatchObject({
      platformUserId: conversation.id,
      firstName: conversation.title,
    })
  })

  it('advances its cache revision only for writes that can change projected history', async () => {
    const { store } = await createStore()
    expect(store.revision).toBe(0)

    await store.listUsers(session.platformId)
    expect(store.revision).toBe(0)

    await store.upsertUser(session, { id: 'revision-user', firstName: 'Revision' })
    expect(store.revision).toBe(0)

    await store.getUser(session.platformId, 'revision-user')
    expect(store.revision).toBe(0)

    await store.upsertConversation(session, { id: 'revision-room', kind: 'group', title: 'Revision' })
    expect(store.revision).toBe(0)

    await store.ingest(
      session,
      { id: 'revision-room', kind: 'group', title: 'Revision' },
      {
        id: 'revision-message', conversationId: 'revision-room', senderId: 'revision-user',
        timestamp: 1, content: { parts: [{ type: 'text', text: 'revision' }] },
      },
    )
    expect(store.revision).toBe(1)

    await store.readProjectedHistory(session.platformSessionId, 'revision-room', { limit: 10 })
    expect(store.revision).toBe(1)
  })

  it('reserves RPC pts without advancing the push sequence', async () => {
    const { store } = await createStore()
    await store.prepareUpdateDelivery('push-1', session.platformSessionId, 2, 1_800_000_000)

    await expect(store.advancePts(session.platformSessionId, 3, 1_800_000_001)).resolves.toMatchObject({
      pts: 6, seq: 1, date: 1_800_000_001,
    })
    await expect(store.advancePts(session.platformSessionId, 0, 1_800_000_002))
      .rejects.toThrow('positive integer')
  })

  it('persists arbitrarily long platform IDs, aliases, ordered content, and media metadata', async () => {
    const { ctx, store } = await createStore()
    const conversationId = `conversation:${'c'.repeat(32_768)}`
    const logicalId = `logical:${'m'.repeat(65_536)}`
    const physicalIds = [`photo:${'p'.repeat(24_000)}`, `file:${'f'.repeat(24_000)}`]
    const conversation: IMConversation = {
      id: conversationId,
      kind: 'channel',
      title: 'Long identifiers',
      parentId: 'category:root',
      spaceId: 'guild:one',
    }
    const message: IMMessage = {
      id: logicalId,
      sourceIds: physicalIds,
      conversationId,
      senderId: `sender:${'s'.repeat(16_000)}`,
      sender: {
        id: `sender:${'s'.repeat(16_000)}`,
        firstName: 'Profile Name',
        username: '1715311957',
        avatar: {
          id: 'avatar:user:sender',
          kind: 'image',
          locator: { avatarUin: '1715311957' },
        },
      },
      senderTitle: 'Group Alias',
      timestamp: 1_800_000_001,
      groupId: `album:${'g'.repeat(16_000)}`,
      content: {
        parts: [
          { type: 'text', text: 'caption' },
          {
            type: 'media',
            media: {
              id: physicalIds[0], kind: 'image', name: 'photo.png', mimeType: 'image/png',
              size: 123, width: 640, height: 480, locator: { token: 'photo-token' },
            },
          },
          {
            type: 'media',
            media: {
              id: physicalIds[1], kind: 'file', name: 'report.bin',
              size: 456, locator: { token: 'file-token' },
            },
          },
        ],
      },
    }

    const first = await store.ingest(session, conversation, message)
    expect(first.created).toBe(true)
    expect(first.message).toMatchObject({
      primaryPlatformMessageId: logicalId,
      text: 'caption',
      content: message.content,
      platformGroupId: message.groupId,
    })
    expect(first.projection).toMatchObject([
      { tlMessageId: 0x40000000, groupedId: null, ordinal: 0 },
      { tlMessageId: 0x40000001, groupedId: null, ordinal: 1 },
    ])

    const [storedConversation] = await ctx.database.get('mtproto_im_conversation', {
      platformSessionId: session.platformSessionId,
    })
    expect(storedConversation).toMatchObject({
      platformConversationId: conversationId,
      kind: 'channel',
      parentPlatformConversationId: 'category:root',
      spacePlatformId: 'guild:one',
    })
    expect(await ctx.database.get('mtproto_im_message_alias', { messageId: first.message.id }))
      .toMatchObject([
        { platformMessageId: logicalId, ordinal: 0 },
        { platformMessageId: physicalIds[0], ordinal: 1 },
        { platformMessageId: physicalIds[1], ordinal: 2 },
      ])
    expect(await ctx.database.get('mtproto_im_media', { messageId: first.message.id }))
      .toMatchObject([
        { ordinal: 0, partIndex: 1, platformMediaId: physicalIds[0], kind: 'image' },
        { ordinal: 1, partIndex: 2, platformMediaId: physicalIds[1], kind: 'file' },
      ])
    const [storedSender] = await ctx.database.get('mtproto_im_user', {
      platformId: session.platformId,
      platformUserId: message.senderId,
    })
    expect(storedSender).toMatchObject({
      id: first.message.senderUserId,
      firstName: 'Profile Name',
      username: '1715311957',
      avatar: { id: 'avatar:user:sender', locator: { avatarUin: '1715311957' } },
    })
    expect((await store.findProjectedByPlatformId(session.platformSessionId, conversationId, physicalIds[1]))?.source.id)
      .toBe(logicalId)
    await expect(store.listConversations(session.platformSessionId)).resolves.toMatchObject([conversation])
    const hydrated = await store.readHistory(session.platformSessionId, conversationId)
    expect(hydrated).toMatchObject([{
      sender: {
        id: message.senderId,
        firstName: 'Profile Name',
        username: '1715311957',
        avatar: { locator: { avatarUin: '1715311957' } },
      },
      senderTitle: 'Group Alias',
      metadata: {},
    }])
    await store.ingest(session, conversation, hydrated[0])
    await expect(store.getUser(session.platformId, message.senderId)).resolves.toMatchObject({
      firstName: 'Profile Name', username: '1715311957',
    })
  })

  it('persists media sizes above the PostgreSQL int4 range without loss', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'large-file-room', kind: 'group', title: 'Large files' }
    const size = 2_773_412_893
    const message: IMMessage = {
      id: 'large-file-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_100,
      content: {
        parts: [{ type: 'media', media: {
          id: 'large-file', kind: 'file', name: '1.44.1整合包.zip', mimeType: 'application/zip',
          size, locator: { token: 'large-file-token' },
        } }],
      },
    }

    const ingested = await store.ingest(session, conversation, message)
    await expect(ctx.database.get('mtproto_im_media', { messageId: ingested.message.id }))
      .resolves.toMatchObject([{ size, platformMediaId: 'large-file' }])
    await expect(store.readHistory(session.platformSessionId, conversation.id))
      .resolves.toMatchObject([{ content: { parts: [{ media: { size } }] } }])
  })

  it('round-trips recorded voice media metadata through persistence', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'voice-room', kind: 'direct', title: 'Voice room' }
    const message: IMMessage = {
      id: 'voice-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{ type: 'media', media: {
        id: 'voice-media', kind: 'file', voice: true, name: 'voice.ogg', mimeType: 'audio/ogg',
        size: 42, duration: 7, locator: { kind: 'voice', fileName: 'voice.ogg' },
      } }] },
    }
    const ingested = await store.ingest(session, conversation, message)
    await expect(ctx.database.get('mtproto_im_media', { messageId: ingested.message.id })).resolves.toMatchObject([{
      platformMediaId: 'voice-media', mimeType: 'audio/ogg', size: 42, duration: 7, voice: true,
    }])
    await expect(store.readHistory(session.platformSessionId, conversation.id)).resolves.toMatchObject([{
      content: { parts: [{ type: 'media', media: { voice: true, size: 42, duration: 7 } }] },
    }])
    await expect(store.getMedia(session.platformSessionId, ingested.projection[0].mediaId!)).resolves.toMatchObject({
      media: { id: 'voice-media', voice: true, mimeType: 'audio/ogg', size: 42, duration: 7 },
      timestamp: 1,
    })
  })

  it('round-trips the recalled message marker in its typed column', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'recalled-room', kind: 'group', title: 'Recalled room' }
    const message: IMMessage = {
      id: 'recalled-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      recalled: true, content: { parts: [{ type: 'text', text: 'gone' }] },
    }
    const ingested = await store.ingest(session, conversation, message)
    const [row] = await ctx.database.get('mtproto_im_message', { id: ingested.message.id })
    expect(row.recalled).toBe(true)
    expect(row.metadata).toEqual({})
    await expect(store.readHistory(session.platformSessionId, conversation.id)).resolves.toMatchObject([{
      id: message.id, recalled: true, metadata: {},
    }])
  })

  it('rehydrates canonical base64 stripped thumbnails before a stored message is ingested again', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'thumbnail-room', kind: 'group', title: 'Thumbnail room' }
    const strippedThumbnail = new Uint8Array([1, 23, 40, 172, 11, 240, 55])
    const message: IMMessage = {
      id: 'thumbnail-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [
        { type: 'media', media: { id: 'photo', kind: 'image', strippedThumbnail } },
        { type: 'text', text: 'caption' },
      ] },
    }

    const ingested = await store.ingest(session, conversation, message)
    const [stored] = await ctx.database.get('mtproto_im_message', { id: ingested.message.id })
    const storedPart = (stored.content as unknown as IMMessage['content']).parts[0]
    if (storedPart?.type !== 'media') throw new Error('stored media missing')
    expect(storedPart.media.strippedThumbnail).toBe(Buffer.from(strippedThumbnail).toString('base64'))

    const [hydrated] = await store.readHistory(session.platformSessionId, conversation.id)
    const hydratedPart = hydrated.content.parts[0]
    if (hydratedPart?.type !== 'media') throw new Error('hydrated media missing')
    expect(hydratedPart.media.strippedThumbnail).toBeInstanceOf(Uint8Array)
    expect(hydratedPart.media.strippedThumbnail).toEqual(strippedThumbnail)
    await expect(store.ingest(session, conversation, hydrated)).resolves.toMatchObject({ changed: false })
  })

  it('uses one auto-increment Telegram user ID across sessions of the same platform entry', async () => {
    const { ctx, store } = await createStore()
    const first = await store.upsertUser(session, { id: 'opaque-alice', firstName: 'opaque-alice' })
    const refreshed = await store.upsertUser({
      ...session, platformSessionId: 'replacement-session',
    }, {
      id: 'opaque-alice', firstName: 'Alice', username: '1715311957',
      avatar: { id: 'avatar:alice', kind: 'image', locator: { avatarUin: '1715311957' } },
      metadata: { qq: '1715311957' },
    })
    const otherPlatform = await store.upsertUser({
      ...session, platformId: 'other-platform', platformSessionId: 'other-session',
    }, { id: 'opaque-alice', firstName: 'Other Alice' })

    expect(first.id).toBe(refreshed.id)
    expect(otherPlatform.id).not.toBe(first.id)
    expect(await store.getUserByTlId(session.platformId, first.id)).toMatchObject({
      platformId: session.platformId,
      platformUserId: 'opaque-alice',
      firstName: 'Alice',
      username: '1715311957',
      avatar: { id: 'avatar:alice', locator: { avatarUin: '1715311957' } },
      metadata: { qq: '1715311957' },
    })
    expect(await ctx.database.get('mtproto_im_user', { platformUserId: 'opaque-alice' }))
      .toHaveLength(2)
  })

  it('merges repeated history and event deliveries through any physical alias', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
    const initial: IMMessage = {
      id: 'album', sourceIds: ['physical-1', 'physical-2'], conversationId: 'room', senderId: 'alice',
      timestamp: 100,
      content: { parts: [
        { type: 'text', text: 'initial' },
        {
          type: 'media',
          media: {
            id: 'physical-1', kind: 'image', mimeType: 'image/png', size: 8,
            locator: { token: 'old' },
          },
        },
      ] },
    }
    const first = await store.ingest(session, conversation, initial)
    const repeated = await store.ingest(session, conversation, {
      ...initial,
      id: 'physical-2',
      sourceIds: ['album', 'physical-1'],
      timestamp: 101,
      content: { parts: [
        { type: 'text', text: 'updated' },
        {
          type: 'media',
          media: {
            id: 'physical-1', kind: 'image', mimeType: 'image/png', size: 68,
            locator: { token: 'current' },
          },
        },
      ] },
    })

    expect(repeated.created).toBe(false)
    expect(repeated.message.id).toBe(first.message.id)
    expect(repeated.message).toMatchObject({ text: 'updated', timestamp: 101 })
    expect(await ctx.database.get('mtproto_im_message', {})).toHaveLength(1)
    expect(await ctx.database.get('mtproto_im_message_alias', {})).toHaveLength(3)
    expect(repeated.projection).toEqual(first.projection)
    expect(await ctx.database.get('mtproto_im_media', { messageId: first.message.id })).toMatchObject([{
      id: first.projection[0].mediaId, size: 68, locator: { token: 'current' },
    }])
  })

  it('switches a projection to upgraded media without invalidating the original media ID', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'animated-room', kind: 'group', title: 'Animated room' }
    const original: IMMessage = {
      id: 'animated-message', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      content: { parts: [{
        type: 'media',
        media: {
          id: 'qq-image:original-v1', kind: 'image', name: 'animation.gif', mimeType: 'image/gif',
          size: 120, width: 64, height: 48, locator: { nativeUrl: 'https://example.test/original' },
        },
      }] },
    }

    const first = await store.ingest(session, conversation, original)
    const originalMediaId = first.projection[0].mediaId!
    const edited = await store.ingest(session, conversation, {
      ...original,
      content: { parts: [{
        type: 'media',
        media: {
          id: 'qq-image:original-v1:webm-v1', kind: 'file', name: 'animation.webm', mimeType: 'video/webm',
          size: 80, width: 64, height: 48, locator: { cachedPath: 'cache/animation.webm' },
        },
      }] },
    })
    const upgradedMediaId = edited.projection[0].mediaId!

    expect(edited.created).toBe(false)
    expect(edited.projection[0].tlMessageId).toBe(first.projection[0].tlMessageId)
    expect(upgradedMediaId).not.toBe(originalMediaId)
    expect(await ctx.database.get('mtproto_im_media', { messageId: first.message.id })).toMatchObject([
      { id: originalMediaId, platformMediaId: 'qq-image:original-v1', mimeType: 'image/gif' },
      { id: upgradedMediaId, platformMediaId: 'qq-image:original-v1:webm-v1', mimeType: 'video/webm' },
    ])
    await expect(store.getMedia(session.platformSessionId, originalMediaId)).resolves.toMatchObject({
      media: { id: 'qq-image:original-v1', mimeType: 'image/gif', locator: { nativeUrl: expect.any(String) } },
    })
    await expect(store.getMedia(session.platformSessionId, upgradedMediaId)).resolves.toMatchObject({
      media: { id: 'qq-image:original-v1:webm-v1', mimeType: 'video/webm', locator: { cachedPath: expect.any(String) } },
    })
    await expect(store.findProjectedByTlId(
      session.platformSessionId, first.projection[0].tlMessageId, conversation.id,
    )).resolves.toMatchObject({
      parts: [{ mediaId: upgradedMediaId }],
      source: { content: { parts: [{ media: { id: 'qq-image:original-v1:webm-v1' } }] } },
    })
  })

  it('allocates consecutive signed-int IDs independently per durable scope', async () => {
    const { store } = await createStore()
    expect(await store.allocateIds('account:one', 3)).toEqual([1, 2, 3])
    expect(await store.allocateIds('channel:one', 2)).toEqual([1, 2])
    expect(await store.allocateIds('account:one', 2)).toEqual([4, 5])
    await expect(store.allocateIds('account:one', 0)).rejects.toThrow('positive integer')
  })

  it('isolates direct, group, and channel message ID scopes', async () => {
    const { store } = await createStore()
    const direct = { id: 'direct', kind: 'direct' as const, title: 'Direct' }
    const group = { id: 'group', kind: 'group' as const, title: 'Group' }
    const channel = { id: 'channel', kind: 'channel' as const, title: 'Channel' }
    const make = (id: string, conversationId: string): IMMessage => ({
      id, conversationId, senderId: 'sender', timestamp: 1,
      content: { parts: [{ type: 'text', text: id }] },
    })
    expect((await store.ingest(session, direct, make('direct-1', 'direct'))).projection[0].tlMessageId).toBe(0x40000000)
    expect((await store.ingest(session, group, make('group-1', 'group'))).projection[0].tlMessageId).toBe(0x40000000)
    expect((await store.ingest(session, channel, make('channel-1', 'channel'))).projection[0].tlMessageId).toBe(0x40000000)
    expect((await store.ingest(session, channel, make('channel-2', 'channel'))).projection[0].tlMessageId).toBe(0x40000001)
  })

  it('uses the timestamp mapping instead of a platform-provided raw Telegram message ID', async () => {
    const { store } = await createStore()
    const group = { id: 'group', kind: 'group' as const, title: 'Group' }
    const source: IMMessage = {
      id: 'opaque-message', conversationId: 'group', senderId: 'sender', timestamp: 1,
      content: { parts: [{ type: 'text', text: 'hello' }] },
    }
    const projected = await store.ingest(session, group, {
      ...source, metadata: { telegramMessageId: 5_850_634 },
    })
    expect(projected.projection[0]).toMatchObject({
      tlMessageId: 0x40000000,
      scope: `channel:${session.platformSessionId}:group`,
    })
  })

  it('persists independent timestamp epochs for account and channel scopes', async () => {
    const { ctx, store } = await createStore()
    const group = { id: 'group-slots', kind: 'group' as const, title: 'Group slots' }
    const direct = { id: 'direct-slots', kind: 'direct' as const, title: 'Direct slots' }
    const make = (id: string, conversationId: string): IMMessage => ({
      id, conversationId, senderId: 'sender', timestamp: 1,
      metadata: { qqMsgSeq: '1000000', telegramMessageId: 1_000_000 },
      content: { parts: [{ type: 'text', text: id }] },
    })

    const groupResult = await store.ingest(session, group, make('group-message', group.id))
    const directResult = await store.ingest(session, direct, make('direct-message', direct.id))

    expect(groupResult.projection[0]).toMatchObject({
      tlMessageId: 0x40000007,
      nativeSequence: 1_000_000,
      scope: `channel:${session.platformSessionId}:${group.id}`,
    })
    expect(directResult.projection[0]).toMatchObject({
      tlMessageId: 0x40000007,
      nativeSequence: 1_000_000,
      scope: `account:${session.platformSessionId}`,
    })
    expect(await ctx.database.get('mtproto_message_id_epoch', {})).toHaveLength(2)
  })

  it('projects a Discord-scale conversation spanning beyond the int32 timestamp window', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'long-lived-discord-guild', kind: 'channel' as const, title: 'Long lived' }
    const make = (id: string, timestamp: number, nativeOrderKey?: string): IMMessage => ({
      id, conversationId: conversation.id, senderId: 'sender', timestamp,
      nativeOrderKey,
      content: { parts: [{ type: 'text', text: id }] },
    })

    const from2021 = await store.ingest(
      session, conversation, make('800000000000000001', 1_611_455_302, '00800000000000000001'),
    )
    const from2026 = await store.ingest(session, conversation, make(
      '1400000000000000001', 1_785_073_377, '01400000000000000001',
    ))

    expect(from2021.projection[0].tlMessageId).toBeGreaterThan(0)
    expect(from2026.projection[0].tlMessageId).toBeGreaterThan(from2021.projection[0].tlMessageId)
    expect(from2026.projection[0].tlMessageId).toBeLessThanOrEqual(0x7fffffff)
    expect(await ctx.database.get('mtproto_tl_message_part', {})).toEqual(expect.arrayContaining([
      expect.objectContaining({ nativeOrderKey: '00800000000000000001' }),
      expect.objectContaining({ nativeOrderKey: '01400000000000000001' }),
    ]))
    expect(await ctx.database.get('mtproto_message_id_epoch', {})).toHaveLength(0)
    await expect(store.readProjectedHistory(session.platformSessionId, conversation.id, { limit: 10 }))
      .resolves.toHaveLength(2)
  })

  it('orders Discord direct messages globally by snowflake instead of adapter timestamps', async () => {
    const { store } = await createStore()
    const newerConversation = { id: 'discord-dm-newer', kind: 'direct' as const, title: 'Newer DM' }
    const olderConversation = { id: 'discord-dm-older', kind: 'direct' as const, title: 'Older DM' }
    const newer = await store.ingest(session, newerConversation, {
      id: '1400000000000000001', conversationId: newerConversation.id, senderId: 'newer',
      timestamp: 1_611_455_302, nativeOrderKey: '01400000000000000001',
      content: { parts: [{ type: 'text', text: 'newer snowflake, older timestamp' }] },
    })
    const older = await store.ingest(session, olderConversation, {
      id: '900000000000000001', conversationId: olderConversation.id, senderId: 'older',
      timestamp: 1_785_073_377, nativeOrderKey: '00900000000000000001',
      content: { parts: [{ type: 'text', text: 'older snowflake, newer timestamp' }] },
    }, { allocation: 'history' })

    expect(older.projection[0].scope).toBe(`account:${session.platformSessionId}`)
    expect(older.projection[0].tlMessageId).toBeLessThan(newer.projection[0].tlMessageId)
  })

  it('serializes first-epoch allocation across store facades sharing one database', async () => {
    const { ctx, store } = await createStore()
    const concurrentStore = new MessageStore(ctx.database)
    const conversation = { id: 'concurrent-epoch', kind: 'channel' as const, title: 'Concurrent epoch' }
    const make = (id: string, timestamp: number): IMMessage => ({
      id, conversationId: conversation.id, senderId: 'sender', timestamp,
      content: { parts: [{ type: 'text', text: id }] },
    })

    const results = await Promise.all([
      store.ingest(session, conversation, make('concurrent-a', 1_785_073_376)),
      concurrentStore.ingest(session, conversation, make('concurrent-b', 1_785_073_377)),
    ])

    expect(await ctx.database.get('mtproto_message_id_epoch', {})).toHaveLength(1)
    expect(new Set(results.map((result) => result.projection[0].tlMessageId))).toHaveLength(2)
    expect(await ctx.database.get('mtproto_tl_message_part', {})).toHaveLength(2)
  })

  it('fills all sixteen slots in a second and probes nearby seconds in both directions', async () => {
    const { store } = await createStore()
    const live = { id: 'slot-live', kind: 'group' as const, title: 'Live slots' }
    const history = { id: 'slot-history', kind: 'group' as const, title: 'History slots' }
    const make = (conversationId: string, index: number): IMMessage => ({
      id: `${conversationId}:${index}`, conversationId, senderId: 'sender', timestamp: 100,
      metadata: { qqMsgSeq: '100' },
      content: { parts: [{ type: 'text', text: String(index) }] },
    })

    const liveIds: number[] = []
    const historyIds: number[] = []
    for (let index = 0; index < 17; index++) {
      liveIds.push((await store.ingest(session, live, make(live.id, index))).projection[0].tlMessageId)
      historyIds.push((await store.ingest(
        session, history, make(history.id, index), { allocation: 'history' },
      )).projection[0].tlMessageId)
    }
    expect(liveIds[0]).toBe(0x40000007)
    expect(historyIds[0]).toBe(0x40000007)
    expect(new Set(liveIds.slice(0, 16))).toEqual(new Set(
      Array.from({ length: 16 }, (_, index) => 0x40000000 + index),
    ))
    expect(new Set(historyIds.slice(0, 16))).toEqual(new Set(
      Array.from({ length: 16 }, (_, index) => 0x40000000 + index),
    ))
    expect(liveIds[16]).toBe(0x40000017)
    expect(historyIds[16]).toBe(0x3ffffff7)
  })

  it('keeps private-chat IDs unique across the whole account when preferred buckets collide', async () => {
    const { store } = await createStore()
    const first = { id: 'direct-one', kind: 'direct' as const, title: 'Direct one' }
    const second = { id: 'direct-two', kind: 'direct' as const, title: 'Direct two' }
    const make = (conversationId: string): IMMessage => ({
      id: `${conversationId}:message`, conversationId, senderId: 'sender', timestamp: 100,
      content: { parts: [{ type: 'text', text: conversationId }] },
    })
    const firstResult = await store.ingest(session, first, make(first.id))
    const secondResult = await store.ingest(session, second, make(second.id))
    const ids = [firstResult, secondResult].map((item) => item.projection[0].tlMessageId)

    expect(new Set(ids).size).toBe(2)
    expect(ids).toEqual([0x40000000, 0x40000001])
    expect(firstResult.projection[0].scope).toBe(`account:${session.platformSessionId}`)
    expect(secondResult.projection[0].scope).toBe(`account:${session.platformSessionId}`)
  })

  it('keeps historical and live QQ messages ordered regardless of ingestion order', async () => {
    const { store } = await createStore()
    const conversation = { id: 'ordered-qq', kind: 'group' as const, title: 'Ordered QQ' }
    const make = (sequence: number): IMMessage => ({
      id: `message-${sequence}`, conversationId: conversation.id, senderId: 'sender', timestamp: sequence,
      metadata: { qqMsgSeq: String(sequence) },
      content: { parts: [{ type: 'text', text: String(sequence) }] },
    })
    const newest = await store.ingest(session, conversation, make(102))
    const oldest = await store.ingest(session, conversation, make(100), { allocation: 'history' })
    const middle = await store.ingest(session, conversation, make(101), { allocation: 'history' })
    expect([oldest, middle, newest].map((item) => item.projection[0].tlMessageId))
      .toEqual([0x3fffffe7, 0x3ffffff7, 0x40000007])
  })

  it('keeps midpoint slots open for same-second native sequences delivered out of order', async () => {
    const { store } = await createStore()
    const conversation = { id: 'same-second-order', kind: 'group' as const, title: 'Same second order' }
    const make = (sequence: number): IMMessage => ({
      id: `same-second-${sequence}`, conversationId: conversation.id, senderId: 'sender', timestamp: 100,
      metadata: { qqMsgSeq: String(sequence) },
      content: { parts: [{ type: 'text', text: String(sequence) }] },
    })

    const lower = await store.ingest(session, conversation, make(100))
    const upper = await store.ingest(session, conversation, make(102))
    const middle = await store.ingest(session, conversation, make(101))
    const ids = [lower, middle, upper].map((item) => item.projection[0].tlMessageId)

    expect(ids).toEqual([0x40000007, 0x40000009, 0x4000000b])
    expect(ids[0]).toBeLessThan(ids[1])
    expect(ids[1]).toBeLessThan(ids[2])
    await expect(store.getOldestTlMessageId(session.platformSessionId, conversation.id))
      .resolves.toBe(lower.projection[0].tlMessageId)
  })

  it('falls back to a nearby free slot when legacy adjacent IDs leave no ordered gap', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'legacy-tight-gap', kind: 'group' as const, title: 'Legacy tight gap' }
    const make = (sequence: number): IMMessage => ({
      id: `legacy-tight-${sequence}`, conversationId: conversation.id, senderId: 'sender', timestamp: 100,
      metadata: { qqMsgSeq: String(sequence) },
      content: { parts: [{ type: 'text', text: String(sequence) }] },
    })
    const lower = await store.ingest(session, conversation, make(100))
    const upper = await store.ingest(session, conversation, make(102))
    await ctx.database.set('mtproto_tl_message_part', { id: lower.projection[0].id }, {
      tlMessageId: 0x40000000,
    })
    await ctx.database.set('mtproto_tl_message_part', { id: upper.projection[0].id }, {
      tlMessageId: 0x40000001,
    })

    const middle = await store.ingest(session, conversation, make(101))

    expect(middle.projection).toMatchObject([{
      tlMessageId: 0x40000008, nativeSequence: 101,
    }])
    expect(await ctx.database.get('mtproto_im_message', { conversationId: middle.message.conversationId }))
      .toHaveLength(3)
  })

  it('uses free slots beside a sequenced message for gray service rows without msgSeq', async () => {
    const { store } = await createStore()
    const conversation = { id: 'gray-slots', kind: 'group' as const, title: 'Gray slots' }
    const sequenced: IMMessage = {
      id: 'content', conversationId: conversation.id, senderId: 'sender', timestamp: 100,
      metadata: { qqMsgSeq: '100' },
      content: { parts: [{ type: 'text', text: 'content' }] },
    }
    expect((await store.ingest(session, conversation, sequenced)).projection[0].tlMessageId).toBe(0x40000007)
    const grayIds: number[] = []
    for (let index = 0; index < 16; index++) {
      grayIds.push((await store.ingest(session, conversation, {
        id: `gray-${index}`, conversationId: conversation.id, senderId: 'system', timestamp: 100,
        content: { serviceAction: { type: 'custom', text: `gray ${index}` }, parts: [] },
      })).projection[0].tlMessageId)
    }
    expect(grayIds).toEqual([
      ...Array.from({ length: 7 }, (_, index) => 0x40000000 + index),
      ...Array.from({ length: 9 }, (_, index) => 0x40000008 + index),
    ])
  })

  it('keeps a published Telegram ID when QQ replaces an optimistic msgSeq with the final sequence', async () => {
    const { store } = await createStore()
    const conversation = { id: 'qq-final-sequence', kind: 'group' as const, title: 'QQ final sequence' }
    const make = (id: string, sequence: number, text: string): IMMessage => ({
      id, conversationId: conversation.id, senderId: 'sender', timestamp: 100,
      metadata: { qqMsgSeq: String(sequence) },
      content: { parts: [{ type: 'text', text }] },
    })

    await store.ingest(session, conversation, make('previous', 100, 'previous'))
    const optimistic = await store.ingest(session, conversation, make('target', 99, 'target'))
    const finalized = await store.ingest(session, conversation, make('target', 101, 'target'))

    expect(finalized.projection[0]).toMatchObject({
      tlMessageId: optimistic.projection[0].tlMessageId,
      nativeSequence: 101,
    })
    await expect(store.findProjectedByNativeSequence(
      session.platformSessionId, conversation.id, 99,
    )).resolves.toBeUndefined()
    await expect(store.findProjectedByNativeSequence(
      session.platformSessionId, conversation.id, 101,
    )).resolves.toMatchObject({ source: { id: 'target' } })
  })

  it('prefers an ordinary QQ message over a later gray tip that reuses its msgSeq', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'qq-gray-tip-reply', kind: 'group' as const, title: 'QQ gray-tip reply' }
    const target: IMMessage = {
      id: 'content-490124', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const grayTip: IMMessage = {
      id: 'gray-tip-490124', conversationId: conversation.id, senderId: 'system', timestamp: 104,
      metadata: { qqMsgSeq: '490124' },
      content: {
        parts: [],
        serviceAction: { type: 'custom', text: 'Alice poked Bob' },
      },
    }
    const reply: IMMessage = {
      id: 'reply-490125', conversationId: conversation.id, senderId: 'bob', timestamp: 105,
      metadata: { qqMsgSeq: '490125', qqReplyToMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const grayTipResult = await store.ingest(session, conversation, grayTip)
    await store.ingest(session, conversation, reply)

    await expect(store.findProjectedByNativeSequence(
      session.platformSessionId, conversation.id, 490124,
    )).resolves.toMatchObject({
      source: { id: target.id, content: { parts: [{ text: 'reply target' }] } },
      parts: [{ tlMessageId: targetResult.projection[0].tlMessageId }],
    })
    await expect(store.findReplyTarget(session.platformSessionId, reply)).resolves.toMatchObject({
      source: { id: target.id },
      parts: [{ tlMessageId: targetResult.projection[0].tlMessageId }],
    })
    expect(grayTipResult.projection[0].tlMessageId).not.toBe(targetResult.projection[0].tlMessageId)

    await ctx.database.set('mtproto_im_message', { id: targetResult.message.id }, { deleted: true })
    await expect(store.findProjectedByNativeSequence(
      session.platformSessionId, conversation.id, 490124,
    )).resolves.toMatchObject({
      source: { id: grayTip.id, content: { serviceAction: { type: 'custom' } } },
      parts: [{ tlMessageId: grayTipResult.projection[0].tlMessageId }],
    })
  })

  it('resolves an exact gray-tip reply target to the content message that owns the QQ sequence', async () => {
    const { store } = await createStore()
    const conversation = { id: 'qq-sidecar-exact-reply', kind: 'group' as const, title: 'QQ sidecar reply' }
    const target: IMMessage = {
      id: 'content-46513', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '46513' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const grayTip: IMMessage = {
      id: 'poke-46513', conversationId: conversation.id, senderId: 'system', timestamp: 104,
      metadata: { qqMsgSeq: '46513' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const reply: IMMessage = {
      id: 'reply-46514', conversationId: conversation.id, senderId: 'bob', timestamp: 105,
      replyToId: grayTip.id,
      metadata: { qqMsgSeq: '46514', qqReplyToMsgSeq: '46513' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const grayTipResult = await store.ingest(session, conversation, grayTip)
    const replyResult = await store.ingest(session, conversation, reply)

    await expect(store.findReplyTarget(session.platformSessionId, reply)).resolves.toMatchObject({
      source: { id: target.id },
      parts: [{ tlMessageId: targetResult.projection[0].tlMessageId }],
    })
    // QQ still names the sidecar in the reply element, so the redirect happens
    // at resolution time and the stored row keeps QQ's own value.
    expect(replyResult.message.replyToId).toBe(grayTip.id)
    expect(grayTipResult.projection[0].tlMessageId).not.toBe(targetResult.projection[0].tlMessageId)
  })

  it('keeps a service notice that owns its QQ sequence as the reply target', async () => {
    const { store } = await createStore()
    const conversation = { id: 'qq-own-sequence-reply', kind: 'group' as const, title: 'QQ own sequence' }
    const notice: IMMessage = {
      id: 'notice-46516', conversationId: conversation.id, senderId: 'system', timestamp: 100,
      metadata: { qqMsgSeq: '46516' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Group announcement updated' } },
    }
    const reply: IMMessage = {
      id: 'reply-46517', conversationId: conversation.id, senderId: 'bob', timestamp: 101,
      replyToId: notice.id,
      metadata: { qqMsgSeq: '46517', qqReplyToMsgSeq: '46516' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const noticeResult = await store.ingest(session, conversation, notice)
    await store.ingest(session, conversation, reply)

    await expect(store.findReplyTarget(session.platformSessionId, reply)).resolves.toMatchObject({
      source: { id: notice.id },
      parts: [{ tlMessageId: noticeResult.projection[0].tlMessageId }],
    })
  })

  it('falls back to the gray tip when the content message sharing its sequence is gone', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'qq-sidecar-deleted-target', kind: 'group' as const, title: 'QQ deleted target' }
    const target: IMMessage = {
      id: 'content-46518', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '46518' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const grayTip: IMMessage = {
      id: 'poke-46518', conversationId: conversation.id, senderId: 'system', timestamp: 101,
      metadata: { qqMsgSeq: '46518' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const reply: IMMessage = {
      id: 'reply-46519', conversationId: conversation.id, senderId: 'bob', timestamp: 102,
      replyToId: grayTip.id,
      metadata: { qqMsgSeq: '46519', qqReplyToMsgSeq: '46518' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const targetResult = await store.ingest(session, conversation, target)
    const grayTipResult = await store.ingest(session, conversation, grayTip)
    await store.ingest(session, conversation, reply)
    await ctx.database.set('mtproto_im_message', { id: targetResult.message.id }, { deleted: true })

    await expect(store.findReplyTarget(session.platformSessionId, reply)).resolves.toMatchObject({
      source: { id: grayTip.id },
      parts: [{ tlMessageId: grayTipResult.projection[0].tlMessageId }],
    })
  })

  it('prefers an exact platform reply msgId over conflicting QQ sequence metadata', async () => {
    const { store } = await createStore()
    const conversation = { id: 'qq-exact-reply', kind: 'group' as const, title: 'QQ exact reply' }
    const sequenceTarget: IMMessage = {
      id: 'sequence-target', conversationId: conversation.id, senderId: 'alice', timestamp: 100,
      metadata: { qqMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'sequence target' }] },
    }
    const exactTarget: IMMessage = {
      id: 'exact-msg-id-target', conversationId: conversation.id, senderId: 'alice', timestamp: 101,
      metadata: { qqMsgSeq: '490123' },
      content: { parts: [{ type: 'text', text: 'exact target' }] },
    }
    const reply: IMMessage = {
      id: 'reply', conversationId: conversation.id, senderId: 'bob', timestamp: 102,
      replyToId: exactTarget.id,
      metadata: { qqMsgSeq: '490125', qqReplyToMsgSeq: '490124' },
      content: { parts: [{ type: 'text', text: 'reply' }] },
    }
    const sequenceResult = await store.ingest(session, conversation, sequenceTarget)
    const exactResult = await store.ingest(session, conversation, exactTarget)
    await store.ingest(session, conversation, reply)

    const resolved = await store.findReplyTarget(session.platformSessionId, reply)

    expect(resolved).toMatchObject({
      source: { id: exactTarget.id },
      parts: [{ tlMessageId: exactResult.projection[0].tlMessageId }],
    })
    expect(resolved?.parts[0].tlMessageId).not.toBe(sequenceResult.projection[0].tlMessageId)
  })


  it('keeps duplicate platform-provided group IDs addressable with a synthetic fallback', async () => {
    const { store } = await createStore()
    const group = { id: 'group', kind: 'group' as const, title: 'Group' }
    const make = (id: string): IMMessage => ({
      id, conversationId: 'group', senderId: 'sender', timestamp: 1,
      metadata: { telegramMessageId: 5_850_634 },
      content: { parts: [{ type: 'text', text: id }] },
    })

    const first = await store.ingest(session, group, make('content-message'), { allocation: 'history' })
    const duplicate = await store.ingest(session, group, make('duplicate-event'), { allocation: 'history' })
    expect(first.projection[0].tlMessageId).toBe(0x40000000)
    expect(duplicate.projection[0].tlMessageId).toBe(0x40000001)
    await expect(store.readProjectedHistory(session.platformSessionId, 'group', { limit: 10 }))
      .resolves.toHaveLength(2)
  })

  it('disambiguates equal direct and group IDs by conversation kind', async () => {
    const { store } = await createStore()
    const direct = { id: 'direct', kind: 'direct' as const, title: 'Direct' }
    const group = { id: 'group', kind: 'group' as const, title: 'Group' }
    const make = (id: string, conversationId: string): IMMessage => ({
      id, conversationId, senderId: 'sender', timestamp: 1,
      content: { parts: [{ type: 'text', text: id }] },
    })
    const directResult = await store.ingest(session, direct, make('direct-message', 'direct'))
    await store.ingest(session, group, {
      ...make('group-message', 'group'), metadata: { telegramMessageId: directResult.projection[0].tlMessageId },
    })

    await expect(store.findProjectedByTlId(
      session.platformSessionId, directResult.projection[0].tlMessageId, undefined, 'direct',
    )).resolves.toMatchObject({ source: { id: 'direct-message' } })
    await expect(store.findProjectedByTlId(
      session.platformSessionId, directResult.projection[0].tlMessageId, undefined, 'group',
    )).resolves.toMatchObject({ source: { id: 'group-message' } })
  })

  it('allocates backward history IDs and returns bounded database pages', async () => {
    const { store } = await createStore()
    const conversation = { id: 'paged', kind: 'direct' as const, title: 'Paged' }
    const make = (id: string, timestamp: number): IMMessage => ({
      id, conversationId: conversation.id, senderId: 'sender', timestamp,
      content: { parts: [{ type: 'text', text: id }] },
    })
    const live = await store.ingest(session, conversation, make('latest', 100))
    const older = await store.ingest(session, conversation, make('older', 90), { allocation: 'history' })
    const oldest = await store.ingest(session, conversation, make('oldest', 80), { allocation: 'history' })
    expect([live, older, oldest].map((item) => item.projection[0].tlMessageId))
      .toEqual([0x40000000, 0x3fffff60, 0x3ffffec0])
    expect((await store.readProjectedHistory(session.platformSessionId, conversation.id, { limit: 2 }))
      .map((item) => item.source.id)).toEqual(['latest', 'older'])
    expect((await store.readProjectedHistory(session.platformSessionId, conversation.id, {
      limit: 2, beforeTimestamp: 90,
    })).map((item) => item.source.id)).toEqual(['oldest'])
    expect((await store.readProjectedHistory(session.platformSessionId, conversation.id, {
      limit: 2, minTimestamp: 90, order: 'asc',
    })).map((item) => item.source.id)).toEqual(['older', 'latest'])
    expect((await store.readProjectedHistory(session.platformSessionId, conversation.id, {
      limit: 2, beforeTimestamp: 95, minTimestamp: 85, maxTimestamp: 100,
    })).map((item) => item.source.id)).toEqual(['older'])
  })

  it('ingests a history page as one ordered batch', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'batch', kind: 'direct' as const, title: 'Batch' }
    const messages = Array.from({ length: 50 }, (_, index): IMMessage => ({
      id: `message-${index}`,
      conversationId: conversation.id,
      senderId: 'sender',
      ...(index === 0 ? { sender: { id: 'sender', firstName: 'Batch Sender', username: 'batch-sender' } } : {}),
      timestamp: 100 - index,
      content: { parts: [{ type: 'text', text: `message ${index}` }] },
    }))

    const results = await store.ingestMany(session, conversation, messages, { allocation: 'history' })

    expect(results).toHaveLength(50)
    expect(await ctx.database.get('mtproto_im_conversation', {})).toHaveLength(1)
    expect(await ctx.database.get('mtproto_im_message', {})).toHaveLength(50)
    await expect(store.getUser(session.platformId, 'sender')).resolves.toMatchObject({
      firstName: 'Batch Sender', username: 'batch-sender',
    })
    const get = vi.spyOn(ctx.database, 'get')
    const select = vi.spyOn(ctx.database, 'select')
    expect((await store.readProjectedHistory(session.platformSessionId, conversation.id, { limit: 50 }))
      .map((message) => message.source.id)).toEqual(messages.map((message) => message.id))
    // One message-page query plus six fixed relation queries. This must not
    // grow with the fifty messages in the page.
    expect(select).toHaveBeenCalledTimes(7)
    expect(get).toHaveBeenCalledTimes(6)
    expect(get.mock.calls.slice(1).map(([table]) => table)).toEqual([
      'mtproto_im_message_alias',
      'mtproto_im_message_reaction',
      'mtproto_im_user',
      'mtproto_tl_message_part',
      'mtproto_im_media',
    ])
    get.mockRestore()
    select.mockRestore()
    expect((await store.readHistory(session.platformSessionId, conversation.id, { limit: 50 }))
      .map((message) => message.id)).toEqual(messages.map((message) => message.id))
  })

  it('prefetches an unchanged history page with a constant number of database calls', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'warm-batch', kind: 'group' as const, title: 'Warm batch' }
    const messages = Array.from({ length: 50 }, (_, index): IMMessage => ({
      id: `warm-${index}`,
      conversationId: conversation.id,
      senderId: `sender-${index % 4}`,
      timestamp: 1_000 - index,
      content: { parts: [{ type: 'text', text: `warm message ${index}` }] },
    }))
    await store.ingestMany(session, conversation, messages, { allocation: 'history' })
    const get = vi.spyOn(ctx.database, 'get')
    const upsert = vi.spyOn(ctx.database, 'upsert')
    const set = vi.spyOn(ctx.database, 'set')

    const repeated = await store.ingestMany(session, conversation, messages, { allocation: 'history' })

    expect(repeated).toHaveLength(50)
    expect(repeated.every((result) => !result.created && !result.changed)).toBe(true)
    expect(get.mock.calls.map(([table]) => table)).toEqual([
      'mtproto_im_user',
      'mtproto_im_conversation',
      'mtproto_im_message_alias',
      'mtproto_im_message',
      'mtproto_tl_message_part',
    ])
    expect(get).toHaveBeenCalledTimes(5)
    expect(upsert).toHaveBeenCalledTimes(0)
    expect(set).toHaveBeenCalledTimes(0)
  })

  it('re-ingests jsonb-reordered payloads without rewriting rows or projections', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'jsonb-order', kind: 'group' as const, title: 'Jsonb order' }
    const messages = Array.from({ length: 3 }, (_, index): IMMessage => ({
      id: `jsonb-${index}`,
      conversationId: conversation.id,
      senderId: 'alice',
      timestamp: 10 + index,
      content: {
        parts: [{
          type: 'text',
          text: `hello ${index}`,
          entities: [{ type: 'mention', offset: 0, length: 5, userId: 'self' }],
        }],
      },
      metadata: { qqMsgSeq: String(10 + index) },
    }))
    await store.ingestMany(session, conversation, messages, { allocation: 'history' })
    const upsert = vi.spyOn(ctx.database, 'upsert')
    const set = vi.spyOn(ctx.database, 'set')

    // PostgreSQL returns jsonb keys ordered by length and then bytewise, so the
    // page read back from the durable column is the same payload with a
    // different key order.
    const repeated = await store.ingestMany(session, conversation, messages.map(reorderJsonKeys), {
      allocation: 'history',
    })

    expect(repeated).toHaveLength(messages.length)
    expect(repeated.every((result) => !result.created && !result.changed)).toBe(true)
    expect(upsert.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    expect(set.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    expect(set.mock.calls.filter(([table]) => table === 'mtproto_im_media')).toEqual([])
    expect(await ctx.database.get('mtproto_tl_message_part', {})).toHaveLength(messages.length)
  })

  it('keeps store-owned reactionMaxSelected across a re-ingest of the same message', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'durable-metadata', kind: 'group' as const, title: 'Durable metadata' }
    const message: IMMessage = {
      id: 'durable-1',
      conversationId: conversation.id,
      senderId: 'alice',
      timestamp: 10,
      content: { parts: [{ type: 'text', text: 'hello' }] },
      metadata: { qqMsgSeq: '10' },
    }
    const [first] = await store.ingestMany(session, conversation, [message], { allocation: 'history' })
    await ctx.database.set('mtproto_im_message', { id: first.message.id }, {
      reactionMaxSelected: 20,
    })
    const upsert = vi.spyOn(ctx.database, 'upsert')
    const set = vi.spyOn(ctx.database, 'set')

    const [repeated] = await store.ingestMany(session, conversation, [message], { allocation: 'history' })

    expect(repeated).toMatchObject({ created: false, changed: false })
    expect(upsert.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    expect(set.mock.calls.filter(([table]) => table === 'mtproto_im_message')).toEqual([])
    const [row] = await ctx.database.get('mtproto_im_message', { id: first.message.id })
    expect(row.reactionMaxSelected).toBe(20)
    expect(row.metadata).toEqual({ qqMsgSeq: '10' })
  })

  it('still rewrites a message whose platform metadata changed', async () => {
    const { ctx, store } = await createStore()
    const conversation = { id: 'platform-change', kind: 'group' as const, title: 'Platform change' }
    const message: IMMessage = {
      id: 'change-1',
      conversationId: conversation.id,
      senderId: 'alice',
      timestamp: 10,
      content: { parts: [{ type: 'text', text: 'hello' }] },
      metadata: { qqMsgSeq: '10' },
    }
    await store.ingestMany(session, conversation, [message], { allocation: 'history' })

    const [changed] = await store.ingestMany(session, conversation, [{
      ...message, metadata: { qqMsgSeq: '11' },
    }], { allocation: 'history' })

    expect(changed).toMatchObject({ created: false, changed: true })
    const [row] = await ctx.database.get('mtproto_im_message', { primaryPlatformMessageId: message.id })
    expect(row.metadata).toMatchObject({ qqMsgSeq: '11' })
  })

  it('serializes concurrent allocations without duplicate IDs', async () => {
    const { store } = await createStore()
    const pages = await Promise.all(Array.from({ length: 12 }, () => store.allocateIds('concurrent', 2)))
    const ids = pages.flat().sort((left, right) => left - right)
    expect(ids).toEqual(Array.from({ length: 24 }, (_, index) => index + 1))
  })

  it('allocates independent outbox rows while deduplicating by event key', async () => {
    const { store, updateStore } = await createStore()
    const first = await store.prepareUpdateDelivery('event:first', session.platformSessionId, 1, 100)
    const second = await store.prepareUpdateDelivery('event:second', session.platformSessionId, 2, 101)
    const repeated = await store.prepareUpdateDelivery('event:first', session.platformSessionId, 1, 100)

    expect(first).toMatchObject({ messageId: 1, eventKey: 'event:first', pts: 2, seq: 1 })
    expect(second).toMatchObject({ messageId: 2, eventKey: 'event:second', pts: 4, seq: 2 })
    expect(repeated).toEqual(first)
    expect(await updateStore.getAfter(session.platformSessionId, ACCOUNT_UPDATE_SCOPE, 1, 100)).toEqual([first, second])
  })

  it('persists and hydrates content.serviceAction', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'direct', kind: 'direct', title: 'Direct' }
    const message: IMMessage = {
      id: 'service', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { serviceAction: { type: 'custom', text: 'Alice sent a message' }, parts: [] },
      metadata: { source: 'qq' },
    }

    const result = await store.ingest(session, conversation, message)
    expect(result.projection).toHaveLength(1)
    const [stored] = await ctx.database.get('mtproto_im_message', { id: result.message.id })
    expect(stored).toMatchObject({ content: message.content, metadata: { source: 'qq' } })
    const [hydrated] = await store.readHistory(session.platformSessionId, conversation.id)
    expect(hydrated).toMatchObject({ id: message.id, content: message.content, metadata: { source: 'qq' } })
  })

  it('rehydrates canonical base64 sticker outlines for Layer 228 dialog serialization', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'stickers', kind: 'group', title: 'Stickers' }
    const outline = new Uint8Array([4, 255, 17, 128, 0, 63])
    const message: IMMessage = {
      id: 'sticker-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      content: { parts: [{ type: 'sticker', sticker: {
        providerId: 'qqnt:stickers', stickerId: 'favorite:legacy',
        format: 'static', mimeType: 'image/webp', width: 64, height: 64, size: 321, outline,
      } }] },
    }
    const ingested = await store.ingest(session, conversation, message)
    const [stored] = await ctx.database.get('mtproto_im_message', { id: ingested.message.id })
    const storedContent = stored.content as unknown as IMMessage['content']
    const storedPart = storedContent.parts[0]
    if (storedPart?.type !== 'sticker') throw new Error('stored sticker missing')
    expect(storedPart.sticker.outline).toBe(Buffer.from(outline).toString('base64'))

    const [hydrated] = await store.readHistory(session.platformSessionId, conversation.id)
    const hydratedPart = hydrated.content.parts[0]
    if (hydratedPart?.type !== 'sticker') throw new Error('hydrated sticker missing')
    expect(hydratedPart.sticker.outline).toBeInstanceOf(Uint8Array)
    expect(hydratedPart.sticker.outline).toEqual(outline)

    const media: tl.RawMessageMediaDocument = {
      _: 'messageMediaDocument', document: {
        _: 'document', id: Long.ONE, accessHash: Long.ONE, fileReference: new Uint8Array(),
        date: 1, mimeType: 'image/webp', size: 321,
        thumbs: [{ _: 'photoPathSize', type: 'j', bytes: hydratedPart.sticker.outline! }],
        dcId: 1, attributes: [{ _: 'documentAttributeFilename', fileName: 'sticker.webp' }],
      },
    }
    const dialogs: tl.messages.RawDialogsSlice = {
      _: 'messages.dialogsSlice', count: 1,
      dialogs: [],
      messages: [{
        _: 'message', id: 1, peerId: { _: 'peerChannel', channelId: 1 },
        date: 1, message: '', media,
      }],
      chats: [], users: [],
    }
    const writerMap = getApiLayerWriterMap(__tlWriterMap, 228)
    expect(TlSerializationCounter.countNeededBytes(writerMap, dialogs)).toBeGreaterThan(0)
    expect(() => TlBinaryWriter.serializeObject(writerMap, dialogs)).not.toThrow()
  })

  it('rejects mismatched conversation payloads without writing partial rows', async () => {
    const { ctx, store } = await createStore()
    await expect(store.ingest(session, { id: 'one', kind: 'direct', title: 'One' }, {
      id: 'message', conversationId: 'two', senderId: 'sender', timestamp: 1,
      content: { parts: [{ type: 'text', text: 'invalid' }] },
    })).rejects.toThrow('does not match')
    expect(await ctx.database.get('mtproto_im_conversation', {})).toEqual([])
    expect(await ctx.database.get('mtproto_im_message', {})).toEqual([])
  })

  it('increments unreadCount for live incoming messages and advances readInboxMaxMessageId + mentions on markRead', async () => {
    const { store } = await createStore()
    const conversation: IMConversation = { id: 'group-read-state', kind: 'group', title: 'Read State' }

    const first = await store.ingest(session, conversation, {
      id: 'm1', conversationId: conversation.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: '@self one', entities: [{ type: 'mention', offset: 0, length: 5, userId: session.userId }] }] },
    }, { incrementUnread: true })
    // Outgoing, duplicate, and service messages do not increment unreadCount.
    await store.ingest(session, conversation, {
      id: 'm1', conversationId: conversation.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: '@self one', entities: [{ type: 'mention', offset: 0, length: 5, userId: session.userId }] }] },
    }, { incrementUnread: true })
    await store.ingest(session, conversation, {
      id: 'm2', conversationId: conversation.id, senderId: session.userId, outgoing: true, timestamp: 11,
      content: { parts: [{ type: 'text', text: 'own' }] },
    }, { incrementUnread: true })
    await store.ingest(session, conversation, {
      id: 'm3', conversationId: conversation.id, senderId: 'bob', timestamp: 12,
      content: { parts: [], serviceAction: { type: 'custom', text: 'joined' } },
    }, { incrementUnread: true })
    const fourth = await store.ingest(session, conversation, {
      id: 'm4', conversationId: conversation.id, senderId: 'bob', timestamp: 13,
      content: { parts: [{ type: 'text', text: '@all two', entities: [{ type: 'mention-all', offset: 0, length: 4 }] }] },
    }, { incrementUnread: true })

    await store.setMessageMentioned(session.platformSessionId, conversation.id, first.projection[0].tlMessageId, true, true)
    await store.setMessageMentioned(session.platformSessionId, conversation.id, fourth.projection[0].tlMessageId, true, true)
    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]?.unreadCount).toBe(2)

    // Plain Telegram readHistory advances readInboxMaxMessageId without clearing mentions.
    const partial = await store.markRead(session, conversation.id, 'm1')
    expect(partial).toMatchObject({ unreadCount: 1 })
    expect(partial?.clearedMentionTlIds).toBeUndefined()
    expect(await store.countUnreadMentions(session.platformSessionId, conversation.id)).toBe(2)
    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]).toMatchObject({
      unreadCount: 1,
      readInboxMaxMessage: { id: 'm1' },
    })

    // Upstream read with clearMentions clears mentions <= boundary and advances boundary to m4.
    const cleared = await store.markRead(session, conversation.id, 'm4', { clearMentions: true })
    expect(cleared).toMatchObject({
      unreadCount: 0,
      clearedMentionTlIds: [first.projection[0].tlMessageId, fourth.projection[0].tlMessageId],
    })
    expect(await store.countUnreadMentions(session.platformSessionId, conversation.id)).toBe(0)
    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]).toMatchObject({
      unreadCount: 0,
      readInboxMaxMessage: { id: 'm4' },
    })

    // Reading an older message does not regress readInboxMaxMessageId.
    await store.markRead(session, conversation.id, 'm1')
    expect((await store.readDialogs(session.platformSessionId, [conversation.id]))[0]?.readInboxMaxMessage?.id).toBe('m4')
  })

  it('hydrates markRead inside the transaction handle without touching the outer database', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'tx-read', kind: 'direct', title: 'Tx Read' }
    await store.ingest(session, conversation, {
      id: 'm1', conversationId: conversation.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: 'hello' }] },
    })
    const outerGets: string[] = []
    const txGets: string[] = []
    const wrap = (db: Database, log: string[], interceptTx: boolean): Database => new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        if (prop === 'get') return (table: string, ...args: unknown[]) => { log.push(table); return value.call(target, table, ...args) }
        if (interceptTx && prop === 'withTransaction') {
          return (cb: (tx: Database) => Promise<unknown>) => value.call(target, (tx: Database) => cb(wrap(tx, txGets, false)))
        }
        return value.bind(target)
      },
    })
    const trackedStore = new MessageStore(wrap(ctx.database, outerGets, true))

    const result = await trackedStore.markRead(session, conversation.id, 'm1')
    expect(result?.message.id).toBe('m1')
    expect(outerGets).toEqual([])
    expect(txGets).toContain('mtproto_im_message_alias')
    expect(txGets).toContain('mtproto_im_user')
  })

  it('caches searches, invalidates on write/delete, and preserves 1:1 indices on duplicate searchPartIndexMany masks', async () => {
    const { store } = await createStore()
    const conversation: IMConversation = { id: 'search-cache', kind: 'direct', title: 'Search Cache' }
    await store.ingestMany(session, conversation, [
      { id: 's1', conversationId: conversation.id, senderId: 'alice', timestamp: 10, content: { parts: [{ type: 'media', media: { id: 'p1', kind: 'image', mimeType: 'image/png', locator: { id: 'p1' } } }] } },
      { id: 's2', conversationId: conversation.id, senderId: 'alice', timestamp: 20, content: { parts: [{ type: 'media', media: { id: 'v1', kind: 'file', mimeType: 'video/mp4', locator: { id: 'v1' } } }] } },
      { id: 's3', conversationId: conversation.id, senderId: 'alice', timestamp: 30, content: { parts: [{ type: 'text', text: 'hello relay' }] } },
    ], { allocation: 'history' })
    const q = { platformConversationIds: [conversation.id], terms: [] as string[] }
    const [photos, videos, photosDup, all, allDup] = await store.searchPartIndexMany(session.platformSessionId, q, [1, 2, 1, 0, 0])
    expect([photos.length, videos.length, all.length]).toEqual([1, 1, 3])
    expect(photosDup).toEqual(photos)
    expect(allDup).toEqual(all)
    expect(await store.countSearchPartsMany(session.platformSessionId, q, [1, 2, 1, 0])).toEqual([1, 1, 1, 3])
    expect((await store.searchMessages(session.platformSessionId, { ...q, terms: ['relay'], limit: 10 })).messages).toHaveLength(1)
    expect(await store.countSearchMessages(session.platformSessionId, { ...q, terms: ['relay'] })).toBe(1)

    await store.ingest(session, conversation, {
      id: 's4', conversationId: conversation.id, senderId: 'alice', timestamp: 40, content: { parts: [{ type: 'text', text: 'relay 2' }] },
    })
    expect(await store.countSearchMessages(session.platformSessionId, { ...q, terms: ['relay'] })).toBe(2)
    await store.deleteMessages(session, conversation, ['s3'])
    expect(await store.countSearchMessages(session.platformSessionId, { ...q, terms: ['relay'] })).toBe(1)
  })

  it('sanitizes NUL and lone surrogates on ingress while preserving entity offsets and valid emoji', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'san', kind: 'group', title: 'Gr\uD800oup\u0000' }
    const text = '@u\u0000 hi\uDC00😀'
    await store.ingest(session, conversation, {
      id: 'san-1',
      conversationId: conversation.id,
      senderId: 'u',
      sender: { id: 'u', firstName: 'A\u0000B😀', username: 'u\uD800name' },
      senderTitle: 'T\u00001',
      timestamp: 10,
      content: { parts: [{ type: 'text', text, entities: [{ type: 'mention', offset: 0, length: 2, userId: 'u' }] }] },
      metadata: { note: 'x\u0000y' },
    })
    const [convRow] = await ctx.database.get('mtproto_im_conversation', { platformConversationId: 'san' })
    const [userRow] = await ctx.database.get('mtproto_im_user', { platformUserId: 'u' })
    const [msgRow] = await ctx.database.get('mtproto_im_message', { primaryPlatformMessageId: 'san-1' })
    expect(convRow.title).toBe('Gr.oup.')
    expect(userRow).toMatchObject({ firstName: 'A.B😀', username: 'u.name' })
    expect(msgRow.text).toBe('@u. hi.😀')
    expect(msgRow.text).toHaveLength(text.length)
    expect(msgRow.senderTitle).toBe('T.1')
    expect(msgRow.metadata).toEqual({ note: 'x.y' })
    const part = (msgRow.content as unknown as IMMessage['content']).parts[0]
    expect(part?.type === 'text' ? part.text.slice(0, part.entities![0]!.length) : '').toBe('@u')

    await store.ingestRequest(session, {
      id: 'req-1', kind: 'friend', state: 'pending',
      requester: { id: 'r', firstName: 'F\u0000' }, message: 'hi\uD800', createdAt: 100,
    })
    const [reqRow] = await ctx.database.get('mtproto_im_request', { platformRequestId: 'req-1' })
    expect(reqRow.request).toMatchObject({ requester: { firstName: 'F.' }, message: 'hi.' })
  })

  it('does not globally serialize concurrent writes on PostgreSQL drivers', async () => {
    const bothEntered = Promise.withResolvers<void>()
    let active = 0
    const pgDriver = { constructor: { name: 'postgres' }, postgres: { unsafe: async () => [] } }
    const fakeDb = {
      getDriver: () => pgDriver,
      withTransaction: async <T>(fn: (db: unknown) => Promise<T>) => {
        active++
        if (active === 2) bothEntered.resolve()
        await bothEntered.promise
        return fn({ get: async () => [], upsert: async () => {} })
      },
    } as unknown as Database
    const store = new MessageStore(fakeDb)
    const [first, second] = await Promise.all([store.allocateIds('a', 1), store.allocateIds('b', 1)])
    expect(first).toEqual([1])
    expect(second).toEqual([1])
  })

  it('serializes update-state allocation across concurrent PostgreSQL publishes', async () => {
    // PostgreSQL 的 READ COMMITTED 事务不会给 `mtproto_update_state` 行加锁：
    // 两条并发的 prepareUpdateDelivery 都读到同一份 pts/seq，各自写回同一份快照，
    // 结果两份 delivery 拿到相同的 seq（同 scope 时连 pts 也相同），客户端按 seq/pts 去重
    // 只应用其中一条，另一条消息永久丢失（直到点开会话重新拉历史）。
    const states = new Map<string, Record<string, unknown>>()
    const pgDriver = { constructor: { name: 'postgres' } }
    const tx = {
      get: async (table: string, query: Record<string, unknown>) => {
        const key = table === 'mtproto_update_state'
          ? String(query.platformSessionId)
          : `${table}:${String(query.id ?? query.platformSessionId)}`
        const snapshot = states.get(key)
        // 模拟 SELECT 与 ON CONFLICT 更新之间的真实数据库往返延迟。
        await new Promise((resolve) => setTimeout(resolve, 20))
        return snapshot ? [{ ...snapshot }] : []
      },
      upsert: async (table: string, rows: Array<Record<string, unknown>>) => {
        for (const row of rows) {
          const key = table === 'mtproto_update_state'
            ? String(row.platformSessionId)
            : `${table}:${String(row.id)}`
          states.set(key, { ...row })
        }
      },
    }
    const fakeDb = {
      getDriver: () => pgDriver,
      withTransaction: async <T>(fn: (db: unknown) => Promise<T>) => fn(tx),
    } as unknown as Database
    const store = new MessageStore(fakeDb, undefined, new MemoryUpdateStoreBackend())

    const channelId = 4_242
    const [channelDelivery, accountDelivery] = await Promise.all([
      // 入站群消息：频道 scope，推进频道 pts 与账号 seq。
      store.prepareUpdateDelivery('sid:message:m1', 'sid', 1, 100, channelId),
      // 另一台设备正在保存草稿：账号 scope 的无 pts 更新，只推进账号 seq。
      store.prepareUpdateDelivery('sid:acct:draft', 'sid', 0, 100),
    ])
    expect(accountDelivery.seq).not.toBe(channelDelivery.seq)
    expect(new Set([accountDelivery.seq, channelDelivery.seq])).toEqual(new Set([1, 2]))
    expect(channelDelivery.pts).toBe(2)
    expect(channelDelivery.ptsCount).toBe(1)
    expect(accountDelivery.ptsCount).toBe(0)

    // 同 scope 的并发分配必须拿到连续且互不重复的 pts。
    const [first, second] = await Promise.all([
      store.prepareUpdateDelivery('sid:acct:a', 'sid', 1, 101),
      store.prepareUpdateDelivery('sid:acct:b', 'sid', 1, 101),
    ])
    expect(new Set([first.seq, second.seq]).size).toBe(2)
    expect(new Set([first.pts, second.pts]).size).toBe(2)

    // RPC 预留 pts（编辑/删除/转发回退）与消息发布并发时也不能互相覆盖。
    const [reserved, delivered] = await Promise.all([
      store.advancePts('sid', 1, 102, channelId),
      store.prepareUpdateDelivery('sid:message:m2', 'sid', 1, 102, channelId),
    ])
    expect(new Set([reserved.pts, delivered.pts]).size).toBe(2)
    expect(Math.abs(reserved.pts - delivered.pts)).toBe(1)
  })

  it('hydrates legacy metadata-backed reply, senderTitle, recalled, reactionMaxSelected, and conversation role fields', async () => {
    const { ctx, store } = await createStore()
    const selfPermissions = {
      manageConversation: true, manageMembers: true, deleteAnyMessage: true,
      editAnyMessage: false, pinMessages: true, inviteMembers: true, manageAdministrators: false,
    }
    const conversation: IMConversation = { id: 'legacy-group', kind: 'group', title: 'Legacy Group' }
    await store.ingest(session, conversation, {
      id: 'm1', conversationId: conversation.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: 'base' }] },
    })
    const second = await store.ingest(session, conversation, {
      id: 'm2', conversationId: conversation.id, senderId: 'bob', timestamp: 20,
      content: { parts: [{ type: 'text', text: 'reply' }] },
      reactionContext: {
        available: [{ key: 'like', presentation: { type: 'emoji', emoticon: '👍' } }],
        reactions: [{ key: 'like', count: 1, selected: false, recentActors: [] }],
        maxSelected: 1,
      },
    })
    const third = await store.ingest(session, conversation, {
      id: 'm3', conversationId: conversation.id, senderId: 'bob', timestamp: 30,
      content: { parts: [{ type: 'text', text: 'recalled' }] },
    })

    // Simulate pre-column migration rows stored in production PostgreSQL.
    await ctx.database.set('mtproto_im_conversation', { platformConversationId: conversation.id }, {
      selfRole: null,
      selfPermissions: null,
      metadata: {
        qqGroupCode: '123',
        __mtprotoRelaySelfRole: 'administrator',
        __mtprotoRelaySelfPermissions: selfPermissions,
      },
    })
    await ctx.database.set('mtproto_im_message', { id: second.message.id }, {
      replyToId: null,
      senderTitle: null,
      recalled: false,
      reactionMaxSelected: null,
      metadata: {
        qqMsgSeq: '20',
        __mtprotoRelayReplyToId: 'm1',
        __mtprotoRelaySenderTitle: 'Legacy Title',
        reactionMaxSelected: 20,
      },
    })
    await ctx.database.set('mtproto_im_message', { id: third.message.id }, {
      recalled: false,
      metadata: { qqMsgSeq: '30', __mtprotoRelayRecalled: true },
    })

    const [conv] = await store.listConversations(session.platformSessionId)
    expect(conv).toMatchObject({
      id: conversation.id,
      selfRole: 'administrator',
      selfPermissions,
      metadata: { qqGroupCode: '123' },
    })

    const history = await store.readHistory(session.platformSessionId, conversation.id)
    expect(history.find((m) => m.id === 'm2')).toMatchObject({
      replyToId: 'm1',
      senderTitle: 'Legacy Title',
      metadata: { qqMsgSeq: '20', reactionMaxSelected: 20 },
      reactionContext: { maxSelected: 20 },
    })
    expect(history.find((m) => m.id === 'm3')).toMatchObject({
      recalled: true,
      metadata: { qqMsgSeq: '30' },
    })

    // Marking m1 read should count m2 as unread but exclude legacy-recalled m3.
    const marked = await store.markRead(session, conversation.id, 'm1')
    expect(marked?.unreadCount).toBe(1)

    // Re-upserting the conversation without role fields promotes legacy metadata into typed columns.
    await store.upsertConversation(session, { ...conversation, title: 'Legacy Group Renamed' })
    const [convRow] = await ctx.database.get('mtproto_im_conversation', { platformConversationId: conversation.id })
    expect(convRow).toMatchObject({
      title: 'Legacy Group Renamed',
      selfRole: 'administrator',
      selfPermissions,
      metadata: {},
    })
  })

  it('does not overwrite the self user profile when upserting a Saved Messages direct conversation', async () => {
    const { store } = await createStore()
    await store.upsertUser(session, { id: session.userId, firstName: 'Real Self Name' })
    const savedConversation = {
      id: session.userId,
      kind: 'direct' as const,
      title: '我的设备',
      metadata: { qqConversationId: 'device:8:self-device' },
    }
    await store.upsertConversation(session, savedConversation)
    await store.ingest(session, savedConversation, {
      id: 'saved-msg-1',
      conversationId: session.userId,
      senderId: session.userId,
      sender: { id: session.userId, firstName: 'Real Self Name' },
      timestamp: 100,
      outgoing: true,
      content: { parts: [{ type: 'text', text: 'note to self' }] },
    })

    const selfRow = await store.getUser(session.platformId, session.userId)
    expect(selfRow?.firstName).toBe('Real Self Name')
  })

  it('writes users in sorted order before messages and defers conversation updates in ingestDialogs and ingestMany', async () => {
    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'lock-order-group', kind: 'group', title: 'Lock Order' }
    await store.upsertConversation(session, conversation)
    await store.upsertUsers(session, [
      { id: 'u-b', firstName: 'Bob' },
      { id: 'u-a', firstName: 'Alice' },
    ])

    const writes: string[] = []
    const origSet = ctx.database.set.bind(ctx.database)
    const origCreate = ctx.database.create.bind(ctx.database)
    const origUpsert = ctx.database.upsert.bind(ctx.database)
    vi.spyOn(ctx.database, 'set').mockImplementation((...args: Parameters<Database['set']>) => {
      writes.push(`set:${args[0]}`)
      return origSet(...args)
    })
    vi.spyOn(ctx.database, 'create').mockImplementation((...args: Parameters<Database['create']>) => {
      writes.push(`create:${args[0]}`)
      return origCreate(...args)
    })
    vi.spyOn(ctx.database, 'upsert').mockImplementation((...args: Parameters<Database['upsert']>) => {
      if (args[0] === 'mtproto_im_user') {
        const ids = (args[1] as Array<{ platformUserId: string }>).map((row) => row.platformUserId)
        writes.push(`upsert:${args[0]}:${ids.join(',')}`)
      } else {
        writes.push(`upsert:${args[0]}`)
      }
      return origUpsert(...args)
    })

    const msg: IMMessage = {
      id: 'm-order-1',
      conversationId: conversation.id,
      senderId: 'u-b',
      sender: { id: 'u-b', firstName: 'Bob Renamed' },
      timestamp: 500,
      content: {
        parts: [{
          type: 'text',
          text: '@alice hi',
          entities: [{ type: 'mention', offset: 0, length: 6, userId: 'u-a' }],
        }],
      },
    }
    // Dialog ingest updates title + unreadCount + sender + lastMessage; conversation UPDATE must come LAST.
    await store.ingestDialogs(session, [{
      conversation: { ...conversation, title: 'Lock Order Updated' },
      unreadCount: 3,
      lastMessage: { ...msg, sender: { id: 'u-b', firstName: 'Bob Renamed 2' } },
    }])
    const convSetIdx = writes.lastIndexOf('set:mtproto_im_conversation')
    const userWriteIdx = writes.findIndex((entry) => entry.startsWith('set:mtproto_im_user') || entry.startsWith('upsert:mtproto_im_user'))
    const msgCreateIdx = writes.indexOf('create:mtproto_im_message')
    expect(userWriteIdx).toBeGreaterThanOrEqual(0)
    expect(msgCreateIdx).toBeGreaterThan(userWriteIdx)
    expect(convSetIdx).toBeGreaterThan(msgCreateIdx)

    // Re-ingesting the exact same unchanged dialog performs zero writes to conversation or users.
    writes.length = 0
    await store.ingestDialogs(session, [{
      conversation: { ...conversation, title: 'Lock Order Updated' },
      unreadCount: 3,
      lastMessage: { ...msg, sender: { id: 'u-b', firstName: 'Bob Renamed 2' } },
    }])
    expect(writes).toEqual([])

    // Multi-user upserts lock rows in ascending platformUserId order regardless of caller order.
    writes.length = 0
    await store.upsertUsers(session, [
      { id: 'u-z', firstName: 'Zed' },
      { id: 'u-c', firstName: 'Cara' },
      { id: 'u-m', firstName: 'Mia' },
    ])
    expect(writes).toContain('upsert:mtproto_im_user:u-c,u-m,u-z')
  })

  it('serializes same-conversation writes on PostgreSQL drivers while allowing distinct conversations to overlap', async () => {
    const pgDriver = { constructor: { name: 'postgres' } }
    let activeSame = 0
    let maxSame = 0
    let activeDifferent = 0
    const bothDifferentEntered = Promise.withResolvers<void>()
    const fakeDb = {
      getDriver: () => pgDriver,
      withTransaction: async (fn: (db: unknown) => Promise<unknown>) => fn({
        get: async (table: string, query: Record<string, unknown>) => {
          if (table === 'mtproto_im_conversation') {
            return [{
              id: query.platformConversationId === 'conv-a' ? 1 : 2,
              platformSessionId: session.platformSessionId,
              platformConversationId: String(query.platformConversationId),
              kind: 'group',
              title: 'Title',
              parentPlatformConversationId: null,
              spacePlatformId: null,
              avatar: null,
              selfRole: null,
              selfPermissions: null,
              metadata: {},
              unreadCount: 0,
              unreadMark: false,
              readInboxMaxMessageId: null,
              updatedAt: new Date(0),
            }]
          }
          return []
        },
        set: async (_table: string, where: { id: number }) => {
          if (where.id === 1) {
            activeSame++
            maxSame = Math.max(maxSame, activeSame)
            await new Promise((resolve) => setTimeout(resolve, 15))
            activeSame--
          } else {
            activeDifferent++
            if (activeDifferent === 2) bothDifferentEntered.resolve()
            await bothDifferentEntered.promise
            activeDifferent--
          }
        },
      }),
    } as unknown as Database
    const store = new MessageStore(fakeDb)

    // Same conversation writes must serialize (max concurrency 1).
    await Promise.all([
      store.setConversationUnreadCount(session.platformSessionId, 'conv-a', 1),
      store.setConversationUnreadCount(session.platformSessionId, 'conv-a', 2),
      store.setUnreadMark(session.platformSessionId, 'conv-a', true),
    ])
    expect(maxSame).toBe(1)

    // Distinct conversations still execute concurrently on PostgreSQL.
    await Promise.all([
      store.setConversationUnreadCount(session.platformSessionId, 'conv-b', 1),
      store.setConversationUnreadCount(session.platformSessionId, 'conv-c', 2),
    ])
  })

  it('retries retryable PostgreSQL transaction errors (40P01, 40001, 23505) and preserves non-retryable errors', async () => {
    expect(isRetryableTransactionError(Object.assign(new Error('deadlock detected'), { code: '40P01' }))).toBe(true)
    expect(isRetryableTransactionError(Object.assign(new Error('could not serialize'), { code: '40001' }))).toBe(true)
    expect(isRetryableTransactionError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(true)
    expect(isRetryableTransactionError(new Error('wrapped', { cause: Object.assign(new Error('deadlock'), { code: '40P01' }) }))).toBe(true)
    expect(isRetryableTransactionError(Object.assign(new Error('invalid syntax'), { code: '22P02' }))).toBe(false)

    const { ctx, store } = await createStore()
    const conversation: IMConversation = { id: 'retry-group', kind: 'group', title: 'Retry Group' }
    const origTx = ctx.database.withTransaction.bind(ctx.database)
    let remainingDeadlocks = 2
    const spy = vi.spyOn(ctx.database, 'withTransaction').mockImplementation(async (callback) => {
      if (remainingDeadlocks > 0) {
        remainingDeadlocks--
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      }
      return origTx(callback)
    })

    const peerRevBefore = store.peerRevision
    const revBefore = store.revision
    const ingested = await store.ingest(session, conversation, {
      id: 'deadlock-recovered-1',
      conversationId: conversation.id,
      senderId: 'alice',
      timestamp: 123,
      content: { parts: [{ type: 'text', text: 'survived deadlock' }] },
    })

    expect(ingested.created).toBe(true)
    expect(spy).toHaveBeenCalledTimes(3)
    expect(store.peerRevision).toBe(peerRevBefore + 1)
    expect(store.revision).toBe(revBefore + 1)

    // Non-retryable errors must fail immediately on the first attempt.
    spy.mockImplementationOnce(async () => {
      throw Object.assign(new Error('invalid input syntax'), { code: '22P02' })
    })
    const callsBefore = spy.mock.calls.length
    await expect(store.setUnreadMark(session.platformSessionId, conversation.id, true)).rejects.toThrow('invalid input syntax')
    expect(spy).toHaveBeenCalledTimes(callsBefore + 1)
  })
})
