import { createHash } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import type { Context, Logger } from 'cordis'
import z from 'schemastery'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import {
  BoundedMap, IMMediaUnavailableError, KeyedQueue, Semaphore, SingleFlight,
  createSyncConfigSchema, formatError, isPlainObject, resolvePlatformPluginId, serviceActionText,
  type IMConversation, type IMConversationFolder, type IMConversationMember, type IMConversationMemberModeration,
  type IMConversationMemberPage, type IMConversationRef, type IMConversationState, type IMDeleteMessagesOptions,
  type IMDialogPage, type IMDirectDownload, type IMDownloadOptions, type IMDraft, type IMEvent,
  type IMFlashTransferProvider, type IMForwardMessagesOptions, type IMGroupFilePage,
  type IMHistoryPage, type IMHistoryQuery, type IMInlineKeyboardButton, type IMMarkReadResult, type IMMedia,
  type IMMessage, type IMMessageInput, type IMMessageTarget, type IMMediaUploadPreparation,
  type IMMediaUploadProbe, type IMPageQuery, type IMPlatform, type IMReactionActorPage,
  type IMReactionActorPageRequest, type IMReactionContext, type IMReactionResource,
  type IMReactionTarget, type IMReadTarget, type IMRequest, type IMRequestAction,
  type IMRequestPage, type IMRequestQuery, type IMTransferOptions, type IMUser,
  type IMUserPage, type JsonValue, type PlatformCapabilities, type PlatformSession,
  type SyncConfig, type Unsubscribe, type VoiceCallMediaProvider, type VoiceWorkerCall,
} from '@mtproto-relay/bridge'
import { QQNTClient, qqAvatarUrl, type QQNTClientOptions } from './client.js'
import {
  isDeviceConversation, isInvalidZeroPeerConversationId, isQQNTDownloadPastEnd,
  isQQNTMediaUnavailable, isVideoFramePreviewCandidate, isVideoMime, mapConversation, mapConversationState, mapMedia,
  mapMessage, mapRequest, mapUser, needsUserAvatarRefresh, numericSequence, permissions,
  rangedSize, wireMessageHasQQFace,
} from './mapping.js'
import { QQMediaPreviewer, mediaPreviewKey } from './media-preview.js'
import { defineQQMediaPreviewModel, defineQQNTEventCheckpointModel } from './models.js'
import { QQMultiForwardCache, parseMultiForwardLocator } from './multi-forward.js'
import type { QQMediaLocator, WireConversation, WireConversationStateUpdate, WireEvent, WireMessage } from './protocol.js'
import { QQBridgePcmTransport } from './qq-bridge-pcm-transport.js'
import { QQReactionManager, waitAtMost } from './reactions.js'
import {
  buildOutgoingParts, collapseSplitOutgoingMessages, copyForwardedMessages,
  isNativeForwardRejection, sendWireMessage, sourceCarriesVoice, withOriginRequest,
} from './send.js'
import { QQStickerProvider } from './sticker-provider.js'
import { QQNTSubscriptionManager, type EventHandler } from './subscription.js'
import { DEFAULT_QQNT_CLIENT_TIMEOUTS, QQNTUpstreamTimeoutError, isQQNTUpstreamTimeout } from './upstream-timeout.js'
import { extractRemoteVideoFrame, type RemoteVideoFrameExtractor } from './video-frame.js'
import { QQVoiceMedia } from './voice-media.js'

const MIN_PROTOCOL_VERSION = 37
const QQ_POKE_MAX_COUNT = 10
const READ_MARKER_WINDOW = 4
const READ_MARKER_CONCURRENCY = 3
const REACTION_CATALOG_GRACE_MS = 10
const AVATAR_DIRECT_URL_TTL_MS = 10 * 60_000
const SPLIT_OUTGOING_CACHE_LIMIT = 4_096
const INLINE_PREVIEW_PUBLISHED_LIMIT = 4_096
const DEFAULT_GRAY_TIP_FILTERS = ['回应了你的消息']

export interface Config extends QQNTClientOptions {
  grayTipFilters?: string[]
  generatePreviews?: boolean
  previewConcurrency?: number
  sync?: Partial<SyncConfig>
}

export interface QQNTPlatformOptions extends Config {
  stickerProviderId?: string
  mediaPreviews?: QQMediaPreviewer
  logger?: Logger
  database?: Database
  voiceMedia?: QQVoiceMedia
  onFavoriteStickersChanged?: () => void
}

