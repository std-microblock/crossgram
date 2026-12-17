import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import Timer from '@cordisjs/plugin-timer'
import {
  defineModels, HistorySyncService, IMPlatformService, MessageStore,
  type IMConversation, type IMHistoryQuery, type IMMessage, type IMPlatform, type PlatformSession,
} from '@mtproto-relay/bridge'
import * as historyBackfill from './index.js'
import { HistoryBackfillWorker } from './worker.js'
import type { HistoryBackfillData } from './types.js'

const session: PlatformSession = {
  platformSessionId: 'backfill-session', platformId: 'qq', userId: 'self', credentials: {}, metadata: {},
}
const room: IMConversation = { id: 'room', kind: 'group', title: 'Room' }
const BASE = 1_800_000_000

const disposals: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await Promise.all(disposals.splice(0).map((dispose) => dispose()))
})

function message(sequence: number, extra: Partial<IMMessage> = {}): IMMessage {
  return {
    id: `msg-${sequence}`, conversationId: room.id, senderId: 'alice', timestamp: BASE + sequence,
    content: { parts: [{ type: 'text', text: `history line ${sequence}` }] },
    metadata: { qqMsgSeq: String(sequence) },
    ...extra,
  }
}

async function setup(upstreamMax: number, stored: number[], recalled: number[] = []) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  const store = new MessageStore(ctx.database)
  const queries: IMHistoryQuery[] = []
  const platform: IMPlatform = {
    capabilities: {
      history: true,
      sequenceHistory: 'group',
      send: { text: true, images: true, files: true, mixed: true, maxTextLength: 1, maxMedia: 1 },
      conversations: { groups: true, channels: true, subchannels: true },
    },
    async subscribe() { return () => {} },
    async sendMessage() { throw new Error('unused') },
    async getDialogs() { return { dialogs: [{ conversation: room, unreadCount: 0, lastMessage: message(upstreamMax) }] } },
    async getHistory(_session, _conversation, query = {}) {
      queries.push(query)
      if (!query.beforeSequence) throw new Error('backfill must request by sequence')
      const high = Number(query.beforeSequence)
      const sequences: number[] = []
      for (let sequence = high; sequence >= 1 && sequences.length < (query.limit ?? 50); sequence--) {
        sequences.push(sequence)
      }
      return {
        messages: sequences.filter((sequence) => !recalled.includes(sequence)).map((sequence) => message(sequence)),
        ...(sequences.length
          ? { coverage: { minSequence: String(sequences.at(-1)), maxSequence: String(sequences[0]) } }
          : {}),
      }
    },
  }
  await store.ingestDialogs(session, [{ conversation: room, unreadCount: 3, lastMessage: message(upstreamMax) }])
  await store.ingestMany(session, room, stored.map((sequence) => message(sequence)), { allocation: 'history' })
  const platforms = new IMPlatformService(ctx)
  platforms.activateSession('qq', platform, session)
  const sync = new HistorySyncService(ctx, store, platforms)
  return { ctx, store, sync, queries }
}

