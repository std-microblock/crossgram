import type { tl } from '@mtcute/core'
import { RpcError } from '@mtproto-relay/mtproto'
import { decodeDialogFilterTitle, encodeDialogFilterTitle, type StoredDialogFilter } from '../dialog-folders.js'
import type { StoredDraft } from '../draft-store.js'
import { telegramMessageId, type IMConversation, type IMDialog, type IMDialogPage, type IMMessage } from '../platform.js'
import { isSyncableManualFilter } from '../sync-engine.js'
import { isMutedAt } from '../sync-policy.js'
import { profileMs, unixNow } from '../util/async.js'
import { formatError } from '../util/json.js'
import { mainDrafts } from './drafts.js'
import { preloadUnreadMentionCounts, syncMentionStates, visibleDialog } from './history.js'
import { effectiveFolderId, peerNotifySettings } from './notifications.js'
import { ensureContactsHydrated } from './peers.js'
import {
  clampPageLimit, dialogReferencedUserIds, isContactUser, materializeProjected, messageReferencedUserIds, pushTo, uniqueById,
  type MaterializedMessage, type RpcState,
} from './state.js'

const SELF_FOLDER_PEER = '\0self'
type DialogFilterMatcher = (conversation: IMConversation, unreadCount: number) => boolean | Promise<boolean>
type DialogFilterKinds = Record<'contacts' | 'nonContacts' | 'groups' | 'broadcasts' | 'bots', boolean>
interface ArchiveFolderResult { dialog: tl.RawDialogFolder, messages: tl.TypeMessage[], chats: tl.TypeChat[], users: tl.RawUser[] }

const FILTER_BOOL_KEYS = ['contacts', 'nonContacts', 'groups', 'broadcasts', 'bots', 'excludeMuted', 'excludeRead', 'excludeArchived'] as const

const pickTrueFlags = <K extends string>(source: object, keys: readonly K[]): Partial<Record<K, true>> => {
  const out: Partial<Record<K, true>> = {}
  for (const key of keys) if ((source as Record<string, unknown>)[key] === true) out[key] = true
  return out
}

const requireFolders = (state: RpcState) => {
  if (!state.options.dialogFolders) throw new RpcError(500, 'FOLDER_STORE_UNAVAILABLE')
  return state.options.dialogFolders
}
const archivedSet = (state: RpcState) => state.options.dialogFolders?.archivedPeerIds(state.sid) ?? Promise.resolve(new Set<string>())
const validateCustomFilterId = (id: number) => { if (!Number.isInteger(id) || id < 2 || id > 255) throw new RpcError(400, 'FILTER_ID_INVALID') }

