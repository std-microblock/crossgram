import type { tl } from '@mtcute/core'
import Long from 'long'
import { RpcError } from '@mtproto-relay/mtproto'
import type { BlockedPeerChange } from '../blocked-peers.js'
import { displayGroupConversationId } from '../conversation-members.js'
import type {
  IMConversation, IMConversationMember, IMConversationMemberModeration, IMConversationMemberPage, IMDialogPage, IMUser,
} from '../platform.js'
import { makeAdminRights } from '../projection/tl-message.js'
import { isPlaceholderUser } from '../store/codec.js'
import { unixNow } from '../util/async.js'
import { clampLimit, formatError } from '../util/json.js'
import { ensureTopics, materializeTopic } from './history.js'
import { peerNotifySettings } from './notifications.js'
import {
  clampPageLimit, dialogReferencedUserIds, directConversationUser, uniqueById,
  type MaterializedMessage, type MemberPageState, type RpcState,
} from './state.js'

const CONTACTS_SEARCH_CACHE_TTL_MS = 60_000

export interface LegacyGetForumTopicsRequest {
  _: 'channels.getForumTopics', channel: tl.TypeInputChannel, q?: string
  offsetDate: number, offsetId: number, offsetTopic: number, limit: number
}
export interface LegacyGetForumTopicsByIdRequest {
  _: 'channels.getForumTopicsByID', channel: tl.TypeInputChannel, topics: number[]
}
export interface BlockedPeerRpcChange extends BlockedPeerChange { userId: number }

export async function getContacts(state: RpcState): Promise<tl.contacts.RawContacts> {
  await state.hydrateUsers()
  const { index, platform, session } = state
  let users: tl.RawUser[]
  if (platform.getContacts) {
    const platformUsers: IMUser<any>[] = []
    let cursor: string | undefined
    do {
      const page = await platform.getContacts(session, { cursor, limit: 500 })
      platformUsers.push(...page.users)
      for (const user of page.users) index.platformUsers.set(user.id, user)
      cursor = page.nextCursor
    } while (cursor && platformUsers.length < 100_000)
    const resolved = platformUsers.filter((u) => u.id !== session.userId).sort((a, b) => a.firstName.localeCompare(b.firstName))
    await state.persistUsers(resolved)
    index.contactUserIds.clear()
    for (const user of resolved) {
      index.contactUserIds.add(user.id)
      const alias = user.displayId ?? (typeof user.metadata?.qq === 'string' ? user.metadata.qq : undefined)
      if (alias) index.contactUserIds.add(alias)
    }
    index.peerUsers.clear()
    users = resolved.map((user) => {
      index.conversations.set(user.id, { id: user.id, kind: 'direct', title: user.firstName })
      return state.makePeerUser(user)
    })
  } else {
    const direct = (await state.loadDialogPage({ limit: 500 })).dialogs
      .filter((d) => d.conversation.kind === 'direct' && d.conversation.id !== session.userId)
      .sort((a, b) => a.conversation.title.localeCompare(b.conversation.title))
    index.contactUserIds.clear()
    for (const dialog of direct) index.contactUserIds.add(dialog.conversation.id)
    index.peerUsers.clear()
    users = await Promise.all(direct.map(async (d) => {
      const profile = await state.getPlatformUser(d.conversation.id)
      if (!profile) return state.getPeerUser(d.conversation.id, d.conversation.title)
      await state.persistUsers([profile])
      return state.makePeerUser(profile)
    }))
  }
  index.contactsHydrated = true
  const result: tl.contacts.RawContacts = {
    _: 'contacts.contacts', contacts: users.map((u) => ({ _: 'contact', userId: u.id, mutual: true })), savedCount: users.length, users: uniqueById(users),
  }
  index.contactsCache = { value: result, at: Date.now() }
  return result
}

export async function getCachedContacts(state: RpcState): Promise<tl.contacts.RawContacts> {
  const cached = state.index.contactsCache
  return cached && Date.now() - cached.at < CONTACTS_SEARCH_CACHE_TTL_MS ? cached.value : state.index.contactsPending.run('contacts', () => getContacts(state))
}

