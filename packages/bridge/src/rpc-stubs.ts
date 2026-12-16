import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { bareVector, type RpcResult } from '@mtproto-relay/mtproto'
import Long from 'long'
import { authedRpc, type BridgeSessionResolver } from './session-service.js'
import { makeAppConfig, makeConfig } from './synthetic.js'
import { boolTl, unixNow } from './util/async.js'

type StartupHandler = (request?: unknown) => RpcResult
type AndroidRpcHandler = (request: tl.RpcMethod) => RpcResult

const futureDate = (): number => unixNow() + 86_400
const emptyUpdates = (): tl.RawUpdates => ({ _: 'updates', updates: [], users: [], chats: [], date: unixNow(), seq: 0 })
const emptyChats = (): tl.messages.RawChats => ({ _: 'messages.chats', chats: [] })
const emptyPeerColors = (): tl.help.RawPeerColors => ({ _: 'help.peerColors', hash: 0, colors: [] })
const emptyEmojiStatuses = (): tl.account.RawEmojiStatuses => ({ _: 'account.emojiStatuses', hash: Long.ZERO, statuses: [] })
const emptyEmojiGroups = (): tl.messages.RawEmojiGroups => ({ _: 'messages.emojiGroups', hash: 0, groups: [] })
const emptyStories = (): tl.stories.RawStories => ({ _: 'stories.stories', count: 0, stories: [], chats: [], users: [] })
const emptyFeaturedStickers = (): tl.messages.RawFeaturedStickers => ({
  _: 'messages.featuredStickers', hash: Long.ZERO, count: 0, sets: [], unread: [],
})

/** 仅下发本服务分配的 `+888` 虚拟号段（见 `platform-account.ts` 的 `allocateVirtualPhone`）。 */
const COUNTRIES: tl.help.RawCountry[] = [{
  _: 'help.country',
  iso2: 'XD',
  defaultName: 'CrossGram',
  countryCodes: [{
    _: 'help.countryCode',
    countryCode: '888',
    prefixes: ['888'],
    patterns: ['9999 9999 9999'],
  }],
}]

/** 客户端登录后批量拉取的可选资源；返回合法空 TL 对象，避免客户端对 `METHOD_NOT_IMPLEMENTED` 指数退避重试。 */
export const startupRpcHandlers: Readonly<Record<string, StartupHandler>> = {
  'help.getPeerColors': emptyPeerColors,
  'help.getPeerProfileColors': emptyPeerColors,
  'account.getDefaultEmojiStatuses': emptyEmojiStatuses,
  'help.getPromoData': () => ({ _: 'help.promoDataEmpty', expires: futureDate() }),
  'help.getTermsOfServiceUpdate': () => ({ _: 'help.termsOfServiceUpdateEmpty', expires: futureDate() }),
  'messages.getEmojiGroups': emptyEmojiGroups,
  'messages.getEmojiStickerGroups': emptyEmojiGroups,
  'stories.getAllStories': () => ({
    _: 'stories.allStories', count: 0, state: '', peerStories: [], chats: [], users: [],
    stealthMode: { _: 'storiesStealthMode' },
  }),
  'messages.getFeaturedStickers': emptyFeaturedStickers,
  'messages.getFeaturedEmojiStickers': emptyFeaturedStickers,
  'messages.getSavedGifs': () => ({ _: 'messages.savedGifs', hash: Long.ZERO, gifs: [] }),
  'help.getPremiumPromo': () => ({
    _: 'help.premiumPromo', statusText: '', statusEntities: [],
    videoSections: [], videos: [], periodOptions: [], users: [],
  }),
  'account.getReactionsNotifySettings': () => ({
    _: 'reactionsNotifySettings', sound: { _: 'notificationSoundDefault' }, showPreviews: true,
  }),
  'messages.getSavedReactionTags': () => ({ _: 'messages.savedReactionTags', tags: [], hash: Long.ZERO }),
  'payments.getStarGiftActiveAuctions': () => ({ _: 'payments.starGiftActiveAuctions', auctions: [], users: [], chats: [] }),
  'stories.getStoriesArchive': emptyStories,
  // 不注册 `langpack.*` 除空列表外的文案和 `auth.initPasskeyLogin`（报错才能让 Web 端回退到扫码登录）。
  'help.getCountriesList': () => ({ _: 'help.countriesList', hash: 0, countries: COUNTRIES }),
  'account.getCollectibleEmojiStatuses': emptyEmojiStatuses,
  'account.getContentSettings': () => ({ _: 'account.contentSettings' }),
  'aicompose.getTones': () => ({ _: 'aicompose.tones', hash: Long.ZERO, tones: [], users: [] }),
  'communities.getJoinedCommunities': emptyChats,
  'messages.getPaidReactionPrivacy': () => ({ _: 'updatesTooLong' }),
  'messages.getPinnedSavedDialogs': () => ({ _: 'messages.savedDialogsNotModified', count: 0 }),
  'payments.getStarsStatus': () => ({
    _: 'payments.starsStatus', balance: { _: 'starsAmount', amount: Long.ZERO, nanos: 0 }, chats: [], users: [],
  }),
  'payments.getStarsTopupOptions': () => bareVector([]),
}