export async function getDialogs(state: RpcState, req: tl.messages.RawGetDialogsRequest): Promise<tl.messages.TypeDialogs> {
  const startedAt = performance.now()
  await state.hydrateUsers()
  // 客户端按随对话返回的 `user.contact` 评估分组过滤规则，且未必先调用 `contacts.getContacts`。
  await ensureContactsHydrated(state)
  const hydrateMs = performance.now() - startedAt
  const requestedOffsetPeer = req.offsetPeer._ === 'inputPeerEmpty' ? undefined : state.resolveKnownInputPeer(req.offsetPeer)
  const requestedFolderId = req.folderId
  if (requestedFolderId !== undefined && requestedFolderId < 0) throw new RpcError(400, 'FOLDER_ID_INVALID')
  const archived = await archivedSet(state)
  const customMatcher = requestedFolderId !== undefined && requestedFolderId > 1 ? await customFolderMatcher(state, requestedFolderId, archived) : undefined
  const folderId = customMatcher ? undefined : requestedFolderId as 0 | 1 | undefined
  // 置顶会话不混入分页流；按置顶数多拉一些避免剔除后短页被客户端误判为到底。
  const pinnedIds = new Set(await state.options.dialogFolders?.pinnedPeerIds(state.sid, folderId) ?? [])
  const firstPage = req.offsetPeer._ === 'inputPeerEmpty' && !req.offsetId && !req.offsetDate
  const loadAt = performance.now()
  const query = { limit: clampPageLimit(req.limit) + pinnedIds.size + 1, afterId: requestedOffsetPeer }
  const unscoped = folderId === undefined && !customMatcher ? await state.loadDialogPage(query) : undefined
  const mayHaveUnloadedArchive = state.platform.capabilities.sync?.archive?.read === true
    && (!state.sync || state.sync.canPull(state.session, 'archive'))
  const initialMain = !unscoped && !customMatcher && !mayHaveUnloadedArchive && folderId === 0 && !archived.size
    ? await state.loadDialogPage(query) : undefined
  const latestArchived = initialMain ? await archivedSet(state) : archived
  if (initialMain) {
    archived.clear()
    for (const id of latestArchived) archived.add(id)
  }
  const needsFilter = initialMain?.dialogs.some((d) => effectiveFolderId(state, d.conversation, latestArchived) !== 0)
  const countAll = state.platform.capabilities.countFilteredFolderTotals === true && firstPage
  const loaded = unscoped ?? (initialMain && !needsFilter ? initialMain
    : await scanDialogPages(state, {
        ...query, countAll,
        onPageLoaded: state.sync ? async () => {
          const fresh = await archivedSet(state)
          archived.clear()
          for (const id of fresh) archived.add(id)
          latestArchived.clear()
          for (const id of fresh) latestArchived.add(id)
        } : undefined,
        matches: customMatcher ?? ((conv) => effectiveFolderId(state, conv, latestArchived) === (folderId as 0 | 1)),
      }))
  const finalArchived = await archivedSet(state)
  const finalPinnedIds = new Set(await state.options.dialogFolders?.pinnedPeerIds(state.sid, folderId) ?? [])
  const loadMs = performance.now() - loadAt
  const folderPinned = finalPinnedIds.size ? await pinnedDialogs(state, folderId, finalArchived, loaded.dialogs, customMatcher) : []
  const leadingPinned = firstPage && !req.excludePinned ? folderPinned : []
  const all = [...leadingPinned, ...loaded.dialogs.filter((d) => !finalPinnedIds.has(d.conversation.id))]

  const usersAt = performance.now()
  await state.persistDirectUsers(all.map((d) => d.conversation))
  await state.syncStoredUsers(all.flatMap(dialogReferencedUserIds))
  const usersMs = performance.now() - usersAt
  for (const dialog of all) state.trackConversation(dialog.conversation)

  const projectionsAt = performance.now()
  const dialogProjections = new Map<string, MaterializedMessage[]>()
  const targets = all.flatMap((d) => [d.lastMessage, d.readInboxMaxMessage].flatMap((m) => m ? [{ conversationId: d.conversation.id, platformMessageId: m.id }] : []))
  const projected = await state.store.readProjectedByPlatformIds(state.sid, targets)
  await state.syncStoredUsers(projected.flatMap(({ source }) => messageReferencedUserIds(source)))
  for (const stored of projected) {
    for (const item of materializeProjected(stored, true)) {
      pushTo(dialogProjections, stored.source.conversationId, item)
      state.rememberMessage(item)
    }
  }
  await state.rememberReplyTargets(all.flatMap((d) => d.lastMessage ? [d.lastMessage] : []), false)
  const projectionsMs = performance.now() - projectionsAt

  const materializeAt = performance.now()
  const materialized = await materializeDialogBatch(state, all, finalArchived, finalPinnedIds, dialogProjections)
  const materializeMs = performance.now() - materializeAt

  let start = 0
  if (req.offsetPeer._ !== 'inputPeerEmpty') {
    const offsetPeer = state.resolveKnownInputPeer(req.offsetPeer)
    const idx = offsetPeer === undefined ? -1 : materialized.findIndex((i) => i.source.conversation.id === offsetPeer)
    if (idx >= 0) start = idx + 1
  } else if (req.offsetId > 0 || req.offsetDate > 0) {
    const idx = materialized.findIndex((i) => i.dialog.topMessage === req.offsetId || i.source.lastMessage?.timestamp === req.offsetDate)
    if (idx >= 0) start = idx + 1
  }
  const requestedLimit = clampPageLimit(req.limit)
  // 前置置顶计入 limit 后至少保留一条普通会话，避免末条是置顶导致客户端翻页错位。
  const limit = leadingPinned.length ? leadingPinned.length + Math.max(1, requestedLimit - leadingPinned.length) : requestedLimit
  const page = materialized.slice(start, start + limit)
  const total = loaded.total !== undefined ? loaded.total - folderPinned.length + leadingPinned.length : loaded.nextCursor ? all.length + 1 : all.length
  // 续页请求（带 `afterId`）时平台返回的 `total` 是全量而非剩余条数，必须看本页之后是否真有剩余项，
  // 否则末页仍会返回 `messages.dialogsSlice`，导致客户端继续翻页收到空页。
  const sliced = requestedOffsetPeer !== undefined
    ? start + page.length < all.length || Boolean(loaded.nextCursor)
    : start > 0 || page.length < total
  const result = {
    _: sliced ? 'messages.dialogsSlice' : 'messages.dialogs', ...(sliced ? { count: total } : {}),
    dialogs: page.map((i) => i.dialog), messages: page.flatMap((i) => i.message ? [i.message] : []),
    chats: uniqueById(page.flatMap((i) => i.chat ? [i.chat] : [])), users: uniqueById(page.flatMap((i) => i.users)),
  }
  const totalMs = performance.now() - startedAt
  state.options.onTrace?.(
    `${totalMs > 100 ? 'slow ' : ''}dialogs rpc profile loaded=%d returned=%d hydrateMs=%d loadMs=%d usersMs=%d projectionsMs=%d materializeMs=%d totalMs=%d`,
    all.length, page.length, profileMs(hydrateMs), profileMs(loadMs), profileMs(usersMs), profileMs(projectionsMs), profileMs(materializeMs), profileMs(totalMs),
  )
  return result as unknown as tl.messages.TypeDialogs
}

