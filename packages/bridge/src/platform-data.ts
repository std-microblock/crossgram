import type { MessageStore } from './message-store.js'
import type {
  IMConversation, IMDialog, IMDialogPage, IMEvent, IMHistoryPage, IMHistoryQuery, IMMessage, IMPageQuery,
  IMPlatform, PlatformSession,
} from './platform.js'
import type { PlatformEventDeliveryOptions } from './platform-subscriptions.js'
import { isLocalOnlyConversation } from './request-inbox.js'
import type { SyncEngine } from './sync-engine.js'
import { SingleFlight, profileMs } from './util/async.js'
import { formatError, jsonContains, jsonEquals, paginate } from './util/json.js'

export interface HistoryBackfillPage {
  fetched: number
  inserted: number
  oldest?: { id: string, timestamp: number }
  coverage?: { minSequence: string, maxSequence: string }
}

export class PlatformDataService {
  private readonly _dialogLoads = new SingleFlight<string, IMDialogPage>()
  private readonly _historyLoads = new SingleFlight<string, IMMessage[]>()
  private readonly _reconcileRevisions = new Map<string, string>()
  private readonly _reconcileJobs = new Map<string, Promise<void>>()
  private _reconcileTail: Promise<void> = Promise.resolve()

  constructor(
    private readonly _platform: IMPlatform,
    private readonly _session: PlatformSession,
    private readonly _store: MessageStore,
    private readonly _onTrace?: (format: string, ...args: unknown[]) => void,
    private readonly _publishRecovered?: (
      event: Extract<IMEvent, { type: 'message' | 'read' }>,
      options?: PlatformEventDeliveryOptions,
    ) => Promise<unknown>,
    private readonly _sync?: SyncEngine,
    private readonly _publishDialogStates = false,
  ) {}

  async getDialogs(query: IMPageQuery = {}): Promise<IMDialog[]> {
    return (await this.getDialogsPage(query)).dialogs
  }

  getDialogsPage(query: IMPageQuery = {}): Promise<IMDialogPage> {
    const key = `${query.cursor ?? ''}\0${query.limit ?? ''}\0${query.afterId ?? ''}`
    return this._dialogLoads.run(key, () => this._loadDialogsPage(query))
  }

  async getSubdialogsPage(parentId: string, query: IMPageQuery = {}): Promise<IMDialogPage> {
    if (!this._platform.getSubdialogs) return { dialogs: [], total: 0 }
    const page = await this._platform.getSubdialogs(this._session, { id: parentId }, query)
    const stored = await this._store.readDialogs(
      this._session.platformSessionId, page.dialogs.map((d) => d.conversation.id),
    )
    const filtered = await this._persistAndReconcile(page.dialogs, stored)
    return { ...page, dialogs: filtered }
  }

