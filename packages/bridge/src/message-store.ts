import { $, type Database } from '@cordisjs/plugin-database'
import type { UpdateStoreBackend } from '@mtproto-relay/update-store'
import { MemoryUpdateStoreBackend } from '@mtproto-relay/update-store-memory'
import { messageNativeSequence, messageReplyNativeSequence } from './message-id.js'
import { messageSearchKinds, messageSearchText, type MessageSearchContext } from './message-search.js'
import type { IMConversationRow, IMMediaRow, IMMessageAliasRow, IMMessageRow, IMUserRow, TlMessagePartRow } from './models.js'
import {
  isServiceMessage, messageText, sessionNumericUserId, telegramReplyToMessageId,
  type IMConversation, type IMDialog, type IMMedia, type IMMessage, type IMMessageContent, type IMMessageTarget,
  type IMReactionContext, type IMRequest, type IMUser, type JsonObject, type JsonValue, type PlatformSession,
} from './platform.js'
import { getDatabaseDriver } from './postgres-search.js'
import { REQUEST_INBOX_CONVERSATION_ID, requestInboxConversation, requestInboxMessage, requestTimestamp } from './request-inbox.js'
import {
  conversationRowValues, groupByMessageId, hydrateMessage, mediaRowValues, mergePlatformUser, messageUserInputs,
  persistMessageContent, reactionComparable, rowHasServiceAction, rowIsRecalled, toConversation, toUser,
} from './store/codec.js'
import { allocateIds, ensureProjection, type ProjectionAllocationCache } from './store/id-allocator.js'
import {
  buildSearchPredicate, filterPartIndexRows, loadSearchPartIndexRows, resolveSearchConversationIds,
  SearchCacheState, searchCacheKey, sumPartCountGroups, type PartIndexQuery,
} from './store/search.js'
import { clampInt, KeyedQueue, mapConcurrent, profileMs, unixNow } from './util/async.js'
import { formatError, isPlainObject, jsonEquals, sanitizePostgresJson } from './util/json.js'

export { isPlaceholderUser, toUser } from './store/codec.js'

export const UPDATE_DELIVERY_RETENTION = 1_000
export const ACCOUNT_UPDATE_SCOPE = 'account'
const PRECEDING_ANCHOR_CANDIDATES = 16
const MAX_TX_RETRY_ATTEMPTS = 4
const DIALOG_INGEST_CONCURRENCY = 4

export interface MessageSearchQuery {
  platformConversationIds?: readonly string[]
  terms: readonly string[]
  senderUserId?: number
  minTimestamp?: number
  maxTimestamp?: number
  kinds?: number
  before?: { timestamp: number, messageId: number }
  limit: number
}
export interface SearchedMessage extends ProjectedMessage { messageId: number, searchKinds: number }
export interface MessageSearchResult { messages: SearchedMessage[], hasMore: boolean }
export interface SearchPartIndexEntry { tlMessageId: number, timestamp: number, messageId: number }
export interface IngestResult {
  message: IMMessageRow
  created: boolean
  changed: boolean
  projection: TlMessagePartRow[]
  addedTlMessageIds: number[]
  removedTlMessageIds: number[]
}
export interface RequestUpsertResult { request: IMRequest, created: boolean, changed: boolean, previous?: IMRequest }
export interface RequestIngestResult extends RequestUpsertResult { message: IngestResult }
export interface DeleteResult { changed: boolean, messageIds: number[], tlMessageIds: number[] }
export interface ReactionResult { changed: boolean, message: IMMessage, tlMessageIds: number[] }
export interface ReadResult {
  conversation: IMConversation
  message: IMMessage
  tlMessageId: number
  unreadCount: number
  readRevision?: number
  clearedMentionTlIds?: number[]
}
export interface MarkReadOptions {
  clearMentions?: boolean
  clearUnreadMark?: boolean
  unreadCount?: number
  nativeSequence?: string
  markAll?: boolean
  readRevision?: number
}
export interface ProjectedMessage { source: IMMessage, parts: TlMessagePartRow[], media: IMMediaRow[] }
export interface StoredMedia { media: IMMedia, timestamp: number }
export interface StoredMessageLookup { conversationId: string, platformMessageId: string }
export interface IngestOptions { allocation?: 'live' | 'history', incrementUnread?: boolean }
export interface StoredHistoryQuery { limit: number, beforeTimestamp?: number, minTimestamp?: number, maxTimestamp?: number, order?: 'asc' | 'desc' }

interface HistoryIngestPrefetch {
  usersByPlatformId: Map<string, IMUserRow>
  aliasesByPlatformId: Map<string, IMMessageAliasRow>
  messagesById: Map<number, IMMessageRow>
  messagesByPrimaryId: Map<string, IMMessageRow>
  projectionsByMessageId: Map<number, TlMessagePartRow[]>
}

interface PreparedConversation {
  row: IMConversationRow
  pendingValues?: ReturnType<typeof conversationRowValues>
  peerChanged: boolean
}

interface TxOptions {
  operation?: string
  invalidatesHistory?: boolean
  conversationKey?: string
}

export class MessageStore {
  /** 仅 SQLite 使用的跨门面写序列化链（按底层驱动实例隔离）；PostgreSQL 按会话粒度并发执行事务。 */
  private static readonly _sqliteWriteTails = new WeakMap<object, Promise<void>>()
  private static readonly _conversationWriteQueues = new WeakMap<object, KeyedQueue>()
  private static readonly _updateStateQueues = new WeakMap<object, KeyedQueue>()
  private readonly _fallbackConversationQueue = new KeyedQueue()
  private readonly _fallbackUpdateStateQueue = new KeyedQueue()
  private _revision = 0
  private _peerRevision = 0
  private readonly _search = new SearchCacheState()
  private readonly _epochs = new Map<string, number>()

  constructor(
    private readonly _database: Database,
    updateDeliveryRetention = UPDATE_DELIVERY_RETENTION,
    private readonly _updateStore: UpdateStoreBackend = new MemoryUpdateStoreBackend({ retention: updateDeliveryRetention }),
    private readonly _onTrace?: (format: string, ...args: unknown[]) => void,
  ) {}

  get revision(): number { return this._revision }
  get peerRevision(): number { return this._peerRevision }
  get updateStore(): UpdateStoreBackend { return this._updateStore }

  upsertUser(session: PlatformSession, user: IMUser): Promise<IMUserRow> {
    return this._tx(async (db) => (await this._upsertUsers(db, session.platformId, [user], new Date())).get(user.id)!)
  }

  async upsertUsers(session: PlatformSession, users: readonly IMUser[]): Promise<IMUserRow[]> {
    if (!users.length) return []
    const uniqueIds = [...new Set(users.map((u) => u.id))]
    return this._tx(async (db) => {
      const byId = await this._upsertUsers(db, session.platformId, users, new Date())
      return uniqueIds.map((id) => byId.get(id)!)
    })
  }

  getUser(platformId: string, platformUserId: string): Promise<IMUserRow | undefined> {
    return this._database.get('mtproto_im_user', { platformId, platformUserId }).then((r) => r[0])
  }

  getUserByTlId(platformId: string, id: number): Promise<IMUserRow | undefined> {
    return this._database.get('mtproto_im_user', { platformId, id }).then((r) => r[0])
  }

  listUsers(platformId: string): Promise<IMUserRow[]> {
    return this._database.select('mtproto_im_user', { platformId }).orderBy('id').execute()
  }

  readUsers(platformId: string, platformUserIds: readonly string[]): Promise<IMUserRow[]> {
    if (!platformUserIds.length) return Promise.resolve([])
    return this._database.get('mtproto_im_user', { platformId, platformUserId: { $in: [...new Set(platformUserIds)] } })
  }

  upsertRequest(session: PlatformSession, request: IMRequest): Promise<RequestUpsertResult> {
    return this._tx((db) => this._upsertRequest(db, session, request, new Date()), 'request-upsert', true)
  }

  async ingestRequest(session: PlatformSession, request: IMRequest): Promise<RequestIngestResult> {
    const { result, peerChanged } = await this._tx(async (db) => {
      const now = new Date()
      const stored = await this._upsertRequest(db, session, request, now)
      const inboxMessage = requestInboxMessage(stored.request)
      const usersByPlatformId = await this._upsertUsers(db, session.platformId, messageUserInputs(inboxMessage), now)
      const prepared = await this._prepareConversation(db, session, requestInboxConversation(), undefined, now, false)
      const message = await this._ingestMessage(db, session, prepared.row, inboxMessage, {}, now, { epochs: this._epochs }, undefined, usersByPlatformId)
      await this._flushConversation(db, prepared, message.created && stored.request.state === 'pending'
        ? { unreadCount: prepared.row.unreadCount + 1, updatedAt: now }
        : undefined)
      return { result: { ...stored, message }, peerChanged: prepared.peerChanged }
    }, {
      operation: 'request-ingest',
      invalidatesHistory: true,
      conversationKey: conversationQueueKey(session.platformSessionId, REQUEST_INBOX_CONVERSATION_ID),
    })
    if (peerChanged) this._peerRevision++
    this._search.invalidate(REQUEST_INBOX_CONVERSATION_ID)
    return result
  }

  async getRequest(platformSessionId: string, platformRequestId: string): Promise<IMRequest | undefined> {
    return (await this._database.get('mtproto_im_request', { platformSessionId, platformRequestId }))[0]?.request as unknown as IMRequest | undefined
  }

  async ingest(session: PlatformSession, conversation: IMConversation, source: IMMessage, options: IngestOptions = {}): Promise<IngestResult> {
    return (await this.ingestMany(session, conversation, [source], options))[0]!
  }