export async function getPeerDialogs(state: RpcState, req: tl.messages.RawGetPeerDialogsRequest): Promise<tl.messages.RawPeerDialogs> {
  await ensureContactsHydrated(state)
  const includesFolder = req.peers.some((p) => p._ === 'inputDialogPeerFolder')
  const requestedPeerIds = req.peers.flatMap((p) => {
    if (p._ === 'inputDialogPeerFolder' || p._ === 'inputDialogPeerCommunity') return []
    const id = state.resolveKnownInputPeer(p.peer)
    return id === undefined ? [] : [id]
  })
  const [loaded, additions] = await Promise.all([
    includesFolder ? loadAllDialogs(state) : Promise.resolve([]),
    requestedPeerIds.length ? state.store.readDialogs(state.sid, requestedPeerIds) : Promise.resolve([]),
  ])
  const [archived, pinned] = await Promise.all([
    archivedSet(state),
    state.options.dialogFolders?.pinnedPeerIds(state.sid) ?? Promise.resolve([]),
  ])
  const byId = new Map([...loaded, ...additions].map((d) => { state.peerId(d.conversation.id); return [d.conversation.id, d] }))
  const archive = req.peers.some((p) => p._ === 'inputDialogPeerFolder' && p.folderId === 1) ? await archiveFolderDialog(state, loaded, true) : undefined
  const selected: IMDialog[] = []
  const seen = new Set<string>()
  const add = (d: IMDialog) => { if (!seen.has(d.conversation.id)) { seen.add(d.conversation.id); selected.push(d) } }
  for (const requested of req.peers) {
    if (requested._ === 'inputDialogPeerFolder') {
      if (requested.folderId === 0) {
        for (const d of loaded) if (effectiveFolderId(state, d.conversation, archived) === 0) add(d)
      } else if (requested.folderId > 1) {
        const matches = await customFolderMatcher(state, requested.folderId, archived)
        for (const d of loaded) {
          if (selected.length >= 100) break
          if (!seen.has(d.conversation.id) && await matches(d.conversation, d.unreadCount)) add(d)
        }
      }
    } else if (requested._ === 'inputDialogPeer') {
      const dialog = byId.get(state.resolvePeer(requested.peer))
      if (dialog) add(dialog)
    }
  }
  await state.syncStoredUsers(selected.flatMap(dialogReferencedUserIds))
  return peerDialogsResult(state, await materializeDialogBatch(state, selected, archived, new Set(pinned)), archive)
}

export async function getPinnedDialogs(state: RpcState, folderId = 0): Promise<tl.messages.RawPeerDialogs> {
  if (folderId < 0) throw new RpcError(400, 'FOLDER_ID_INVALID')
  await ensureContactsHydrated(state)
  const archived = await archivedSet(state)
  const customMatcher = folderId > 1 ? await customFolderMatcher(state, folderId, archived) : undefined
  const archive = folderId === 0 ? await archiveFolderDialog(state) : undefined
  const pinned = await pinnedDialogs(state, customMatcher ? undefined : folderId as 0 | 1, archived, [], customMatcher)
  await state.syncStoredUsers(pinned.flatMap(dialogReferencedUserIds))
  const materialized = await materializeDialogBatch(state, pinned, archived, new Set(pinned.map((d) => d.conversation.id)))
  return peerDialogsResult(state, materialized, archive && { ...archive, dialog: { ...archive.dialog, pinned: true } })
}

export async function channelDifferenceTooLong(state: RpcState, channelId: number, latestPts?: number): Promise<tl.updates.RawChannelDifferenceTooLong | undefined> {
  await ensureContactsHydrated(state)
  let peerId = state.index.tlToPeer.get(channelId)
  if (peerId === undefined) {
    // 进程刚重启或该会话还没被任何 RPC 触碰时内存索引是冷的；不先补齐就会返回 undefined，
    // 调用方随后退化成 channelDifferenceEmpty 把客户端 pts 直接推到最新、静默丢掉中间消息。
    await state.hydratePeers()
    peerId = state.index.tlToPeer.get(channelId)
  }
  if (peerId === undefined) return
  const dialog = (await state.store.readDialogs(state.sid, [peerId]))[0]
    ?? (await state.loadDialogPage({ limit: 100 })).dialogs.find((d) => d.conversation.id === peerId)
  if (!dialog) return
  const m = await materializeDialog(state, dialog)
  const pts = latestPts ?? m.dialog.pts
  if (pts === undefined) return
  return { _: 'updates.channelDifferenceTooLong', final: true, dialog: { ...m.dialog, pts }, messages: m.message ? [m.message] : [], chats: m.chat ? [m.chat] : [], users: m.users }
}

export async function getDialogFilters(state: RpcState): Promise<tl.messages.RawDialogFilters> {
  const filters = await state.options.dialogFolders?.listFilters(state.sid) ?? [{ filterId: 0 }]
  const referenced = [...new Set(filters.flatMap((e) => e.filter
    ? [...e.filter.pinnedPeerIds, ...e.filter.includePeerIds, ...e.filter.excludePeerIds]
    : []).filter((id) => id !== SELF_FOLDER_PEER))]
  if (referenced.length) {
    await state.syncStoredUsers(referenced)
    const missingDirect = referenced.filter((id) => state.conversation(id).kind === 'direct' && !state.index.userToTl.has(id))
    if (missingDirect.length) {
      await state.persistUsers(missingDirect.map((id) => ({ id, firstName: state.conversation(id).title })))
    }
  }
  return { _: 'messages.dialogFilters', filters: filters.map((e): tl.TypeDialogFilter => e.filter ? makeDialogFilter(state, e.filterId, e.filter) : { _: 'dialogFilterDefault' }) }
}

