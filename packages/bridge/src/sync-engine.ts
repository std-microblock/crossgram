import { createHash } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import type { BlockedPeerStore } from './blocked-peers.js'
import {
  encodeDialogFilterTitle, type DialogFolderStore, type OrderedDialogFilter, type StoredDialogFilter,
} from './dialog-folders.js'
import type { DraftStore } from './draft-store.js'
import type { MessageStore, ReadResult } from './message-store.js'
import { MUTE_FOREVER, type NotificationSettingsStore, type NotificationTarget } from './notification-settings.js'
import type { PlatformLookup } from './platform-service.js'
import type {
  IMConversation, IMConversationFolder, IMConversationKind, IMConversationState, IMDialog, IMDraft, IMEvent,
  IMMuteState, IMPlatform, JsonObject, PlatformSession,
} from './platform.js'
import { isLocalOnlyConversation } from './request-inbox.js'
import {
  isMutedAt, isPermanentMute, SYNC_FEATURES, type SyncFeature, type SyncPolicyResolver, type SyncPolicyScope,
} from './sync-policy.js'
import {
  SyncStateStore, type ConversationSyncBaseline, type ConversationSyncState, type SyncOutboxItem,
} from './sync-state-store.js'
import type { UpdateManager } from './update-manager.js'
import { BoundedMap, KeyedQueue, nextBackoffMs } from './util/async.js'
import { peerTlSeed, stableId } from './util/ids.js'
import { formatError, jsonEquals } from './util/json.js'

const BACKOFF_BASE_MS = 2_000
const BACKOFF_MAX_MS = 5 * 60_000
const MAX_OUTBOX_ATTEMPTS = 20
const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1_000
const ECHO_TTL_MS = 10_000
const DRAFT_DEBOUNCE_MS = 700
const MAX_TG_FILTER_TITLE_LENGTH = 12
const SELF_FOLDER_PEER = '\0self'

type ReadEvent = Extract<IMEvent, { type: 'read' }>

interface RecentEcho {
  value: unknown
  seq?: string
  revision?: number
  at: number
}

interface OutboxReadPayload extends JsonObject {
  messageId?: string
  markAll?: boolean
  seq?: string
}

interface OutboxStatePayload extends JsonObject {
  patch: JsonObject
}

interface OutboxFolderPayload extends JsonObject {
  op: 'upsert' | 'delete' | 'reorder'
  filterId?: number
  platformFolderId?: string
  title?: string
  memberIds?: string[]
  folderIds?: string[]
}

interface OutboxBlockPayload extends JsonObject {
  userId: string
  blocked: boolean
}

interface OutboxDraftPayload extends JsonObject {
  draft: JsonObject | null
  hash: string | null
}

interface OutboxPinOrderPayload extends JsonObject {
  orderedIds: string[]
  added: string[]
  removed: string[]
}

export interface SyncEngineOptions {
  database: Database
  platforms: PlatformLookup
  store: MessageStore
  syncStore?: SyncStateStore
  policy: SyncPolicyResolver
  notificationSettings: NotificationSettingsStore
  dialogFolders: DialogFolderStore
  blockedPeers: BlockedPeerStore
  drafts: DraftStore
  updates?: Pick<UpdateManager, 'publishAccountUpdates' | 'publishNotification' | 'publishDraft' | 'publishFolderPeers' | 'publishPeerBlocked' | 'publishMentionRead'>
  schedule?: (callback: () => void, delayMs: number) => () => void
  now?: () => number
  onConversationUpdated?: (platformSessionId: string, conversation: IMConversation) => void
  onFavoriteStickersChanged?: (session: PlatformSession, packId?: string) => void | Promise<void>
  getActiveSessions?: () => PlatformSession[]
  onTrace?: (format: string, ...args: unknown[]) => void
  onWarn?: (format: string, ...args: unknown[]) => void
  draftDebounceMs?: number
}

export interface FilteredDialogSnapshot {
  dialogs: IMDialog[]
  readEvents: ReadEvent[]
  statePatches: Array<{ conversation: IMConversation, patch: IMConversationState }>
}

export interface ApplyInboundReadOptions {
  isLocal?: boolean
}

export interface InboundReadOutcome {
  result?: ReadResult
  suppressed?: boolean
}

export function truncateFilterTitle(title: string, maxLength = MAX_TG_FILTER_TITLE_LENGTH): string {
  return [...title].slice(0, maxLength).join('')
}

export function isPermanentSyncError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { permanent?: unknown, status?: unknown, statusCode?: unknown, code?: unknown, message?: unknown }
  if (err.permanent === true) return true
  const status = typeof err.status === 'number' ? err.status : typeof err.statusCode === 'number' ? err.statusCode : undefined
  if (status !== undefined) {
    return status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 410 || status === 422
  }
  const message = typeof err.message === 'string' ? err.message : ''
  if (/\b(429|500|502|503|504)\b|timeout|timed out|econn|enotfound|eai_again|network/i.test(message)) return false
  return /\b(400|401|403|404|405|410|422)\b|not found|not supported|unsupported|forbidden|permission denied|invalid/i.test(message)
}

export function hashDraft(draft: IMDraft | null | undefined): string | null {
  if (!draft) return null
  return createHash('sha256')
    .update(JSON.stringify([draft.text, draft.replyToId ?? null, draft.replyToNativeSequence ?? null]))
    .digest('hex')
}

export function isSyncableManualFilter(
  platform: IMPlatform,
  filter: StoredDialogFilter,
  kindOf: (peerId: string) => IMConversationKind | undefined,
): boolean {
  if (filter.kind !== 'dialogFilter') return false
  if (filter.contacts || filter.nonContacts || filter.groups || filter.broadcasts || filter.bots
    || filter.excludeMuted || filter.excludeRead || filter.excludeArchived) return false
  if (filter.excludePeerIds.length > 0) return false
  const peers = [...new Set([...filter.pinnedPeerIds, ...filter.includePeerIds])]
  if (peers.includes(SELF_FOLDER_PEER)) return false
  const allowedKinds = platform.capabilities.sync?.folders?.memberKinds
  if (!allowedKinds?.length) return true
  return peers.every((peerId) => {
    const kind = kindOf(peerId)
    return kind !== undefined && allowedKinds.includes(kind)
  })
}

export class SyncEngine {
  readonly syncStore: SyncStateStore
  private readonly _queues = new KeyedQueue()
  private readonly _inFlight = new Set<string>()
  private readonly _recentEcho = new BoundedMap<string, RecentEcho>(4_096)
  private readonly _draftTimers = new Map<string, () => void>()
  private readonly _sessions = new Map<string, PlatformSession>()
  private readonly _now: () => number
  private readonly _draftDebounceMs: number
  private _cancelTimer?: () => void
  private _nextTimerAt?: number
  private _stopped = false

  constructor(private readonly _opts: SyncEngineOptions) {
    this.syncStore = _opts.syncStore ?? new SyncStateStore(_opts.database)
    this._now = _opts.now ?? (() => Date.now())
    this._draftDebounceMs = _opts.draftDebounceMs ?? DRAFT_DEBOUNCE_MS
  }

  get policy(): SyncPolicyResolver {
    return this._opts.policy
  }

  decision(session: PlatformSession, feature: SyncFeature, scope?: SyncPolicyScope) {
    return this._opts.policy.resolve(session, feature, scope)
  }

  canPull(session: PlatformSession, feature: SyncFeature, scope?: SyncPolicyScope): boolean {
    return this._opts.policy.resolve(session, feature, scope).pull
  }

  canPush(session: PlatformSession, feature: SyncFeature, scope?: SyncPolicyScope): boolean {
    return this._opts.policy.resolve(session, feature, scope).push
  }

  stop(): void {
    this._stopped = true
    this._cancelTimer?.()
    this._cancelTimer = undefined
    this._nextTimerAt = undefined
    for (const cancel of this._draftTimers.values()) cancel()
    this._draftTimers.clear()
  }

  async onSessionActivated(session: PlatformSession): Promise<void> {
    this._sessions.set(session.platformSessionId, session)
    const checkpoints = await this.syncStore.listCheckpoints(session.platformSessionId)
    for (const feature of SYNC_FEATURES) {
      const dec = this.decision(session, feature)
      if (!dec.pull && !dec.push && checkpoints.has(feature)) {
        await this.reconcilePolicyChange(session, feature, false)
      } else if (!dec.push) {
        await this.syncStore.clearOutboxForFeature(session.platformSessionId, feature)
      }
    }
    void this.flushSession(session).catch((error) => this._warn('outbox flush failed on activation session=%s error=%s', session.platformSessionId, formatError(error)))
  }