  async ingestMany(session: PlatformSession, conversation: IMConversation, sources: readonly IMMessage[], options: IngestOptions = {}): Promise<IngestResult[]> {
    assertSameConversation(conversation.id, sources)
    if (!sources.length) return []
    const { results, peerChanged } = await this._tx(async (db) => {
      const now = new Date()
      const cache: ProjectionAllocationCache = { epochs: this._epochs }
      const userInputs = [
        ...(conversation.kind === 'direct' && conversation.id !== session.userId
          ? [{ id: conversation.id, firstName: conversation.title, avatar: conversation.avatar, metadata: conversation.metadata }]
          : []),
        ...sources.flatMap(messageUserInputs),
      ]
      const usersByPlatformId = await this._upsertUsers(db, session.platformId, userInputs, now)
      const prepared = await this._prepareConversation(db, session, conversation, undefined, now, false)
      const conv = prepared.row
      const prefetch = options.allocation === 'history' && sources.length > 1
        ? await this._prefetchHistoryIngest(db, session, conv, sources, usersByPlatformId)
        : undefined
      const [syncState] = options.incrementUnread || sources.some((s) => messageNativeSequence(s) !== undefined)
        ? await db.get('mtproto_conversation_sync_state', {
            id: JSON.stringify([session.platformSessionId, conversation.id]),
          }, ['pendingReadUpToSeq'])
        : []
      const pendingReadSeq = syncState?.pendingReadUpToSeq ? parseBigIntSeq(syncState.pendingReadUpToSeq) : undefined
      const out: IngestResult[] = []
      let unreadDelta = 0
      let anyCreated = false
      let latestPendingReadRow: IMMessageRow | undefined
      for (const source of sources) {
        const ingested = await this._ingestMessage(db, session, conv, source, options, now, cache, prefetch, usersByPlatformId)
        out.push(ingested)
        if (ingested.created) anyCreated = true
        const seq = parseBigIntSeq(source.nativeSequence ?? messageNativeSequence(source))
        const alreadyReadByPending = pendingReadSeq !== undefined && seq !== undefined && seq <= pendingReadSeq
        if (alreadyReadByPending && (!latestPendingReadRow || ingested.message.timestamp >= latestPendingReadRow.timestamp)) {
          latestPendingReadRow = ingested.message
        }
        if (options.incrementUnread && ingested.created && !source.outgoing && !source.recalled && !isServiceMessage(source) && !alreadyReadByPending) unreadDelta++
      }
      const extraPatch: Partial<IMConversationRow> = {}
      if (latestPendingReadRow && conv.readInboxMaxMessageId === null) extraPatch.readInboxMaxMessageId = latestPendingReadRow.id
      if (unreadDelta > 0 || (anyCreated && options.allocation !== 'history')) {
        if (unreadDelta > 0) {
          extraPatch.unreadCount = conv.unreadCount + unreadDelta
          extraPatch.unreadMark = false
        }
        extraPatch.updatedAt = now
      }
      await this._flushConversation(db, prepared, Object.keys(extraPatch).length ? extraPatch : undefined)
      return { results: out, peerChanged: prepared.peerChanged }
    }, {
      operation: options.allocation === 'history' ? 'history-ingest' : 'ingest',
      invalidatesHistory: true,
      conversationKey: conversationQueueKey(session.platformSessionId, conversation.id),
    })
    if (peerChanged) this._peerRevision++
    this._search.invalidate(conversation.id)
    return results
  }

  async ingestDialogs(session: PlatformSession, dialogs: readonly IMDialog[]): Promise<void> {
    for (const d of dialogs) assertSameConversation(d.conversation.id, [d.lastMessage, d.readInboxMaxMessage])
    if (!dialogs.length) return
    let anyPeerChanged = false
    if (this._isSqlite()) {
      anyPeerChanged = await this._tx(async (db) => {
        const now = new Date()
        const cache: ProjectionAllocationCache = { epochs: this._epochs }
        let peerChanged = false
        for (const dialog of dialogs) {
          if (await this._ingestDialogInTx(db, session, dialog, now, cache)) peerChanged = true
        }
        return peerChanged
      }, { operation: 'dialog-ingest', invalidatesHistory: true })
    } else {
      const results = await mapConcurrent(dialogs, DIALOG_INGEST_CONCURRENCY, (dialog) =>
        this._tx(async (db) => {
          const now = new Date()
          const cache: ProjectionAllocationCache = { epochs: this._epochs }
          return this._ingestDialogInTx(db, session, dialog, now, cache)
        }, {
          operation: 'dialog-ingest',
          invalidatesHistory: true,
          conversationKey: conversationQueueKey(session.platformSessionId, dialog.conversation.id),
        }))
      anyPeerChanged = results.some(Boolean)
    }
    if (anyPeerChanged) this._peerRevision++
    for (const d of dialogs) this._search.invalidate(d.conversation.id)
  }

  async deleteMessages(session: PlatformSession, conversation: IMConversation, platformMessageIds: readonly string[]): Promise<DeleteResult> {
    const { result, peerChanged } = await this._tx(async (db) => {
      const now = new Date()
      const prepared = await this._prepareConversation(db, session, conversation, undefined, now)
      const conv = prepared.row
      const uniqueIds = [...new Set(platformMessageIds)]
      const aliases = uniqueIds.length
        ? await db.get('mtproto_im_message_alias', { platformSessionId: session.platformSessionId, conversationId: conv.id, platformMessageId: { $in: uniqueIds } }, ['messageId'])
        : []
      const deletedIds: number[] = []
      const tlMessageIds: number[] = []
      for (const messageId of new Set(aliases.map((a) => a.messageId))) {
        const [message] = await db.get('mtproto_im_message', { id: messageId }, ['id', 'deleted'])
        if (!message) continue
        if (!message.deleted) {
          await db.set('mtproto_im_message', { id: messageId }, { deleted: true, updatedAt: now })
          await db.remove('mtproto_message_mention', { messageId })
          deletedIds.push(messageId)
        }
        tlMessageIds.push(...(await db.select('mtproto_tl_message_part', { messageId }).orderBy('ordinal').execute()).map((p) => p.tlMessageId))
      }
      await this._flushConversation(db, prepared)
      return { result: { changed: deletedIds.length > 0, messageIds: deletedIds, tlMessageIds }, peerChanged: prepared.peerChanged }
    }, {
      operation: 'message-delete',
      invalidatesHistory: true,
      conversationKey: conversationQueueKey(session.platformSessionId, conversation.id),
    })
    if (peerChanged) this._peerRevision++
    this._search.invalidate(conversation.id)
    return result
  }

  async setReactions(session: PlatformSession, conversation: IMConversation, target: IMMessageTarget, context: IMReactionContext): Promise<ReactionResult | undefined> {
    const { result, peerChanged } = await this._tx(async (db) => {
      const now = new Date()
      const prepared = await this._prepareConversation(db, session, conversation, undefined, now)
      const conv = prepared.row
      const row = await this._findLiveByAlias(session.platformSessionId, conv.id, target.targetId, db)
      if (!row) {
        await this._flushConversation(db, prepared)
        return { result: undefined, peerChanged: prepared.peerChanged }
      }
      const before = await db.select('mtproto_im_message_reaction', { messageId: row.id }).orderBy('nativeReactionKey').execute()
      await this._replaceReactions(db, row.id, context, now)
      const [after, parts] = await Promise.all([
        db.select('mtproto_im_message_reaction', { messageId: row.id }).orderBy('nativeReactionKey').execute(),
        db.select('mtproto_tl_message_part', { messageId: row.id }).orderBy('ordinal').execute(),
      ])
      const [message] = await this._hydrateProjected([{ ...row, reactionMaxSelected: context.maxSelected }], {
        knownConversationIds: new Map([[conv.id, conv.platformConversationId]]), includeProjection: false, database: db,
      })
      await this._flushConversation(db, prepared)
      return {
        result: {
          changed: !jsonEquals(before.map(reactionComparable), after.map(reactionComparable)),
          message: message!,
          tlMessageIds: parts.map((p) => p.tlMessageId),
        },
        peerChanged: prepared.peerChanged,
      }
    }, {
      operation: 'message-reactions',
      invalidatesHistory: true,
      conversationKey: conversationQueueKey(session.platformSessionId, conversation.id),
    })
    if (peerChanged) this._peerRevision++
    return result
  }

  markRead(
    session: PlatformSession,
    conversationId: string,
    upToMessageId: string | undefined,
    options: MarkReadOptions = {},
  ): Promise<ReadResult | undefined> {
    return this._tx(async (db) => {
      const sid = session.platformSessionId
      const conv = await this._conversationRow(sid, conversationId, db)
      if (!conv) return
      let message = upToMessageId ? await this._findLiveByAlias(sid, conv.id, upToMessageId, db) : undefined
      if (!message && options.nativeSequence) {
        const seqNum = Number(options.nativeSequence)
        if (Number.isSafeInteger(seqNum) && seqNum > 0) {
          const candidates = await db.select('mtproto_tl_message_part', {
            conversationId: conv.id, nativeSequence: { $lte: seqNum, $gt: 0 },
          }).orderBy('nativeSequence', 'desc').orderBy('id', 'desc').limit(PRECEDING_ANCHOR_CANDIDATES).execute()
          if (candidates.length) {
            const alive = new Map((await db.get('mtproto_im_message', {
              id: { $in: [...new Set(candidates.map((p) => p.messageId))] }, deleted: false,
            })).map((r) => [r.id, r]))
            const picked = candidates.find((p) => alive.has(p.messageId))
            if (picked) message = alive.get(picked.messageId)
          }
        }
      }
      if (!message && (options.markAll || options.unreadCount === 0)) {
        const [latest] = await db.select('mtproto_im_message', { conversationId: conv.id, deleted: false })
          .orderBy('timestamp', 'desc').orderBy('id', 'desc').limit(1).execute()
        message = latest
      }
      const now = new Date()
      if (!message) {
        if (options.unreadCount !== undefined || options.clearUnreadMark) {
          await db.set('mtproto_im_conversation', { id: conv.id }, {
            ...(options.unreadCount !== undefined ? { unreadCount: Math.max(0, Math.trunc(options.unreadCount)) } : {}),
            ...(options.clearUnreadMark ? { unreadMark: false } : {}),
            updatedAt: now,
          })
        }
        return
      }
      const messageParts = await db.select('mtproto_tl_message_part', { messageId: message.id }).orderBy('ordinal').execute()
      if (!messageParts.length) return
      let boundary = message
      let boundaryParts = messageParts
      let nextBoundaryId = conv.readInboxMaxMessageId ?? message.id
      if (conv.readInboxMaxMessageId !== null && conv.readInboxMaxMessageId !== message.id) {
        const [prev] = await db.get('mtproto_im_message', { id: conv.readInboxMaxMessageId })
        if (!prev) {
          nextBoundaryId = message.id
        } else {
          const prevParts = await db.select('mtproto_tl_message_part', { messageId: prev.id }).orderBy('ordinal').execute()
          if (compareMessageOrder(message, messageParts[0], prev, prevParts[0]) > 0) {
            nextBoundaryId = message.id
          } else {
            boundary = prev
            boundaryParts = prevParts.length ? prevParts : messageParts
          }
        }
      }
      const tlMessageId = Math.max(...boundaryParts.map((p) => p.tlMessageId))
      const boundaryPrimary = boundaryParts[0]
      let unreadCount: number
      if (options.unreadCount !== undefined) {
        unreadCount = Math.max(0, Math.trunc(options.unreadCount))
      } else {
        const rawLater = await db.get('mtproto_im_message', {
          conversationId: conv.id, deleted: false, outgoing: false,
          timestamp: { $gte: boundary.timestamp },
        })
        const byId = new Map(rawLater.map((r) => [r.id, r]))
        if (boundaryPrimary?.nativeSequence != null) {
          const seqParts = await db.get('mtproto_tl_message_part', {
            conversationId: conv.id, nativeSequence: { $gt: boundaryPrimary.nativeSequence }, ordinal: 0,
          }, ['messageId'])
          const extraIds = seqParts.map((p) => p.messageId).filter((id) => !byId.has(id))
          if (extraIds.length) {
            for (const row of await db.get('mtproto_im_message', { id: { $in: extraIds }, deleted: false, outgoing: false })) {
              byId.set(row.id, row)
            }
          }
        }
        const candidates = [...byId.values()].filter((c) => c.id !== boundary.id && !rowIsRecalled(c) && !rowHasServiceAction(c))
        const candidateParts = candidates.length
          ? await db.get('mtproto_tl_message_part', { messageId: { $in: candidates.map((c) => c.id) }, ordinal: 0 })
          : []
        const partByMsg = new Map(candidateParts.map((p) => [p.messageId, p]))
        unreadCount = candidates.filter((c) => compareMessageOrder(c, partByMsg.get(c.id), boundary, boundaryPrimary) > 0).length
      }
      const cleared = options.clearMentions
        ? await this._markMentionsRead(sid, conv.id, options.markAll ? {} : { tlMessageId: { $lte: tlMessageId } }, db, now)
        : []
      const nextUnreadMark = options.clearUnreadMark ? false : conv.unreadMark
      await db.set('mtproto_im_conversation', { id: conv.id }, {
        unreadCount,
        unreadMark: nextUnreadMark,
        readInboxMaxMessageId: nextBoundaryId,
        updatedAt: now,
      })
      const [hydrated] = await this._hydrateProjected([boundary], {
        knownConversationIds: new Map([[conv.id, conv.platformConversationId]]), includeProjection: false, database: db,
      })
      return {
        conversation: toConversation({ ...conv, unreadCount, unreadMark: nextUnreadMark }),
        message: hydrated!,
        tlMessageId,
        unreadCount,
        ...(options.readRevision !== undefined ? { readRevision: options.readRevision } : {}),
        ...(cleared.length ? { clearedMentionTlIds: cleared } : {}),
      }
    }, { operation: 'mark-read', conversationKey: conversationQueueKey(session.platformSessionId, conversationId) })
  }

