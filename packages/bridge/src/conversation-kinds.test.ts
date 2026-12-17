import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import type { ServerConnection } from '@mtproto-relay/mtproto'
import { CANCELLED_MESSAGE_ID, DialogRpc } from './rpc/index.js'
import { peerTlSeed, stableId } from './util/ids.js'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import { ReactionRpc } from './reaction-rpc.js'
import { IMMessageTargetUnavailableError } from './platform.js'
import type { IMConversation, IMEvent, IMMessage, IMMessageTarget, IMPlatform, IMReactionActorPageRequest, PlatformSession } from './platform.js'

const session: PlatformSession = {
  platformSessionId: 'kinds-session', platformId: 'kinds', userId: 'self', credentials: {}, metadata: {},
}

function peerTlId(peerId: string): number {
  return stableId(peerTlSeed(session.platformSessionId, peerId))
}

const ownerPermissions = {
  manageConversation: true, manageMembers: true, deleteAnyMessage: true,
  editAnyMessage: true, pinMessages: true, inviteMembers: true, manageAdministrators: true,
}

const conversations: IMConversation[] = [
  { id: 'direct', kind: 'direct', title: 'Direct' },
  {
    id: 'group', kind: 'group', title: 'QQ Group', selfRole: 'owner', selfPermissions: ownerPermissions,
    metadata: { participantsCount: 23 },
  },
  {
    id: 'parent-channel', kind: 'channel', title: 'Discord / general', parentId: 'category', spaceId: 'guild',
    selfRole: 'owner', selfPermissions: ownerPermissions,
    metadata: { participantsCount: 42 },
  },
  {
    id: 'subchannel', kind: 'channel', title: 'Discord / support', parentId: 'parent-channel', spaceId: 'guild',
    selfRole: 'owner', selfPermissions: ownerPermissions,
    metadata: { participantsCount: 42 },
  },
]

function source(conversation: IMConversation): IMMessage {
  return {
    id: `message-${conversation.id}`, conversationId: conversation.id,
    senderId: conversation.kind === 'direct' ? conversation.id : `sender-${conversation.id}`,
    timestamp: conversations.indexOf(conversation) + 1,
    content: { parts: [{ type: 'text', text: conversation.title }] },
  }
}

const sentTargets: string[] = []
const sentInputs: Array<import('./platform.js').IMMessageInput> = []
const actionCalls: string[] = []
const forwardOptions: import('./platform.js').IMForwardMessagesOptions[] = []
const subdialogCalls: Array<{ parentId: string, limit?: number, afterId?: string }> = []
const memberRoleCalls: Array<{ conversationId: string, userId: string, role: 'administrator' | 'member' }> = []
const platform: IMPlatform = {
  capabilities: {
    history: true,
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
    conversations: { groups: true, channels: true, subchannels: true },
    members: { list: true, administrators: true, permissions: true, updateRoles: true },
    messageActions: {
      delete: { own: { supported: true, maxAgeSeconds: 120 }, others: { supported: true } },
      edit: { mode: 'native' }, forward: { mode: 'native', preservesAuthor: true },
    },
  },
  async subscribe() { return () => {} },
  async getDialogs() {
    return { dialogs: conversations.map((conversation) => ({ conversation, unreadCount: 0, lastMessage: source(conversation) })) }
  },
  async getSubdialogs(_session, parent, query) {
    subdialogCalls.push({ parentId: parent.id, limit: query?.limit, afterId: query?.afterId })
    const children = conversations.filter((conversation) => conversation.parentId === parent.id)
    return {
      dialogs: children.map((conversation) => ({ conversation, unreadCount: 0, lastMessage: source(conversation) })),
      total: children.length,
    }
  },
  async getHistory(_session, target) {
    const conversation = conversations.find((item) => item.id === target.id)!
    return { messages: [source(conversation)] }
  },
  async getUser(_session, id) { return { id, firstName: id } },
  async getConversationMembers(_session, target) {
    if (target.id === 'direct') return { members: [], total: 0 }
    const permissions = (admin: boolean) => ({
      manageConversation: admin, manageMembers: admin, deleteAnyMessage: admin,
      editAnyMessage: admin, pinMessages: admin, inviteMembers: true, manageAdministrators: false,
    })
    return {
      total: 3,
      members: [
        { user: { id: 'self', firstName: 'Self' }, role: 'owner' as const, permissions: permissions(true) },
        { user: { id: 'alice', firstName: 'Alice' }, role: 'administrator' as const, permissions: permissions(true) },
        { user: { id: 'bob', firstName: 'Bob' }, role: 'member' as const, permissions: permissions(false) },
      ],
    }
  },
  async getConversationMember(localSession, target, userId) {
    const page = await this.getConversationMembers!(localSession, target)
    return page.members.find((member) => member.user.id === userId) ?? null
  },
  async setConversationMemberRole(_session, target, userId, role) {
    memberRoleCalls.push({ conversationId: target.id, userId, role })
  },
  async sendMessage(_session, target, content) {
    sentTargets.push(target.id)
    sentInputs.push(content)
    return {
      id: `sent-${sentTargets.length}`, conversationId: target.id, senderId: 'self', outgoing: true,
      timestamp: 100 + sentTargets.length,
      content: { parts: content.parts.flatMap((part) => part.type === 'text' ? [part] : []) },
      replyToId: content.replyToId,
      metadata: content.replyToNativeSequence
        ? { qqReplyToMsgSeq: content.replyToNativeSequence }
        : undefined,
    }
  },
  async deleteMessages(_session, target, ids, options) {
    actionCalls.push(`delete:${target.id}:${ids.join(',')}:${options.forEveryone}`)
  },
  async editMessage(_session, target, content) {
    actionCalls.push(`edit:${target.conversationId}:${target.targetId}`)
    return {
      ...source(conversations.find((item) => item.id === target.conversationId)!),
      id: target.messageId, outgoing: true, senderId: 'self',
      content: { parts: content.parts.flatMap((part) => part.type === 'text' ? [part] : []) },
      replyToId: content.replyToId,
    }
  },
  async forwardMessages(_session, from, ids, to, options) {
    actionCalls.push(`forward:${from.id}:${ids.join(',')}:${to.id}`)
    forwardOptions.push(options ?? {})
    return ids.map((id, index) => ({
      id: `forwarded-${index}`, conversationId: to.id, senderId: 'self', outgoing: true,
      timestamp: 200 + index, content: { parts: [{ type: 'text' as const, text: `forwarded ${id}` }] },
    }))
  },
}

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  sentTargets.length = 0
  sentInputs.length = 0
  actionCalls.length = 0
  forwardOptions.length = 0
  subdialogCalls.length = 0
  memberRoleCalls.length = 0
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

async function createRpc(
  selectedPlatform: IMPlatform = platform,
  options: { publishLocalEvents?: boolean } = {},
) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  const reactions = selectedPlatform.capabilities.reactions
    ? new ReactionRpc(selectedPlatform, session, ctx.database, 1)
    : undefined
  const store = new MessageStore(ctx.database)
  const localEvents: IMEvent[] = []
  const localDeliveryOptions: Array<import('./platform-subscriptions.js').PlatformEventDeliveryOptions | undefined> = []
  const onLocalEvent = options.publishLocalEvents
    ? async (
        localSession: PlatformSession,
        event: IMEvent,
        delivery?: import('./platform-subscriptions.js').PlatformEventDeliveryOptions,
      ) => {
        localEvents.push(event)
        localDeliveryOptions.push(delivery)
        if (event.type === 'message') {
          const result = await store.ingest(localSession, event.conversation, event.message)
          return {
            _: 'updates' as const,
            updates: result.projection.map((part) => ({
              _: event.conversation.kind === 'direct'
                ? 'updateNewMessage' as const
                : 'updateNewChannelMessage' as const,
              message: { _: 'messageEmpty' as const, id: part.tlMessageId },
              pts: 12, ptsCount: 1,
            })),
            users: [], chats: [], date: event.message.timestamp, seq: 2,
          }
        } else if (event.type === 'message-delete') {
          const result = await store.deleteMessages(localSession, event.conversation, event.messageIds)
          return {
            _: 'updates' as const,
            updates: [{
              _: 'updateDeleteChannelMessages' as const,
              channelId: peerTlId(event.conversation.id),
              messages: result.tlMessageIds, pts: 11, ptsCount: result.tlMessageIds.length,
            }],
            users: [], chats: [], date: event.timestamp, seq: 1,
          }
        }
      }
    : undefined
  return {
    ctx,
    store,
    localEvents,
    localDeliveryOptions,
    rpc: new DialogRpc(selectedPlatform, session, store, {
        dcId: 1,
        reactions: reactions,
        onLocalEvent: onLocalEvent,
        authKeyId: '0011223344556677',
      }
    ),
  }
}

function dialogsRequest(): tl.messages.RawGetDialogsRequest {
  return {
    _: 'messages.getDialogs', offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' },
    limit: 100, hash: Long.ZERO,
  }
}

function historyRequest(peer: tl.TypeInputPeer): tl.messages.RawGetHistoryRequest {
  return {
    _: 'messages.getHistory', peer, offsetId: 0, offsetDate: 0, addOffset: 0,
    limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
  }
}

function roundTrip<T>(object: T): T {
  const bytes = TlBinaryWriter.serializeObject(__tlWriterMap, object as tl.TlObject)
  return new TlBinaryReader(__tlReaderMap, bytes).object() as T
}