describe('history backfill e2e', () => {
  it('fills missing group history into SQLite by msgSeq without touching unread state', async () => {
    const { ctx, store, sync, queries } = await setup(60, [60, 30, 31, 32], [45])
    const worker = new HistoryBackfillWorker(sync, {
      enabled: true, idleAfterMs: 1_000, intervalMs: 10, pageSize: 10, dailyRequestCap: 100, maxAgeDays: 0,
    })
    const stateBefore = await store.getUpdateState(session.platformSessionId)

    for (let index = 0; index < 50 && await worker.tick(); index++) { /* drain */ }

    expect(queries[0]).toEqual({ beforeSequence: '59', limit: 10 })
    const stored = await store.readNativeSequences(session.platformSessionId, room.id, { limit: 1000 })
    expect(stored).toEqual(Array.from({ length: 60 }, (_, index) => 60 - index).filter((value) => value !== 45))
    const snapshot = worker.snapshot().sessions[0].conversations[0]
    expect(snapshot).toMatchObject({ gapCount: 0, floorReached: true, floorReason: 'start', covered: 60 })
    expect(snapshot.inserted).toBe(55)
    // 回填不影响会话未读数，也不产生 update 投递。
    const [conversation] = await ctx.database.get('mtproto_im_conversation', { platformConversationId: room.id })
    expect(conversation.unreadCount).toBe(3)
    expect(await ctx.database.get('mtproto_update_state', {})).toEqual([])
    expect(await store.getUpdateState(session.platformSessionId)).toMatchObject({
      pts: stateBefore.pts, qts: stateBefore.qts, seq: stateBefore.seq,
    })
    // 回填进来的消息立即可被本地搜索命中。
    const found = await store.searchMessages(session.platformSessionId, {
      platformConversationIds: [room.id], terms: ['line 7'], limit: 10,
    })
    expect(found.messages.map((item) => item.source.id)).toEqual(['msg-7'])
  })

  it('reports activity only for RPCs that mean someone is using a client', async () => {
    const { sync } = await setup(5, [5])
    // 客户端挂着时的周期性轮询：实测每分钟都会出现，不能当成「有人在用」。
    for (const method of [
      'updates.getDifference', 'updates.getChannelDifference', 'account.updateStatus',
      'messages.getPeerDialogs', 'messages.getMessagesReactions', 'messages.getTopReactions',
      'crossgram.getFileUrl', 'upload.getFile', 'stories.getPeerStories', 'help.getConfig',
    ]) sync.touch(session.platformSessionId, method)
    expect(sync.lastActivityAt(session.platformSessionId)).toBeUndefined()
    // 打开会话、搜索、发送、刷新会话列表这类会竞争数据库或上游的调用仍算活跃。
    for (const method of ['messages.getHistory', 'messages.search', 'messages.sendMessage', 'messages.getDialogs']) {
      sync.touch(session.platformSessionId, method)
      expect(sync.lastActivityAt(session.platformSessionId)).toBeTypeOf('number')
    }
  })

  it('runs headless without WebUI and uses the Cordis timer service', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    const tick = vi.fn(async () => false)
    vi.spyOn(HistoryBackfillWorker.prototype, 'tick').mockImplementation(tick)
    const timer = ctx.plugin(Timer)
    await timer
    const disposeSync = ctx.provide('historySync', {
      sessions: () => [],
      lastActivityAt: () => undefined,
    } as never)
    const plugin = ctx.plugin(historyBackfill, { intervalMs: 1_000, enabled: false })
    disposals.push(async () => {
      await plugin.dispose()
      disposeSync()
      await timer.dispose()
    })
    await plugin

    await vi.advanceTimersByTimeAsync(1_600)
    expect(tick).toHaveBeenCalledTimes(1)

    await plugin.dispose()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tick).toHaveBeenCalledTimes(1)
  })

  it('gates WebUI mutations on state change and subscribers, mutating snapshot in place', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    let data!: HistoryBackfillData
    let files!: { routes?: string[], source?: string }
    let hasSubscribers = false
    let mutations = 0
    let activeSessions: unknown[] = []
    let lastActivity: number | undefined
    const timer = ctx.plugin(Timer)
    await timer
    const disposeSync = ctx.provide('historySync', {
      sessions: () => activeSessions,
      lastActivityAt: () => lastActivity,
      supportsHistory: () => false,
      supportsSequenceHistory: () => false,
    } as never)
    const disposeWebui = ctx.provide('webui', {
      addEntry(entryFiles: typeof files, value: HistoryBackfillData) {
        files = entryFiles
        data = value
        return {
          get hasSubscribers() { return hasSubscribers },
          mutate(callback: (target: HistoryBackfillData) => void) {
            mutations++
            callback(data)
          },
        }
      },
    } as never)
    const plugin = ctx.plugin(historyBackfill, { intervalMs: 1_000, enabled: false })
    disposals.push(async () => {
      await plugin.dispose()
      disposeWebui()
      disposeSync()
      await timer.dispose()
    })
    await plugin

    expect(files.routes).toEqual(['/history-backfill'])
    expect('source' in files).toBe(false)
    const initialSnapshot = data.snapshot
    expect(initialSnapshot).toMatchObject({ enabled: false, settings: { intervalMs: 1_000 } })

    // No-op tick and state-changing tick without subscribers both skip entry.mutate.
    await vi.advanceTimersByTimeAsync(1_600)
    expect(mutations).toBe(0)

    activeSessions = [{ session: { platformSessionId: 's1', platformId: 'qq' } }]
    await vi.advanceTimersByTimeAsync(1_600)
    expect(mutations).toBe(0)
    expect(data.snapshot.sessions).toHaveLength(0)

    // A WebUI connection refreshes snapshot in place without replacing the root object.
    ;(ctx.emit as Function)('webui/connection', {})
    expect(data.snapshot).toBe(initialSnapshot)
    expect(data.snapshot.sessions).toHaveLength(1)
    expect(mutations).toBe(0)

    // With a subscriber attached, unchanged ticks still do not call entry.mutate.
    hasSubscribers = true
    await vi.advanceTimersByTimeAsync(1_600)
    expect(mutations).toBe(0)

    // State changes push in place via entry.mutate.
    await data.setEnabled(true)
    expect(data.snapshot).toBe(initialSnapshot)
    expect(data.snapshot.enabled).toBe(true)
    expect(mutations).toBe(1)

    await vi.advanceTimersByTimeAsync(0)
    expect(data.snapshot.sessions[0].status).toBe('unsupported')
    expect(mutations).toBe(2)

    lastActivity = 123_456
    await vi.advanceTimersByTimeAsync(1_600)
    expect(data.snapshot.sessions[0].lastActivityAt).toBe(123_456)
    expect(mutations).toBe(3)
  })
})