  async setUnreadMark(platformSessionId: string, conversationId: string, unreadMark: boolean): Promise<boolean> {
    return this._tx(async (db) => {
      const conv = await this._conversationRow(platformSessionId, conversationId, db)
      if (!conv) return false
      if ((conv.unreadMark === true) === unreadMark) return false
      await db.set('mtproto_im_conversation', { id: conv.id }, { unreadMark, updatedAt: new Date() })
      return true
    }, { operation: 'unread-mark', conversationKey: conversationQueueKey(platformSessionId, conversationId) })
  }

  async getUnreadMark(platformSessionId: string, conversationId: string): Promise<boolean> {
    const conv = await this._conversationRow(platformSessionId, conversationId)
    return conv?.unreadMark === true
  }

  async listUnreadMarks(platformSessionId: string): Promise<string[]> {
    const rows = await this._database.get('mtproto_im_conversation', {
      platformSessionId, unreadMark: true,
    }, ['platformConversationId'])
    return rows.map((r) => r.platformConversationId)
  }

  async readUnreadMarks(platformSessionId: string, conversationIds: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(conversationIds)]
    if (!unique.length) return new Set()
    const rows = await this._database.get('mtproto_im_conversation', {
      platformSessionId, platformConversationId: { $in: unique }, unreadMark: true,
    }, ['platformConversationId'])
    return new Set(rows.map((r) => r.platformConversationId))
  }

  async setConversationUnreadCount(platformSessionId: string, conversationId: string, unreadCount: number): Promise<void> {
    await this._tx(async (db) => {
      const conv = await this._conversationRow(platformSessionId, conversationId, db)
      if (!conv) return
      await db.set('mtproto_im_conversation', { id: conv.id }, {
        unreadCount: Math.max(0, Math.trunc(unreadCount)), updatedAt: new Date(),
      })
    }, { operation: 'conversation-unread-set', conversationKey: conversationQueueKey(platformSessionId, conversationId) })
  }

  async findLatestProjected(sessionId: string, conversationId: string): Promise<ProjectedMessage | undefined> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    const [row] = await this._database.select('mtproto_im_message', { conversationId: cid, deleted: false })
      .orderBy('timestamp', 'desc').orderBy('id', 'desc').limit(1).execute()
    return this._hydrateOneProjected(row, cid, conversationId)
  }

  async findProjectedAtOrBeforeNativeSequence(sessionId: string, conversationId: string, maxSequence: number): Promise<ProjectedMessage | undefined> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined || !Number.isSafeInteger(maxSequence) || maxSequence <= 0) return
    const candidates = await this._database.select('mtproto_tl_message_part', {
      conversationId: cid, nativeSequence: { $lte: maxSequence, $gt: 0 },
    }).orderBy('nativeSequence', 'desc').orderBy('id', 'desc').limit(PRECEDING_ANCHOR_CANDIDATES).execute()
    if (!candidates.length) return
    const alive = new Map((await this._database.get('mtproto_im_message', {
      id: { $in: [...new Set(candidates.map((p) => p.messageId))] }, deleted: false,
    })).map((r) => [r.id, r]))
    const picked = candidates.find((p) => alive.has(p.messageId))
    return picked ? this._hydrateOneProjected(alive.get(picked.messageId), cid, conversationId) : undefined
  }

  async upsertConversation(session: PlatformSession, conversation: IMConversation, unreadCount?: number): Promise<IMConversationRow> {
    const { row, peerChanged } = await this._tx(async (db) => {
      const prepared = await this._prepareConversation(db, session, conversation, unreadCount, new Date())
      return { row: await this._flushConversation(db, prepared), peerChanged: prepared.peerChanged }
    }, { operation: 'conversation-upsert', conversationKey: conversationQueueKey(session.platformSessionId, conversation.id) })
    if (peerChanged) this._peerRevision++
    return row
  }

  async incrementConversationUnread(session: PlatformSession, conversation: IMConversation, amount = 1): Promise<void> {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError('amount must be a positive integer')
    const peerChanged = await this._tx(async (db) => {
      const now = new Date()
      const prepared = await this._prepareConversation(db, session, conversation, undefined, now)
      await this._flushConversation(db, prepared, { unreadCount: prepared.row.unreadCount + amount, updatedAt: now })
      return prepared.peerChanged
    }, {
      operation: 'conversation-unread',
      invalidatesHistory: true,
      conversationKey: conversationQueueKey(session.platformSessionId, conversation.id),
    })
    if (peerChanged) this._peerRevision++
  }

  async listDialogs(platformSessionId: string, query: { limit?: number, afterConversationId?: string } = {}): Promise<IMDialog[]> {
    const anchor = query.afterConversationId ? await this._conversationRow(platformSessionId, query.afterConversationId) : undefined
    const predicate = anchor
      ? { platformSessionId, $or: [{ updatedAt: { $lt: anchor.updatedAt } }, { updatedAt: anchor.updatedAt, id: { $lt: anchor.id } }] }
      : { platformSessionId }
    const rows = await this._database.select('mtproto_im_conversation', predicate)
      .orderBy('updatedAt', 'desc').orderBy('id', 'desc').limit(clampInt(query.limit, 100, 1, 500)).execute()
    return this._hydrateDialogs(rows)
  }

  async readDialogs(platformSessionId: string, platformConversationIds: readonly string[]): Promise<IMDialog[]> {
    if (!platformConversationIds.length) return []
    const rows = await this._database.get('mtproto_im_conversation', { platformSessionId, platformConversationId: { $in: [...new Set(platformConversationIds)] } })
    const byId = new Map(rows.map((c) => [c.platformConversationId, c]))
    return this._hydrateDialogs(platformConversationIds.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []))
  }

  async readHistory(sessionId: string, conversationId: string, query: StoredHistoryQuery = { limit: 100 }): Promise<IMMessage[]> {
    const loaded = await this._selectHistoryRows(sessionId, conversationId, query)
    return loaded ? this._hydrateProjected(loaded.rows, { knownConversationIds: loaded.known, includeProjection: false }) : []
  }

  async readProjectedHistory(sessionId: string, conversationId: string, query: StoredHistoryQuery = { limit: 100 }): Promise<ProjectedMessage[]> {
    const loaded = await this._selectHistoryRows(sessionId, conversationId, query)
    return loaded ? this._hydrateProjected(loaded.rows, { knownConversationIds: loaded.known, includeProjection: true }) : []
  }

  async readAllProjectedHistory(sessionId: string, conversationId: string): Promise<ProjectedMessage[]> {
    const id = await this._conversationId(sessionId, conversationId)
    if (id === undefined) return []
    const rows = await this._database.select('mtproto_im_message', { conversationId: id, deleted: false }).orderBy('timestamp', 'desc').orderBy('id', 'desc').execute()
    return this._hydrateProjected(rows, { knownConversationIds: new Map([[id, conversationId]]), includeProjection: true })
  }

  async listProjectedMessages(platformSessionId: string): Promise<ProjectedMessage[]> {
    const rows = await this._database.select('mtproto_im_message', { platformSessionId, deleted: false }).orderBy('timestamp', 'desc').execute()
    return this._hydrateProjected(rows, { includeProjection: true })
  }

  /** 会话内已存的原生序号，倒序去重（含已删除墓碑）。 */
  async readNativeSequences(sessionId: string, conversationId: string, options: { below?: number, limit: number }): Promise<number[]> {
    const id = await this._conversationId(sessionId, conversationId)
    if (id === undefined) return []
    const rows = await this._database.select('mtproto_tl_message_part', {
      conversationId: id, nativeSequence: options.below !== undefined ? { $lt: options.below, $gt: 0 } : { $gt: 0 },
    }).orderBy('nativeSequence', 'desc').limit(clampInt(options.limit, 1, 1, 10_000)).execute()
    const out: number[] = []
    for (const r of rows) if (r.nativeSequence !== null && r.nativeSequence !== out.at(-1)) out.push(r.nativeSequence)
    return out
  }

  async readProjectedByMessageIds(platformSessionId: string, messageIds: readonly number[]): Promise<ProjectedMessage[]> {
    const unique = [...new Set(messageIds)]
    if (!unique.length) return []
    const rows = await this._database.get('mtproto_im_message', { id: { $in: unique }, platformSessionId, deleted: false })
    const byId = new Map(rows.map((r) => [r.id, r]))
    return this._hydrateProjected(unique.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []), { includeProjection: true })
  }

  async ensureSearchIndexes(): Promise<void> {
    await this._search.postgres(this._database)?.ensureIndexes(this._onTrace)
  }

  searchMessages(platformSessionId: string, query: MessageSearchQuery): Promise<MessageSearchResult> {
    return this._search.page.getOrLoad(searchCacheKey(platformSessionId, query, true, query.limit), [...(query.platformConversationIds ?? [])], async () => {
      const limit = clampInt(query.limit, 1, 1, 500)
      const pg = this._search.postgres(this._database)
      let page: IMMessageRow[]
      let hasMore: boolean
      if (pg) {
        const conversationIds = await resolveSearchConversationIds(this._database, platformSessionId, query.platformConversationIds)
        if (conversationIds === null) return { messages: [], hasMore: false }
        const found = await pg.searchMessageIds({ platformSessionId, conversationIds, ...query }, limit)
        if (!found.ids.length) return { messages: [], hasMore: false }
        const byId = new Map((await this._database.get('mtproto_im_message', { id: { $in: found.ids } })).map((r) => [r.id, r]))
        page = found.ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : [])
        hasMore = found.hasMore
      } else {
        const where = await buildSearchPredicate(this._database, platformSessionId, query)
        if (!where) return { messages: [], hasMore: false }
        const rows = await this._database.select('mtproto_im_message', where).orderBy('timestamp', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        page = rows.slice(0, limit)
        hasMore = rows.length > limit
      }
      const hydrated = await this._hydrateProjected(page, { includeProjection: true })
      return { messages: hydrated.map((item, i) => ({ ...item, messageId: page[i]!.id, searchKinds: page[i]!.searchKinds })), hasMore }
    })
  }

  countSearchMessages(platformSessionId: string, query: Omit<MessageSearchQuery, 'limit'>): Promise<number> {
    const normalized = { ...query, before: undefined }
    return this._search.count.getOrLoad(searchCacheKey(platformSessionId, normalized, true), [...(query.platformConversationIds ?? [])], async () => {
      const pg = this._search.postgres(this._database)
      if (pg) {
        const conversationIds = await resolveSearchConversationIds(this._database, platformSessionId, query.platformConversationIds)
        return conversationIds === null ? 0 : pg.countMessages({ platformSessionId, conversationIds, ...normalized })
      }
      const where = await buildSearchPredicate(this._database, platformSessionId, normalized)
      return where ? this._database.eval('mtproto_im_message', (row) => $.count(row.id), where) : 0
    })
  }

  async countSearchPartsMany(platformSessionId: string, query: PartIndexQuery, masks: readonly number[]): Promise<number[]> {
    if (!masks.length) return []
    const wanted = [...new Set(masks)]
    const pg = this._search.postgres(this._database)
    const countByMask = new Map<number, number>()
    if (!pg) {
      const lists = await this.searchPartIndexMany(platformSessionId, query, wanted)
      wanted.forEach((mask, i) => countByMask.set(mask, lists[i]!.length))
    } else {
      const union = wanted.reduce((acc, m) => acc | m, 0)
      if (union) {
        const groups = await this._search.partCountGroups(this._database, pg, platformSessionId, query, union)
        for (const mask of wanted) if (mask) countByMask.set(mask, sumPartCountGroups(groups, mask))
      }
      if (wanted.includes(0)) {
        countByMask.set(0, sumPartCountGroups(await this._search.partCountGroups(this._database, pg, platformSessionId, query, 0), 0))
      }
    }
    return masks.map((mask) => countByMask.get(mask) ?? 0)
  }

  async searchPartIndex(platformSessionId: string, query: PartIndexQuery): Promise<SearchPartIndexEntry[]> {
    return (await this.searchPartIndexMany(platformSessionId, query, [query.kinds ?? 0]))[0]!
  }

  async searchPartIndexMany(platformSessionId: string, query: PartIndexQuery, masks: readonly number[]): Promise<SearchPartIndexEntry[][]> {
    if (!masks.length) return []
    const wanted = [...new Set(masks)]
    const union = wanted.reduce((acc, m) => acc | m, 0)
    const rows = await this._search.partIndexRows(this._database, platformSessionId, query, union)
    const unfiltered = wanted.includes(0) && union !== 0
      ? await loadSearchPartIndexRows(this._database, this._search.postgres(this._database), platformSessionId, query, 0)
      : undefined
    const byMask = new Map(wanted.map((mask) => [mask, filterPartIndexRows(mask === 0 && unfiltered ? unfiltered : rows, mask)]))
    return masks.map((mask) => byMask.get(mask)!)
  }

  async readProjectedByPlatformIds(platformSessionId: string, targets: readonly StoredMessageLookup[]): Promise<ProjectedMessage[]> {
    if (!targets.length) return []
    const convs = await this._database.get('mtproto_im_conversation', {
      platformSessionId, platformConversationId: { $in: [...new Set(targets.map((t) => t.conversationId))] },
    })
    if (!convs.length) return []
    const byPid = new Map(convs.map((c) => [c.platformConversationId, c]))
    const key = (cid: number, mid: string) => `${cid}\0${mid}`
    const wanted = new Set(targets.flatMap((t) => byPid.has(t.conversationId) ? [key(byPid.get(t.conversationId)!.id, t.platformMessageId)] : []))
    const aliases = await this._database.get('mtproto_im_message_alias', {
      platformSessionId, conversationId: { $in: convs.map((c) => c.id) }, platformMessageId: { $in: [...new Set(targets.map((t) => t.platformMessageId))] },
    })
    const messageIds = [...new Set(aliases.filter((a) => wanted.has(key(a.conversationId, a.platformMessageId))).map((a) => a.messageId))]
    if (!messageIds.length) return []
    const rows = await this._database.get('mtproto_im_message', { id: { $in: messageIds }, deleted: false })
    return this._hydrateProjected(rows, { knownConversationIds: new Map(convs.map((c) => [c.id, c.platformConversationId])), includeProjection: true })
  }

  async readExistingPlatformMessageIds(sessionId: string, conversationId: string, platformMessageIds: readonly string[]): Promise<string[]> {
    const uniqueIds = [...new Set(platformMessageIds)]
    if (!uniqueIds.length) return []
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return []
    const aliases = await this._database.get('mtproto_im_message_alias', { platformSessionId: sessionId, conversationId: cid, platformMessageId: { $in: uniqueIds } })
    if (!aliases.length) return []
    const live = new Set((await this._database.get('mtproto_im_message', { id: { $in: [...new Set(aliases.map((a) => a.messageId))] }, deleted: false }, ['id'])).map((r) => r.id))
    return aliases.filter((a) => live.has(a.messageId)).map((a) => a.platformMessageId)
  }

  async readMessageByRowId(platformSessionId: string, messageId: number): Promise<IMMessage | undefined> {
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return
    const [row] = await this._database.get('mtproto_im_message', { id: messageId, platformSessionId })
    return row && !row.deleted ? (await this._hydrateProjected([row], { includeProjection: false }))[0] : undefined
  }

  async findProjectedByTlId(sessionId: string, tlMessageId: number, conversationId?: string, kind?: IMConversation['kind']): Promise<ProjectedMessage | undefined> {
    const cid = conversationId ? await this._conversationId(sessionId, conversationId) : undefined
    if (conversationId && cid === undefined) return
    const parts = await this._database.get('mtproto_tl_message_part', { platformSessionId: sessionId, tlMessageId, ...(cid === undefined ? {} : { conversationId: cid }) })
    let part = parts[0]
    if (cid === undefined && kind && parts.length) {
      const kindById = new Map((await this._database.get('mtproto_im_conversation', { id: { $in: [...new Set(parts.map((p) => p.conversationId))] } }, ['id', 'kind'])).map((c) => [c.id, c.kind]))
      part = parts.find((p) => kindById.get(p.conversationId) === kind)
    }
    if (!part) return
    const [row] = await this._database.get('mtproto_im_message', { id: part.messageId })
    return this._hydrateOneProjected(row, cid, conversationId)
  }

  async findProjectedBeforeTlId(sessionId: string, conversationId: string, tlMessageId: number): Promise<ProjectedMessage | undefined> {
    if (!Number.isSafeInteger(tlMessageId) || tlMessageId <= 1) return
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    const [direct] = await this._database.get('mtproto_tl_message_part', { platformSessionId: sessionId, conversationId: cid, tlMessageId: tlMessageId - 1 })
    if (direct) {
      const hit = await this._hydrateOneProjected((await this._database.get('mtproto_im_message', { id: direct.messageId }))[0], cid, conversationId)
      if (hit) return hit
    }
    const [newestRow] = await this._database.select('mtproto_im_message', { conversationId: cid, deleted: false }).orderBy('timestamp', 'desc').limit(1).execute()
    const newest = await this._hydrateOneProjected(newestRow, cid, conversationId)
    if (newest?.parts[0] && newest.parts[0].tlMessageId < tlMessageId) return newest
    const candidates = await this._database.select('mtproto_tl_message_part', {
      platformSessionId: sessionId, conversationId: cid, tlMessageId: { $lt: tlMessageId },
    }).orderBy('tlMessageId', 'desc').limit(PRECEDING_ANCHOR_CANDIDATES).execute()
    if (!candidates.length) return
    const alive = new Map((await this._database.get('mtproto_im_message', { id: { $in: [...new Set(candidates.map((p) => p.messageId))] }, deleted: false })).map((r) => [r.id, r]))
    const picked = candidates.find((p) => alive.has(p.messageId))
    return picked ? this._hydrateOneProjected(alive.get(picked.messageId), cid, conversationId) : undefined
  }

  async findProjectedByNativeSequence(sessionId: string, conversationId: string, nativeSequence: number): Promise<ProjectedMessage | undefined> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    const parts = await this._database.select('mtproto_tl_message_part', { platformSessionId: sessionId, conversationId: cid, nativeSequence }).orderBy('ordinal').orderBy('id').execute()
    if (!parts.length) return
    const byId = new Map((await this._database.get('mtproto_im_message', { id: { $in: [...new Set(parts.map((p) => p.messageId))] }, deleted: false })).map((r) => [r.id, r]))
    // 灰条可能复用普通消息序号；优先匹配普通消息，同类型按最早投影兜底。
    const selected = parts
      .flatMap((part) => byId.has(part.messageId) ? [{ part, row: byId.get(part.messageId)! }] : [])
      .sort((a, b) => Number(rowHasServiceAction(a.row)) - Number(rowHasServiceAction(b.row)) || a.part.ordinal - b.part.ordinal || a.part.id - b.part.id)[0]
    return this._hydrateOneProjected(selected?.row, cid, conversationId)
  }

  async findProjectedByPlatformId(sessionId: string, conversationId: string, platformMessageId: string): Promise<ProjectedMessage | undefined> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    return this._hydrateOneProjected(await this._findLiveByAlias(sessionId, cid, platformMessageId), cid, conversationId)
  }

  async preferContentReplyTarget(sessionId: string, projected: ProjectedMessage): Promise<ProjectedMessage> {
    if (!isServiceMessage(projected.source)) return projected
    const seq = messageNativeSequence(projected.source)
    if (seq === undefined) return projected
    const sibling = await this.findProjectedByNativeSequence(sessionId, projected.source.conversationId, seq)
    return sibling && !isServiceMessage(sibling.source) ? sibling : projected
  }

  async findReplyTarget(sessionId: string, source: IMMessage): Promise<ProjectedMessage | undefined> {
    if (source.replyToId) {
      const projected = await this.findProjectedByPlatformId(sessionId, source.conversationId, source.replyToId)
      if (projected) return this.preferContentReplyTarget(sessionId, projected)
    }
    const seq = messageReplyNativeSequence(source)
    if (seq !== undefined) {
      const projected = await this.findProjectedByNativeSequence(sessionId, source.conversationId, seq)
      if (projected) return projected
    }
    const tlId = telegramReplyToMessageId(source)
    return tlId === undefined ? undefined : this.findProjectedByTlId(sessionId, tlId, source.conversationId)
  }

  setMessageMentioned(sessionId: string, conversationId: string, tlMessageId: number, mentioned: boolean, unreadIfNew: boolean): Promise<boolean> {
    return this._tx(async (db) => {
      const cid = await this._conversationId(sessionId, conversationId, db)
      if (cid === undefined) return false
      const [part] = await db.get('mtproto_tl_message_part', { platformSessionId: sessionId, conversationId: cid, tlMessageId, ordinal: 0 })
      if (!part) return false
      const [existing] = await db.get('mtproto_message_mention', { messageId: part.messageId })
      if (!mentioned) {
        if (existing) await db.remove('mtproto_message_mention', { messageId: part.messageId })
        return false
      }
      if (existing) {
        if (existing.tlMessageId !== tlMessageId) await db.set('mtproto_message_mention', { messageId: part.messageId }, { tlMessageId, updatedAt: new Date() })
        return false
      }
      await db.create('mtproto_message_mention', {
        messageId: part.messageId, platformSessionId: sessionId, conversationId: cid, tlMessageId, unread: unreadIfNew, updatedAt: new Date(),
      })
      return unreadIfNew
    }, { operation: 'mention-state', conversationKey: conversationQueueKey(sessionId, conversationId) })
  }

  async countUnreadMentions(sessionId: string, conversationId: string): Promise<number> {
    const cid = await this._conversationId(sessionId, conversationId)
    return cid === undefined ? 0 : this._database.eval('mtproto_message_mention', (r) => $.count(r.messageId), { platformSessionId: sessionId, conversationId: cid, unread: true })
  }

  async countUnreadMentionsMany(sessionId: string, conversationIds: readonly string[]): Promise<Map<string, number>> {
    const unique = [...new Set(conversationIds)]
    const counts = new Map(unique.map((id) => [id, 0]))
    if (!unique.length) return counts
    const convs = await this._database.get('mtproto_im_conversation', { platformSessionId: sessionId, platformConversationId: { $in: unique } }, ['id', 'platformConversationId'])
    if (!convs.length) return counts
    const byRowId = new Map(convs.map((c) => [c.id, c.platformConversationId]))
    for (const m of await this._database.get('mtproto_message_mention', { platformSessionId: sessionId, conversationId: { $in: [...byRowId.keys()] }, unread: true }, ['conversationId'])) {
      const id = byRowId.get(m.conversationId)
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }

  async listUnreadMentions(sessionId: string, conversationId: string): Promise<ProjectedMessage[]> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return []
    const mentions = await this._database.select('mtproto_message_mention', { platformSessionId: sessionId, conversationId: cid, unread: true }).orderBy('tlMessageId', 'desc').execute()
    if (!mentions.length) return []
    const byId = new Map((await this._database.get('mtproto_im_message', { id: { $in: mentions.map((m) => m.messageId) }, deleted: false })).map((r) => [r.id, r]))
    return this._hydrateProjected(mentions.flatMap((m) => byId.has(m.messageId) ? [byId.get(m.messageId)!] : []), {
      knownConversationIds: new Map([[cid, conversationId]]), includeProjection: true,
    })
  }

  async listUnreadMentionIds(sessionId: string, conversationId: string): Promise<Set<number>> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return new Set()
    return new Set((await this._database.get('mtproto_message_mention', { platformSessionId: sessionId, conversationId: cid, unread: true }, ['tlMessageId'])).map((m) => m.tlMessageId))
  }

  markMentionIdsRead(sessionId: string, conversationId: string, tlMessageIds: readonly number[]): Promise<number[]> {
    const unique = [...new Set(tlMessageIds)]
    if (!unique.length) return Promise.resolve([])
    return this._tx(async (db) => {
      const cid = await this._conversationId(sessionId, conversationId, db)
      return cid === undefined ? [] : this._markMentionsRead(sessionId, cid, { tlMessageId: { $in: unique } }, db)
    }, { operation: 'mention-content-read', conversationKey: conversationQueueKey(sessionId, conversationId) })
  }

  markMentionsRead(sessionId: string, conversationId: string): Promise<number[]> {
    return this._tx(async (db) => {
      const cid = await this._conversationId(sessionId, conversationId, db)
      return cid === undefined ? [] : this._markMentionsRead(sessionId, cid, {}, db)
    }, { operation: 'mention-read', conversationKey: conversationQueueKey(sessionId, conversationId) })
  }

  async getOldestTlMessageId(sessionId: string, conversationId: string): Promise<number | undefined> {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    const [oldest] = await this._database.select('mtproto_im_message', { conversationId: cid, deleted: false }).orderBy('timestamp').limit(1).execute()
    if (!oldest) return
    const sameSecond = await this._database.get('mtproto_im_message', { conversationId: cid, deleted: false, timestamp: oldest.timestamp }, ['id'])
    const parts = await this._database.get('mtproto_tl_message_part', { platformSessionId: sessionId, messageId: { $in: sameSecond.map((m) => m.id) }, ordinal: 0 }, ['tlMessageId'])
    return parts.reduce<number | undefined>((min, p) => min === undefined || p.tlMessageId < min ? p.tlMessageId : min, undefined)
  }

  async getMedia(platformSessionId: string, mediaId: number): Promise<StoredMedia | undefined> {
    const [row] = await this._database.get('mtproto_im_media', { id: mediaId })
    if (!row) return
    const [message] = await this._database.get('mtproto_im_message', { id: row.messageId, platformSessionId }, ['timestamp'])
    if (!message) return
    return {
      media: {
        id: row.platformMediaId, kind: row.kind, name: row.name ?? undefined, mimeType: row.mimeType ?? undefined,
        size: row.size ?? undefined, width: row.width ?? undefined, height: row.height ?? undefined,
        duration: row.duration ?? undefined, voice: row.voice, preview: row.preview ?? undefined,
        strippedThumbnail: row.strippedThumbnail ? new Uint8Array(row.strippedThumbnail) : undefined, locator: row.locator,
      },
      timestamp: message.timestamp,
    }
  }

  async getUpdateState(platformSessionId: string) {
    return (await this._database.get('mtproto_update_state', { platformSessionId }))[0] ?? { platformSessionId, pts: 1, qts: 0, seq: 0, date: unixNow() }
  }

  async getChannelUpdateState(platformSessionId: string, channelId: number) {
    const id = channelStateId(platformSessionId, channelId)
    const [state] = await this._database.get('mtproto_channel_update_state', { id })
    if (state) return state
    const account = await this.getUpdateState(platformSessionId)
    return { id, platformSessionId, channelId: String(channelId), pts: account.pts, date: account.date }
  }

  async advancePts(platformSessionId: string, ptsCount: number, date: number, channelId?: number) {
    if (!Number.isSafeInteger(ptsCount) || ptsCount <= 0) throw new RangeError('pts count must be a positive integer')
    return this._updateStateQueue().run(platformSessionId, () =>
      this._tx(async (db) => (await this._bumpUpdateState(db, platformSessionId, ptsCount, date, { channelId })).state))
  }

  advanceUpdateState(platformSessionId: string, ptsCount: number, date: number) {
    return this._updateStateQueue().run(platformSessionId, () =>
      this._tx(async (db) => (await this._bumpUpdateState(db, platformSessionId, ptsCount, date, { advanceSeq: true, clampDate: true })).state))
  }

  prepareUpdateDelivery(eventKey: string, platformSessionId: string, ptsCount: number, date: number, channelId?: number) {
    // `_bumpUpdateState` 是「读当前 pts/seq → 写回」的读改写：PostgreSQL 的 READ COMMITTED 事务不会给
    // `mtproto_update_state` 行加锁，并发的两条发布都会读到同一份快照，写回后得到相同的 seq（同 scope
    // 连 pts 也相同）。客户端按 seq/pts 去重时只应用其中一条，另一条更新会永久丢失。按会话串行分配。
    return this._updateStateQueue().run(platformSessionId, () => this._write(async () => {
      const claimedAt = unixNow()
      const existing = await this._updateStore.get(eventKey)
      if (existing) {
        await this._updateStore.claim(eventKey, claimedAt)
        return { ...existing, claimedAt }
      }
      const allocated = await this._runTransactionWithRetry((db) =>
        this._bumpUpdateState(db, platformSessionId, ptsCount, date, { advanceSeq: true, clampDate: true, channelId }), 'prepare-update-delivery')
      return this._updateStore.create({
        eventKey, platformSessionId, scope: updateScope(channelId), pts: allocated.state.pts, ptsCount,
        seq: allocated.seq, date: allocated.date, published: false, claimedAt, payload: null,
      })
    }, { operation: 'prepare-update-delivery' }))
  }

  listConversationUnreads(platformSessionId: string): Promise<Array<{ platformConversationId: string, unreadCount: number }>> {
    return this._database.get('mtproto_im_conversation', { platformSessionId }, ['platformConversationId', 'unreadCount'])
  }

  async getConversation(sessionId: string, conversationId: string): Promise<IMConversation | undefined> {
    const row = await this._conversationRow(sessionId, conversationId)
    return row ? toConversation(row) : undefined
  }

  async listConversations(platformSessionId: string): Promise<IMConversation[]> {
    return (await this._database.get('mtproto_im_conversation', { platformSessionId })).map(toConversation)
  }

  async allocateIds(scope: string, count: number): Promise<number[]> {
    if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError('count must be a positive integer')
    return this._tx((db) => allocateIds(db, scope, count))
  }

  private _tx<T>(fn: (db: Database) => Promise<T>, options?: string | TxOptions, invalidatesHistory = false): Promise<T> {
    const resolved: TxOptions = typeof options === 'string'
      ? { operation: options, invalidatesHistory }
      : { operation: options?.operation ?? 'write', invalidatesHistory: options?.invalidatesHistory ?? invalidatesHistory, conversationKey: options?.conversationKey }
    return this._write(() => this._runTransactionWithRetry(fn, resolved.operation ?? 'write'), resolved)
  }

  private async _runTransactionWithRetry<T>(fn: (db: Database) => Promise<T>, operation: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._database.withTransaction(fn)
      } catch (error) {
        this._epochs.clear()
        if (attempt >= MAX_TX_RETRY_ATTEMPTS || !isRetryableTransactionError(error)) throw error
        this._onTrace?.('message store transaction retry operation=%s attempt=%d error=%s', operation, attempt, formatError(error))
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)))
      }
    }
  }

  private _conversationRow(sessionId: string, conversationId: string, db: Database = this._database): Promise<IMConversationRow | undefined> {
    return db.get('mtproto_im_conversation', { platformSessionId: sessionId, platformConversationId: conversationId }).then((r) => r[0])
  }

  private _conversationId(sessionId: string, conversationId: string, db: Database = this._database): Promise<number | undefined> {
    return db.get('mtproto_im_conversation', { platformSessionId: sessionId, platformConversationId: conversationId }, ['id']).then((r) => r[0]?.id)
  }

  private async _findLiveByAlias(sessionId: string, conversationId: number, platformMessageId: string, db: Database = this._database): Promise<IMMessageRow | undefined> {
    const [alias] = await db.get('mtproto_im_message_alias', { platformSessionId: sessionId, conversationId, platformMessageId }, ['messageId'])
    if (!alias) return
    const [row] = await db.get('mtproto_im_message', { id: alias.messageId })
    return row && !row.deleted ? row : undefined
  }

  private async _hydrateOneProjected(row: IMMessageRow | undefined, cid?: number, conversationId?: string): Promise<ProjectedMessage | undefined> {
    if (!row || row.deleted) return
    return (await this._hydrateProjected([row], {
      knownConversationIds: cid !== undefined && conversationId ? new Map([[cid, conversationId]]) : undefined,
      includeProjection: true,
    }))[0]
  }

  private async _selectHistoryRows(sessionId: string, conversationId: string, query: StoredHistoryQuery) {
    const cid = await this._conversationId(sessionId, conversationId)
    if (cid === undefined) return
    const timestamp = {
      ...(query.beforeTimestamp === undefined ? {} : { $lt: query.beforeTimestamp }),
      ...(query.minTimestamp === undefined ? {} : { $gte: query.minTimestamp }),
      ...(query.maxTimestamp === undefined ? {} : { $lte: query.maxTimestamp }),
    }
    const rows = await this._database.select('mtproto_im_message', {
      conversationId: cid, deleted: false, ...(Object.keys(timestamp).length ? { timestamp } : {}),
    }).orderBy('timestamp', query.order ?? 'desc').limit(clampInt(query.limit, 1, 1, 500)).execute()
    return { rows, known: new Map([[cid, conversationId]]) }
  }

  private async _ingestDialogInTx(
    db: Database, session: PlatformSession, dialog: IMDialog, now: Date, cache: ProjectionAllocationCache,
  ): Promise<boolean> {
    const messageUsers = [dialog.lastMessage, dialog.readInboxMaxMessage].flatMap((m) => m ? messageUserInputs(m) : [])
    const usersByPlatformId = messageUsers.length
      ? await this._upsertUsers(db, session.platformId, messageUsers, now)
      : undefined
    const prepared = await this._prepareConversation(db, session, dialog.conversation, dialog.unreadCount, now, false)
    const conv = prepared.row
    const latestResult = dialog.lastMessage
      ? await this._ingestMessage(db, session, conv, dialog.lastMessage, {}, now, cache, undefined, usersByPlatformId)
      : undefined
    let boundaryId = conv.readInboxMaxMessageId ?? null
    if (dialog.readInboxMaxMessage) {
      boundaryId = dialog.readInboxMaxMessage.id === dialog.lastMessage?.id
        ? latestResult?.message.id ?? boundaryId
        : (await this._ingestMessage(db, session, conv, dialog.readInboxMaxMessage, { allocation: 'history' }, now, cache, undefined, usersByPlatformId)).message.id
    }
    const extraPatch: Partial<IMConversationRow> = {}
    if ((conv.readInboxMaxMessageId ?? null) !== boundaryId) extraPatch.readInboxMaxMessageId = boundaryId
    if (latestResult?.created) extraPatch.updatedAt = now
    await this._flushConversation(db, prepared, Object.keys(extraPatch).length ? extraPatch : undefined)
    return prepared.peerChanged
  }

  private async _ingestMessage(
    db: Database, session: PlatformSession, conv: IMConversationRow, source: IMMessage,
    options: IngestOptions, now: Date, cache: ProjectionAllocationCache, prefetch?: HistoryIngestPrefetch,
    prefetchedUsers?: ReadonlyMap<string, IMUserRow>,
  ): Promise<IngestResult> {
    const sid = session.platformSessionId
    const senderRow = prefetch?.usersByPlatformId.get(source.senderId)
      ?? prefetchedUsers?.get(source.senderId)
      ?? (await this._upsertUsers(db, session.platformId, messageUserInputs(source), now)).get(source.senderId)!
    const sourceIds = [...new Set([source.id, ...(source.sourceIds ?? [])])]
    const existingAlias = prefetch
      ? sourceIds.map((id) => prefetch.aliasesByPlatformId.get(id)).find(Boolean)
      : (await db.get('mtproto_im_message_alias', { platformSessionId: sid, conversationId: conv.id, platformMessageId: { $in: sourceIds } }))[0]
    let message: IMMessageRow | undefined = existingAlias
      ? prefetch ? prefetch.messagesById.get(existingAlias.messageId) : (await db.get('mtproto_im_message', { id: existingAlias.messageId }))[0]
      : prefetch ? prefetch.messagesByPrimaryId.get(source.id) : (await db.get('mtproto_im_message', { platformSessionId: sid, conversationId: conv.id, primaryPlatformMessageId: source.id }))[0]

    const storedContent = persistMessageContent(source.content)
    const cleanSource = { ...source, content: storedContent as unknown as IMMessageContent }
    const text = messageText(cleanSource)
    const outgoing = source.outgoing ?? false
    const platformGroupId = source.groupId ?? null
    const replyToId = source.replyToId ?? null
    const senderTitle = source.senderTitle === undefined ? null : sanitizePostgresJson(source.senderTitle)
    const recalled = source.recalled === true
    const storedMetadata = sanitizePostgresJson(source.metadata ?? {})
    const searchKinds = messageSearchKinds(cleanSource, await this._searchContext(db, session, conv, source))
    const changed = !message || (!message.deleted && (
      message.senderUserId !== senderRow.id || message.text !== text || !jsonEquals(message.content, storedContent)
      || message.timestamp !== source.timestamp || message.outgoing !== outgoing || message.platformGroupId !== platformGroupId
      || message.replyToId !== replyToId || message.senderTitle !== senderTitle || message.recalled !== recalled
      || !jsonEquals(message.metadata, storedMetadata)
    ))

    if (message && existingAlias && !message.deleted && !changed) {
      if (message.searchKinds !== searchKinds) {
        const searchText = messageSearchText(cleanSource)
        await db.set('mtproto_im_message', { id: message.id }, { searchText, searchKinds })
        message = { ...message, searchText, searchKinds }
        prefetch?.messagesById.set(message.id, message)
      }
      await this._replaceReactions(db, message.id, source.reactionContext, now)
      const projection = prefetch?.projectionsByMessageId.get(message.id)
        ?? await db.select('mtproto_tl_message_part', { messageId: message.id }).orderBy('ordinal').execute()
      return { message, created: false, changed: false, projection, addedTlMessageIds: [], removedTlMessageIds: [] }
    }

    const created = !message
    const fields = {
      senderUserId: senderRow.id, text, content: storedContent, timestamp: source.timestamp, outgoing,
      platformGroupId, replyToId, senderTitle, recalled, metadata: storedMetadata,
      searchText: messageSearchText(cleanSource), searchKinds, updatedAt: now,
    }
    if (!message) {
      message = await db.create('mtproto_im_message', {
        platformSessionId: sid, conversationId: conv.id, primaryPlatformMessageId: source.id,
        deleted: false, reactionMaxSelected: null, createdAt: now, ...fields,
      })
    } else {
      await db.set('mtproto_im_message', { id: message.id }, fields)
      message = { ...message, ...fields }
    }
    prefetch?.messagesById.set(message.id, message)
    for (const id of sourceIds) prefetch?.messagesByPrimaryId.set(id, message)

    if (created && sourceIds.length === 1) {
      await db.create('mtproto_im_message_alias', {
        platformSessionId: sid, conversationId: conv.id, platformMessageId: sourceIds[0]!, messageId: message.id, ordinal: 0,
      })
    } else {
      await db.upsert('mtproto_im_message_alias', sourceIds.map((platformMessageId, ordinal) => ({
        platformSessionId: sid, conversationId: conv.id, platformMessageId, messageId: message.id, ordinal,
      })), ['conversationId', 'platformMessageId'])
    }

    const storedMedia: IMMediaRow[] = []
    let mediaOrdinal = 0
    for (const [partIndex, part] of source.content.parts.entries()) {
      if (part.type !== 'media') continue
      const ordinal = mediaOrdinal++
      const values = mediaRowValues(message.id, ordinal, partIndex, part.media)
      const existing = created ? undefined : (await db.get('mtproto_im_media', { messageId: message.id, ordinal, platformMediaId: part.media.id }))[0]
      if (existing) {
        await db.set('mtproto_im_media', { id: existing.id }, values)
        storedMedia.push({ ...existing, ...values })
      } else {
        storedMedia.push(await db.create('mtproto_im_media', values))
      }
    }

    const projected = await ensureProjection(db, session, conv, message, source, storedMedia, options.allocation ?? 'live', cache, created)
    await this._replaceReactions(db, message.id, source.reactionContext, now)
    prefetch?.projectionsByMessageId.set(message.id, projected.projection)
    return { message, created, changed, ...projected }
  }

  private async _searchContext(
    db: Database, session: Pick<PlatformSession, 'userId'> & Partial<Pick<PlatformSession, 'metadata'>>,
    conv: Pick<IMConversationRow, 'id' | 'kind'>, source: Pick<IMMessage, 'replyToId' | 'outgoing'>,
  ): Promise<MessageSearchContext> {
    let repliesToSelf = false
    if (source.replyToId && conv.kind !== 'direct' && !source.outgoing) {
      const [alias] = await db.get('mtproto_im_message_alias', { conversationId: conv.id, platformMessageId: source.replyToId }, ['messageId'])
      if (alias) repliesToSelf = (await db.get('mtproto_im_message', { id: alias.messageId }, ['outgoing']))[0]?.outgoing === true
    }
    return {
      selfUserId: session.userId,
      selfNumericUserId: session.metadata ? sessionNumericUserId({ metadata: session.metadata }) : undefined,
      conversationKind: conv.kind,
      repliesToSelf,
    }
  }

  private async _upsertRequest(db: Database, session: PlatformSession, raw: IMRequest, now: Date): Promise<RequestUpsertResult> {
    const request = sanitizePostgresJson(raw)
    const [existing] = await db.get('mtproto_im_request', { platformSessionId: session.platformSessionId, platformRequestId: request.id })
    const previous = existing?.request as unknown as IMRequest | undefined
    const createdAt = [previous?.createdAt, request.createdAt].find((v) => requestTimestamp(v) > 0) ?? now.getTime()
    const canonical: IMRequest = { ...(previous && previous.state !== 'pending' ? previous : request), createdAt }
    const stored = canonical as unknown as JsonObject
    const changed = !existing || existing.kind !== canonical.kind || existing.state !== canonical.state || !jsonEquals(existing.request, stored)
    if (changed) {
      await db.upsert('mtproto_im_request', [{
        platformSessionId: session.platformSessionId, platformRequestId: canonical.id, kind: canonical.kind,
        state: canonical.state, request: stored, createdAt: existing?.createdAt ?? now, updatedAt: now,
      }], ['platformSessionId', 'platformRequestId'])
    }
    return { request: canonical, created: !existing, changed, previous }
  }

  private async _prefetchHistoryIngest(
    db: Database, session: PlatformSession, conv: IMConversationRow, sources: readonly IMMessage[],
    usersByPlatformId: Map<string, IMUserRow>,
  ): Promise<HistoryIngestPrefetch> {
    const sourceIds = [...new Set(sources.flatMap((s) => [s.id, ...(s.sourceIds ?? [])]))]
    const aliases = await db.get('mtproto_im_message_alias', { platformSessionId: session.platformSessionId, conversationId: conv.id, platformMessageId: { $in: sourceIds } })
    const aliasesByPlatformId = new Map(aliases.map((a) => [a.platformMessageId, a]))
    const aliasedIds = [...new Set(aliases.map((a) => a.messageId))]
    const unresolved = sources.filter((s) => ![s.id, ...(s.sourceIds ?? [])].some((id) => aliasesByPlatformId.has(id))).map((s) => s.id)
    const [aliased, primary] = await Promise.all([
      aliasedIds.length ? db.get('mtproto_im_message', { id: { $in: aliasedIds } }) : [],
      unresolved.length ? db.get('mtproto_im_message', { platformSessionId: session.platformSessionId, conversationId: conv.id, primaryPlatformMessageId: { $in: unresolved } }) : [],
    ])
    const messages = [...aliased, ...primary]
    const messagesById = new Map(messages.map((m) => [m.id, m]))
    const projections = messages.length ? await db.get('mtproto_tl_message_part', { messageId: { $in: [...messagesById.keys()] } }) : []
    return {
      usersByPlatformId, aliasesByPlatformId, messagesById,
      messagesByPrimaryId: new Map(messages.map((m) => [m.primaryPlatformMessageId, m])),
      projectionsByMessageId: groupByMessageId(projections, (a, b) => a.ordinal - b.ordinal),
    }
  }

  private async _upsertUsers(db: Database, platformId: string, users: readonly IMUser[], now: Date): Promise<Map<string, IMUserRow>> {
    const ids = [...new Set(users.map((u) => u.id))].sort()
    if (!ids.length) return new Map()
    const existingRows = await db.get('mtproto_im_user', { platformId, platformUserId: { $in: ids } })
    const existingById = new Map(existingRows.map((r) => [r.platformUserId, r]))
    const merged = new Map(existingRows.map((r) => [r.platformUserId, toUser(r)]))
    for (const input of users) merged.set(input.id, mergePlatformUser(merged.get(input.id), input))
    const result = new Map<string, IMUserRow>()
    const changedPayload: Array<Omit<IMUserRow, 'id'>> = []
    const missing: string[] = []
    for (const id of ids) {
      const u = merged.get(id)!
      const values: Omit<IMUserRow, 'id'> = {
        platformId, platformUserId: u.id, firstName: u.firstName, lastName: u.lastName ?? null,
        username: u.username ?? null, avatar: (u.avatar ?? null) as unknown as JsonValue | null, metadata: u.metadata ?? {}, updatedAt: now,
      }
      const existing = existingById.get(id)
      if (existing && userRowUnchanged(existing, values)) {
        result.set(id, existing)
        continue
      }
      changedPayload.push(values)
      if (existing) result.set(id, { ...existing, ...values })
      else missing.push(id)
    }
    if (!changedPayload.length) return result
    if (changedPayload.length === 1 && !missing.length) {
      const values = changedPayload[0]!
      const existing = existingById.get(values.platformUserId)!
      await db.set('mtproto_im_user', { id: existing.id }, values)
      return result
    }
    await db.upsert('mtproto_im_user', changedPayload, ['platformId', 'platformUserId'])
    if (missing.length) {
      for (const row of await db.get('mtproto_im_user', { platformId, platformUserId: { $in: missing } })) result.set(row.platformUserId, row)
    }
    return result
  }

  private async _prepareConversation(
    db: Database, session: PlatformSession, conversation: IMConversation,
    unreadCount: number | undefined, now: Date, upsertDirectUser = true,
  ): Promise<PreparedConversation> {
    if (upsertDirectUser && conversation.kind === 'direct' && conversation.id !== session.userId) {
      await this._upsertUsers(db, session.platformId, [{ id: conversation.id, firstName: conversation.title, avatar: conversation.avatar, metadata: conversation.metadata }], now)
    }
    const existing = await this._conversationRow(session.platformSessionId, conversation.id, db)
    const values = conversationRowValues(session.platformSessionId, conversation, existing, unreadCount, now)
    const peerChanged = !existing || existing.kind !== values.kind || existing.title !== values.title
      || existing.parentPlatformConversationId !== values.parentPlatformConversationId
      || existing.spacePlatformId !== values.spacePlatformId || existing.selfRole !== values.selfRole
      || !jsonEquals(existing.selfPermissions, values.selfPermissions) || !jsonEquals(existing.avatar, values.avatar)
      || !jsonEquals(existing.metadata, values.metadata)
    const changed = peerChanged || values.unreadCount !== existing.unreadCount
    if (!existing) {
      const row = await db.create('mtproto_im_conversation', { ...values, readInboxMaxMessageId: null })
      return { row, peerChanged: true }
    }
    return { row: existing, pendingValues: changed ? values : undefined, peerChanged }
  }

  private async _flushConversation(
    db: Database, prepared: PreparedConversation, extraPatch?: Partial<IMConversationRow>,
  ): Promise<IMConversationRow> {
    if (!prepared.pendingValues && !extraPatch) return prepared.row
    const patch = { ...prepared.pendingValues, ...extraPatch }
    await db.set('mtproto_im_conversation', { id: prepared.row.id }, patch)
    return { ...prepared.row, ...patch }
  }

  private async _markMentionsRead(sessionId: string, conversationId: number, filter: { tlMessageId?: { $lte: number } | { $in: number[] } }, db: Database, now = new Date()): Promise<number[]> {
    const where = { platformSessionId: sessionId, conversationId, unread: true, ...filter }
    const rows = await db.get('mtproto_message_mention', where, ['tlMessageId'])
    if (!rows.length) return []
    await db.set('mtproto_message_mention', where, { unread: false, updatedAt: now })
    return rows.map((r) => r.tlMessageId).sort((a, b) => a - b)
  }

  private async _hydrateDialogs(conversations: readonly IMConversationRow[]): Promise<IMDialog[]> {
    const latestRows = await Promise.all(conversations.map((c) =>
      this._database.select('mtproto_im_message', { conversationId: c.id, deleted: false }).orderBy('timestamp', 'desc').orderBy('id', 'desc').limit(1).execute().then((r) => r[0])))
    const rows = latestRows.flatMap((r) => r ? [r] : [])
    const known = new Map(conversations.map((c) => [c.id, c.platformConversationId]))
    const hydrated = await this._hydrateProjected(rows, { knownConversationIds: known, includeProjection: false })
    const byId = new Map(rows.map((r, i) => [r.id, hydrated[i]!]))
    const boundaryIds = [...new Set(conversations.map((c) => c.readInboxMaxMessageId).filter((id): id is number => typeof id === 'number' && id > 0 && !byId.has(id)))]
    if (boundaryIds.length) {
      const boundaryRows = await this._database.get('mtproto_im_message', { id: { $in: boundaryIds } })
      const boundaries = await this._hydrateProjected(boundaryRows, { knownConversationIds: known, includeProjection: false })
      boundaryRows.forEach((r, i) => byId.set(r.id, boundaries[i]!))
    }
    return conversations.map((c, i) => {
      const readInboxMaxMessage = c.readInboxMaxMessageId ? byId.get(c.readInboxMaxMessageId) : undefined
      return {
        conversation: toConversation(c), unreadCount: c.unreadCount,
        lastMessage: latestRows[i] ? byId.get(latestRows[i]!.id) : undefined,
        ...(readInboxMaxMessage ? { readInboxMaxMessage } : {}),
      }
    })
  }

  private async _hydrateProjected(rows: readonly IMMessageRow[], options: { knownConversationIds?: ReadonlyMap<number, string>, includeProjection: true, database?: Database }): Promise<ProjectedMessage[]>
  private async _hydrateProjected(rows: readonly IMMessageRow[], options: { knownConversationIds?: ReadonlyMap<number, string>, includeProjection: false, database?: Database }): Promise<IMMessage[]>
  private async _hydrateProjected(rows: readonly IMMessageRow[], options: { knownConversationIds?: ReadonlyMap<number, string>, includeProjection: boolean, database?: Database }): Promise<ProjectedMessage[] | IMMessage[]> {
    if (!rows.length) return []
    const db = options.database ?? this._database
    const known = options.knownConversationIds
    const messageIds = [...new Set(rows.map((r) => r.id))]
    const senderIds = [...new Set(rows.map((r) => r.senderUserId))]
    const missingConvIds = [...new Set(rows.map((r) => r.conversationId).filter((id) => !known?.has(id)))]
    const [aliases, reactions, senders, convs, parts, media] = await Promise.all([
      db.get('mtproto_im_message_alias', { messageId: { $in: messageIds } }),
      db.get('mtproto_im_message_reaction', { messageId: { $in: messageIds } }),
      db.get('mtproto_im_user', { id: { $in: senderIds } }),
      missingConvIds.length ? db.get('mtproto_im_conversation', { id: { $in: missingConvIds } }) : [],
      options.includeProjection ? db.get('mtproto_tl_message_part', { messageId: { $in: messageIds } }) : [],
      options.includeProjection ? db.get('mtproto_im_media', { messageId: { $in: messageIds } }) : [],
    ])
    const aliasesByMsg = groupByMessageId(aliases, (a, b) => a.ordinal - b.ordinal)
    const reactionsByMsg = groupByMessageId(reactions, (a, b) => a.id - b.id)
    const partsByMsg = options.includeProjection ? groupByMessageId(parts, (a, b) => a.ordinal - b.ordinal) : undefined
    const mediaByMsg = options.includeProjection ? groupByMessageId(media, (a, b) => a.ordinal - b.ordinal) : undefined
    const sendersById = new Map(senders.map((s) => [s.id, s]))
    const convIds = new Map(known)
    for (const c of convs) convIds.set(c.id, c.platformConversationId)
    return rows.map((row) => {
      const sender = sendersById.get(row.senderUserId)
      if (!sender) throw new Error(`message references missing user ${row.senderUserId}`)
      const conversationId = convIds.get(row.conversationId)
      if (!conversationId) throw new Error(`message references missing conversation ${row.conversationId}`)
      const source = hydrateMessage(row, aliasesByMsg.get(row.id) ?? [], reactionsByMsg.get(row.id) ?? [], sender, conversationId)
      return options.includeProjection ? { source, parts: partsByMsg!.get(row.id) ?? [], media: mediaByMsg!.get(row.id) ?? [] } : source
    }) as ProjectedMessage[] | IMMessage[]
  }

  private async _replaceReactions(db: Database, messageId: number, context: IMReactionContext | undefined, now: Date): Promise<void> {
    if (context === undefined) return
    await db.set('mtproto_im_message', { id: messageId }, { reactionMaxSelected: context.maxSelected })
    const summaries = new Map(context.reactions.filter((r) => r.count > 0 || r.selected || r.recentActors?.length).map((r) => [r.key, r]))
    const existing = await db.get('mtproto_im_message_reaction', { messageId })
    const definitions = new Map(context.available.filter((d) => summaries.has(d.key)).map((d) => [d.key, d]))
    for (const row of existing) {
      if (!definitions.has(row.nativeReactionKey) && summaries.has(row.nativeReactionKey) && isPlainObject(row.definition)) {
        definitions.set(row.nativeReactionKey, row.definition as unknown as IMReactionContext['available'][number])
      }
    }
    const staleIds = existing.filter((r) => !definitions.has(r.nativeReactionKey)).map((r) => r.id)
    if (staleIds.length) await db.remove('mtproto_im_message_reaction', { id: { $in: staleIds } })
    if (!definitions.size) return
    await db.upsert('mtproto_im_message_reaction', [...definitions].map(([key, def]) => {
      const r = summaries.get(key)
      return {
        messageId, nativeReactionKey: key, count: r?.count ?? 0, selected: r?.selected ?? false,
        selectedOrder: r?.selectedOrder ?? 0,
        recentActors: sanitizePostgresJson((r?.recentActors ?? []) as unknown as Record<string, unknown>[]),
        definition: sanitizePostgresJson(def as unknown as Record<string, unknown>), updatedAt: now,
      }
    }), ['messageId', 'nativeReactionKey'])
  }

  private async _bumpUpdateState(
    db: Database, platformSessionId: string, ptsCount: number, date: number,
    options: { advanceSeq?: boolean, channelId?: number, clampDate?: boolean } = {},
  ) {
    const [current] = await db.get('mtproto_update_state', { platformSessionId })
    const deliveryDate = options.clampDate ? Math.max(current?.date ?? 0, date) : date
    const account = {
      platformSessionId,
      pts: (current?.pts ?? 1) + (options.channelId === undefined ? ptsCount : 0),
      qts: current?.qts ?? 0,
      seq: (current?.seq ?? 0) + (options.advanceSeq ? 1 : 0),
      date: deliveryDate,
    }
    if (options.channelId === undefined || options.advanceSeq) await db.upsert('mtproto_update_state', [account])
    if (options.channelId === undefined) return { state: account, seq: account.seq, date: deliveryDate }
    const id = channelStateId(platformSessionId, options.channelId)
    const [currentChannel] = await db.get('mtproto_channel_update_state', { id })
    const channel = {
      id, platformSessionId, channelId: String(options.channelId),
      pts: (currentChannel?.pts ?? current?.pts ?? 1) + ptsCount,
      date: options.clampDate ? Math.max(currentChannel?.date ?? 0, deliveryDate) : date,
    }
    await db.upsert('mtproto_channel_update_state', [channel])
    return { state: channel, seq: account.seq, date: deliveryDate }
  }

  private _isSqlite(): boolean {
    return getDatabaseDriver(this._database)?.constructor?.name === 'sqlite'
  }

  private _conversationQueue(): KeyedQueue {
    const driver = getDatabaseDriver(this._database)
    if (!driver) return this._fallbackConversationQueue
    let queue = MessageStore._conversationWriteQueues.get(driver)
    if (!queue) MessageStore._conversationWriteQueues.set(driver, queue = new KeyedQueue())
    return queue
  }

  /** 串行化 `mtproto_update_state` / `mtproto_channel_update_state` 的读改写，避免并发发布拿到相同的 pts/seq。 */
  private _updateStateQueue(): KeyedQueue {
    const driver = getDatabaseDriver(this._database)
    if (!driver) return this._fallbackUpdateStateQueue
    let queue = MessageStore._updateStateQueues.get(driver)
    if (!queue) MessageStore._updateStateQueues.set(driver, queue = new KeyedQueue())
    return queue
  }

  private async _write<T>(callback: () => Promise<T>, options: TxOptions = {}): Promise<T> {
    const operation = options.operation ?? 'write'
    const invalidatesHistory = options.invalidatesHistory ?? false
    const driver = getDatabaseDriver(this._database)
    const lockKey = driver?.constructor?.name === 'sqlite' ? driver : undefined
    const runBody = async (queueWaitMs: number): Promise<T> => {
      const executeAt = performance.now()
      try {
        const result = await callback()
        if (invalidatesHistory) this._revision++
        return result
      } finally {
        const executeMs = performance.now() - executeAt
        if (operation === 'history-ingest' || queueWaitMs >= 25 || executeMs >= 50) {
          this._onTrace?.('message store write profile operation=%s queueWaitMs=%d executeMs=%d', operation, profileMs(queueWaitMs), profileMs(executeMs))
        }
      }
    }
    if (lockKey) {
      const queuedAt = performance.now()
      const previous = MessageStore._sqliteWriteTails.get(lockKey) ?? Promise.resolve()
      let release!: () => void
      const tail = new Promise<void>((resolve) => { release = resolve })
      MessageStore._sqliteWriteTails.set(lockKey, tail)
      if (operation === 'history-ingest') this._onTrace?.('message store write profile operation=%s stage=queued', operation)
      await previous.catch(() => {})
      const queueWaitMs = performance.now() - queuedAt
      if (operation === 'history-ingest') this._onTrace?.('message store write profile operation=%s stage=acquired queueWaitMs=%d', operation, profileMs(queueWaitMs))
      try {
        return await runBody(queueWaitMs)
      } finally {
        release()
        if (MessageStore._sqliteWriteTails.get(lockKey) === tail) MessageStore._sqliteWriteTails.delete(lockKey)
      }
    }
    if (options.conversationKey) {
      const queuedAt = performance.now()
      return this._conversationQueue().run(options.conversationKey, () => runBody(performance.now() - queuedAt))
    }
    return runBody(0)
  }
}

