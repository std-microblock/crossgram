import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import { RpcError, type ServerConnection } from '@mtproto-relay/mtproto'
import type { Database } from '@cordisjs/plugin-database'
import { projectTlMessage } from './projection/tl-message.js'
import { ReactionRpc } from './reaction-rpc.js'
import { DialogRpc } from './rpc/index.js'
import { createTestDialogStore, createTestSyncEngine, QQ_TEST_SYNC_CAPABILITIES, withQqMaskStates } from './rpc/test-helper.js'
import { stableId } from './util/ids.js'
import { IMMessageSendRejectedError } from './platform.js'
import type { SystemPeerService } from './system-peer.js'
import type {
  IMDialogPage, IMHistoryPage, IMMessage, IMMessageInput, IMPlatform, IMUser, PlatformSession,
} from './platform.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import type { MessageStore } from './message-store.js'

const session: PlatformSession = {
  platformSessionId: 'session-1',
  platformId: 'dialog-test',
  userId: 'me',
  credentials: { token: 'test' },
  metadata: { firstName: 'Current', lastName: 'User', phone: 'qq-uin-must-not-project' },
  virtualPhone: '888123456789012',
}

let defaultStore: MessageStore
let defaultDatabase: Database
let disposeDefaultStore: (() => Promise<void>) | undefined
beforeEach(async () => {
  const env = await createTestDialogStore()
  defaultStore = env.store
  defaultDatabase = env.database
  disposeDefaultStore = env.dispose
})
afterEach(async () => {
  await disposeDefaultStore?.()
  disposeDefaultStore = undefined
})

const ensureUserId = async (id: string, firstName = id[0]!.toUpperCase() + id.slice(1)) =>
  (await defaultStore.upsertUser(session, { id, firstName })).id

/** Peer/user TL ID for this test session, matching DialogRpc's session-scoped allocation. */
const peerStableId = (name: string) => stableId(`peer:${session.platformSessionId}:${name}`)

function makeProjectionRpc(
  platform: IMPlatform,
  systemPeers?: SystemPeerService,
  messageProjection?: MessageProjectionPipeline,
): DialogRpc {
  return new DialogRpc(platform, session, defaultStore, {
        dcId: 1,
        systemPeers: systemPeers,
        messageProjection: messageProjection,
    }
  )
}

class DialogTestPlatform implements IMPlatform {
  readonly capabilities = {
    history: true,
    sync: { readState: { read: true, write: true, events: true } },
    send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
    conversations: { groups: false, channels: false, subchannels: false },
  }
  private readonly _users: Record<string, IMUser> = {
    alice: { id: 'alice', firstName: 'Alice', username: 'alice', about: 'Alice signature' },
    bob: { id: 'bob', firstName: 'Bob', username: 'bob', about: '' },
  }
  private readonly _messages: Record<string, IMMessage[]> = {
    alice: [
      this._message('1', 'alice', 'Hey there!', 1_700_000_000),
      this._message('2', 'alice', 'How are you?', 1_700_000_100),
    ],
    bob: [this._message('1', 'bob', 'Meeting at 3?', 1_700_000_200)],
  }
  private _sequence = 100
  contactIds = ['alice', 'bob']
  lastInput?: IMMessageInput
  readonly readTargets: Array<{ conversationId: string, messageId: string }> = []
  readonly historyCalls: string[] = []

  addMessage(conversationId: string, message: IMMessage): void {
    ;(this._messages[conversationId] ??= []).push(message)
  }

  async subscribe() { return () => {} }

  async sendMessage(
    _session: PlatformSession,
    conversation: { id: string },
    content: IMMessageInput,
  ): Promise<IMMessage> {
    this.lastInput = content
    const text = content.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    const message = this._message(String(++this._sequence), conversation.id, text, Math.floor(Date.now() / 1000), true)
    message.content = { parts: content.parts.flatMap((part) => part.type === 'text' ? [part] : []) }
    message.replyToId = content.replyToId
    ;(this._messages[conversation.id] ??= []).push(message)
    return message
  }

  async getDialogs(): Promise<IMDialogPage> {
    return {
      dialogs: Object.values(this._users).map((user) => ({
        conversation: { id: user.id, kind: 'direct' as const, title: user.firstName },
        unreadCount: 0,
        lastMessage: this._messages[user.id].at(-1),
      })).sort((left, right) => (right.lastMessage?.timestamp ?? 0) - (left.lastMessage?.timestamp ?? 0)),
    }
  }

  async getHistory(_session: PlatformSession, conversation: { id: string }): Promise<IMHistoryPage> {
    this.historyCalls.push(conversation.id)
    return { messages: this._messages[conversation.id] ?? [] }
  }

  async getUser(_session: PlatformSession, id: string): Promise<IMUser | null> {
    if (id === 'me') return { id, firstName: 'Current', about: 'Self signature' }
    return this._users[id] ?? null
  }

  async getContacts() {
    return { users: this.contactIds.map((id) => this._users[id]) }
  }

  async markRead(
    _session: PlatformSession,
    target: { conversationId: string, messageId: string },
  ): Promise<void> {
    this.readTargets.push(target)
  }

  private _message(
    id: string,
    conversationId: string,
    text: string,
    timestamp: number,
    outgoing = false,
  ): IMMessage {
    return {
      id, conversationId, senderId: outgoing ? 'self' : conversationId,
      timestamp, outgoing: outgoing || undefined, content: { parts: [{ type: 'text', text }] },
    }
  }
}

function getDialogsRequest(overrides: Partial<tl.messages.RawGetDialogsRequest> = {}): tl.messages.RawGetDialogsRequest {
  return {
    _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
    offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    ...overrides,
  }
}

function getHistoryRequest(peerId: number, overrides: Partial<tl.messages.RawGetHistoryRequest> = {}): tl.messages.RawGetHistoryRequest {
  return {
    _: 'messages.getHistory', peer: { _: 'inputPeerUser', userId: peerId, accessHash: Long.ZERO },
    offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
    ...overrides,
  }
}

function sendMessageRequest(peerId: number, overrides: Partial<tl.messages.RawSendMessageRequest> = {}): tl.messages.RawSendMessageRequest {
  return {
    _: 'messages.sendMessage',
    peer: { _: 'inputPeerUser', userId: peerId, accessHash: Long.ZERO },
    message: 'Hello from bridge', randomId: Long.fromNumber(1234),
    ...overrides,
  }
}

function wireRoundTrip<T>(object: T): T {
  const bytes = TlBinaryWriter.serializeObject(__tlWriterMap, object as tl.TlObject)
  return new TlBinaryReader(__tlReaderMap, bytes).object() as T
}

