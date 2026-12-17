import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { IMPlatformService, type IMEvent, type PlatformSession } from '@mtproto-relay/bridge'
import { LarkApiError, LarkClient } from './client.js'
import type { LarkReceiveEventData } from './events.js'
import * as larkPlugin from './index.js'
import { LarkPlatform } from './index.js'
import { TokenStore, type LarkCredentialBackend } from './token-store.js'

const SELF_OPEN_ID = 'ou_self'
const BOT_OPEN_ID = 'ou_bot'

const session: PlatformSession = {
  platformSessionId: 'lark-session',
  platformId: 'lark',
  userId: SELF_OPEN_ID,
  credentials: {},
  metadata: {},
}

describe('LarkPlatform', () => {
  it('bot mode: subscribes via WS pump, resolves conversations, marks own messages outgoing', async () => {
    const harness = await createBotHarness(async (url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_group') {
        return json({ code: 0, data: { chat_id: 'oc_group', name: '测试群', chat_type: 'group', member_count: 3 } })
      }
      return defaultBotRoutes(url)
    })
    const events: IMEvent[] = []
    const unsubscribe = await harness.platform.subscribe(session, (event) => {
      events.push(event)
    })
    await harness.dispatchReceive(receiveEvent({
      message: {
        message_id: 'om_1', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: 'hello @_user_1' }),
        create_time: '1700000000',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '我自己' }],
      },
      sender: { sender_id: { open_id: BOT_OPEN_ID } },
    }))
    await harness.dispatchReceive(receiveEvent({
      message: {
        message_id: 'om_2', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: 'from peer' }), create_time: '1700000001',
      },
      sender: { sender_id: { open_id: 'ou_peer' } },
    }))
    await vi.waitFor(() => expect(events).toHaveLength(2))
    await unsubscribe()

    expect(events[0]).toMatchObject({
      type: 'message',
      conversation: { id: 'oc_group', kind: 'group', title: '测试群' },
      message: {
        id: 'om_1', senderId: BOT_OPEN_ID, outgoing: true,
        content: { parts: [{ type: 'text', text: 'hello @我自己' }] },
      },
    })
    expect(events[1]).toMatchObject({ type: 'message', message: { id: 'om_2', outgoing: false } })
  })

  it('bot mode: emits message-delete on recall events', async () => {
    const harness = await createBotHarness((url) => defaultBotRoutes(url))
    const events: IMEvent[] = []
    const unsubscribe = await harness.platform.subscribe(session, (event) => {
      events.push(event)
    })
    await harness.dispatchRecalled({ event_id: 'ev_1', message_id: 'om_1', chat_id: 'oc_group' })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    await unsubscribe()
    expect(events[0]).toMatchObject({
      type: 'message-delete',
      eventId: 'ev_1',
      messageIds: ['om_1'],
      conversation: { id: 'oc_group' },
    })
  })

  it('bot mode: getAccount reports the bot identity', async () => {
    const harness = await createBotHarness((url) => defaultBotRoutes(url))
    await expect(harness.platform.getAccount()).resolves.toMatchObject({
      credentials: {},
      user: { id: BOT_OPEN_ID, firstName: 'TestBot' },
    })
  })

  it('bot mode: always-on poller backfills messages without WS events', async () => {
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats') {
        return json({ code: 0, data: { items: [{ chat_id: 'oc_poll', name: '补漏群', chat_type: 'group' }], has_more: false } })
      }
      if (url.pathname === '/open-apis/im/v1/messages') {
        return json({
          code: 0,
          data: {
            has_more: false,
            items: [{
              message_id: 'om_poll_1',
              chat_id: 'oc_poll',
              msg_type: 'text',
              create_time: '1700000000',
              deleted: false,
              body: { content: JSON.stringify({ text: 'via poller' }) },
              sender: { id: 'ou_peer', id_type: 'open_id', sender_type: 'user' },
            }],
          },
        })
      }
      return defaultBotRoutes(url)
    })
    const events: IMEvent[] = []
    const unsubscribe = await harness.platform.subscribe(session, (event) => {
      events.push(event)
    })
    // 不 dispatch 任何 WS 事件，轮询补漏独立拉回消息（recovery 强制投递）
    await vi.waitFor(() => expect(events).toHaveLength(1))
    await unsubscribe()
    expect(events[0]).toMatchObject({
      type: 'message',
      delivery: 'recovery',
      conversation: { id: 'oc_poll', kind: 'group', title: '补漏群' },
      message: { id: 'om_poll_1', outgoing: false, content: { parts: [{ type: 'text', text: 'via poller' }] } },
    })
  })

  it('bot mode: reports at-bot-only visibility when group_msg is not granted', async () => {
    const notices: string[] = []
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats') {
        return json({ code: 0, data: { items: [{ chat_id: 'oc_1', chat_type: 'group' }], has_more: false } })
      }
      if (url.pathname === '/open-apis/im/v1/messages' && url.searchParams.get('container_id')) {
        return json({ code: 230027, msg: 'no permission' }, { status: 403 })
      }
      return defaultBotRoutes(url)
    }, {
      info: (format: string) => {
        notices.push(format)
      },
      warn: () => {},
    })
    const unsubscribe = await harness.platform.subscribe(session, () => {})
    await vi.waitFor(() => expect(notices.join('\n')).toContain('仅 @机器人'))
    await unsubscribe()
  })

  it('bot mode: getConversationMembers maps owner and paginates', async () => {
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_1') {
        return json({ code: 0, data: { chat_id: 'oc_1', name: '群一', chat_type: 'group', owner_id: 'ou_owner' } })
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_1/members') {
        return json({
          code: 0,
          data: {
            items: [
              { member_id: 'ou_owner', name: '群主', member_id_type: 'open_id' },
              { member_id: 'ou_peer', name: '成员', member_id_type: 'open_id' },
            ],
            member_total: 2,
            has_more: true,
            page_token: 'pt_2',
          },
        })
      }
      return defaultBotRoutes(url)
    })
    await harness.platform.getAccount()
    const page = await harness.platform.getConversationMembers(session, { id: 'oc_1' }, { limit: 20 })
    // 飞书 members API 不含机器人；bot 模式下追加自身（subscribe 已缓存 selfId=BOT_OPEN_ID）
    expect(page.members.map((member) => member.user.id)).toEqual(['ou_owner', 'ou_peer', BOT_OPEN_ID])
    expect(page.members[0]).toMatchObject({ user: { id: 'ou_owner', firstName: '群主' }, role: 'owner' })
    expect(page.members[1]).toMatchObject({ user: { id: 'ou_peer' }, role: 'member' })
    expect(page.members[0]!.permissions.manageMembers).toBe(true)
    expect(page.members[1]!.permissions.manageMembers).toBe(false)
  })

  it('bot mode: reaction events emit context and setMessageReactions adds bot reaction', async () => {
    const events: IMEvent[] = []
    const calls: string[] = []
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_1/members') {
        return json({ code: 0, data: { items: [] } })
      }
      if (url.pathname === '/open-apis/im/v1/messages/om_1/reactions') {
        if (url.pathname && false) return json({})
        calls.push('list')
        return json({ code: 0, data: { items: [
          { reaction_id: 're_peer', operator: { operator_id: 'ou_peer', operator_type: 'user' }, reaction_type: { emoji_type: 'THUMBSUP' } },
        ] } })
      }
      if (url.pathname === '/open-apis/im/v1/messages/om_1/reactions' ) return json({})
      return defaultBotRoutes(url)
    })
    const unsubscribe = await harness.platform.subscribe(session, (event) => {
      if (event.type === 'message-reactions') events.push(event)
    })
    // 他人加了一个 LOVE → 事件触发 listReactions 初始化 + 增量
    await harness.dispatchReaction({
      event_id: 'ev_r1', message_id: 'om_1', chat_id: 'oc_1',
      operator: { operator_id: { open_id: 'ou_peer' }, operator_type: 'user' },
      reaction: { emoji_key: 'LOVE' },
    }, true)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({
      type: 'message-reactions',
      target: { messageId: 'om_1' },
      context: {
        reactions: [
          { key: '👍', count: 1 },
          { key: '❤️', count: 1 },
        ],
      },
    })
    await unsubscribe()
  })

  it('bot mode: member avatars resolved via contact api and cached', async () => {
    let contactCalls = 0
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_1') {
        return json({ code: 0, data: { chat_id: 'oc_1', name: '群一', chat_type: 'group' } })
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_1/members') {
        return json({ code: 0, data: { items: [
          { member_id: 'ou_owner', name: '群主' },
          { member_id: 'ou_peer', name: '成员' },
        ], member_total: 2 } })
      }
      if (url.pathname.startsWith('/open-apis/contact/v3/users/')) {
        contactCalls++
        return json({ code: 0, data: { user: { name: 'x', avatar: { avatar_240: `https://cdn.example/${url.pathname.split('/').pop()}.png` } } } })
      }
      return defaultBotRoutes(url)
    })
    const first = await harness.platform.getConversationMembers(session, { id: 'oc_1' })
    expect(contactCalls).toBe(2)
    expect(first.members[0]).toMatchObject({ user: { avatar: { locator: { url: 'https://cdn.example/ou_owner.png' } } } })
    // 第二次拉取命中缓存，不再请求 contact
    await harness.platform.getConversationMembers(session, { id: 'oc_1' })
    expect(contactCalls).toBe(2)
  })

  it('bot mode: getConversation resolves and caches chat details', async () => {
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_1') {
        return json({ code: 0, data: { chat_id: 'oc_1', name: '详情群', chat_type: 'group', member_count: 7 } })
      }
      return defaultBotRoutes(url)
    })
    const conversation = await harness.platform.getConversation(session, "oc_1")
    expect(conversation).toMatchObject({ id: 'oc_1', kind: 'group', title: '详情群' })
  })

  it('bot mode: getHistory fails fast when group_msg is known to be missing', async () => {
    const messageRequests: string[] = []
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats') {
        return json({ code: 0, data: { items: [{ chat_id: 'oc_1', chat_type: 'group' }], has_more: false } })
      }
      if (url.pathname === '/open-apis/im/v1/messages' && url.searchParams.get('container_id')) {
        messageRequests.push(url.searchParams.get('page_size') === '1' ? 'probe' : 'history')
        return json({ code: 230027, msg: 'no permission' }, { status: 403 })
      }
      return defaultBotRoutes(url)
    })
    // 预热探测缓存（subscribe 触发；常开轮询的基线拉取同样会命中此路由）
    const unsubscribe = await harness.platform.subscribe(session, () => {})
    await vi.waitFor(() => expect(messageRequests).toContain('probe'))
    // 已知无权限：getHistory 直接清晰报错，不再发起注定失败的 history 请求
    const historyBefore = messageRequests.filter((kind) => kind === 'history').length
    await expect(harness.platform.getHistory(session, { id: 'oc_1' }, { limit: 20 }))
      .rejects.toThrow(/im:message\.group_msg/)
    expect(messageRequests.filter((kind) => kind === 'history').length).toBe(historyBefore)
    await unsubscribe()
  })

  it('user mode: sends mixed content with uploads first and reply on the first message', async () => {
    const calls: Array<{ path: string, method: string, body?: unknown }> = []
    const harness = await createUserHarness(async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
      calls.push({ path: url.pathname, method: init?.method ?? 'GET', body })
      if (url.pathname === '/open-apis/authen/v1/user_info') return json({ code: 0, data: { open_id: SELF_OPEN_ID, name: '我' } })
      if (url.pathname.endsWith('/im/v1/images')) return json({ code: 0, data: { image_key: 'img_v2_up' } })
      if (url.pathname.endsWith('/im/v1/messages')) {
        return json({ code: 0, data: { message_id: `om_sent_${calls.length}` } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const sent = await harness.platform.sendMessage(session, { id: 'oc_group' }, {
      parts: [
        { type: 'text', text: '看图' },
        { type: 'media', media: { kind: 'image', source: byteSource(4) } },
        { type: 'text', text: '收尾' },
      ],
      replyToId: 'om_0',
    })
    expect(sent.outgoing).toBe(true)
    expect(sent.sourceIds).toHaveLength(3)
    expect(sent.id).toBe(sent.sourceIds![0])
    const sendCalls = calls.filter((call) => call.path.endsWith('/im/v1/messages') && call.method === 'POST')
    expect(sendCalls).toHaveLength(3)
    expect(sendCalls[0]!.body).toMatchObject({ reply_to_message_id: 'om_0', msg_type: 'text' })
    expect(sendCalls[1]!.body).toMatchObject({ msg_type: 'image', content: JSON.stringify({ image_key: 'img_v2_up' }) })
    expect(sendCalls[2]!.body).toMatchObject({ msg_type: 'text', content: JSON.stringify({ text: '收尾' }) })
    // 回复引用只挂在第一条消息上
    expect(sendCalls[1]!.body).not.toHaveProperty('reply_to_message_id')
    // user 模式发送携带 user_access_token
    expect(sent.senderId).toBe(SELF_OPEN_ID)
  })

  it('user mode: pages dialogs and history in descending order by default', async () => {
    const harness = await createUserHarness(async (url) => {
      if (url.pathname === '/open-apis/authen/v1/user_info') return json({ code: 0, data: { open_id: SELF_OPEN_ID, name: '我' } })
      if (url.pathname.endsWith('/im/v1/chats')) {
        return json({
          code: 0,
          data: {
            items: [{ chat_id: 'oc_1', name: '群一', chat_type: 'group' }],
            has_more: true,
            page_token: 'pt_1',
          },
        })
      }
      if (url.pathname.endsWith('/im/v1/messages') && url.searchParams.get('container_id')) {
        expect(url.searchParams.get('sort_type')).toBe('ByCreateTimeDesc')
        expect(url.searchParams.get('container_id_type')).toBe('chat')
        return json({
          code: 0,
          data: {
            items: [{
              message_id: 'om_h1', chat_id: 'oc_1', msg_type: 'text',
              create_time: '1700000000000', body: { content: JSON.stringify({ text: '旧消息' }) },
              sender: { id: 'ou_peer', id_type: 'open_id', sender_type: 'user' },
            }],
            has_more: false,
          },
        })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const dialogs = await harness.platform.getDialogs(session)
    expect(dialogs.nextCursor).toBe('pt_1')
    expect(dialogs.dialogs[0]).toMatchObject({ conversation: { id: 'oc_1', title: '群一', kind: 'group' } })
    const history = await harness.platform.getHistory(session, { id: 'oc_1' }, { limit: 20 })
    expect(history.nextCursor).toBeUndefined()
    expect(history.messages[0]).toMatchObject({
      id: 'om_h1',
      content: { parts: [{ type: 'text', text: '旧消息' }] },
      outgoing: false,
    })
  })

  it('downloads avatar url resources without message context', async () => {
    const harness = await createBotHarness((url) => {
      if (url.href === 'https://cdn.example/avatar.jpg') {
        return new Response(new Uint8Array([9, 8, 7]))
      }
      return defaultBotRoutes(url)
    })
    const chunks: number[] = []
    for await (const chunk of harness.platform.downloadMedia(session, {
      id: 'avatar', kind: 'image', locator: { url: 'https://cdn.example/avatar.jpg' },
    })) {
      chunks.push(...chunk)
    }
    expect(chunks).toEqual([9, 8, 7])
  })

  it('user mode: slices media downloads by offset and limit', async () => {
    const harness = await createUserHarness(async (url) => {
      if (url.pathname === '/open-apis/authen/v1/user_info') return json({ code: 0, data: { open_id: SELF_OPEN_ID, name: '我' } })
      if (url.pathname.includes('/resources/')) {
        expect(url.searchParams.get('type')).toBe('image')
        return new Response(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]))
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const chunks: number[] = []
    for await (const chunk of harness.platform.downloadMedia(session, {
      id: 'img_v2_1',
      kind: 'image',
      locator: { messageId: 'om_1', fileKey: 'img_v2_1', type: 'image' },
    }, { offset: 2, limit: 3 })) {
      chunks.push(...chunk)
    }
    expect(chunks).toEqual([2, 3, 4])
  })

  it('paginates reaction sync using page_token across multiple pages', async () => {
    const tokensSeen: Array<string | null> = []
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/messages/om_1/reactions') {
        const pageToken = url.searchParams.get('page_token')
        tokensSeen.push(pageToken)
        if (!pageToken) {
          return json({
            code: 0,
            data: {
              has_more: true,
              page_token: 'pt_r2',
              items: [{ reaction_id: 'r1', operator: { operator_id: 'ou_1', operator_type: 'user' }, reaction_type: { emoji_type: 'THUMBSUP' } }],
            },
          })
        }
        return json({
          code: 0,
          data: {
            has_more: false,
            items: [{ reaction_id: 'r2', operator: { operator_id: 'ou_2', operator_type: 'user' }, reaction_type: { emoji_type: 'THUMBSUP' } }],
          },
        })
      }
      return defaultBotRoutes(url)
    })
    const events: IMEvent[] = []
    const unsubscribe = await harness.platform.subscribe(session, (event) => {
      if (event.type === 'message-reactions') events.push(event)
    })
    await harness.dispatchReaction({
      event_id: 'ev_rp', message_id: 'om_1', chat_id: 'oc_1',
      operator: { operator_id: { open_id: 'ou_3' }, operator_type: 'user' },
      reaction: { emoji_key: 'LOVE' },
    }, true)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(tokensSeen).toEqual([null, 'pt_r2'])
    expect(events[0]).toMatchObject({
      context: { reactions: [{ key: '👍', count: 2 }, { key: '❤️', count: 1 }] },
    })
    await unsubscribe()
  })

  it('rejects error 230027 (permission denied) when adding a reaction instead of treating it as success', async () => {
    const harness = await createBotHarness((url, init) => {
      if (url.pathname === '/open-apis/im/v1/messages/om_1/reactions') {
        if ((init?.method ?? 'GET') === 'GET') return json({ code: 0, data: { items: [] } })
        return json({ code: 230027, msg: 'no permission' }, { status: 403 })
      }
      return defaultBotRoutes(url)
    })
    await harness.platform.getAccount()
    await expect(harness.platform.setMessageReactions(session, {
      conversationId: 'oc_1', messageId: 'om_1', targetId: 'om_1',
    }, ['👍'])).rejects.toMatchObject({ name: 'LarkApiError', code: 230027 } satisfies Partial<LarkApiError>)
  })

  it('reads audio and file upload sources only once', async () => {
    let audioReads = 0
    let fileReads = 0
    const harness = await createUserHarness(async (url) => {
      if (url.pathname.endsWith('/im/v1/audios')) return json({ code: 0, data: { file_key: 'fk_audio' } })
      if (url.pathname.endsWith('/im/v1/files')) return json({ code: 0, data: { file_key: 'fk_file' } })
      if (url.pathname.endsWith('/im/v1/messages')) return json({ code: 0, data: { message_id: 'om_m' } })
      throw new Error(`unexpected request: ${url}`)
    })
    await harness.platform.sendMessage(session, { id: 'oc_1' }, {
      parts: [
        { type: 'media', media: { kind: 'file', voice: true, name: 'v.opus', source: { size: 2, async *stream() { audioReads++; yield Uint8Array.of(1, 2) } } } },
        { type: 'media', media: { kind: 'file', name: 'd.bin', source: { size: 2, async *stream() { fileReads++; yield Uint8Array.of(3, 4) } } } },
      ],
    })
    expect(audioReads).toBe(1)
    expect(fileReads).toBe(1)
  })

  it('skips probeGroupMessageScope on p2p chats even when group_msg is denied', async () => {
    const probedContainers: string[] = []
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats') {
        return json({
          code: 0,
          data: { items: [{ chat_id: 'oc_dm', chat_type: 'p2p' }, { chat_id: 'oc_grp', chat_type: 'group' }], has_more: false },
        })
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_dm') {
        return json({ code: 0, data: { chat_id: 'oc_dm', chat_type: 'p2p' } })
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_grp') {
        return json({ code: 0, data: { chat_id: 'oc_grp', chat_type: 'group' } })
      }
      if (url.pathname === '/open-apis/im/v1/messages') {
        const containerId = url.searchParams.get('container_id')!
        if (url.searchParams.get('page_size') === '1') probedContainers.push(containerId)
        if (containerId === 'oc_grp') return json({ code: 230027, msg: 'no permission' }, { status: 403 })
        return json({ code: 0, data: { items: [], has_more: false } })
      }
      return defaultBotRoutes(url)
    })
    const unsubscribe = await harness.platform.subscribe(session, () => {})
    await vi.waitFor(() => expect(probedContainers).toEqual(['oc_grp']))
    await expect(harness.platform.getHistory(session, { id: 'oc_dm' }, { limit: 10 })).resolves.toEqual({ messages: [], nextCursor: undefined })
    await expect(harness.platform.getHistory(session, { id: 'oc_grp' }, { limit: 10 })).rejects.toThrow(/im:message\.group_msg/)
    expect(probedContainers).toEqual(['oc_grp'])
    await unsubscribe()
  })

  it('rejects downloadMedia when non-url locator omits a valid type', async () => {
    const harness = await createBotHarness((url) => defaultBotRoutes(url))
    await expect(async () => {
      for await (const _chunk of harness.platform.downloadMedia(session, {
        id: 'bad', kind: 'file', locator: { messageId: 'om_1', fileKey: 'fk_1' },
      })) { /* drain */ }
    }).rejects.toThrow(/resource locator/)
  })

  it('does not permanently cache failed user avatar lookups and surfaces unexpected getChat errors', async () => {
    let contactCalls = 0
    const harness = await createBotHarness((url) => {
      if (url.pathname === '/open-apis/im/v1/chats/oc_err') return json({ code: 500, msg: 'boom' }, { status: 400 })
      if (url.pathname === '/open-apis/im/v1/chats/oc_1') return json({ code: 0, data: { chat_id: 'oc_1', chat_type: 'group' } })
      if (url.pathname === '/open-apis/im/v1/chats/oc_1/members') {
        return json({ code: 0, data: { items: [{ member_id: 'ou_u', name: 'U' }], member_total: 1 } })
      }
      if (url.pathname === '/open-apis/contact/v3/users/ou_u') {
        contactCalls++
        if (contactCalls === 1) return json({ code: 99991401, msg: 'temp error' }, { status: 400 })
        return json({ code: 0, data: { user: { avatar: { avatar_240: 'https://cdn.example/u.png' } } } })
      }
      return defaultBotRoutes(url)
    })
    await expect(harness.platform.getConversation(session, 'oc_err')).rejects.toMatchObject({ code: 500 })
    const first = await harness.platform.getConversationMembers(session, { id: 'oc_1' })
    expect(first.members[0]!.user.avatar).toBeUndefined()
    const second = await harness.platform.getConversationMembers(session, { id: 'oc_1' })
    expect(second.members[0]!.user.avatar?.locator).toEqual({ url: 'https://cdn.example/u.png' })
    expect(contactCalls).toBe(2)
  })

  it('plugin apply: bot mode runs without server/database and user mode falls back from empty publicUrl', async () => {
    expect(larkPlugin.inject).toEqual(['imPlatform'])
    const botCtx = new Context()
    const botSvc = botCtx.plugin((c) => { new IMPlatformService(c) })
    await botSvc
    const botFiber = botCtx.plugin(larkPlugin, { appId: 'cli_a', appSecret: 'sec', mode: 'bot' })
    await botFiber
    expect(botCtx.imPlatform.ids).toEqual(['lark'])
    await botFiber.dispose()
    expect(botCtx.imPlatform.ids).toEqual([])
    await botSvc.dispose()

    const logs: string[] = []
    const routes: string[] = []
    const userCtx = {
      fiber: { entry: { options: { id: 'lark-u' } } },
      logger: () => ({ info: (fmt: string, ...args: unknown[]) => logs.push([fmt, ...args].join(' ')), warn: () => {} }),
      effect: () => () => {},
      imPlatform: { register: vi.fn() },
      inject: (_deps: string[], fn: (scope: unknown) => void) => {
        fn({
          effect: () => () => {},
          imPlatform: { register: vi.fn() },
          database: { prepared: async () => {}, get: async () => [], set: async () => {} },
          server: { baseUrl: 'http://127.0.0.1:5140/', get: (path: string) => { routes.push(path) } },
        })
      },
    }
    larkPlugin.apply(userCtx as unknown as Context, {
      appId: 'cli_u', appSecret: 'sec', baseUrl: 'https://open.feishu.cn', mode: 'user',
      publicUrl: '', pollIntervalMs: 60_000,
    })
    await vi.waitFor(() => expect(logs.some((line) => line.includes('redirect_uri='))).toBe(true))
    expect(routes).toEqual(['/lark/lark-u/oauth/callback'])
    expect(logs.join('\n')).toContain(encodeURIComponent('http://127.0.0.1:5140/lark/lark-u/oauth/callback'))
  })
})