function userRowUnchanged(existing: IMUserRow, values: Omit<IMUserRow, 'id'>): boolean {
  return existing.firstName === values.firstName && existing.lastName === values.lastName
    && existing.username === values.username && jsonEquals(existing.avatar, values.avatar)
    && jsonEquals(existing.metadata, values.metadata)
}

function conversationQueueKey(platformSessionId: string, conversationId: string): string {
  return `${platformSessionId}\0${conversationId}`
}

export function isRetryableTransactionError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const candidate = current as { code?: unknown, message?: unknown, cause?: unknown }
    if (candidate.code === '40P01' || candidate.code === '40001' || candidate.code === '23505') return true
    if (typeof candidate.message === 'string' && /\bdeadlock detected\b/i.test(candidate.message)) return true
    current = candidate.cause
  }
  return false
}

function retryDelayMs(attempt: number): number {
  return Math.min(100, 10 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 15)
}

function assertSameConversation(conversationId: string, messages: readonly (IMMessage | undefined)[]): void {
  for (const m of messages) if (m && m.conversationId !== conversationId) throw new Error('message conversation does not match ingestion target')
}

const channelStateId = (sessionId: string, channelId: number): string => `${encodeURIComponent(sessionId)}:${channelId}`
const updateScope = (channelId?: number): string => channelId === undefined ? ACCOUNT_UPDATE_SCOPE : `channel:${channelId}`

function parseBigIntSeq(value: string | number | undefined | null): bigint | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : undefined
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  return undefined
}

function compareMessageOrder(
  a: Pick<IMMessageRow, 'id' | 'timestamp'>,
  aPart: Pick<TlMessagePartRow, 'nativeSequence' | 'nativeOrderKey'> | undefined,
  b: Pick<IMMessageRow, 'id' | 'timestamp'>,
  bPart: Pick<TlMessagePartRow, 'nativeSequence' | 'nativeOrderKey'> | undefined,
): number {
  if (aPart?.nativeSequence != null && bPart?.nativeSequence != null && aPart.nativeSequence !== bPart.nativeSequence) {
    return aPart.nativeSequence - bPart.nativeSequence
  }
  if (aPart?.nativeOrderKey != null && bPart?.nativeOrderKey != null && aPart.nativeOrderKey !== bPart.nativeOrderKey) {
    return aPart.nativeOrderKey < bPart.nativeOrderKey ? -1 : 1
  }
  return a.timestamp - b.timestamp || a.id - b.id
}
