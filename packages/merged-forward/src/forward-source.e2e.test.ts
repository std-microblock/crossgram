import { Context } from 'cordis'
import Timer from '@cordisjs/plugin-timer'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import type { tl } from '@mtcute/core'
import Long from 'long'
import {
  DialogRpc,
  MessageProjectionPipeline,
  MessageStore,
  MtprotoBridgeService,
  defineModels,
  type BridgeSessionState,
  type IMConversation,
  type IMMessage,
  type IMMessageBundle,
  type IMMessageInput,
  type IMMessageSnapshot,
  type IMForwardMessagesOptions,
  type IMPlatform,
  type PlatformSession,
} from '@mtproto-relay/bridge'
import { Mtproto } from '@mtproto-relay/mtproto'
import * as mergedForward from './index.js'

const session: PlatformSession = {
  platformId: 'test', platformSessionId: 'merged-forward-forward-e2e', userId: 'self',
  credentials: {}, metadata: { firstName: 'Self' },
}

const outer: IMConversation = { id: 'outer-dialog', kind: 'group', title: 'Outer dialog' }
const bundle: IMMessageBundle = {
  id: 'bundle:forward-e2e', title: '群聊的聊天记录', preview: 'Alice: 有点烦',
  locator: { root: 'forward-e2e', conversationId: outer.id },
}
const archived: IMMessageSnapshot[] = [
  {
    id: 'archived-1', senderId: 'alice', timestamp: 100,
    sender: { id: 'alice', firstName: 'Alice' },
    content: { parts: [{ type: 'text', text: '有点烦' }] },
  },
  {
    id: 'archived-2', senderId: 'alice', timestamp: 101,
    sender: { id: 'alice', firstName: 'Alice' },
    content: { parts: [{ type: 'text', text: '这老师好像想要我发论文' }] },
  },
]
const outerMessage: IMMessage = {
  id: 'outer-message', conversationId: outer.id, senderId: 'alice', timestamp: 102,
  sender: { id: 'alice', firstName: 'Alice' },
  content: { parts: [{ type: 'message-bundle', bundle }] },
}

interface ForwardCall {
  from: string
  messageIds: string[]
  to: string
  options: IMForwardMessagesOptions
}

const forwards: ForwardCall[] = []
const sentInputs: IMMessageInput[] = []

function makePlatform(): IMPlatform {
  return {
    capabilities: {
      history: true,
      readState: { markRead: false, events: false },
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 20_000, maxMedia: 9 },
      conversations: { groups: true, channels: false, subchannels: false },
      messageActions: {
        delete: { own: { supported: true }, others: { supported: true } },
        edit: { mode: 'delete-and-resend' },
        forward: { mode: 'native', preservesAuthor: true },
      },
    },
    messageBundles: {
      async load() { return archived },
    },
    async subscribe() { return () => {} },
    async sendMessage(_session, conversation, content) {
      sentInputs.push(content)
      return {
        id: `sent-${sentInputs.length}`, conversationId: conversation.id, senderId: session.userId,
        timestamp: 300 + sentInputs.length, outgoing: true,
        content: { parts: content.parts.flatMap((part) => part.type === 'text'
          ? [{ type: 'text' as const, text: part.text }]
          : []) },
      }
    },
    // QQNT 的复制转发语义：按适配器拿到的源内容重发，不使用来源会话。
    async forwardMessages(_session, from, messageIds, to, options: IMForwardMessagesOptions = {}) {
      forwards.push({ from: from.id, messageIds: [...messageIds], to: to.id, options })
      return messageIds.map((_, index) => {
        const source = options.sourceMessages?.[index]
        if (!source) throw new Error('synthetic peer content was not passed to the adapter')
        return {
          id: `forwarded-${forwards.length}-${index}`, conversationId: to.id, senderId: session.userId,
          timestamp: 200 + index, outgoing: true,
          content: {
            parts: source.content.parts.flatMap((part) => part.type === 'text'
              ? [{ type: 'text' as const, text: part.text }]
              : []),
          },
        }
      })
    },
    async getDialogs() {
      return { dialogs: [{ conversation: outer, lastMessage: outerMessage, unreadCount: 0 }] }
    },
    async getHistory(_session, conversation) {
      return { messages: conversation.id === outer.id ? [outerMessage] : [] }
    },
    async getUser(_session, id) { return { id, firstName: id } },
  } as unknown as IMPlatform
}

const platform = makePlatform()
const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
  forwards.length = 0
  sentInputs.length = 0
})

interface Harness {
  ctx: Context
  dialogs: DialogRpc
  dispatch(request: tl.RpcMethod): Promise<unknown>
}