describe('conversation kinds', () => {
  it('acknowledges an empty channel deletion without refreshing dialogs or calling the platform', async () => {
    const getDialogs = vi.spyOn(platform, 'getDialogs')
    try {
      const { rpc } = await createRpc()
      const channel = {
        _: 'inputChannel' as const,
        channelId: peerTlId('group'),
        accessHash: Long.ZERO,
      }

      await expect(rpc.deleteMessages({ _: 'channels.deleteMessages', channel, id: [] }, channel))
        .resolves.toEqual({ _: 'messages.affectedMessages', pts: 1, ptsCount: 0 })
      expect(getDialogs).not.toHaveBeenCalled()
      expect(actionCalls).toEqual([])
    } finally {
      getDialogs.mockRestore()
    }
  })

  it('acknowledges a deleted legacy projection whose platform alias is missing', async () => {
    const { ctx, rpc } = await createRpc()
    const channel = {
      _: 'inputChannel' as const,
      channelId: peerTlId('group'),
      accessHash: Long.ZERO,
    }
    const history = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: channel.channelId, accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const messageId = (history.messages[0] as tl.RawMessage).id
    await ctx.database.remove('mtproto_im_message_alias', {
      platformSessionId: session.platformSessionId,
      platformMessageId: 'message-group',
    })

    await expect(rpc.deleteMessages({
      _: 'channels.deleteMessages', channel, id: [messageId],
    }, channel)).resolves.toEqual({ _: 'messages.affectedMessages', pts: 1, ptsCount: 0 })
    expect(actionCalls).toEqual(['delete:group:message-group:true'])
  })

  it('removes a QQ gray tip locally instead of recalling the message sharing its sequence', async () => {
    const limitedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        messageActions: {
          ...platform.capabilities.messageActions!,
          delete: {
            own: { supported: true, maxAgeSeconds: 120 },
            others: { supported: true, maxAgeSeconds: 120 },
          },
        },
      },
    }
    const memberPlatform: IMPlatform = {
      ...limitedPlatform,
      async getConversationMember(localSession, target, userId) {
        const member = await platform.getConversationMember!(localSession, target, userId)
        return userId === localSession.userId && member
          ? { ...member, role: 'member' as const, permissions: { ...member.permissions, deleteAnyMessage: false } }
          : member
      },
    }
    const { store, rpc, localEvents, localDeliveryOptions } = await createRpc(
      memberPlatform, { publishLocalEvents: true },
    )
    await rpc.getDialogs(dialogsRequest())
    const conversation = conversations.find((item) => item.id === 'group')!
    const channel = {
      _: 'inputChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO,
    }
    const content: IMMessage = {
      id: 'shared-sequence-content', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      metadata: { qqMsgSeq: '900' },
      content: { parts: [{ type: 'text', text: 'neighbour' }] },
    }
    const notice: IMMessage = {
      id: 'shared-sequence-poke', conversationId: conversation.id, senderId: 'alice', timestamp: 2,
      metadata: { qqMsgSeq: '900' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const contentResult = await store.ingest(session, conversation, content)
    const noticeResult = await store.ingest(session, conversation, notice)

    await expect(rpc.deleteMessages({
      _: 'channels.deleteMessages', channel, id: [noticeResult.projection[0].tlMessageId],
    }, channel)).resolves.toMatchObject({ _: 'messages.affectedMessages', ptsCount: 1 })

    // QQ keeps the gray tip on the neighbour's msgSeq and resolves a recall of a
    // sidecar to that content message, so the relay never forwards the notice.
    // Notices are also removable at any age, unlike third-party messages.
    expect(actionCalls).toEqual([])
    expect(localEvents.filter((event) => event.type === 'message-delete')).toMatchObject([{
      type: 'message-delete', messageIds: [notice.id], conversation: { id: conversation.id },
    }])
    expect(localDeliveryOptions.at(-1)).toMatchObject({ deliveredViaRpc: true })
    await expect(store.findProjectedByPlatformId(
      session.platformSessionId, conversation.id, notice.id,
    )).resolves.toBeUndefined()
    await expect(store.findProjectedByPlatformId(
      session.platformSessionId, conversation.id, content.id,
    )).resolves.toMatchObject({ parts: [{ tlMessageId: contentResult.projection[0].tlMessageId }] })
  })

  it('deletes a gray tip durably when no local event publisher is wired', async () => {
    const { store, rpc, localEvents } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const conversation = conversations.find((item) => item.id === 'group')!
    const channel = {
      _: 'inputChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO,
    }
    const notice: IMMessage = {
      id: 'publisherless-poke', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      metadata: { qqMsgSeq: '901' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const noticeResult = await store.ingest(session, conversation, notice)

    await expect(rpc.deleteMessages({
      _: 'channels.deleteMessages', channel, id: [noticeResult.projection[0].tlMessageId],
    }, channel)).resolves.toMatchObject({ _: 'messages.affectedMessages', ptsCount: 1 })

    expect(actionCalls).toEqual([])
    expect(localEvents).toEqual([])
    await expect(store.findProjectedByPlatformId(
      session.platformSessionId, conversation.id, notice.id,
    )).resolves.toBeUndefined()
  })

  it('renders a gray-tip reply against the content message that owns the QQ sequence', async () => {
    const { store, rpc } = await createRpc()
    const conversation = conversations.find((item) => item.id === 'group')!
    const content: IMMessage = {
      id: 'render-content', conversationId: conversation.id, senderId: 'alice', timestamp: 1,
      metadata: { qqMsgSeq: '902' },
      content: { parts: [{ type: 'text', text: 'reply target' }] },
    }
    const notice: IMMessage = {
      id: 'render-poke', conversationId: conversation.id, senderId: 'alice', timestamp: 2,
      metadata: { qqMsgSeq: '902' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice poked you' } },
    }
    const reply: IMMessage = {
      id: 'render-reply', conversationId: conversation.id, senderId: 'bob', timestamp: 3,
      replyToId: notice.id,
      metadata: { qqMsgSeq: '903', qqReplyToMsgSeq: '902' },
      content: { parts: [{ type: 'text', text: 'sidecar reply' }] },
    }
    const contentResult = await store.ingest(session, conversation, content)
    const noticeResult = await store.ingest(session, conversation, notice)
    await store.ingest(session, conversation, reply)
    await rpc.getDialogs(dialogsRequest())

    const history = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: peerTlId('group'), accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const rendered = history.messages.find((message) => message._ === 'message'
      && (message as tl.RawMessage).message === 'sidecar reply') as tl.RawMessage

    expect(rendered.replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: contentResult.projection[0].tlMessageId,
    })
    expect(rendered.replyTo).not.toMatchObject({
      replyToMsgId: noticeResult.projection[0].tlMessageId,
    })
  })

  it('promotes newly selected reactions without treating removals as recent usage', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const available = [
      { key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } },
      { key: 'fire', presentation: { type: 'emoji' as const, emoticon: '🔥' } },
    ]
    let reactionContext = { available, reactions: [], maxSelected: 1 } as import('./platform.js').IMReactionContext
    const reactionTargets: import('./platform.js').IMMessageTarget[] = []
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: false, actorList: false, maxSelected: 1 },
      },
      async getDialogs() {
        return { dialogs: [{
          conversation: group, unreadCount: 0,
          lastMessage: { ...source(group), metadata: { qqMsgSeq: '571' }, reactionContext },
        }] }
      },
      async getAvailableReactions() {
        return reactionContext
      },
      async setMessageReactions(_session, target, keys) {
        reactionTargets.push(target)
        reactionContext = {
          available,
          reactions: keys.map((key) => ({ key, count: 1, selected: true })),
          maxSelected: 1,
        }
        return reactionContext
      },
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }
    const send = (reaction: tl.TypeReaction[], addToRecent = true) => rpc.sendReaction({
      _: 'messages.sendReaction', peer, msgId: message.id, reaction, addToRecent,
    })

    // 不带 add_to_recent（双击快速回应、气泡内联条）不会新增最近使用条目，也不会推送刷新。
    await expect(send([{ _: 'reactionEmoji', emoticon: '🔥' }], false)).resolves.toMatchObject({
      _: 'updates',
      updates: [{ _: 'updateMessageReactions' }],
    })
    await expect(rpc.getRecentReactions(100)).resolves.toMatchObject({ reactions: [] })

    await expect(send([{ _: 'reactionEmoji', emoticon: '👍' }])).resolves.toMatchObject({
      _: 'updates',
      updates: [
        { _: 'updateMessageReactions' },
        { _: 'updateRecentReactions' },
      ],
    })
    await expect(send([])).resolves.toMatchObject({
      _: 'updates',
      updates: [{ _: 'updateMessageReactions' }],
    })
    await expect(rpc.getRecentReactions(100)).resolves.toMatchObject({ reactions: [
      { _: 'reactionEmoji', emoticon: '👍' },
    ] })

    await expect(send([{ _: 'reactionEmoji', emoticon: '🔥' }])).resolves.toMatchObject({
      _: 'updates',
      updates: [
        { _: 'updateMessageReactions' },
        { _: 'updateRecentReactions' },
      ],
    })
    await expect(rpc.getRecentReactions(100)).resolves.toMatchObject({ reactions: [
      { _: 'reactionEmoji', emoticon: '🔥' },
      { _: 'reactionEmoji', emoticon: '👍' },
    ] })
    expect(reactionTargets).toHaveLength(4)
    expect(reactionTargets).toEqual(reactionTargets.map((target) => ({
      ...target, nativeSequence: '571',
    })))
  })

  it('persists request order as Telegram chosen order for selected reactions', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const available = [
      { key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } },
      { key: 'fire', presentation: { type: 'emoji' as const, emoticon: '🔥' } },
    ]
    let reactionContext = { available, reactions: [], maxSelected: 2 } as import('./platform.js').IMReactionContext
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: false, actorList: false, maxSelected: 2 },
      },
      async getDialogs() {
        return { dialogs: [{
          conversation: group, unreadCount: 0,
          lastMessage: { ...source(group), metadata: { qqMsgSeq: '572' }, reactionContext },
        }] }
      },
      async getAvailableReactions() {
        return reactionContext
      },
      async setMessageReactions(_session, _target, keys) {
        reactionContext = {
          available,
          reactions: keys.map((key) => ({ key, count: 1, selected: true })),
          maxSelected: 2,
        }
        return reactionContext
      },
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const response = await rpc.sendReaction({
      _: 'messages.sendReaction', peer, msgId: message.id,
      reaction: [
        { _: 'reactionEmoji', emoticon: '👍' },
        { _: 'reactionEmoji', emoticon: '🔥' },
      ],
    }) as tl.RawUpdates
    const reactionUpdate = response.updates.find(
      (update): update is tl.RawUpdateMessageReactions => update._ === 'updateMessageReactions',
    )!
    expect(reactionUpdate.reactions.results).toMatchObject([
      { reaction: { _: 'reactionEmoji', emoticon: '👍' }, chosenOrder: 1 },
      { reaction: { _: 'reactionEmoji', emoticon: '🔥' }, chosenOrder: 2 },
    ])

    const reloaded = await rpc.getChannelMessages({
      _: 'channels.getMessages',
      channel: { _: 'inputChannel', channelId: rpc.peerTlId('group'), accessHash: Long.ZERO },
      id: [{ _: 'inputMessageID', id: message.id }],
    }) as tl.messages.RawChannelMessages
    const stored = reloaded.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    expect(stored.reactions?.results).toMatchObject([
      { reaction: { _: 'reactionEmoji', emoticon: '👍' }, chosenOrder: 1 },
      { reaction: { _: 'reactionEmoji', emoticon: '🔥' }, chosenOrder: 2 },
    ])
  })

  it('assigns a newer chosen order when an existing unselected reaction is clicked', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const available = [
      { key: 'fire', presentation: { type: 'emoji' as const, emoticon: '🔥' } },
      { key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } },
    ]
    let reactionContext = {
      available,
      reactions: [
        { key: 'fire', count: 3, selected: false },
        { key: 'like', count: 2, selected: true, selectedOrder: 4 },
      ],
      maxSelected: 2,
    } as import('./platform.js').IMReactionContext
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: false, actorList: false, maxSelected: 2 },
      },
      async getDialogs() {
        return { dialogs: [{
          conversation: group, unreadCount: 0,
          lastMessage: { ...source(group), metadata: { qqMsgSeq: '573' }, reactionContext },
        }] }
      },
      async getAvailableReactions() {
        return reactionContext
      },
      async setMessageReactions(_session, _target, keys) {
        reactionContext = {
          available,
          reactions: keys.map((key) => ({ key, count: key === 'fire' ? 4 : 2, selected: true })),
          maxSelected: 2,
        }
        return reactionContext
      },
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const response = await rpc.sendReaction({
      _: 'messages.sendReaction', peer, msgId: message.id,
      reaction: [
        { _: 'reactionEmoji', emoticon: '🔥' },
        { _: 'reactionEmoji', emoticon: '👍' },
      ],
    }) as tl.RawUpdates
    const reactionUpdate = response.updates.find(
      (update): update is tl.RawUpdateMessageReactions => update._ === 'updateMessageReactions',
    )!
    expect(reactionUpdate.reactions.results).toMatchObject([
      { reaction: { _: 'reactionEmoji', emoticon: '🔥' }, chosenOrder: 5 },
      { reaction: { _: 'reactionEmoji', emoticon: '👍' }, chosenOrder: 4 },
    ])
  })

  it('maps a permanently unavailable reaction target to a non-retryable RPC error', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const available = [{ key: 'like', presentation: { type: 'emoji' as const, emoticon: '👍' } }]
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: true, events: false, actorList: false, maxSelected: 1 },
      },
      async getDialogs() {
        return { dialogs: [{
          conversation: group, unreadCount: 0,
          lastMessage: {
            ...source(group), metadata: { qqMsgSeq: '571' },
            reactionContext: { available, reactions: [], maxSelected: 1 },
          },
        }] }
      },
      async setMessageReactions() {
        throw new IMMessageTargetUnavailableError('gone')
      },
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    await expect(rpc.sendReaction({
      _: 'messages.sendReaction', peer, msgId: message.id,
      reaction: [{ _: 'reactionEmoji', emoticon: '👍' }],
    })).rejects.toMatchObject({ code: 400, text: 'REACTION_INVALID' })
  })

  it('passes Telegram reaction offsets through to the platform actor pages', async () => {
    const reactionContext = {
      available: [{
        key: 'like',
        presentation: { type: 'emoji' as const, emoticon: '👍' },
      }],
      reactions: [{ key: 'like', count: 3 }],
      maxSelected: 1,
    }
    const getMessageReactionActors = vi.fn(async (
      _session: PlatformSession,
      _target: IMMessageTarget,
      request: IMReactionActorPageRequest,
    ) => request.offset === 'qq-next'
      ? {
          context: reactionContext,
          actors: [{ reactionKey: 'like', actor: { userId: 'bob' } }],
        }
      : {
          context: reactionContext,
          actors: [{ reactionKey: 'like', actor: { userId: 'alice' } }],
          nextOffset: 'qq-next',
        })
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: false, events: false, actorList: true, maxSelected: 1 },
      },
      async getDialogs() {
        const conversation = conversations.find((item) => item.id === 'group')!
        return { dialogs: [{
          conversation,
          unreadCount: 0,
          lastMessage: { ...source(conversation), metadata: { qqMsgSeq: '571' }, reactionContext },
        }] }
      },
      getMessageReactionActors,
    }
    const { rpc, store } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const first = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 1,
    })
    expect(first).toMatchObject({
      _: 'messages.messageReactionsList',
      count: 3,
      nextOffset: 'qq-next',
      reactions: [
        { _: 'messagePeerReaction', peerId: { _: 'peerUser', userId: await rpc.userTlId('alice') } },
      ],
      users: expect.arrayContaining([
        expect.objectContaining({ _: 'user', firstName: 'alice' }),
      ]),
    })
    await expect(store.findProjectedByTlId(session.platformSessionId, message.id, 'group'))
      .resolves.toMatchObject({
        source: { reactionContext: { reactions: [{ recentActors: [{ userId: 'alice' }] }] } },
      })
    const second = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: first.nextOffset!, limit: 100,
    })
    expect(second).toMatchObject({
      count: 3,
      reactions: [
        { _: 'messagePeerReaction', peerId: { _: 'peerUser', userId: await rpc.userTlId('bob') } },
      ],
      users: expect.arrayContaining([
        expect.objectContaining({ _: 'user', firstName: 'bob' }),
      ]),
    })
    expect(second.nextOffset).toBeUndefined()
    await expect(store.findProjectedByTlId(session.platformSessionId, message.id, 'group'))
      .resolves.toMatchObject({
        source: { reactionContext: { reactions: [{ recentActors: [{ userId: 'alice' }] }] } },
      })
    expect(getMessageReactionActors).toHaveBeenNthCalledWith(1, session, {
      conversationId: 'group', messageId: 'message-group', targetId: 'message-group', nativeSequence: '571',
    }, { reactionKey: undefined, offset: undefined, limit: 1 })
    expect(getMessageReactionActors).toHaveBeenNthCalledWith(2, session, {
      conversationId: 'group', messageId: 'message-group', targetId: 'message-group', nativeSequence: '571',
    }, { reactionKey: undefined, offset: 'qq-next', limit: 100 })
  })

  it('keeps every actor from a successful reaction page for full-list fallback', async () => {
    const reactionContext = {
      available: [{
        key: 'like',
        presentation: { type: 'emoji' as const, emoticon: '👍' },
      }],
      reactions: [{ key: 'like', count: 5 }],
      maxSelected: 1,
    }
    let calls = 0
    const getMessageReactionActors = vi.fn(async () => {
      calls++
      if (calls > 1) throw new Error('actor page unavailable')
      return {
        context: reactionContext,
        actors: ['alice', 'bob', 'carol', 'dave', 'erin'].map((userId) => ({
          reactionKey: 'like', actor: { userId },
        })),
      }
    })
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: false, events: false, actorList: true, maxSelected: 1 },
      },
      async getDialogs() {
        const conversation = conversations.find((item) => item.id === 'group')!
        return { dialogs: [{
          conversation,
          unreadCount: 0,
          lastMessage: { ...source(conversation), metadata: { qqMsgSeq: '571' }, reactionContext },
        }] }
      },
      getMessageReactionActors,
    }
    const { rpc, store } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const first = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 100,
    })
    expect(first.reactions).toHaveLength(5)
    await expect(store.findProjectedByTlId(session.platformSessionId, message.id, 'group'))
      .resolves.toMatchObject({
        source: { reactionContext: { reactions: [{ recentActors: [
          { userId: 'alice' }, { userId: 'bob' }, { userId: 'carol' }, { userId: 'dave' }, { userId: 'erin' },
        ] }] } },
      })

    const second = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 100,
    })
    expect(second.reactions).toHaveLength(5)
    expect(getMessageReactionActors).toHaveBeenCalledTimes(2)
  })

  it('falls back to the persisted actor preview when the upstream actor page fails', async () => {
    const reactionContext = {
      available: [{
        key: 'like',
        presentation: { type: 'emoji' as const, emoticon: '👍' },
      }],
      reactions: [{
        key: 'like', count: 4,
        recentActors: [{ userId: 'alice' }, { userId: 'bob' }, { userId: 'carol' }],
      }],
      maxSelected: 1,
    }
    const getMessageReactionActors = vi.fn(async () => {
      throw new Error('QQNT bridge 500: message cache unavailable')
    })
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: false, events: false, actorList: true, maxSelected: 1 },
      },
      async getDialogs() {
        const conversation = conversations.find((item) => item.id === 'group')!
        return { dialogs: [{
          conversation,
          unreadCount: 0,
          lastMessage: { ...source(conversation), metadata: { qqMsgSeq: '571' }, reactionContext },
        }] }
      },
      getMessageReactionActors,
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const first = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 100,
    })
    const second = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 100,
    })

    expect(first).toMatchObject({
      count: 4,
      reactions: [
        { peerId: { _: 'peerUser', userId: await rpc.userTlId('alice') } },
        { peerId: { _: 'peerUser', userId: await rpc.userTlId('bob') } },
        { peerId: { _: 'peerUser', userId: await rpc.userTlId('carol') } },
      ],
    })
    expect(second.reactions).toHaveLength(3)
    expect(getMessageReactionActors).toHaveBeenCalledTimes(1)
  })

  it('shares reaction refresh backoff between the preview and actor-list RPCs', async () => {
    const reactionContext = {
      available: [{
        key: 'like',
        presentation: { type: 'emoji' as const, emoticon: '👍' },
      }],
      reactions: [{
        key: 'like', count: 4,
        recentActors: [{ userId: 'alice' }, { userId: 'bob' }, { userId: 'carol' }],
      }],
      maxSelected: 1,
    }
    const getMessageReactions = vi.fn(async () => {
      throw new Error('QQNT bridge 500: message cache unavailable')
    })
    const getMessageReactionActors = vi.fn(async () => {
      throw new Error('actor page should be suppressed during the failure cooldown')
    })
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: false, events: false, actorList: true, maxSelected: 1 },
      },
      async getDialogs() {
        const conversation = conversations.find((item) => item.id === 'group')!
        return { dialogs: [{
          conversation,
          unreadCount: 0,
          lastMessage: { ...source(conversation), metadata: { qqMsgSeq: '571' }, reactionContext },
        }] }
      },
      getMessageReactions,
      getMessageReactionActors,
    }
    const { rpc } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const preview = await rpc.getMessagesReactions({
      _: 'messages.getMessagesReactions', peer, id: [message.id],
    }) as tl.RawUpdates
    const list = await rpc.getMessageReactionsList({
      _: 'messages.getMessageReactionsList', peer, id: message.id, offset: '', limit: 100,
    })

    expect(preview.updates).toMatchObject([{
      _: 'updateMessageReactions',
      reactions: { results: [{ count: 4 }], recentReactions: expect.any(Array) },
    }])
    expect(list).toMatchObject({ count: 4, reactions: expect.any(Array) })
    expect(list.reactions).toHaveLength(3)
    expect(getMessageReactions).toHaveBeenCalledTimes(1)
    expect(getMessageReactionActors).not.toHaveBeenCalled()
  })

  it('refreshes visible reaction previews concurrently and includes their users', async () => {
    const oldContext = {
      available: [{
        key: 'like',
        presentation: { type: 'emoji' as const, emoticon: '👍' },
      }],
      reactions: [{ key: 'like', count: 4, recentActors: [{ userId: 'old-user' }] }],
      maxSelected: 1,
    }
    const currentContext = {
      ...oldContext,
      reactions: [{
        key: 'like', count: 4,
        recentActors: [
          { userId: 'alice' }, { userId: 'bob' }, { userId: 'carol' }, { userId: 'dave' },
        ],
      }],
    }
    const getMessageReactions = vi.fn(async () => currentContext)
    const selectedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        reactions: { read: true, write: false, events: false, actorList: true, maxSelected: 1 },
      },
      async getDialogs() {
        const conversation = conversations.find((item) => item.id === 'group')!
        return { dialogs: [{
          conversation,
          unreadCount: 0,
          lastMessage: { ...source(conversation), metadata: { qqMsgSeq: '571' }, reactionContext: oldContext },
        }] }
      },
      getMessageReactions,
    }
    const { rpc, store } = await createRpc(selectedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const message = dialogs.messages.find((item): item is tl.RawMessage => item._ === 'message')!
    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('group'), accessHash: Long.ZERO }

    const result = await rpc.getMessagesReactions({
      _: 'messages.getMessagesReactions', peer, id: [message.id],
    }) as tl.RawUpdates

    expect(result.updates).toMatchObject([{
      _: 'updateMessageReactions',
      reactions: {
        results: [{ count: 4 }],
        recentReactions: [
          { peerId: { _: 'peerUser', userId: await rpc.userTlId('alice') } },
          { peerId: { _: 'peerUser', userId: await rpc.userTlId('bob') } },
          { peerId: { _: 'peerUser', userId: await rpc.userTlId('carol') } },
        ],
      },
    }])
    expect(result.users).toEqual(expect.arrayContaining([
      expect.objectContaining({ _: 'user', firstName: 'alice' }),
      expect.objectContaining({ _: 'user', firstName: 'bob' }),
      expect.objectContaining({ _: 'user', firstName: 'carol' }),
    ]))
    expect(getMessageReactions).toHaveBeenCalledWith(session, {
      conversationId: 'group', messageId: 'message-group', targetId: 'message-group', nativeSequence: '571',
    })
    await expect(store.findProjectedByTlId(session.platformSessionId, message.id, 'group'))
      .resolves.toMatchObject({
        source: { reactionContext: { reactions: [{ recentActors: currentContext.reactions[0]!.recentActors }] } },
      })
  })

  it('materializes direct, group, and hierarchical channel dialogs with the correct peer types', async () => {
    const { ctx, rpc } = await createRpc()
    const result = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    expect(result.dialogs.map((dialog) => (dialog as tl.RawDialog).peer._)).toEqual(['peerUser', 'peerChannel', 'peerChannel'])
    expect(result.chats).toMatchObject([
      { _: 'channel', title: 'QQ Group', megagroup: true, participantsCount: 23 },
      { _: 'channel', title: 'Discord / general', megagroup: true, forum: true, participantsCount: 42 },
    ])
    expect(result.users.map((user) => user._ === 'user' ? user.firstName : '')).toEqual([
      'Direct', 'sender-group', 'sender-parent-channel',
    ])
    const [stored] = await ctx.database.get('mtproto_im_conversation', { platformConversationId: 'subchannel' })
    expect(stored).toMatchObject({
      kind: 'channel', parentPlatformConversationId: 'parent-channel', spacePlatformId: 'guild',
    })
    expect(() => roundTrip(result)).not.toThrow()
  })

  it('uses timestamp IDs for group messages and resolves native-sequence reply headers', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const target: IMMessage = {
      ...source(group), id: 'opaque-target', timestamp: 1,
      metadata: { qqMsgSeq: '5850632', telegramMessageId: 5_850_632 },
    }
    const reply: IMMessage = {
      ...source(group), id: 'opaque-reply', timestamp: 2, replyToId: target.id,
      metadata: {
        qqMsgSeq: '5850634', telegramMessageId: 5_850_634,
        qqReplyToMsgSeq: '5850632', telegramReplyToMessageId: 5_850_632,
      },
    }
    const getMessage = vi.fn(async () => { throw new Error('reply target must not be loaded') })
    const nativeIdsPlatform: IMPlatform = {
      ...platform,
      async getDialogs() { return { dialogs: [{ conversation: group, unreadCount: 0, lastMessage: reply }] } },
      async getHistory() { return { messages: [reply, target] } },
      getMessage,
    }
    const { rpc } = await createRpc(nativeIdsPlatform)
    const result = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: peerTlId('group'), accessHash: Long.ZERO,
    })) as tl.messages.RawMessages

    expect(result.messages).toMatchObject([
      { _: 'message', id: 0x40000007, replyTo: { _: 'messageReplyHeader', replyToMsgId: 0x3ffffff7 } },
      { _: 'message', id: 0x3ffffff7 },
    ])
    expect(getMessage).not.toHaveBeenCalled()
  })

  it('projects a stored exact QQ reply msgId ahead of conflicting native-sequence metadata', async () => {
    const group = conversations.find((item) => item.id === 'group')!
    const sequenceTarget: IMMessage = {
      ...source(group), id: 'sequence-target', timestamp: 1,
      metadata: { qqMsgSeq: '5850632', telegramMessageId: 5_850_632 },
    }
    const exactTarget: IMMessage = {
      ...source(group), id: 'exact-target', timestamp: 2,
      metadata: { qqMsgSeq: '5850633', telegramMessageId: 5_850_633 },
    }
    const reply: IMMessage = {
      ...source(group), id: 'reply', timestamp: 3, replyToId: exactTarget.id,
      metadata: {
        qqMsgSeq: '5850634', telegramMessageId: 5_850_634,
        qqReplyToMsgSeq: '5850632', telegramReplyToMessageId: 5_850_632,
      },
    }
    const exactPlatform: IMPlatform = {
      ...platform,
      async getDialogs() { return { dialogs: [{ conversation: group, unreadCount: 0, lastMessage: reply }] } },
      async getHistory() { return { messages: [reply, exactTarget, sequenceTarget] } },
    }
    const { rpc, store } = await createRpc(exactPlatform)
    const result = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: peerTlId('group'), accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const exactProjected = await store.findProjectedByPlatformId(
      session.platformSessionId, group.id, exactTarget.id,
    )
    const sequenceProjected = await store.findProjectedByPlatformId(
      session.platformSessionId, group.id, sequenceTarget.id,
    )
    const projectedReply = result.messages[0] as tl.RawMessage

    expect(projectedReply.replyTo).toMatchObject({
      _: 'messageReplyHeader', replyToMsgId: exactProjected!.parts[0].tlMessageId,
    })
    expect(projectedReply.replyTo).not.toMatchObject({
      replyToMsgId: sequenceProjected!.parts[0].tlMessageId,
    })
  })

  it('accepts channel input peers for groups, returns sender users, and sends to the original target IDs', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const channelId = peerTlId('parent-channel')
    const group = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const channel = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId, accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    expect((group.messages[0] as tl.RawMessage).peerId).toEqual({ _: 'peerChannel', channelId: groupId })
    expect((channel.messages[0] as tl.RawMessage).peerId).toEqual({ _: 'peerChannel', channelId })
    expect(group.users).toMatchObject([{ _: 'user', firstName: 'sender-group' }, { _: 'user' }])
    expect(channel.chats).toMatchObject([{ _: 'channel', title: 'Discord / general' }])

    const sentToGroup = await rpc.sendMessage({
      _: 'messages.sendMessage',
      peer: { _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO },
      message: 'to group', randomId: Long.ONE,
    }) as tl.RawUpdates
    const sentToChannel = await rpc.sendMessage({
      _: 'messages.sendMessage', peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ZERO },
      message: 'to channel', randomId: Long.fromNumber(2),
    }) as tl.RawUpdates
    expect(sentTargets).toEqual(['group', 'parent-channel'])
    for (const [result, expectedPeerId, expectedText, randomId] of [
      [sentToGroup, groupId, 'to group', Long.ONE],
      [sentToChannel, channelId, 'to channel', Long.fromNumber(2)],
    ] as const) {
      expect(result).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId },
          {
            _: 'updateNewChannelMessage',
            message: {
              _: 'message', out: true, message: expectedText,
              fromId: { _: 'peerUser' },
              peerId: { _: 'peerChannel', channelId: expectedPeerId },
            },
            ptsCount: 1,
          },
        ],
        users: [{ _: 'user', self: true }],
        chats: [{ _: 'channel', id: expectedPeerId }],
      })
      const full = result as tl.RawUpdates
      const message = (full.updates[1] as tl.RawUpdateNewChannelMessage).message as tl.RawMessage
      expect(message.fromId).toEqual({ _: 'peerUser', userId: (full.users[0] as tl.RawUser).id })
      expect(() => roundTrip(result)).not.toThrow()
    }
    await expect(rpc.getHistory(historyRequest({
      _: 'inputPeerUser', userId: groupId, accessHash: Long.ZERO,
    }))).rejects.toMatchObject({ text: 'PEER_ID_INVALID' })
  })

  it('resolves Telegram reply IDs back to opaque platform message IDs', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const replied = history.messages[0] as tl.RawMessage

    const sent = await rpc.sendMessage({
      _: 'messages.sendMessage', peer: groupPeer, message: 'native reply', randomId: Long.fromNumber(88),
      replyTo: { _: 'inputReplyToMessage', replyToMsgId: replied.id },
    }) as tl.RawUpdates

    expect(sentInputs.at(-1)).toMatchObject({ replyToId: 'message-group' })
    expect(sent).toMatchObject({
      _: 'updates', seq: 0,
      updates: [
        { _: 'updateMessageID', randomId: Long.fromNumber(88) },
        {
          _: 'updateNewChannelMessage',
          message: { replyTo: { _: 'messageReplyHeader', replyToMsgId: replied.id } },
        },
      ],
    })
  })

  it('keeps contacts limited to direct conversations', async () => {
    const { rpc } = await createRpc()
    const contacts = await rpc.getContacts()
    expect(contacts.contacts).toHaveLength(1)
    expect(contacts.users).toMatchObject([{ _: 'user', firstName: 'direct' }])
  })

  it('rehydrates conversations persisted during the peer-cache TTL', async () => {
    const pushOnlyPlatform: IMPlatform = {
      ...platform,
      capabilities: { ...platform.capabilities, history: false },
    }
    const { rpc, store } = await createRpc(pushOnlyPlatform)
    await rpc.getUsers({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] })

    const lateConversation: IMConversation = {
      id: 'late-push-group', kind: 'group', title: 'Late push group',
    }
    await store.ingest(session, lateConversation, {
      id: 'late-message', conversationId: lateConversation.id, senderId: session.userId,
      outgoing: true, timestamp: 1_700_000_000,
      content: { parts: [{ type: 'text', text: 'late push' }] },
    })
    const channelId = peerTlId(lateConversation.id)

    await expect(rpc.getPeerSettings({
      _: 'messages.getPeerSettings',
      peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ONE },
    })).resolves.toMatchObject({ _: 'messages.peerSettings' })
  })

  it('projects edit, forward, and administrator deletion through platform actions', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const directId = await rpc.userTlId('direct')
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const directPeer = { _: 'inputPeerUser' as const, userId: directId, accessHash: Long.ZERO }
    const groupHistory = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const groupMessageId = (groupHistory.messages[0] as tl.RawMessage).id

    const edited = await rpc.editMessage({
      _: 'messages.editMessage', peer: groupPeer, id: groupMessageId, message: 'edited via abstraction',
    }) as tl.RawUpdates
    const originalMessage = groupHistory.messages[0] as tl.RawMessage
    expect(edited.updates).toMatchObject([{
      _: 'updateEditChannelMessage',
      message: {
        id: groupMessageId,
        message: 'edited via abstraction',
        fromId: originalMessage.fromId,
      },
    }])
    expect((edited.updates[0] as tl.RawUpdateEditChannelMessage).message).toHaveProperty('out', undefined)

    const forwarded = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, id: [groupMessageId],
      randomId: [Long.fromNumber(99)], toPeer: directPeer,
    }) as tl.RawUpdates
    expect(forwarded.updates).toMatchObject([
      { _: 'updateMessageID', randomId: Long.fromNumber(99) },
      { _: 'updateNewMessage', message: { message: 'forwarded message-group' } },
    ])

    await expect(rpc.deleteMessages({
      _: 'channels.deleteMessages', channel: { _: 'inputChannel', channelId: groupId, accessHash: Long.ZERO },
      id: [groupMessageId],
    }, { _: 'inputChannel', channelId: groupId, accessHash: Long.ZERO }))
      .resolves.toMatchObject({ _: 'messages.affectedMessages', ptsCount: 1 })
    expect(actionCalls).toEqual([
      'edit:group:message-group',
      'forward:group:message-group:direct',
      'delete:group:message-group:true',
    ])
  })

  it('infers Android direct-message forwards whose from_peer is inputPeerEmpty', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const directId = await rpc.userTlId('direct')
    const directPeer = { _: 'inputPeerUser' as const, userId: directId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest(directPeer)) as tl.messages.RawMessages
    const messageId = (history.messages[0] as tl.RawMessage).id

    const forwarded = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: { _: 'inputPeerEmpty' }, id: [messageId],
      randomId: [Long.fromNumber(100)], toPeer: directPeer,
    }) as tl.RawUpdates

    expect(forwarded.updates).toMatchObject([
      { _: 'updateMessageID', randomId: Long.fromNumber(100) },
      { _: 'updateNewMessage', message: { message: 'forwarded message-direct' } },
    ])
    expect(actionCalls).toContain('forward:direct:message-direct:direct')
    expect(forwardOptions).toMatchObject([{
      sourceMessages: [{ id: 'message-direct', conversationId: 'direct' }],
    }])
  })

  it('cancels six surplus Android placeholders when seven forwards merge into one message', async () => {
    const mergedPlatform: IMPlatform = {
      ...platform,
      async getHistory(_session, target) {
        const conversation = conversations.find((item) => item.id === target.id)
        if (!conversation) return { messages: [] }
        return { messages: Array.from({ length: 7 }, (_, index) => ({
          ...source(conversation), id: `merge-source-${index}`, timestamp: 10 + index,
        })) }
      },
      async forwardMessages(_session, _from, _ids, to) {
        return [{
          id: 'merged-output', conversationId: to.id, senderId: 'self', outgoing: true, timestamp: 20,
          content: { parts: [{
            type: 'message-bundle',
            bundle: {
              id: 'virtual-merged', title: '聊天记录', preview: 'Alice: one\nBob: two',
              locator: { root: 'merged-output' },
            },
          }] },
        }]
      },
    }
    const { rpc } = await createRpc(mergedPlatform)
    await rpc.getDialogs(dialogsRequest())
    const directId = await rpc.userTlId('direct')
    const directPeer = { _: 'inputPeerUser' as const, userId: directId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest(directPeer)) as tl.messages.RawMessages
    const ids = history.messages.slice(0, 7).map((message) => (message as tl.RawMessage).id)
    const randomIds = Array.from({ length: 7 }, (_, index) => Long.fromNumber(201 + index))
    expect(ids).toHaveLength(7)

    const forwarded = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: { _: 'inputPeerEmpty' }, id: ids,
      randomId: randomIds, toPeer: directPeer,
    }) as tl.RawUpdates

    const confirmations = forwarded.updates.filter((update) => update._ === 'updateMessageID')
    expect(confirmations).toHaveLength(7)
    expect(confirmations[0]).toEqual({
      _: 'updateMessageID', id: expect.any(Number), randomId: randomIds[0],
    })
    expect((confirmations[0] as tl.RawUpdateMessageID).id).toBeGreaterThan(0)
    expect(confirmations.slice(1)).toEqual(randomIds.slice(1).map((randomId) => ({
      _: 'updateMessageID', id: CANCELLED_MESSAGE_ID, randomId,
    })))
    expect(forwarded.updates.filter((update) => update._ === 'updateNewMessage')).toHaveLength(1)
    expect(() => roundTrip(forwarded)).not.toThrow()
  })

  it('deduplicates multi-image album parts when forwarding with or without dropAuthor', async () => {
    const albumMessage: IMMessage = {
      id: 'qq-album-1',
      conversationId: 'group',
      senderId: 'alice',
      timestamp: 50,
      content: {
        parts: [
          { type: 'text', text: 'album caption' },
          {
            type: 'media',
            media: { id: 'img-a', kind: 'image', name: 'a.jpg', mimeType: 'image/jpeg', size: 100, width: 640, height: 480 },
          },
          {
            type: 'media',
            media: { id: 'img-b', kind: 'image', name: 'b.jpg', mimeType: 'image/jpeg', size: 200, width: 800, height: 600 },
          },
        ],
      },
    }
    const calls: Array<{ ids: readonly string[], options: import('./platform.js').IMForwardMessagesOptions | undefined }> = []
    let sequence = 0
    const albumPlatform: IMPlatform = {
      ...platform,
      async getDialogs() {
        return { dialogs: conversations.map((conversation) => ({ conversation, unreadCount: 0 })) }
      },
      async getHistory(_session, target) {
        if (target.id === 'group') return { messages: [albumMessage] }
        return { messages: [] }
      },
      async forwardMessages(_session, _from, ids, to, options) {
        calls.push({ ids: [...ids], options })
        return ids.map((_id, index) => ({
          id: `forwarded-album-${++sequence}`,
          conversationId: to.id,
          senderId: 'self',
          outgoing: true,
          timestamp: 100 + sequence,
          content: options?.sourceMessages?.[index]?.content ?? albumMessage.content,
        }))
      },
    }
    const { rpc } = await createRpc(albumPlatform)
    await rpc.getDialogs(dialogsRequest())
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO }
    const directId = await rpc.userTlId('direct')
    const directPeer = { _: 'inputPeerUser' as const, userId: directId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const albumTlIds = history.messages
      .filter((message): message is tl.RawMessage => message._ === 'message')
      .map((message) => message.id)
      .sort((left, right) => left - right)
    expect(albumTlIds).toHaveLength(2)

    // 1. dropAuthor=true forwarding all 2 parts of one physical album must send 1 album (2 images), not 2 albums (4 images).
    const copyForward = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: albumTlIds, randomId: [Long.fromNumber(501), Long.fromNumber(502)], dropAuthor: true,
    }) as tl.RawUpdates
    expect(calls).toHaveLength(1)
    expect(calls[0]!.ids).toEqual(['qq-album-1'])
    expect(calls[0]!.options?.dropAuthor).toBe(true)
    expect(calls[0]!.options?.sourceMessages).toHaveLength(1)
    expect(calls[0]!.options?.sourceMessages?.[0]?.content.parts).toHaveLength(3)
    const copyMessages = copyForward.updates.filter(
      (update): update is tl.RawUpdateNewMessage => update._ === 'updateNewMessage',
    )
    expect(copyMessages).toHaveLength(2)
    expect((copyMessages[0]!.message as tl.RawMessage).groupedId)
      .toEqual((copyMessages[1]!.message as tl.RawMessage).groupedId)
    expect(copyForward.updates.filter((update) => update._ === 'updateMessageID')).toEqual([
      { _: 'updateMessageID', id: copyMessages[0]!.message.id, randomId: Long.fromNumber(501) },
      { _: 'updateMessageID', id: copyMessages[1]!.message.id, randomId: Long.fromNumber(502) },
    ])

    // 2. Native forward (dropAuthor omitted) of all 2 parts must pass a single physical ID (avoiding QQ merged forward).
    const nativeForward = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: albumTlIds, randomId: [Long.fromNumber(503), Long.fromNumber(504)],
    }) as tl.RawUpdates
    expect(calls).toHaveLength(2)
    expect(calls[1]!.ids).toEqual(['qq-album-1'])
    expect(calls[1]!.options?.dropAuthor).toBeUndefined()
    expect(nativeForward.updates.filter((update) => update._ === 'updateNewMessage')).toHaveLength(2)

    // 3. Partial selection (only the 2nd image of the album) forces copy-forward with ONLY that 2nd image and no caption.
    const partialForward = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: [albumTlIds[1]!], randomId: [Long.fromNumber(505)],
    }) as tl.RawUpdates
    expect(calls).toHaveLength(3)
    expect(calls[2]!.ids).toEqual(['qq-album-1'])
    expect(calls[2]!.options?.dropAuthor).toBe(true)
    expect(calls[2]!.options?.sourceMessages?.[0]?.content.parts).toMatchObject([
      { type: 'media', media: { id: 'img-b' } },
    ])
    expect(partialForward.updates.filter((update) => update._ === 'updateNewMessage')).toHaveLength(1)

    // 4. dropMediaCaptions strips caption from the album while retaining both images.
    const noCaptionForward = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: albumTlIds, randomId: [Long.fromNumber(506), Long.fromNumber(507)], dropMediaCaptions: true,
    }) as tl.RawUpdates
    expect(calls).toHaveLength(4)
    expect(calls[3]!.ids).toEqual(['qq-album-1'])
    expect(calls[3]!.options?.dropAuthor).toBe(true)
    expect(calls[3]!.options?.sourceMessages?.[0]?.content.parts).toMatchObject([
      { type: 'media', media: { id: 'img-a' } },
      { type: 'media', media: { id: 'img-b' } },
    ])
    expect(noCaptionForward.updates.filter((update) => update._ === 'updateNewMessage')).toHaveLength(2)

    // 5. Retrying the exact same forward randomIds reuses the in-flight/recent result without re-forwarding.
    const retryForward = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: albumTlIds, randomId: [Long.fromNumber(506), Long.fromNumber(507)], dropMediaCaptions: true,
    }) as tl.RawUpdates
    expect(calls).toHaveLength(4)
    expect(retryForward).toBe(noCaptionForward)
  })

  it('slices split physical messages per target and preserves pure text under dropMediaCaptions', async () => {
    const splitMessage: IMMessage = {
      id: 'phys-photo',
      sourceIds: ['phys-photo', 'phys-file'],
      conversationId: 'group',
      senderId: 'alice',
      timestamp: 60,
      content: {
        parts: [
          { type: 'text', text: 'mixed caption' },
          {
            type: 'media',
            media: { id: 'split-img', kind: 'image', name: 'pic.jpg', mimeType: 'image/jpeg', size: 100 },
          },
          {
            type: 'media',
            media: { id: 'split-doc', kind: 'file', name: 'doc.pdf', mimeType: 'application/pdf', size: 200 },
          },
        ],
      },
    }
    const pureTextMessage: IMMessage = {
      id: 'pure-text',
      conversationId: 'group',
      senderId: 'alice',
      timestamp: 61,
      content: { parts: [{ type: 'text', text: 'keep pure text' }] },
    }
    const calls: Array<{ ids: readonly string[], options: import('./platform.js').IMForwardMessagesOptions | undefined }> = []
    let sequence = 0
    const splitPlatform: IMPlatform = {
      ...platform,
      async getDialogs() {
        return { dialogs: conversations.map((conversation) => ({ conversation, unreadCount: 0 })) }
      },
      async getHistory(_session, target) {
        if (target.id === 'group') return { messages: [splitMessage, pureTextMessage] }
        return { messages: [] }
      },
      async forwardMessages(_session, _from, ids, to, options) {
        calls.push({ ids: [...ids], options })
        return ids.map((_id, index) => ({
          id: `forwarded-split-${++sequence}`,
          conversationId: to.id,
          senderId: 'self',
          outgoing: true,
          timestamp: 200 + sequence,
          content: options?.sourceMessages?.[index]?.content ?? pureTextMessage.content,
        }))
      },
    }
    const { rpc } = await createRpc(splitPlatform)
    await rpc.getDialogs(dialogsRequest())
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO }
    const directId = await rpc.userTlId('direct')
    const directPeer = { _: 'inputPeerUser' as const, userId: directId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const tlMessages = history.messages
      .filter((message): message is tl.RawMessage => message._ === 'message')
      .sort((left, right) => left.id - right.id)
    expect(tlMessages).toHaveLength(3)

    // Forwarding both parts of a split physical message + pure text with dropAuthor & dropMediaCaptions:
    // each physical part receives ONLY its own media (no duplication), caption is stripped from media, pure text stays intact.
    const forwarded = await rpc.forwardMessages({
      _: 'messages.forwardMessages', fromPeer: groupPeer, toPeer: directPeer,
      id: tlMessages.map((message) => message.id),
      randomId: [Long.fromNumber(601), Long.fromNumber(602), Long.fromNumber(603)],
      dropAuthor: true, dropMediaCaptions: true,
    }) as tl.RawUpdates

    expect(calls).toHaveLength(1)
    expect(calls[0]!.ids).toEqual(['phys-photo', 'phys-file', 'pure-text'])
    expect(calls[0]!.options?.sourceMessages?.map((message) => message.content.parts)).toMatchObject([
      [{ type: 'media', media: { id: 'split-img' } }],
      [{ type: 'media', media: { id: 'split-doc' } }],
      [{ type: 'text', text: 'keep pure text' }],
    ])
    expect(forwarded.updates.filter((update) => update._ === 'updateNewMessage')).toHaveLength(3)
  })

  it('preserves reply targets and mentions when delete-and-resend editing replaces a message', async () => {
    const actions = platform.capabilities.messageActions!
    const originalMode = actions.edit.mode
    actions.edit.mode = 'delete-and-resend'
    try {
      const group = conversations.find((item) => item.id === 'group')!
      const replyTarget: IMMessage = {
        ...source(group), metadata: { qqMsgSeq: '571', telegramMessageId: 571 },
      }
      const editPlatform: IMPlatform = {
        ...platform,
        async getHistory(_session, target) {
          return { messages: [target.id === group.id ? replyTarget : source(
            conversations.find((item) => item.id === target.id)!,
          )] }
        },
      }
      const { rpc, store, localEvents, localDeliveryOptions } = await createRpc(
        editPlatform, { publishLocalEvents: true },
      )
      await rpc.getDialogs(dialogsRequest())
      const groupId = peerTlId('group')
      const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
      const history = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
      const replyTargetId = (history.messages[0] as tl.RawMessage).id
      const aliceId = await rpc.userTlId('alice')
      const original = await rpc.sendMessage({
        _: 'messages.sendMessage', peer: groupPeer, message: 'before @Alice',
        entities: [{
          _: 'inputMessageEntityMentionName', offset: 7, length: 6,
          userId: { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
        }],
        replyTo: { _: 'inputReplyToMessage', replyToMsgId: replyTargetId },
        randomId: Long.fromNumber(701),
      }) as tl.RawUpdates
      const originalId = (original.updates.find((update) => update._ === 'updateMessageID') as
        tl.RawUpdateMessageID).id
      expect(sentInputs.at(-1)).toMatchObject({
        replyToId: replyTarget.id, replyToNativeSequence: '571',
        parts: [{ type: 'text', text: 'before @Alice', entities: [
          { type: 'mention', offset: 7, length: 6, userId: 'alice' },
        ] }],
      })
      sentInputs.length = 0
      localEvents.length = 0
      localDeliveryOptions.length = 0

      const result = await rpc.editMessage({
        _: 'messages.editMessage', peer: groupPeer, id: originalId, message: 'after @Alice',
        entities: [{
          _: 'inputMessageEntityMentionName', offset: 6, length: 6,
          userId: { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
        }],
      }) as tl.RawUpdatesCombined
      expect(result).toMatchObject({ _: 'updatesCombined', seqStart: 1, seq: 2 })
      expect(result.updates).toMatchObject([
        { _: 'updateDeleteChannelMessages', messages: [originalId], pts: 11, ptsCount: 1 },
        { _: 'updateNewChannelMessage', message: { _: 'messageEmpty' }, pts: 12, ptsCount: 1 },
      ])
      expect(localDeliveryOptions.slice(-2)).toEqual([
        { excludeAuthKeyId: '0011223344556677', deliveredViaRpc: true },
        { excludeAuthKeyId: '0011223344556677', deliveredViaRpc: true },
      ])
      expect(localEvents.slice(-2)).toMatchObject([
        {
          type: 'message-delete', conversation: { id: 'group' },
          messageIds: ['sent-1'],
        },
        {
          type: 'message', conversation: { id: 'group' },
          message: { id: 'sent-2', replyToId: replyTarget.id, content: { parts: [{
            type: 'text', text: 'after @Alice',
            entities: [{ type: 'mention', offset: 6, length: 6, userId: 'alice' }],
          }] } },
        },
      ])
      expect(sentInputs).toMatchObject([{
        replyToId: replyTarget.id, replyToNativeSequence: '571',
        parts: [{ type: 'text', text: 'after @Alice', entities: [
          { type: 'mention', offset: 6, length: 6, userId: 'alice' },
        ] }],
      }])
      expect(await store.readHistory(session.platformSessionId, 'group')).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'sent-2', replyToId: replyTarget.id, content: { parts: [{
          type: 'text', text: 'after @Alice',
          entities: [{ type: 'mention', offset: 6, length: 6, userId: 'alice' }],
        }] } }),
      ]))
      const replacementId = (result.updates[1] as tl.RawUpdateNewChannelMessage).message.id
      const replacementHistory = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
      expect(replacementHistory.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({
          _: 'message', id: replacementId, message: 'after @Alice',
          replyTo: { _: 'messageReplyHeader', replyToMsgId: replyTargetId },
          entities: [{ _: 'messageEntityMentionName', offset: 6, length: 6, userId: aliceId }],
        }),
      ]))
      expect(actionCalls).toEqual(['delete:group:sent-1:true'])
      expect(sentTargets).toEqual(['group', 'group'])
    } finally {
      actions.edit.mode = originalMode
    }
  })

  it('excludes the requester auth key when publishing a locally sent message', async () => {
    const { rpc, store, localEvents, localDeliveryOptions } = await createRpc(
      platform, { publishLocalEvents: true },
    )
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const requester = {} as ServerConnection

    const result = await rpc.sendMessage({
      _: 'messages.sendMessage',
      peer: { _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO },
      message: 'fan out to B', randomId: Long.fromNumber(2026),
    }, requester) as tl.RawUpdates

    expect(localEvents).toMatchObject([{
      type: 'message', conversation: { id: 'group' },
      message: { conversationId: 'group', outgoing: true, content: { parts: [{ text: 'fan out to B' }] } },
    }])
    expect(localDeliveryOptions).toEqual([{
      excludeAuthKeyId: '0011223344556677', deliveredViaRpc: true, forceDelivery: true,
      messageRandomIds: [Long.fromNumber(2026)],
    }])
    expect(result).toMatchObject({
      _: 'updates', seq: 0,
      updates: [
        { _: 'updateMessageID', randomId: Long.fromNumber(2026) },
        { _: 'updateNewChannelMessage', pts: 12, ptsCount: 1 },
      ],
    })
    expect((await store.readHistory(session.platformSessionId, 'group'))[0]).toMatchObject({
      content: { parts: [{ type: 'text', text: 'fan out to B' }] },
    })
  })

  it('returns a self-contained direct reconciliation when the stored update already has a seq', async () => {
    const { rpc, localDeliveryOptions } = await createRpc(platform, { publishLocalEvents: true })
    await rpc.getDialogs(dialogsRequest())
    const randomId = Long.fromNumber(2027)

    const result = await rpc.sendMessage({
      _: 'messages.sendMessage',
      peer: { _: 'inputPeerUser', userId: rpc.peerTlId('direct'), accessHash: Long.ZERO },
      message: 'replace the direct optimistic item', randomId,
    }) as tl.RawUpdates

    expect(localDeliveryOptions).toEqual([{
      excludeAuthKeyId: '0011223344556677', deliveredViaRpc: true, forceDelivery: true,
      messageRandomIds: [randomId],
    }])
    expect(result).toMatchObject({
      _: 'updates', seq: 0,
      updates: [
        { _: 'updateMessageID', randomId },
        { _: 'updateNewMessage', pts: 12, ptsCount: 1 },
      ],
    })
    expect(roundTrip(result)).toMatchObject({
      _: 'updates', seq: 0,
      updates: [{ _: 'updateMessageID', randomId }, { _: 'updateNewMessage' }],
    })
  })

  it('lets administrators edit beyond the member window while keeping regular members time-limited', async () => {
    const actions = platform.capabilities.messageActions!
    const originalEditLimit = actions.edit.maxAgeSeconds
    actions.edit.maxAgeSeconds = 1
    try {
      const { rpc } = await createRpc()
      await rpc.getDialogs(dialogsRequest())
      const groupId = peerTlId('group')
      const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
      const groupChannel = { _: 'inputChannel' as const, channelId: groupId, accessHash: Long.ZERO }
      const history = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
      const incomingId = (history.messages[0] as tl.RawMessage).id
      await expect(rpc.editMessage({
        _: 'messages.editMessage', peer: groupPeer, id: incomingId, message: 'admin edit',
      })).resolves.toMatchObject({
        updates: [{ message: { message: 'admin edit' } }],
      })

      const memberPlatform: IMPlatform = {
        ...platform,
        async getConversationMember(_session, _conversation, userId) {
          return {
            user: { id: userId, firstName: 'Regular member' },
            role: 'member',
            permissions: {
              manageConversation: false, manageMembers: false,
              deleteAnyMessage: false, editAnyMessage: false,
              pinMessages: false, inviteMembers: true,
            },
          }
        },
      }
      const { rpc: memberRpc } = await createRpc(memberPlatform)
      await memberRpc.getDialogs(dialogsRequest())
      const memberHistory = await memberRpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
      const memberIncomingId = (memberHistory.messages[0] as tl.RawMessage).id
      await expect(memberRpc.editMessage({
        _: 'messages.editMessage', peer: groupPeer, id: memberIncomingId, message: 'too late',
      })).rejects.toMatchObject({ text: 'MESSAGE_EDIT_TIME_EXPIRED' })

      const sent = await rpc.sendMessage({
        _: 'messages.sendMessage', peer: groupPeer, message: 'old own message', randomId: Long.fromNumber(101),
      }) as tl.RawUpdates
      const sentId = (sent.updates.find((update) => update._ === 'updateMessageID') as tl.RawUpdateMessageID).id
      await expect(rpc.deleteMessages({
        _: 'channels.deleteMessages', channel: groupChannel, id: [sentId],
      }, groupChannel)).rejects.toMatchObject({ text: 'MESSAGE_DELETE_FORBIDDEN' })

      await expect(rpc.deleteMessages({
        _: 'channels.deleteMessages', channel: groupChannel, id: [incomingId],
      }, groupChannel)).resolves.toMatchObject({ ptsCount: 1 })
    } finally {
      actions.edit.maxAgeSeconds = originalEditLimit
    }
  })

  it('lets administrators delete older messages while keeping regular members time-limited', async () => {
    const limitedPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        messageActions: {
          ...platform.capabilities.messageActions!,
          delete: {
            own: { supported: true, maxAgeSeconds: 120 },
            others: { supported: true, maxAgeSeconds: 120 },
          },
        },
      },
    }
    const { rpc } = await createRpc(limitedPlatform)
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const groupChannel = { _: 'inputChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const history = await rpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const oldIncomingId = (history.messages[0] as tl.RawMessage).id

    await expect(rpc.deleteMessages({
      _: 'channels.deleteMessages', channel: groupChannel, id: [oldIncomingId],
    }, groupChannel)).resolves.toMatchObject({ ptsCount: 1 })

    const memberPlatform: IMPlatform = {
      ...limitedPlatform,
      async getConversationMember(localSession, target, userId) {
        const member = await platform.getConversationMember!(localSession, target, userId)
        return userId === localSession.userId && member
          ? { ...member, role: 'member', permissions: { ...member.permissions, deleteAnyMessage: false } }
          : member
      },
    }
    const { rpc: memberRpc } = await createRpc(memberPlatform)
    await memberRpc.getDialogs(dialogsRequest())
    const memberHistory = await memberRpc.getHistory(historyRequest({
      _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO,
    })) as tl.messages.RawMessages
    const memberOldIncomingId = (memberHistory.messages[0] as tl.RawMessage).id
    await expect(memberRpc.deleteMessages({
      _: 'channels.deleteMessages', channel: groupChannel, id: [memberOldIncomingId],
    }, groupChannel)).rejects.toMatchObject({ text: 'MESSAGE_DELETE_FORBIDDEN' })
  })

  it('serves the peer metadata RPCs required by desktop group and channel views', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const channelId = peerTlId('parent-channel')
    const group = { _: 'inputChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const channel = { _: 'inputChannel' as const, channelId, accessHash: Long.ZERO }

    const groupSettings = await rpc.getPeerSettings({
      _: 'messages.getPeerSettings',
      peer: { _: 'inputPeerChannel', channelId: groupId, accessHash: Long.ZERO },
    })
    const fullGroup = await rpc.getFullChannel({ _: 'channels.getFullChannel', channel: group })
    const fullChannel = await rpc.getFullChannel({ _: 'channels.getFullChannel', channel })
    const self = await rpc.getChannelParticipant({
      _: 'channels.getParticipant', channel, participant: { _: 'inputPeerSelf' },
    })
    const participants = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel, filter: { _: 'channelParticipantsRecent' },
      offset: 0, limit: 200, hash: Long.ZERO,
    })
    const admins = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel, filter: { _: 'channelParticipantsAdmins' },
      offset: 0, limit: 200, hash: Long.ZERO,
    })
    const sendAs = await rpc.getSendAs({
      _: 'channels.getSendAs', peer: { _: 'inputPeerChannel', channelId, accessHash: Long.ZERO },
    })

    expect(groupSettings).toMatchObject({ _: 'messages.peerSettings', chats: [{ title: 'QQ Group' }] })
    expect(fullGroup).toMatchObject({
      _: 'messages.chatFull', fullChat: { _: 'channelFull', id: groupId, participantsCount: 23 },
    })
    expect(fullChannel).toMatchObject({
      _: 'messages.chatFull', fullChat: { _: 'channelFull', id: channelId, participantsCount: 42 },
    })
    expect(self).toMatchObject({
      _: 'channels.channelParticipant', participant: { _: 'channelParticipantCreator' },
    })
    expect(participants).toMatchObject({ _: 'channels.channelParticipants', count: 3 })
    expect(admins).toMatchObject({
      _: 'channels.channelParticipants', count: 2,
      participants: [
        { _: 'channelParticipantCreator', adminRights: { manageTopics: true } },
        { _: 'channelParticipantAdmin', adminRights: { deleteMessages: true } },
      ],
    })
    expect(sendAs).toMatchObject({ _: 'channels.sendAsPeers', peers: [{ peer: { _: 'peerUser' } }] })
    for (const result of [groupSettings, fullGroup, fullChannel, self, participants, admins, sendAs]) {
      expect(() => roundTrip(result)).not.toThrow()
    }
  })

  it('projects owner, administrator, and member chat permissions without inventing creator rights', async () => {
    const roles: Array<{ id: string, role: 'owner' | 'administrator' | 'member' }> = [
      { id: 'owner-group', role: 'owner' },
      { id: 'admin-group', role: 'administrator' },
      { id: 'member-group', role: 'member' },
    ]
    const selected: IMPlatform = {
      ...platform,
      async getDialogs() {
        return { dialogs: roles.map(({ id, role }) => ({
          conversation: {
            id, kind: 'group' as const, title: id, selfRole: role,
            selfPermissions: {
              ...ownerPermissions,
              manageAdministrators: role === 'owner',
            },
          },
          unreadCount: 0,
        })) }
      },
    }
    const { rpc } = await createRpc(selected)
    const result = await rpc.getDialogs(dialogsRequest()) as unknown as tl.messages.RawPeerDialogs
    const chats = new Map(result.chats.flatMap((chat) =>
      chat._ === 'channel' || chat._ === 'chat' ? [[chat.title, chat] as const] : []))

    expect(chats.get('owner-group')).toMatchObject({ creator: true, adminRights: { addAdmins: true } })
    expect(chats.get('admin-group')).toMatchObject({
      creator: undefined, adminRights: { changeInfo: true, banUsers: true, deleteMessages: true, addAdmins: false },
    })
    expect(chats.get('member-group')).toMatchObject({ creator: undefined, adminRights: undefined })
  })

  it('promotes and demotes members only when the current account may manage administrators', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const channel = {
      _: 'inputChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO,
    }
    const participants = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel, filter: { _: 'channelParticipantsRecent' },
      offset: 0, limit: 100, hash: Long.ZERO,
    }) as tl.channels.RawChannelParticipants
    const bob = participants.users.find((user) => user._ === 'user' && user.firstName === 'Bob') as tl.RawUser
    const userId = { _: 'inputUser' as const, userId: bob.id, accessHash: Long.ZERO }

    await rpc.editChannelAdmin({
      _: 'channels.editAdmin', channel, userId,
      adminRights: { _: 'chatAdminRights', deleteMessages: true }, rank: '',
    })
    await rpc.editChannelAdmin({
      _: 'channels.editAdmin', channel, userId,
      adminRights: { _: 'chatAdminRights' }, rank: '',
    })

    expect(memberRoleCalls).toEqual([
      { conversationId: 'group', userId: 'bob', role: 'administrator' },
      { conversationId: 'group', userId: 'bob', role: 'member' },
    ])

    const deniedPlatform: IMPlatform = {
      ...platform,
      async getConversationMember(localSession, target, targetUserId) {
        const member = await platform.getConversationMember!(localSession, target, targetUserId)
        return targetUserId === localSession.userId && member
          ? { ...member, role: 'member', permissions: { ...member.permissions, manageAdministrators: false } }
          : member
      },
    }
    const { rpc: denied } = await createRpc(deniedPlatform)
    await denied.getDialogs(dialogsRequest())
    await expect(denied.editChannelAdmin({
      _: 'channels.editAdmin', channel, userId,
      adminRights: { _: 'chatAdminRights', deleteMessages: true }, rank: '',
    })).rejects.toMatchObject({ text: 'CHAT_ADMIN_REQUIRED' })
  })

  it('projects Telegram mute and kick requests to platform moderation actions', async () => {
    const moderationCalls: Array<{ userId: string, action: unknown }> = []
    const moderationPlatform: IMPlatform = {
      ...platform,
      async moderateConversationMember(_session, _conversation, userId, action) {
        moderationCalls.push({ userId, action })
      },
    }
    const { rpc } = await createRpc(moderationPlatform)
    await rpc.getDialogs(dialogsRequest())
    const channel = { _: 'inputChannel' as const, channelId: peerTlId('group'), accessHash: Long.ZERO }
    await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel,
      filter: { _: 'channelParticipantsRecent' }, offset: 0, limit: 100, hash: Long.ZERO,
    })
    const bob = await rpc.userTlId('bob')

    await rpc.editChannelBanned({
      _: 'channels.editBanned', channel,
      participant: { _: 'inputPeerUser', userId: bob, accessHash: Long.ZERO },
      bannedRights: { _: 'chatBannedRights', sendMessages: true, untilDate: 1_900_000_000 },
    })
    await rpc.editChannelBanned({
      _: 'channels.editBanned', channel,
      participant: { _: 'inputPeerUser', userId: bob, accessHash: Long.ZERO },
      bannedRights: { _: 'chatBannedRights', viewMessages: true, untilDate: 0 },
    })
    expect(moderationCalls).toEqual([
      { userId: 'bob', action: { type: 'mute', untilDate: 1_900_000_000 } },
      { userId: 'bob', action: { type: 'kick', rejectAddRequest: true } },
    ])
  })

  it('serves channel-scoped message, chat-list, and read RPCs', async () => {
    const { rpc } = await createRpc()
    await rpc.getDialogs(dialogsRequest())
    const groupId = peerTlId('group')
    const channelId = peerTlId('parent-channel')
    const group = { _: 'inputChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const channel = { _: 'inputChannel' as const, channelId, accessHash: Long.ZERO }
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const channelPeer = { _: 'inputPeerChannel' as const, channelId, accessHash: Long.ZERO }
    const groupHistory = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const channelHistory = await rpc.getHistory(historyRequest(channelPeer)) as tl.messages.RawMessages
    const groupMessage = groupHistory.messages[0] as tl.RawMessage
    const channelMessage = channelHistory.messages[0] as tl.RawMessage

    const groupMessages = await rpc.getChannelMessages({
      _: 'channels.getMessages', channel: group,
      id: [{ _: 'inputMessageID', id: groupMessage.id }],
    })
    const channelMessages = await rpc.getChannelMessages({
      _: 'channels.getMessages', channel,
      id: [{ _: 'inputMessageID', id: channelMessage.id }],
    })
    const legacyChannelMessages = await rpc.getChannelMessages({
      _: 'channels.getMessages', channel,
      id: [channelMessage.id],
    })
    const chats = await rpc.getChannels({ _: 'channels.getChannels', id: [group, channel, group] })

    expect(groupMessages).toMatchObject({
      _: 'messages.channelMessages',
      messages: [{ _: 'message', message: 'QQ Group' }],
      chats: [{ _: 'channel', id: groupId, title: 'QQ Group' }],
    })
    expect(channelMessages).toMatchObject({
      _: 'messages.channelMessages',
      messages: [{ _: 'message', message: 'Discord / general' }],
      chats: [{ _: 'channel', id: channelId, title: 'Discord / general' }],
    })
    expect(legacyChannelMessages).toMatchObject({
      _: 'messages.channelMessages',
      messages: [{ _: 'message', id: channelMessage.id, message: 'Discord / general' }],
    })
    expect(chats).toMatchObject({
      _: 'messages.chats',
      chats: [
        { _: 'channel', id: groupId, title: 'QQ Group' },
        { _: 'channel', id: channelId, title: 'Discord / general' },
      ],
    })
    await expect(rpc.readChannelHistory({
      _: 'channels.readHistory', channel, maxId: channelMessage.id,
    })).resolves.toEqual({ _: 'boolTrue' })
    await expect(rpc.readChannelMessageContents({
      _: 'channels.readMessageContents', channel, id: [channelMessage.id],
    })).resolves.toEqual({ _: 'boolTrue' })
    for (const result of [groupMessages, channelMessages, legacyChannelMessages, chats]) {
      expect(() => roundTrip(result)).not.toThrow()
    }
  })

  it('scopes read boundaries when direct and channel message IDs collide', async () => {
    const readTargets: Array<{ conversationId: string, messageId?: string, markAll?: boolean }> = []
    const readPlatform: IMPlatform = {
      ...platform,
      capabilities: {
        ...platform.capabilities,
        sync: { readState: { read: true, write: true, events: true } },
      },
      async markRead(_session, target) { readTargets.push(target) },
    }
    const { rpc } = await createRpc(readPlatform)
    await rpc.getDialogs(dialogsRequest())
    const directPeer = {
      _: 'inputPeerUser' as const, userId: await rpc.userTlId('direct'), accessHash: Long.ZERO,
    }
    const groupId = peerTlId('group')
    const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    const directHistory = await rpc.getHistory(historyRequest(directPeer)) as tl.messages.RawMessages
    const groupHistory = await rpc.getHistory(historyRequest(groupPeer)) as tl.messages.RawMessages
    const directMessage = directHistory.messages[0] as tl.RawMessage
    const groupMessage = groupHistory.messages[0] as tl.RawMessage
    expect(groupMessage.id).toBe(directMessage.id)

    await rpc.readHistory({ _: 'messages.readHistory', peer: directPeer, maxId: directMessage.id })
    await rpc.readChannelHistory({
      _: 'channels.readHistory',
      channel: { _: 'inputChannel', channelId: groupId, accessHash: Long.ZERO },
      maxId: groupMessage.id,
    })

    await vi.waitFor(() => expect(readTargets).toEqual([
      { conversationId: 'direct', messageId: 'message-direct' },
      { conversationId: 'group', messageId: 'message-group' },
    ]))
  })

  it('projects every group as a megagroup and reuses its cached member snapshot', async () => {
    const calls: Array<{ cursor?: string, limit?: number }> = []
    const allMembers = ['self', 'alice', 'bob', 'carol', 'dave'].map((id, index) => ({
      user: { id, firstName: id },
      role: index === 0 ? 'owner' as const : 'member' as const,
      permissions: {
        manageConversation: index === 0, manageMembers: index === 0,
        deleteAnyMessage: index === 0, editAnyMessage: false,
        pinMessages: index === 0, inviteMembers: true,
      },
    }))
    const paginatedPlatform: IMPlatform = {
      ...platform,
      async getConversationMembers(_session, _target, query = {}) {
        calls.push(query)
        const start = Number(query.cursor?.replace('cursor-', '') ?? 0)
        const limit = query.limit ?? 100
        const members = allMembers.slice(start, start + limit)
        const next = start + members.length
        return {
          members,
          total: allMembers.length,
          nextCursor: next < allMembers.length ? `cursor-${next}` : undefined,
        }
      },
    }
    const { rpc } = await createRpc(paginatedPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const groupId = peerTlId('group')
    const group = { _: 'inputChannel' as const, channelId: groupId, accessHash: Long.ZERO }
    expect(dialogs.dialogs.find((dialog) =>
      ((dialog as tl.RawDialog).peer as tl.RawPeerChannel).channelId === groupId)).toBeDefined()
    expect(dialogs.chats).toContainEqual(expect.objectContaining({
      _: 'channel', title: 'QQ Group', megagroup: true,
      defaultBannedRights: { _: 'chatBannedRights', untilDate: 0 },
    }))

    await rpc.getFullChannel({ _: 'channels.getFullChannel', channel: group })
    expect(calls).toEqual([])

    const first = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsRecent' },
      offset: 0, limit: 2, hash: Long.ZERO,
    })
    const second = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsRecent' },
      offset: 2, limit: 2, hash: Long.ZERO,
    })
    const admins = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsAdmins' },
      offset: 0, limit: 2, hash: Long.ZERO,
    })
    expect(calls).toEqual([{ cursor: undefined, limit: 100 }])
    expect(first).toMatchObject({
      _: 'channels.channelParticipants', count: 5,
      users: [{ firstName: 'self' }, { firstName: 'alice' }],
    })
    expect(second).toMatchObject({
      _: 'channels.channelParticipants', count: 5,
      users: [{ firstName: 'bob' }, { firstName: 'carol' }],
    })
    expect(admins).toMatchObject({
      _: 'channels.channelParticipants', count: 1,
      users: [{ firstName: 'self' }],
    })
    expect(() => roundTrip(first)).not.toThrow()
    expect(() => roundTrip(second)).not.toThrow()
  })

  it('fills Android member windows from short QQNT pages and searches all mention candidates', async () => {
    const calls: Array<{ cursor?: string, limit?: number }> = []
    const permissions = {
      manageConversation: false, manageMembers: false, deleteAnyMessage: false,
      editAnyMessage: false, pinMessages: false, inviteMembers: true,
    }
    const allMembers = Array.from({ length: 125 }, (_, index) => ({
      user: {
        id: `member-${index}`,
        firstName: index === 87 ? 'Needle User' : `Member ${index}`,
        username: String(10_000 + index),
        // QQ members may only be addressable by their native UIN/nickname;
        // keep those fields in metadata so Telegram mention search can match
        // values that are not exposed as a Telegram username.
        ...(index === 87 ? { metadata: { qq: '1000371852035', qqName: '冰雨' } } : {}),
      },
      title: index === 112 ? 'Target Alias' : undefined,
      role: 'member' as const,
      permissions,
    }))
    const shortPagePlatform: IMPlatform = {
      ...platform,
      async getConversationMembers(_session, _target, query = {}) {
        calls.push(query)
        const start = Number(query.cursor?.replace('cursor-', '') ?? 0)
        const emitted = Math.min(query.limit ?? 100, 30)
        const members = allMembers.slice(start, start + emitted)
        const next = start + members.length
        return {
          members,
          total: allMembers.length,
          nextCursor: next < allMembers.length ? `cursor-${next}` : undefined,
        }
      },
    }
    const { rpc } = await createRpc(shortPagePlatform)
    await rpc.getDialogs(dialogsRequest())
    const group = {
      _: 'inputChannel' as const,
      channelId: peerTlId('group'),
      accessHash: Long.ZERO,
    }

    const first = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsRecent' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })
    const second = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsRecent' },
      offset: 100, limit: 25, hash: Long.ZERO,
    })
    const mentions = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group, filter: { _: 'channelParticipantsMentions' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })
    const searchedMention = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group,
      filter: { _: 'channelParticipantsMentions', q: 'needle' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })
    const qqMention = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group,
      filter: { _: 'channelParticipantsMentions', q: '1000371852035' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })
    const nameMention = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group,
      filter: { _: 'channelParticipantsMentions', q: '冰雨' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })
    const tagMention = await rpc.getChannelParticipants({
      _: 'channels.getParticipants', channel: group,
      filter: { _: 'channelParticipantsMentions', q: '@target alias' },
      offset: 0, limit: 100, hash: Long.ZERO,
    })

    expect(calls).toEqual([0, 30, 60, 90, 120].map((offset) => ({
      cursor: offset ? `cursor-${offset}` : undefined,
      limit: 100,
    })))
    expect(first).toMatchObject({
      _: 'channels.channelParticipants', count: 125,
      users: [
        { firstName: 'Member 0' },
        ...Array.from({ length: 98 }, () => expect.any(Object)),
        { firstName: 'Member 99' },
      ],
    })
    expect(second).toMatchObject({
      _: 'channels.channelParticipants', count: 125,
      users: [
        { firstName: 'Member 100' },
        ...Array.from({ length: 23 }, () => expect.any(Object)),
        { firstName: 'Member 124' },
      ],
    })
    expect(mentions).toMatchObject({ _: 'channels.channelParticipants', count: 125 })
    expect(mentions.users).toHaveLength(100)
    expect(searchedMention).toMatchObject({
      _: 'channels.channelParticipants', count: 1, users: [{ firstName: 'Needle User' }],
    })
    expect(qqMention).toMatchObject({
      _: 'channels.channelParticipants', count: 1, users: [{ firstName: 'Needle User' }],
    })
    expect(nameMention).toMatchObject({
      _: 'channels.channelParticipants', count: 1, users: [{ firstName: 'Needle User' }],
    })
    expect(tagMention).toMatchObject({
      _: 'channels.channelParticipants', count: 1,
      participants: [{ _: 'channelParticipant', rank: 'Target Alias' }],
      users: [{ firstName: 'Member 112' }],
    })
    for (const result of [first, second, mentions, searchedMention, qqMention, nameMention, tagMention]) {
      expect(() => roundTrip(result)).not.toThrow()
    }
  })

  it('projects known child channels as forum topics and routes topic sends to the child', async () => {
    const { rpc } = await createRpc()
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const parent = dialogs.chats.find((chat) => chat._ === 'channel' && chat.title === 'Discord / general')
    if (!parent || parent._ !== 'channel') throw new Error('forum parent missing')
    const peer = { _: 'inputPeerChannel' as const, channelId: parent.id, accessHash: Long.ZERO }
    const topics = await rpc.getForumTopics({
      _: 'messages.getForumTopics', peer, offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100,
    })
    expect(topics).toMatchObject({
      _: 'messages.forumTopics', count: 1,
      topics: [{ _: 'forumTopic', title: 'Discord / support' }],
      messages: [{ _: 'message', peerId: { _: 'peerChannel', channelId: parent.id } }],
      chats: [{ _: 'channel', id: parent.id, forum: true }],
    })
    expect(subdialogCalls).toEqual([{ parentId: 'parent-channel', limit: 100, afterId: undefined }])
    const topic = topics.topics[0] as tl.RawForumTopic
    const byId = await rpc.getForumTopics({ _: 'messages.getForumTopicsByID', peer, topics: [topic.id] })
    expect(byId.topics).toMatchObject([{ id: topic.id, title: 'Discord / support' }])
    const legacyTopics = await rpc.getLegacyForumTopics({
      _: 'channels.getForumTopics',
      channel: { _: 'inputChannel', channelId: parent.id, accessHash: Long.ZERO },
      offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100,
    })
    const legacyById = await rpc.getLegacyForumTopics({
      _: 'channels.getForumTopicsByID',
      channel: { _: 'inputChannel', channelId: parent.id, accessHash: Long.ZERO },
      topics: [topic.id],
    })
    expect(legacyTopics).toEqual(topics)
    expect(legacyById).toEqual(byId)
    const replies = await rpc.getReplies({
      _: 'messages.getReplies', peer, msgId: topic.id,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawChannelMessages
    expect(replies).toMatchObject({
      _: 'messages.channelMessages', topics: [{ id: topic.id }],
      messages: [{ _: 'message', message: 'Discord / support', peerId: { _: 'peerChannel', channelId: parent.id } }],
    })

    await rpc.sendMessage({
      _: 'messages.sendMessage', peer, message: 'to topic', randomId: Long.fromNumber(3),
      replyTo: { _: 'inputReplyToMessage', replyToMsgId: topic.id, topMsgId: topic.id },
    })
    expect(sentTargets.at(-1)).toBe('subchannel')
    const updated = await rpc.getReplies({
      _: 'messages.getReplies', peer, msgId: topic.id,
      offsetId: 0, offsetDate: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0, hash: Long.ZERO,
    }) as tl.messages.RawChannelMessages
    expect(updated.messages[0]).toMatchObject({
      _: 'message', message: 'to topic',
      replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: topic.id },
    })
    for (const result of [topics, byId, legacyTopics, legacyById, replies, updated]) {
      expect(() => roundTrip(result)).not.toThrow()
    }
  })

  it('grants modern Telegram clients writable defaults for ordinary group members', async () => {
    const memberGroup: IMConversation = {
      id: 'member-group', kind: 'group', title: 'Member Group', selfRole: 'member',
    }
    const memberPlatform: IMPlatform = {
      ...platform,
      async getDialogs() {
        return {
          dialogs: [{ conversation: memberGroup, unreadCount: 0, lastMessage: source(memberGroup) }],
        }
      },
      async getHistory() {
        return { messages: [source(memberGroup)] }
      },
    }
    const { rpc } = await createRpc(memberPlatform)

    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const chat = dialogs.chats[0]

    expect(chat).toMatchObject({
      _: 'channel', title: memberGroup.title, megagroup: true,
      defaultBannedRights: { _: 'chatBannedRights', untilDate: 0 },
    })
    expect(chat).toMatchObject({ creator: undefined, adminRights: undefined })
    expect(roundTrip(chat)).toMatchObject({
      _: 'channel',
      defaultBannedRights: {
        _: 'chatBannedRights', sendMessages: false, sendMedia: false, sendPlain: false, untilDate: 0,
      },
    })
  })

  it('clicks bot buttons on the message of the tapped group even when another group reuses its id', async () => {
    const menuGroup: IMConversation = { id: 'menu-group', kind: 'group', title: 'Menu Group', selfRole: 'member' }
    const otherGroup: IMConversation = { id: 'other-group', kind: 'group', title: 'Other Group', selfRole: 'member' }
    // Channel message ids come from QQ msgSeq, so unrelated groups collide.
    const plain: IMMessage = {
      id: 'plain', conversationId: otherGroup.id, senderId: 'alice', timestamp: 10,
      content: { parts: [{ type: 'text', text: '我还没试过' }] },
      metadata: { qqMsgSeq: '5000', telegramMessageId: 5000 },
    }
    const menu: IMMessage = {
      id: 'menu', conversationId: menuGroup.id, senderId: 'bot', timestamp: 20,
      content: {
        parts: [{ type: 'text', text: '卫戍协议控制台' }],
        inlineKeyboard: { rows: [{ buttons: [{
          type: 'callback', text: '服务器状态', data: 'BOT1.0_status',
          metadata: { qqnt: { id: 'ac.status', botAppid: '102106848' } },
        }] }] },
      },
      metadata: { qqMsgSeq: '5000', telegramMessageId: 5000 },
    }
    const byId = new Map([[plain.id, plain], [menu.id, menu]])
    const clickInlineButton = vi.fn(async () => ({ message: '已发送', alert: false }))
    const clickPlatform: IMPlatform = {
      ...platform,
      async getDialogs() {
        return { dialogs: [
          // The unrelated message is materialized last and wins the TL-id cache.
          { conversation: menuGroup, unreadCount: 0, lastMessage: menu },
          { conversation: otherGroup, unreadCount: 0, lastMessage: plain },
        ] }
      },
      async getHistory(_session, target) {
        return { messages: [...byId.values()].filter((message) => message.conversationId === target.id) }
      },
      async getMessage(_session, _target, id) { return byId.get(id) ?? null },
      clickInlineButton,
    }
    const { rpc } = await createRpc(clickPlatform)
    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    const ids = dialogs.messages.map((message) => message.id)
    expect(ids[0]).toBe(ids[1])
    const msgId = ids[0]!

    const peer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('menu-group'), accessHash: Long.ZERO }
    await expect(rpc.getBotCallbackAnswer({
      _: 'messages.getBotCallbackAnswer', peer, msgId, data: Buffer.from('BOT1.0_status'),
    })).resolves.toEqual({ _: 'messages.botCallbackAnswer', message: '已发送', cacheTime: 0 })
    expect(clickInlineButton).toHaveBeenCalledWith(session, {
      conversationId: 'menu-group', messageId: 'menu', nativeSequence: '5000',
    }, expect.objectContaining({ data: 'BOT1.0_status' }))

    const otherPeer = { _: 'inputPeerChannel' as const, channelId: rpc.peerTlId('other-group'), accessHash: Long.ZERO }
    await expect(rpc.getBotCallbackAnswer({
      _: 'messages.getBotCallbackAnswer', peer: otherPeer, msgId, data: Buffer.from('BOT1.0_status'),
    })).rejects.toMatchObject({ code: 400, text: 'DATA_INVALID' })
  })

  it('projects read-only groups with explicit send restrictions', async () => {
    const readOnlyGroup: IMConversation = {
      id: 'read-only-group', kind: 'group', title: 'Read-only Group', selfRole: 'member',
      metadata: { readOnly: true },
    }
    const readOnlyPlatform: IMPlatform = {
      ...platform,
      async getDialogs() {
        return {
          dialogs: [{ conversation: readOnlyGroup, unreadCount: 0, lastMessage: source(readOnlyGroup) }],
        }
      },
      async getHistory() {
        return { messages: [source(readOnlyGroup)] }
      },
    }
    const { rpc } = await createRpc(readOnlyPlatform)

    const dialogs = await rpc.getDialogs(dialogsRequest()) as tl.messages.RawDialogs
    expect(dialogs.chats[0]).toMatchObject({
      _: 'channel',
      defaultBannedRights: {
        _: 'chatBannedRights', sendMessages: true, sendMedia: true, sendPlain: true, untilDate: 0,
      },
    })
  })
})