export async function updateDialogFilter(
  state: RpcState,
  req: tl.messages.RawUpdateDialogFilterRequest,
  onExtraUpdate?: (update: tl.RawUpdateDialogFilter) => void,
): Promise<tl.RawUpdateDialogFilter> {
  const folders = requireFolders(state)
  await state.hydratePeers()
  validateCustomFilterId(req.id)
  const prev = await folders.getFilterEntry(state.sid, req.id)
  if (!req.filter) {
    if (prev?.platformFolderId && prev.system && state.sync?.canPush(state.session, 'folders', { folderId: req.id })) {
      throw new RpcError(400, 'FILTER_NOT_SUPPORTED')
    }
    await folders.removeFilter(state.sid, req.id)
    if (prev?.platformFolderId) {
      await state.sync?.onLocalFolderDeleted(state.session, req.id, prev.platformFolderId)
    }
    return { _: 'updateDialogFilter', id: req.id }
  }
  if (req.filter._ === 'dialogFilterDefault' || req.filter.id !== req.id) throw new RpcError(400, 'FILTER_ID_INVALID')
  const stored = storeDialogFilter(state, req.filter)
  await folders.putFilter(state.sid, req.id, stored)
  if (
    state.sync?.canPush(state.session, 'folders', { folderId: req.id })
    && !prev?.readOnly
    && isSyncableManualFilter(state.platform, stored, (pid) => state.conversation(pid).kind)
  ) {
    const memberIds = [...new Set([...stored.pinnedPeerIds, ...stored.includePeerIds])]
    if (state.platform.capabilities.sync?.folders?.mutuallyExclusive === true && memberIds.length) {
      const moved = new Set(memberIds)
      for (const other of await folders.listFilters(state.sid)) {
        if (other.filterId === req.id || !other.platformFolderId || !other.filter) continue
        const nextInclude = other.filter.includePeerIds.filter((id) => !moved.has(id))
        const nextPinned = other.filter.pinnedPeerIds.filter((id) => !moved.has(id))
        if (nextInclude.length === other.filter.includePeerIds.length && nextPinned.length === other.filter.pinnedPeerIds.length) continue
        const updatedOther: StoredDialogFilter = { ...other.filter, includePeerIds: nextInclude, pinnedPeerIds: nextPinned }
        await folders.putFilter(state.sid, other.filterId, updatedOther, {
          lastSyncedPeerIds: [...new Set([...nextPinned, ...nextInclude])],
        })
        onExtraUpdate?.({ _: 'updateDialogFilter', id: other.filterId, filter: makeDialogFilter(state, other.filterId, updatedOther) })
      }
    }
    const titleText = decodeDialogFilterTitle(stored.title).text
    await state.sync.onLocalFolderUpserted(state.session, req.id, {
      platformFolderId: prev?.platformFolderId ?? undefined,
      title: titleText,
      memberIds,
      prevEntry: prev,
    })
  }
  return { _: 'updateDialogFilter', id: req.id, filter: makeDialogFilter(state, req.id, stored) }
}

export async function updateDialogFiltersOrder(state: RpcState, req: tl.messages.RawUpdateDialogFiltersOrderRequest): Promise<tl.RawUpdateDialogFilterOrder> {
  const folders = requireFolders(state)
  const order = await folders.reorderFilters(state.sid, req.order)
  if (state.sync?.canPush(state.session, 'folders')) {
    const byId = new Map((await folders.listFilters(state.sid)).map((e) => [e.filterId, e]))
    const platformIds = order.flatMap((id) => {
      const pid = byId.get(id)?.platformFolderId
      return pid ? [pid] : []
    })
    if (platformIds.length) await state.sync.onLocalFoldersReordered(state.session, platformIds)
  }
  return { _: 'updateDialogFilterOrder', order }
}

export const editPeerFolders = (state: RpcState, req: tl.folders.RawEditPeerFoldersRequest, excludeAuthKeyId?: string): Promise<tl.RawUpdates> =>
  state.index.folderEditQueue.run('folder', async () => {
    const folders = requireFolders(state)
    await state.hydratePeers()
    const peers = req.folderPeers.map((entry) => {
      if (entry.folderId !== 0 && entry.folderId !== 1) throw new RpcError(400, 'FOLDER_ID_INVALID')
      const peerId = resolveFolderInputPeer(state, entry.peer)
      if (peerId === SELF_FOLDER_PEER) throw new RpcError(400, 'PEER_ID_INVALID')
      return { peerId, folderId: entry.folderId as 0 | 1 }
    })
    const prevFolders = await folders.getPeerFolders(state.sid, peers.map((p) => p.peerId))
    const changed = await folders.setPeerFolders(state.sid, peers, { explicit: true })
    const extraUpdates: tl.TypeUpdate[] = []
    if (state.sync) {
      for (const [peerId, folderId] of new Map(peers.map((p) => [p.peerId, p.folderId]))) {
        if (!changed.has(peerId)) continue
        const prev = prevFolders.get(peerId)
        const wasPinnedInMain = prev?.folderId !== 1 && prev?.pinnedOrder != null
        const currentMuted = isMutedAt((await peerNotifySettings(state, peerId)).muteUntil)
        const notifyUpdate = await state.sync.onLocalArchiveUpdated(state.session, state.conversation(peerId), folderId === 1, {
          wasPinnedInMain,
          currentMuted,
        })
        if (notifyUpdate) extraUpdates.push(notifyUpdate)
      }
    }
    const folderPeers: tl.RawFolderPeer[] = peers.map((e) => ({
      _: 'folderPeer', peer: state.conversationPeer(state.conversation(e.peerId)), folderId: e.folderId,
    }))
    if (state.options.publishFolderPeers) {
      const result = await state.options.publishFolderPeers(state.session, folderPeers, changed.size, {
        excludeAuthKeyId, deliveredViaRpc: true,
      })
      return extraUpdates.length ? { ...result, updates: [...result.updates, ...extraUpdates] } : result
    }
    const date = unixNow()
    const updateState = await state.store.getUpdateState(state.sid)
    const pts = changed.size ? await state.reservePts(changed.size, date) : updateState.pts
    return {
      _: 'updates', users: [], chats: [], date, seq: updateState.seq,
      updates: [{ _: 'updateFolderPeers', folderPeers, pts, ptsCount: changed.size }, ...extraUpdates],
    }
  })

