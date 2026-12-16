import type { tl } from '@mtcute/core'
import { RpcError } from '@mtproto-relay/mtproto'
import type { NotificationTarget } from '../notification-settings.js'
import type { IMConversation } from '../platform.js'
import { unixNow } from '../util/async.js'
import { formatError } from '../util/json.js'
import { inputPeerId, uniqueById, type RpcState } from './state.js'

const MASK_NOTIFY = 1
const MASK_ASSISTANT = 2
const MASK_RECEIVE = 4

export const resolveConversationNotificationPolicy = (state: RpcState, conversation?: IMConversation) =>
  conversation ? state.platform.resolveNotificationPolicy?.(conversation) : undefined

export const effectiveFolderId = (state: RpcState, conversation: IMConversation, archivedPeerIds: ReadonlySet<string>): 0 | 1 =>
  resolveConversationNotificationPolicy(state, conversation)?.folderId ?? (archivedPeerIds.has(conversation.id) ? 1 : 0)

export const folderMask = (folderId: 0 | 1): number => folderId === 1 ? MASK_ASSISTANT : MASK_NOTIFY

export async function syncConversationNotificationMask(state: RpcState, peerId: string, mask: number, skipIfUnchanged = false): Promise<void> {
  const conversation = state.index.conversations.get(peerId)
  const current = conversation?.metadata?.qqGroupMsgMask
  if (conversation?.kind !== 'group' || typeof current !== 'number' || !state.platform.setConversationNotificationMask) return
  if (skipIfUnchanged && current === mask) return
  try {
    await state.platform.setConversationNotificationMask(state.session, peerId, mask)
    state.index.conversations.set(peerId, { ...conversation, metadata: { ...conversation.metadata, qqGroupMsgMask: mask } })
  } catch (error) {
    state.options.onTrace?.('group mask sync failed: peer=%s mask=%d error=%s', peerId, mask, formatError(error))
  }
}

export async function getNotifySettings(state: RpcState, req: tl.account.RawGetNotifySettingsRequest): Promise<tl.RawPeerNotifySettings> {
  return effectiveNotifySettings(state, await notificationTarget(state, req.peer))
}

export async function updateNotifySettings(state: RpcState, req: tl.account.RawUpdateNotifySettingsRequest): Promise<{ settings: tl.RawPeerNotifySettings, peer: tl.TypeNotifyPeer }> {
  const target = await notificationTarget(state, req.peer)
  await state.options.notificationSettings?.update(state.sid, target, req.settings)
  if (target.type === 'peer') {
    await syncConversationNotificationMask(state, target.peerId, req.settings.muteUntil ? MASK_RECEIVE : MASK_NOTIFY)
  }
  return { settings: await effectiveNotifySettings(state, target), peer: notifyPeer(state, target) }
}

const makeNotifyUpdate = async (state: RpcState, target: NotificationTarget): Promise<tl.RawUpdateNotifySettings> => ({
  _: 'updateNotifySettings', peer: notifyPeer(state, target), notifySettings: await effectiveNotifySettings(state, target),
})

export async function getNotifyExceptions(state: RpcState, req: tl.account.RawGetNotifyExceptionsRequest): Promise<tl.RawUpdates> {
  const requested = req.peer ? await notificationTarget(state, req.peer) : undefined
  const overrides = await state.options.notificationSettings?.listOverrides(state.sid) ?? []
  const selected = overrides.filter(({ target, settings }) => {
    if (requested && !targetMatches(state, target, requested)) return false
    const sound = settings.otherSound !== undefined
    const stories = settings.storiesMuted !== undefined || settings.storiesHideSender !== undefined || settings.storiesOtherSound !== undefined
    return (req.compareSound || req.compareStories) ? Boolean((req.compareSound && sound) || (req.compareStories && stories)) : true
  })
  const users: tl.RawUser[] = [], chats: tl.TypeChat[] = []
  for (const { target } of selected) {
    const conv = state.conversation(target.peerId)
    if (conv.kind === 'direct') users.push(await state.getPeerUser(target.peerId))
    else chats.push(state.makeChat(conv))
  }
  return {
    _: 'updates', updates: await Promise.all(selected.map(({ target }) => makeNotifyUpdate(state, target))),
    users: uniqueById(users), chats: uniqueById(chats), date: unixNow(), seq: 0,
  }
}

