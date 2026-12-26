import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import {
  authKeyIdHex, bareVector, type Awaitable, type RpcResult, type ServerRpcContext,
} from '@mtproto-relay/mtproto'
import type { DialogRpc } from './rpc/index.js'
import { authedRpc, type BridgeSessionResolver, type BridgeSessionState } from './session-service.js'
import type { StickerRpc } from './sticker-rpc.js'
import type { UpdateManager } from './update-manager.js'
import type { UploadManager } from './upload-manager.js'
import { boolTl } from './util/async.js'

export interface RegisterRpcMessagesOptions {
  ctx: Context
  resolveSession: BridgeSessionResolver
  updates: UpdateManager
  uploads: UploadManager
}

type DialogMethod = keyof DialogRpc
type StickerMethod = keyof StickerRpc

const DIALOG_UNARY: ReadonlyArray<readonly [string, DialogMethod]> = [
  ['messages.getDialogs', 'getDialogs'],
  ['messages.getPeerDialogs', 'getPeerDialogs'],
  ['messages.saveDraft', 'saveDraft'],
  ['messages.getHistory', 'getHistory'],
  ['messages.getMessages', 'getMessages'],
  ['channels.getMessages', 'getChannelMessages'],
  ['messages.search', 'search'],
  ['messages.searchGlobal', 'searchGlobal'],
  ['messages.searchSentMedia', 'searchSentMedia'],
  ['messages.getSearchResultsCalendar', 'getSearchResultsCalendar'],
  ['messages.getSearchResultsPositions', 'getSearchResultsPositions'],
  ['messages.getUnreadMentions', 'getUnreadMentions'],
  ['messages.getScheduledHistory', 'getScheduledHistory'],
  ['messages.getScheduledMessages', 'getScheduledMessages'],
  ['messages.sendScheduledMessages', 'sendScheduledMessages'],
  ['messages.deleteScheduledMessages', 'deleteScheduledMessages'],
  ['messages.getBotCallbackAnswer', 'getBotCallbackAnswer'],
  ['messages.deleteMessages', 'deleteMessages'],
  ['messages.uploadMedia', 'uploadMedia'],
  ['messages.transcribeAudio', 'transcribeAudio'],
  ['upload.getFile', 'getFile'],
  ['crossgram.prepareMediaUpload', 'prepareMediaUpload'],
  ['crossgram.prepareMediaUploadV2', 'prepareMediaUploadV2'],
  ['crossgram.prepareMediaUploadV3', 'prepareMediaUploadV3'],
  ['crossgram.getFeatures', 'getFeatures'],
  ['crossgram.sendPoke', 'sendPoke'],
  ['messages.getMessagesReactions', 'getMessagesReactions'],
  ['messages.getMessageReactionsList', 'getMessageReactionsList'],
  ['contacts.getBlocked', 'getBlocked'],
  ['contacts.search', 'searchContacts'],
  ['contacts.resolveUsername', 'resolveUsername'],
  ['users.getFullUser', 'getFullUser'],
  ['messages.getCommonChats', 'getCommonChats'],
  ['messages.getPeerSettings', 'getPeerSettings'],
  ['channels.getFullChannel', 'getFullChannel'],
  ['channels.getChannels', 'getChannels'],
  ['channels.getParticipant', 'getChannelParticipant'],
  ['channels.getParticipants', 'getChannelParticipants'],
  ['channels.editAdmin', 'editChannelAdmin'],
  ['channels.editBanned', 'editChannelBanned'],
  ['channels.getSendAs', 'getSendAs'],
  ['messages.getForumTopics', 'getForumTopics'],
  ['messages.getForumTopicsByID', 'getForumTopics'],
  ['channels.getForumTopics', 'getLegacyForumTopics'],
  ['channels.getForumTopicsByID', 'getLegacyForumTopics'],
  ['messages.getReplies', 'getReplies'],
  ['account.getNotifySettings', 'getNotifySettings'],
  ['account.getNotifyExceptions', 'getNotifyExceptions'],
]

const DIALOG_NULLARY: ReadonlyArray<readonly [string, DialogMethod]> = [
  ['messages.getAllDrafts', 'getAllDrafts'],
  ['messages.getAvailableReactions', 'getAvailableReactions'],
  ['messages.getAvailableEffects', 'getAvailableEffects'],
  ['messages.getEmojiStickers', 'getEmojiStickers'],
  ['contacts.getContacts', 'getContacts'],
  ['messages.getDialogFilters', 'getDialogFilters'],
]

const DIALOG_WITH_CONNECTION: ReadonlyArray<readonly [string, DialogMethod]> = [
  ['messages.readHistory', 'readHistory'],
  ['messages.sendMessage', 'sendMessage'],
  ['messages.sendMedia', 'sendMedia'],
  ['messages.sendMultiMedia', 'sendMultiMedia'],
  ['messages.editMessage', 'editMessage'],
  ['messages.forwardMessages', 'forwardMessages'],
  ['channels.readHistory', 'readChannelHistory'],
  ['messages.readDiscussion', 'readDiscussion'],
]