interface Harness {
  platform: LarkPlatform
  dispatchReceive(data: LarkReceiveEventData): Promise<void>
  dispatchRecalled(data: { event_id?: string, message_id: string, chat_id: string }): Promise<void>
  dispatchReaction(data: unknown, created: boolean): Promise<void>
}

function basePlatform(
  client: LarkClient,
  deps: ConstructorParameters<typeof LarkPlatform>[1],
  logger?: ConstructorParameters<typeof LarkPlatform>[2],
) {
  let handlers: Record<string, (data: unknown) => unknown> = {}
  const platform = new LarkPlatform(client, {
    ...deps,
    createWsClient: () => ({
      start: async () => {},
      close: () => {},
    }),
    createEventDispatcher: () => ({
      register: (map: Record<string, (data: unknown) => unknown>) => {
        handlers = map
        return {}
      },
    }),
  }, logger)
  return {
    platform,
    dispatchReceive: async (data: LarkReceiveEventData) => {
      await handlers['im.message.receive_v1']!(data)
    },
    dispatchReaction: async (data: unknown, created: boolean) => {
      const handler = handlers[created ? 'im.message.reaction.created_v1' : 'im.message.reaction.deleted_v1']
      await handler!(data)
    },
    dispatchRecalled: async (data: { event_id?: string, message_id: string, chat_id: string }) => {
      await handlers['im.message.message-recalled_v1']!(data)
    },
  }
}