async function boot(): Promise<Harness> {
  const ctx = new Context()
  const database = ctx.plugin(Database)
  const sqlite = ctx.plugin(SQLiteDriver, { path: ':memory:' })
  await Promise.all([database, sqlite])
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  await ctx.plugin(Timer)
  const mtproto = ctx.plugin(Mtproto, { host: '127.0.0.1', port: 0 })
  await mtproto
  const pipeline = new MessageProjectionPipeline(ctx)
  const store = new MessageStore(ctx.database, undefined, undefined)
  // 会话状态先建好，`DialogRpc` 再通过插件注册表解析合成 peer 的内容。
  const state = {
    generation: {}, platform, session, projection: pipeline, stickers: {} as never,
    dialogs: undefined as never,
  } as unknown as BridgeSessionState
  const bridge = ctx.plugin((scope) => {
    new MtprotoBridgeService(scope, async () => state, 1)
  })
  await bridge
  state.dialogs = new DialogRpc(platform, session, store, {
    messageProjection: pipeline,
    virtualForward: {
      resolve: (fromPeer, messageIds) => ctx.mtprotoBridge.virtualForward.resolve(state, fromPeer, messageIds),
    },
  })
  const plugin = ctx.plugin(mergedForward)
  await plugin
  disposals.push(async () => {
    await plugin.dispose()
    await bridge.dispose()
    await mtproto.dispose()
    await sqlite.dispose()
    await database.dispose()
  })
  const rpc = { connection: { remoteAddress: '127.0.0.1' } } as never
  return {
    ctx,
    dialogs: state.dialogs,
    dispatch: (request) => ctx.mtproto.dispatch(rpc, request),
  }
}

/** 让客户端看到外层消息，并从卡片链接里拿到合成 chat 与外层的输入 peer。 */
async function openTranscript(
  harness: Harness,
): Promise<{ chatId: number, firstId: number, toPeer: tl.TypeInputPeer }> {
  const listed = await harness.dialogs.getDialogs({
    _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
    offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
  }) as tl.messages.RawDialogs
  const projected = listed.messages.find((item) => item._ === 'message') as tl.RawMessage
  const url = projected.entities?.find(
    (item): item is tl.RawMessageEntityTextUrl => item._ === 'messageEntityTextUrl',
  )?.url
  if (!url) throw new Error('merged-forward projection did not create a deep link')
  const [, chatText, firstText] = /bridgebundle_(\d+)\/(\d+)$/.exec(url)!
  const peer = listed.dialogs.find((item) => item._ === 'dialog')!.peer
  if (peer._ !== 'peerChannel') throw new Error('the outer dialog was not projected as a channel')
  return {
    chatId: Number(chatText), firstId: Number(firstText),
    toPeer: { _: 'inputPeerChannel', channelId: peer.channelId, accessHash: Long.ONE },
  }
}

describe('merged-forward transcript forwarding', () => {
  it('copies the archived messages into the target conversation', async () => {
    const harness = await boot()
    const { chatId, firstId, toPeer } = await openTranscript(harness)
    const secondId = mergedForward.transcriptMessageId(1, 0)

    const updates = await harness.dialogs.forwardMessages({
      _: 'messages.forwardMessages',
      fromPeer: { _: 'inputPeerChat', chatId },
      toPeer,
      id: [firstId, secondId],
      randomId: [Long.fromNumber(11), Long.fromNumber(12)],
      dropAuthor: false, dropMediaCaptions: false, noforwards: false, silent: false,
    }) as tl.RawUpdates

    expect(forwards).toHaveLength(1)
    expect(forwards[0]).toMatchObject({
      from: outer.id,
      messageIds: ['archived-1', 'archived-2'],
      to: outer.id,
      // 合成 peer 没有平台消息可以原生转发，只能复制。
      options: { dropAuthor: true },
    })
    expect(forwards[0]!.options.sourceMessages?.map((message) => message.content.parts))
      .toEqual([
        [{ type: 'text', text: '有点烦' }],
        [{ type: 'text', text: '这老师好像想要我发论文' }],
      ])
    expect(updates.updates.filter((update) =>
      update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage')
      .map((update) => (update as { message: tl.RawMessage }).message.message))
      .toEqual(['有点烦', '这老师好像想要我发论文'])
  })

  it('forwards a single archived message and drops the transcript author', async () => {
    const harness = await boot()
    const { chatId, toPeer } = await openTranscript(harness)
    const secondId = mergedForward.transcriptMessageId(1, 0)

    const updates = await harness.dialogs.forwardMessages({
      _: 'messages.forwardMessages',
      fromPeer: { _: 'inputPeerChat', chatId },
      toPeer,
      id: [secondId],
      randomId: [Long.fromNumber(13)],
      dropAuthor: true, dropMediaCaptions: false, noforwards: false, silent: false,
    }) as tl.RawUpdates

    expect(forwards).toHaveLength(1)
    expect(forwards[0]!.messageIds).toEqual(['archived-2'])
    expect(updates.updates.some((update) => update._ === 'updateMessageID')).toBe(true)
    expect(updates.updates
      .filter((update) => update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage')
      .map((update) => (update as { message: tl.RawMessage }).message.message))
      .toEqual(['这老师好像想要我发论文'])
  })

  it('rejects a message id that is not part of the transcript', async () => {
    const harness = await boot()
    const { chatId, toPeer } = await openTranscript(harness)

    await expect(harness.dialogs.forwardMessages({
      _: 'messages.forwardMessages',
      fromPeer: { _: 'inputPeerChat', chatId },
      toPeer,
      id: [mergedForward.transcriptMessageId(99, 0)],
      randomId: [Long.fromNumber(14)],
      dropAuthor: false, dropMediaCaptions: false, noforwards: false, silent: false,
    })).rejects.toMatchObject({ code: 400, text: 'MSG_ID_INVALID' })
    expect(forwards).toHaveLength(0)
  })
})