export async function ensureContactsHydrated(state: RpcState): Promise<void> {
  if (state.index.contactsHydrated || !state.platform.getContacts) return
  try { await state.index.contactsHydration.run('hydrate', () => getContacts(state).then(() => undefined)) }
  catch (error) { state.options.onTrace?.('contacts hydration failed: %s', formatError(error)) }
}

export async function searchContacts(state: RpcState, req: tl.contacts.RawSearchRequest): Promise<tl.contacts.RawFound> {
  const contacts = await getCachedContacts(state)
  const query = req.q.normalize('NFKC').trim().replace(/^@/, '').toLocaleLowerCase()
  const limit = clampPageLimit(req.limit)
  if (!query || limit === 0) return { _: 'contacts.found', myResults: [], results: [], chats: [], users: [] }
  type Candidate = { peer: tl.TypePeer, label: string, searchText: string, user?: tl.RawUser, chat?: tl.TypeChat }
  const candidates: Candidate[] = []
  const restricted = Boolean(req.broadcasts || req.bots)
  if (!restricted || req.bots) {
    for (const user of contacts.users) {
      if (user._ !== 'user' || (req.bots && !user.bot)) continue
      const uid = state.index.tlToUser.get(user.id)
      const pu = uid ? state.index.platformUsers.get(uid) : undefined
      candidates.push({
        peer: { _: 'peerUser', userId: user.id }, label: [user.firstName, user.lastName].filter(Boolean).join(' '),
        searchText: peerSearchText(user.firstName, user.lastName, user.username, uid, pu?.displayId, pu?.metadata?.qq, pu?.metadata?.qqName), user,
      })
    }
  }
  if (!restricted || req.broadcasts) {
    for (const conv of state.index.conversations.values()) {
      if (conv.kind === 'direct' || state.isSubchannel(conv) || (req.broadcasts && conv.metadata?.broadcast !== true)) continue
      const chat = state.makeChat(conv)
      candidates.push({
        peer: chat._ === 'channel' || chat._ === 'channelForbidden' ? { _: 'peerChannel', channelId: chat.id } : { _: 'peerChat', chatId: chat.id },
        label: conv.title, searchText: peerSearchText(conv.title, conv.id, conv.metadata?.qq, conv.metadata?.qqName, conv.metadata?.groupCode), chat,
      })
    }
  }
  const matched = candidates
    .map((candidate) => ({ candidate, rank: peerSearchRank(candidate, query) }))
    .filter((i): i is { candidate: Candidate, rank: number } => i.rank !== undefined)
    .sort((a, b) => a.rank - b.rank || a.candidate.label.localeCompare(b.candidate.label))
    .slice(0, limit).map((i) => i.candidate)
  return {
    _: 'contacts.found', myResults: matched.map((c) => c.peer), results: [],
    chats: uniqueById(matched.flatMap((c) => c.chat ? [c.chat] : [])), users: uniqueById(matched.flatMap((c) => c.user ? [c.user] : [])),
  }
}

export async function setPeerBlocked(state: RpcState, req: tl.contacts.RawBlockRequest | tl.contacts.RawUnblockRequest, blocked: boolean): Promise<BlockedPeerRpcChange | undefined> {
  if (req.myStoriesFrom) return
  const store = state.options.blockedPeers
  if (!store) throw new RpcError(500, 'BLOCKLIST_UNAVAILABLE')
  await state.hydratePeers()
  const platformUserId = req.id._ === 'inputPeerUser' ? state.index.tlToUser.get(req.id.userId) : undefined
  if (!platformUserId || platformUserId === state.session.userId) throw new RpcError(400, 'USER_ID_INVALID')
  if (state.sync) {
    const change = blocked ? await store.block(state.sid, platformUserId, 'local') : await store.unblock(state.sid, platformUserId)
    if (change.changed) await state.sync.onLocalBlockUpdated(state.session, platformUserId, blocked)
    return { ...change, userId: state.userId(platformUserId) }
  }
  await state.platform.blockUser?.(state.session, platformUserId, blocked)
  const change = blocked ? await store.block(state.sid, platformUserId, 'local') : await store.unblock(state.sid, platformUserId)
  return { ...change, userId: state.userId(platformUserId) }
}