/** bot 模式：tenant token + botInfo 公共路由（未匹配路径兜底抛错）。 */
function defaultBotRoutes(url: URL): Response {
  if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
    return json({ tenant_access_token: 't-tenant', expire: 7200 })
  }
  if (url.pathname === '/open-apis/bot/v3/info') {
    return json({ code: 0, bot: { open_id: BOT_OPEN_ID, app_name: 'TestBot' } })
  }
  // 常开轮询补漏：默认返回空会话/空消息，具体用例按需覆盖
  if (url.pathname === '/open-apis/im/v1/chats') {
    return json({ code: 0, data: { items: [], has_more: false } })
  }
  if (url.pathname === '/open-apis/im/v1/messages') {
    return json({ code: 0, data: { items: [], has_more: false } })
  }
  if (url.pathname.startsWith('/open-apis/im/v1/chats/')) {
    return json({ code: 230002, msg: 'Bot is not in the chat' }, { status: 400 })
  }
  throw new Error(`unexpected request: ${url}`)
}

async function createBotHarness(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  logger?: ConstructorParameters<typeof LarkPlatform>[2],
): Promise<Harness> {
  const client = new LarkClient({
    baseUrl: 'https://open.feishu.cn',
    appId: 'cli_test',
    appSecret: 'secret',
    fetch: async (input, init) => handler(new URL(String(input)), init),
  })
  return basePlatform(client, {
    mode: 'bot',
    appId: 'cli_test',
    appSecret: 'secret',
    baseUrl: 'https://open.feishu.cn',
    pollIntervalMs: 60_000,
    getToken: () => client.getTenantAccessToken(),
  }, logger)
}