describe('DialogRpc', () => {
  it('loads senders from projected dialog sources before materializing', async () => {
    const conversation = { id: 'room', kind: 'group' as const, title: 'Room' }
    const upstream = {
      id: 'upstream-message', conversationId: conversation.id, senderId: 'alice',
      timestamp: 10, content: { parts: [{ type: 'text' as const, text: 'preview' }] },
    }
    const projected = {
      id: 'stored-message', conversationId: conversation.id, senderId: 'bob',
      timestamp: 9, content: { parts: [{ type: 'text' as const, text: 'stored' }] },
    }
    const rows = new Map([
      ['alice', { id: 10, platformId: session.platformId, platformUserId: 'alice', firstName: 'Alice', lastName: null, username: null, avatar: null, metadata: {} }],
      ['bob', { id: 11, platformId: session.platformId, platformUserId: 'bob', firstName: 'Bob', lastName: null, username: null, avatar: null, metadata: {} }],
    ])
    // The dialog preview names a message the store has never projected, so the
    // RPC must persist it instead of publishing a process-local counter id.
    const durablePreviewId = 0x40000000
    let ingestedPreview: Array<{ tlMessageId: number, ordinal: number }> | undefined
    const store: any = {
      getUser: vi.fn(async (_platformId: string, id: string) => id === session.userId ? {
        id: 1, platformId: session.platformId, platformUserId: session.userId,
        firstName: 'Current', lastName: null, username: null, avatar: null, metadata: {},
      } : undefined),
      listConversations: vi.fn(async () => []),
      listDialogs: vi.fn(async () => []),
      readDialogs: vi.fn(async () => []),
      ingestDialogs: vi.fn(async () => undefined),
      readUsers: vi.fn(async (_platformId: string, ids: string[]) => ids.flatMap((id) => rows.get(id) ? [rows.get(id)] : [])),
      readProjectedByPlatformIds: vi.fn(async () => [{
        source: projected, parts: [{ tlMessageId: 1, ordinal: 0 }], media: [],
      }]),
      findProjectedByPlatformId: vi.fn(async (_platformSessionId: string, _peerId: string, messageId: string) =>
        messageId === upstream.id && ingestedPreview
          ? { source: upstream, parts: ingestedPreview, media: [] }
          : undefined),
      ingest: vi.fn(async () => {
        ingestedPreview = [{ tlMessageId: durablePreviewId, ordinal: 0 }]
        return {
          message: { id: 1 }, created: true, changed: true,
          projection: ingestedPreview, addedTlMessageIds: [durablePreviewId], removedTlMessageIds: [],
        }
      }),
      countUnreadMentionsMany: vi.fn(async () => new Map()),
      countUnreadMentions: vi.fn(async () => 0),
      readUnreadMarks: vi.fn(async () => new Set()),
      getUnreadMark: vi.fn(async () => false),
      getChannelUpdateState: vi.fn(async () => ({ pts: 0 })),
      listUnreadMentionIds: vi.fn(async () => new Set()),
    }
    const platform: IMPlatform = {
      capabilities: { history: true, send: { text: true, images: false, files: false, mixed: false, maxTextLength: 100, maxMedia: 0 }, conversations: { groups: true, channels: false, subchannels: false } },
      subscribe: async () => () => {},
      sendMessage: async () => upstream,
      getDialogs: async () => ({ dialogs: [{ conversation, unreadCount: 0, lastMessage: upstream }] }),
    }
    const rpc = new DialogRpc(platform, session, store)

    await expect(rpc.getDialogs(getDialogsRequest())).resolves.toMatchObject({
      dialogs: [{ topMessage: durablePreviewId }],
    })
    expect(store.ingest).toHaveBeenCalledWith(
      session, conversation, expect.objectContaining({ id: upstream.id }),
    )
    expect(store.readUsers).toHaveBeenCalledWith(session.platformId, expect.arrayContaining(['bob']))
  })

  it('routes history messages through the shared Cordis projection waterfall', async () => {
    const ctx = new Context()
    const pipeline = new MessageProjectionPipeline(ctx)
    const middleware = vi.fn(async (input, next) => {
      expect(input.mode).toBe('history')
      input.draft.source = {
        ...input.draft.source,
        content: { parts: [{ type: 'text', text: 'projected history message' }] },
      }
      return next()
    })
    ctx.on('bridge/message/project', middleware)
    const rpc = makeProjectionRpc(new DialogTestPlatform(), undefined, pipeline)
    const aliceId = await ensureUserId('alice')

    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages

    expect(middleware).toHaveBeenCalled()
    expect(history.messages[0]).toMatchObject({ _: 'message', message: 'projected history message' })
    expect(middleware.mock.calls.every(([input]) => typeof input.storedMessageId === 'number' && input.storedMessageId > 0)).toBe(true)
  })

  it('resolves bridge-owned bots through their t.me username as Telegram bot users', async () => {
    const botConversation = {
      id: 'bridge:platform-admin', kind: 'direct' as const, title: 'CrossGram Admin',
      metadata: { bridgeOwned: true, localOnly: true, bot: true, username: 'CrossGramAdminBot' },
    }
    const systemPeers = {
      resolveUsername: vi.fn(async (_session, username) => username.toLowerCase() === 'crossgramadminbot'
        ? { peer: { id: botConversation.id, conversation: botConversation }, provider: {} }
        : undefined),
    } as unknown as SystemPeerService
    const rpc = makeProjectionRpc(new DialogTestPlatform(), systemPeers)

    const resolved = await rpc.resolveUsername({
      _: 'contacts.resolveUsername', username: 'CrossGramAdminBot',
    })

    expect(resolved).toMatchObject({
      _: 'contacts.resolvedPeer', peer: { _: 'peerUser' }, chats: [],
      users: [{ _: 'user', bot: true, firstName: 'CrossGram Admin', username: 'CrossGramAdminBot' }],
    })
    expect(systemPeers.resolveUsername).toHaveBeenCalledWith(session, 'CrossGramAdminBot')
  })

  it('routes Telegram inputPeerSelf through a platform Saved Messages conversation', async () => {
    const calls: string[] = []
    const saved: IMMessage = {
      id: 'saved-1', conversationId: session.userId, senderId: session.userId,
      timestamp: 1_800_000_000, outgoing: true, content: { parts: [{ type: 'text', text: 'saved' }] },
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        sync: { readState: { read: true, write: true, events: false } },
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: false, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return { dialogs: [{
          conversation: { id: session.userId, kind: 'direct', title: '我的手机' },
          unreadCount: 0, lastMessage: saved,
        }] }
      },
      async getHistory(_session, conversation) {
        calls.push(`history:${conversation.id}`)
        return { messages: [saved] }
      },
      async sendMessage(_session, conversation, content) {
        calls.push(`send:${conversation.id}`)
        return {
          ...saved,
          id: 'saved-2',
          content: { parts: content.parts.flatMap((part) =>
            part.type === 'text' ? [{ type: 'text' as const, text: part.text }] : []) },
        }
      },
      async getUser(_session, id) {
        return { id, firstName: id === session.userId ? 'Current' : id }
      },
      async getContacts() { return { users: [] } },
      async markRead() {},
    }
    const rpc = new DialogRpc(platform, session, defaultStore)

    const dialogs = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    expect(dialogs.dialogs).toMatchObject([{ peer: { _: 'peerUser', userId: rpc.peerTlId(session.userId) } }])
    expect(dialogs.users).toContainEqual(expect.objectContaining({
      _: 'user', self: true, firstName: 'Current',
    }))
    const selfUsers = await rpc.getUsers({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] })
    expect(selfUsers).toMatchObject([{ _: 'user', self: true, firstName: 'Current' }])
    const history = await rpc.getHistory({
      ...getHistoryRequest(rpc.peerTlId(session.userId)), peer: { _: 'inputPeerSelf' },
    }) as tl.messages.RawMessages
    expect(history.messages).toMatchObject([{ _: 'message', message: 'saved' }])
    await expect(rpc.sendMessage({
      ...sendMessageRequest(rpc.peerTlId(session.userId)),
      peer: { _: 'inputPeerSelf' }, message: 'new saved item', randomId: Long.fromNumber(999),
    })).resolves.toMatchObject({ _: expect.stringMatching(/^updates/) })
    expect(calls.filter((call) => call === 'history:me')).toHaveLength(1)
    expect(calls.at(-1)).toBe('send:me')
    const storedSelf = await defaultStore.getUser(session.platformId, session.userId)
    expect(storedSelf?.firstName).toBe('Current')
  })

  it('refreshes a stale self user name when users.getFullUser is requested for inputUserSelf', async () => {
    await defaultStore.upsertUser(session, { id: session.userId, firstName: '我的设备' })
    const platform: IMPlatform = {
      capabilities: {
        history: false,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: false, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getDialogs() { return { dialogs: [] } },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
      async getUser(_session, id) {
        return { id, firstName: id === session.userId ? 'Current' : id, about: 'Real bio' }
      },
      async getContacts() { return { users: [] } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const full = await rpc.getFullUser({ _: 'users.getFullUser', id: { _: 'inputUserSelf' } })
    expect(full.users).toMatchObject([{ _: 'user', self: true, firstName: 'Current' }])
    expect((await defaultStore.getUser(session.platformId, session.userId))?.firstName).toBe('Current')
  })

  it('marks unread group mentions and replies to the current user for Telegram notification badges', async () => {
    const mentionGroup = { id: 'mention-group', kind: 'group' as const, title: 'Mentions' }
    const replyGroup = { id: 'reply-group', kind: 'group' as const, title: 'Replies' }
    const otherGroup = { id: 'other-group', kind: 'group' as const, title: 'Other mentions' }
    const selfTarget: IMMessage = {
      id: 'self-target', conversationId: replyGroup.id, senderId: session.userId,
      outgoing: true, timestamp: 10, content: { parts: [{ type: 'text', text: 'my message' }] },
    }
    const reply: IMMessage = {
      id: 'reply', conversationId: replyGroup.id, senderId: 'alice', replyToId: selfTarget.id,
      timestamp: 11, content: { parts: [{ type: 'text', text: 'answer' }] },
    }
    const mention: IMMessage = {
      id: 'mention', conversationId: mentionGroup.id, senderId: 'bob', timestamp: 12,
      content: { parts: [{
        type: 'text', text: '@Current ping',
        entities: [{ type: 'mention', offset: 0, length: 8, userId: session.userId }],
      }] },
    }
    const otherMention: IMMessage = {
      id: 'other', conversationId: otherGroup.id, senderId: 'bob', timestamp: 13,
      content: { parts: [{
        type: 'text', text: '@Other ping',
        entities: [{ type: 'mention', offset: 0, length: 6, userId: 'other' }],
      }] },
    }
    const histories = new Map([
      [mentionGroup.id, [mention]],
      [replyGroup.id, [selfTarget, reply]],
      [otherGroup.id, [otherMention]],
    ])
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() {
        return { dialogs: [
          { conversation: otherGroup, unreadCount: 1, lastMessage: otherMention },
          { conversation: mentionGroup, unreadCount: 1, lastMessage: mention },
          { conversation: replyGroup, unreadCount: 1, lastMessage: reply, readInboxMaxMessage: selfTarget },
        ] }
      },
      async getHistory(_session, conversation) { return { messages: histories.get(conversation.id) ?? [] } },
      async getUser(_session, id) { return { id, firstName: id } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const decoded = wireRoundTrip(await rpc.getDialogs(getDialogsRequest())) as tl.messages.RawDialogs
    const dialogs = new Map(decoded.dialogs.map((dialog) => [
      ((dialog as tl.RawDialog).peer as tl.RawPeerChannel).channelId,
      dialog as tl.RawDialog,
    ]))
    const messages = new Map(decoded.messages.flatMap((message) =>
      message._ === 'message' && message.peerId._ === 'peerChannel'
        ? [[message.peerId.channelId, message] as const]
        : []))

    expect(dialogs.get(rpc.peerTlId(mentionGroup.id))).toMatchObject({ unreadMentionsCount: 1 })
    expect(messages.get(rpc.peerTlId(mentionGroup.id))).toMatchObject({ mentioned: true })
    expect(dialogs.get(rpc.peerTlId(replyGroup.id))).toMatchObject({ unreadMentionsCount: 1 })
    expect(messages.get(rpc.peerTlId(replyGroup.id))).toMatchObject({
      mentioned: true,
      replyTo: { _: 'messageReplyHeader' },
    })
    expect(dialogs.get(rpc.peerTlId(otherGroup.id))).toMatchObject({ unreadMentionsCount: 0 })
    expect(messages.get(rpc.peerTlId(otherGroup.id))?.mentioned).toBe(false)
  })

  it('builds serializable dialogs, users, and top messages in newest-first order', async () => {
    await ensureUserId(session.userId, 'Current')
    const platform = new DialogTestPlatform()
    const getUser = vi.spyOn(platform, 'getUser')
    const rpc = new DialogRpc(platform, session, defaultStore)
    const result = await rpc.getDialogs(getDialogsRequest())
    const decoded = wireRoundTrip(result) as tl.messages.RawDialogs

    expect(decoded._).toBe('messages.dialogs')
    expect(decoded.dialogs).toHaveLength(2)
    expect(decoded.messages.map((message) => message._ === 'message' ? message.message : '')).toEqual([
      'Meeting at 3?', 'How are you?',
    ])
    expect(decoded.users.map((user) => user._ === 'user' ? user.firstName : '')).toEqual(['Bob', 'Alice'])
    expect(decoded.users.every((user) => user._ !== 'user' || user.accessHash?.equals(Long.ONE))).toBe(true)
    expect(decoded.dialogs[0]).toMatchObject({
      _: 'dialog', unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0,
      notifySettings: { _: 'peerNotifySettings' },
    })
    expect(getUser).not.toHaveBeenCalled()
  })

  it('uses and remembers a native Telegram message ID before background persistence finishes', async () => {
    const conversation = { id: 'native-id-user', kind: 'direct' as const, title: 'Native ID' }
    const message: IMMessage = {
      id: 'native-message', conversationId: conversation.id, senderId: conversation.id,
      timestamp: 1_700_000_000, content: { parts: [{ type: 'text', text: 'stable' }] },
      metadata: { telegramMessageId: 5_850_634 },
    }
    const markRead = vi.fn(async () => undefined)
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        sync: { readState: { read: true, write: true, events: false } },
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 1, lastMessage: message }] } },
      async getHistory() { return { messages: [message] } },
      async getUser() { return { id: conversation.id, firstName: conversation.title } },
      markRead,
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    vi.spyOn(defaultStore, 'ingestDialogs').mockResolvedValueOnce(undefined)
    vi.spyOn(defaultStore, 'ingest').mockRejectedValueOnce(new Error('persistence pending'))
    const result = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const dialog = result.dialogs[0] as tl.RawDialog

    expect(dialog.topMessage).toBe(5_850_634)
    expect(result.messages[0]).toMatchObject({ _: 'message', id: 5_850_634 })
    await rpc.readHistory({
      _: 'messages.readHistory',
      peer: { _: 'inputPeerUser', userId: rpc.peerTlId(conversation.id), accessHash: Long.ZERO },
      maxId: 5_850_634,
    })
    expect(markRead).toHaveBeenCalledWith(session, {
      conversationId: conversation.id, messageId: message.id,
    })
  })

  it('projects group content.serviceAction in dialogs and history', async () => {
    const conversation = { id: 'group', kind: 'group' as const, title: 'Group' }
    const service: IMMessage = {
      id: 'joined', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_000_000,
      content: { serviceAction: { type: 'custom', text: 'Alice joined the group' }, parts: [] },
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: service }] } },
      async getHistory() { return { messages: [service] } },
      async getUser(_session, id) { return { id, firstName: 'Alice' } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const dialogs = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const dialog = dialogs.dialogs[0] as tl.RawDialog

    expect(dialogs.chats).toMatchObject([{
      _: 'channel', title: 'Group', accessHash: Long.ONE,
    }])
    expect(dialogs.messages[0]).toMatchObject({
      _: 'messageService', id: dialog.topMessage,
      action: { _: 'messageActionCustomAction', message: 'Alice joined the group' },
    })
    const history = await rpc.getHistory({
      _: 'messages.getHistory', peer: { _: 'inputPeerChannel', channelId: rpc.peerTlId(conversation.id), accessHash: Long.ZERO },
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages
    expect(history.messages).toMatchObject([{
      _: 'messageService', action: { _: 'messageActionCustomAction', message: 'Alice joined the group' },
    }])
    expect(() => wireRoundTrip(history)).not.toThrow()
  })

  it('projects group join notices as native join service messages', async () => {
    const conversation = { id: 'join-group', kind: 'group' as const, title: 'Join Group' }
    const joined: IMMessage = {
      id: 'join-joined', conversationId: conversation.id, senderId: 'bob', timestamp: 1_700_000_000,
      sender: { id: 'bob', firstName: 'Bob' },
      content: {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Bob加入了群聊。', members: [{ id: 'bob', name: 'Bob' }],
        },
      },
    }
    const invited: IMMessage = {
      id: 'join-invited', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_000_010,
      sender: { id: 'alice', firstName: 'Alice' },
      content: {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Carol加入了群聊。',
          members: [{ id: 'carol', name: 'Carol' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
    }
    const linked: IMMessage = {
      id: 'join-linked', conversationId: conversation.id, senderId: 'carol', timestamp: 1_700_000_020,
      sender: { id: 'carol', firstName: 'Carol' },
      content: {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Carol通过扫描你分享的二维码加入了群聊。',
          members: [{ id: 'carol', name: 'Carol' }], actor: { id: 'me' }, viaInviteLink: true,
        },
      },
    }
    const names: Record<string, string> = { alice: 'Alice', bob: 'Bob', carol: 'Carol', me: 'Current' }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: linked }] } },
      async getHistory() { return { messages: [linked, invited, joined] } },
      async getUser(_session, id) {
        const name = names[id]
        return name ? { id, firstName: name } : null
      },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const userId = async (id: string) => await rpc.userTlId(id)
    // The session's own user is projected from the session identity, not from a lookup.
    const selfId = await userId(session.userId)
    const history = await rpc.getHistory({
      _: 'messages.getHistory',
      peer: {
        _: 'inputPeerChannel', channelId: rpc.peerTlId(conversation.id), accessHash: Long.ZERO,
      },
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages

    expect(history.messages).toMatchObject([
      {
        _: 'messageService',
        fromId: { _: 'peerUser', userId: await userId('carol') },
        action: { _: 'messageActionChatJoinedByLink', inviterId: selfId },
      },
      {
        _: 'messageService',
        fromId: { _: 'peerUser', userId: await userId('alice') },
        action: { _: 'messageActionChatAddUser', users: [await userId('carol')] },
      },
      {
        _: 'messageService',
        fromId: { _: 'peerUser', userId: await userId('bob') },
        action: { _: 'messageActionChatAddUser', users: [await userId('bob')] },
      },
    ])
    // Clients resolve the linked names from the response users, so every
    // member the notices name has to be part of it.
    const userIds = new Set(history.users.map((user) => user.id))
    for (const id of ['alice', 'bob', 'carol']) {
      expect(userIds.has(await userId(id)), id).toBe(true)
    }
    expect(userIds.has(selfId)).toBe(true)
    expect(() => wireRoundTrip(history)).not.toThrow()
  })

  it('falls back to the QQ wording when a join notice cannot name its members', () => {
    const message = projectTlMessage({
      conversation: { id: 'group', kind: 'group', title: 'Group' },
      source: {
        id: 'join', conversationId: 'group', senderId: 'bob', timestamp: 1_700_000_000,
        content: {
          parts: [],
          serviceAction: {
            type: 'members-joined', text: 'Bob加入了群聊。', members: [{ id: 'bob', name: 'Bob' }],
          },
        },
      },
      tlId: 42, ordinal: 0,
      fromId: { _: 'peerUser', userId: 7 },
    })
    expect(message).toMatchObject({
      _: 'messageService',
      action: { _: 'messageActionCustomAction', message: 'Bob加入了群聊。' },
    })
  })

  it('projects empty default banned rights through channel discovery and full-info RPCs', async () => {
    const conversation = { id: 'permissions-group', kind: 'group' as const, title: 'Permissions' }
    const message: IMMessage = {
      id: 'permissions-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_000_000,
      content: { parts: [{ type: 'text', text: 'members can send' }] },
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: message }] } },
      async getHistory() { return { messages: [message] } },
      async getUser(_session, id) { return { id, firstName: id } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const channelId = rpc.peerTlId(conversation.id)
    const channel = { _: 'inputChannel' as const, channelId, accessHash: Long.ONE }

    const dialogs = wireRoundTrip(await rpc.getDialogs(getDialogsRequest())) as tl.messages.RawDialogs
    const channels = wireRoundTrip(await rpc.getChannels({ _: 'channels.getChannels', id: [channel] })) as tl.messages.RawChats
    const full = wireRoundTrip(await rpc.getFullChannel({
      _: 'channels.getFullChannel', channel,
    })) as tl.messages.RawChatFull

    const projected = [
      dialogs.chats[0] as tl.RawChannel,
      channels.chats[0] as tl.RawChannel,
      full.chats[0] as tl.RawChannel,
    ]
    for (const chat of projected) {
      expect(chat.defaultBannedRights).toMatchObject({
        _: 'chatBannedRights', untilDate: 0,
        viewMessages: false, sendMessages: false, sendMedia: false,
      })
    }
  })

  it('projects direct content.serviceAction in dialogs and history', async () => {
    const conversation = { id: 'alice', kind: 'direct' as const, title: 'Alice' }
    const service: IMMessage = {
      id: 'private-service', conversationId: conversation.id, senderId: conversation.id, timestamp: 1_700_000_000,
      content: { serviceAction: { type: 'custom', text: 'Alice waved' }, parts: [] },
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: service }] } },
      async getHistory() { return { messages: [service] } },
      async getUser(_session, id) { return { id, firstName: 'Alice' } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const dialogs = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs

    expect(dialogs.messages).toMatchObject([{
      _: 'messageService',
      peerId: { _: 'peerUser', userId: rpc.peerTlId(conversation.id) },
      action: { _: 'messageActionCustomAction', message: 'Alice waved' },
    }])
    const history = await rpc.getHistory(getHistoryRequest(rpc.peerTlId(conversation.id))) as tl.messages.RawMessages
    expect(history.messages).toMatchObject([{
      _: 'messageService', action: { _: 'messageActionCustomAction', message: 'Alice waved' },
    }])
    expect(() => wireRoundTrip(dialogs)).not.toThrow()
    expect(() => wireRoundTrip(history)).not.toThrow()
  })

  it('coalesces and caches repeated platform user lookups', async () => {
    await ensureUserId(session.userId, 'Current')
    const platform = new DialogTestPlatform()
    const getUser = vi.spyOn(platform, 'getUser')
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs(getDialogsRequest())
    const alice = { _: 'inputUser' as const, userId: rpc.peerTlId('alice'), accessHash: Long.ZERO }

    const users = await rpc.getUsers({ _: 'users.getUsers', id: [alice, alice] })
    await rpc.getUsers({ _: 'users.getUsers', id: [alice] })

    expect(users).toMatchObject([
      { _: 'user', firstName: 'Alice', username: 'alice' },
      { _: 'user', firstName: 'Alice', username: 'alice' },
    ])
    // getDialogs now hydrates the authoritative address book up front, so the
    // subsequent users.getUsers call can serve Alice from the persisted cache.
    expect(getUser).toHaveBeenCalledTimes(0)
  })

  it('paginates dialogs using limit and offset peer', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    const first = await rpc.getDialogs(getDialogsRequest({ limit: 1 })) as tl.messages.RawDialogsSlice
    expect(first._).toBe('messages.dialogsSlice')
    expect(first.count).toBe(2)
    expect(first.dialogs).toHaveLength(1)

    const bobId = rpc.peerTlId('bob')
    const second = await rpc.getDialogs(getDialogsRequest({
      limit: 1,
      offsetPeer: { _: 'inputPeerUser', userId: bobId, accessHash: Long.ZERO },
    })) as tl.messages.RawDialogsSlice
    expect(second.dialogs).toHaveLength(1)
    expect((second.users[0] as tl.RawUser).firstName).toBe('Alice')
    expect(() => wireRoundTrip(second)).not.toThrow()
  })

  it('keeps archived QQ rows in unscoped Android pagination and scopes explicit folders', async () => {
    const dialogs = Array.from({ length: 103 }, (_, index) => {
      const id = `group-${String(index).padStart(3, '0')}`
      return {
        conversation: {
          id, kind: 'group' as const, title: id,
          ...(index < 30 ? { metadata: { qqGroupMsgMask: 2 } } : {}),
        },
        unreadCount: 0,
      }
    })
    const platform: IMPlatform = {
      platformKind: 'qq',
      capabilities: {
        history: true,
        countFilteredFolderTotals: true,
        sync: QQ_TEST_SYNC_CAPABILITIES,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getDialogs(_session, query) {
        const start = query?.afterId
          ? dialogs.findIndex((dialog) => dialog.conversation.id === query.afterId) + 1
          : 0
        const limit = query?.limit ?? dialogs.length
        return { dialogs: withQqMaskStates(dialogs.slice(Math.max(0, start), Math.max(0, start) + limit)), total: dialogs.length }
      },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
    }
    const { sync, dialogFolders, notificationSettings } = createTestSyncEngine({ database: defaultDatabase, platform, store: defaultStore })
    const rpc = new DialogRpc(platform, session, defaultStore, { sync, dialogFolders, notificationSettings })
    const peerIds = (result: tl.messages.RawDialogs | tl.messages.RawDialogsSlice) => result.dialogs
      .filter((dialog): dialog is tl.RawDialog => dialog._ === 'dialog')
      .map((dialog) => (dialog.peer as tl.RawPeerChannel).channelId)

    const first = await rpc.getDialogs(getDialogsRequest({ limit: 100 })) as tl.messages.RawDialogsSlice
    expect(first._).toBe('messages.dialogsSlice')
    expect(first.count).toBe(103)
    expect(peerIds(first)).toEqual(Array.from({ length: 100 }, (_, index) => peerStableId(`group-${String(index).padStart(3, '0')}`)))
    expect(first.dialogs.slice(0, 30).every((dialog) =>
      dialog._ === 'dialog' && dialog.folderId === 1)).toBe(true)
    expect(first.dialogs.slice(30).every((dialog) =>
      dialog._ === 'dialog' && dialog.folderId === undefined)).toBe(true)

    const second = await rpc.getDialogs(getDialogsRequest({
      limit: 100,
      offsetPeer: {
        _: 'inputPeerChannel', channelId: peerStableId('group-099'), accessHash: Long.ONE,
      },
    })) as tl.messages.RawDialogs
    const visible = [...peerIds(first), ...peerIds(second)]
    expect(visible).toEqual(Array.from({ length: 103 }, (_, index) => peerStableId(`group-${String(index).padStart(3, '0')}`)))
    expect(new Set(visible)).toHaveLength(103)

    const main = await rpc.getDialogs(
      getDialogsRequest({ folderId: 0, limit: 100 }),
    ) as tl.messages.RawDialogs
    expect(peerIds(main)).toEqual(Array.from({ length: 73 }, (_, index) => peerStableId(`group-${String(index + 30).padStart(3, '0')}`)))

    const archive = await rpc.getDialogs(
      getDialogsRequest({ folderId: 1, limit: 100 }),
    ) as tl.messages.RawDialogs
    expect(peerIds(archive)).toEqual(Array.from({ length: 30 }, (_, index) => peerStableId(`group-${String(index).padStart(3, '0')}`)))
    expect(second._).toBe('messages.dialogs')
  })

  it('ends main-folder pagination with messages.dialogs when archive sync is disabled and the final page still reports full total', async () => {
    const dialogs = Array.from({ length: 123 }, (_, index) => ({
      conversation: { id: `chat-${String(index).padStart(3, '0')}`, kind: 'group' as const, title: `Chat ${index}` },
      unreadCount: 0,
    }))
    const platform: IMPlatform = {
      platformKind: 'qq',
      capabilities: {
        history: true,
        countFilteredFolderTotals: true,
        sync: QQ_TEST_SYNC_CAPABILITIES,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getDialogs(_session, query) {
        const start = query?.afterId ? dialogs.findIndex((d) => d.conversation.id === query.afterId) + 1 : 0
        const limit = query?.limit ?? dialogs.length
        const slice = dialogs.slice(Math.max(0, start), Math.max(0, start) + limit)
        return { dialogs: slice, total: dialogs.length, ...(start + slice.length < dialogs.length ? { nextCursor: String(start + slice.length) } : {}) }
      },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
    }
    const { sync, dialogFolders, notificationSettings } = createTestSyncEngine({
      database: defaultDatabase, platform, store: defaultStore, syncConfig: { archive: false },
    })
    const rpc = new DialogRpc(platform, session, defaultStore, { sync, dialogFolders, notificationSettings })
    const p1 = await rpc.getDialogs(getDialogsRequest({ folderId: 0, limit: 100 }))
    expect(p1).toMatchObject({ _: 'messages.dialogsSlice', count: 123 })
    const p2 = await rpc.getDialogs(getDialogsRequest({
      folderId: 0, limit: 100,
      offsetPeer: { _: 'inputPeerChannel', channelId: peerStableId('chat-099'), accessHash: Long.ONE },
    }))
    expect(p2._).toBe('messages.dialogs')
    expect((p2 as tl.messages.RawDialogs).dialogs).toHaveLength(23)
  })

  it('reports the upstream total instead of the limit-plus-one probe size', async () => {
    class LargeDialogPlatform extends DialogTestPlatform {
      override async getDialogs(): Promise<IMDialogPage> {
        return { ...await super.getDialogs(), total: 347, nextCursor: '2' }
      }
    }
    const rpc = new DialogRpc(new LargeDialogPlatform(), session, defaultStore)

    const result = await rpc.getDialogs(getDialogsRequest({ limit: 1 })) as tl.messages.RawDialogsSlice

    expect(result._).toBe('messages.dialogsSlice')
    expect(result.dialogs).toHaveLength(1)
    expect(result.count).toBe(347)
  })

  it('forwards a group offset peer as the upstream afterId', async () => {
    const platform = new DialogTestPlatform()
    const getDialogs = vi.spyOn(platform, 'getDialogs')
    const rpc = new DialogRpc(platform, session, defaultStore)
    const groupTlId = rpc.peerTlId('group-offset')

    await rpc.getDialogs(getDialogsRequest({
      limit: 1,
      offsetPeer: { _: 'inputPeerChat', chatId: groupTlId },
    }))

    expect(getDialogs).toHaveBeenCalledWith(session, { limit: 2, afterId: 'group-offset' })
  })

  it('maps an exact upstream unread boundary to readInboxMaxId', async () => {
    class UnreadPlatform extends DialogTestPlatform {
      override async getDialogs(): Promise<IMDialogPage> {
        const page = await super.getDialogs()
        const alice = page.dialogs.find((dialog) => dialog.conversation.id === 'alice')!
        alice.unreadCount = 1
        alice.readInboxMaxMessage = {
          id: '1', conversationId: 'alice', senderId: 'alice',
          timestamp: 1_700_000_000, content: { parts: [{ type: 'text', text: 'Hey there!' }] },
        }
        return page
      }
    }
    const rpc = new DialogRpc(new UnreadPlatform(), session, defaultStore)

    const result = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const alice = result.dialogs.find((dialog) =>
      dialog._ === 'dialog'
      && dialog.peer._ === 'peerUser'
      && dialog.peer.userId === rpc.peerTlId('alice')) as tl.RawDialog

    expect(alice).toMatchObject({
      unreadCount: 1,
    })
    expect(alice.readInboxMaxId).toBeGreaterThan(0)
    expect(alice.readInboxMaxId).toBeLessThan(alice.topMessage)
  })

  it('returns messages on both sides of an unread boundary requested with negative add_offset', async () => {
    class UnreadPlatform extends DialogTestPlatform {
      override async getDialogs(): Promise<IMDialogPage> {
        const page = await super.getDialogs()
        const alice = page.dialogs.find((dialog) => dialog.conversation.id === 'alice')!
        alice.unreadCount = 1
        alice.readInboxMaxMessage = {
          id: '1', conversationId: 'alice', senderId: 'alice',
          timestamp: 1_700_000_000, content: { parts: [{ type: 'text', text: 'Hey there!' }] },
        }
        return page
      }
    }
    const rpc = new DialogRpc(new UnreadPlatform(), session, defaultStore)
    const dialogs = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const alice = dialogs.dialogs.find((dialog) =>
      dialog._ === 'dialog'
      && dialog.peer._ === 'peerUser'
      && dialog.peer.userId === rpc.peerTlId('alice')) as tl.RawDialog

    const history = await rpc.getHistory(getHistoryRequest(rpc.peerTlId('alice'), {
      offsetId: alice.readInboxMaxId,
      addOffset: -25,
      limit: 50,
    })) as tl.messages.RawMessages

    expect(history.messages.map((message) => message._ === 'message' ? message.message : '')).toEqual([
      'How are you?', 'Hey there!',
    ])
    expect(() => wireRoundTrip(history)).not.toThrow()
  })

  it('returns a serializable empty pinned-dialog page for folder merging', async () => {
    const result = await new DialogRpc(new DialogTestPlatform(), session, defaultStore).getPinnedDialogs()
    expect(result).toMatchObject({
      _: 'messages.peerDialogs', dialogs: [], messages: [], chats: [], users: [],
      state: { _: 'updates.state', pts: 1, qts: 0, seq: 0, unreadCount: 0 },
    })
    expect(() => wireRoundTrip(result)).not.toThrow()
  })

  it('advertises QQ Archive with its newest preview and muted unread totals', async () => {
    const platform = new DialogTestPlatform() as DialogTestPlatform & { platformKind: string }
    platform.platformKind = 'qq'
    ;(platform as IMPlatform).capabilities.sync = { ...platform.capabilities.sync, ...QQ_TEST_SYNC_CAPABILITIES }
    platform.getDialogs = async () => ({ dialogs: withQqMaskStates([
      { conversation: { id: 'archived-old', kind: 'group', title: 'Old', metadata: { qqGroupMsgMask: 2 } },
        unreadCount: 3, lastMessage: { id: 'old', conversationId: 'archived-old', senderId: 'alice',
          timestamp: 10, content: { parts: [{ type: 'text', text: 'old' }] } } },
      { conversation: { id: 'archived-new', kind: 'group', title: 'New', metadata: { qqGroupMsgMask: 2 } },
        unreadCount: 2, lastMessage: { id: 'new', conversationId: 'archived-new', senderId: 'bob',
          timestamp: 20, content: { parts: [{ type: 'text', text: 'new' }] } } },
      { conversation: { id: 'main', kind: 'group', title: 'Main', metadata: { qqGroupMsgMask: 1 } }, unreadCount: 9 },
    ]) })
    const { sync, dialogFolders, notificationSettings } = createTestSyncEngine({ database: defaultDatabase, platform, store: defaultStore })
    const rpc = new DialogRpc(platform, session, defaultStore, { sync, dialogFolders, notificationSettings })
    const result = wireRoundTrip(await rpc.getPinnedDialogs(0)) as tl.messages.RawPeerDialogs
    expect(result.dialogs).toHaveLength(1)
    expect(result.dialogs[0]).toMatchObject({
      _: 'dialogFolder', pinned: true, folder: { id: 1 },
      peer: { _: 'peerChannel', channelId: rpc.peerTlId('archived-new') },
      unreadMutedPeersCount: 2, unreadMutedMessagesCount: 5,
      unreadUnmutedPeersCount: 0, unreadUnmutedMessagesCount: 0,
    })
    expect(result.messages).toMatchObject([{ date: 20, message: 'new' }])
    expect(result.chats).toMatchObject([{ title: 'New' }])
    expect(result.users.some(user => user._ === 'user' && user.firstName === 'Bob')).toBe(true)
    await expect(rpc.getPinnedDialogs(1)).resolves.toMatchObject({ dialogs: [] })
    await expect(rpc.getPinnedDialogs(2)).rejects.toMatchObject({ text: 'FOLDER_ID_INVALID' })
  })

  it('acknowledges pinned-dialog housekeeping without retrying an unsupported RPC', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    await expect(rpc.reorderPinnedDialogs({
      _: 'messages.reorderPinnedDialogs', force: true, folderId: 0, order: [],
    })).resolves.toEqual({ _: 'updatePinnedDialogs', folderId: undefined, order: [] })
  })

  it('returns only requested peer dialogs in request order and deduplicates peers', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    const aliceId = await ensureUserId('alice')
    const bobId = await ensureUserId('bob')
    const result = await rpc.getPeerDialogs({
      _: 'messages.getPeerDialogs',
      peers: [
        { _: 'inputDialogPeer', peer: { _: 'inputPeerUser', userId: bobId, accessHash: Long.ZERO } },
        { _: 'inputDialogPeer', peer: { _: 'inputPeerUser', userId: aliceId, accessHash: Long.ZERO } },
        { _: 'inputDialogPeer', peer: { _: 'inputPeerUser', userId: bobId, accessHash: Long.ZERO } },
      ],
    })

    expect(result.dialogs.map((dialog) => (dialog as tl.RawDialog).peer)).toEqual([
      { _: 'peerUser', userId: bobId },
      { _: 'peerUser', userId: aliceId },
    ])
    expect(result.messages.map((message) => message._ === 'message' ? message.message : '')).toEqual([
      'Meeting at 3?', 'How are you?',
    ])
    expect(result.users.map((user) => user._ === 'user' ? user.firstName : '')).toEqual(['Bob', 'Alice'])
    expect(result.state).toMatchObject({ _: 'updates.state', pts: 1, qts: 0, seq: 0, unreadCount: 0 })
    expect(() => wireRoundTrip(result)).not.toThrow()
  })

  it('revalidates peer dialogs instead of reusing a hydrated preview', async () => {
    const platform = new DialogTestPlatform()
    const getDialogs = vi.spyOn(platform, 'getDialogs')
    const readDialogs = vi.spyOn(defaultStore, 'readDialogs')
    const rpc = new DialogRpc(platform, session, defaultStore)
    const alice = { _: 'inputPeerUser' as const, userId: await ensureUserId('alice'), accessHash: Long.ZERO }

    await rpc.getPeerSettings({ _: 'messages.getPeerSettings', peer: alice })
    await rpc.getPeerDialogs({
      _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeer', peer: alice }],
    })

    expect(getDialogs).toHaveBeenCalledTimes(1)
    expect(readDialogs).toHaveBeenCalledWith(session.platformSessionId, ['alice'])
  })

  it('returns an empty Archive summary, expands folder zero, and rejects unknown peers', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    const all = await rpc.getPeerDialogs({
      _: 'messages.getPeerDialogs',
      peers: [
        { _: 'inputDialogPeerFolder', folderId: 1 },
        { _: 'inputDialogPeerFolder', folderId: 0 },
      ],
    })
    expect(all.dialogs).toHaveLength(3)
    expect(all.dialogs[0]).toMatchObject({ _: 'dialogFolder', folder: { id: 1 }, topMessage: 0 })
    expect(() => wireRoundTrip(all)).not.toThrow()

    await expect(rpc.getPeerDialogs({
      _: 'messages.getPeerDialogs',
      peers: [{
        _: 'inputDialogPeer',
        peer: { _: 'inputPeerUser', userId: 987654321, accessHash: Long.ZERO },
      }],
    })).rejects.toMatchObject({ code: 400, text: 'PEER_ID_INVALID' })
  })

  it('returns filtered history and includes peer plus current user metadata', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    // A resumed client can use its cached stable user ID before getDialogs has
    // hydrated this DialogRpc instance.
    const aliceId = await ensureUserId('alice')
    const full = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages

    expect(full.messages.map((message) => message._ === 'message' ? message.message : '')).toEqual([
      'How are you?', 'Hey there!',
    ])
    expect(full.users.map((user) => user._ === 'user' ? user.firstName : '')).toEqual(['Alice', 'Current'])
    const newest = full.messages[0] as tl.RawMessage
    const oldest = full.messages[1] as tl.RawMessage
    expect(newest.id).toBeGreaterThan(oldest.id)
    const olderOnly = await rpc.getHistory(getHistoryRequest(aliceId, { offsetDate: newest.date })) as tl.messages.RawMessages
    expect(olderOnly.messages).toHaveLength(1)
    const afterNewest = await rpc.getHistory(getHistoryRequest(aliceId, { offsetId: newest.id })) as tl.messages.RawMessages
    expect(afterNewest.messages).toEqual([oldest])
    expect(() => wireRoundTrip(full)).not.toThrow()
  })

  it('coalesces and briefly caches peer hydration while opening a dialog', async () => {
    const platform = new DialogTestPlatform()
    const getDialogs = vi.spyOn(platform, 'getDialogs')
    const rpc = new DialogRpc(platform, session, defaultStore)
    const aliceId = await ensureUserId('alice')
    const peer = { _: 'inputPeerUser' as const, userId: aliceId, accessHash: Long.ZERO }

    await Promise.all([
      rpc.getHistory(getHistoryRequest(aliceId)),
      rpc.getPeerSettings({ _: 'messages.getPeerSettings', peer }),
      rpc.readHistory({ _: 'messages.readHistory', peer, maxId: 123 }),
    ])
    await rpc.getScheduledHistory({ _: 'messages.getScheduledHistory', peer, hash: Long.ZERO })

    expect(getDialogs).toHaveBeenCalledTimes(1)

    // An explicit dialog-list request remains a refresh and bypasses the
    // short-lived hydration cache.
    await rpc.getDialogs(getDialogsRequest())
    expect(getDialogs).toHaveBeenCalledTimes(2)
  })

  it('serves desktop search, read-state, and scheduled-history requests', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    const peer = { _: 'inputPeerUser' as const, userId: await ensureUserId('alice'), accessHash: Long.ZERO }
    const request: tl.messages.RawSearchRequest = {
      _: 'messages.search', peer, q: 'how', filter: { _: 'inputMessagesFilterEmpty' },
      minDate: 0, maxDate: 0, offsetId: 0, addOffset: 0, limit: 100,
      maxId: 0, minId: 0, hash: Long.ZERO,
    }
    await rpc.getHistory(getHistoryRequest(peer.userId))
    const search = await rpc.search(request) as tl.messages.RawMessages
    expect(search.messages).toMatchObject([{ _: 'message', message: 'How are you?' }])
    const pinned = await rpc.search({ ...request, q: '', filter: { _: 'inputMessagesFilterPinned' } })
    expect(pinned).toMatchObject({ _: 'messages.messages', messages: [] })
    await expect(rpc.readHistory({ _: 'messages.readHistory', peer, maxId: 123 }))
      .resolves.toEqual({ _: 'messages.affectedMessages', pts: 1, ptsCount: 0 })
    await expect(rpc.getScheduledHistory({ _: 'messages.getScheduledHistory', peer, hash: Long.ZERO }))
      .resolves.toMatchObject({ _: 'messages.messages', messages: [] })
    for (const result of [search, pinned]) expect(() => wireRoundTrip(result)).not.toThrow()
  })

  it('maps Telegram read boundaries back to opaque platform messages', async () => {
    const platform = new DialogTestPlatform()
    const localEvents: Array<{ event: import('./platform.js').IMEvent, options: unknown }> = []
    const rpc = new DialogRpc(platform, session, defaultStore, {
        dcId: 1,
        onLocalEvent: async (_session, event, options) => { localEvents.push({ event, options }) },
        authKeyId: 'source-auth-key',
    }
    )
    const peer = { _: 'inputPeerUser' as const, userId: await ensureUserId('alice'), accessHash: Long.ZERO }
    const history = await rpc.getHistory(getHistoryRequest(peer.userId)) as tl.messages.RawMessages
    const newest = history.messages[0] as tl.RawMessage
    const requester = {} as ServerConnection

    await expect(rpc.readHistory({ _: 'messages.readHistory', peer, maxId: newest.id }, requester))
      .resolves.toEqual({ _: 'messages.affectedMessages', pts: 1, ptsCount: 0 })
    expect(platform.readTargets).toEqual([{ conversationId: 'alice', messageId: '2' }])
    expect(localEvents).toEqual([{
      event: { type: 'read', conversationId: 'alice', upToMessageId: '2' },
      options: { excludeConnection: requester, deliveredViaRpc: true },
    }])

    await rpc.readHistory({ _: 'messages.readHistory', peer, maxId: 0x7fffffff })
    expect(platform.readTargets).toEqual([
      { conversationId: 'alice', messageId: '2' },
      { conversationId: 'alice', messageId: '2', markAll: true },
    ])
    expect(localEvents).toHaveLength(2)
  })

  it('acknowledges readHistory without waiting for the upstream mark-read request', async () => {
    const platform = new DialogTestPlatform()
    let release!: () => void
    let started!: () => void
    const markStarted = new Promise<void>((resolve) => { started = resolve })
    vi.spyOn(platform, 'markRead').mockImplementation(async () => {
      started()
      await new Promise<void>((resolve) => { release = resolve })
    })
    const rpc = new DialogRpc(platform, session, defaultStore)
    const peer = { _: 'inputPeerUser' as const, userId: await ensureUserId('alice'), accessHash: Long.ZERO }
    const history = await rpc.getHistory(getHistoryRequest(peer.userId)) as tl.messages.RawMessages
    const newest = history.messages[0] as tl.RawMessage
    let upstreamReleased = false
    const response = rpc.readHistory({ _: 'messages.readHistory', peer, maxId: newest.id })

    await markStarted
    await expect(response).resolves.toEqual({ _: 'messages.affectedMessages', pts: 1, ptsCount: 0 })
    const completedBeforeUpstream = !upstreamReleased
    upstreamReleased = true
    release()
    expect(completedBeforeUpstream).toBe(true)
  })

  it('hydrates messages by synthetic ID and returns messageEmpty for unknown IDs', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    const dialogs = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const knownId = (dialogs.messages[0] as tl.RawMessage).id
    const result = await rpc.getMessages({
      _: 'messages.getMessages',
      id: [{ _: 'inputMessageID', id: knownId }, { _: 'inputMessageID', id: 987654321 }],
    }) as tl.messages.RawMessages

    expect(result.messages[0]).toMatchObject({ _: 'message', id: knownId, message: 'Meeting at 3?' })
    expect(result.messages[1]).toEqual({ _: 'messageEmpty', id: 987654321 })
    expect(() => wireRoundTrip(result)).not.toThrow()
  })

  it('builds contacts plus basic and full users with contact metadata', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    const contacts = await rpc.getContacts()
    const getUser = vi.spyOn(platform, 'getUser')
    expect(contacts.contacts).toEqual([
      { _: 'contact', userId: rpc.peerTlId('alice'), mutual: true },
      { _: 'contact', userId: rpc.peerTlId('bob'), mutual: true },
    ])
    expect(contacts.users).toHaveLength(2)
    expect(contacts.users[0]).toMatchObject({
      _: 'user', firstName: 'Alice', contact: true, mutualContact: true,
    })

    const users = await rpc.getUsers({
      _: 'users.getUsers',
      id: [
        { _: 'inputUserSelf' },
        { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ZERO },
      ],
    })
    expect(users).toMatchObject([
      { _: 'user', self: true, firstName: 'Current', phone: '888123456789012' },
      { _: 'user', firstName: 'Alice' },
    ])

    const full = await rpc.getFullUser({
      _: 'users.getFullUser',
      id: { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ZERO },
    })
    expect(full).toMatchObject({
      _: 'users.userFull',
      fullUser: {
        _: 'userFull', id: rpc.peerTlId('alice'), about: 'Alice signature', commonChatsCount: 0,
      },
      users: [{ _: 'user', firstName: 'Alice' }],
    })
    expect(full.fullUser).not.toHaveProperty('botInfo')
    const self = await rpc.getFullUser({
      _: 'users.getFullUser', id: { _: 'inputUserSelf' },
    })
    expect(self).toMatchObject({
      fullUser: { _: 'userFull', about: 'Self signature' },
      users: [{ _: 'user', self: true, firstName: 'Current', phone: '888123456789012' }],
    })

    const emptyAbout = await rpc.getFullUser({
      _: 'users.getFullUser',
      id: { _: 'inputUser', userId: rpc.peerTlId('bob'), accessHash: Long.ZERO },
    })
    expect(emptyAbout).toMatchObject({
      fullUser: { _: 'userFull', id: rpc.peerTlId('bob'), about: '' },
    })
    expect(getUser.mock.calls).toEqual([[session, 'me']])
    expect(() => wireRoundTrip(contacts)).not.toThrow()
    expect(() => wireRoundTrip(full)).not.toThrow()
    expect(() => wireRoundTrip(self)).not.toThrow()
    expect(() => wireRoundTrip(emptyAbout)).not.toThrow()
  })

  it('searches the complete contact snapshot plus known groups by names, usernames, and QQ metadata', async () => {
    class ContactSearchPlatform extends DialogTestPlatform {
      override async getDialogs(): Promise<IMDialogPage> {
        const page = await super.getDialogs()
        return {
          dialogs: [
            page.dialogs.find((dialog) => dialog.conversation.id === 'alice')!,
            {
              conversation: {
                id: 'group-4242', kind: 'group' as const, title: '开发讨论组',
                metadata: { groupCode: 7654321 },
              },
              unreadCount: 0,
            },
          ],
        }
      }

      override async getContacts() {
        return { users: [
          {
            id: 'bob', firstName: 'Robert', lastName: 'Builder', username: 'contact_bob',
            metadata: { qq: 424242, qqName: '包伯' },
          },
          {
            id: 'helper', firstName: 'Crossgram Helper', username: 'crossgram_helper_bot',
            metadata: { bot: true },
          },
        ] }
      }
    }
    const rpc = new DialogRpc(new ContactSearchPlatform(), session, defaultStore)
    const search = (q: string, overrides: Partial<tl.contacts.RawSearchRequest> = {}) => rpc.searchContacts({
      _: 'contacts.search', q, limit: 20, ...overrides,
    })

    for (const query of ['424242', '包伯', '@contact_bob', 'Robert Builder']) {
      const result = await search(query)
      expect(result).toMatchObject({
        _: 'contacts.found',
        myResults: [{ _: 'peerUser', userId: rpc.peerTlId('bob') }],
        results: [], chats: [],
        users: [{ firstName: 'Robert', lastName: 'Builder', contact: true, mutualContact: true }],
      })
      expect(() => wireRoundTrip(result)).not.toThrow()
    }

    const group = await search('开发')
    expect(group).toMatchObject({
      myResults: [{ _: 'peerChannel', channelId: rpc.peerTlId('group-4242') }],
      chats: [{ _: 'channel', title: '开发讨论组' }], users: [],
    })
    const bot = await search('helper', { bots: true })
    expect(bot).toMatchObject({
      myResults: [{ _: 'peerUser', userId: rpc.peerTlId('helper') }],
      users: [{ _: 'user', bot: true, username: 'crossgram_helper_bot' }], chats: [],
    })
    await expect(search('helper', { broadcasts: true })).resolves.toMatchObject({
      myResults: [], results: [], chats: [], users: [],
    })
    expect(() => wireRoundTrip(group)).not.toThrow()
    expect(() => wireRoundTrip(bot)).not.toThrow()
  })

  it('uses one cold profile lookup and degrades when optional self profile loading fails', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await ensureUserId(session.userId, 'Current')
    const aliceId = await ensureUserId('alice')
    const getUser = vi.spyOn(platform, 'getUser')

    await expect(rpc.getFullUser({
      _: 'users.getFullUser',
      id: { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
    })).resolves.toMatchObject({
      fullUser: { _: 'userFull', id: aliceId, about: 'Alice signature' },
    })
    expect(getUser.mock.calls).toEqual([[session, 'alice']])

    getUser.mockRejectedValueOnce(new Error('profile temporarily unavailable'))
    await expect(rpc.getFullUser({
      _: 'users.getFullUser', id: { _: 'inputUserSelf' },
    })).resolves.toMatchObject({
      fullUser: { _: 'userFull' }, users: [{ _: 'user', self: true }],
    })
  })

  it('marks only authoritative address-book users as contacts and refreshes cached flags', async () => {
    const platform = new DialogTestPlatform()
    platform.contactIds = ['alice']
    const rpc = new DialogRpc(platform, session, defaultStore)

    const dialogsBeforeContacts = await rpc.getDialogs(getDialogsRequest()) as tl.messages.RawDialogs
    const beforeByName = new Map(dialogsBeforeContacts.users
      .filter((user): user is tl.RawUser => user._ === 'user')
      .map((user) => [user.firstName, user]))
    // Dialogs may be the first RPC during startup.  The bridge refreshes the
    // authoritative address book before projecting them so folder filters can
    // classify contacts immediately.
    expect(beforeByName.get('Alice')).toMatchObject({ contact: true, mutualContact: true })
    expect(beforeByName.get('Bob')).toMatchObject({ contact: undefined, mutualContact: undefined })

    const firstSnapshot = await rpc.getContacts()
    expect(firstSnapshot.users).toMatchObject([
      { _: 'user', firstName: 'Alice', contact: true, mutualContact: true },
    ])

    const afterFirstSnapshot = await rpc.getUsers({
      _: 'users.getUsers',
      id: [
        { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ZERO },
        { _: 'inputUser', userId: rpc.peerTlId('bob'), accessHash: Long.ZERO },
      ],
    }) as tl.RawUser[]
    expect(afterFirstSnapshot[0]).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(afterFirstSnapshot[1]).toMatchObject({ firstName: 'Bob', contact: undefined, mutualContact: undefined })

    platform.contactIds = ['bob']
    await rpc.getContacts()
    const afterReplacement = await rpc.getUsers({
      _: 'users.getUsers',
      id: [
        { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ZERO },
        { _: 'inputUser', userId: rpc.peerTlId('bob'), accessHash: Long.ZERO },
      ],
    }) as tl.RawUser[]
    expect(afterReplacement[0]).toMatchObject({ firstName: 'Alice', contact: undefined, mutualContact: undefined })
    expect(afterReplacement[1]).toMatchObject({ firstName: 'Bob', contact: true, mutualContact: true })

    platform.contactIds = []
    const emptySnapshot = await rpc.getContacts()
    expect(emptySnapshot).toMatchObject({ contacts: [], users: [], savedCount: 0 })
    const afterEmptySnapshot = await rpc.getUsers({
      _: 'users.getUsers',
      id: [{ _: 'inputUser', userId: rpc.peerTlId('bob'), accessHash: Long.ZERO }],
    }) as tl.RawUser[]
    expect(afterEmptySnapshot[0]).toMatchObject({ firstName: 'Bob', contact: undefined, mutualContact: undefined })
  })

  it('backs off a failed contacts hydration across dialog RPCs', async () => {
    const platform = new DialogTestPlatform()
    platform.contactIds = ['alice']
    const getContacts = vi.spyOn(platform, 'getContacts').mockRejectedValue(new Error('contacts unavailable'))
    const rpc = new DialogRpc(platform, session, defaultStore)

    await rpc.getDialogs(getDialogsRequest())
    await rpc.getDialogs(getDialogsRequest())
    await rpc.getPinnedDialogs(0)

    expect(getContacts).toHaveBeenCalledTimes(1)
    getContacts.mockRestore()
  })

  it('hydrates contact flags on cold-start history, peer dialogs, and user RPCs before getDialogs', async () => {
    const platform = new DialogTestPlatform()
    platform.contactIds = ['alice']
    const aliceId = await ensureUserId('alice', 'Alice')
    const bobId = await ensureUserId('bob', 'Bob')
    await ensureUserId(session.userId, 'Current')
    const aliceConv = { id: 'alice', kind: 'direct' as const, title: 'Alice' }
    const bobConv = { id: 'bob', kind: 'direct' as const, title: 'Bob' }
    await defaultStore.upsertConversation(session, aliceConv)
    await defaultStore.upsertConversation(session, bobConv)
    await defaultStore.ingest(session, aliceConv, {
      id: 'cold-alice-1', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_010,
      content: { parts: [{ type: 'text', text: 'cold start dm' }] },
    })

    // Cold-start getHistory without calling getDialogs or getContacts first.
    const historyRpc = new DialogRpc(platform, session, defaultStore)
    const history = await historyRpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    expect(history.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === aliceId))
      .toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })

    // Cold-start getPeerDialogs without calling getDialogs or getContacts first.
    const peerDialogsRpc = new DialogRpc(platform, session, defaultStore)
    const peerDialogs = await peerDialogsRpc.getPeerDialogs({
      _: 'messages.getPeerDialogs',
      peers: [
        { _: 'inputDialogPeer', peer: { _: 'inputPeerUser', userId: aliceId, accessHash: Long.ZERO } },
        { _: 'inputDialogPeer', peer: { _: 'inputPeerUser', userId: bobId, accessHash: Long.ZERO } },
      ],
    })
    expect(peerDialogs.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === aliceId))
      .toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(peerDialogs.users.find((u): u is tl.RawUser => u._ === 'user' && u.id === bobId))
      .toMatchObject({ firstName: 'Bob', contact: undefined, mutualContact: undefined })

    // Cold-start getUsers / getFullUser without calling getDialogs or getContacts first.
    const userRpc = new DialogRpc(platform, session, defaultStore)
    const users = await userRpc.getUsers({
      _: 'users.getUsers',
      id: [
        { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
        { _: 'inputUser', userId: bobId, accessHash: Long.ZERO },
      ],
    }) as tl.RawUser[]
    expect(users[0]).toMatchObject({ firstName: 'Alice', contact: true, mutualContact: true })
    expect(users[1]).toMatchObject({ firstName: 'Bob', contact: undefined, mutualContact: undefined })
  })

  it('sends exactly once per random ID and exposes the outgoing message in history', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    const aliceId = await ensureUserId('alice')
    const request = sendMessageRequest(aliceId)

    const first = await rpc.sendMessage(request) as tl.RawUpdates
    const duplicate = await rpc.sendMessage(request) as tl.RawUpdates
    expect(duplicate).toEqual(first)
    expect(first).toMatchObject({
      _: 'updates', seq: 0,
      updates: [
        { _: 'updateMessageID', randomId: request.randomId },
        {
          _: 'updateNewMessage', ptsCount: 1,
          message: { _: 'message', out: true, message: request.message },
        },
      ],
    })
    const sentId = (first.updates[0] as tl.RawUpdateMessageID).id

    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const sent = history.messages.filter((message) => message._ === 'message' && message.message === request.message)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ _: 'message', id: sentId, out: true })
    expect(() => wireRoundTrip(first)).not.toThrow()
  })

  it('maps permanent platform send rejection to a non-retryable MTProto error', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getContacts()
    const aliceId = rpc.peerTlId('alice')
    const send = vi.spyOn(platform, 'sendMessage')
      .mockRejectedValueOnce(new IMMessageSendRejectedError(
        'permission-denied',
        'QQNT bridge 403: QQ message send rejected',
      ))
      .mockRejectedValueOnce(new Error('QQNT bridge 500: temporary send failure'))

    await expect(rpc.sendMessage(sendMessageRequest(aliceId, {
      randomId: Long.fromNumber(12_001),
    }))).rejects.toMatchObject({ code: 403, text: 'CHAT_WRITE_FORBIDDEN' })
    await expect(rpc.sendMessage(sendMessageRequest(aliceId, {
      randomId: Long.fromNumber(12_002),
    }))).rejects.toThrow('QQNT bridge 500: temporary send failure')
    send.mockRejectedValueOnce(new IMMessageSendRejectedError(
      'platform-rejected',
      'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
    ))
    await expect(rpc.sendMessage(sendMessageRequest(aliceId, {
      randomId: Long.fromNumber(12_003),
    }))).rejects.toMatchObject({
      code: 400,
      text: 'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
    })
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('resolves a reply from the message target loaded into the active dialog', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    const aliceId = await ensureUserId('alice')
    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const target = history.messages.find((message) =>
      message._ === 'message' && message.message === 'Hey there!')
    expect(target).toMatchObject({ _: 'message' })

    await rpc.sendMessage(sendMessageRequest(aliceId, {
      randomId: Long.fromNumber(1235),
      replyTo: { _: 'inputReplyToMessage', replyToMsgId: target!.id },
    }))

    expect(platform.lastInput).toMatchObject({ replyToId: '1' })
  })

  it('passes a stable native sequence with replies whose opaque platform ID may change', async () => {
    const platform = new DialogTestPlatform()
    platform.addMessage('alice', {
      id: 'old-account-view-id', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_010,
      content: { parts: [{ type: 'text', text: 'stable reply target' }] },
      metadata: { qqMsgSeq: '571' },
    })
    const rpc = new DialogRpc(platform, session, defaultStore)
    const aliceId = await ensureUserId('alice')
    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const target = history.messages.find((message) =>
      message._ === 'message' && message.message === 'stable reply target')
    expect(target).toMatchObject({ _: 'message' })

    await rpc.sendMessage(sendMessageRequest(aliceId, {
      randomId: Long.fromNumber(1236),
      replyTo: { _: 'inputReplyToMessage', replyToMsgId: target!.id },
    }))

    expect(platform.lastInput).toMatchObject({
      replyToId: 'old-account-view-id',
      replyToNativeSequence: '571',
    })
  })

  it('maps Telegram mention-name entities to opaque platform users and back', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs(getDialogsRequest())
    const aliceId = rpc.peerTlId('alice')
    const bobId = rpc.peerTlId('bob')
    const sent = await rpc.sendMessage(sendMessageRequest(aliceId, {
      message: 'hello @Bob', randomId: Long.fromNumber(998),
      entities: [{
        _: 'inputMessageEntityMentionName', offset: 6, length: 4,
        userId: { _: 'inputUser', userId: bobId, accessHash: Long.ZERO },
      }],
    })) as tl.RawUpdates
    const sentId = (sent.updates[0] as tl.RawUpdateMessageID).id

    expect(platform.lastInput).toEqual({ parts: [{
      type: 'text', text: 'hello @Bob',
      entities: [{ type: 'mention', offset: 6, length: 4, userId: 'bob' }],
    }], replyToId: undefined })
    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const message = history.messages.find((item) => item._ === 'message' && item.id === sentId)
    expect(message).toMatchObject({
      _: 'message',
      entities: [{ _: 'messageEntityMentionName', offset: 6, length: 4, userId: bobId }],
    })
  })

  it('resolves Telegram username mention entities to opaque platform users', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getContacts()
    const aliceId = rpc.peerTlId('alice')
    const bobId = rpc.peerTlId('bob')
    const text = 'hello @BoB and @missing'
    const sent = await rpc.sendMessage(sendMessageRequest(aliceId, {
      message: text, randomId: Long.fromNumber(999),
      entities: [
        { _: 'messageEntityMention', offset: text.indexOf('@BoB'), length: '@BoB'.length },
        { _: 'messageEntityMention', offset: text.indexOf('@missing'), length: '@missing'.length },
      ],
    })) as tl.RawUpdates
    const sentId = (sent.updates[0] as tl.RawUpdateMessageID).id

    expect(platform.lastInput).toEqual({ parts: [{
      type: 'text', text,
      entities: [{ type: 'mention', offset: text.indexOf('@BoB'), length: '@BoB'.length, userId: 'bob' }],
    }], replyToId: undefined })
    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const message = history.messages.find((item) => item._ === 'message' && item.id === sentId)
    expect(message).toMatchObject({
      _: 'message',
      entities: [{
        _: 'messageEntityMentionName', offset: text.indexOf('@BoB'), length: '@BoB'.length, userId: bobId,
      }],
    })
  })

  it('refreshes contacts before resolving a username absent from loaded dialogs', async () => {
    class ContactsOnlyMentionPlatform extends DialogTestPlatform {
      override async getDialogs(): Promise<IMDialogPage> {
        const page = await super.getDialogs()
        return { dialogs: page.dialogs.filter((dialog) => dialog.conversation.id === 'alice') }
      }
    }
    const platform = new ContactsOnlyMentionPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs(getDialogsRequest())
    const aliceId = rpc.peerTlId('alice')
    const text = 'hello @BoB and @missing'

    await rpc.sendMessage(sendMessageRequest(aliceId, {
      message: text, randomId: Long.fromNumber(1_001),
      entities: [
        { _: 'messageEntityMention', offset: text.indexOf('@BoB'), length: '@BoB'.length },
        { _: 'messageEntityMention', offset: text.indexOf('@missing'), length: '@missing'.length },
      ],
    }))

    expect(platform.lastInput).toMatchObject({ parts: [{
      type: 'text', text,
      entities: [{ type: 'mention', offset: text.indexOf('@BoB'), length: '@BoB'.length, userId: 'bob' }],
    }] })
  })

  it('infers known @username text without mistaking email addresses or unknown users for mentions', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getContacts()
    const aliceId = rpc.peerTlId('alice')
    const text = 'hi @BoB, email a@bob.test and ping @missing'
    await rpc.sendMessage(sendMessageRequest(aliceId, {
      message: text, randomId: Long.fromNumber(1_000), entities: [],
    }))

    expect(platform.lastInput).toEqual({ parts: [{
      type: 'text', text,
      entities: [{ type: 'mention', offset: text.indexOf('@BoB'), length: '@BoB'.length, userId: 'bob' }],
    }], replyToId: undefined })
  })

  it('exposes plain platform links as clickable Telegram entities through serialized history', async () => {
    const platform = new DialogTestPlatform()
    const first = '😀 docs: https://example.com/a_(b).'
    const qqGroupUrl = 'https://qm.qq.com/cgi-bin/qm/qr?k=Abc%2BDef%2Fghi%3D%3D&authKey=tok%252Fvalue%253D&noverify=0'
    const second = `官网 ${qqGroupUrl}，@Bob`
    platform.addMessage('alice', {
      id: 'linked', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_225,
      content: { parts: [
        { type: 'text', text: first },
        {
          type: 'text', text: second,
          entities: [{ type: 'mention', offset: second.indexOf('@Bob'), length: 4, userId: 'bob' }],
        },
      ] },
    })
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs(getDialogsRequest())

    const history = wireRoundTrip(
      await rpc.getHistory(getHistoryRequest(rpc.peerTlId('alice'))),
    ) as tl.messages.RawMessages
    const message = history.messages.find(
      (item) => item._ === 'message' && item.message.includes('example.com'),
    ) as tl.RawMessage
    const text = `${first}\n${second}`

    expect(message.message).toBe(text)
    expect(message.entities).toEqual([
      {
        _: 'messageEntityUrl', offset: text.indexOf('https://'),
        length: 'https://example.com/a_(b)'.length,
      },
      {
        _: 'messageEntityUrl', offset: text.indexOf(qqGroupUrl), length: qqGroupUrl.length,
      },
      {
        _: 'messageEntityMentionName', offset: text.indexOf('@Bob'), length: 4,
        userId: rpc.peerTlId('bob'),
      },
    ])
  })

  it('separates adjacent links and mentions without linking filenames or dot-separated prose', async () => {
    const platform = new DialogTestPlatform()
    const prose = '我想到隔壁有人用.net写东西后aot并且导出C符号入口点给cpp乃至Java用'
    const text = `地址 http://aaa.com@某个群友，附件 这不是一个链接啊.zip，讨论 ${prose}`
    const mentionOffset = text.indexOf('@')
    platform.addMessage('alice', {
      id: 'link-boundaries', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_230,
      content: { parts: [{
        type: 'text', text,
        entities: [{ type: 'mention', offset: mentionOffset, length: '@某个群友'.length, userId: 'bob' }],
      }] },
    })
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs(getDialogsRequest())

    const history = wireRoundTrip(
      await rpc.getHistory(getHistoryRequest(rpc.peerTlId('alice'))),
    ) as tl.messages.RawMessages
    const message = history.messages.find(
      (item) => item._ === 'message' && item.message === text,
    ) as tl.RawMessage

    expect(message.entities).toEqual([
      {
        _: 'messageEntityUrl', offset: text.indexOf('http://'), length: 'http://aaa.com'.length,
      },
      {
        _: 'messageEntityMentionName', offset: mentionOffset, length: '@某个群友'.length,
        userId: rpc.peerTlId('bob'),
      },
    ])
  })

  it('maps platform inline custom emoji entities to Telegram documents and back', async () => {
    const platform = new DialogTestPlatform()
    const definition = {
      key: '1:14', title: 'QQ 微笑',
      presentation: {
        type: 'custom' as const, alt: '🙂',
        resource: {
          version: 1, format: 'static' as const, mimeType: 'image/png' as const,
          width: 32, height: 32, size: 3, locator: { faceId: '14' },
        },
      },
    }
    platform.addMessage('alice', {
      id: 'face', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_300,
      content: { parts: [{
        type: 'text', text: '🙂',
        entities: [{ type: 'custom-emoji', offset: 0, length: 2, definition }],
      }] },
    })
    const reactions = new ReactionRpc(platform, session, defaultDatabase)
    const rpc = new DialogRpc(platform, session, defaultStore, {
        dcId: 1,
        reactions: reactions,
      })
    await rpc.getDialogs(getDialogsRequest())
    const aliceId = rpc.peerTlId('alice')
    const history = await rpc.getHistory(getHistoryRequest(aliceId)) as tl.messages.RawMessages
    const face = history.messages.find((item) => item._ === 'message' && item.message === '🙂') as tl.RawMessage
    expect(face.entities).toMatchObject([{
      _: 'messageEntityCustomEmoji', offset: 0, length: 2,
    }])
    const documentId = (face.entities![0] as any).documentId as Long
    const [document] = rpc.getCustomEmojiDocuments({
      _: 'messages.getCustomEmojiDocuments', documentId: [documentId],
    })
    expect(document.attributes).toContainEqual(expect.objectContaining({
      _: 'documentAttributeCustomEmoji', alt: '🙂',
    }))

    await rpc.sendMessage(sendMessageRequest(aliceId, {
      message: '🙂', randomId: Long.fromNumber(999),
      entities: [{ _: 'messageEntityCustomEmoji', offset: 0, length: 2, documentId }],
    }))
    expect(platform.lastInput).toMatchObject({ parts: [{
      type: 'text', text: '🙂',
      entities: [{ type: 'custom-emoji', offset: 0, length: 2, definition: { key: '1:14' } }],
    }] })
  })

  it('validates send capabilities, text length, scheduling, and unknown peers', async () => {
    const platform = new DialogTestPlatform()
    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getContacts()
    const aliceId = rpc.peerTlId('alice')

    await expect(rpc.sendMessage(sendMessageRequest(aliceId, { message: '' })))
      .rejects.toMatchObject({ code: 400, text: 'MESSAGE_EMPTY' })
    await expect(rpc.sendMessage(sendMessageRequest(aliceId, { message: 'x'.repeat(4097), randomId: Long.fromNumber(2) })))
      .rejects.toMatchObject({ code: 400, text: 'MESSAGE_TOO_LONG' })
    await expect(rpc.sendMessage(sendMessageRequest(aliceId, { scheduleDate: 1_800_000_000, randomId: Long.fromNumber(3) })))
      .rejects.toMatchObject({ code: 400, text: 'SCHEDULED_MESSAGES_UNAVAILABLE' })
    await expect(rpc.sendMessage(sendMessageRequest(123456, { randomId: Long.fromNumber(4) })))
      .rejects.toMatchObject({ code: 400, text: 'PEER_ID_INVALID' })

    const disabled: IMPlatform = {
      ...platform,
      capabilities: { ...platform.capabilities, send: { ...platform.capabilities.send, text: false } },
      subscribe: platform.subscribe.bind(platform),
      sendMessage: platform.sendMessage.bind(platform),
      getDialogs: platform.getDialogs.bind(platform),
      getHistory: platform.getHistory.bind(platform),
      getUser: platform.getUser.bind(platform),
    }
    await expect(new DialogRpc(disabled, session, defaultStore).sendMessage(sendMessageRequest(aliceId)))
      .rejects.toMatchObject({ code: 400, text: 'MESSAGE_SEND_UNAVAILABLE' })
  })

  it('keeps channel and user IDs independent when their platform IDs are identical', async () => {
    const collisionId = '1002974327'
    const conversation = { id: collisionId, kind: 'group' as const, title: 'Colliding QQ group' }
    const message: IMMessage = {
      id: 'group-message', conversationId: collisionId, senderId: collisionId,
      sender: { id: collisionId, firstName: 'Colliding QQ user' },
      timestamp: 1_700_000_000, content: { parts: [{ type: 'text', text: 'first chat history' }] },
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: message }] } },
      async getHistory() { return { messages: [message] } },
      async getUser(_session, id) { return { id, firstName: 'Colliding QQ user' } },
    }
    const rpc = new DialogRpc(platform, session, defaultStore)
    const row = {
      id: 42, platformId: session.platformId, platformUserId: collisionId,
      firstName: 'Colliding QQ user', lastName: null, username: null, avatar: null,
      metadata: {}, updatedAt: new Date(),
    }
    await defaultDatabase.create('mtproto_im_user', row)
    rpc.state.registerUser(row)

    const channelId = peerStableId(collisionId)
    const history = await rpc.getHistory({
      _: 'messages.getHistory',
      peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ONE },
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
      maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawMessages
    const [user] = await rpc.getUsers({
      _: 'users.getUsers', id: [{ _: 'inputUser', userId: 42, accessHash: Long.ONE }],
    })

    expect(history.messages).toMatchObject([{
      _: 'message', peerId: { _: 'peerChannel', channelId }, message: 'first chat history',
      fromId: { _: 'peerUser', userId: 42 },
    }])
    expect(history.chats).toMatchObject([{ _: 'channel', id: channelId, title: 'Colliding QQ group' }])
    expect(user).toMatchObject({ _: 'user', id: 42, firstName: 'Colliding QQ user' })
    expect(() => wireRoundTrip(history)).not.toThrow()
  })

  it('rejects unknown peers and platforms without history support', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    await expect(rpc.getHistory(getHistoryRequest(123456))).rejects.toMatchObject({
      code: 400, text: 'PEER_ID_INVALID',
    } satisfies Partial<RpcError>)

    const platform: IMPlatform = {
      capabilities: {
        history: false,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 100, maxMedia: 0 },
        conversations: { groups: false, channels: false, subchannels: false },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
    }
    const empty = await createTestDialogStore()
    try {
      await expect(new DialogRpc(platform, session, empty.store).getDialogs(getDialogsRequest())).resolves.toMatchObject({
        _: 'messages.dialogs', dialogs: [],
      })
    } finally {
      await empty.dispose()
    }
  })

  it('mutes persisted users that never materialized a conversation', async () => {
    const ghost = {
      id: 4242, platformId: session.platformId, platformUserId: 'ghost-user',
      firstName: 'Ghost', lastName: null, username: null, avatar: null, metadata: {},
    }
    let nextId = 9000
    const store: any = {
      peerRevision: 7,
      listConversations: vi.fn(async () => []),
      listDialogs: vi.fn(async () => []),
      readDialogs: vi.fn(async () => []),
      ingestDialogs: vi.fn(async () => undefined),
      getUser: vi.fn(async (_platformId: string, id: string) => id === session.userId ? {
        id: 1, platformId: session.platformId, platformUserId: session.userId,
        firstName: 'Current', lastName: null, username: null, avatar: null, metadata: {},
      } : undefined),
      readUsers: vi.fn(async (_platformId: string, ids: string[]) => ids.map((id) => ({
        ...ghost, id: nextId++, platformUserId: id, firstName: id,
      }))),
      upsertUsers: vi.fn(async (_session: PlatformSession, users: IMUser[]) => users.map((user) => ({
        ...ghost, id: nextId++, platformUserId: user.id, firstName: user.firstName,
      }))),
      getUserByTlId: vi.fn(async (_platformId: string, id: number) => id === ghost.id ? ghost : undefined),
      readProjectedByPlatformIds: vi.fn(async () => []),
      findProjectedByPlatformId: vi.fn(async () => undefined),
      countUnreadMentionsMany: vi.fn(async () => new Map()),
      countUnreadMentions: vi.fn(async () => 0),
      listUnreadMentionIds: vi.fn(async () => new Set()),
    }
    const rpc = new DialogRpc(new DialogTestPlatform(), session, store)
    const peer = {
      _: 'inputNotifyPeer' as const,
      peer: { _: 'inputPeerUser' as const, userId: ghost.id, accessHash: Long.ONE },
    }

    await expect(rpc.getNotifySettings({ _: 'account.getNotifySettings', peer }))
      .resolves.toMatchObject({ _: 'peerNotifySettings' })
    expect(store.getUserByTlId).toHaveBeenCalledWith(session.platformId, ghost.id)
    await expect(rpc.updateNotifySettings({
      _: 'account.updateNotifySettings', peer,
      settings: { _: 'inputPeerNotifySettings', muteUntil: 0 },
    })).resolves.toMatchObject({
      peer: { _: 'notifyPeer', peer: { _: 'peerUser', userId: ghost.id } },
    })
  })

  it('rejects notification settings for peers that are not known users', async () => {
    const rpc = new DialogRpc(new DialogTestPlatform(), session, defaultStore)
    await expect(rpc.getNotifySettings({
      _: 'account.getNotifySettings',
      peer: {
        _: 'inputNotifyPeer',
        peer: { _: 'inputPeerUser', userId: 987654321, accessHash: Long.ONE },
      },
    })).rejects.toMatchObject({ code: 400, text: 'PEER_ID_INVALID' } satisfies Partial<RpcError>)
  })

  it('bounds the per-device message indexes when the store can answer a miss', () => {
    const { messageToTl, tlToMessage, messageOutgoingByTl } = new DialogRpc(new DialogTestPlatform(), session, {} as MessageStore).state.index
    for (const map of [messageToTl, tlToMessage, messageOutgoingByTl]) {
      expect(map.limit).toBeGreaterThan(0)
      expect(Number.isFinite(map.limit)).toBe(true)
    }
  })

  it('serves commonChatsCount and paginates messages.getCommonChats descending by chat id', async () => {
    const perms = {
      manageConversation: false, manageMembers: true, deleteAnyMessage: false,
      editAnyMessage: false, pinMessages: false, inviteMembers: true,
    }
    const groupMembers: Record<string, string[]> = {
      'group-1': ['me', 'alice', 'bob'],
      'group-2': ['me', 'alice'],
      'group-3': ['me', 'alice'],
      'group-4': ['me', 'bob'],
    }
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: true },
        members: { list: true, administrators: true, permissions: true },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getHistory() { return { messages: [] } },
      async getDialogs() {
        return {
          dialogs: [
            { conversation: { id: 'alice', kind: 'direct' as const, title: 'Alice' }, unreadCount: 0 },
            { conversation: { id: 'bob', kind: 'direct' as const, title: 'Bob' }, unreadCount: 0 },
            { conversation: { id: 'group-1', kind: 'group' as const, title: 'Group 1', selfRole: 'owner' as const, selfPermissions: perms }, unreadCount: 0 },
            { conversation: { id: 'group-2', kind: 'group' as const, title: 'Group 2' }, unreadCount: 0 },
            { conversation: { id: 'group-3', kind: 'group' as const, title: 'Group 3' }, unreadCount: 0 },
            { conversation: { id: 'group-4', kind: 'group' as const, title: 'Group 4' }, unreadCount: 0 },
          ],
        }
      },
      async getConversationMember(_session, conversation, userId) {
        if (!(groupMembers[conversation.id] ?? []).includes(userId)) return null
        return {
          user: { id: userId, firstName: userId },
          role: userId === 'me' ? 'owner' as const : 'member' as const,
          permissions: perms,
        }
      },
      async getConversationMembers(_session, conversation) {
        const ids = groupMembers[conversation.id] ?? []
        return {
          members: ids.map((id) => ({
            user: { id, firstName: id },
            role: id === 'me' ? 'owner' as const : 'member' as const,
            permissions: perms,
          })),
          total: ids.length,
        }
      },
      async moderateConversationMember(_session, conversation, userId, action) {
        if (action.type === 'kick') {
          groupMembers[conversation.id] = (groupMembers[conversation.id] ?? []).filter((id) => id !== userId)
        }
      },
    }

    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    })

    for (const groupId of ['group-1', 'group-2', 'group-3', 'group-4']) {
      await rpc.getChannelParticipants({
        _: 'channels.getParticipants',
        channel: { _: 'inputChannel', channelId: rpc.peerTlId(groupId), accessHash: Long.ONE },
        filter: { _: 'channelParticipantsRecent' },
        offset: 0, limit: 100, hash: Long.ZERO,
      })
    }

    const aliceInput: tl.TypeInputUser = { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ONE }
    const bobInput: tl.TypeInputUser = { _: 'inputUser', userId: rpc.peerTlId('bob'), accessHash: Long.ONE }

    const selfFull = await rpc.getFullUser({ _: 'users.getFullUser', id: { _: 'inputUserSelf' } })
    expect(selfFull.fullUser.commonChatsCount).toBe(0)
    expect(await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: { _: 'inputUserSelf' }, maxId: 0, limit: 100,
    })).toEqual({ _: 'messages.chats', chats: [] })

    expect((await rpc.getFullUser({ _: 'users.getFullUser', id: aliceInput })).fullUser.commonChatsCount).toBe(3)
    expect((await rpc.getFullUser({ _: 'users.getFullUser', id: bobInput })).fullUser.commonChatsCount).toBe(2)

    const expectedAliceIds = ['group-1', 'group-2', 'group-3']
      .map((id) => rpc.peerTlId(id))
      .sort((a, b) => b - a)

    const allAlice = await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: aliceInput, maxId: 0, limit: 10,
    })
    expect(allAlice._).toBe('messages.chats')
    expect(allAlice.chats.map((chat) => chat.id)).toEqual(expectedAliceIds)

    const page1 = await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: aliceInput, maxId: 0, limit: 2,
    })
    expect(page1).toMatchObject({ _: 'messages.chatsSlice', count: 3 })
    expect(page1.chats.map((chat) => chat.id)).toEqual(expectedAliceIds.slice(0, 2))

    const page2 = await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: aliceInput, maxId: page1.chats[1].id, limit: 2,
    })
    expect(page2).toMatchObject({ _: 'messages.chatsSlice', count: 3 })
    expect(page2.chats.map((chat) => chat.id)).toEqual(expectedAliceIds.slice(2))

    const page3 = await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: aliceInput, maxId: page2.chats[0].id, limit: 2,
    })
    expect(page3).toMatchObject({ _: 'messages.chatsSlice', count: 3, chats: [] })

    await rpc.editChannelBanned({
      _: 'channels.editBanned',
      channel: { _: 'inputChannel', channelId: rpc.peerTlId('group-1'), accessHash: Long.ONE },
      participant: { _: 'inputPeerUser', userId: rpc.peerTlId('alice'), accessHash: Long.ONE },
      bannedRights: { _: 'chatBannedRights', viewMessages: true, untilDate: 0 },
    })
    expect((await rpc.getFullUser({ _: 'users.getFullUser', id: aliceInput })).fullUser.commonChatsCount).toBe(2)

    await expect(rpc.getCommonChats({
      _: 'messages.getCommonChats',
      userId: { _: 'inputUser', userId: 999999999, accessHash: Long.ZERO },
      maxId: 0, limit: 20,
    })).rejects.toMatchObject({ code: 400, text: 'USER_ID_INVALID' } satisfies Partial<RpcError>)
    await expect(rpc.getCommonChats({
      _: 'messages.getCommonChats',
      userId: { _: 'inputUserEmpty' },
      maxId: 0, limit: 20,
    })).rejects.toMatchObject({ code: 400, text: 'USER_ID_INVALID' } satisfies Partial<RpcError>)
  })

  it('merges optional platform getCommonConversations results and folds subchannels to their parent', async () => {
    const platform: IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: true },
      },
      async subscribe() { return () => {} },
      async sendMessage() { throw new Error('unused') },
      async getHistory() { return { messages: [] } },
      async getDialogs() {
        return {
          dialogs: [
            { conversation: { id: 'alice', kind: 'direct' as const, title: 'Alice' }, unreadCount: 0 },
            { conversation: { id: 'guild-1', kind: 'channel' as const, title: 'Guild 1' }, unreadCount: 0 },
            { conversation: { id: 'topic-1', kind: 'channel' as const, parentId: 'guild-1', title: 'Topic 1' }, unreadCount: 0 },
          ],
        }
      },
      async getCommonConversations(_session, userId) {
        return userId === 'alice' ? ['alice', 'topic-1', 'guild-1'] : []
      },
    }

    const rpc = new DialogRpc(platform, session, defaultStore)
    await rpc.getDialogs({
      _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
      offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
    })
    const aliceInput: tl.TypeInputUser = { _: 'inputUser', userId: rpc.peerTlId('alice'), accessHash: Long.ONE }
    const full = await rpc.getFullUser({ _: 'users.getFullUser', id: aliceInput })
    expect(full.fullUser.commonChatsCount).toBe(1)

    const common = await rpc.getCommonChats({
      _: 'messages.getCommonChats', userId: aliceInput, maxId: 0, limit: 50,
    })
    expect(common).toMatchObject({ _: 'messages.chats' })
    expect(common.chats.map((chat) => chat.id)).toEqual([rpc.peerTlId('guild-1')])
  })

  it('commits local read sync and returns affected pts even when upstream markRead rejects', async () => {
    const platform = new DialogTestPlatform()
    vi.spyOn(platform, 'markRead').mockRejectedValue(new Error('QQNT mark-read timeout'))
    const localEvents: Array<import('./platform.js').IMEvent> = []
    const aliceId = await ensureUserId('alice')
    const rpc = new DialogRpc(platform, session, defaultStore, {
      dcId: 1,
      onLocalEvent: async (_session, event) => {
        localEvents.push(event)
        return {
          _: 'updates',
          updates: [{
            _: 'updateReadHistoryInbox',
            peer: { _: 'peerUser', userId: aliceId },
            maxId: 2, stillUnreadCount: 0, pts: 9, ptsCount: 1,
          }],
          users: [], chats: [], date: 100, seq: 9,
        }
      },
    })
    const peer = { _: 'inputPeerUser' as const, userId: await ensureUserId('alice'), accessHash: Long.ZERO }
    const history = await rpc.getHistory(getHistoryRequest(peer.userId)) as tl.messages.RawMessages
    const newest = history.messages[0] as tl.RawMessage

    await expect(rpc.readHistory({ _: 'messages.readHistory', peer, maxId: newest.id }))
      .resolves.toEqual({ _: 'messages.affectedMessages', pts: 9, ptsCount: 1 })
    expect(localEvents).toEqual([{ type: 'read', conversationId: 'alice', upToMessageId: '2' }])
  })

  it('acknowledges account-level messages.readMessageContents and notifies mention publisher', async () => {
    const platform = new DialogTestPlatform()
    const directMessage: IMMessage = {
      id: 'dm-mention-1', conversationId: 'alice', senderId: 'alice', timestamp: 1_700_000_500,
      content: { parts: [{ type: 'text', text: 'voice or mention content' }] },
    }
    platform.addMessage('alice', directMessage)
    const unreadMentions = new Set<number>([101])
    const store = {
      peerRevision: 1,
      getUser: vi.fn(async (_platformId: string, id: string) => ({
        id: id === session.userId ? 1 : 2,
        platformId: session.platformId,
        platformUserId: id,
        firstName: id === session.userId ? 'Current' : 'Alice',
        lastName: null,
        username: id === session.userId ? null : 'alice',
        avatar: null,
        metadata: {},
      })),
      listConversations: vi.fn(async () => [{ id: 'alice', kind: 'direct' as const, title: 'Alice' }]),
      readUsers: vi.fn(async () => []),
      findProjectedByTlId: vi.fn(async (_sessionId: string, tlMessageId: number, _peerId?: string, kind?: string) => (
        tlMessageId === 101 && kind === 'direct'
          ? { source: directMessage, parts: [{ tlMessageId: 101, ordinal: 0 }], media: [] }
          : undefined
      )),
      markMentionIdsRead: vi.fn(async (_sessionId: string, _conversationId: string, ids: readonly number[]) => (
        ids.filter((id) => unreadMentions.delete(id))
      )),
      getUpdateState: vi.fn(async () => ({ pts: 4, qts: 0, seq: 4, date: 1_700_000_500 })),
    } as unknown as MessageStore
    const rpc = new DialogRpc(platform, session, store)
    const published: Array<{ conversationId: string, ids: number[] }> = []
    await expect(rpc.readMessageContents(
      { _: 'messages.readMessageContents', id: [101] },
      undefined,
      async (_session, conversation, ids) => {
        published.push({ conversationId: conversation.id, ids: [...ids] })
        return { pts: 4, ptsCount: ids.length }
      },
    )).resolves.toEqual({ _: 'messages.affectedMessages', pts: 4, ptsCount: 1 })
    expect(published).toEqual([{ conversationId: 'alice', ids: [101] }])

    // Idempotent second call returns current pts with ptsCount=0 and does not republish.
    await expect(rpc.readMessageContents(
      { _: 'messages.readMessageContents', id: [101] },
      undefined,
      async (_session, conversation, ids) => {
        published.push({ conversationId: conversation.id, ids: [...ids] })
        return { pts: 5, ptsCount: ids.length }
      },
    )).resolves.toEqual({ _: 'messages.affectedMessages', pts: 4, ptsCount: 0 })
    expect(published).toHaveLength(1)
  })
})

describe('stableId', () => {
  it('is deterministic, positive, and namespaces different entities', () => {
    expect(peerStableId('alice')).toBe(peerStableId('alice'))
    expect(peerStableId('alice')).toBeGreaterThan(0)
    expect(peerStableId('alice')).toBeLessThanOrEqual(0x7fffffff)
    expect(peerStableId('alice')).not.toBe(stableId('message:alice'))
  })
})
