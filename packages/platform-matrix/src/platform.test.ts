import { describe, expect, it, vi } from 'vitest'
import type { IMEvent, PlatformSession } from '@mtproto-relay/bridge'
import { MatrixPlatform } from './index.js'
import type { MatrixSyncResponse } from './types.js'

const session: PlatformSession = {
  platformSessionId: 'matrix-session',
  platformId: 'matrix',
  userId: '@me:example.org',
  credentials: {},
  metadata: {},
}

const roomState = [
  event('m.room.create', {}, { stateKey: '' }),
  event('m.room.name', { name: 'Team Room' }, { stateKey: '' }),
  event('m.room.avatar', { url: 'mxc://example.org/room-avatar' }, { stateKey: '' }),
  event('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }, { stateKey: '' }),
  event('m.room.power_levels', {
    users: { '@admin:example.org': 100 }, users_default: 0, state_default: 50, redact: 50,
  }, { stateKey: '' }),
  event('m.room.member', {
    membership: 'join', displayname: 'Me', avatar_url: 'mxc://example.org/me-avatar',
  }, { stateKey: '@me:example.org', sender: '@me:example.org' }),
  event('m.room.member', {
    membership: 'join', displayname: 'Alice', avatar_url: 'mxc://example.org/alice-avatar',
  }, { stateKey: '@alice:example.org', sender: '@alice:example.org' }),
]

describe('MatrixPlatform', () => {
  it('maps account profiles, direct rooms, state, unread counts, and media timelines', async () => {
    const fetch = routeFetch((url) => {
      if (url.pathname.endsWith('/account/whoami')) return json({ user_id: '@me:example.org' })
      if (url.pathname.includes('/profile/')) return json({
        displayname: 'Matrix Me', avatar_url: 'mxc://example.org/me-avatar',
      })
      if (url.pathname.endsWith('/sync')) return json({
        next_batch: 's1',
        account_data: { events: [{ type: 'm.direct', content: { '@alice:example.org': ['!room:example.org'] } }] },
        rooms: { join: {
          '!room:example.org': {
            state: { events: roomState },
            summary: { 'm.heroes': ['@alice:example.org'], 'm.joined_member_count': 2 },
            unread_notifications: { notification_count: 4 },
            timeline: { events: [event('m.room.message', {
              msgtype: 'm.image', body: 'photo.png', url: 'mxc://example.org/photo',
              info: { mimetype: 'image/png', size: 123, w: 640, h: 480 },
            }, { id: '$photo', sender: '@alice:example.org', ts: 2_000 })] },
          },
        } },
      } satisfies MatrixSyncResponse)
      throw new Error(`unexpected request: ${url}`)
    })
    const platform = createPlatform(fetch)

    await expect(platform.getAccount()).resolves.toMatchObject({
      user: {
        id: '@me:example.org', firstName: 'Matrix Me', username: 'me',
        avatar: { locator: { mxc: 'mxc://example.org/me-avatar' } },
      },
    })
    const page = await platform.getDialogs(session)
    expect(page.total).toBe(1)
    expect(page.dialogs[0]).toMatchObject({
      unreadCount: 4,
      conversation: {
        id: '!room:example.org', kind: 'direct', title: 'Team Room',
        avatar: { locator: { mxc: 'mxc://example.org/room-avatar' } },
        metadata: { encrypted: true, participantsCount: 2 },
      },
      lastMessage: {
        id: '$photo', sender: { firstName: 'Alice' },
        content: { parts: [{ type: 'media', media: {
          kind: 'image', mimeType: 'image/png', width: 640, height: 480,
          locator: { mxc: 'mxc://example.org/photo' },
        } }] },
      },
    })
  })

  it('uses event context for anchored history and exposes encrypted placeholders', async () => {
    const paths: string[] = []
    const fetch = routeFetch((url) => {
      paths.push(`${url.pathname}${url.search}`)
      if (url.pathname.includes('/context/')) return json({ start: 'history-token', events_before: [] })
      if (url.pathname.endsWith('/messages')) return json({
        end: 'older-token',
        chunk: [
          event('m.room.encrypted', { algorithm: 'm.megolm.v1.aes-sha2' }, {
            id: '$encrypted', sender: '@alice:example.org', ts: 3_000,
          }),
          event('m.room.message', { msgtype: 'm.text', body: 'hello' }, {
            id: '$plain', sender: '@alice:example.org', ts: 2_000,
          }),
        ],
        state: roomState,
      })
      throw new Error(`unexpected request: ${url}`)
    })
    const platform = createPlatform(fetch)

    const history = await platform.getHistory(session, { id: '!room:example.org' }, {
      before: { id: '$anchor', timestamp: 4 }, limit: 20,
    })
    expect(paths[0]).toContain('/context/%24anchor?limit=0')
    expect(paths[1]).toContain('from=history-token')
    expect(history.nextCursor).toBe('older-token')
    expect(history.messages).toHaveLength(2)
    expect(history.messages[0]).toMatchObject({
      id: '$encrypted', metadata: { matrixEncrypted: true },
      content: { parts: [{ type: 'text' }] },
    })
    expect(history.messages[1]?.content.parts).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('sends mixed content, reports upload progress, edits, redacts, marks read, and slices downloads', async () => {
    const requests: Array<{ path: string, method: string, body?: unknown }> = []
    let sent = 0
    const fetch = routeFetch(async (url, init) => {
      let body: unknown
      if (typeof init?.body === 'string') body = JSON.parse(init.body)
      else if (init?.body instanceof ReadableStream) {
        body = Array.from(new Uint8Array(await new Response(init.body).arrayBuffer()))
      }
      else if (init?.body instanceof Uint8Array) body = Array.from(init.body as Uint8Array)
      requests.push({ path: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', body })
      if (url.pathname.endsWith('/upload')) return json({ content_uri: 'mxc://example.org/uploaded' })
      if (url.pathname.includes('/send/')) return json({ event_id: `$sent-${++sent}` })
      if (url.pathname.includes('/redact/')) return json({ event_id: '$redaction' })
      if (url.pathname.endsWith('/read_markers')) return json({})
      if (url.pathname.includes('/download/')) return new Response(new Uint8Array([1, 2, 3, 4, 5]))
      throw new Error(`unexpected request: ${url}`)
    })
    const platform = createPlatform(fetch)
    const progress: number[] = []
    const message = await platform.sendMessage(session, { id: '!room:example.org' }, {
      replyToId: '$reply',
      parts: [
        { type: 'text', text: 'caption' },
        {
          type: 'media',
          media: {
            kind: 'file', name: 'report.txt', mimeType: 'text/plain', size: 3,
            source: { size: 3, async *stream() { yield new Uint8Array([7]); yield new Uint8Array([8, 9]) } },
          },
        },
      ],
    }, { onProgress: (value) => { progress.push(value.transferredBytes) } })

    expect(message).toMatchObject({ id: '$sent-1', sourceIds: ['$sent-1', '$sent-2'], outgoing: true })
    expect(progress).toEqual([1, 3])
    const sendBodies = requests.filter((request) => request.path.includes('/send/')).map((request) => request.body)
    expect(sendBodies[0]).toMatchObject({
      msgtype: 'm.text', body: 'caption', 'm.relates_to': { 'm.in_reply_to': { event_id: '$reply' } },
    })
    expect(sendBodies[1]).toMatchObject({
      msgtype: 'm.file', body: 'report.txt', url: 'mxc://example.org/uploaded', info: { size: 3 },
    })

    const edited = await platform.editMessage(session, {
      conversationId: '!room:example.org', messageId: '$logical', targetId: '$physical',
    }, { parts: [{ type: 'text', text: 'edited' }] })
    expect(edited.id).toBe('$logical')
    expect(requests.find((request) => request.path.includes('/send/') &&
      (request.body as { 'm.relates_to'?: { rel_type?: string } } | undefined)
        ?.['m.relates_to']?.rel_type === 'm.replace')?.body).toMatchObject({
        'm.new_content': { body: 'edited' }, 'm.relates_to': { event_id: '$physical' },
      })

    await platform.deleteMessages(session, { id: '!room:example.org' }, ['$one', '$one', '$two'])
    await platform.markRead(session, { conversationId: '!room:example.org', messageId: '$two' })
    expect(requests.filter((request) => request.path.includes('/redact/'))).toHaveLength(2)
    expect(requests.find((request) => request.path.endsWith('/read_markers'))?.body)
      .toEqual({ 'm.fully_read': '$two', 'm.read': '$two' })

    const chunks: number[] = []
    for await (const chunk of platform.downloadMedia(session, {
      id: 'media', kind: 'file', size: 5, locator: { mxc: 'mxc://example.org/file' },
    }, { offset: 1, limit: 3 })) chunks.push(...chunk)
    expect(chunks).toEqual([2, 3, 4])
  })

  it('maps members and Matrix power levels to bridge roles and permissions', async () => {
    const fetch = routeFetch((url) => {
      if (url.pathname.endsWith('/members')) return json({ chunk: roomState.filter((item) => item.type === 'm.room.member') })
      if (url.pathname.endsWith('/sync')) return json({
        next_batch: 's1', rooms: { join: { '!room:example.org': { state: { events: roomState } } } },
      })
      throw new Error(`unexpected request: ${url}`)
    })
    const platform = createPlatform(fetch, { userId: '@me:example.org' })
    await platform.getDialogs(session)
    const members = await platform.getConversationMembers(session, { id: '!room:example.org' })

    expect(members.total).toBe(2)
    expect(members.members.find((item) => item.user.id === '@alice:example.org')).toMatchObject({
      role: 'member', permissions: { inviteMembers: true, deleteAnyMessage: false },
    })
  })

  it('subscribes from an initial token and emits messages, edits, redactions, receipts, and conversation changes', async () => {
    let sync = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input))
      if (!url.pathname.endsWith('/sync')) throw new Error(`unexpected request: ${url}`)
      sync++
      if (sync === 1) return json({
        next_batch: 's0', rooms: { join: { '!room:example.org': { state: { events: roomState } } } },
      })
      if (sync === 2) {
        expect(url.searchParams.get('since')).toBe('s0')
        return json({
          next_batch: 's1', rooms: { join: { '!room:example.org': {
            state: { events: [event('m.room.name', { name: 'Renamed' }, { stateKey: '' })] },
            timeline: { events: [
              event('m.room.message', { msgtype: 'm.text', body: 'new' }, {
                id: '$new', sender: '@alice:example.org', ts: 10_000,
              }),
              event('m.room.message', {
                msgtype: 'm.text', body: '* fixed',
                'm.new_content': { msgtype: 'm.text', body: 'fixed' },
                'm.relates_to': { rel_type: 'm.replace', event_id: '$new' },
              }, { id: '$edit', sender: '@alice:example.org', ts: 11_000 }),
              event('m.room.redaction', {}, { id: '$redact', sender: '@me:example.org', ts: 12_000, redacts: '$old' }),
            ] },
            ephemeral: { events: [{
              type: 'm.receipt', content: { '$new': { 'm.read': { '@me:example.org': { ts: 13_000 } } } },
            }] },
          } } },
        })
      }
      return pendingUntilAbort(init?.signal)
    })
    const platform = createPlatform(fetch, { syncTimeoutMs: 50, userId: '@me:example.org' })
    const events: IMEvent[] = []
    const unsubscribe = await platform.subscribe(session, (value) => { events.push(value) })
    await vi.waitFor(() => expect(events).toHaveLength(5))
    await unsubscribe()

    expect(events.map((value) => value.type)).toEqual([
      'conversation', 'message', 'message-edit', 'message-delete', 'read',
    ])
    expect(events[0]).toMatchObject({ conversation: { title: 'Renamed' } })
    expect(events[2]).toMatchObject({ eventId: '$edit', message: { id: '$new', content: { parts: [{ text: 'fixed' }] } } })
    expect(events[3]).toMatchObject({ messageIds: ['$old'] })
    expect(events[4]).toMatchObject({ upToMessageId: '$new' })
  })

  it('aborts active subscriptions on stop and closes cleanly', async () => {
    let sync = 0
    let activeSignal: AbortSignal | null | undefined
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (++sync === 1) return json({ next_batch: 's0', rooms: { join: {} } })
      activeSignal = init?.signal
      return pendingUntilAbort(init?.signal)
    })
    const platform = createPlatform(fetch, { userId: '@me:example.org', syncTimeoutMs: 10_000 })
    const unsubscribe = await platform.subscribe(session, () => {})
    await vi.waitFor(() => expect(activeSignal).toBeDefined())

    await platform.stop()
    expect(activeSignal?.aborted).toBe(true)
    await expect(unsubscribe()).resolves.toBeUndefined()
    await expect(platform.subscribe(session, () => {})).rejects.toThrow('Matrix platform has stopped')
  })

  it('syncs push rules, tags, marked_unread, private receipts, mentions, ignored users, and u.* folders', async () => {
    const requests: Array<{ method: string, path: string, body?: unknown }> = []
    let ignoredUsers: Record<string, Record<string, never>> = { '@old:example.org': {} }
    let syncCall = 0
    const fetch = routeFetch(async (url, init) => {
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ method, path: url.pathname, body })
      if (url.pathname.endsWith('/sync')) {
        syncCall++
        if (syncCall === 1) {
          return json({
            next_batch: 's1',
            account_data: {
              events: [
                { type: 'm.ignored_user_list', content: { ignored_users: ignoredUsers } },
                {
                  type: 'm.push_rules',
                  content: {
                    global: {
                      override: [{
                        rule_id: '!r1:example.org',
                        enabled: true,
                        conditions: [{ kind: 'event_match', key: 'room_id', pattern: '!r1:example.org' }],
                        actions: [],
                      }],
                    },
                  },
                },
              ],
            },
            rooms: {
              join: {
                '!r1:example.org': {
                  state: { events: [event('m.room.name', { name: 'R1' }, { stateKey: '' })] },
                  account_data: {
                    events: [
                      { type: 'm.tag', content: { tags: { 'm.favourite': { order: 0.25 }, 'm.lowpriority': {}, 'u.Work': {} } } },
                      { type: 'com.famedly.marked_unread', content: { unread: true } },
                      { type: 'm.fully_read', content: { event_id: '$e1' } },
                    ],
                  },
                  unread_notifications: { notification_count: 2, highlight_count: 1 },
                  timeline: {
                    events: [
                      event('m.room.message', {
                        msgtype: 'm.text',
                        body: 'hi @me and @room',
                        'm.mentions': { user_ids: ['@me:example.org'], room: true },
                      }, { id: '$e2', sender: '@alice:example.org', ts: 5_000 }),
                    ],
                  },
                },
              },
            },
          } satisfies MatrixSyncResponse)
        }
        return pendingUntilAbort(init?.signal)
      }
      if (url.pathname.endsWith('/account_data/m.ignored_user_list') && method === 'GET') {
        return json({ ignored_users: ignoredUsers })
      }
      if (url.pathname.endsWith('/account_data/m.ignored_user_list') && method === 'PUT') {
        ignoredUsers = body.ignored_users
        return json({})
      }
      if (method === 'DELETE' && url.pathname.includes('!missing')) {
        return new Response(JSON.stringify({ errcode: 'M_NOT_FOUND', error: 'missing' }), { status: 404 })
      }
      return json({})
    })

    const platform = createPlatform(fetch, { userId: '@me:example.org' })
    const dialogs = await platform.getDialogs(session)
    expect(dialogs.dialogs[0]).toMatchObject({
      unreadCount: 2,
      state: {
        mute: { muted: true },
        pinned: true,
        pinOrder: 0.25,
        archived: true,
        unreadMark: true,
        unreadMentions: { count: 1 },
      },
    })
    expect(dialogs.dialogs[0]?.lastMessage?.content.parts[0]).toMatchObject({
      type: 'text',
      entities: expect.arrayContaining([
        { type: 'mention', offset: 3, length: 3, userId: '@me:example.org' },
        { type: 'mention-all', offset: 11, length: 5 },
      ]),
    })
    expect(await platform.getBlockedUsers()).toEqual(['@old:example.org'])
    expect(await platform.getFolders()).toEqual([{ id: 'u.Work', title: 'Work', memberIds: ['!r1:example.org'], order: 0 }])

    // markRead also clears m.marked_unread when currently true
    await platform.markRead(session, { conversationId: '!r1:example.org', messageId: '$e2' })
    expect(requests.some((r) => r.method === 'POST' && r.path.endsWith('/read_markers'))).toBe(true)
    expect(requests.some((r) => r.method === 'PUT' && r.path.endsWith('/account_data/m.marked_unread') && (r.body as any)?.unread === false)).toBe(true)

    // updateConversationState writes push rule, tags, and marked_unread
    await platform.updateConversationState(session, '!r1:example.org', {
      mute: { muted: false }, archived: false, pinned: true, pinOrder: 0.5, unreadMark: true,
    })
    expect(requests.some((r) => r.method === 'DELETE' && r.path.includes('/pushrules/global/override/'))).toBe(true)
    expect(requests.some((r) => r.method === 'DELETE' && r.path.endsWith('/tags/m.lowpriority'))).toBe(true)
    expect(requests.some((r) => r.method === 'PUT' && r.path.endsWith('/tags/m.favourite') && (r.body as any)?.order === 0.5)).toBe(true)

    // Concurrent blockUser calls are serialized without losing either user
    await Promise.all([
      platform.blockUser(session, '@b1:example.org', true),
      platform.blockUser(session, '@b2:example.org', true),
    ])
    expect(Object.keys(ignoredUsers).sort()).toEqual(['@b1:example.org', '@b2:example.org', '@old:example.org'])

    // Folder rename + member update
    const renamed = await platform.upsertFolder(session, { id: 'u.Work', title: 'Projects', memberIds: ['!r1:example.org', '!r2:example.org'] })
    expect(renamed).toEqual({ id: 'u.Projects', title: 'Projects', memberIds: ['!r1:example.org', '!r2:example.org'] })
    expect(requests.some((r) => r.method === 'DELETE' && r.path.includes('!r1%3A') && r.path.endsWith('/tags/u.Work'))).toBe(true)
    expect(requests.some((r) => r.method === 'PUT' && r.path.includes('!r2%3A') && r.path.endsWith('/tags/u.Projects'))).toBe(true)
    await platform.deleteFolder(session, 'u.Projects')
    expect(await platform.getFolders()).toEqual([])
  })

  it('reads m.read.private receipts and separates room account_data from global account_data', async () => {
    let call = 0
    const fetch = routeFetch(async (url, init) => {
      if (!url.pathname.endsWith('/sync')) return json({})
      call++
      if (call === 1) {
        return json({
          next_batch: 's0',
          account_data: { events: [{ type: 'm.push_rules', content: { global: { override: [] } } }] },
          rooms: { join: { '!r:example.org': { state: { events: [] } } } },
        })
      }
      if (call === 2) {
        return json({
          next_batch: 's1',
          account_data: {
            events: [{
              type: 'm.push_rules',
              content: { global: { override: [{ rule_id: '!r:example.org', enabled: true, conditions: [], actions: [] }] } },
            }],
          },
          rooms: {
            join: {
              '!r:example.org': {
                // Room-level fake m.direct must NOT overwrite global m.direct
                account_data: { events: [{ type: 'm.direct', content: { '@spoof:example.org': ['!r:example.org'] } }] },
                ephemeral: {
                  events: [{
                    type: 'm.receipt',
                    content: { '$priv': { 'm.read.private': { '@me:example.org': { ts: 9_999 } } } },
                  }],
                },
                unread_notifications: { notification_count: 0, highlight_count: 0 },
              },
            },
          },
        })
      }
      return pendingUntilAbort(init?.signal)
    })
    const platform = createPlatform(fetch, { userId: '@me:example.org' })
    const events: IMEvent[] = []
    const unsub = await platform.subscribe(session, (e) => { events.push(e) })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'read')).toBe(true))
    expect(events).toEqual([
      { type: 'conversation-state', conversationId: '!r:example.org', patch: { mute: { muted: true } } },
      { type: 'read', conversationId: '!r:example.org', upToMessageId: '$priv', unreadCount: 0, unreadMentions: { count: 0 }, clearMentions: true },
    ])
    await unsub()
  })
})

function createPlatform(fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) {
  return new MatrixPlatform({
    homeserver: 'https://matrix.example.org', accessToken: 'token', fetch,
    ...extra,
  })
}

function event(
  type: string,
  content: Record<string, unknown>,
  options: { id?: string, sender?: string, ts?: number, stateKey?: string, redacts?: string } = {},
) {
  return {
    type,
    content,
    event_id: options.id,
    sender: options.sender,
    origin_server_ts: options.ts,
    state_key: options.stateKey,
    redacts: options.redacts,
  }
}

function json(value: unknown, init?: ResponseInit): Response {
  return Response.json(value, init)
}

function routeFetch(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
): typeof globalThis.fetch {
  return async (input, init) => handler(new URL(String(input)), init)
}

function pendingUntilAbort(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}