  onSessionDeactivated(platformSessionId: string): void {
    this._sessions.delete(platformSessionId)
    for (const [key, cancel] of this._draftTimers) {
      if (key.startsWith(`${platformSessionId}\0`)) {
        cancel()
        this._draftTimers.delete(key)
      }
    }
  }

  async reconcilePolicyChange(session: PlatformSession, feature: SyncFeature, enabled: boolean): Promise<void> {
    const sid = session.platformSessionId
    if (!enabled) {
      await this.syncStore.clearOutboxForFeature(sid, feature)
      await this.syncStore.clearCheckpoint(sid, feature)
      if (feature === 'drafts') {
        for (const [key, cancel] of this._draftTimers) {
          if (key.startsWith(`${sid}\0`)) {
            cancel()
            this._draftTimers.delete(key)
          }
        }
      }
      return
    }
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform) return
    if (feature === 'folders' && platform.capabilities.sync?.folders?.read && platform.getFolders) {
      const folders = await platform.getFolders(session)
      await this.applyInboundFoldersSnapshot(session, folders)
    } else if (feature === 'block' && platform.capabilities.sync?.block?.read && platform.getBlockedUsers) {
      const userIds = await platform.getBlockedUsers(session)
      await this.applyInboundBlocksSnapshot(session, userIds)
    } else if (feature === 'favoriteStickers') {
      await this._opts.onFavoriteStickersChanged?.(session)
      await this.syncStore.setCheckpoint(sid, 'favoriteStickers')
    }
  }

  async reconcileSessionSnapshots(session: PlatformSession): Promise<void> {
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform) return
    if (this.canPull(session, 'folders') && platform.capabilities.sync?.folders?.read && platform.getFolders) {
      try {
        await this.applyInboundFoldersSnapshot(session, await platform.getFolders(session))
      } catch (error) {
        this._warn('folder snapshot reconcile failed session=%s error=%s', session.platformSessionId, formatError(error))
      }
    }
    if (this.canPull(session, 'block') && platform.capabilities.sync?.block?.read && platform.getBlockedUsers) {
      try {
        await this.applyInboundBlocksSnapshot(session, await platform.getBlockedUsers(session))
      } catch (error) {
        this._warn('block snapshot reconcile failed session=%s error=%s', session.platformSessionId, formatError(error))
      }
    }
  }

  async getUnreadMentionHints(platformSessionId: string, conversationIds: readonly string[]): Promise<Map<string, number>> {
    const states = await this.syncStore.getStates(platformSessionId, conversationIds)
    const hints = new Map<string, number>()
    for (const [cid, state] of states) {
      if (state.unreadMentionHint !== null && state.unreadMentionHint > 0) hints.set(cid, state.unreadMentionHint)
    }
    return hints
  }

  async getUnreadMentionSeqs(platformSessionId: string, conversationId: string): Promise<string[]> {
    const state = await this.syncStore.getState(platformSessionId, conversationId)
    return state?.unreadMentionSeqs ?? []
  }

  async getConversationSyncState(platformSessionId: string, conversationId: string): Promise<ConversationSyncState | undefined> {
    return this.syncStore.getState(platformSessionId, conversationId)
  }

  async filterDialogSnapshot(
    session: PlatformSession,
    upstream: readonly IMDialog[],
    stored: readonly IMDialog[],
  ): Promise<FilteredDialogSnapshot> {
    const sid = session.platformSessionId
    const storedById = new Map(stored.map((d) => [d.conversation.id, d]))
    const ids = upstream.map((d) => d.conversation.id)
    const [syncStates, outboxRows, hasReadCheckpoint] = await Promise.all([
      this.syncStore.getStates(sid, ids),
      this.syncStore.listOutbox(sid, 'readState'),
      this.syncStore.hasCheckpoint(sid, 'readState'),
    ])
    const dirtyRead = new Set(outboxRows.map((r) => r.entityKey))
    const dialogs: IMDialog[] = []
    const readEvents: ReadEvent[] = []
    const statePatches: Array<{ conversation: IMConversation, patch: IMConversationState }> = []

    for (const dialog of upstream) {
      const cid = dialog.conversation.id
      const prev = storedById.get(cid)
      const localOnly = isLocalOnlyConversation(dialog.conversation)
      const pullRead = !localOnly && this.canPull(session, 'readState', { conversationId: cid, conversationKind: dialog.conversation.kind })
      const readKey = this._flightKey(sid, 'readState', cid)
      const isReadDirty = dirtyRead.has(cid) || this._inFlight.has(readKey)
      const syncState = syncStates.get(cid)

      if (localOnly || !pullRead || isReadDirty) {
        dialogs.push({
          ...dialog,
          unreadCount: prev ? prev.unreadCount : (pullRead ? dialog.unreadCount : 0),
          readInboxMaxMessage: prev?.readInboxMaxMessage,
        })
      } else {
        let nextUnread = dialog.unreadCount
        let nextBoundary = dialog.readInboxMaxMessage
        // `false -> true` 首次对齐：若本地已读边界晚于平台，保留本地已读（不复活旧红点）。
        if (!hasReadCheckpoint && prev && prev.unreadCount === 0 && dialog.unreadCount > 0) {
          const prevLast = prev.lastMessage
          const upLast = dialog.lastMessage
          if (prevLast && (!upLast || prevLast.id === upLast.id || prevLast.timestamp >= upLast.timestamp)) {
            nextUnread = 0
            nextBoundary = prev.readInboxMaxMessage ?? prevLast
          }
        }
        // 已记录更晚的 `pendingReadUpToSeq` 时，不让滞后快照恢复未读。
        if (syncState?.pendingReadUpToSeq && dialog.lastMessage?.nativeSequence !== undefined) {
          if (compareNumericSeq(String(dialog.lastMessage.nativeSequence), syncState.pendingReadUpToSeq) <= 0) {
            nextUnread = 0
            nextBoundary = dialog.lastMessage
          }
        }
        dialogs.push({
          ...dialog,
          unreadCount: nextUnread,
          readInboxMaxMessage: nextBoundary,
        })
        if (prev && nextUnread < prev.unreadCount) {
          const upTo = nextBoundary ?? (nextUnread === 0 ? (dialog.lastMessage ?? prev.lastMessage) : undefined)
          if (upTo || nextUnread === 0) {
            readEvents.push({
              type: 'read',
              conversationId: cid,
              upToMessageId: upTo?.id,
              unreadCount: nextUnread,
              clearMentions: nextUnread === 0,
              clearUnreadMark: nextUnread === 0,
            })
          }
        }
      }
      if (!localOnly && dialog.state) {
        statePatches.push({ conversation: dialog.conversation, patch: dialog.state })
      }
    }

    if (upstream.length && this.canPull(session, 'readState') && !hasReadCheckpoint) {
      await this.syncStore.setCheckpoint(sid, 'readState')
    }
    return { dialogs, readEvents, statePatches }
  }

  async applyDialogStates(
    session: PlatformSession,
    entries: readonly { conversation: IMConversation, patch: IMConversationState }[],
    options: { publish?: boolean, onlyPublishAfterBaseline?: boolean } = {},
  ): Promise<void> {
    for (const entry of entries) {
      await this.applyInboundConversationState(session, entry.conversation.id, entry.patch, entry.conversation, options)
    }
    const sid = session.platformSessionId
    if (entries.length) {
      for (const feature of ['mute', 'archive', 'pin', 'unreadMark', 'unreadMentions', 'drafts'] as const) {
        if (this.canPull(session, feature)) {
          await this.syncStore.setCheckpoint(sid, feature)
        }
      }
    }
  }

  async applyInboundRead(
    session: PlatformSession,
    event: ReadEvent,
    options: ApplyInboundReadOptions = {},
  ): Promise<InboundReadOutcome> {
    const sid = session.platformSessionId
    const cid = event.conversationId
    return this._queues.run(this._queueKey(sid, cid), async () => {
      const conv = await this._opts.store.getConversation(sid, cid)
      const localOnly = isLocalOnlyConversation(conv)
      const scope: SyncPolicyScope = { conversationId: cid, conversationKind: conv?.kind }

      if (!options.isLocal && !localOnly) {
        if (!this.canPull(session, 'readState', scope)) return { suppressed: true }
        if (await this._isDirty(sid, 'readState', cid)) return { suppressed: true }
      }

      const echo = !options.isLocal ? this._getEcho(sid, 'readState', cid) : undefined
      const isEcho = Boolean(echo && (
        (event.upToMessageId && echo.value === event.upToMessageId)
        || (event.nativeSequence && echo.seq && compareNumericSeq(event.nativeSequence, echo.seq) <= 0)
        || (event.unreadCount === 0 && echo.value === '__ALL__')
      ))

      const allowMentionPull = !localOnly && this.canPull(session, 'unreadMentions', scope)
      const clearMentions = options.isLocal
        ? Boolean(event.clearMentions)
        : Boolean(allowMentionPull && !isEcho && (event.clearMentions || event.unreadMentions?.count === 0))

      const allowUnreadMarkPull = !localOnly && this.canPull(session, 'unreadMark', scope)
      const clearUnreadMark = options.isLocal
        ? Boolean(event.clearUnreadMark)
        : Boolean(event.clearUnreadMark && allowUnreadMarkPull && !(await this._isDirty(sid, 'unreadMark', cid)))

      if (!options.isLocal && event.nativeSequence) {
        const latest = await this._opts.store.findLatestProjected(sid, cid)
        const latestSeq = latest?.parts[0]?.nativeSequence ?? latest?.source.nativeSequence
        if (latestSeq === undefined || compareNumericSeq(event.nativeSequence, String(latestSeq)) > 0) {
          await this.syncStore.patchState(sid, cid, (cur) => ({
            pendingReadUpToSeq: cur.pendingReadUpToSeq && compareNumericSeq(cur.pendingReadUpToSeq, event.nativeSequence!) > 0
              ? cur.pendingReadUpToSeq
              : event.nativeSequence!,
          }))
        }
      }

      const readRevision = await this.syncStore.bumpReadRevision(sid, cid)
      const result = await this._opts.store.markRead(session, cid, event.upToMessageId, {
        clearMentions,
        clearUnreadMark,
        unreadCount: options.isLocal ? event.unreadCount : event.unreadCount,
        nativeSequence: event.nativeSequence,
        markAll: event.unreadCount === 0 && !event.upToMessageId && !event.nativeSequence,
        readRevision,
      })

      if (!options.isLocal && allowMentionPull && event.unreadMentions !== undefined) {
        await this.syncStore.patchState(sid, cid, () => ({
          unreadMentionHint: event.unreadMentions!.count,
          unreadMentionSeqs: event.unreadMentions!.count === 0 ? null : (event.unreadMentions!.messageSequences ?? null),
        }))
      } else if (clearMentions) {
        await this.syncStore.patchState(sid, cid, () => ({
          unreadMentionHint: 0,
          unreadMentionSeqs: null,
        }))
      }

      if (!options.isLocal && (result || event.upToMessageId || event.nativeSequence)) {
        await this.syncStore.patchState(sid, cid, (cur) => ({
          baseline: {
            ...cur.baseline,
            ...(event.upToMessageId ? { readMsgId: event.upToMessageId } : {}),
            ...(event.nativeSequence ? { readSeq: event.nativeSequence } : {}),
          },
        }))
      }

      return { result }
    })
  }

  async onLocalMarkRead(
    session: PlatformSession,
    conversation: IMConversation,
    target: { messageId?: string, markAll?: boolean, seq?: string },
  ): Promise<void> {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.readState?.write || !platform.markRead) return
    if (!this.canPush(session, 'readState', { conversationId: cid, conversationKind: conversation.kind })) return
    this._recordEcho(sid, 'readState', cid, {
      value: target.markAll ? '__ALL__' : (target.messageId ?? '__ALL__'),
      seq: target.seq,
    })
    const payload: OutboxReadPayload = {
      ...(target.messageId ? { messageId: target.messageId } : {}),
      ...(target.markAll ? { markAll: true } : {}),
      ...(target.seq ? { seq: target.seq } : {}),
    }
    await this.syncStore.enqueueOutbox(sid, 'readState', cid, payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalClearUnreadMentions(session: PlatformSession, conversation: IMConversation): Promise<void> {
    const sid = session.platformSessionId
    const cid = conversation.id
    await this.syncStore.patchState(sid, cid, () => ({ unreadMentionHint: 0, unreadMentionSeqs: null }))
    if (isLocalOnlyConversation(conversation)) return
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.unreadMentions?.clear || !platform.clearUnreadMentions) return
    if (!this.canPush(session, 'unreadMentions', { conversationId: cid, conversationKind: conversation.kind })) return
    await this.syncStore.enqueueOutbox(sid, 'unreadMentions', cid, {}, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalUnreadMark(session: PlatformSession, conversation: IMConversation, unread: boolean): Promise<void> {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.unreadMark?.write || !platform.updateConversationState) return
    if (!this.canPush(session, 'unreadMark', { conversationId: cid, conversationKind: conversation.kind })) return
    await this.syncStore.patchState(sid, cid, (cur) => ({
      baseline: { ...cur.baseline, unreadMark: unread },
    }))
    this._recordEcho(sid, 'unreadMark', cid, { value: unread })
    const payload: OutboxStatePayload = { patch: { unreadMark: unread } }
    await this.syncStore.enqueueOutbox(sid, 'unreadMark', cid, payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalMuteUpdated(
    session: PlatformSession,
    conversation: IMConversation,
    muteUntil: number,
    options: { isTopic?: boolean } = {},
  ): Promise<void> {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const nowSec = this._nowSec()
    const muted = isMutedAt(muteUntil, nowSec)
    const permanent = !muted || isPermanentMute(muteUntil, nowSec)
    const platform = this._opts.platforms.get(session.platformId)
    const cap = platform?.capabilities.sync?.mute
    const couplesArchive = platform?.capabilities.sync?.archive?.couplesArchiveWithMute === true && conversation.kind === 'group'

    if (permanent) {
      await this.syncStore.patchState(sid, cid, (cur) => ({
        unarchivedMuted: muted,
        baseline: { ...cur.baseline, remoteShield: false },
      }))
    }

    if (!platform?.updateConversationState || !cap?.write) return
    if (!this._muteKindSupported(cap, conversation.kind, options.isTopic === true)) return
    if (!this.canPush(session, 'mute', { conversationId: cid, conversationKind: conversation.kind })) return
    if (!permanent && !cap.timed) {
      // 平台不支持限时静音：仅保留在 Telegram 本地，避免误写成永久免打扰。
      return
    }

    if (couplesArchive) {
      const folderState = await this._opts.dialogFolders.getPeerFolder(sid, cid)
      const isArchived = folderState?.folderId === 1
      const syncArchive = this.canPush(session, 'archive', { conversationId: cid, conversationKind: conversation.kind })
      if (isArchived && syncArchive) {
        // 归档优先于静音：QQ 保持群助手（2），取消归档时按 `unarchivedMuted` 恢复。
        return
      }
    }

    const muteState: IMMuteState = muted ? (permanent ? { muted: true } : { muted: true, until: muteUntil }) : { muted: false }
    await this.syncStore.patchState(sid, cid, (cur) => ({
      baseline: { ...cur.baseline, mute: muteState, remoteShield: false },
    }))
    this._recordEcho(sid, 'mute', cid, { value: muteState })
    const payload: OutboxStatePayload = { patch: { mute: muteState as unknown as JsonObject } }
    await this.syncStore.enqueueOutbox(sid, 'mute', cid, payload, nowSec)
    this._kickFlush(session)
  }

  /**
   * 本地归档/取消归档变更后的状态协调（含 QQ 群归档优先于静音的 `unarchivedMuted` 恢复）。
   * 返回因恢复静音而需要额外推送给客户端的 `updateNotifySettings`（如有）。
   */
  async onLocalArchiveUpdated(
    session: PlatformSession,
    conversation: IMConversation,
    archived: boolean,
    options: { wasPinnedInMain?: boolean, currentMuted?: boolean } = {},
  ): Promise<tl.RawUpdateNotifySettings | undefined> {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const platform = this._opts.platforms.get(session.platformId)
    const archiveCap = platform?.capabilities.sync?.archive
    const muteCap = platform?.capabilities.sync?.mute
    const couplesArchive = archiveCap?.couplesArchiveWithMute === true && conversation.kind === 'group'
    const scope: SyncPolicyScope = { conversationId: cid, conversationKind: conversation.kind }
    const pushArchive = Boolean(
      platform?.updateConversationState && archiveCap?.write
      && this._archiveKindSupported(archiveCap, conversation.kind)
      && this.canPush(session, 'archive', scope),
    )
    const pushMute = Boolean(
      platform?.updateConversationState && muteCap?.write
      && this._muteKindSupported(muteCap, conversation.kind, false)
      && this.canPush(session, 'mute', scope),
    )

    let notifyUpdate: tl.RawUpdateNotifySettings | undefined
    let restoreMute: IMMuteState | undefined

    if (couplesArchive) {
      const currentState = await this.syncStore.getState(sid, cid)
      if (archived) {
        await this.syncStore.patchState(sid, cid, (cur) => ({
          unarchivedMuted: options.currentMuted ?? cur.unarchivedMuted,
          ...(pushArchive ? { baseline: { ...cur.baseline, archived: true, remoteShield: false } } : {}),
        }))
      } else {
        // 原本就在群助手且未记录过未归档偏好时，默认恢复为接收不提醒（4）防刷屏。
        const targetMuted = currentState?.unarchivedMuted ?? true
        await this.syncStore.patchState(sid, cid, (cur) => ({
          unarchivedMuted: targetMuted,
          ...(pushArchive ? {
            baseline: {
              ...cur.baseline,
              archived: false,
              remoteShield: false,
              ...(pushMute ? { mute: { muted: targetMuted } } : {}),
            },
          } : {}),
        }))
        if (pushMute) {
          restoreMute = { muted: targetMuted }
          const nextMuteUntil = targetMuted ? MUTE_FOREVER : 0
          const res = await this._opts.notificationSettings.setMuteUntil(sid, { type: 'peer', peerId: cid }, nextMuteUntil)
          if (res.changed) {
            const peer = await this._peerFor(session, conversation)
            if (peer) {
              notifyUpdate = {
                _: 'updateNotifySettings',
                peer: { _: 'notifyPeer', peer },
                notifySettings: await this._effectivePeerNotify(sid, conversation, res.settings),
              }
            }
          }
          // 清除可能残留的 mute outbox，由本次合并的 archive+mute 一次性下发。
          await this.syncStore.removeOutbox(sid, 'mute', cid)
        }
      }
    } else if (pushArchive) {
      await this.syncStore.patchState(sid, cid, (cur) => ({
        baseline: { ...cur.baseline, archived },
      }))
    }

    if (pushArchive) {
      this._recordEcho(sid, 'archive', cid, { value: archived })
      if (restoreMute) this._recordEcho(sid, 'mute', cid, { value: restoreMute })
      const payload: OutboxStatePayload = {
        patch: {
          archived,
          ...(restoreMute ? { mute: restoreMute as unknown as JsonObject } : {}),
        },
      }
      await this.syncStore.enqueueOutbox(sid, 'archive', cid, payload, this._nowSec())
      this._kickFlush(session)
    }

    if (options.wasPinnedInMain) {
      await this.onLocalPinUpdated(session, conversation, false)
    }
    return notifyUpdate
  }

  async onLocalPinUpdated(session: PlatformSession, conversation: IMConversation, pinned: boolean): Promise<void> {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.pin?.write || !platform.updateConversationState) return
    if (!this.canPush(session, 'pin', { conversationId: cid, conversationKind: conversation.kind })) return
    this._recordEcho(sid, 'pin', cid, { value: pinned })
    await this.syncStore.patchState(sid, cid, (cur) => ({
      baseline: { ...cur.baseline, pinned },
    }))
    const payload: OutboxStatePayload = { patch: { pinned } }
    await this.syncStore.enqueueOutbox(sid, 'pin', cid, payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalPinsReordered(
    session: PlatformSession,
    previous: readonly string[],
    next: readonly string[],
  ): Promise<void> {
    const sid = session.platformSessionId
    const platform = this._opts.platforms.get(session.platformId)
    const cap = platform?.capabilities.sync?.pin
    if (!platform?.updateConversationState || !cap?.write) return
    if (!this.canPush(session, 'pin', { folderId: 0 })) return
    const prevSet = new Set(previous)
    const nextSet = new Set(next)
    const added = next.filter((id) => !prevSet.has(id))
    const removed = previous.filter((id) => !nextSet.has(id))
    if (!cap.ordered && !added.length && !removed.length) return
    const payload: OutboxPinOrderPayload = { orderedIds: [...next], added, removed }
    await this.syncStore.enqueueOutbox(sid, 'pin', 'order:0', payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalFolderUpserted(
    session: PlatformSession,
    filterId: number,
    input: { platformFolderId?: string, title: string, memberIds: readonly string[], prevEntry?: OrderedDialogFilter },
  ): Promise<void> {
    const sid = session.platformSessionId
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.folders?.write || !platform.upsertFolder) return
    if (!this.canPush(session, 'folders', { folderId: filterId })) return
    if (input.prevEntry?.readOnly) return
    const originalTitle = input.prevEntry?.platformFolderTitle
    const title = originalTitle && input.title === truncateFilterTitle(originalTitle) ? originalTitle : input.title
    const memberIds = [...new Set(input.memberIds)].sort()
    const prevTitle = input.prevEntry?.lastSyncedTitle
    const prevMembers = input.prevEntry?.lastSyncedPeerIds ? [...new Set(input.prevEntry.lastSyncedPeerIds)].sort() : undefined
    if (input.platformFolderId && prevTitle === title && prevMembers && jsonEquals(prevMembers, memberIds)) return
    const payload: OutboxFolderPayload = {
      op: 'upsert',
      filterId,
      ...(input.platformFolderId ? { platformFolderId: input.platformFolderId } : {}),
      title,
      memberIds: [...new Set(input.memberIds)],
    }
    await this.syncStore.enqueueOutbox(sid, 'folders', `filter:${filterId}`, payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalFolderDeleted(session: PlatformSession, filterId: number, platformFolderId: string): Promise<void> {
    const sid = session.platformSessionId
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.folders?.write || !platform.deleteFolder) return
    if (!this.canPush(session, 'folders', { folderId: filterId })) return
    const payload: OutboxFolderPayload = { op: 'delete', filterId, platformFolderId }
    await this.syncStore.enqueueOutbox(sid, 'folders', `filter:${filterId}`, payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalFoldersReordered(session: PlatformSession, platformFolderIds: readonly string[]): Promise<void> {
    const sid = session.platformSessionId
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.folders?.write || !platform.reorderFolders) return
    if (!this.canPush(session, 'folders')) return
    if (!platformFolderIds.length) return
    const payload: OutboxFolderPayload = { op: 'reorder', folderIds: [...platformFolderIds] }
    await this.syncStore.enqueueOutbox(sid, 'folders', 'order', payload, this._nowSec())
    this._kickFlush(session)
  }

  async onLocalBlockUpdated(session: PlatformSession, userId: string, blocked: boolean): Promise<void> {
    const sid = session.platformSessionId
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.block?.write || !platform.blockUser) return
    if (!this.canPush(session, 'block')) return
    this._recordEcho(sid, 'block', `user:${userId}`, { value: blocked })
    const payload: OutboxBlockPayload = { userId, blocked }
    await this.syncStore.enqueueOutbox(sid, 'block', `user:${userId}`, payload, this._nowSec())
    this._kickFlush(session)
  }

  onLocalDraftUpdated(session: PlatformSession, conversation: IMConversation, draft: IMDraft | null, immediate = false): void {
    if (isLocalOnlyConversation(conversation)) return
    const sid = session.platformSessionId
    const cid = conversation.id
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform?.capabilities.sync?.drafts?.write || !platform.setDraft) return
    if (!this.canPush(session, 'drafts', { conversationId: cid, conversationKind: conversation.kind })) return
    const timerKey = `${sid}\0${cid}`
    this._draftTimers.get(timerKey)?.()
    this._draftTimers.delete(timerKey)
    const enqueue = async () => {
      const hash = hashDraft(draft)
      this._recordEcho(sid, 'drafts', cid, { value: hash })
      await this.syncStore.patchState(sid, cid, (cur) => ({
        baseline: { ...cur.baseline, draftHash: hash },
      }))
      const payload: OutboxDraftPayload = { draft: draft as unknown as JsonObject | null, hash }
      await this.syncStore.enqueueOutbox(sid, 'drafts', cid, payload, this._nowSec())
      await this.flushSession(session)
    }
    if (immediate || !this._opts.schedule || this._draftDebounceMs <= 0) {
      void enqueue().catch((error) => this._warn('draft enqueue failed session=%s conversation=%s error=%s', sid, cid, formatError(error)))
      return
    }
    const cancel = this._opts.schedule(() => {
      this._draftTimers.delete(timerKey)
      void enqueue().catch((error) => this._warn('draft enqueue failed session=%s conversation=%s error=%s', sid, cid, formatError(error)))
    }, this._draftDebounceMs)
    this._draftTimers.set(timerKey, cancel)
  }

  async applyInboundConversationState(
    session: PlatformSession,
    conversationId: string,
    patch: IMConversationState,
    incomingConversation?: IMConversation,
    options: { publish?: boolean, onlyPublishAfterBaseline?: boolean } = {},
  ): Promise<void> {
    const sid = session.platformSessionId
    const publish = options.publish ?? true
    const onlyAfterBaseline = options.onlyPublishAfterBaseline === true
    return this._queues.run(this._queueKey(sid, conversationId), async () => {
      let conv = incomingConversation ?? await this._opts.store.getConversation(sid, conversationId)
      if (incomingConversation) {
        await this._opts.store.upsertConversation(session, incomingConversation)
        this._opts.onConversationUpdated?.(sid, incomingConversation)
        conv = incomingConversation
      }
      if (!conv || isLocalOnlyConversation(conv)) return
      const platform = this._opts.platforms.get(session.platformId)
      const isTopic = conv.kind === 'channel' && Boolean(conv.parentId)
      const scope: SyncPolicyScope = { conversationId, conversationKind: conv.kind }
      const syncState = await this.syncStore.getState(sid, conversationId)
      const baseline: ConversationSyncBaseline = { ...(syncState?.baseline ?? {}) }
      let baselineChanged = false
      let nextUnarchivedMuted = syncState?.unarchivedMuted
      let nextMentionHint = syncState?.unreadMentionHint
      let nextMentionSeqs = syncState?.unreadMentionSeqs
      let stateChanged = false

      const couplesArchive = platform?.capabilities.sync?.archive?.couplesArchiveWithMute === true && conv.kind === 'group'
      const accountUpdates: tl.TypeUpdate[] = []
      const notifyUpdates: tl.RawUpdateNotifySettings[] = []
      let folderPeerChange: { peerId: string, folderId: 0 | 1 } | undefined
      let remoteUnarchived = false
      const prevArchivedForUnarchive = baseline.archived

      if (patch.remoteShield !== undefined && baseline.remoteShield !== patch.remoteShield) {
        baseline.remoteShield = patch.remoteShield
        baselineChanged = true
      }

      // 1. Archive
      if (patch.archived !== undefined && !isTopic && this.canPull(session, 'archive', scope)) {
        const dirty = await this._isDirty(sid, 'archive', conversationId)
        if (!dirty) {
          const prevPeer = await this._opts.dialogFolders.getPeerFolder(sid, conversationId)
          const currentArchived = prevPeer?.folderId === 1
          const baseArchived = baseline.archived
          const remoteChanged = baseArchived === undefined || baseArchived !== patch.archived
          if (remoteChanged) {
            if (couplesArchive && prevArchivedForUnarchive === true && patch.archived === false) {
              remoteUnarchived = true
            }
            baseline.archived = patch.archived
            baselineChanged = true
            if (currentArchived !== patch.archived || !prevPeer?.folderExplicit) {
              const targetFolder: 0 | 1 = patch.archived ? 1 : 0
              const changed = await this._opts.dialogFolders.setPeerFolders(sid, [{ peerId: conversationId, folderId: targetFolder }], { explicit: true })
              if (changed.has(conversationId)) {
                if (!onlyAfterBaseline || baseArchived !== undefined) {
                  folderPeerChange = { peerId: conversationId, folderId: targetFolder }
                }
                if (prevPeer?.pinnedOrder != null && prevPeer.folderId === 0 && (!onlyAfterBaseline || baseArchived !== undefined)) {
                  const peer = await this._peerFor(session, conv)
                  if (peer) accountUpdates.push({ _: 'updateDialogPinned', pinned: false, peer: { _: 'dialogPeer', peer } })
                }
              }
            }
          }
        }
      }

      // 2. Mute
      if (patch.mute !== undefined && this.canPull(session, 'mute', scope)) {
        const dirty = await this._isDirty(sid, 'mute', conversationId)
          || (couplesArchive && await this._isDirty(sid, 'archive', conversationId))
        if (!dirty) {
          const baseMute = baseline.mute
          const remoteChanged = baseMute === undefined || !muteEqual(baseMute, patch.mute) || remoteUnarchived
          const folderState = await this._opts.dialogFolders.getPeerFolder(sid, conversationId)
          const isArchived = folderState?.folderId === 1
          const syncArchive = this.canPull(session, 'archive', scope)
          if (remoteChanged) {
            baseline.mute = { ...patch.mute }
            baselineChanged = true
            // QQ 群在未归档状态下更新 `unarchivedMuted`；进入群助手时不覆盖历史未归档偏好。
            if (couplesArchive && !(patch.archived === true || (isArchived && syncArchive))) {
              if (nextUnarchivedMuted !== patch.mute.muted) {
                nextUnarchivedMuted = patch.mute.muted
                stateChanged = true
              }
            }
            const nextMuteUntil = patch.mute.muted ? (patch.mute.until ?? MUTE_FOREVER) : 0
            const target = await this._notifyTarget(sid, conv, isTopic)
            if (target) {
              const existing = await this._opts.notificationSettings.get(sid, target)
              const nowSec = this._nowSec()
              const keepLocalTimed = !platform?.capabilities.sync?.mute?.timed
                && existing.muteUntil !== undefined
                && isMutedAt(existing.muteUntil, nowSec)
                && !isPermanentMute(existing.muteUntil, nowSec)
              if (!keepLocalTimed) {
                const res = await this._opts.notificationSettings.setMuteUntil(sid, target, nextMuteUntil)
                if (res.changed && (!onlyAfterBaseline || baseMute !== undefined)) {
                  const nPeer = await this._notifyPeer(session, conv, isTopic)
                  if (nPeer) {
                    notifyUpdates.push({
                      _: 'updateNotifySettings',
                      peer: nPeer,
                      notifySettings: target.type === 'peer'
                        ? await this._effectivePeerNotify(sid, conv, res.settings)
                        : res.settings,
                    })
                  }
                }
              }
            }
          }
        }
      }

      // 3. Pin (main folder only)
      if (patch.pinned !== undefined && !isTopic && this.canPull(session, 'pin', scope)) {
        const dirty = await this._isDirty(sid, 'pin', conversationId) || await this._isDirty(sid, 'pin', 'order:0')
        if (!dirty) {
          const prevPeer = await this._opts.dialogFolders.getPeerFolder(sid, conversationId)
          if ((prevPeer?.folderId ?? 0) === 0) {
            const basePinned = baseline.pinned
            const remoteChanged = basePinned === undefined || basePinned !== patch.pinned
            if (remoteChanged) {
              baseline.pinned = patch.pinned
              baselineChanged = true
              const explicitOrder = patch.pinned
                ? (patch.pinOrder !== undefined ? Math.round(patch.pinOrder * 1_000_000) : (patch.pinnedAt !== undefined ? -Math.trunc(patch.pinnedAt) : undefined))
                : undefined
              const changed = await this._opts.dialogFolders.setPeerPinned(sid, conversationId, patch.pinned, explicitOrder)
              if (changed && (!onlyAfterBaseline || basePinned !== undefined)) {
                const peer = await this._peerFor(session, conv)
                if (peer) {
                  accountUpdates.push({
                    _: 'updateDialogPinned',
                    pinned: patch.pinned || undefined,
                    peer: { _: 'dialogPeer', peer },
                  })
                }
              }
            }
          }
        }
      }

      // 4. UnreadMark
      if (patch.unreadMark !== undefined && !isTopic && this.canPull(session, 'unreadMark', scope)) {
        const dirty = await this._isDirty(sid, 'unreadMark', conversationId)
          || await this._isDirty(sid, 'readState', conversationId)
        if (!dirty) {
          const baseMark = baseline.unreadMark
          const remoteChanged = baseMark === undefined || baseMark !== patch.unreadMark
          if (remoteChanged) {
            baseline.unreadMark = patch.unreadMark
            baselineChanged = true
            const changed = await this._opts.store.setUnreadMark(sid, conversationId, patch.unreadMark)
            if (changed && (!onlyAfterBaseline || baseMark !== undefined)) {
              const peer = await this._peerFor(session, conv)
              if (peer) {
                accountUpdates.push({
                  _: 'updateDialogUnreadMark',
                  unread: patch.unreadMark || undefined,
                  peer: { _: 'dialogPeer', peer },
                })
              }
            }
          }
        }
      }

      // 5. UnreadMentions
      if (patch.unreadMentions !== undefined && this.canPull(session, 'unreadMentions', scope)) {
        const dirty = await this._isDirty(sid, 'unreadMentions', conversationId)
        if (!dirty) {
          const nextCount = Math.max(0, Math.trunc(patch.unreadMentions.count))
          const nextSeqs = nextCount === 0 ? null : (patch.unreadMentions.messageSequences ?? nextMentionSeqs ?? null)
          if (nextMentionHint !== nextCount || !jsonEquals(nextMentionSeqs, nextSeqs)) {
            nextMentionHint = nextCount
            nextMentionSeqs = nextSeqs
            stateChanged = true
          }
          if (nextCount === 0) {
            const cleared = await this._opts.store.markMentionsRead(sid, conversationId)
            if (cleared.length && publish && this._opts.updates) {
              const parent = conv.parentId ? (await this._opts.store.getConversation(sid, conv.parentId) ?? conv) : conv
              const topicId = isTopic ? await this._opts.store.getOldestTlMessageId(sid, conversationId) : undefined
              await this._opts.updates.publishMentionRead(session, parent, cleared, topicId)
            }
          }
        }
      }

      // 6. Draft
      if (patch.draft !== undefined && !isTopic && this.canPull(session, 'drafts', scope)) {
        const dirty = await this._isDirty(sid, 'drafts', conversationId)
        if (!dirty) {
          const incomingHash = hashDraft(patch.draft)
          const remoteChanged = baseline.draftHash === undefined ? incomingHash !== null : baseline.draftHash !== incomingHash
          if (remoteChanged) {
            const existing = await this._opts.drafts.get(sid, conversationId, 0)
            const existingIsRich = Boolean(existing?.draft.media || existing?.draft.richMessage)
            const incomingDate = patch.draft?.date ?? this._nowSec()
            if (!existingIsRich || (existing && incomingDate > existing.draft.date)) {
              baseline.draftHash = incomingHash
              baselineChanged = true
              const peer = await this._peerFor(session, conv)
              if (patch.draft === null) {
                if (existing) {
                  await this._opts.drafts.remove(sid, conversationId, 0)
                  if (peer) {
                    accountUpdates.push({
                      _: 'updateDraftMessage',
                      peer,
                      draft: { _: 'draftMessageEmpty', date: incomingDate },
                    })
                  }
                }
              } else {
                const replyTo = await this._resolveInboundDraftReplyTo(sid, conversationId, patch.draft)
                const nextDraft: tl.RawDraftMessage = {
                  _: 'draftMessage',
                  message: patch.draft.text,
                  date: incomingDate,
                  ...(replyTo ? { replyTo } : {}),
                }
                const sameAsExisting = existing
                  && existing.draft.message === nextDraft.message
                  && jsonEquals(existing.draft.replyTo ?? null, nextDraft.replyTo ?? null)
                if (!sameAsExisting) {
                  await this._opts.drafts.save(sid, conversationId, 0, nextDraft)
                  if (peer) {
                    accountUpdates.push({ _: 'updateDraftMessage', peer, draft: nextDraft })
                  }
                }
              }
            }
          }
        }
      }

      if (baselineChanged || stateChanged) {
        await this.syncStore.patchState(sid, conversationId, () => ({
          baseline,
          ...(nextUnarchivedMuted !== undefined ? { unarchivedMuted: nextUnarchivedMuted } : {}),
          ...(nextMentionHint !== undefined ? { unreadMentionHint: nextMentionHint } : {}),
          ...(nextMentionSeqs !== undefined ? { unreadMentionSeqs: nextMentionSeqs } : {}),
        }))
      }

      if (publish && this._opts.updates) {
        if (folderPeerChange) {
          const peer = await this._peerFor(session, conv)
          if (peer) {
            await this._opts.updates.publishFolderPeers(session, [
              { _: 'folderPeer', peer, folderId: folderPeerChange.folderId },
            ], 1)
          }
        }
        if (notifyUpdates.length) await this._opts.updates.publishNotification(session, notifyUpdates)
        if (accountUpdates.length) await this._opts.updates.publishAccountUpdates(session, accountUpdates)
      }
    })
  }

  async applyInboundFoldersSnapshot(
    session: PlatformSession,
    folders: readonly IMConversationFolder[],
    options: { publish?: boolean } = {},
  ): Promise<boolean> {
    const sid = session.platformSessionId
    if (!this.canPull(session, 'folders')) return false
    return this._queues.run(this._queueKey(sid, 'folders'), async () => {
      const platform = this._opts.platforms.get(session.platformId)
      const memberKinds = platform?.capabilities.sync?.folders?.memberKinds
      const existing = await this._opts.dialogFolders.listFilters(sid)
      const boundByPlatformId = new Map<string, OrderedDialogFilter>()
      const usedIds = new Set<number>([0, 1])
      for (const entry of existing) {
        usedIds.add(entry.filterId)
        if (entry.platformFolderId) boundByPlatformId.set(entry.platformFolderId, entry)
      }

      // 预持久化引用的直聊用户，避免 `inputPeerFor` 在读取 `getDialogFilters` 时报错。
      const allMemberIds = [...new Set(folders.flatMap((f) => f.memberIds))]
      if (allMemberIds.length) {
        const knownConvs = new Map((await this._opts.store.listConversations(sid)).map((c) => [c.id, c]))
        const directIds = allMemberIds.filter((id) => {
          const conv = knownConvs.get(id)
          return conv ? conv.kind === 'direct' : (!memberKinds || memberKinds.includes('direct'))
        })
        if (directIds.length) {
          const storedUsers = new Set((await this._opts.store.readUsers(session.platformId, directIds)).map((u) => u.platformUserId))
          const missing = directIds.filter((id) => !storedUsers.has(id))
          if (missing.length) {
            await this._opts.store.upsertUsers(session, missing.map((id) => ({
              id,
              firstName: knownConvs.get(id)?.title ?? id,
            })))
          }
        }
      }

      const incomingIds = new Set<string>()
      let changed = false
      const sorted = [...folders].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
      const dirtyRows = await this.syncStore.listOutbox(sid, 'folders')
      const dirtyKeys = new Set(dirtyRows.map((r) => r.entityKey))

      const allocateFilterId = (): number | undefined => {
        for (let id = 2; id <= 255; id++) {
          if (!usedIds.has(id)) {
            usedIds.add(id)
            return id
          }
        }
        return undefined
      }

      for (const folder of sorted) {
        incomingIds.add(folder.id)
        const current = boundByPlatformId.get(folder.id)
        const memberList = [...new Set(folder.memberIds)]
        if (current?.filter) {
          const dirtyKey = `filter:${current.filterId}`
          if (dirtyKeys.has(dirtyKey) || this._inFlight.has(this._flightKey(sid, 'folders', dirtyKey))) continue
          const prevTitle = current.platformFolderTitle
          const prevMembers = current.lastSyncedPeerIds ?? []
          const metaChanged = prevTitle !== folder.title
            || !jsonEquals([...prevMembers].sort(), [...memberList].sort())
            || Boolean(current.readOnly) !== Boolean(folder.readOnly)
            || Boolean(current.system) !== Boolean(folder.system)
          if (!metaChanged) continue
          const nextFilter: StoredDialogFilter = {
            ...current.filter,
            title: encodeDialogFilterTitle({ _: 'textWithEntities', text: folder.title, entities: [] }),
            includePeerIds: memberList,
            pinnedPeerIds: current.filter.pinnedPeerIds.filter((id) => memberList.includes(id)),
          }
          await this._opts.dialogFolders.putFilter(sid, current.filterId, nextFilter, {
            platformFolderId: folder.id,
            platformFolderTitle: folder.title,
            readOnly: Boolean(folder.readOnly),
            system: Boolean(folder.system),
            lastSyncedTitle: folder.title,
            lastSyncedPeerIds: memberList,
          })
          changed = true
        } else {
          const filterId = allocateFilterId()
          if (filterId === undefined) {
            this._warn('no available Telegram dialog filter IDs (2..255) for platform folder %s', folder.id)
            continue
          }
          const nextFilter: StoredDialogFilter = {
            kind: 'dialogFilter',
            title: encodeDialogFilterTitle({ _: 'textWithEntities', text: folder.title, entities: [] }),
            pinnedPeerIds: [],
            includePeerIds: memberList,
            excludePeerIds: [],
          }
          await this._opts.dialogFolders.putFilter(sid, filterId, nextFilter, {
            platformFolderId: folder.id,
            platformFolderTitle: folder.title,
            readOnly: Boolean(folder.readOnly),
            system: Boolean(folder.system),
            lastSyncedTitle: folder.title,
            lastSyncedPeerIds: memberList,
          })
          changed = true
        }
      }

      for (const [platformFolderId, entry] of boundByPlatformId) {
        if (incomingIds.has(platformFolderId)) continue
        const dirtyKey = `filter:${entry.filterId}`
        if (dirtyKeys.has(dirtyKey) || this._inFlight.has(this._flightKey(sid, 'folders', dirtyKey))) continue
        await this._opts.dialogFolders.removeFilter(sid, entry.filterId)
        changed = true
      }

      await this.syncStore.setCheckpoint(sid, 'folders')
      if (changed && (options.publish ?? true) && this._opts.updates) {
        await this._opts.updates.publishAccountUpdates(session, [{ _: 'updateDialogFilters' }])
      }
      return changed
    })
  }

  async applyInboundBlock(
    session: PlatformSession,
    userId: string,
    blocked: boolean,
    options: { publish?: boolean } = {},
  ): Promise<boolean> {
    const sid = session.platformSessionId
    if (!this.canPull(session, 'block')) return false
    return this._queues.run(this._queueKey(sid, `user:${userId}`), async () => {
      if (await this._isDirty(sid, 'block', `user:${userId}`)) return false
      const change = blocked
        ? await this._opts.blockedPeers.block(sid, userId, 'platform')
        : await this._opts.blockedPeers.unblock(sid, userId)
      if (!change.changed) return false
      if ((options.publish ?? true) && this._opts.updates) {
        const userRow = await this._opts.store.getUser(session.platformId, userId)
          ?? await this._opts.store.upsertUser(session, { id: userId, firstName: userId })
        await this._opts.updates.publishPeerBlocked(session, userRow.id, blocked, change.row?.blockedAt ?? new Date())
      }
      return true
    })
  }

  async applyInboundBlocksSnapshot(
    session: PlatformSession,
    userIds: readonly string[],
    options: { publish?: boolean } = {},
  ): Promise<void> {
    const sid = session.platformSessionId
    if (!this.canPull(session, 'block')) return
    await this._queues.run(this._queueKey(sid, 'blocks'), async () => {
      const hasCheckpoint = await this.syncStore.hasCheckpoint(sid, 'block')
      const remoteSet = new Set(userIds)
      const existing = await this._opts.blockedPeers.list(sid)
      const existingById = new Map(existing.map((r) => [r.platformUserId, r]))
      const dirtyRows = await this.syncStore.listOutbox(sid, 'block')
      const dirtyUsers = new Set(dirtyRows.map((r) => r.entityKey))

      for (const userId of remoteSet) {
        if (dirtyUsers.has(`user:${userId}`) || this._inFlight.has(this._flightKey(sid, 'block', `user:${userId}`))) continue
        const change = await this._opts.blockedPeers.block(sid, userId, 'platform')
        if (change.changed && (options.publish ?? true) && this._opts.updates) {
          const userRow = await this._opts.store.getUser(session.platformId, userId)
            ?? await this._opts.store.upsertUser(session, { id: userId, firstName: userId })
          await this._opts.updates.publishPeerBlocked(session, userRow.id, true, change.row?.blockedAt ?? new Date())
        }
      }

      for (const [userId, row] of existingById) {
        if (remoteSet.has(userId)) continue
        if (dirtyUsers.has(`user:${userId}`) || this._inFlight.has(this._flightKey(sid, 'block', `user:${userId}`))) continue
        // `false -> true` 首次对齐取并集：保留仅存在于 TG 本地的拉黑记录。
        if (!hasCheckpoint && row.source === 'local') continue
        const change = await this._opts.blockedPeers.unblock(sid, userId)
        if (change.changed && (options.publish ?? true) && this._opts.updates) {
          const userRow = await this._opts.store.getUser(session.platformId, userId)
          if (userRow) await this._opts.updates.publishPeerBlocked(session, userRow.id, false, new Date())
        }
      }

      await this.syncStore.setCheckpoint(sid, 'block')
    })
  }

  async applyInboundFavoriteStickersChanged(session: PlatformSession, packId?: string): Promise<void> {
    if (!this.canPull(session, 'favoriteStickers')) return
    await this._opts.onFavoriteStickersChanged?.(session, packId)
  }

  async flushSession(session: PlatformSession): Promise<void> {
    if (this._stopped) return
    const sid = session.platformSessionId
    this._sessions.set(sid, session)
    const platform = this._opts.platforms.get(session.platformId)
    if (!platform) return
    const due = await this.syncStore.listDueOutbox(sid, this._nowSec())
    for (const item of due) {
      await this._queues.run(this._queueKey(sid, this._outboxQueueEntity(item)), async () => {
        const latest = await this.syncStore.getOutbox(sid, item.feature, item.entityKey)
        if (!latest || latest.nextAttemptAt > this._nowSec()) return
        if (!this.canPush(session, latest.feature)) {
          await this.syncStore.completeOutbox(latest.id, latest.revision)
          return
        }
        const fKey = this._flightKey(sid, latest.feature, latest.entityKey)
        this._inFlight.add(fKey)
        try {
          await this._executeOutboxItem(session, platform, latest)
          await this.syncStore.completeOutbox(latest.id, latest.revision)
        } catch (error) {
          const permanent = isPermanentSyncError(error) || latest.attempts + 1 >= MAX_OUTBOX_ATTEMPTS
          const message = formatError(error)
          if (permanent) {
            this._warn(
              'sync outbox dropped (permanent) session=%s feature=%s entity=%s attempts=%d error=%s',
              sid, latest.feature, latest.entityKey, latest.attempts + 1, message,
            )
            await this.syncStore.completeOutbox(latest.id, latest.revision)
          } else {
            const delayMs = nextBackoffMs(latest.attempts + 1, BACKOFF_BASE_MS, BACKOFF_MAX_MS)
            const nextAt = this._nowSec() + Math.ceil(delayMs / 1000)
            this._opts.onTrace?.(
              'sync outbox retry scheduled session=%s feature=%s entity=%s attempt=%d delayMs=%d error=%s',
              sid, latest.feature, latest.entityKey, latest.attempts + 1, delayMs, message,
            )
            await this.syncStore.failOutbox(latest.id, latest.revision, nextAt, message)
          }
        } finally {
          this._inFlight.delete(fKey)
        }
      })
    }
    await this._reschedule()
  }

  async flushAllDue(): Promise<void> {
    if (this._stopped) return
    const sessions = this._opts.getActiveSessions?.() ?? [...this._sessions.values()]
    for (const session of sessions) {
      await this.flushSession(session).catch((error) =>
        this._warn('sync outbox flush failed session=%s error=%s', session.platformSessionId, formatError(error)),
      )
    }
    await this._reschedule()
  }

  private async _executeOutboxItem(session: PlatformSession, platform: IMPlatform, item: SyncOutboxItem): Promise<void> {
    const sid = session.platformSessionId
    switch (item.feature) {
      case 'readState': {
        if (!platform.capabilities.sync?.readState?.write || !platform.markRead) return
        const payload = item.payload as OutboxReadPayload
        const result = await platform.markRead(session, {
          conversationId: item.entityKey,
          ...(payload.messageId ? { messageId: payload.messageId } : {}),
          ...(payload.markAll ? { markAll: true } : {}),
        })
        const readMessageId = result ? result.readMessageId : undefined
        this._recordEcho(sid, 'readState', item.entityKey, {
          value: readMessageId ?? (payload.markAll ? '__ALL__' : payload.messageId ?? '__ALL__'),
          seq: payload.seq,
          revision: item.revision,
        })
        if (result && result.unreadCount !== undefined) {
          await this._opts.store.setConversationUnreadCount(sid, item.entityKey, result.unreadCount)
        }
        return
      }
      case 'unreadMentions': {
        if (!platform.capabilities.sync?.unreadMentions?.clear || !platform.clearUnreadMentions) return
        await platform.clearUnreadMentions(session, item.entityKey)
        return
      }
      case 'mute':
      case 'archive':
      case 'unreadMark': {
        if (!platform.updateConversationState) return
        const payload = item.payload as OutboxStatePayload
        await platform.updateConversationState(session, item.entityKey, payload.patch as unknown as Pick<IMConversationState, 'mute' | 'archived' | 'pinned' | 'pinOrder' | 'unreadMark'>)
        return
      }
      case 'pin': {
        if (!platform.updateConversationState) return
        if (item.entityKey === 'order:0') {
          const payload = item.payload as OutboxPinOrderPayload
          for (const id of payload.removed) {
            await platform.updateConversationState(session, id, { pinned: false })
          }
          if (platform.capabilities.sync?.pin?.ordered) {
            const total = Math.max(1, payload.orderedIds.length)
            for (const [index, id] of payload.orderedIds.entries()) {
              await platform.updateConversationState(session, id, { pinned: true, pinOrder: (index + 1) / (total + 1) })
            }
          } else {
            for (const id of payload.added) {
              await platform.updateConversationState(session, id, { pinned: true })
            }
          }
          return
        }
        const payload = item.payload as OutboxStatePayload
        await platform.updateConversationState(session, item.entityKey, payload.patch as unknown as Pick<IMConversationState, 'mute' | 'archived' | 'pinned' | 'pinOrder' | 'unreadMark'>)
        return
      }
      case 'folders': {
        const payload = item.payload as OutboxFolderPayload
        if (payload.op === 'upsert' && platform.upsertFolder && payload.filterId !== undefined && payload.title !== undefined) {
          const existingEntry = await this._opts.dialogFolders.getFilterEntry(sid, payload.filterId)
          const targetPlatformId = payload.platformFolderId ?? existingEntry?.platformFolderId ?? undefined
          const created = await platform.upsertFolder(session, {
            ...(targetPlatformId ? { id: targetPlatformId } : {}),
            title: payload.title,
            memberIds: payload.memberIds ?? [],
          })
          const entry = await this._opts.dialogFolders.getFilterEntry(sid, payload.filterId)
          if (entry?.filter) {
            await this._opts.dialogFolders.putFilter(sid, payload.filterId, entry.filter, {
              platformFolderId: created.id,
              platformFolderTitle: created.title,
              readOnly: Boolean(created.readOnly),
              system: Boolean(created.system),
              lastSyncedTitle: created.title,
              lastSyncedPeerIds: [...created.memberIds],
            })
          }
        } else if (payload.op === 'delete' && platform.deleteFolder && payload.platformFolderId) {
          await platform.deleteFolder(session, payload.platformFolderId)
        } else if (payload.op === 'reorder' && platform.reorderFolders && payload.folderIds) {
          await platform.reorderFolders(session, payload.folderIds)
        }
        return
      }
      case 'block': {
        if (!platform.blockUser) return
        const payload = item.payload as OutboxBlockPayload
        await platform.blockUser(session, payload.userId, payload.blocked)
        return
      }
      case 'drafts': {
        if (!platform.setDraft) return
        const payload = item.payload as OutboxDraftPayload
        await platform.setDraft(session, item.entityKey, payload.draft as unknown as IMDraft | null)
        return
      }
      default:
        return
    }
  }

  private _outboxQueueEntity(item: SyncOutboxItem): string {
    if (item.feature === 'folders') return 'folders'
    if (item.feature === 'pin' && item.entityKey === 'order:0') return 'pin-order'
    return item.entityKey
  }

  private async _reschedule(): Promise<void> {
    if (this._stopped || !this._opts.schedule) return
    const nextSec = await this.syncStore.listAllNextAttemptAt()
    if (nextSec === undefined) {
      this._cancelTimer?.()
      this._cancelTimer = undefined
      this._nextTimerAt = undefined
      return
    }
    const nextMs = nextSec * 1000
    if (this._nextTimerAt !== undefined && this._nextTimerAt <= nextMs) return
    this._cancelTimer?.()
    const delay = Math.max(250, Math.min(MAX_TIMER_DELAY_MS, nextMs - this._now()))
    this._nextTimerAt = this._now() + delay
    this._cancelTimer = this._opts.schedule(() => {
      this._cancelTimer = undefined
      this._nextTimerAt = undefined
      void this.flushAllDue()
    }, delay)
  }

  private _kickFlush(session: PlatformSession): void {
    void this.flushSession(session).catch((error) =>
      this._warn('sync outbox flush failed session=%s error=%s', session.platformSessionId, formatError(error)),
    )
  }

  private async _isDirty(sid: string, feature: SyncFeature, entityKey: string): Promise<boolean> {
    if (this._inFlight.has(this._flightKey(sid, feature, entityKey))) return true
    if (feature === 'drafts' && this._draftTimers.has(`${sid}\0${entityKey}`)) return true
    return Boolean(await this.syncStore.getOutbox(sid, feature, entityKey))
  }

  private _recordEcho(sid: string, feature: SyncFeature, entityKey: string, data: Omit<RecentEcho, 'at'>): void {
    this._recentEcho.set(this._flightKey(sid, feature, entityKey), { ...data, at: this._now() })
  }

  private _getEcho(sid: string, feature: SyncFeature, entityKey: string): RecentEcho | undefined {
    const key = this._flightKey(sid, feature, entityKey)
    const entry = this._recentEcho.get(key)
    if (!entry) return
    if (this._now() - entry.at > ECHO_TTL_MS) {
      this._recentEcho.delete(key)
      return
    }
    return entry
  }

  private _flightKey(sid: string, feature: SyncFeature, entityKey: string): string {
    return `${sid}\0${feature}\0${entityKey}`
  }

  private _queueKey(sid: string, entityKey: string): string {
    return `${sid}\0${entityKey}`
  }

  private _nowSec(): number {
    return Math.floor(this._now() / 1000)
  }

  private _warn(format: string, ...args: unknown[]): void {
    if (this._opts.onWarn) this._opts.onWarn(format, ...args)
    else this._opts.onTrace?.(format, ...args)
  }

  private _muteKindSupported(
    cap: NonNullable<NonNullable<IMPlatform['capabilities']['sync']>['mute']>,
    kind: IMConversationKind,
    isTopic: boolean,
  ): boolean {
    if (isTopic) return cap.topic !== false
    if (kind === 'direct') return cap.direct !== false
    return cap.group !== false
  }

  private _archiveKindSupported(
    cap: NonNullable<NonNullable<IMPlatform['capabilities']['sync']>['archive']>,
    kind: IMConversationKind,
  ): boolean {
    if (kind === 'direct') return cap.direct !== false
    return cap.group !== false
  }

  private async _peerFor(session: PlatformSession, conv: IMConversation): Promise<tl.TypePeer | undefined> {
    if (conv.kind !== 'direct') {
      const targetId = conv.kind === 'channel' && conv.parentId ? conv.parentId : conv.id
      return { _: 'peerChannel', channelId: stableId(peerTlSeed(session.platformSessionId, targetId)) }
    }
    const row = await this._opts.store.getUser(session.platformId, conv.id)
      ?? await this._opts.store.upsertUser(session, {
        id: conv.id,
        firstName: conv.id === session.userId ? String(session.metadata.firstName ?? 'Bridge') : conv.title,
      })
    return { _: 'peerUser', userId: row.id }
  }

  private async _notifyTarget(sid: string, conv: IMConversation, isTopic: boolean): Promise<NotificationTarget | undefined> {
    if (!isTopic || !conv.parentId) return { type: 'peer', peerId: conv.id }
    const topMsgId = await this._opts.store.getOldestTlMessageId(sid, conv.id)
    return topMsgId !== undefined ? { type: 'topic', peerId: conv.parentId, topMsgId } : undefined
  }

  private async _notifyPeer(session: PlatformSession, conv: IMConversation, isTopic: boolean): Promise<tl.TypeNotifyPeer | undefined> {
    const peer = await this._peerFor(session, conv)
    if (!peer) return
    if (!isTopic || !conv.parentId) return { _: 'notifyPeer', peer }
    const topMsgId = await this._opts.store.getOldestTlMessageId(session.platformSessionId, conv.id)
    return topMsgId !== undefined ? { _: 'notifyForumTopic', peer, topMsgId } : undefined
  }

  private async _effectivePeerNotify(sid: string, conv: IMConversation, override: tl.RawPeerNotifySettings): Promise<tl.RawPeerNotifySettings> {
    const category: NotificationTarget = conv.kind === 'direct'
      ? { type: 'users' }
      : conv.metadata?.broadcast === true ? { type: 'broadcasts' } : { type: 'chats' }
    return { ...(await this._opts.notificationSettings.get(sid, category)), ...override }
  }

  private async _resolveInboundDraftReplyTo(
    sid: string,
    conversationId: string,
    draft: IMDraft,
  ): Promise<tl.RawInputReplyToMessage | undefined> {
    if (!draft.replyToId && !draft.replyToNativeSequence) return
    const projected = (draft.replyToId ? await this._opts.store.findProjectedByPlatformId(sid, conversationId, draft.replyToId) : undefined)
      ?? (draft.replyToNativeSequence && /^\d+$/.test(draft.replyToNativeSequence)
        ? await this._opts.store.findProjectedByNativeSequence(sid, conversationId, Number(draft.replyToNativeSequence))
        : undefined)
    const replyToMsgId = projected?.parts[0]?.tlMessageId
    if (!replyToMsgId) return
    return { _: 'inputReplyToMessage', replyToMsgId }
  }
}

function muteEqual(a: IMMuteState, b: IMMuteState): boolean {
  return a.muted === b.muted && (a.until ?? undefined) === (b.until ?? undefined)
}

function compareNumericSeq(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a)
    const bb = BigInt(b)
    return ba < bb ? -1 : ba > bb ? 1 : 0
  }
  return a < b ? -1 : a > b ? 1 : 0
}