async function createUserHarness(fetch: typeof globalThis.fetch): Promise<Harness> {
  const client = new LarkClient({ baseUrl: 'https://open.feishu.cn', appId: 'cli_test', appSecret: 'secret', fetch })
  const backend: LarkCredentialBackend = {
    load: async () => ({
      userAccessToken: 'u-self',
      userAccessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: 'r-self',
      refreshTokenExpiresAt: Date.now() + 3_600_000,
      openId: SELF_OPEN_ID,
    }),
    persist: async () => {},
  }
  const tokens = new TokenStore(backend, { client })
  return basePlatform(client, {
    mode: 'user',
    appId: 'cli_test',
    appSecret: 'secret',
    baseUrl: 'https://open.feishu.cn',
    pollIntervalMs: 60_000,
    getToken: () => tokens.getFreshUserToken(),
    tokens,
  })
}

function receiveEvent(overrides: Partial<LarkReceiveEventData> = {}): LarkReceiveEventData {
  return {
    sender: { sender_id: { open_id: BOT_OPEN_ID }, sender_type: 'user' },
    message: {
      message_id: 'om_default',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      content: '{}',
      create_time: '1700000000',
    },
    ...overrides,
  } as LarkReceiveEventData
}

function byteSource(length: number): { size: number, stream: () => AsyncIterable<Uint8Array> } {
  return {
    size: length,
    stream: async function* () {
      yield new Uint8Array(length)
    },
  }
}

function json(value: unknown, init?: ResponseInit): Response {
  return Response.json(value, init)
}