const DIALOG_MENTION_READ: ReadonlyArray<readonly [string, DialogMethod]> = [
  ['messages.readMentions', 'readMentions'],
  ['messages.readMessageContents', 'readMessageContents'],
  ['channels.readMessageContents', 'readChannelMessageContents'],
]

const DIALOG_VECTOR: ReadonlyArray<readonly [string, DialogMethod]> = [
  ['messages.getSearchCounters', 'getSearchCounters'],
  ['messages.getCustomEmojiDocuments', 'getCustomEmojiDocuments'],
  ['users.getUsers', 'getUsers'],
]

const STICKER_UNARY: ReadonlyArray<readonly [string, StickerMethod]> = [
  ['messages.getAllStickers', 'getAllStickers'],
  ['messages.getStickers', 'getStickers'],
  ['messages.getRecentStickers', 'getRecentStickers'],
  ['messages.saveRecentSticker', 'saveRecentSticker'],
  ['messages.clearRecentStickers', 'clearRecentStickers'],
  ['messages.getFavedStickers', 'getFavedStickers'],
  ['messages.faveSticker', 'faveSticker'],
  ['messages.installStickerSet', 'installStickerSet'],
  ['messages.uninstallStickerSet', 'uninstallStickerSet'],
  ['messages.reorderStickerSets', 'reorderStickerSets'],
  ['messages.toggleStickerSets', 'toggleStickerSets'],
]

const excludeAuthKey = (rpc: ServerRpcContext): string | undefined =>
  rpc.authKeyId ? authKeyIdHex(rpc.authKeyId) : undefined

const call = <R>(target: object, key: PropertyKey, ...args: unknown[]): Awaitable<R> =>
  (target as Record<PropertyKey, (...params: unknown[]) => Awaitable<R>>)[key](...args)