export const toggleDialogPin = (state: RpcState, req: tl.messages.RawToggleDialogPinRequest): Promise<tl.RawUpdateDialogPinned | undefined> =>
  state.index.folderEditQueue.run('folder', async () => {
    const folders = requireFolders(state)
    if (req.peer._ === 'inputDialogPeerFolder') return
    if (req.peer._ !== 'inputDialogPeer') throw new RpcError(400, 'PEER_ID_INVALID')
    await state.hydratePeers()
    const peerId = state.resolvePeer(req.peer.peer)
    const pinned = req.pinned === true
    if (!await folders.setPeerPinned(state.sid, peerId, pinned)) return
    const peerFolder = (await folders.getPeerFolder(state.sid, peerId))?.folderId ?? 0
    const conv = state.conversation(peerId)
    if (peerFolder === 0) await state.sync?.onLocalPinUpdated(state.session, conv, pinned)
    return { _: 'updateDialogPinned', pinned, folderId: peerFolder || undefined, peer: { _: 'dialogPeer', peer: state.conversationPeer(conv) } }
  })

export const reorderPinnedDialogs = (state: RpcState, req: tl.messages.RawReorderPinnedDialogsRequest): Promise<tl.RawUpdatePinnedDialogs> =>
  state.index.folderEditQueue.run('folder', async () => {
    if (req.folderId < 0) throw new RpcError(400, 'FOLDER_ID_INVALID')
    const folders = state.options.dialogFolders
    const archived = await archivedSet(state)
    const customMatcher = req.folderId > 1 ? await customFolderMatcher(state, req.folderId, archived) : undefined
    // 无存储时返回空更新，避免 Android 同步对话时无限重试。
    if (!folders) return { _: 'updatePinnedDialogs', folderId: req.folderId || undefined, order: [] }
    await state.hydratePeers()
    const order = req.order.flatMap((entry) => {
      if (entry._ === 'inputDialogPeerFolder') return []
      if (entry._ !== 'inputDialogPeer') throw new RpcError(400, 'PEER_ID_INVALID')
      return [state.resolvePeer(entry.peer)]
    })
    const scopedFolderId = customMatcher ? undefined : req.folderId as 0 | 1
    const previous: string[] = []
    for (const peerId of await folders.pinnedPeerIds(state.sid, scopedFolderId)) {
      const conv = state.conversation(peerId)
      if (customMatcher ? await customMatcher(conv, 0) : effectiveFolderId(state, conv, archived) === req.folderId) previous.push(peerId)
    }
    const next = await folders.reorderPinnedPeers(state.sid, order, previous, req.force === true)
    if (req.folderId === 0) await state.sync?.onLocalPinsReordered(state.session, previous, next)
    return {
      _: 'updatePinnedDialogs', folderId: req.folderId || undefined,
      order: [
        ...(req.folderId === 0 && req.order.some((e) => e._ === 'inputDialogPeerFolder') ? [{ _: 'dialogPeerFolder' as const, folderId: 1 }] : []),
        ...next.map((peerId) => ({ _: 'dialogPeer' as const, peer: state.conversationPeer(state.conversation(peerId)) })),
      ],
    }
  })

export async function markDialogUnread(
  state: RpcState,
  req: tl.messages.RawMarkDialogUnreadRequest,
): Promise<tl.RawUpdateDialogUnreadMark | undefined> {
  if (req.parentPeer || req.peer._ === 'inputDialogPeerFolder') return
  if (req.peer._ !== 'inputDialogPeer') throw new RpcError(400, 'PEER_ID_INVALID')
  await state.hydratePeers()
  const peerId = state.resolvePeer(req.peer.peer)
  const unread = req.unread === true
  const changed = await state.store.setUnreadMark(state.sid, peerId, unread)
  if (!changed) return
  const conv = state.conversation(peerId)
  await state.sync?.onLocalUnreadMark(state.session, conv, unread)
  return {
    _: 'updateDialogUnreadMark',
    unread: unread || undefined,
    peer: { _: 'dialogPeer', peer: state.conversationPeer(conv) },
  }
}

export async function getDialogUnreadMarks(
  state: RpcState,
  req?: tl.messages.RawGetDialogUnreadMarksRequest,
): Promise<tl.RawDialogPeer[]> {
  if (req?.parentPeer) return []
  const ids = await state.store.listUnreadMarks(state.sid)
  if (!ids.length) return []
  await state.syncStoredUsers(ids)
  const peers: tl.RawDialogPeer[] = []
  for (const id of ids) {
    const conv = state.conversation(id)
    if (conv.kind === 'direct' && !state.index.userToTl.has(id)) continue
    peers.push({ _: 'dialogPeer', peer: state.conversationPeer(conv) })
  }
  return peers
}