export async function getBlocked(state: RpcState, req: tl.contacts.RawGetBlockedRequest): Promise<tl.contacts.TypeBlocked> {
  const store = state.options.blockedPeers
  if (req.myStoriesFrom || !store) return { _: 'contacts.blocked', blocked: [], chats: [], users: [] }
  await state.hydratePeers()
  const all = await store.list(state.sid)
  const offset = Math.max(0, req.offset)
  const page = all.slice(offset, offset + clampLimit(req.limit, 0, 500))
  const users = await Promise.all(page.map((row) => state.getPeerUser(row.platformUserId)))
  const result = {
    blocked: page.map((row) => ({ _: 'peerBlocked' as const, peerId: { _: 'peerUser' as const, userId: state.userId(row.platformUserId) }, date: Math.floor(row.blockedAt.getTime() / 1000) })),
    chats: [], users: uniqueById(users),
  }
  return offset > 0 || offset + page.length < all.length ? { _: 'contacts.blockedSlice', count: all.length, ...result } : { _: 'contacts.blocked', ...result }
}

export async function resolveUsername(state: RpcState, req: tl.contacts.RawResolveUsernameRequest): Promise<tl.contacts.RawResolvedPeer> {
  const conv = (await state.systemPeers?.resolveUsername(state.session, req.username))?.peer.conversation
  if (!conv || conv.kind !== 'direct') throw new RpcError(400, 'USERNAME_NOT_OCCUPIED')
  state.index.conversations.set(conv.id, conv)
  const sourceUser = directConversationUser(conv)
  await state.persistUsers([sourceUser])
  const user = state.makePeerUser(sourceUser)
  state.index.peerUsers.set(conv.id, user)
  return { _: 'contacts.resolvedPeer', peer: { _: 'peerUser', userId: user.id }, chats: [], users: [user] }
}

export const getUsers = (state: RpcState, req: tl.users.RawGetUsersRequest): Promise<tl.TypeUser[]> =>
  Promise.all(req.id.map((input) => state.getInputUser(input)))

export async function getFullUser(state: RpcState, req: tl.users.RawGetFullUserRequest): Promise<tl.users.RawUserFull> {
  let user = await state.getInputUser(req.id)
  const peerId = state.tryResolveInputUser(req.id)
  let profile = peerId ? state.index.platformUsers.get(peerId) : undefined
  if (!profile && peerId && state.platform.getUser) profile = await state.getPlatformUser(peerId).catch(() => null) ?? undefined
  if (peerId === state.session.userId && profile && !isPlaceholderUser(profile)) {
    await state.persistUsers([profile])
    user = state.makeSelfUser(profile.avatar)
  }
  const about = profile?.about
  const commonChatsCount = peerId && peerId !== state.session.userId ? (await commonGroupConversations(state, peerId)).length : 0
  return {
    _: 'users.userFull', chats: [], users: [user],
    fullUser: {
      _: 'userFull', id: user.id, settings: { _: 'peerSettings' }, commonChatsCount,
      blocked: peerId ? state.options.blockedPeers?.isBlocked(state.sid, peerId) || undefined : undefined,
      ...(about !== undefined ? { about } : {}),
      notifySettings: await peerNotifySettings(state, peerId ?? state.session.userId),
      // 缺少 `bot_info` 会导致桌面端把 `BotInfo::inited` 保持为 false 并循环拉取 `users.getFullUser`。
      ...(user._ === 'user' && user.bot === true ? { botInfo: { _: 'botInfo', ...(about ? { description: about } : {}) } } : {}),
    },
  }
}