export const Config = z.object({
  endpoint: z.string().default('http://127.0.0.1:18767/v1'),
  webSocketEndpoint: z.string(),
  token: z.string().role('secret'),
  grayTipFilters: z.array(z.string()).default(DEFAULT_GRAY_TIP_FILTERS),
  generatePreviews: z.boolean().default(false),
  previewConcurrency: z.natural().min(1).max(8).default(2),
  timeouts: z.object({
    bridgeMs: z.natural().min(1)
      .description('bridge JSON RPC（含响应体）的总超时；bridge 不回包时按这条预算失败。')
      .default(DEFAULT_QQNT_CLIENT_TIMEOUTS.bridgeMs),
    connectMs: z.natural().min(1)
      .description('直连 QQ CDN 的建连 + 首包（响应头）超时。')
      .default(DEFAULT_QQNT_CLIENT_TIMEOUTS.connectMs),
    bodyStallMs: z.natural().min(1)
      .description('直连 QQ CDN 流式 body 两帧之间允许的最长停顿，收到数据即重新计时。')
      .default(DEFAULT_QQNT_CLIENT_TIMEOUTS.bodyStallMs),
    longBridgeMs: z.natural().min(1)
      .description('bridge 侧长任务（语音转写等）的总超时。')
      .default(DEFAULT_QQNT_CLIENT_TIMEOUTS.longBridgeMs),
  }).description('QQ 富媒体与 bridge 上游 IO 的有界超时预算；不允许为 0，否则会退化成无界等待。'),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-qqnt'
export const inject = ['imPlatform', 'imSticker', 'database', 'model']

export function apply(ctx: Context, config: Config = {}): void {
  const id = resolvePlatformPluginId(ctx, 'qqnt')
  const stickerProviderId = `${id}:stickers`
  defineQQNTEventCheckpointModel(ctx)
  defineQQMediaPreviewModel(ctx)
  const logger = ctx.logger('platform-qqnt')
  const voiceMedia = new QQVoiceMedia()
  const mediaPreviews = new QQMediaPreviewer({
    enabled: config.generatePreviews,
    concurrency: config.previewConcurrency,
    database: ctx.database,
  })
  const platform = new QQNTPlatform({
    ...config,
    stickerProviderId,
    mediaPreviews,
    logger,
    database: ctx.database,
    voiceMedia,
    onFavoriteStickersChanged: () => { ctx.imSticker.touch(stickerProviderId) },
  })
  // 在单个 ctx.effect 内按确定顺序完成注销与资源释放，避免 Cordis 并发处置产生竞态。
  ctx.effect(() => {
    const unregisterPlatform = ctx.imPlatform.register(platform, id, { sync: config.sync })
    const unregisterSpeech = ctx.on('bridge/speech/transcribe', async (input, next) => {
      if (input.platform !== platform || !input.media.voice || !input.media.locator) return next()
      const { transcript } = await platform.client.transcribeVoice(input.media.locator as QQMediaLocator, input.signal)
      return { text: transcript, provider: id }
    })
    const unregisterSticker = ctx.imSticker.register(
      new QQStickerProvider(platform.client, stickerProviderId, logger, id),
      stickerProviderId,
    )
    return async () => {
      unregisterSpeech()
      await unregisterSticker()
      await unregisterPlatform()
      await platform.stop()
      await voiceMedia.close()
    }
  }, `im-platform-qqnt(${id})`)
}

export class QQNTPlatform implements IMPlatform<QQMediaLocator> {
  readonly platformKind = 'qq'
  readonly capabilities: PlatformCapabilities = {
    history: true,
    sync: {
      readState: { read: true, write: true, events: true, partial: true, markAll: true },
      unreadMentions: { read: true, events: true },
      unreadMark: { read: true, write: true, events: true },
      mute: { read: true, write: true, events: true, direct: true, group: true },
      archive: { read: true, write: true, events: true, group: true, couplesArchiveWithMute: true },
      pin: { read: true, write: true, events: true, ordered: false },
      folders: { read: true, write: true, events: true, memberKinds: ['direct'], mutuallyExclusive: true },
      block: { read: true, write: true, events: true },
      favoriteStickers: { read: true, write: true, events: true },
      drafts: { read: true, write: true, events: true },
    },
    sequenceHistory: 'group',
    send: { text: true, images: true, files: true, mixed: true, maxTextLength: 20_000, maxMedia: 9 },
    conversations: { groups: true, channels: false, subchannels: false },
    members: { list: true, administrators: true, permissions: false, updateRoles: true },
    avatars: { users: true, conversations: true },
    messageActions: {
      delete: { own: { supported: true, maxAgeSeconds: 120 }, others: { supported: true, maxAgeSeconds: 120 } },
      edit: { mode: 'delete-and-resend', maxAgeSeconds: 120 },
      forward: { mode: 'native', preservesAuthor: true },
    },
    reactions: { read: true, write: true, events: true, actorList: true, maxSelected: 20 },
    poke: { maxCount: QQ_POKE_MAX_COUNT },
    stickers: { native: true, upload: true, formats: ['static', 'animated', 'video'] },
    recallAsTombstone: true,
    favoriteStickersAsPack: true,
    countFilteredFolderTotals: true,
    voiceCalls: true,
  }

  readonly client: QQNTClient
  readonly flashTransfer: IMFlashTransferProvider
  readonly voiceMedia?: VoiceCallMediaProvider
  readonly voiceCalls
  readonly messageBundles
  videoFrameReader: RemoteVideoFrameExtractor = (url, signal) => extractRemoteVideoFrame(url, signal)

  private readonly lifecycle = new AbortController()
  private readonly stickerProviderId: string
  private readonly mediaPreviews: QQMediaPreviewer
  private readonly logger?: Logger
  private readonly qqVoiceMedia?: QQVoiceMedia
  private readonly grayTipFilters: readonly string[]
  private readonly conversations = new Map<string, IMConversation<QQMediaLocator>>()
  private readonly savedMessagesIds = new Map<string, string>()
  private readonly firstUnreadSeq = new Map<string, string>()
  private readonly lastGroupMask = new Map<string, number>()
  private readonly lastNonAssistantMask = new Map<string, 1 | 4>()
  private readonly stateQueues = new KeyedQueue()
  private readonly readMarkers = new Map<string, { seq: string, message?: IMMessage<QQMediaLocator> }>()
  private readonly readMarkerFlight = new SingleFlight<string, void>()
  private readonly readMarkerSlots = new Semaphore(READ_MARKER_CONCURRENCY)
  private readonly originSessions = new Map<string, string>()
  private readonly originTimers = new Set<NodeJS.Timeout>()
  private readonly conversationSends = new KeyedQueue()
  private readonly splitOutgoing = new BoundedMap<string, WireMessage>(SPLIT_OUTGOING_CACHE_LIMIT)
  private readonly inlinePreviewJobs = new Map<string, Promise<void>>()
  private readonly inlinePreviewPublished = new BoundedMap<string, true>(INLINE_PREVIEW_PUBLISHED_LIMIT)
  private readonly reactions: QQReactionManager
  private readonly multiForward: QQMultiForwardCache
  private readonly subscriptions: QQNTSubscriptionManager
  private stopPromise?: Promise<void>

  constructor(options: QQNTPlatformOptions = {}) {
    this.stickerProviderId = options.stickerProviderId ?? 'qqnt:stickers'
    this.mediaPreviews = options.mediaPreviews ?? new QQMediaPreviewer({
      enabled: options.generatePreviews,
      concurrency: options.previewConcurrency,
    })
    this.logger = options.logger
    this.qqVoiceMedia = options.voiceMedia
    this.grayTipFilters = options.grayTipFilters ?? DEFAULT_GRAY_TIP_FILTERS
    this.client = new QQNTClient({ ...options, token: options.token ?? process.env.QQNT_BRIDGE_TOKEN })
    this.reactions = new QQReactionManager(this.client, (id) => this.isGroupConversation(id), this.lifecycle.signal, this.logger)
    this.multiForward = new QQMultiForwardCache({
      client: this.client,
      logger: this.logger,
      ensureReactionCatalog: () => this.reactions.ensureCatalog(),
      findKnownConversation: (id) => this.findKnownConversation(id),
      getConversation: (session, id) => this.getConversation(session, id),
      getUser: (session, id) => this.getUser(session, id),
      isFilteredGrayTip: (msg) => this.isFilteredGrayTip(msg),
      mapMessage: (msg) => this.mapMessage(msg),
    })
    this.subscriptions = new QQNTSubscriptionManager({
      client: this.client,
      database: options.database,
      logger: this.logger,
      originSessions: this.originSessions,
      ensureReactionCatalog: () => this.reactions.ensureCatalog(),
      onFavoriteStickersChanged: options.onFavoriteStickersChanged,
      isFilteredGrayTip: (msg) => this.isFilteredGrayTip(msg),
      mapEvent: (event, session) => this.mapEvent(event, session),
      mapMessage: (msg, cid) => this.mapMessage(msg, cid),
      collapseSplit: (msgs) => collapseSplitOutgoingMessages(msgs, this.splitOutgoing),
      prepareMultiForwardPreviews: (msg) => this.multiForward.preparePreviews(msg),
      prepareRequestedMessage: (session, conv, msg) => this.prepareRequestedMessage(session, conv, msg),
      scheduleInlinePreview: (session, conv, msg, handler) => this.scheduleInlinePreview(session, conv, msg, handler),
      fetchDialogsPage: (session, query, signal) => this.fetchDialogsPage(session, query, signal),
      prepareDialogPage: (session, page) => this.prepareDialogPage(session, page),
      wireConversationId: (session, cid) => this.wireConversationId(session, cid),
    })
    this.flashTransfer = {
      prepareUpload: async (_session: PlatformSession, media: IMMediaUploadProbe) =>
        this.client.prepareFlashTransferUpload(await this.flashTransferUploadConversationId(), media),
      create: (_session, media, opts) => this.client.createFlashTransfer(media, opts),
    }
    this.voiceCalls = {
      control: (_session: PlatformSession, callRef: string, operation: 'accept' | 'reject' | 'hangup') =>
        this.client.controlCall(callRef, operation),
    }
    this.messageBundles = {
      load: (session: PlatformSession, locator: JsonValue) => this.multiForward.loadBundle(session, parseMultiForwardLocator(locator)),
      avatar: (session: PlatformSession, locator: JsonValue) => this.multiForward.loadAvatar(session, parseMultiForwardLocator(locator)),
    }
    if (this.qqVoiceMedia) {
      this.voiceMedia = { start: (call) => this.startVoiceMedia(call) }
    }
  }

  /** 中止挂起的内联预览、已读边界、预热、订阅与未分片下载，并清理临时目录与 Highway 连接池。 */
  stop(): Promise<void> {
    return this.stopPromise ??= (async () => {
      if (!this.lifecycle.signal.aborted) this.lifecycle.abort(new Error('QQNT platform stopped'))
      for (const timer of this.originTimers) clearTimeout(timer)
      this.originTimers.clear()
      await Promise.allSettled([
        this.subscriptions.stopAll(),
        ...this.inlinePreviewJobs.values(),
        this.client.close(),
      ])
      this.inlinePreviewJobs.clear()
    })()
  }

  private async startVoiceMedia(call: VoiceWorkerCall) {
    if (!call.platformCallRef) throw new Error('QQ voice call reference is unavailable')
    const lease = await this.client.mediaLease(call.platformCallRef)
    try {
      return await this.qqVoiceMedia!.start(new QQBridgePcmTransport(lease.socketPath), {
        callId: call.callId, leaseId: lease.leaseId, token: lease.token,
      })
    } finally {
      lease.token.fill(0)
    }
  }

  async getAccount() {
    const status = await this.client.status()
    const userId = status.selfUid ?? status.selfUin
    if (!status.ready || !userId) throw new Error('QQNT account is not ready')
    if (!Number.isInteger(status.protocolVersion) || status.protocolVersion < MIN_PROTOCOL_VERSION) {
      throw new Error(`QQNT bridge protocol ${status.protocolVersion} is unsupported; protocol ${MIN_PROTOCOL_VERSION} or newer is required`)
    }
    const user = await this.client.getUser(userId)
    if (!user) throw new Error(`QQNT current user is unavailable: ${userId}`)
    const qq = typeof status.selfUin === 'string' && /^\d+$/.test(status.selfUin)
      ? status.selfUin
      : typeof user.numericId === 'string' && /^\d+$/.test(user.numericId) ? user.numericId : undefined
    if (!qq) throw new Error('QQNT current account must provide a numeric selfUin or user.numericId')
    return {
      credentials: {},
      virtualPhone: `888${qq}`,
      user: { ...mapUser(user, { username: qq, includeAbout: true }), metadata: { qq } },
    }
  }

  subscribe(session: PlatformSession, handler: EventHandler): Promise<Unsubscribe> {
    return this.subscriptions.subscribe(session, handler)
  }

  async getDialogs(session: PlatformSession, query: IMPageQuery = {}): Promise<IMDialogPage<QQMediaLocator>> {
    const reactionWarmup = this.reactions.ensureCatalog().catch(() => undefined)
    await waitAtMost(reactionWarmup, REACTION_CATALOG_GRACE_MS)
    return this.prepareDialogPage(session, await this.fetchDialogsPage(session, query, undefined, reactionWarmup))
  }

  async getConversation(session: PlatformSession, conversationId: string): Promise<IMConversation<QQMediaLocator> | null> {
    if (isInvalidZeroPeerConversationId(conversationId)) return null
    return this.mapConversation(await this.client.getConversation(await this.wireConversationId(session, conversationId)), session)
  }

  async getContacts(_session: PlatformSession, query: IMPageQuery = {}): Promise<IMUserPage<QQMediaLocator>> {
    const page = await this.client.getContacts({ cursor: query.cursor, limit: query.limit })
    return { users: page.users.map((user) => mapUser(user, { includeAbout: true })), nextCursor: page.nextCursor }
  }

  async getRequests(_session: PlatformSession, query: IMRequestQuery = {}): Promise<IMRequestPage<QQMediaLocator>> {
    const page = await this.client.getRequests({ kind: query.kind, cursor: query.cursor, limit: query.limit })
    return { requests: page.requests.map(mapRequest), nextCursor: page.nextCursor }
  }

  async resolveRequest(_session: PlatformSession, id: string, action: IMRequestAction): Promise<IMRequest<QQMediaLocator>> {
    return mapRequest(await this.client.resolveRequest(id, action))
  }

  async getHistory(session: PlatformSession, conversation: IMConversationRef, query: IMHistoryQuery = {}): Promise<IMHistoryPage<QQMediaLocator>> {
    if (query.beforeSequence !== undefined) {
      if (!/^\d+$/.test(query.beforeSequence) || query.beforeSequence === '0') {
        throw new Error(`invalid beforeSequence: ${query.beforeSequence}`)
      }
      if (isInvalidZeroPeerConversationId(conversation.id)) return { messages: [] }
      const reactionWarmup = this.reactions.ensureCatalog().catch(() => undefined)
      const response = await this.client.getHistory(await this.wireConversationId(session, conversation.id), {
        beforeSeq: query.beforeSequence, limit: query.limit,
      })
      const range = response.sequenceRange
      return {
        messages: await this.mapHistoryMessages(session, conversation.id, response.messages, reactionWarmup),
        ...(range && /^\d+$/.test(range.min) && /^\d+$/.test(range.max)
          ? { coverage: { minSequence: range.min, maxSequence: range.max } } : {}),
      }
    }
    const reactionWarmup = this.reactions.ensureCatalog().catch(() => undefined)
    if (isInvalidZeroPeerConversationId(conversation.id)) return { messages: [] }
    const unanchored = !query.cursor && !query.before && !query.after
    const response = await this.client.getHistory(await this.wireConversationId(session, conversation.id), {
      cursor: query.cursor, limit: query.limit, beforeId: query.before?.id, afterId: query.after?.id,
      aroundUnreadSeq: unanchored && !query.latest ? this.firstUnreadSeq.get(conversation.id) : undefined,
      latest: unanchored && query.latest ? 1 : undefined,
    })
    return {
      messages: await this.mapHistoryMessages(session, conversation.id, response.messages, reactionWarmup),
      nextCursor: response.nextCursor,
    }
  }

  async listGroupFiles(_session: PlatformSession, conversation: IMConversationRef, query: { folderId?: string, cursor?: string, limit?: number } = {}): Promise<IMGroupFilePage<QQMediaLocator>> {
    if (!this.isGroupConversation(conversation.id)) return { items: [] }
    const response = await this.client.getGroupFiles(conversation.id, query)
    return {
      items: response.items.map((item) => {
        if (item.type === 'folder') return { ...item }
        const { busId: _busId, media, ...rest } = item
        return { ...rest, media: mapMedia(media) }
      }),
      nextCursor: response.nextCursor,
      total: response.total,
    }
  }

  async getUser(_session: PlatformSession, userId: string): Promise<IMUser<QQMediaLocator> | null> {
    const user = await this.client.getUser(userId)
    return user ? mapUser(user, { includeAbout: true }) : null
  }

  async getMessage(session: PlatformSession, conversation: IMConversationRef, messageId: string): Promise<IMMessage<QQMediaLocator> | null> {
    if (isInvalidZeroPeerConversationId(conversation.id)) return null
    const reactionWarmup = this.reactions.ensureCatalog().catch(() => undefined)
    const message = await this.client.getMessage(await this.wireConversationId(session, conversation.id), messageId)
    if (message && wireMessageHasQQFace(message)) await reactionWarmup
    return message && !this.isFilteredGrayTip(message)
      ? this.prepareRequestedMessage(session, this.conversationFor(conversation.id), this.mapMessage(message, conversation.id))
      : null
  }

  async clickInlineButton(
    _session: PlatformSession,
    target: { conversationId: string, messageId: string, nativeSequence?: string },
    button: Extract<IMInlineKeyboardButton, { type: 'callback' }>,
  ): Promise<{ message?: string, alert?: boolean, url?: string, refresh?: true }> {
    if (button.data.startsWith('group-invite:')) {
      const [, groupCode, msgSeq] = button.data.split(':')
      if (groupCode && msgSeq) {
        try {
          await this.client.acceptGroupInvite({ groupCode, msgSeq })
          return { message: '已接受邀请；若群开启了入群审核，还需管理员通过', refresh: true }
        } catch {
          return { message: '同意失败，请稍后重试或在 QQ 客户端处理该邀请', alert: true }
        }
      }
    }
    const native = button.metadata?.qqnt
    if (!isPlainObject(native)) throw new Error('QQNT callback button metadata is missing')
    const result = await this.client.clickInlineKeyboard({
      conversationId: target.conversationId, messageId: target.messageId, messageSequence: target.nativeSequence,
      buttonId: String(native.id ?? ''), callbackData: button.data, botAppid: String(native.botAppid ?? ''),
    })
    return { message: result.promptText || undefined, alert: result.promptType === 1 }
  }

  async markRead(session: PlatformSession, target: IMReadTarget): Promise<IMMarkReadResult | void> {
    if (isInvalidZeroPeerConversationId(target.conversationId)) return
    const wireId = await this.wireConversationId(session, target.conversationId)
    const result = await this.client.markRead(wireId, target.markAll ? { messageId: target.messageId, markAll: true } : (target.messageId ?? { markAll: true }))
    if (result?.firstUnread?.msgSeq) {
      this.firstUnreadSeq.set(target.conversationId, result.firstUnread.msgSeq)
    } else if (result?.unreadCount === 0 || target.markAll || result === undefined) {
      this.firstUnreadSeq.delete(target.conversationId)
    }
    if (!result || (result.unreadCount === undefined && result.readMessageId === undefined)) return
    return {
      ...(result.unreadCount !== undefined ? { unreadCount: result.unreadCount } : {}),
      ...(result.readMessageId !== undefined ? { readMessageId: result.readMessageId } : {}),
    }
  }

  updateConversationState(
    session: PlatformSession,
    conversationId: string,
    patch: Pick<IMConversationState, 'mute' | 'archived' | 'pinned' | 'pinOrder' | 'unreadMark'>,
  ): Promise<void> {
    if (isInvalidZeroPeerConversationId(conversationId)) return Promise.resolve()
    return this.stateQueues.run(`${session.platformSessionId}\0${conversationId}`, async () => {
      const wireId = await this.wireConversationId(session, conversationId)
      const isGroup = this.isGroupConversation(conversationId) || this.isGroupConversation(wireId)
      const wirePatch: WireConversationStateUpdate = {}
      let nextMask: 1 | 2 | 4 | undefined
      if (isGroup && (patch.archived !== undefined || patch.mute !== undefined)) {
        const curMask = this.lastGroupMask.get(conversationId) ?? this.lastGroupMask.get(wireId)
        if (patch.archived === true) {
          nextMask = 2
        } else if (patch.archived === false) {
          nextMask = patch.mute !== undefined
            ? (patch.mute.muted ? 4 : 1)
            : (this.lastNonAssistantMask.get(conversationId) ?? this.lastNonAssistantMask.get(wireId) ?? 4)
        } else if (patch.mute !== undefined) {
          nextMask = patch.mute.muted ? (curMask === 2 ? 2 : 4) : 1
        }
        if (nextMask !== undefined && nextMask !== curMask) {
          wirePatch.groupMsgMask = nextMask
        }
      } else if (!isGroup && patch.mute !== undefined) {
        wirePatch.muted = patch.mute.muted
      }
      if (patch.pinned !== undefined) wirePatch.pinned = patch.pinned
      if (patch.unreadMark !== undefined) wirePatch.unreadMark = patch.unreadMark
      if (!Object.keys(wirePatch).length) return
      await this.client.updateConversationState(wireId, wirePatch)
      if (nextMask !== undefined) {
        this.recordGroupMask(conversationId, nextMask)
        this.recordGroupMask(wireId, nextMask)
      }
    })
  }

  async setDraft(session: PlatformSession, conversationId: string, draft: IMDraft | null): Promise<void> {
    if (isInvalidZeroPeerConversationId(conversationId)) return
    const wireId = await this.wireConversationId(session, conversationId)
    await this.client.updateConversationState(wireId, {
      draft: draft
        ? { text: draft.text, ...(draft.replyToNativeSequence ? { replyToSeq: draft.replyToNativeSequence } : {}) }
        : null,
    })
  }

  async getBlockedUsers(): Promise<string[]> {
    return (await this.client.getBlockedUsers()).userIds
  }

  async getFolders(): Promise<IMConversationFolder[]> {
    return (await this.client.getFolders()).folders
  }

  async upsertFolder(_session: PlatformSession, input: { id?: string, title: string, memberIds: readonly string[] }): Promise<IMConversationFolder> {
    return (await this.client.upsertFolder(input)).folder
  }

  deleteFolder(_session: PlatformSession, folderId: string): Promise<void> {
    return this.client.deleteFolder(folderId)
  }

  reorderFolders(_session: PlatformSession, folderIds: readonly string[]): Promise<void> {
    return this.client.reorderFolders(folderIds)
  }

  async getConversationMembers(_session: PlatformSession, conversation: IMConversationRef, query: IMPageQuery = {}): Promise<IMConversationMemberPage<QQMediaLocator>> {
    if (isInvalidZeroPeerConversationId(conversation.id)) return { members: [], total: 0 }
    const page = await this.client.getMembers(conversation.id, { cursor: query.cursor, limit: query.limit })
    return {
      members: page.members.map((member) => ({
        user: mapUser(member.user, { includeQQName: true }),
        role: member.role,
        permissions: permissions(member.role),
        title: member.user.alias?.trim() || undefined,
      })),
      total: page.total,
      nextCursor: page.nextCursor,
    }
  }

  async getConversationMember(session: PlatformSession, conversation: IMConversationRef, userId: string): Promise<IMConversationMember<QQMediaLocator> | null> {
    const selfRole = this.conversations.get(conversation.id)?.selfRole
    if (userId === session.userId && (selfRole === 'owner' || selfRole === 'administrator' || selfRole === 'member')) {
      const user = await this.getUser(session, userId)
      if (user) return { user, role: selfRole, permissions: permissions(selfRole) }
    }
    if (userId === session.userId) return null
    let cursor: string | undefined
    do {
      const page = await this.getConversationMembers(session, conversation, { cursor, limit: 500 })
      const found = page.members.find((member) => member.user.id === userId || member.user.username === userId)
      if (found) return found
      cursor = page.nextCursor
    } while (cursor)
    return null
  }

  async sendPoke(session: PlatformSession, conversation: IMConversationRef, target: { userId: string }, count: number): Promise<IMMessage<QQMediaLocator> | undefined> {
    const response = await this.client.sendPoke(await this.wireConversationId(session, conversation.id), target.userId, count)
    return response?.message ? this.mapMessage(response.message, conversation.id) : undefined
  }

  setConversationMemberRole(_session: PlatformSession, conversation: IMConversationRef, userId: string, role: 'administrator' | 'member'): Promise<void> {
    return this.client.setMemberRole(conversation.id, userId, role)
  }

  moderateConversationMember(_session: PlatformSession, conversation: IMConversationRef, userId: string, action: IMConversationMemberModeration): Promise<void> {
    return this.client.moderateMember(conversation.id, userId, action)
  }

  blockUser(_session: PlatformSession, userId: string, blocked: boolean): Promise<void> {
    return this.client.setUserBlocked(userId, blocked)
  }

  sendMessage(session: PlatformSession, conversation: IMConversationRef, content: IMMessageInput, options: IMTransferOptions = {}): Promise<IMMessage<QQMediaLocator>> {
    return this.conversationSends.run(conversation.id, async () => {
      const { parts, sticker } = await buildOutgoingParts(content, (id) => this.client.getUser(id))
      return withOriginRequest(this.originSessions, this.originTimers, session.platformSessionId, async (originRequestId) => {
        const sent = await sendWireMessage(
          this.client,
          await this.wireConversationId(session, conversation.id),
          parts,
          options,
          { originRequestId, sticker, replyToId: content.replyToId, replyToSequence: content.replyToNativeSequence },
          this.splitOutgoing,
        )
        const message = await this.multiForward.preparePreviews(this.mapMessage(sent, conversation.id))
        this.scheduleInlinePreview(session, this.conversationFor(conversation.id), message, this.subscriptions.handlerFor(session.platformSessionId))
        return message
      })
    })
  }

  async prepareMediaUpload(session: PlatformSession, conversation: IMConversationRef, media: IMMediaUploadProbe): Promise<IMMediaUploadPreparation | undefined> {
    if (conversation.id === session.userId && await this.wireConversationId(session, conversation.id) !== conversation.id) return
    return this.client.prepareFastUpload(conversation.id, media)
  }

  async deleteMessages(session: PlatformSession, conversation: IMConversationRef, messageIds: readonly string[], options: IMDeleteMessagesOptions): Promise<void> {
    await this.client.deleteMessages(await this.wireConversationId(session, conversation.id), messageIds, options.forEveryone)
  }

  async forwardMessages(session: PlatformSession, from: IMConversationRef, messageIds: readonly string[], to: IMConversationRef, options: IMForwardMessagesOptions = {}): Promise<IMMessage<QQMediaLocator>[]> {
    if (!messageIds.length) return []
    const copy = () => copyForwardedMessages({
      wireConversationId: (s, id) => this.wireConversationId(s, id),
      client: this.client,
      mapMessage: (wire) => this.mapMessage(wire),
      downloadMedia: (s, m, opts) => this.downloadMedia(s, m, opts),
      sendMessage: (s, dest, input) => this.sendMessage(s, dest, input),
    }, session, from, messageIds, to, options)
    if (options.dropAuthor || (messageIds.length === 1 && sourceCarriesVoice(options.sourceMessages?.[0]))) return copy()
    return withOriginRequest(this.originSessions, this.originTimers, session.platformSessionId, async (originRequestId) => {
      try {
        const messages = await this.client.forwardMessages(
          await this.wireConversationId(session, from.id), messageIds,
          await this.wireConversationId(session, to.id), messageIds.length > 1, originRequestId,
        )
        return Promise.all(messages.map((message) => this.multiForward.preparePreviews(this.mapMessage(message, to.id))))
      } catch (error) {
        if (!isNativeForwardRejection(error) || options.sourceMessages?.length !== messageIds.length) throw error
        return copy()
      }
    })
  }

  async *downloadMedia(_session: PlatformSession, media: IMMedia<QQMediaLocator>, options: IMDownloadOptions = {}): AsyncIterable<Uint8Array> {
    if (!media.locator) throw new Error(`QQ media ${media.id} has no locator`)
    let locator = media.locator
    if (needsUserAvatarRefresh(media, locator)) {
      locator = (await this.client.getUser(locator.peerUid).catch(() => null))?.avatar?.locator ?? locator
    }
    let transferred = 0
    try {
      for await (const chunk of this.client.downloadFile(locator, { signal: options.signal, offset: options.offset, limit: options.limit })) {
        transferred += chunk.length
        await options.onProgress?.({ phase: 'download', mediaIndex: 0, transferredBytes: transferred, totalBytes: rangedSize(media.size, options.offset, options.limit) })
        yield chunk
      }
    } catch (error) {
      if (isQQNTUpstreamTimeout(error)) throw error
      if ((options.offset ?? 0) > 0 && isQQNTDownloadPastEnd(error)) return
      if (isQQNTMediaUnavailable(error)) throw new IMMediaUnavailableError(formatError(error), { cause: error })
      throw error
    }
  }

  async resolveMediaUrl(_session: PlatformSession, media: IMMedia<QQMediaLocator>): Promise<IMDirectDownload | undefined> {
    let locator = media.locator
    if (!locator) return
    if (media.id.startsWith('avatar:')) {
      if (needsUserAvatarRefresh(media, locator)) {
        locator = (await this.client.getUser(locator.peerUid).catch(() => null))?.avatar?.locator ?? locator
      }
      const url = qqAvatarUrl(locator)
      return url ? { url, expiresAt: Date.now() + AVATAR_DIRECT_URL_TTL_MS, supportsRange: true } : undefined
    }
    if (media.voice) return
    return this.client.resolveFileUrlForDirectDownload(locator)
  }

  getAvailableReactions(_s: PlatformSession, target: IMReactionTarget): Promise<IMReactionContext> { return this.reactions.getAvailable(target) }
  getMessageReactions(_s: PlatformSession, target: IMMessageTarget): Promise<IMReactionContext> { return this.reactions.getMessageReactions(target) }
  getMessageReactionActors(_s: PlatformSession, target: IMMessageTarget, req: IMReactionActorPageRequest): Promise<IMReactionActorPage> { return this.reactions.getMessageReactionActors(target, req) }
  setMessageReactions(_s: PlatformSession, target: IMMessageTarget, keys: readonly string[]): Promise<IMReactionContext> { return this.reactions.setMessageReactions(target, keys) }
  downloadReactionResource(_s: PlatformSession, resource: IMReactionResource, opts?: IMDownloadOptions): AsyncIterable<Uint8Array> { return this.reactions.downloadResource(resource, opts) }
  resolveReactionResourceUrl(_s: PlatformSession, resource: IMReactionResource): Promise<IMDirectDownload | undefined> { return this.reactions.resolveResourceUrl(resource) }

  private async fetchDialogsPage(
    session: PlatformSession,
    query: IMPageQuery = {},
    signal?: AbortSignal,
    reactionWarmup?: Promise<unknown>,
  ): Promise<IMDialogPage<QQMediaLocator>> {
    const afterId = query.afterId === undefined ? undefined : await this.wireConversationId(session, query.afterId)
    const response = await this.client.getDialogs({ cursor: query.cursor, afterId, limit: query.limit }, signal)
    if (reactionWarmup && response.conversations.some((c) => wireMessageHasQQFace(c.lastMessage) || wireMessageHasQQFace(c.readInboxMaxMessage))) {
      await reactionWarmup
    }
    const selectedSaved = this.selectSavedMessagesConversation(session, response.conversations)
    const conversations = response.conversations.filter((c) =>
      !isInvalidZeroPeerConversationId(c.id) && (!isDeviceConversation(c) || c.id === selectedSaved))
    return {
      dialogs: conversations.map((c) => {
        const mapped = this.mapConversation(c, session)
        if (c.firstUnread?.msgSeq) this.firstUnreadSeq.set(mapped.id, c.firstUnread.msgSeq)
        else this.firstUnreadSeq.delete(mapped.id)
        const state = mapConversationState(c, c.kind)
        return {
          conversation: mapped,
          unreadCount: c.unreadCount ?? 0,
          ...(state ? { state } : {}),
          lastMessage: c.lastMessage && !this.isFilteredGrayTip(c.lastMessage) ? this.mapMessage(c.lastMessage, mapped.id) : undefined,
          readInboxMaxMessage: c.readInboxMaxMessage
            ? this.mapMessage(c.readInboxMaxMessage, mapped.id)
            : this.ensureReadMarker(session, c, mapped.id),
        }
      }),
      nextCursor: response.nextCursor,
      total: response.total,
    }
  }

  private ensureReadMarker(session: PlatformSession, conversation: WireConversation, conversationId: string): IMMessage<QQMediaLocator> | undefined {
    const seq = conversation.firstUnread?.msgSeq
    if (!seq || !(conversation.unreadCount ?? 0)) return
    const cached = this.readMarkers.get(conversationId)
    if (cached?.seq === seq) return cached.message
    this.readMarkers.set(conversationId, { seq })
    if (!this.lifecycle.signal.aborted) {
      void this.readMarkerFlight.run(conversationId, () =>
        this.readMarkerSlots.run(() => this.loadReadMarker(session, conversation.id, conversationId, seq)).catch(() => {}))
    }
  }

  private async loadReadMarker(session: PlatformSession, wireId: string, conversationId: string, seq: string): Promise<void> {
    if (this.lifecycle.signal.aborted) return
    const firstUnread = numericSequence(seq)
    if (firstUnread === undefined) return
    const response = await this.client.getHistory(
      await this.wireConversationId(session, wireId),
      { aroundUnreadSeq: seq, limit: READ_MARKER_WINDOW },
      this.lifecycle.signal,
    )
    let boundary: WireMessage | undefined
    let boundarySeq: bigint | undefined
    for (const message of response.messages) {
      const sequence = numericSequence(message.msgSeq)
      if (sequence !== undefined && sequence < firstUnread && (boundarySeq === undefined || sequence > boundarySeq)) {
        boundary = message
        boundarySeq = sequence
      }
    }
    if (boundary && this.readMarkers.get(conversationId)?.seq === seq) {
      this.readMarkers.set(conversationId, { seq, message: this.mapMessage(boundary, conversationId) })
    }
  }

  private async prepareDialogPage(session: PlatformSession, page: IMDialogPage<QQMediaLocator>): Promise<IMDialogPage<QQMediaLocator>> {
    return {
      ...page,
      dialogs: await Promise.all(page.dialogs.map(async (dialog) => ({
        ...dialog,
        lastMessage: dialog.lastMessage ? await this.prepareRequestedMessage(session, dialog.conversation, dialog.lastMessage) : undefined,
        readInboxMaxMessage: dialog.readInboxMaxMessage ? await this.prepareRequestedMessage(session, dialog.conversation, dialog.readInboxMaxMessage) : undefined,
      }))),
    }
  }

  private async mapHistoryMessages(session: PlatformSession, conversationId: string, raw: readonly WireMessage[], reactionWarmup: Promise<unknown>): Promise<IMMessage<QQMediaLocator>[]> {
    await waitAtMost(reactionWarmup, REACTION_CATALOG_GRACE_MS)
    if (raw.some(wireMessageHasQQFace)) await reactionWarmup
    const conversation = this.conversationFor(conversationId)
    return Promise.all(collapseSplitOutgoingMessages(raw, this.splitOutgoing)
      .filter((message) => !this.isFilteredGrayTip(message))
      .map((message) => this.prepareRequestedMessage(session, conversation, this.mapMessage(message, conversationId))))
  }

  private async prepareRequestedMessage(session: PlatformSession, conversation: IMConversation<QQMediaLocator>, message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>> {
    const prepared = await this.reactions.hydrateMessage(await this.multiForward.preparePreviews(message))
    this.scheduleInlinePreview(session, conversation, prepared, this.subscriptions.handlerFor(session.platformSessionId))
    return prepared
  }

  private scheduleInlinePreview(session: PlatformSession, conversation: IMConversation<QQMediaLocator>, message: IMMessage<QQMediaLocator>, handler?: EventHandler): void {
    if (!this.mediaPreviews.enabled || this.lifecycle.signal.aborted) return
    const keys = message.content.parts.flatMap((part) => part.type === 'media' && part.media.locator && !part.media.strippedThumbnail
      && (part.media.kind === 'image' || isVideoFramePreviewCandidate(part.media) || (isVideoMime(part.media.mimeType) && part.media.preview))
      ? [mediaPreviewKey(part.media.locator)] : [])
    if (!keys.length) return
    const jobKey = `${session.platformSessionId}\0${conversation.id}\0${message.id}\0${keys.join(',')}`
    if (this.inlinePreviewPublished.has(jobKey) || this.inlinePreviewJobs.has(jobKey)) return
    const signal = this.lifecycle.signal
    const pending = deferTurn(signal).then(() => signal.aborted ? message : this.prepareInlinePreviewMessage(message, signal)).then(async (updated) => {
      if (signal.aborted || updated === message || !handler || this.subscriptions.handlerFor(session.platformSessionId) !== handler) return
      await handler({
        type: 'message-edit',
        eventId: `qqnt-inline-preview:${createHash('sha256').update(jobKey).digest('hex').slice(0, 32)}`,
        conversation,
        message: updated,
      })
      this.inlinePreviewPublished.set(jobKey, true)
    }).catch((error) => {
      if (!signal.aborted) {
        this.logger?.warn('inline preview generation failed conversation=%s message=%s error=%s', conversation.id, message.id, formatError(error, true))
      }
    }).finally(() => {
      if (this.inlinePreviewJobs.get(jobKey) === pending) this.inlinePreviewJobs.delete(jobKey)
    })
    this.inlinePreviewJobs.set(jobKey, pending)
  }

  private async prepareInlinePreviewMessage(message: IMMessage<QQMediaLocator>, signal: AbortSignal): Promise<IMMessage<QQMediaLocator>> {
    let changed = false
    const parts = await Promise.all(message.content.parts.map(async (part) => {
      if (part.type !== 'media' || !part.media.locator || part.media.strippedThumbnail
        || (part.media.kind !== 'image' && !isVideoMime(part.media.mimeType))) return part
      try {
        let media: IMMedia<QQMediaLocator>
        if (part.media.kind === 'file' && !part.media.preview) {
          if (!isVideoFramePreviewCandidate(part.media)) return part
          const locator = part.media.locator
          media = await this.mediaPreviews.prepareVideoFrame(
            part.media,
            async (s) => (await this.client.resolveFileUrl(locator, s)).url,
            this.videoFrameReader,
            signal,
          )
        } else {
          const previewLocator = part.media.preview?.locator
          const sourceLocator = previewLocator?.kind === 'image' && previewLocator.originImageUrl
            ? { ...previewLocator, filePath: undefined, fileSize: undefined, imageSpec: 198 as const }
            : previewLocator ?? part.media.locator
          media = await this.mediaPreviews.prepare(
            part.media,
            (s) => this.client.downloadFile(sourceLocator, { signal: s }),
            signal,
          )
        }
        if (media === part.media) return part
        changed = true
        return { ...part, media }
      } catch (error) {
        if (!signal.aborted) this.logger?.warn('inline preview item failed media=%s error=%s', part.media.id, formatError(error, true))
        return part
      }
    }))
    return changed ? { ...message, content: { ...message.content, parts } } : message
  }

  private selectSavedMessagesConversation(session: PlatformSession, conversations: readonly WireConversation[]): string | undefined {
    const current = this.savedMessagesIds.get(session.platformSessionId)
    if (current) return current
    const selected = conversations.find(isDeviceConversation)
    if (selected) this.savedMessagesIds.set(session.platformSessionId, selected.id)
    return selected?.id
  }

  private async wireConversationId(session: PlatformSession, conversationId: string): Promise<string> {
    const known = this.conversations.get(conversationId)?.metadata?.qqConversationId
    if (typeof known === 'string' && known) return known
    if (conversationId !== session.userId) return conversationId
    return this.savedMessagesIds.get(session.platformSessionId)
      ?? await this.findInDialogs((page) => this.selectSavedMessagesConversation(session, page))
      ?? conversationId
  }

  private async flashTransferUploadConversationId(): Promise<string> {
    const known = [...this.conversations.values()].filter((c) => c.metadata?.chatType === 1 || c.metadata?.chatType === 2)
    const preferred = known.find((c) => c.metadata?.chatType === 1) ?? known[0]
    if (preferred) {
      return typeof preferred.metadata?.qqConversationId === 'string' && preferred.metadata.qqConversationId
        ? preferred.metadata.qqConversationId : preferred.id
    }
    const found = await this.findInDialogs((page) =>
      (page.find((c) => c.chatType === 1) ?? page.find((c) => c.chatType === 2))?.id)
    if (found) return found
    throw new Error('QQ Flash Transfer upload requires a QQ friend or group conversation for CDN negotiation')
  }

  private async findInDialogs(pick: (conversations: readonly WireConversation[]) => string | undefined): Promise<string | undefined> {
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const page = await this.client.getDialogs({ cursor, limit: 100 })
      const hit = pick(page.conversations)
      if (hit) return hit
      cursor = page.nextCursor
      if (cursor && seen.has(cursor)) break
      if (cursor) seen.add(cursor)
    } while (cursor)
  }

  private isGroupConversation(conversationId: string): boolean {
    if (isInvalidZeroPeerConversationId(conversationId)) return false
    const known = this.conversations.get(conversationId)
    return known ? known.kind === 'group' : /^\d+$/.test(conversationId) || conversationId.startsWith('2:')
  }

  private conversationFor(conversationId: string): IMConversation<QQMediaLocator> {
    return this.conversations.get(conversationId) ?? {
      id: conversationId, kind: this.isGroupConversation(conversationId) ? 'group' : 'direct', title: conversationId,
    }
  }

  private findKnownConversation(conversationId: string): IMConversation<QQMediaLocator> | undefined {
    const direct = this.conversations.get(conversationId)
    if (direct) return direct
    for (const conversation of this.conversations.values()) {
      if (conversation.metadata?.qqConversationId === conversationId) return conversation
    }
  }

  private mapConversation(input: WireConversation, session?: PlatformSession): IMConversation<QQMediaLocator> {
    const id = session && this.savedMessagesIds.get(session.platformSessionId) === input.id ? session.userId : input.id
    const current = this.conversations.get(id)
    const mapped = mapConversation({ ...input, id })
    const fallbackTitles = new Set([input.id, input.peerUid, input.peerUin].filter(Boolean))
    const conversation: IMConversation<QQMediaLocator> = {
      ...current,
      ...mapped,
      title: current?.title && fallbackTitles.has(mapped.title) ? current.title : mapped.title,
      avatar: mapped.avatar ?? current?.avatar,
      metadata: { ...current?.metadata, ...mapped.metadata, qqConversationId: input.id },
    }
    this.conversations.set(conversation.id, conversation)
    if (input.kind === 'group' && input.groupMsgMask !== undefined) {
      this.recordGroupMask(conversation.id, input.groupMsgMask)
      this.recordGroupMask(input.id, input.groupMsgMask)
    }
    return conversation
  }

  private recordGroupMask(id: string, mask: number): void {
    this.lastGroupMask.set(id, mask)
    if (mask === 1 || mask === 4) this.lastNonAssistantMask.set(id, mask)
  }

  private mapEvent(input: WireEvent, session: PlatformSession): IMEvent<QQMediaLocator> | undefined {
    if (input.type === 'request') return { type: 'request', request: mapRequest(input.request) }
    if (input.type === 'folders-snapshot') return { type: 'folders-snapshot', folders: input.folders }
    if (input.type === 'block') return { type: 'block', userId: input.userId, blocked: input.blocked }
    if (input.type === 'favorite-stickers-changed') return { type: 'favorite-stickers-changed', packId: input.packId }
    const wireConversation = input.type === 'call-signal'
      ? { id: input.conversation.id, kind: 'direct' as const, title: input.conversation.title, peerUid: input.conversation.peerUid, peerUin: input.conversation.peerUin, chatType: 1 as const }
      : input.conversation
    if (isDeviceConversation(wireConversation)) this.savedMessagesIds.set(session.platformSessionId, wireConversation.id)
    const conversation = this.mapConversation(wireConversation, session)
    switch (input.type) {
      case 'message': return { type: 'message', conversation, message: this.mapMessage(input.message, conversation.id) }
      case 'message-edit': return { type: 'message-edit', eventId: input.eventId, conversation, message: this.mapMessage(input.message, conversation.id) }
      case 'call-signal': return { type: 'voice-call', callRef: input.callId, signal: input.signal, media: input.media, conversation, timestamp: input.timestamp }
      case 'voice-transcript': return { type: 'voice-transcript', eventId: input.eventId, conversation, messageId: input.messageId, transcript: input.transcript, timestamp: input.timestamp }
      case 'read': return {
        type: 'read',
        conversationId: conversation.id,
        ...(input.upToMessageId ? { upToMessageId: input.upToMessageId } : {}),
        ...(input.nativeSequence ? { nativeSequence: input.nativeSequence } : {}),
        unreadCount: input.unreadCount,
        ...(input.unreadMentions !== undefined ? { unreadMentions: input.unreadMentions } : {}),
        clearMentions: input.clearMentions ?? (input.unreadCount === 0),
        clearUnreadMark: input.clearUnreadMark ?? (input.unreadCount === 0),
      }
      case 'conversation-state': {
        if (conversation.kind === 'group' && input.patch.groupMsgMask !== undefined) {
          this.recordGroupMask(conversation.id, input.patch.groupMsgMask)
          this.recordGroupMask(wireConversation.id, input.patch.groupMsgMask)
        }
        return {
          type: 'conversation-state',
          conversationId: conversation.id,
          conversation,
          patch: mapConversationState(input.patch, wireConversation.kind) ?? {},
        }
      }
      case 'message-delete': return { type: 'message-delete', eventId: input.eventId, conversation, messageIds: input.messageIds, timestamp: input.timestamp }
      case 'message-reactions': return {
        type: 'message-reactions', eventId: input.eventId, conversation, target: input.target, timestamp: input.timestamp,
        context: {
          available: conversation.kind === 'group' ? this.reactions.availableFor(input.context) : [],
          reactions: input.context.reactions,
          maxSelected: conversation.kind === 'group' ? input.context.maxSelected : 0,
        },
      }
      default: return undefined
    }
  }

  private isFilteredGrayTip(message: WireMessage): boolean {
    const text = serviceActionText(message.serviceAction)
    return Boolean(text && this.grayTipFilters.some((filter) => filter && text.includes(filter)))
  }

  private mapMessage(input: WireMessage, conversationId?: string): IMMessage<QQMediaLocator> {
    const resolved = this.splitOutgoing.get(input.id) ?? input
    return mapMessage(
      conversationId ? { ...resolved, conversationId } : resolved,
      this.reactions.viewFor(resolved.reactionContext),
      this.stickerProviderId,
      (media) => this.mediaPreviews.project(media),
    )
  }
}

function deferTurn(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, 0)
    timer.unref()
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

export type { QQMediaLocator } from './protocol.js'
export { QQNTClient, type QQNTMediaLease } from './client.js'
export { QQNTUpstreamTimeoutError }
export { defineQQMediaPreviewModel, defineQQNTEventCheckpointModel }
export { parseQQMarkdown } from './markdown.js'
export { QQBridgePcmTransport, QQBridgePcmTransportError, type QQBridgePcmTransportOptions } from './qq-bridge-pcm-transport.js'
export { QQStickerProvider } from './sticker-provider.js'
export {
  QQVoiceMedia, QQVoiceMediaClosedError, QQVoiceMediaSession, QQVoiceMediaTimeoutError,
  QQVoiceMediaTransportError, QQ_VOICE_PCM_FORMAT, QQ_VOICE_PCM_QUEUE_CAPACITY,
  type QQVoiceMediaConnection, type QQVoiceMediaConnectOptions, type QQVoiceMediaOperationOptions,
  type QQVoiceMediaSessionContext, type QQVoiceMediaStartOptions, type QQVoiceMediaStats,
  type QQVoiceMediaTransport, type QQVoicePcmFrame,
} from './voice-media.js'