  private async _loadDialogsPage(query: IMPageQuery): Promise<IMDialogPage> {
    const readStored = () => this._store.listDialogs(this._session.platformSessionId, {
      limit: query.limit, afterConversationId: query.afterId,
    })
    if (!this._platform.capabilities.history || !this._platform.getDialogs) {
      const stored = await readStored()
      return { dialogs: stored, total: stored.length }
    }
    const pageLimit = query.limit ?? 100
    const allBridgeOwned = await this._bridgeOwnedDialogs()
    const ownedAnchor = query.afterId === undefined
      ? -1
      : allBridgeOwned.findIndex((d) => d.conversation.id === query.afterId)
    const continuingOwned = ownedAnchor >= 0
    const bridgeOwned = (query.afterId === undefined && query.cursor === undefined) || continuingOwned
      ? allBridgeOwned.slice(ownedAnchor + 1, ownedAnchor + 1 + pageLimit)
      : []
    const ownedRemaining = continuingOwned && ownedAnchor + 1 + bridgeOwned.length < allBridgeOwned.length
    const upstreamLimit = Math.max(1, pageLimit - bridgeOwned.length)
    const upstreamQuery = continuingOwned
      ? { ...query, afterId: undefined, limit: ownedRemaining ? 1 : upstreamLimit }
      : bridgeOwned.length ? { ...query, limit: upstreamLimit } : query
    let upstreamPage: IMDialogPage
    try {
      upstreamPage = await this._platform.getDialogs(this._session, upstreamQuery)
    } catch (error) {
      const stored = await readStored()
      if (!stored.length) throw error
      this._onTrace?.(
        'dialog upstream refresh failed; serving stored page session=%s dialogs=%d error=%s',
        this._session.platformSessionId, stored.length, formatError(error),
      )
      return { dialogs: stored, total: stored.length }
    }
    const upstreamDialogs = uniqueDialogs(upstreamPage.dialogs)
      .filter((d) => d.conversation.metadata?.bridgeOwned !== true)
    const persistedDialogs = await this._store.readDialogs(
      this._session.platformSessionId, upstreamDialogs.map((d) => d.conversation.id),
    )
    const filtered = await this._persistAndReconcile(upstreamDialogs, persistedDialogs)
    const persisted = new Map(persistedDialogs.map((d) => [d.conversation.id, d]))
    const dialogs = filtered.map((dialog) => {
      const prev = persisted.get(dialog.conversation.id)
      return {
        ...prev,
        ...dialog,
        conversation: { ...prev?.conversation, ...dialog.conversation },
        lastMessage: dialog.lastMessage ?? prev?.lastMessage,
        readInboxMaxMessage: dialog.readInboxMaxMessage ?? prev?.readInboxMaxMessage,
      }
    })
    const pageDialogs = bridgeOwned.length
      ? [...bridgeOwned, ...dialogs.slice(0, Math.max(0, pageLimit - bridgeOwned.length))]
      : dialogs
    return {
      ...upstreamPage,
      dialogs: pageDialogs,
      ...(upstreamPage.total !== undefined ? { total: upstreamPage.total + allBridgeOwned.length } : {}),
    }
  }

  private async _bridgeOwnedDialogs(): Promise<IMDialog[]> {
    const conversations = await this._store.listConversations(this._session.platformSessionId)
    if (!conversations.some((c) => c.metadata?.bridgeOwned === true)) return []
    const dialogs: IMDialog[] = []
    const seen = new Set<string>()
    await paginate(
      async (afterConversationId) => {
        const items = await this._store.listDialogs(this._session.platformSessionId, { limit: 100, afterConversationId })
        return { items, nextCursor: items.length === 100 ? items.at(-1)!.conversation.id : undefined }
      },
      ({ items }) => {
        for (const dialog of items) {
          if (dialog.conversation.metadata?.bridgeOwned === true && !seen.has(dialog.conversation.id)) {
            seen.add(dialog.conversation.id)
            dialogs.push(dialog)
          }
        }
      },
    )
    return dialogs
  }