export async function resetNotifySettings(state: RpcState): Promise<tl.RawUpdateNotifySettings[]> {
  const store = state.options.notificationSettings
  if (!store) return []
  const overrides = await store.listOverrides(state.sid)
  await store.reset(state.sid)
  const targets: NotificationTarget[] = [{ type: 'users' }, { type: 'chats' }, { type: 'broadcasts' }, ...overrides.map(({ target }) => target)]
  return Promise.all(targets.map((target) => makeNotifyUpdate(state, target)))
}

export async function effectiveNotifySettings(state: RpcState, target: NotificationTarget): Promise<tl.RawPeerNotifySettings> {
  const store = state.options.notificationSettings
  const persisted = await store?.get(state.sid, target) ?? { _: 'peerNotifySettings' as const }
  // 平台策略仅作为未显式覆盖时的默认静音值，避免覆盖用户在 Telegram 中设置的静音。
  const policy = target.type === 'peer' && persisted.muteUntil === undefined
    ? resolveConversationNotificationPolicy(state, state.index.conversations.get(target.peerId)) : undefined
  const merged = policy ? { ...persisted, muteUntil: policy.muteUntil } : persisted
  if (target.type !== 'peer' || !store) return merged
  // 客户端将缺省字段视为未知并反复重拉，需合并所属分类默认配置。
  const conv = state.conversation(target.peerId)
  const category: NotificationTarget = conv.kind === 'direct' ? { type: 'users' } : conv.metadata?.broadcast === true ? { type: 'broadcasts' } : { type: 'chats' }
  return { ...(await store.get(state.sid, category)), ...merged }
}

export const peerNotifySettings = (state: RpcState, peerId: string): Promise<tl.RawPeerNotifySettings> =>
  effectiveNotifySettings(state, { type: 'peer', peerId })
export const topicNotifySettings = (state: RpcState, peerId: string, topMsgId: number): Promise<tl.RawPeerNotifySettings> =>
  state.options.notificationSettings?.get(state.sid, { type: 'topic', peerId, topMsgId }) ?? Promise.resolve({ _: 'peerNotifySettings' })

async function notificationTarget(state: RpcState, peer: tl.TypeInputNotifyPeer): Promise<NotificationTarget> {
  if (peer._ === 'inputNotifyUsers') return { type: 'users' }
  if (peer._ === 'inputNotifyChats') return { type: 'chats' }
  if (peer._ === 'inputNotifyBroadcasts') return { type: 'broadcasts' }
  if (peer._ === 'inputNotifyCommunity') throw new RpcError(400, 'PEER_ID_INVALID')
  const peerId = await resolveNotificationPeer(state, peer.peer)
  return peer._ === 'inputNotifyForumTopic' ? { type: 'topic', peerId, topMsgId: peer.topMsgId } : { type: 'peer', peerId }
}

async function resolveNotificationPeer(state: RpcState, peer: tl.TypeInputPeer): Promise<string> {
  if (peer._ === 'inputPeerSelf') return state.session.userId
  if (peer._ !== 'inputPeerUser') return state.resolvePeer(peer)
  const userId = await state.resolveUserByTlId(inputPeerId(peer))
  if (!userId || state.conversation(userId).kind !== 'direct') throw new RpcError(400, 'PEER_ID_INVALID')
  return userId
}

function targetMatches(state: RpcState, target: Extract<NotificationTarget, { type: 'peer' | 'topic' }>, requested: NotificationTarget): boolean {
  if (requested.type === 'peer') return target.type === 'peer' && target.peerId === requested.peerId
  if (requested.type === 'topic') return target.type === 'topic' && target.peerId === requested.peerId && target.topMsgId === requested.topMsgId
  const conv = state.conversation(target.peerId)
  if (requested.type === 'users') return conv.kind === 'direct'
  const broadcast = conv.metadata?.broadcast === true
  return requested.type === 'broadcasts' ? broadcast : conv.kind !== 'direct' && !broadcast
}

function notifyPeer(state: RpcState, target: NotificationTarget): tl.TypeNotifyPeer {
  if (target.type !== 'peer' && target.type !== 'topic') {
    return { _: target.type === 'users' ? 'notifyUsers' : target.type === 'chats' ? 'notifyChats' : 'notifyBroadcasts' }
  }
  const peer = state.conversationPeer(state.conversation(target.peerId))
  return target.type === 'topic' ? { _: 'notifyForumTopic', peer, topMsgId: target.topMsgId } : { _: 'notifyPeer', peer }
}