/** Telegram Android 登录后及会话内请求的可选资源；返回 layer 228 合法空响应，避免客户端重试 `METHOD_NOT_IMPLEMENTED`。 */
export const androidRpcHandlers: Readonly<Record<string, AndroidRpcHandler>> = {
  'account.getAutoDownloadSettings': makeAutoDownloadSettings,
  'account.getDefaultProfilePhotoEmojis': () => ({ _: 'emojiList', hash: Long.ZERO, documentId: [] }),
  'account.getContactSignUpNotification': () => boolTl(false),
  'account.getGlobalPrivacySettings': () => ({ _: 'globalPrivacySettings' }),
  'account.getPrivacy': () => ({ _: 'account.privacyRules', rules: [{ _: 'privacyValueAllowAll' }], chats: [], users: [] }),
  'account.getRecentEmojiStatuses': emptyEmojiStatuses,
  'account.getSavedRingtones': () => ({ _: 'account.savedRingtones', hash: Long.ZERO, ringtones: [] }),
  'account.getThemes': () => ({ _: 'account.themes', hash: Long.ZERO, themes: [] }),
  'account.getWebBrowserSettings': () => ({
    _: 'account.webBrowserSettings', externalExceptions: [], inappExceptions: [], hash: Long.ZERO,
  }),
  'contacts.getBirthdays': () => ({ _: 'contacts.contactBirthdays', contacts: [], users: [] }),
  'contacts.getTopPeers': () => ({ _: 'contacts.topPeers', categories: [], chats: [], users: [] }),
  // Android 打开会话列表时会拉一次在线状态，回 500 会导致频繁重试；返回空列表按「无状态」处理。
  'contacts.getStatuses': () => bareVector([]),
  'bots.getBotRecommendations': () => ({ _: 'users.users', users: [] }),
  'help.getTimezonesList': () => ({ _: 'help.timezonesList', timezones: [], hash: 0 }),
  'help.getInviteText': () => ({ _: 'help.inviteText', message: '' }),
  'messages.getArchivedStickers': () => ({ _: 'messages.archivedStickers', count: 0, sets: [] }),
  'messages.getEmojiKeywordsLanguages': (request) => bareVector(
    [...new Set((request as tl.messages.RawGetEmojiKeywordsLanguagesRequest).langCodes.filter(Boolean))]
      .map((langCode): tl.RawEmojiLanguage => ({ _: 'emojiLanguage', langCode })),
  ),
  'messages.getEmojiKeywords': (request) => ({
    _: 'emojiKeywordsDifference',
    langCode: (request as tl.messages.RawGetEmojiKeywordsRequest).langCode,
    fromVersion: 0,
    version: 0,
    keywords: [],
  }),
  'messages.getEmojiKeywordsDifference': (request) => {
    const query = request as tl.messages.RawGetEmojiKeywordsDifferenceRequest
    return {
      _: 'emojiKeywordsDifference',
      langCode: query.langCode,
      fromVersion: query.fromVersion,
      version: query.fromVersion,
      keywords: [],
    }
  },
  'messages.getEmojiStatusGroups': emptyEmojiGroups,
  'messages.getOnlines': () => ({ _: 'chatOnlines', onlines: 0 }),
  'messages.getSavedHistory': () => ({ _: 'messages.messages', messages: [], topics: [], chats: [], users: [] }),
  'messages.getMessageReadParticipants': () => bareVector([]),
  'messages.getMessagesViews': (request) => ({
    _: 'messages.messageViews',
    views: (request as tl.messages.RawGetMessagesViewsRequest).id.map(() => ({
      _: 'messageViews', views: 0, forwards: 0,
    })),
    chats: [],
    users: [],
  }),
  'messages.getQuickReplies': () => ({ _: 'messages.quickReplies', quickReplies: [], messages: [], chats: [], users: [] }),
  'messages.getSavedDialogs': () => ({ _: 'messages.savedDialogs', dialogs: [], messages: [], chats: [], users: [] }),
  'messages.getSponsoredMessages': () => ({ _: 'messages.sponsoredMessagesEmpty' }),
  'messages.readReactions': () => ({ _: 'messages.affectedHistory', pts: 0, ptsCount: 0, offset: 0 }),
  'messages.reportReadMetrics': () => boolTl(),
  'channels.getChannelRecommendations': emptyChats,
  'payments.getSavedStarGifts': () => ({ _: 'payments.savedStarGifts', count: 0, gifts: [], chats: [], users: [] }),
  'payments.getStarGifts': () => ({ _: 'payments.starGifts', hash: 0, gifts: [], chats: [], users: [] }),
  'payments.getStarGiftCollections': () => ({ _: 'payments.starGiftCollections', collections: [] }),
  'stories.getAlbums': () => ({ _: 'stories.albums', hash: Long.ZERO, albums: [] }),
  'stories.getAllReadPeerStories': emptyUpdates,
  'stories.getPinnedStories': emptyStories,
  'stories.getPeerMaxIDs': (request) => bareVector(
    (request as tl.stories.RawGetPeerMaxIDsRequest).id.map((): tl.RawRecentStory => ({ _: 'recentStory' })),
  ),
  'premium.getBoostsStatus': () => ({
    _: 'premium.boostsStatus', level: 0, currentLevelBoosts: 0, boosts: 0, boostUrl: '',
  }),
  'premium.getMyBoosts': () => ({ _: 'premium.myBoosts', myBoosts: [], chats: [], users: [] }),
  'photos.getUserPhotos': () => ({ _: 'photos.photos', photos: [], users: [] }),
}