  private async _persistAndReconcile(upstream: readonly IMDialog[], stored: readonly IMDialog[]): Promise<IMDialog[]> {
    const persisted = new Map(stored.map((d) => [d.conversation.id, d]))
    const snapshot = this._sync
      ? await this._sync.filterDialogSnapshot(this._session, upstream, stored)
      : undefined
    const effective = snapshot ? snapshot.dialogs : [...upstream]
    const readEventsById = new Map((snapshot?.readEvents ?? []).map((e) => [e.conversationId, e]))
    const changed = effective.flatMap((d) => {
      const prev = persisted.get(d.conversation.id)
      if (!dialogNeedsPersistence(d, prev)) return []
      return [{
        ...d,
        lastMessage: messageUnchanged(d.lastMessage, prev?.lastMessage) ? undefined : d.lastMessage,
        readInboxMaxMessage: d.readInboxMaxMessage && d.readInboxMaxMessage.id === prev?.readInboxMaxMessage?.id
          ? undefined
          : d.readInboxMaxMessage,
      }]
    })
    if (changed.length) await this._store.ingestDialogs(this._session, changed)
    if (snapshot?.statePatches.length && this._sync) {
      await this._sync.applyDialogStates(this._session, snapshot.statePatches, {
        publish: this._publishDialogStates,
        onlyPublishAfterBaseline: true,
      })
    }
    for (const dialog of effective) {
      const prev = persisted.get(dialog.conversation.id)
      if (!prev) continue
      const hasNewer = Boolean(dialog.lastMessage && dialog.lastMessage.id !== prev.lastMessage?.id)
      const pendingRead = readEventsById.get(dialog.conversation.id)
      const becameRead = Boolean(pendingRead || (!this._sync && prev.unreadCount > 0 && dialog.unreadCount === 0 && (dialog.lastMessage ?? prev.lastMessage)))
      if (!hasNewer && !becameRead) continue
      const id = dialog.conversation.id
      const revision = dialogRevision(dialog)
      if (this._reconcileRevisions.get(id) === revision) continue
      this._reconcileRevisions.set(id, revision)
      const job = this._reconcileTail.catch(() => undefined).then(() => this._recoverDialogMessages(dialog, prev, pendingRead)).catch((error) => {
        if (this._reconcileRevisions.get(id) === revision) this._reconcileRevisions.delete(id)
        this._onTrace?.('dialog background reconciliation failed conversation=%s error=%s', id, formatError(error, true))
      }).finally(() => {
        if (this._reconcileJobs.get(id) === job) this._reconcileJobs.delete(id)
      })
      this._reconcileJobs.set(id, job)
      this._reconcileTail = job
    }
    return effective
  }

  private async _recoverDialogMessages(
    dialog: IMDialog,
    stored: IMDialog,
    pendingRead?: Extract<IMEvent, { type: 'read' }>,
  ): Promise<void> {
    if (!this._publishRecovered) return
    const latest = dialog.lastMessage
    if (latest && latest.id !== stored.lastMessage?.id) {
      let recovered = [latest]
      if (stored.lastMessage && this._platform.getHistory) {
        try {
          const page = await this._platform.getHistory(this._session, dialog.conversation, {
            after: { id: stored.lastMessage.id, timestamp: stored.lastMessage.timestamp }, limit: 100,
          })
          recovered = [...page.messages, latest]
        } catch (error) {
          this._onTrace?.(
            'dialog recovery history failed conversation=%s previous=%s latest=%s error=%s',
            dialog.conversation.id, stored.lastMessage.id, latest.id, formatError(error),
          )
        }
      }
      const unique = [...new Map(recovered.map((m) => [m.id, m])).values()].sort(compareMessages)
      for (const message of unique) {
        await this._publishRecovered({
          type: 'message', delivery: 'recovery', conversation: dialog.conversation, message,
        }, { forceDelivery: true })
      }
    }
    if (pendingRead) {
      await this._publishRecovered(pendingRead)
    } else if (!this._sync && stored.unreadCount > 0 && dialog.unreadCount === 0) {
      const boundary = latest ?? stored.lastMessage
      if (boundary) {
        await this._publishRecovered({
          type: 'read', conversationId: dialog.conversation.id, upToMessageId: boundary.id, clearMentions: true,
        })
      }
    }
  }

  async getHistory(conversationId: string, query: IMHistoryQuery = { limit: 100 }): Promise<IMHistoryPage> {
    return { messages: await this._coalescedHistoryLoad(conversationId, query, true) }
  }

  async syncHistory(conversationId: string, query: IMHistoryQuery = { limit: 100 }): Promise<void> {
    await this._coalescedHistoryLoad(conversationId, query, false)
  }

  private _coalescedHistoryLoad(conversationId: string, query: IMHistoryQuery, readStored: boolean): Promise<IMMessage[]> {
    const key = JSON.stringify([
      conversationId, readStored, query.cursor ?? null, query.limit ?? null, query.afterId ?? null,
      query.before?.id ?? null, query.before?.timestamp ?? null, query.after?.id ?? null, query.after?.timestamp ?? null,
      query.latest ?? null, query.beforeSequence ?? null,
    ])
    return this._historyLoads.run(key, () => this._loadHistory(conversationId, query, readStored))
  }