export async function getCommonChats(state: RpcState, req: tl.messages.RawGetCommonChatsRequest): Promise<tl.messages.TypeChats> {
  await state.getInputUser(req.userId)
  const peerId = state.tryResolveInputUser(req.userId)
  if (!peerId || peerId === state.session.userId) return { _: 'messages.chats', chats: [] }
  const all = await commonGroupConversations(state, peerId)
  const maxId = Number.isFinite(req.maxId) && req.maxId > 0 ? req.maxId : 0
  const chats = (maxId > 0 ? all.filter((c) => state.peerId(c.id) < maxId) : all)
    .slice(0, req.limit > 0 ? clampPageLimit(req.limit) : 100).map((c) => state.makeChat(c))
  return maxId > 0 || chats.length < all.length ? { _: 'messages.chatsSlice', count: all.length, chats } : { _: 'messages.chats', chats }
}

export async function getPeerSettings(state: RpcState, req: tl.messages.RawGetPeerSettingsRequest): Promise<tl.messages.RawPeerSettings> {
  const peerId = state.resolvePeer(req.peer)
  const conv = state.conversation(peerId)
  return {
    _: 'messages.peerSettings',
    settings: { _: 'peerSettings', blockContact: conv.kind === 'direct' ? !state.options.blockedPeers?.isBlocked(state.sid, peerId) || undefined : undefined },
    chats: state.chatList(conv), users: conv.kind === 'direct' ? [await state.getPeerUser(peerId)] : [],
  }
}

export async function getFullChannel(state: RpcState, req: tl.channels.RawGetFullChannelRequest): Promise<tl.messages.RawChatFull> {
  const conv = state.resolveChannel(req.channel)
  const [pts, reactionContext, notifySettings, dialogRows, folderState] = await Promise.all([
    state.channelPts(conv),
    state.platform.getAvailableReactions?.(state.session, { conversationId: conv.id }),
    peerNotifySettings(state, conv.id),
    state.store.readDialogs(state.sid, [conv.id]),
    state.options.dialogFolders?.getPeerFolder(state.sid, conv.id),
  ])
  const dialog = dialogRows[0]
  const unreadCount = dialog?.unreadCount ?? 0
  const topProjected = dialog?.lastMessage
    ? await state.store.findProjectedByPlatformId(state.sid, conv.id, dialog.lastMessage.id)
    : undefined
  const topMsgId = topProjected ? Math.max(...topProjected.parts.map((p) => p.tlMessageId)) : 0
  let readInboxMaxId = unreadCount > 0 ? 0 : topMsgId
  if (unreadCount > 0 && dialog?.readInboxMaxMessage) {
    const boundary = await state.store.findProjectedByPlatformId(state.sid, conv.id, dialog.readInboxMaxMessage.id)
    readInboxMaxId = boundary ? Math.max(...boundary.parts.map((p) => p.tlMessageId)) : 0
  }
  const folderId = folderState?.folderId === 1 ? 1 : undefined
  return {
    _: 'messages.chatFull', chats: [state.makeChat(conv)], users: [state.makeSelfUser()],
    fullChat: {
      _: 'channelFull', id: state.peerId(conv.id), about: '', canViewParticipants: true,
      participantsCount: Number(conv.metadata?.participantsCount ?? 0), readInboxMaxId, readOutboxMaxId: topMsgId, unreadCount,
      ...(folderId !== undefined ? { folderId } : {}),
      chatPhoto: { _: 'photoEmpty', id: Long.ZERO }, notifySettings, botInfo: [], pts,
      availableReactions: state.reactions?.chatReactions(conv.id, reactionContext),
    },
  }
}

export const getChannels = async (state: RpcState, req: tl.channels.RawGetChannelsRequest): Promise<tl.messages.RawChats> =>
  ({ _: 'messages.chats', chats: uniqueById(req.id.map((ch) => state.makeChat(state.resolveChannel(ch)))) })

