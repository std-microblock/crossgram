import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { formatError, readStreamRange, unixNow, type BridgeSessionState } from '@mtproto-relay/bridge'
import { RpcError, type RpcResult, type ServerRpcContext } from '@mtproto-relay/mtproto'
import { parseBundleUsername, transcriptPhotoChatId } from './address.js'
import type { BundleRecord, MergedForwardProjection, ProjectedBundle } from './projection.js'
import {
  TRANSCRIPT_MESSAGE_ID_BASE, inputMessageId, messageDate, searchTranscript,
  selectTranscriptPage, transcriptDialog, uniqueById,
} from './transcript.js'

export async function routeMergedForwardRpc(
  ctx: Context,
  projection: MergedForwardProjection,
  rpc: ServerRpcContext,
  request: tl.RpcMethod,
): Promise<RpcResult | undefined> {
  const resolveState = () => ctx.mtprotoBridge.resolveSession(rpc)
  const loadChat = async (state: BridgeSessionState, record: BundleRecord, ignoreSnapshotError = false) => {
    const snapshots = ignoreSnapshotError
      ? await projection.loadSnapshots(state, record).catch(() => [])
      : await projection.loadSnapshots(state, record)
    return projection.makeChat(record, snapshots, await projection.loadAvatar(state, record))
  }
  const lookupPeer = async (peer: tl.TypeInputPeer) => {
    if (peer._ !== 'inputPeerChat') return
    const state = await resolveState()
    const record = await projection.lookup(state, peer.chatId)
    return record ? { state, record } : undefined
  }

  switch (request._) {
    case 'upload.getFile': {
      if (!projection.mightServeLocation(request.location)) return
      const offset = Number(request.offset)
      if (!Number.isFinite(offset) || offset < 0 || request.limit <= 0) return
      const state = await resolveState()
      let entry = projection.resolveAvatarLocation(state.session.platformSessionId, request.location)
      if (!entry) {
        const chatId = transcriptPhotoChatId(request.location)
        const record = chatId === undefined ? undefined : await projection.lookup(state, chatId)
        if (record) {
          projection.makeChat(record, [], await projection.loadAvatar(state, record))
          entry = projection.resolveAvatarLocation(state.session.platformSessionId, request.location)
        }
      }
      if (!entry || !state.platform.downloadMedia) return
      const bytes = await readStreamRange(
        state.platform.downloadMedia(state.session, entry.media, { offset, limit: request.limit }),
        0, request.limit,
      )
      return {
        _: 'upload.file',
        type: offset === 0 ? avatarStorageFileType(bytes) : { _: 'storage.fileUnknown' },
        mtime: unixNow(), bytes,
      }
    }
    case 'contacts.resolveUsername': {
      if (parseBundleUsername(request.username) === undefined) return
      const state = await resolveState()
      let record: BundleRecord | undefined
      try {
        record = await projection.resolveUsername(state, request.username, { strict: true })
      } catch (error) {
        // 瞬时故障回 500 以便客户端重试，避免被当成 USERNAME_NOT_OCCUPIED 永久缓存成死链。
        ctx.logger.warn('merged-forward resolveUsername failed username=%s error=%s', request.username, formatError(error))
        throw new RpcError(500, 'MERGED_FORWARD_UNAVAILABLE')
      }
      if (!record) return
      return {
        _: 'contacts.resolvedPeer', peer: { _: 'peerChat', chatId: record.chatId },
        chats: [await loadChat(state, record, true)], users: [],
      }
    }
    case 'messages.getFullChat': {
      const state = await resolveState()
      const record = await projection.lookup(state, request.chatId)
      if (!record) return
      return projection.makeFullChat(record, await projection.loadSnapshots(state, record), await projection.loadAvatar(state, record))
    }
    case 'messages.readHistory': {
      if (!await lookupPeer(request.peer)) return
      return { _: 'messages.affectedMessages', pts: 0, ptsCount: 0 }
    }
    case 'messages.getScheduledHistory': {
      const found = await lookupPeer(request.peer)
      if (!found) return
      return { _: 'messages.messages', messages: [], topics: [], chats: [await loadChat(found.state, found.record)], users: [] }
    }
    case 'messages.getPeerSettings': {
      const found = await lookupPeer(request.peer)
      if (!found) return
      return { _: 'messages.peerSettings', settings: { _: 'peerSettings' }, chats: [await loadChat(found.state, found.record)], users: [] }
    }
    case 'messages.getHistory': {
      const found = await lookupPeer(request.peer)
      if (!found) return
      const bundle = await projection.materialize(found.state, found.record)
      return {
        _: 'messages.messagesSlice', count: bundle.messages.length,
        messages: selectTranscriptPage(bundle.messages, request), topics: [],
        chats: bundle.chats, users: bundle.users,
      }
    }
    case 'messages.search': {
      if (request.filter._ !== 'inputMessagesFilterEmpty' || request.fromId || request.topMsgId || request.savedPeerId || request.savedReaction) return
      const found = await lookupPeer(request.peer)
      if (!found) return
      const bundle = await projection.materialize(found.state, found.record)
      const matches = searchTranscript(bundle.messages, request.q).filter((message) =>
        (request.minDate <= 0 || messageDate(message) >= request.minDate)
        && (request.maxDate <= 0 || messageDate(message) <= request.maxDate))
      return {
        _: 'messages.messagesSlice', count: matches.length,
        messages: selectTranscriptPage(matches, request), topics: [],
        chats: bundle.chats, users: bundle.users,
      }
    }
    case 'messages.getPeerDialogs': {
      const state = await resolveState()
      const records = (await Promise.all(request.peers.map(async (item, index) => {
        if (item._ !== 'inputDialogPeer' || item.peer._ !== 'inputPeerChat') return undefined
        const record = await projection.lookup(state, item.peer.chatId)
        return record ? { index, record } : undefined
      }))).filter((entry): entry is { index: number, record: BundleRecord } => entry !== undefined)
      if (!records.length) return
      const virtualByIndex = new Map(records.map((entry) => [entry.index, entry.record]))
      const ordinaryPeers = request.peers.filter((_item, index) => !virtualByIndex.has(index))
      const [projectedChats, ordinary] = await Promise.all([
        Promise.all(records.map(({ record }) => loadChat(state, record))),
        ordinaryPeers.length ? state.dialogs.getPeerDialogs({ ...request, peers: ordinaryPeers }) : undefined,
      ])
      let cursor = 0
      const dialogs: tl.TypeDialog[] = []
      for (let index = 0; index < request.peers.length; index++) {
        const record = virtualByIndex.get(index)
        if (record) dialogs.push(transcriptDialog(record.chatId))
        else if (request.peers[index]?._ === 'inputDialogPeer') {
          const next = ordinary?.dialogs[cursor++]
          if (next) dialogs.push(next)
        }
      }
      return {
        _: 'messages.peerDialogs', dialogs,
        messages: ordinary?.messages ?? [],
        chats: uniqueById([...(ordinary?.chats ?? []), ...projectedChats]),
        users: ordinary?.users ?? [],
        state: ordinary?.state ?? { _: 'updates.state', pts: 0, qts: 0, date: 0, seq: 0, unreadCount: 0 },
      }
    }
    case 'messages.getMessages':
      return getVirtualMessages(ctx, projection, resolveState, request)
  }
}