export function registerRpcMessages(options: RegisterRpcMessagesOptions): void {
  const { ctx, resolveSession, updates, uploads } = options
  const on = <M extends tl.RpcMethod['_']>(
    method: M,
    handler: (
      state: BridgeSessionState,
      request: Extract<tl.RpcMethod, { _: M }>,
      rpc: ServerRpcContext,
    ) => Awaitable<RpcResult | undefined>,
  ) => authedRpc(ctx, resolveSession, method, handler)

  const publishMentionRead: UpdateManager['publishMentionRead'] = (
    session, conversation, tlMessageIds, topMsgId, excludeConnection,
  ) => updates.publishMentionRead(session, conversation, tlMessageIds, topMsgId, excludeConnection)

  const publishAccount = (state: BridgeSessionState, list: tl.TypeUpdate[], rpc: ServerRpcContext) =>
    updates.publishAccountUpdates(state.session, list, excludeAuthKey(rpc))

  /** 「最近使用回应」是账号级数据，需向同一账号的其它设备/连接广播以触发重新拉取。 */
  const publishRecentReactions = (state: BridgeSessionState, rpc: ServerRpcContext) =>
    publishAccount(state, [{ _: 'updateRecentReactions' }], rpc)

  for (const [rpcName, fn] of DIALOG_UNARY) {
    authedRpc(ctx, resolveSession, rpcName, (state, req) => call<RpcResult>(state.dialogs, fn, req))
  }
  for (const [rpcName, fn] of DIALOG_NULLARY) {
    authedRpc(ctx, resolveSession, rpcName, (state) => call<RpcResult>(state.dialogs, fn))
  }
  for (const [rpcName, fn] of DIALOG_WITH_CONNECTION) {
    authedRpc(ctx, resolveSession, rpcName, (state, req, rpc) => call<RpcResult>(state.dialogs, fn, req, rpc.connection))
  }
  for (const [rpcName, fn] of DIALOG_MENTION_READ) {
    authedRpc(ctx, resolveSession, rpcName, (state, req, rpc) =>
      call<RpcResult>(state.dialogs, fn, req, rpc.connection, publishMentionRead))
  }
  for (const [rpcName, fn] of DIALOG_VECTOR) {
    authedRpc(ctx, resolveSession, rpcName, async (state, req) =>
      bareVector(await call<tl.TlObject[]>(state.dialogs, fn, req)))
  }
  for (const [rpcName, fn] of STICKER_UNARY) {
    authedRpc(ctx, resolveSession, rpcName, (state, req) => call<RpcResult>(state.stickers, fn, req))
  }

  on('messages.getPinnedDialogs', (state, req) => state.dialogs.getPinnedDialogs(req.folderId))
  on('messages.toggleDialogPin', async (state, req, rpc) => {
    const update = await state.dialogs.toggleDialogPin(req)
    if (update) await publishAccount(state, [update], rpc)
    return boolTl()
  })
  on('messages.reorderPinnedDialogs', async (state, req, rpc) => {
    await publishAccount(state, [await state.dialogs.reorderPinnedDialogs(req)], rpc)
    return boolTl()
  })
  on('messages.markDialogUnread', async (state, req, rpc) => {
    const update = await state.dialogs.markDialogUnread(req)
    if (update) await publishAccount(state, [update], rpc)
    return boolTl()
  })
  on('messages.getDialogUnreadMarks', async (state, req) =>
    bareVector(await state.dialogs.getDialogUnreadMarks(req)))
  on('channels.deleteMessages', (state, req) => state.dialogs.deleteMessages(req, req.channel))

  const savePart = async (
    state: BridgeSessionState,
    req: tl.upload.RawSaveFilePartRequest | tl.upload.RawSaveBigFilePartRequest,
  ) => {
    await uploads.savePart(state.session.platformSessionId, req.fileId.toString(), req.filePart, req.bytes)
    return boolTl()
  }
  on('upload.saveFilePart', savePart)
  on('upload.saveBigFilePart', savePart)

  authedRpc(ctx, resolveSession, 'crossgram.getFileUrl', (state, req) =>
    state.dialogs.getFileUrl((req as unknown as { location: tl.TypeInputFileLocation }).location))

  on('messages.getStickerSet', async (state, req) =>
    await state.dialogs.getReactionStickerSet(req) ?? state.stickers.getStickerSet(req))
  on('messages.getTopReactions', (state, req) => state.dialogs.getTopReactions(req.limit))
  on('messages.getRecentReactions', (state, req) => state.dialogs.getRecentReactions(req.limit))
  on('messages.getDefaultTagReactions', (state) => state.dialogs.getTopReactions(100))
  on('messages.clearRecentReactions', async (state, _req, rpc) => {
    const result = await state.dialogs.clearRecentReactions()
    await publishRecentReactions(state, rpc)
    return result
  })
  on('messages.sendReaction', async (state, req, rpc) => {
    const result = await state.dialogs.sendReaction(req)
    if ((result as tl.RawUpdates).updates?.some((u) => u._ === 'updateRecentReactions')) {
      await publishRecentReactions(state, rpc)
    }
    return result
  })

  const setBlocked = (blocked: boolean) => async (
    state: BridgeSessionState,
    req: tl.contacts.RawBlockRequest | tl.contacts.RawUnblockRequest,
  ) => {
    const change = blocked
      ? await state.dialogs.blockPeer(req as tl.contacts.RawBlockRequest)
      : await state.dialogs.unblockPeer(req as tl.contacts.RawUnblockRequest)
    if (change?.changed) {
      await updates.publishPeerBlocked(state.session, change.userId, blocked, change.row?.blockedAt ?? new Date())
    }
    return boolTl()
  }
  on('contacts.block', setBlocked(true))
  on('contacts.unblock', setBlocked(false))

  on('updates.getState', (state) => updates.getState(state.session.platformSessionId))
  on('updates.getDifference', (state, req) => updates.getDifference(state.session.platformSessionId, req, state.session))
  on('updates.getChannelDifference', (state, req) => updates.getChannelDifference(
    state.session.platformSessionId,
    req,
    // 客户端落后到无法连续补齐时让它重建该频道，而不是逐页灌几千条陈旧更新。
    (channelId, latestPts) => state.dialogs.channelDifferenceTooLong(channelId, latestPts),
    state.session,
  ))

  on('account.updateNotifySettings', async (state, req, rpc) => {
    const changed = await state.dialogs.updateNotifySettings(req)
    await updates.publishNotification(state.session, [{
      _: 'updateNotifySettings', peer: changed.peer, notifySettings: changed.settings,
    }], excludeAuthKey(rpc))
    return boolTl()
  })
  on('account.resetNotifySettings', async (state, _req, rpc) => {
    await updates.publishNotification(state.session, await state.dialogs.resetNotifySettings(), excludeAuthKey(rpc))
    return boolTl()
  })

  on('messages.updateDialogFilter', async (state, req, rpc) => {
    const extra: tl.RawUpdateDialogFilter[] = []
    const primary = await state.dialogs.updateDialogFilter(req, (u) => extra.push(u))
    await publishAccount(state, [...extra, primary], rpc)
    return boolTl()
  })
  on('messages.updateDialogFiltersOrder', async (state, req, rpc) => {
    await publishAccount(state, [await state.dialogs.updateDialogFiltersOrder(req)], rpc)
    return boolTl()
  })
  on('folders.editPeerFolders', async (state, req, rpc) => {
    const result = await state.dialogs.editPeerFolders(req, excludeAuthKey(rpc))
    const extra = result.updates.filter((u) => u._ !== 'updateFolderPeers')
    if (extra.length) await publishAccount(state, extra, rpc)
    return result
  })
}