export async function getForumTopics(
  state: RpcState, req: tl.messages.RawGetForumTopicsRequest | tl.messages.RawGetForumTopicsByIDRequest,
): Promise<tl.messages.RawForumTopics> {
  const parentId = state.resolvePeer(req.peer)
  const parent = state.conversation(parentId)
  if (parent.kind !== 'channel') throw new RpcError(400, 'CHANNEL_FORUM_MISSING')
  let count: number
  let page: Array<{ topic: tl.RawForumTopic, top: MaterializedMessage }>
  const q = req._ === 'messages.getForumTopics' ? req.q?.toLowerCase() : undefined
  if (req._ === 'messages.getForumTopics' && state.platform.getSubdialogs) {
    if (req.offsetTopic && !state.index.topicToConversation.has(req.offsetTopic)) await ensureTopics(state, parentId)
    const loaded = await loadSubdialogPage(state, parentId, { limit: clampPageLimit(req.limit), afterId: req.offsetTopic ? state.index.topicToConversation.get(req.offsetTopic) : undefined })
    page = await Promise.all(loaded.dialogs.map((d) => d.conversation).filter((c) => !q || c.title.toLowerCase().includes(q)).map((c) => materializeTopic(state, parent, c)))
    count = loaded.total ?? page.length
  } else {
    await ensureTopics(state, parentId)
    const children = state.subchannels(parentId)
    const selected = req._ === 'messages.getForumTopicsByID'
      ? children.filter((c) => req.topics.includes(state.index.conversationToTopic.get(c.id) ?? -1))
      : children.filter((c) => !q || c.title.toLowerCase().includes(q))
    const materialized = await Promise.all(selected.map((c) => materializeTopic(state, parent, c)))
    const offset = req._ === 'messages.getForumTopics' ? Math.max(0, materialized.findIndex((i) => i.topic.id === req.offsetTopic) + 1) : 0
    page = materialized.slice(offset, offset + (req._ === 'messages.getForumTopics' ? clampPageLimit(req.limit) : materialized.length))
    count = materialized.length
  }
  const [users, pts, projected] = await Promise.all([state.messageSenders(page.map((i) => i.top.source)), state.channelPts(parent), state.projectMessages(page.map((i) => i.top))])
  return {
    _: 'messages.forumTopics', count, topics: page.map((i) => i.topic), messages: projected.messages,
    chats: uniqueById([state.makeChat(parent), ...projected.chats]), users: uniqueById([...users, state.makeSelfUser()]), pts,
  }
}

export async function getLegacyForumTopics(state: RpcState, req: LegacyGetForumTopicsRequest | LegacyGetForumTopicsByIdRequest): Promise<tl.messages.RawForumTopics> {
  if (req.channel._ !== 'inputChannel') throw new RpcError(400, 'CHANNEL_INVALID')
  await state.hydratePeers()
  const peer: tl.RawInputPeerChannel = { _: 'inputPeerChannel', channelId: req.channel.channelId, accessHash: req.channel.accessHash }
  return getForumTopics(state, req._ === 'channels.getForumTopics'
    ? { _: 'messages.getForumTopics', peer, q: req.q, offsetDate: req.offsetDate, offsetId: req.offsetId, offsetTopic: req.offsetTopic, limit: req.limit }
    : { _: 'messages.getForumTopicsByID', peer, topics: req.topics })
}

export async function getChannelParticipant(state: RpcState, req: tl.channels.RawGetParticipantRequest): Promise<tl.channels.RawChannelParticipant> {
  const conv = state.resolveChannel(req.channel)
  const userId = req.participant._ === 'inputPeerSelf' || req.participant._ === 'inputPeerUser' ? state.tryResolveInputPeerUser(req.participant) : undefined
  const member = userId ? await findMember(state, conv.id, userId) : undefined
  if (!member) throw new RpcError(400, 'USER_NOT_PARTICIPANT')
  const groupId = displayGroupConversationId(conv)
  if (groupId) await state.options.conversationMembers?.recordMembers(state.sid, groupId, [member.user.id], 'member-list')
  return { _: 'channels.channelParticipant', participant: makeChannelParticipant(state, member), chats: [state.makeChat(conv)], users: [state.makeMemberUser(member)] }
}