async function materializeDialogBatch(
  state: RpcState, selected: readonly IMDialog[], archived: ReadonlySet<string>, pinned: ReadonlySet<string>,
  projections?: ReadonlyMap<string, MaterializedMessage[]>,
) {
  const ids = selected.map((d) => d.conversation.id)
  const [drafts, unreadMentions, unreadMarks, mentionHints] = await Promise.all([
    mainDrafts(state),
    preloadUnreadMentionCounts(state, ids),
    state.store.readUnreadMarks(state.sid, ids),
    state.sync?.canPull(state.session, 'unreadMentions') ? state.sync.getUnreadMentionHints(state.sid, ids) : Promise.resolve(undefined),
  ])
  const materialized = await Promise.all(selected.map((d) => materializeDialog(
    state, d, drafts.get(d.conversation.id), effectiveFolderId(state, d.conversation, archived) || undefined,
    projections?.get(d.conversation.id), unreadMentions, unreadMarks.has(d.conversation.id), mentionHints?.get(d.conversation.id),
  )))
  for (const item of materialized) if (pinned.has(item.source.conversation.id)) item.dialog.pinned = true
  return materialized
}

async function peerDialogsResult(
  state: RpcState, materialized: Awaited<ReturnType<typeof materializeDialogBatch>>, archive?: ArchiveFolderResult,
): Promise<tl.messages.RawPeerDialogs> {
  const s = await state.store.getUpdateState(state.sid)
  return {
    _: 'messages.peerDialogs',
    dialogs: [...(archive ? [archive.dialog] : []), ...materialized.map((i) => i.dialog)],
    messages: [...(archive?.messages ?? []), ...materialized.flatMap((i) => i.message ? [i.message] : [])],
    chats: uniqueById([...(archive?.chats ?? []), ...materialized.flatMap((i) => i.chat ? [i.chat] : [])]),
    users: uniqueById([...(archive?.users ?? []), ...materialized.flatMap((i) => i.users)]),
    state: { _: 'updates.state', pts: s.pts, qts: s.qts, date: s.date ?? unixNow(), seq: s.seq, unreadCount: 0 },
  }
}

async function pinnedDialogs(
  state: RpcState, folderId: 0 | 1 | undefined, archived: ReadonlySet<string>, loaded: readonly IMDialog[] = [], customMatcher?: DialogFilterMatcher,
): Promise<IMDialog[]> {
  const pinnedIds = await state.options.dialogFolders?.pinnedPeerIds(state.sid, customMatcher ? undefined : folderId) ?? []
  if (!pinnedIds.length) return []
  const byId = new Map(loaded.map((d) => [d.conversation.id, d]))
  const missing = pinnedIds.filter((id) => !byId.has(id))
  if (missing.length) for (const d of await state.store.readDialogs(state.sid, missing)) byId.set(d.conversation.id, d)
  const selected: IMDialog[] = []
  for (const peerId of pinnedIds) {
    const dialog = byId.get(peerId)
    if (!dialog) continue
    const matches = customMatcher ? await customMatcher(dialog.conversation, dialog.unreadCount) : folderId === undefined || effectiveFolderId(state, dialog.conversation, archived) === folderId
    if (!matches) continue
    state.trackConversation(dialog.conversation)
    selected.push(dialog)
  }
  return selected
}

async function customFolderMatcher(state: RpcState, folderId: number, archived: ReadonlySet<string>): Promise<DialogFilterMatcher> {
  const filter = await state.options.dialogFolders?.getFilter(state.sid, folderId)
  if (!filter) throw new RpcError(400, 'FOLDER_ID_INVALID')
  const included = new Set([...filter.pinnedPeerIds, ...filter.includePeerIds])
  const excluded = new Set(filter.excludePeerIds)
  const kinds: DialogFilterKinds = {
    contacts: filter.contacts === true, nonContacts: filter.nonContacts === true,
    groups: filter.groups === true, broadcasts: filter.broadcasts === true, bots: filter.bots === true,
  }
  const anyKind = Object.values(kinds).some(Boolean)
  return async (conv, unreadCount) => {
    if (excluded.has(conv.id) || (!included.has(conv.id) && (!anyKind || !dialogFilterKindMatches(state, conv, kinds)))) return false
    if (filter.excludeArchived === true && effectiveFolderId(state, conv, archived) === 1) return false
    if (filter.excludeRead === true && unreadCount <= 0) return false
    return filter.excludeMuted !== true || ((await peerNotifySettings(state, conv.id)).muteUntil ?? 0) <= unixNow()
  }
}

function dialogFilterKindMatches(state: RpcState, conv: IMConversation, kinds: DialogFilterKinds): boolean {
  if (conv.kind === 'direct') {
    const profile = state.index.platformUsers.get(conv.id)
    const isBot = conv.metadata?.bot === true || profile?.metadata?.bot === true
    const contact = isContactUser(state.index.contactUserIds, { id: conv.id, displayId: profile?.displayId, metadata: conv.metadata ?? profile?.metadata })
    return isBot ? kinds.bots : contact ? kinds.contacts : kinds.nonContacts
  }
  return (conv.kind === 'channel' ? conv.parentId === undefined : conv.metadata?.broadcast === true) ? kinds.broadcasts : kinds.groups
}

