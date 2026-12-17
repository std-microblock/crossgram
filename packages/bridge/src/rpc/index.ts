import type { tl } from '@mtcute/core'
import Long from 'long'
import type { ServerConnection } from '@mtproto-relay/mtproto'
import type { MessageStore } from '../message-store.js'
import type { IMPlatform, PlatformSession } from '../platform.js'
import type { ScheduledMessage } from '../scheduled-messages.js'
import * as crossgram from './crossgram.js'
import * as dialogs from './dialogs.js'
import * as drafts from './drafts.js'
import * as history from './history.js'
import * as media from './media.js'
import * as messaging from './messaging.js'
import * as notifications from './notifications.js'
import * as peers from './peers.js'
import * as scheduled from './scheduled.js'
import * as search from './search.js'
import { RpcState, toBool, type DialogRpcOptions, type MentionReadPublisher, type SpeechTranscriber } from './state.js'

export { CANCELLED_MESSAGE_ID, SessionIndex, type DialogRpcOptions } from './state.js'
export type { PrepareMediaUploadRequest, PrepareMediaUploadV2Request, PrepareMediaUploadV3Request } from './media.js'
export type { BlockedPeerRpcChange, LegacyGetForumTopicsByIdRequest, LegacyGetForumTopicsRequest } from './peers.js'
export type { CrossgramFeatures, GetFeaturesRequest, SendPokeRequest } from './crossgram.js'
export { MessageActionUnavailableError, PlatformMessageActions, messageRuleAllows, type MessageEditResult } from './messaging.js'

export class DialogRpc {
  readonly state: RpcState

  constructor(platform: IMPlatform<any>, session: PlatformSession, store: MessageStore, options: DialogRpcOptions = {}) {
    this.state = new RpcState(platform, session, store, options)
  }

  private _run<T>(fn: (state: RpcState, hydrateMs: number) => Promise<T>): Promise<T> {
    return this.state.withPeers((hydrateMs) => fn(this.state, hydrateMs))
  }

  getDialogs(req: tl.messages.RawGetDialogsRequest) { return dialogs.getDialogs(this.state, req) }
  readStoredMessage(storedMessageId: number) { return this.state.store.readMessageByRowId(this.state.sid, storedMessageId) }
  getPeerDialogs(req: tl.messages.RawGetPeerDialogsRequest) { return this._run((s) => dialogs.getPeerDialogs(s, req)) }
  channelDifferenceTooLong(channelId: number, latestPts?: number) { return dialogs.channelDifferenceTooLong(this.state, channelId, latestPts) }
  getDialogFilters() { return this._run(dialogs.getDialogFilters) }
  updateDialogFilter(req: tl.messages.RawUpdateDialogFilterRequest, onExtraUpdate?: (update: tl.RawUpdateDialogFilter) => void) { return dialogs.updateDialogFilter(this.state, req, onExtraUpdate) }
  updateDialogFiltersOrder(req: tl.messages.RawUpdateDialogFiltersOrderRequest) { return dialogs.updateDialogFiltersOrder(this.state, req) }
  editPeerFolders(req: tl.folders.RawEditPeerFoldersRequest, excludeAuthKeyId?: string) { return dialogs.editPeerFolders(this.state, req, excludeAuthKeyId) }
  getPinnedDialogs(folderId = 0) { return this._run((s) => dialogs.getPinnedDialogs(s, folderId)) }
  toggleDialogPin(req: tl.messages.RawToggleDialogPinRequest) { return dialogs.toggleDialogPin(this.state, req) }
  reorderPinnedDialogs(req: tl.messages.RawReorderPinnedDialogsRequest) { return dialogs.reorderPinnedDialogs(this.state, req) }
  markDialogUnread(req: tl.messages.RawMarkDialogUnreadRequest) { return dialogs.markDialogUnread(this.state, req) }
  getDialogUnreadMarks(req?: tl.messages.RawGetDialogUnreadMarksRequest) { return this._run((s) => dialogs.getDialogUnreadMarks(s, req)) }