export async function getChannelParticipants(state: RpcState, req: tl.channels.RawGetParticipantsRequest): Promise<tl.channels.RawChannelParticipants> {
  const conv = state.resolveChannel(req.channel)
  const offset = Math.max(0, req.offset), limit = Math.max(0, req.limit)
  const mentionQuery = req.filter._ === 'channelParticipantsMentions' ? req.filter.q?.trim() : undefined
  let members: IMConversationMember<any>[], count: number
  if (req.filter._ === 'channelParticipantsRecent' || (req.filter._ === 'channelParticipantsMentions' && !mentionQuery)) {
    const page = await memberPage(state, conv.id, offset, limit)
    members = page.members
    count = page.total ?? (Number(conv.metadata?.participantsCount ?? 0) || offset + members.length + (page.nextCursor ? 1 : 0))
  } else {
    let all = await allMembers(state, conv.id)
    if (req.filter._ === 'channelParticipantsAdmins') all = all.filter((m) => m.role === 'owner' || m.role === 'administrator')
    else if (req.filter._ === 'channelParticipantsSearch' || req.filter._ === 'channelParticipantsMentions') {
      const q = (req.filter.q ?? '').trim().replace(/^@/, '').toLocaleLowerCase()
      all = all.filter((m) => memberSearchText(m).includes(q))
    } else all = []
    count = all.length
    members = all.slice(offset, offset + limit)
  }
  return {
    _: 'channels.channelParticipants', count, participants: members.map((m) => makeChannelParticipant(state, m)),
    chats: [state.makeChat(conv)], users: members.map((m) => state.makeMemberUser(m)),
  }
}

export async function editChannelAdmin(state: RpcState, req: tl.channels.RawEditAdminRequest): Promise<tl.TypeUpdates> {
  const { conv, targetId, target } = await requireModerationTarget(
    state, req.channel, Boolean(state.platform.setConversationMemberRole && state.platform.capabilities.members?.updateRoles === true),
    'manageAdministrators', state.tryResolveInputUser(req.userId),
  )
  const role = Object.entries(req.adminRights).some(([k, v]) => k !== '_' && v === true) ? 'administrator' : 'member'
  await state.platform.setConversationMemberRole!(state.session, { id: conv.id }, targetId, role)
  state.index.memberPages.delete(conv.id)
  return state.updates(conv, [], unixNow(), [state.makeMemberUser({ ...target, role })])
}

export async function editChannelBanned(state: RpcState, req: tl.channels.RawEditBannedRequest): Promise<tl.TypeUpdates> {
  const { conv, targetId, target } = await requireModerationTarget(
    state, req.channel, Boolean(state.platform.moderateConversationMember), 'manageMembers', state.tryResolveInputPeerUser(req.participant, false),
  )
  const rights = req.bannedRights, now = unixNow()
  const action: IMConversationMemberModeration = rights.viewMessages ? { type: 'kick', rejectAddRequest: rights.untilDate === 0 }
    : rights.sendMessages && (rights.untilDate === 0 || rights.untilDate > now) ? { type: 'mute', untilDate: rights.untilDate || 0x7fff_ffff }
    : { type: 'unmute' }
  await state.platform.moderateConversationMember!(state.session, { id: conv.id }, targetId, action)
  state.index.memberPages.delete(conv.id)
  if (action.type === 'kick') {
    const groupId = displayGroupConversationId(conv)
    if (groupId) await state.options.conversationMembers?.removeMember(state.sid, groupId, targetId)
  }
  return state.updates(conv, [], now, [state.makeMemberUser(target)])
}

export async function getSendAs(state: RpcState, req: tl.channels.RawGetSendAsRequest): Promise<tl.channels.RawSendAsPeers> {
  state.resolvePeer(req.peer)
  return { _: 'channels.sendAsPeers', peers: [{ _: 'sendAsPeer', peer: { _: 'peerUser', userId: state.index.selfId } }], chats: [], users: [state.makeSelfUser()] }
}