async function getVirtualMessages(
  ctx: Context,
  projection: MergedForwardProjection,
  resolveState: () => Promise<BridgeSessionState>,
  request: tl.messages.RawGetMessagesRequest,
): Promise<tl.messages.RawMessages | undefined> {
  const requestedIds = request.id.map(inputMessageId)
  const candidateIds = [...new Set(requestedIds.filter((id) => id >= TRANSCRIPT_MESSAGE_ID_BASE))]
  if (!candidateIds.length) return
  const state = await resolveState()
  const cached = [...projection.records(state.session.platformSessionId)]
  if (!cached.length) return

  // 仅按已加载快照的 ID 集合匹配属主：未命中与重号均不触发物化，只物化唯一属主对应的转发。
  const owners = new Map<number, BundleRecord[]>()
  await Promise.all(cached.map(async (record) => {
    const ids = await projection.knownMessageIds(record)
    if (!ids) return
    for (const id of candidateIds) {
      if (!ids.has(id)) continue
      const list = owners.get(id) ?? []
      list.push(record)
      owners.set(id, list)
    }
  }))
  if (!owners.size) return

  const claimed = new Set<number>()
  const toMaterialize = new Set<BundleRecord>()
  const uniqueOwners = new Map<number, BundleRecord>()
  for (const [id, list] of owners) {
    if (list.length > 1) {
      claimed.add(id)
      ctx.logger.warn('merged-forward messages.getMessages ambiguous id=%d chats=%s', id, list.map((r) => r.chatId).join(','))
    } else {
      uniqueOwners.set(id, list[0]!)
      toMaterialize.add(list[0]!)
    }
  }

  const materialized = new Map<BundleRecord, ProjectedBundle>()
  await Promise.all([...toMaterialize].map(async (record) => {
    const bundle = await projection.materialize(state, record).catch(() => undefined)
    if (bundle) materialized.set(record, bundle)
  }))

  const byId = new Map<number, tl.TypeMessage>()
  for (const [id, record] of uniqueOwners) {
    const message = materialized.get(record)?.messages.find((item) => item.id === id)
    if (message) {
      claimed.add(id)
      byId.set(id, message)
    }
  }
  if (!claimed.size) return

  const ordinaryInputs = request.id.filter((input) => !claimed.has(inputMessageId(input)))
  const ordinary = ordinaryInputs.length ? await state.dialogs.getMessages({ ...request, id: ordinaryInputs }) : undefined
  const ordinarySlice = ordinary && ordinary._ !== 'messages.messagesNotModified' ? ordinary : undefined
  for (const message of ordinarySlice?.messages ?? []) byId.set(message.id, message)
  return {
    _: 'messages.messages',
    messages: requestedIds.map((id) => byId.get(id) ?? { _: 'messageEmpty', id }),
    topics: [],
    chats: uniqueById([...(ordinarySlice?.chats ?? []), ...[...materialized.values()].flatMap((b) => b.chats)]),
    users: uniqueById([...(ordinarySlice?.users ?? []), ...[...materialized.values()].flatMap((b) => b.users)]),
  }
}

function avatarStorageFileType(bytes: Uint8Array): tl.storage.TypeFileType {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { _: 'storage.filePng' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { _: 'storage.fileJpeg' }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return { _: 'storage.fileWebp' }
  return { _: 'storage.fileUnknown' }
}