  saveDraft(req: tl.messages.RawSaveDraftRequest) { return drafts.saveDraft(this.state, req) }
  getAllDrafts() { return this._run(drafts.getAllDrafts) }

  getHistory(req: tl.messages.RawGetHistoryRequest) {
    const startedAt = performance.now()
    this.state.options.onTrace?.('history rpc profile stage=start offsetId=%d addOffset=%d limit=%d', req.offsetId, req.addOffset, req.limit)
    return this._run((s, hydrateMs) => history.getHistory(s, req, hydrateMs, startedAt))
  }
  resolveInputConversation(peer: tl.TypeInputPeer) { return this._run(async (s) => s.conversation(s.resolvePeer(peer))) }
  getMessages(req: tl.messages.RawGetMessagesRequest) { return this._run((s) => history.getMessages(s, req)) }
  getChannelMessages(req: history.GetChannelMessagesRequest) { return this._run((s) => history.getChannelMessages(s, req)) }
  getUnreadMentions(req: tl.messages.RawGetUnreadMentionsRequest) { return this._run((s) => history.getUnreadMentions(s, req)) }
  readMentions(req: tl.messages.RawReadMentionsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher) { return this._run((s) => history.readMentions(s, req, excludeConnection, publish)) }
  readHistory(req: tl.messages.RawReadHistoryRequest, excludeConnection?: ServerConnection) { return this._run((s) => history.readHistory(s, req, excludeConnection)) }
  readMessageContents(req: tl.messages.RawReadMessageContentsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher) { return this._run((s) => history.readMessageContents(s, req, excludeConnection, publish)) }
  readChannelHistory(req: tl.channels.RawReadHistoryRequest, excludeConnection?: ServerConnection) { return this._run((s) => history.readChannelHistory(s, req, excludeConnection)) }
  readDiscussion(req: tl.messages.RawReadDiscussionRequest, excludeConnection?: ServerConnection) { return this._run((s) => history.readDiscussion(s, req, excludeConnection)) }
  readChannelMessageContents(req: tl.channels.RawReadMessageContentsRequest, excludeConnection?: ServerConnection, publish?: MentionReadPublisher) { return this._run((s) => history.readChannelMessageContents(s, req, excludeConnection, publish)) }
  getReplies(req: tl.messages.RawGetRepliesRequest) { return this._run((s) => history.getReplies(s, req)) }

  search(req: tl.messages.RawSearchRequest) { return this._run((s) => search.search(s, req)) }
  searchGlobal(req: tl.messages.RawSearchGlobalRequest) { return this._run((s) => search.searchGlobal(s, req)) }
  searchSentMedia(req: tl.messages.RawSearchSentMediaRequest) { return this._run((s) => search.searchSentMedia(s, req)) }
  getSearchCounters(req: tl.messages.RawGetSearchCountersRequest) { return this._run((s) => search.getSearchCounters(s, req)) }
  getSearchResultsCalendar(req: tl.messages.RawGetSearchResultsCalendarRequest) { return this._run((s) => search.getSearchResultsCalendar(s, req)) }
  getSearchResultsPositions(req: tl.messages.RawGetSearchResultsPositionsRequest) { return this._run((s) => search.getSearchResultsPositions(s, req)) }

  getScheduledHistory(req: tl.messages.RawGetScheduledHistoryRequest) { return this._run((s) => scheduled.getScheduledHistory(s, req)) }
  getScheduledMessages(req: tl.messages.RawGetScheduledMessagesRequest) { return this._run((s) => scheduled.getScheduledMessages(s, req)) }
  sendScheduledMessages(req: tl.messages.RawSendScheduledMessagesRequest) { return this._run((s) => scheduled.sendScheduledMessages(s, req)) }
  deleteScheduledMessages(req: tl.messages.RawDeleteScheduledMessagesRequest) { return this._run((s) => scheduled.deleteScheduledMessages(s, req)) }
  deliverScheduled(message: ScheduledMessage) { return scheduled.deliverScheduled(this.state, message) }