async function scanDialogPages(
  state: RpcState, opts: { limit?: number, afterId?: string, matches?: DialogFilterMatcher, countAll?: boolean, batchLimit?: number, onPageLoaded?: () => Promise<void> },
): Promise<IMDialogPage> {
  const limit = Math.max(1, opts.limit ?? 100_000)
  const batchLimit = opts.batchLimit ?? Math.max(100, limit)
  const selected: IMDialog[] = []
  let matching = 0, scanned = 0, exhausted = false, afterId = opts.afterId
  const visited = new Set<string | undefined>()
  while ((opts.countAll || selected.length < limit) && scanned < 100_000 && !visited.has(afterId)) {
    visited.add(afterId)
    const page = await state.loadDialogPage({ limit: batchLimit, afterId })
    if (!page.dialogs.length) { exhausted = true; break }
    await opts.onPageLoaded?.()
    scanned += page.dialogs.length
    for (const d of page.dialogs) {
      if (opts.matches && !await opts.matches(d.conversation, d.unreadCount)) continue
      matching++
      if (selected.length < limit) selected.push(d)
    }
    const lastId = page.dialogs.at(-1)!.conversation.id
    const hasMore = Boolean(page.nextCursor) || (page.total !== undefined && scanned < page.total) || page.dialogs.length >= batchLimit
    if (!hasMore || lastId === afterId) { exhausted = true; break }
    afterId = lastId
  }
  return {
    dialogs: selected,
    ...(matching > limit || !exhausted ? { nextCursor: afterId ?? selected.at(-1)?.conversation.id } : {}),
    ...(exhausted && !opts.afterId ? { total: matching } : {}),
  }
}

const loadAllDialogs = async (state: RpcState): Promise<IMDialog[]> =>
  (await scanDialogPages(state, { limit: 100_000, batchLimit: 500 })).dialogs

// 桌面端依赖 `dialogFolder` 发现归档夹并进一步请求 `folder_id=1`。
async function archiveFolderDialog(state: RpcState, loaded?: readonly IMDialog[], includeEmpty = false): Promise<ArchiveFolderResult | undefined> {
  await state.hydrateUsers()
  const archivedIds = await archivedSet(state)
  const supportsArchiveSync = state.platform.capabilities.sync?.archive?.read === true
    && (!state.sync || state.sync.canPull(state.session, 'archive'))
  if (!loaded && !supportsArchiveSync && !archivedIds.size) return
  const allDialogs = loaded ?? await loadAllDialogs(state)
  const finalArchivedIds = loaded ? archivedIds : await archivedSet(state)
  const archived = allDialogs.filter((d) => effectiveFolderId(state, d.conversation, finalArchivedIds) === 1)
  const folder = { _: 'folder' as const, id: 1, title: 'Archived Chats' }
  if (!archived.length) {
    if (!includeEmpty) return
    return {
      dialog: { _: 'dialogFolder', folder, peer: { _: 'peerUser', userId: 0 }, topMessage: 0, unreadMutedPeersCount: 0, unreadUnmutedPeersCount: 0, unreadMutedMessagesCount: 0, unreadUnmutedMessagesCount: 0 },
      messages: [], chats: [], users: [],
    }
  }
  const representative = archived.reduce((latest, d) => (d.lastMessage?.timestamp ?? 0) > (latest.lastMessage?.timestamp ?? 0) ? d : latest)
  await state.persistDirectUsers(archived.map((d) => d.conversation))
  await state.syncStoredUsers(representative.lastMessage ? messageReferencedUserIds(representative.lastMessage) : [])
  let unreadMutedPeersCount = 0, unreadUnmutedPeersCount = 0, unreadMutedMessagesCount = 0, unreadUnmutedMessagesCount = 0
  const now = unixNow()
  for (const source of archived) {
    state.index.conversations.set(source.conversation.id, source.conversation)
    if (!source.unreadCount) continue
    if (((await peerNotifySettings(state, source.conversation.id)).muteUntil ?? 0) > now) {
      unreadMutedPeersCount++; unreadMutedMessagesCount += source.unreadCount
    } else {
      unreadUnmutedPeersCount++; unreadUnmutedMessagesCount += source.unreadCount
    }
  }
  const item = await materializeDialog(state, representative, undefined, 1)
  return {
    dialog: { _: 'dialogFolder', folder, peer: item.dialog.peer, topMessage: item.dialog.topMessage, unreadMutedPeersCount, unreadUnmutedPeersCount, unreadMutedMessagesCount, unreadUnmutedMessagesCount },
    messages: item.message ? [item.message] : [], chats: item.chat ? [item.chat] : [], users: item.users,
  }
}

async function projectDialogPreview(state: RpcState, peerId: string, conv: IMConversation, message: IMMessage): Promise<MaterializedMessage[]> {
  const read = async () => { const s = await state.store.findProjectedByPlatformId(state.sid, peerId, message.id); return s ? materializeProjected(s, true) : [] }
  let projected = await read()
  if (!projected.length) {
    try { await state.store.ingest(state.session, conv, message) } catch (error) {
      state.options.onTrace?.('dialog preview ingestion failed conversation=%s message=%s error=%s', peerId, message.id, formatError(error))
      return []
    }
    projected = await read()
  }
  for (const item of projected) state.rememberMessage(item)
  return projected
}