  private async _resolveConversation(conversationId: string): Promise<{ conversation: IMConversation, dialog?: IMDialog }> {
    const load = () => Promise.all([
      this._store.getConversation(this._session.platformSessionId, conversationId),
      this._store.readDialogs(this._session.platformSessionId, [conversationId]),
    ])
    let [conversation, [dialog]] = await load()
    if (!conversation) {
      await this.getDialogs()
      ;[conversation, [dialog]] = await load()
    }
    return { conversation: conversation ?? { id: conversationId, kind: 'direct', title: conversationId }, dialog }
  }

  private async _loadHistory(conversationId: string, query: IMHistoryQuery, readStored: boolean): Promise<IMMessage[]> {
    const startedAt = performance.now()
    const limit = query.limit ?? 100
    this._onTrace?.('history data profile stage=start conversation=%s limit=%d', conversationId, limit)
    const { conversation, dialog: storedDialog } = await this._resolveConversation(conversationId)
    const conversationMs = performance.now() - startedAt
    let upstreamMs = 0
    let ingestMs = 0
    let upstreamMessages = 0
    if (!isLocalOnlyConversation(conversation) && this._platform.capabilities.history && this._platform.getHistory) {
      const upstreamAt = performance.now()
      this._onTrace?.('history data profile stage=upstream-start conversation=%s', conversationId)
      const page = await this._platform.getHistory(this._session, { id: conversationId }, query)
      upstreamMs = performance.now() - upstreamAt
      upstreamMessages = page.messages.length
      const ingestAt = performance.now()
      const remaining: IMMessage[] = []
      const baseline = storedDialog?.lastMessage
      const canPublish = Boolean(
        this._publishRecovered && baseline && !query.cursor && !query.before && !query.after
        && !this._reconcileJobs.has(conversationId),
      )
      const existingIds = canPublish
        ? new Set(await this._store.readExistingPlatformMessageIds(
            this._session.platformSessionId, conversationId,
            page.messages.flatMap((m) => [m.id, ...(m.sourceIds ?? [])]),
          ))
        : new Set<string>()
      for (const message of page.messages.slice().sort(compareMessages)) {
        const exists = [message.id, ...(message.sourceIds ?? [])].some((id) => existingIds.has(id))
        if (!exists && canPublish && baseline && compareMessages(message, baseline) > 0) {
          await this._publishRecovered!({ type: 'message', delivery: 'recovery', conversation, message })
        } else {
          remaining.push(message)
        }
      }
      if (remaining.length) await this._store.ingestMany(this._session, conversation, remaining, { allocation: 'history' })
      ingestMs = performance.now() - ingestAt
    }
    let readMs = 0
    let messages: IMMessage[] = []
    if (readStored) {
      const readAt = performance.now()
      messages = await this._store.readHistory(this._session.platformSessionId, conversationId, { limit })
      readMs = performance.now() - readAt
    }
    this._onTrace?.(
      'history data profile conversation=%s limit=%d readStored=%s upstreamMessages=%d storedMessages=%d conversationMs=%d upstreamMs=%d ingestMs=%d readMs=%d totalMs=%d',
      conversationId, limit, readStored, upstreamMessages, messages.length,
      profileMs(conversationMs), profileMs(upstreamMs), profileMs(ingestMs),
      profileMs(readMs), profileMs(performance.now() - startedAt),
    )
    return messages
  }