  getContacts() { return peers.getContacts(this.state) }
  searchContacts(req: tl.contacts.RawSearchRequest) { return this._run((s) => peers.searchContacts(s, req)) }
  blockPeer(req: tl.contacts.RawBlockRequest) { return peers.setPeerBlocked(this.state, req, true) }
  unblockPeer(req: tl.contacts.RawUnblockRequest) { return peers.setPeerBlocked(this.state, req, false) }
  getBlocked(req: tl.contacts.RawGetBlockedRequest) { return peers.getBlocked(this.state, req) }
  resolveUsername(req: tl.contacts.RawResolveUsernameRequest) { return this._run((s) => peers.resolveUsername(s, req)) }
  getUsers(req: tl.users.RawGetUsersRequest) { return this._run((s) => peers.getUsers(s, req)) }
  getFullUser(req: tl.users.RawGetFullUserRequest) { return this._run((s) => peers.getFullUser(s, req)) }
  getCommonChats(req: tl.messages.RawGetCommonChatsRequest) { return this._run((s) => peers.getCommonChats(s, req)) }
  getPeerSettings(req: tl.messages.RawGetPeerSettingsRequest) { return this._run((s) => peers.getPeerSettings(s, req)) }
  getFullChannel(req: tl.channels.RawGetFullChannelRequest) { return this._run((s) => peers.getFullChannel(s, req)) }
  getChannels(req: tl.channels.RawGetChannelsRequest) { return this._run((s) => peers.getChannels(s, req)) }
  getForumTopics(req: tl.messages.RawGetForumTopicsRequest | tl.messages.RawGetForumTopicsByIDRequest) { return this._run((s) => peers.getForumTopics(s, req)) }
  getLegacyForumTopics(req: peers.LegacyGetForumTopicsRequest | peers.LegacyGetForumTopicsByIdRequest) { return peers.getLegacyForumTopics(this.state, req) }
  getChannelParticipant(req: tl.channels.RawGetParticipantRequest) { return this._run((s) => peers.getChannelParticipant(s, req)) }
  getChannelParticipants(req: tl.channels.RawGetParticipantsRequest) { return this._run((s) => peers.getChannelParticipants(s, req)) }
  editChannelAdmin(req: tl.channels.RawEditAdminRequest) { return this._run((s) => peers.editChannelAdmin(s, req)) }
  editChannelBanned(req: tl.channels.RawEditBannedRequest) { return this._run((s) => peers.editChannelBanned(s, req)) }
  getSendAs(req: tl.channels.RawGetSendAsRequest) { return this._run((s) => peers.getSendAs(s, req)) }

  sendMessage(req: tl.messages.RawSendMessageRequest, excludeConnection?: ServerConnection) { return messaging.sendMessage(this.state, req, excludeConnection) }
  sendMedia(req: tl.messages.RawSendMediaRequest, excludeConnection?: ServerConnection) { return messaging.sendMedia(this.state, req, excludeConnection) }
  sendMultiMedia(req: tl.messages.RawSendMultiMediaRequest, excludeConnection?: ServerConnection) { return messaging.sendMultiMedia(this.state, req, excludeConnection) }
  deleteMessages(req: tl.messages.RawDeleteMessagesRequest | tl.channels.RawDeleteMessagesRequest, channel?: tl.TypeInputChannel) { return messaging.deleteMessages(this.state, req, channel) }
  editMessage(req: tl.messages.RawEditMessageRequest, excludeConnection?: ServerConnection) { return messaging.editMessage(this.state, req, excludeConnection) }
  forwardMessages(req: tl.messages.RawForwardMessagesRequest, excludeConnection?: ServerConnection) { return messaging.forwardMessages(this.state, req, excludeConnection) }
  getBotCallbackAnswer(req: tl.messages.RawGetBotCallbackAnswerRequest) { return this._run((s) => messaging.getBotCallbackAnswer(s, req)) }
  transcribeAudio(req: tl.messages.RawTranscribeAudioRequest, transcribe?: SpeechTranscriber) { return this._run((s) => messaging.transcribeAudio(s, req, transcribe)) }