async function materializeDialog(
  state: RpcState, source: IMDialog, storedDraft?: StoredDraft, folderId?: number,
  requestProjections: readonly MaterializedMessage[] = [], preloadedUnreadMentions?: ReadonlyMap<string, number>,
  unreadMark?: boolean, mentionHint?: number,
) {
  source = await visibleDialog(state, source)
  const peerId = source.conversation.id
  state.index.conversations.set(peerId, source.conversation)
  const users = source.conversation.kind === 'direct'
    ? [await state.getPeerUser(peerId, source.conversation.title)]
    : source.lastMessage ? await state.messageSenders([source.lastMessage]) : []
  const chat = source.conversation.kind === 'direct' ? undefined : state.makeChat(source.conversation)
  const resolvePreview = async (message?: IMMessage) => {
    if (!message) return []
    const cached = requestProjections.filter((i) => i.source.id === message.id || i.source.sourceIds?.includes(message.id))
    return cached.length ? cached : projectDialogPreview(state, peerId, source.conversation, message)
  }
  const sourceNativeId = (message: IMMessage) => {
    const native = telegramMessageId(message)
    if (native !== undefined) state.rememberMessage({ source: message, tlId: native, ordinal: 0 })
    return native
  }
  const top = (await resolvePreview(source.lastMessage))[0]
  const topMessage = top?.tlId ?? (source.lastMessage ? sourceNativeId(source.lastMessage) ?? 0 : 0)
  let readInboxMaxId = source.unreadCount > 0 ? 0 : topMessage
  if (source.unreadCount > 0 && source.readInboxMaxMessage) {
    readInboxMaxId = (await resolvePreview(source.readInboxMaxMessage)).reduce((max, i) => Math.max(max, i.tlId), 0) || (sourceNativeId(source.readInboxMaxMessage) ?? 0)
  }
  const topItem = top ?? (source.lastMessage && topMessage > 0 ? { source: source.lastMessage, tlId: topMessage, ordinal: 0 } : undefined)
  const preloaded = preloadedUnreadMentions?.get(peerId)
  const created = topItem ? await syncMentionStates(state, peerId, [topItem], source.unreadCount > 0 ? 1 : 0, preloaded) : 0
  const baseMentions = preloaded === undefined ? await state.store.countUnreadMentions(state.sid, peerId) : Math.max(0, preloaded + created)
  const effectiveHint = mentionHint !== undefined
    ? mentionHint
    : (state.sync?.canPull(state.session, 'unreadMentions', { conversationId: peerId, conversationKind: source.conversation.kind })
        ? (await state.sync.getUnreadMentionHints(state.sid, [peerId])).get(peerId)
        : undefined)
  const unreadMentionsCount = Math.max(baseMentions, effectiveHint ?? 0)
  const isUnreadMarked = unreadMark !== undefined ? unreadMark : await state.store.getUnreadMark(state.sid, peerId)
  const [message, pts, notifySettings] = await Promise.all([
    topItem ? state.projectMessage(topItem) : Promise.resolve(undefined),
    state.isTelegramChannel(source.conversation) ? state.channelPts(source.conversation) : Promise.resolve(undefined),
    peerNotifySettings(state, peerId),
  ])
  const dialog: tl.RawDialog = {
    _: 'dialog', peer: state.conversationPeer(source.conversation), topMessage, readInboxMaxId, readOutboxMaxId: topMessage,
    unreadCount: source.unreadCount, unreadMentionsCount, unreadReactionsCount: 0, unreadPollVotesCount: 0,
    ...(isUnreadMarked ? { unreadMark: true } : {}),
    notifySettings, draft: storedDraft?.draft, pts, folderId,
  }
  return { source, dialog, message, users, chat }
}

const resolveFolderInputPeer = (state: RpcState, peer: tl.TypeInputPeer): string =>
  peer._ === 'inputPeerSelf' ? SELF_FOLDER_PEER : state.resolvePeer(peer)
const folderInputPeer = (state: RpcState, peerId: string): tl.TypeInputPeer =>
  peerId === SELF_FOLDER_PEER ? { _: 'inputPeerSelf' } : state.inputPeerFor(peerId)

const storeDialogFilter = (state: RpcState, filter: tl.RawDialogFilter | tl.RawDialogFilterChatlist): StoredDialogFilter => ({
  kind: filter._, ...pickTrueFlags(filter, FILTER_BOOL_KEYS),
  ...(filter.titleNoanimate ? { titleNoanimate: true } : {}),
  ...('hasMyInvites' in filter && filter.hasMyInvites ? { hasMyInvites: true } : {}),
  title: encodeDialogFilterTitle(filter.title),
  ...(filter.emoticon !== undefined ? { emoticon: filter.emoticon } : {}),
  ...(filter.color !== undefined ? { color: filter.color } : {}),
  pinnedPeerIds: filter.pinnedPeers.map((p) => resolveFolderInputPeer(state, p)),
  includePeerIds: filter.includePeers.map((p) => resolveFolderInputPeer(state, p)),
  excludePeerIds: 'excludePeers' in filter ? filter.excludePeers.map((p) => resolveFolderInputPeer(state, p)) : [],
})

function makeDialogFilter(state: RpcState, id: number, stored: StoredDialogFilter): tl.TypeDialogFilter {
  const common = {
    id, title: decodeDialogFilterTitle(stored.title),
    ...(stored.titleNoanimate ? { titleNoanimate: true } : {}),
    ...(stored.emoticon !== undefined ? { emoticon: stored.emoticon } : {}),
    ...(stored.color !== undefined ? { color: stored.color } : {}),
    pinnedPeers: stored.pinnedPeerIds.map((pid) => folderInputPeer(state, pid)),
    includePeers: stored.includePeerIds.map((pid) => folderInputPeer(state, pid)),
  }
  return stored.kind === 'dialogFilterChatlist'
    ? { _: 'dialogFilterChatlist', ...common, ...(stored.hasMyInvites ? { hasMyInvites: true } : {}) }
    : { _: 'dialogFilter', ...common, ...pickTrueFlags(stored, FILTER_BOOL_KEYS), excludePeers: stored.excludePeerIds.map((pid) => folderInputPeer(state, pid)) }
}