export interface RegisterRpcStubsOptions {
  dcId: number
  serverHost?: string
  serverPort?: number
  altEndpoints?: string[]
}

export function registerRpcStubs(
  ctx: Context,
  resolveSession: BridgeSessionResolver,
  options: RegisterRpcStubsOptions,
): void {
  const { dcId, serverHost, serverPort, altEndpoints } = options
  const unauthed: Readonly<Record<string, AndroidRpcHandler>> = {
    ...startupRpcHandlers,
    'help.getConfig': () => makeConfig(dcId, serverHost, serverPort, altEndpoints),
    'help.getAppConfig': makeAppConfig,
    'help.getNearestDc': () => ({ _: 'nearestDc', country: 'US', thisDc: dcId, nearestDc: dcId }),
    'upload.getFileHashes': () => bareVector([]),
    'channels.toggleViewForumAsMessages': emptyUpdates,
    // 官方 Telegram Android 仍会发送无参 `#800fd57d` 形式的 `langpack.getLanguages`，返回空列表可保留客户端内置语言包。
    'langpack.getLanguages': () => bareVector([]),
    'account.updateStatus': () => boolTl(),
  }
  const authed: Readonly<Record<string, AndroidRpcHandler>> = {
    ...androidRpcHandlers,
    'messages.setTyping': () => boolTl(),
    // 接受 `registerDevice` 避免推送注册探测阻塞 Android `msg_container` 内的后续请求。
    'account.registerDevice': () => boolTl(),
    'messages.getSuggestedDialogFilters': () => bareVector([]),
  }
  for (const [method, handler] of Object.entries(unauthed)) {
    ctx.mtproto.register(method, (_rpc, request) => handler(request))
  }
  for (const [method, handler] of Object.entries(authed)) {
    authedRpc(ctx, resolveSession, method, (_state, request) => handler(request))
  }
}

/** Telegram Android 内置的自动下载预设（layer 228 结构）。 */
function makeAutoDownloadSettings(): tl.account.RawAutoDownloadSettings {
  return {
    _: 'account.autoDownloadSettings',
    low: {
      _: 'autoDownloadSettings',
      phonecallsLessData: true,
      photoSizeMax: 1_048_576,
      videoSizeMax: 512_000,
      fileSizeMax: 512_000,
      videoUploadMaxbitrate: 50,
      smallQueueActiveOperationsMax: 2,
      largeQueueActiveOperationsMax: 1,
    },
    medium: {
      _: 'autoDownloadSettings',
      videoPreloadLarge: true,
      audioPreloadNext: true,
      storiesPreload: true,
      photoSizeMax: 1_048_576,
      videoSizeMax: 10_485_760,
      fileSizeMax: 1_048_576,
      videoUploadMaxbitrate: 100,
      smallQueueActiveOperationsMax: 3,
      largeQueueActiveOperationsMax: 2,
    },
    high: {
      _: 'autoDownloadSettings',
      videoPreloadLarge: true,
      audioPreloadNext: true,
      storiesPreload: true,
      photoSizeMax: 1_048_576,
      videoSizeMax: 15_728_640,
      fileSizeMax: 3_145_728,
      videoUploadMaxbitrate: 100,
      smallQueueActiveOperationsMax: 3,
      largeQueueActiveOperationsMax: 2,
    },
  }
}