  async backfillHistory(conversationId: string, query: IMHistoryQuery): Promise<HistoryBackfillPage> {
    if (!query.before && !query.beforeSequence) throw new Error('history backfill requires an anchor')
    if (!this._platform.capabilities.history || !this._platform.getHistory) return { fetched: 0, inserted: 0 }
    const { conversation } = await this._resolveConversation(conversationId)
    if (isLocalOnlyConversation(conversation)) return { fetched: 0, inserted: 0 }
    const page = await this._platform.getHistory(this._session, { id: conversationId }, query)
    const ordered = page.messages.slice().sort(compareMessages)
    const results = ordered.length
      ? await this._store.ingestMany(this._session, conversation, ordered, { allocation: 'history' })
      : []
    const oldest = ordered[0]
    return {
      fetched: ordered.length,
      inserted: results.filter((r) => r.created).length,
      ...(oldest ? { oldest: { id: oldest.id, timestamp: oldest.timestamp } } : {}),
      ...(page.coverage ? { coverage: page.coverage } : {}),
    }
  }

  async getMessage(conversationId: string, messageId: string): Promise<IMMessage | null> {
    if (!this._platform.getMessage) return null
    const { conversation } = await this._resolveConversation(conversationId)
    const message = await this._platform.getMessage(this._session, { id: conversationId }, messageId)
    if (!message) return null
    await this._store.ingest(this._session, conversation, message, { allocation: 'history' })
    return message
  }
}

const compareMessages = (a: { id: string, timestamp: number }, b: { id: string, timestamp: number }) =>
  a.timestamp - b.timestamp || a.id.localeCompare(b.id)

const isLaterMessage = (candidate?: IMMessage, current?: IMMessage) =>
  Boolean(candidate && (!current || candidate.timestamp > current.timestamp
    || (candidate.timestamp === current.timestamp && candidate.id >= current.id)))

const laterMessage = (a?: IMMessage, b?: IMMessage) => isLaterMessage(b, a) ? b : a

function messageUnchanged(upstream?: IMMessage, stored?: IMMessage): boolean {
  if (!upstream || !stored) return upstream === stored
  return upstream.id === stored.id && upstream.timestamp === stored.timestamp && upstream.senderId === stored.senderId
    && jsonEquals(upstream.content, stored.content) && jsonContains(stored.metadata ?? {}, upstream.metadata ?? {})
}

function dialogNeedsPersistence(upstream: IMDialog, stored?: IMDialog): boolean {
  if (!stored || upstream.unreadCount !== stored.unreadCount) return true
  const a = upstream.conversation
  const b = stored.conversation
  if (a.kind !== b.kind || a.title !== b.title || a.parentId !== b.parentId || a.spaceId !== b.spaceId
    || !jsonContains(b.metadata ?? {}, a.metadata ?? {})) return true
  return !messageUnchanged(upstream.lastMessage, stored.lastMessage)
}

function uniqueDialogs(dialogs: readonly IMDialog[]): IMDialog[] {
  const indexById = new Map<string, number>()
  const unique: IMDialog[] = []
  for (const dialog of dialogs) {
    const index = indexById.get(dialog.conversation.id)
    if (index === undefined) {
      indexById.set(dialog.conversation.id, unique.length)
      unique.push(dialog)
      continue
    }
    const prev = unique[index]!
    const selected = isLaterMessage(dialog.lastMessage, prev.lastMessage) ? dialog : prev
    unique[index] = {
      ...selected,
      lastMessage: laterMessage(prev.lastMessage, dialog.lastMessage),
      readInboxMaxMessage: laterMessage(prev.readInboxMaxMessage, dialog.readInboxMaxMessage),
      conversation: {
        ...prev.conversation,
        ...dialog.conversation,
        metadata: { ...prev.conversation.metadata, ...dialog.conversation.metadata },
      },
    }
  }
  return unique
}

const dialogRevision = (d: IMDialog) => JSON.stringify([
  d.conversation.kind, d.conversation.title, d.conversation.parentId, d.conversation.spaceId,
  d.conversation.metadata ?? null, d.unreadCount, d.lastMessage?.id ?? null, d.lastMessage?.timestamp ?? null,
  d.lastMessage?.senderId ?? null, d.lastMessage?.content ?? null, d.lastMessage?.metadata ?? null,
])