export async function hasSelfMemberPermission(state: RpcState, conversationId: string, permission: 'editAnyMessage' | 'deleteAnyMessage'): Promise<boolean> {
  return state.conversation(conversationId).kind !== 'direct' && (await findMember(state, conversationId, state.session.userId))?.permissions?.[permission] === true
}

export async function allMembers(state: RpcState, conversationId: string): Promise<IMConversationMember<any>[]> {
  return state.platform.capabilities.members?.list && state.platform.getConversationMembers ? [...(await loadMemberPage(state, conversationId, 10_000)).members] : []
}

async function memberPage(state: RpcState, conversationId: string, offset: number, limit: number): Promise<IMConversationMemberPage<any>> {
  if (!state.platform.capabilities.members?.list || !state.platform.getConversationMembers || limit <= 0) return { members: [] }
  const page = await loadMemberPage(state, conversationId, Math.min(10_000, offset + limit))
  const members = page.members.slice(offset, offset + limit)
  const next = offset + members.length
  return { members, total: page.total ?? (page.complete ? page.members.length : undefined), nextCursor: next < page.members.length || !page.complete ? String(next) : undefined }
}

async function findMember(state: RpcState, conversationId: string, userId: string): Promise<IMConversationMember<any> | undefined> {
  return state.platform.getConversationMember
    ? (await state.platform.getConversationMember(state.session, { id: conversationId }, userId)) ?? undefined
    : (await allMembers(state, conversationId)).find((m) => m.user.id === userId)
}

async function requireModerationTarget(
  state: RpcState, channel: tl.TypeInputChannel, supported: boolean, permission: 'manageAdministrators' | 'manageMembers', targetId: string | undefined,
) {
  const conv = state.resolveChannel(channel)
  if (!supported) throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
  const actor = await state.platform.getConversationMember?.(state.session, { id: conv.id }, state.session.userId)
  if (!actor || (actor.role !== 'owner' && actor.permissions[permission] !== true)) throw new RpcError(400, 'CHAT_ADMIN_REQUIRED')
  if (!targetId || targetId === state.session.userId) throw new RpcError(400, 'USER_ID_INVALID')
  const target = await findMember(state, conv.id, targetId)
  if (!target) throw new RpcError(400, 'USER_NOT_PARTICIPANT')
  if (target.role === 'owner') throw new RpcError(400, 'USER_CREATOR')
  return { conv, targetId, target }
}

async function loadMemberPage(state: RpcState, conversationId: string, endOffset: number): Promise<MemberPageState> {
  let pageState = state.index.memberPages.get(conversationId)
  if (!pageState) state.index.memberPages.set(conversationId, pageState = { members: [], complete: false, seenCursors: new Set() })
  const requestedEnd = Math.min(10_000, Math.max(0, endOffset))
  while (!pageState.complete && pageState.members.length < requestedEnd) {
    const active = state.index.pendingMemberPages.get(conversationId)
    if (active) { await active; continue }
    await state.index.pendingMemberPages.run(conversationId, () => loadNextMemberPage(state, conversationId, pageState!, requestedEnd))
  }
  return pageState
}

async function loadNextMemberPage(state: RpcState, conversationId: string, pageState: MemberPageState, requestedEnd: number): Promise<void> {
  const cursor = pageState.nextCursor
  // 每次至少拉取 100 名成员并缓存多出部分，防止上游短页被 Android 客户端误判为最后一页。
  const page = await state.platform.getConversationMembers!(
    state.session, { id: conversationId }, { cursor, limit: Math.min(500, Math.max(100, requestedEnd - pageState.members.length)) },
  )
  pageState.members.push(...page.members)
  pageState.total = page.total ?? pageState.total
  const next = page.nextCursor
  const repeated = Boolean(next && (next === cursor || pageState.seenCursors.has(next)))
  if (!next || !page.members.length || repeated || (pageState.total !== undefined && pageState.members.length >= pageState.total)) {
    pageState.complete = true
    pageState.nextCursor = undefined
  } else {
    pageState.nextCursor = next
    pageState.seenCursors.add(next)
  }
  await state.persistUsers(page.members.map((m) => m.user))
  const groupId = displayGroupConversationId(state.index.conversations.get(conversationId))
  const memberStore = state.options.conversationMembers
  if (!groupId || !memberStore) return
  if (pageState.complete && !repeated && pageState.members.length > 0) await memberStore.reconcileConversationMembers(state.sid, groupId, pageState.members.map((m) => m.user.id))
  else if (page.members.length > 0) await memberStore.recordMembers(state.sid, groupId, page.members.map((m) => m.user.id), 'member-list')
}