  uploadMedia(req: tl.messages.RawUploadMediaRequest) { return media.uploadMedia(this.state, req) }
  getFile(req: tl.upload.RawGetFileRequest) { return media.getFile(this.state, req) }
  getFileUrl(location: tl.TypeInputFileLocation) { return media.getFileUrl(this.state, location) }
  prepareMediaUpload(req: media.PrepareMediaUploadRequest) { return media.prepareMediaUpload(this.state, req) }
  prepareMediaUploadV2(req: media.PrepareMediaUploadV2Request) { return media.prepareMediaUploadV2(this.state, req) }
  prepareMediaUploadV3(req: media.PrepareMediaUploadV3Request) { return media.prepareMediaUploadV3(this.state, req) }

  getFeatures(req: crossgram.GetFeaturesRequest) { return crossgram.getFeatures(this.state, req) }
  sendPoke(req: crossgram.SendPokeRequest) { return crossgram.sendPoke(this.state, req) }

  async getAvailableReactions(): Promise<tl.messages.RawAvailableReactions> { return this.state.options.resources?.availableReactions() ?? { _: 'messages.availableReactions', hash: 0, reactions: [] } }
  async getAvailableEffects(): Promise<tl.messages.RawAvailableEffects> { return this.state.options.resources?.availableEffects() ?? { _: 'messages.availableEffects', hash: 0, effects: [], documents: [] } }
  async getTopReactions(limit: number): Promise<tl.messages.RawReactions> { return await this.state.reactions?.topReactions(limit) ?? { _: 'messages.reactions', hash: Long.ZERO, reactions: [] } }
  async getRecentReactions(limit: number): Promise<tl.messages.RawReactions> { return await this.state.reactions?.recentReactions(limit) ?? { _: 'messages.reactions', hash: Long.ZERO, reactions: [] } }
  async clearRecentReactions(): Promise<tl.TlObject> { await this.state.reactions?.clearRecentReactions(); return toBool(true) }
  async getEmojiStickers(): Promise<tl.messages.RawAllStickers> { return this.state.reactions?.getEmojiStickers() ?? { _: 'messages.allStickers', hash: Long.ZERO, sets: [] } }
  getReactionStickerSet(req: tl.messages.RawGetStickerSetRequest) { return messaging.getReactionStickerSet(this.state, req) }
  getCustomEmojiDocuments(req: tl.messages.RawGetCustomEmojiDocumentsRequest) { return this.state.reactions?.getCustomEmojiDocuments(req.documentId) ?? [] }
  sendReaction(req: tl.messages.RawSendReactionRequest) { return messaging.sendReaction(this.state, req) }
  getMessagesReactions(req: tl.messages.RawGetMessagesReactionsRequest) { return this._run((s) => messaging.getMessagesReactions(s, req)) }
  getMessageReactionsList(req: tl.messages.RawGetMessageReactionsListRequest) { return this._run((s) => messaging.getMessageReactionsList(s, req)) }

  getNotifySettings(req: tl.account.RawGetNotifySettingsRequest) { return this._run((s) => notifications.getNotifySettings(s, req)) }
  updateNotifySettings(req: tl.account.RawUpdateNotifySettingsRequest) { return this._run((s) => notifications.updateNotifySettings(s, req)) }
  getNotifyExceptions(req: tl.account.RawGetNotifyExceptionsRequest) { return this._run((s) => notifications.getNotifyExceptions(s, req)) }
  resetNotifySettings() { return this._run(notifications.resetNotifySettings) }

  peerTlId(peerId: string): number { return this.state.peerTlId(peerId) }
  userTlId(platformUserId: string): Promise<number> { return this.state.userTlId(platformUserId) }
}