async function commonGroupConversations(state: RpcState, peerId: string): Promise<IMConversation[]> {
  if (!peerId || peerId === state.session.userId) return []
  const candidates = new Set<string>(await state.options.conversationMembers?.listUserConversations(state.sid, peerId) ?? [])
  for (const [cid, ps] of state.index.memberPages) if (ps.members.some((m) => m.user.id === peerId)) candidates.add(cid)
  if (state.platform.getCommonConversations) {
    for (const id of await state.platform.getCommonConversations(state.session, peerId).catch(() => [])) candidates.add(id)
  }
  const loadConv = async (id: string) => {
    let conv = state.index.conversations.get(id)
    if (!conv && (conv = await state.store.getConversation(state.sid, id))) state.trackConversation(conv)
    return conv
  }
  const resolved = new Map<string, IMConversation>()
  for (const rawId of candidates) {
    let conv = await loadConv(rawId)
    const groupId = conv && displayGroupConversationId(conv)
    if (!conv || !groupId) continue
    if (groupId !== conv.id) {
      const parent = await loadConv(groupId)
      if (!parent || displayGroupConversationId(parent) !== parent.id) continue
      conv = parent
    }
    if (!state.isSubchannel(conv)) resolved.set(conv.id, conv)
  }
  return [...resolved.values()].sort((a, b) => state.peerId(b.id) - state.peerId(a.id))
}

async function loadSubdialogPage(state: RpcState, parentId: string, query: { limit?: number, afterId?: string }): Promise<IMDialogPage> {
  if (!state.platform.getSubdialogs) return { dialogs: [], total: 0 }
  const page = await state.data.getSubdialogsPage(parentId, query)
  state.recordDialogPage(page, false)
  await state.syncStoredUsers(page.dialogs.flatMap(dialogReferencedUserIds))
  return page
}

function makeChannelParticipant(state: RpcState, member: IMConversationMember<any>): tl.TypeChannelParticipant {
  const self = member.user.id === state.session.userId, selfId = state.index.selfId
  const userId = self ? selfId : state.userId(member.user.id)
  const date = member.joinedAt ?? 0, rank = member.title
  if (member.role === 'owner') return { _: 'channelParticipantCreator', userId, adminRights: makeAdminRights(member.permissions, true), rank }
  if (member.role === 'administrator') return { _: 'channelParticipantAdmin', self: self || undefined, userId, promotedBy: selfId, date, adminRights: makeAdminRights(member.permissions), rank }
  return self ? { _: 'channelParticipantSelf', userId, inviterId: selfId, date, rank } : { _: 'channelParticipant', userId, date, rank }
}

const peerSearchText = (...values: unknown[]): string => values
  .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
  .flatMap((v) => { const s = String(v).normalize('NFKC').toLocaleLowerCase(); return s.startsWith('@') ? [s, s.slice(1)] : [s] })
  .join(' ')

function peerSearchRank(candidate: { label: string, searchText: string }, query: string): number | undefined {
  const label = candidate.label.normalize('NFKC').toLocaleLowerCase()
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  if (candidate.searchText.includes(query)) return 2
  const terms = query.split(/\s+/).filter(Boolean)
  return terms.length > 1 && terms.every((t) => candidate.searchText.includes(t)) ? 3 : undefined
}

const memberSearchText = (m: IMConversationMember<any>): string =>
  peerSearchText(m.user.firstName, m.user.lastName, m.user.username, m.user.displayId, m.title, m.user.metadata?.qq, m.user.metadata?.qqName)
