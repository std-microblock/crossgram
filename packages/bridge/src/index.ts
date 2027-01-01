/// <reference path="./cordis.d.ts" />
import { resolve } from 'node:path'
import type { Context } from 'cordis'
import z from 'schemastery'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import { ActiveSessionStore, createAuthorizationReservationQueue, registerActiveSessionRpc } from './active-sessions.js'
import { LoginTokenStore, registerAuthRpc } from './auth.js'
import { BlockedPeerStore, type BlockedContentMode } from './blocked-peers.js'
import { CardThumbnailService } from './card-thumbnail.js'
import { ConversationMemberStore, ConversationMemberSyncWorker } from './conversation-members.js'
import { registerDashboard } from './dashboard.js'
import { DialogFolderStore } from './dialog-folders.js'
import { DraftStore } from './draft-store.js'
import { registerGroupFilesMiniApp, type GroupFilesMiniAppConfig } from './group-files-miniapp.js'
import { HistorySyncService } from './history-sync.js'
import { LinkPreviewService, linkPreviewEditEventId } from './link-preview.js'
import { BridgeManagementService } from './management-service.js'
import { MessageStore } from './message-store.js'
import { defineModels } from './models.js'
import { NotificationSettingsStore } from './notification-settings.js'
import { IMPlatformService } from './platform-service.js'
import { PlatformSubscriptionManager } from './platform-subscriptions.js'
import type { IMPlatform, IMTransferProgress, PlatformSession } from './platform.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import { ReactionRpc } from './reaction-rpc.js'
import { RequestInboxSystemPeerProvider } from './request-inbox.js'
import { TelegramResourceService } from './resource-provider.js'
import { registerRpcMessages } from './rpc-messages.js'
import { SessionIndex } from './rpc/index.js'
import { registerRpcStubs } from './rpc-stubs.js'
import { ScheduledMessageDispatcher, ScheduledMessageStore, type ScheduledMessage } from './scheduled-messages.js'
import { SendEchoes } from './send-echoes.js'
import {
  MtprotoBridgeService, createSessionResolver, type BridgeSessionResolver,
} from './session-service.js'
import { IMStickerService } from './sticker-provider.js'
import { StickerRpc } from './sticker-rpc.js'
import { SyncEngine } from './sync-engine.js'
import { ConfigSyncPolicyResolver } from './sync-policy.js'
import { parseEndpoint } from './synthetic.js'
import { SystemPeerCallbackError, SystemPeerService } from './system-peer.js'
import { UpdateManager } from './update-manager.js'
import { UPLOAD_ABANDONED_TTL_MS, UploadManager } from './upload-manager.js'
import { VirtualForwardSources } from './virtual-forward.js'
import { unixNow } from './util/async.js'
import { formatError } from './util/json.js'
import { registerVoice, VoiceConfigSchema, type VoiceConfig, type VoiceRuntime } from './voice/index.js'

export * from './platform.js'
export { defineModels } from './models.js'
export * from './rpc/index.js'
export { makeTlCardPreview, projectTlMessage } from './projection/tl-message.js'
export { makeTlMessageMedia, makeTlTransientMessageMedia } from './projection/tl-media.js'
export * from './util/async.js'
export * from './util/bytes.js'
export * from './util/ids.js'
export * from './util/net.js'
export * from './util/json.js'
export * from './projection/pipeline.js'
export * from './history-sync.js'
export * from './message-search.js'
export * from './postgres-search.js'
export * from './detached-message-projection.js'
export * from './message-store.js'
export * from './virtual-forward.js'
export * from './platform-service.js'
export * from './platform-subscriptions.js'
export * from './platform-data.js'
export * from './upload-manager.js'
export * from './update-manager.js'
export * from './sticker-provider.js'
export * from './sticker-rpc.js'
export * from './sync-policy.js'
export * from './sync-state-store.js'
export * from './sync-engine.js'
export * from './reaction-rpc.js'
export * from './resource-provider.js'
export * from './auth.js'
export * from './draft-store.js'
export * from './platform-account.js'
export * from './dashboard.js'
export * from './blocked-peers.js'
export * from './notification-settings.js'
export * from './dialog-folders.js'
export * from './conversation-members.js'
export * from './voice/index.js'
export * from './speech.js'
export * from './system-peer.js'
export * from './session-service.js'
export * from './stripped-thumbnail.js'
export * from './image-dimensions.js'
export * from './sticker-outline.js'
export * from './active-sessions.js'
export * from './management-service.js'

export const name = 'mtproto-bridge'
export const inject = ['mtproto', 'database', 'model', 'updateStore', 'timer']
export const provide = [
  'imPlatform', 'imSticker', 'telegramResource', 'systemPeer', 'mtprotoBridge',
  'bridgeManagement', 'historySync', 'messageProjection', 'cardThumbnail',
]

export interface BridgeConfig extends VoiceConfig {
  dcId?: number
  serverHost?: string
  serverPort?: number
  altEndpoints?: string[]
  apiPrefix?: string
  groupFilesMiniApp?: GroupFilesMiniAppConfig
  uploadPath?: string
  autoMuteGroupChats?: boolean
  blockedContentMode?: BlockedContentMode
  recalledMessageMode?: 'hide' | 'show'
  memberSyncEnabled?: boolean
  calendarUtcOffsetSeconds?: number
  linkPreview?: {
    enabled?: boolean
    thumbnails?: boolean
    cachePath?: string
    ttlSeconds?: number
    timeoutMs?: number
    maxHtmlBytes?: number
    maxImageBytes?: number
  }
  onTransferProgress?: (session: PlatformSession, progress: IMTransferProgress) => void | Promise<void>
}

const DEFAULT_GROUP_FILES = { enabled: true, path: '/group-files', publicUrl: '', secret: '', tokenTtlSeconds: 600 }
const DEFAULT_LINK_PREVIEW = {
  enabled: true, thumbnails: true, cachePath: 'data/bridge-link-preview',
  ttlSeconds: 604_800, timeoutMs: 8_000, maxHtmlBytes: 524_288, maxImageBytes: 2_097_152,
}

export const Config = z.object({
  dcId: z.natural().min(1).max(6).default(1),
  serverHost: z.string().default('127.0.0.1'),
  serverPort: z.natural().min(1).max(65_535).default(4430),
  altEndpoints: z.array(z.transform(z.string(), (endpoint) => {
    try {
      parseEndpoint(endpoint)
      return endpoint
    } catch (error) {
      throw new z.ValidationError(`invalid altEndpoints endpoint: ${formatError(error)}`, { path: ['altEndpoints'] })
    }
  })).default([]),
  apiPrefix: z.string().default('/api'),
  groupFilesMiniApp: z.object({
    enabled: z.boolean().default(DEFAULT_GROUP_FILES.enabled),
    path: z.string().default(DEFAULT_GROUP_FILES.path),
    publicUrl: z.string().default(DEFAULT_GROUP_FILES.publicUrl),
    secret: z.string().role('secret').default(DEFAULT_GROUP_FILES.secret),
    tokenTtlSeconds: z.natural().min(60).max(3_600).default(DEFAULT_GROUP_FILES.tokenTtlSeconds),
  }).default(DEFAULT_GROUP_FILES),
  uploadPath: z.string().default('data/bridge-uploads'),
  autoMuteGroupChats: z.boolean().default(true),
  blockedContentMode: z.union([z.const('show'), z.const('hide-user'), z.const('hide-related')]).default('hide-user'),
  recalledMessageMode: z.union([z.const('hide'), z.const('show')]).default('show'),
  memberSyncEnabled: z.boolean().default(true),
  ...VoiceConfigSchema,
  linkPreview: z.object({
    enabled: z.boolean().default(true).description('为入站裸链接合成 Telegram 卡片预览'),
    thumbnails: z.boolean().default(true).description('下载并缓存页面缩略图'),
    cachePath: z.string().default(DEFAULT_LINK_PREVIEW.cachePath).description('预览缓存目录，留空表示只用内存'),
    ttlSeconds: z.natural().min(60).max(31_536_000).default(DEFAULT_LINK_PREVIEW.ttlSeconds).description('预览缓存有效期（秒）'),
    timeoutMs: z.natural().min(500).max(30_000).default(DEFAULT_LINK_PREVIEW.timeoutMs).description('单次抓取超时（毫秒）'),
    maxHtmlBytes: z.natural().min(4_096).max(4_194_304).default(DEFAULT_LINK_PREVIEW.maxHtmlBytes).description('HTML 大小上限（字节）'),
    maxImageBytes: z.natural().min(4_096).max(16_777_216).default(DEFAULT_LINK_PREVIEW.maxImageBytes).description('缩略图大小上限（字节）'),
  }).description('链接预览').default(DEFAULT_LINK_PREVIEW),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

function cacheBySession<T>(create: (platform: IMPlatform, session: PlatformSession) => T) {
  const cache = new Map<string, { platform: IMPlatform, value: T }>()
  return {
    get(platform: IMPlatform, session: PlatformSession): T {
      const key = `${session.platformId}\u0000${session.platformSessionId}`
      const hit = cache.get(key)
      if (hit?.platform === platform) return hit.value
      const value = create(platform, session)
      cache.set(key, { platform, value })
      return value
    },
    delete(session: PlatformSession): void {
      cache.delete(`${session.platformId}\u0000${session.platformSessionId}`)
    },
    clear: () => cache.clear(),
  }
}

export function apply(ctx: Context, config: BridgeConfig = {}): void {
  defineModels(ctx)
  const dcId = config.dcId ?? 1
  const serverHost = config.serverHost ?? '127.0.0.1'
  const serverPort = config.serverPort ?? 4430
  const apiPrefix = (config.apiPrefix ?? '/api').replace(/\/$/, '')
  const recalledMessageMode = config.recalledMessageMode ?? 'show'
  const log = ctx.logger('bridge')
  const trace = (infoPrefixes: string[], warnPrefixes: string[] = []) => (format: string, ...args: unknown[]) => {
    if (warnPrefixes.some((p) => format.startsWith(p))) log.warn(format, ...args)
    else if (infoPrefixes.some((p) => format.startsWith(p))) log.info(format, ...args)
    else log.debug(format, ...args)
  }
  const historyTrace = trace(['slow dialogs rpc profile', 'slow media rpc profile'])
  const platforms = new IMPlatformService(ctx)
  const stickers = new IMStickerService(ctx)
  const resources = new TelegramResourceService(ctx)
  const systemPeers = new SystemPeerService(ctx)
  const messageProjection = new MessageProjectionPipeline(ctx)
  const cardThumbnails = new CardThumbnailService(ctx)
  const store = new MessageStore(ctx.database, undefined, ctx.updateStore, historyTrace)
  const historySync = new HistorySyncService(ctx, store, platforms)
  const drafts = new DraftStore(ctx.database)
  const scheduledStore = new ScheduledMessageStore(ctx.database)
  const notificationSettings = new NotificationSettingsStore(ctx.database, config.autoMuteGroupChats ?? true)
  const blockedPeers = new BlockedPeerStore(ctx.database, config.blockedContentMode ?? 'hide-user')
  const dialogFolders = new DialogFolderStore(ctx.database)
  const conversationMembers = new ConversationMemberStore(ctx.database)
  const uploads = new UploadManager(resolve(config.uploadPath ?? 'data/bridge-uploads'))
  const sendEchoes = new SendEchoes()
  const virtualForward = new VirtualForwardSources()
  const loginTokens = new LoginTokenStore()
  const lp = config.linkPreview ?? {}
  const linkPreviews = new LinkPreviewService({
    ctx,
    enabled: lp.enabled ?? true,
    thumbnails: lp.thumbnails ?? true,
    cachePath: lp.cachePath === '' ? '' : resolve(lp.cachePath ?? DEFAULT_LINK_PREVIEW.cachePath),
    ttlSeconds: lp.ttlSeconds,
    timeoutMs: lp.timeoutMs,
    maxHtmlBytes: lp.maxHtmlBytes,
    maxImageBytes: lp.maxImageBytes,
  })
  const activeSessions = new ActiveSessionStore(
    ctx.database,
    (id) => ctx.mtproto.revokeAuthKey(id),
    undefined,
    (id) => ctx.mtproto.hasAuthKey(id),
    (id, origin) => ctx.mtproto.beginAuthKeyRevocation(id, origin),
    (id) => ctx.mtproto.finishAuthKeyRevocation(id),
    (error, authKeyId) => log.warn('auth key lookup failed key=%s error=%s', authKeyId, formatError(error)),
  )
  const syncPolicy = new ConfigSyncPolicyResolver((platformId) => platforms.syncConfigFor(platformId))
  let voice: VoiceRuntime | undefined
  let scheduledDispatcher: ScheduledMessageDispatcher | undefined
  let syncEngine!: SyncEngine
  let resolveBridgeSession!: ReturnType<typeof createSessionResolver>

  const announceFavoriteStickers = async (session: PlatformSession, packId?: string, providerId?: string): Promise<void> => {
    const platform = platforms.get(session.platformId)
    if (!platform) return
    const rpc = stickerRpcs.get(platform, session)
    rpc.clearCache()
    const usePack = platform.capabilities.favoriteStickersAsPack === true && syncPolicy.resolve(session, 'favoriteStickers').pull
    if (usePack) {
      const targetProviderId = providerId
        ?? stickers.entries.find(([, p]) => p.capabilities?.ownerPlatformId === session.platformId)?.[0]
        ?? `${session.platformId}:stickers`
      const targetPackId = packId ?? 'qq-favorites'
      const list: import('@mtcute/core').tl.TypeUpdate[] = []
      const stickerset = await rpc.makeStickerSetUpdate(targetProviderId, targetPackId).catch(() => undefined)
      if (stickerset) list.push({ _: 'updateNewStickerSet', stickerset })
      list.push({ _: 'updateStickerSets' })
      await updates.publishAccountUpdates(session, list)
      return
    }
    await updates.publishAccountUpdates(session, [{ _: 'updateFavedStickers' }])
  }

  const stickerRpcs = cacheBySession((platform, session) => new StickerRpc(ctx.database, stickers, platform, session, dcId, undefined, {
    isFavoriteSyncEnabled: () => {
      const dec = syncPolicy.resolve(session, 'favoriteStickers')
      return dec.pull || dec.push
    },
    onFavoritesChanged: async ({ providerId, packId, asPack }) => {
      if (asPack && providerId && stickers.get(providerId)) {
        stickers.touch(providerId, session.platformSessionId)
      }
      await announceFavoriteStickers(session, packId, providerId)
    },
  }))
  const reactionRpcs = cacheBySession((platform, session) => new ReactionRpc(platform, session, ctx.database, dcId))
  const sharedStates = new Map<string, SessionIndex>()

  const updates = new UpdateManager({
    database: ctx.database,
    platforms,
    store,
    updateStore: ctx.updateStore,
    sendUpdate: (authKeyId, update, exclude) => ctx.mtproto.sendUpdateToAuthKey(authKeyId, update, exclude),
    dcId,
    sharedStates,
    onTrace: trace(['channel difference reset'], ['abandoned update delivery']),
    projectSticker: (session, sticker) => stickerRpcs.get(platforms.require(session.platformId), session).makeMessageMedia(sticker),
    blockedPeers,
    registerReactions: (session, message) => reactionRpcs.get(platforms.require(session.platformId), session).registerContext(message.conversationId, message.reactionContext),
    messageProjection,
    recalledMessageMode,
    registerCustomEmoji: (session, conversationId, def) => reactionRpcs.get(platforms.require(session.platformId), session).registerInlineCustomEmoji(conversationId, def),
    sendEchoes,
    linkPreviews,
    onLinkPreviewReady: (session, conversation, message) => {
      void store.findProjectedByPlatformId(session.platformSessionId, conversation.id, message.id)
        .then((stored) => stored && subscriptions.ingestLocalEvent(session, {
          type: 'message-edit',
          eventId: linkPreviewEditEventId(stored.source.conversationId, stored.source.id),
          conversation,
          message: stored.source,
        }, { forceDelivery: true }))
        .catch((error) => log.warn('link preview update failed conversation=%s message=%s error=%s', conversation.id, message.id, formatError(error)))
    },
    cardThumbnails: cardThumbnails.cache,
  })
  syncEngine = new SyncEngine({
    database: ctx.database,
    platforms,
    store,
    policy: syncPolicy,
    notificationSettings,
    dialogFolders,
    blockedPeers,
    drafts,
    updates,
    schedule: (callback, delayMs) => ctx.timeout(callback, delayMs),
    onConversationUpdated: (sid, conversation) => resolveBridgeSession?.updateConversationCache(sid, conversation),
    onFavoriteStickersChanged: async (session, packId) => {
      const providerId = stickers.entries.find(([, p]) => p.capabilities?.ownerPlatformId === session.platformId)?.[0]
        ?? `${session.platformId}:stickers`
      if (stickers.get(providerId)) stickers.touch(providerId, session.platformSessionId)
      await announceFavoriteStickers(session, packId, providerId)
    },
    getActiveSessions: () => platforms.sessions.map((b) => b.session),
    onTrace: trace([]),
    onWarn: (format, ...args) => log.warn(format, ...args),
  })
  const subscriptions = new PlatformSubscriptionManager(ctx.database, platforms, store, {
    recalledMessageMode,
    conversationMembers,
    sync: syncEngine,
    onConversationUpdated: (sid, conversation) => resolveBridgeSession?.updateConversationCache(sid, conversation),
    onSessionActivated: (session) => {
      void syncEngine.onSessionActivated(session).catch((error) => log.warn('sync activation failed: %s', formatError(error)))
      void updates.warmContacts(session).catch((error) => log.warn('contacts warmup failed: %s', formatError(error)))
    },
    onSessionDeactivated: (session) => {
      syncEngine.onSessionDeactivated(session.platformSessionId)
    },
    onTrace: trace(['slow local event profile']),
    onError: (error, session) => log.warn(
      'platform subscription failed platform=%s session=%s error=%s',
      session?.platformId ?? 'unknown', session?.platformSessionId ?? 'unknown', formatError(error, true),
    ),
    onCommit: async (session, event, options) => {
      const published = event.event.type === 'voice-call'
        ? void await voice?.handleEvent(session, event.event)
        : await updates.publish(session, event, options)
      platforms.emitCommittedEvent(session, event)
      return published
    },
  })
  platforms.setIngress((session, event, options) => subscriptions.ingestLocalEvent(session, event, options))
  platforms.setStopPlatform((platformId) => subscriptions.stopPlatform(platformId)
    .catch((error) => log.warn('failed to stop platform sessions (%s): %s', platformId, formatError(error))))

  systemPeers.register(new RequestInboxSystemPeerProvider(
    store,
    async (session, id, action) => {
      const platform = platforms.require(session.platformId)
      if (!platform.resolveRequest) throw new SystemPeerCallbackError('REQUEST_RESOLVE_UNAVAILABLE')
      const resolved = await platform.resolveRequest(session, id, action)
      if (action === 'accept') sharedStates.get(session.platformSessionId)?.invalidateContacts()
      return resolved
    },
    async (session, request) => { await subscriptions.ingestLocalEvent(session, { type: 'request', request, delivery: 'recovery' }) },
    (message, error) => error === undefined ? log.error(message) : log.error('%s\n%s', message, formatError(error, true)),
  ))

  resolveBridgeSession = createSessionResolver({
    ctx, platforms, resources, store, drafts, notificationSettings, blockedPeers, dialogFolders,
    subscriptions, uploads, systemPeers, messageProjection, sendEchoes, conversationMembers,
    linkPreviews, dcId, historyTrace, sync: syncEngine, sharedStates, virtualForward,
    publishFolderPeers: (session, folderPeers, ptsCount, opts) => updates.publishFolderPeers(session, folderPeers, ptsCount, opts),
    stickerRpcFor: (p, s) => stickerRpcs.get(p, s),
    reactionRpcFor: (p, s) => reactionRpcs.get(p, s),
    onDraftUpdate: (session, update, exclude) => updates.publishDraft(session, update, exclude),
    onTransferProgress: config.onTransferProgress,
    onAuthorizedSession: async (session, authKeyId, rpcContext) => {
      await activeSessions.touch(rpcContext, session)
      await voice?.replay(session, authKeyId)
      updates.requestRecovery(rpcContext)
    },
    onResumedConnection: (_session, _authKeyId, rpcContext, idleMs) => {
      log.info('connection resumed after %d ms; requesting update recovery', idleMs)
      updates.requestRecovery(rpcContext)
    },
    scheduled: scheduledStore,
    onScheduledChange: () => { void scheduledDispatcher?.rescan() },
    cardThumbnails: cardThumbnails.cache,
    calendarUtcOffsetSeconds: config.calendarUtcOffsetSeconds,
  })
  const requireBridgeSession: BridgeSessionResolver = async (rpcContext, ...rest) => {
    const state = await resolveBridgeSession(rpcContext, ...rest)
    historySync.touch(state.session.platformSessionId, rpcContext.mtprotoRpc?.request._)
    return state
  }
  new MtprotoBridgeService(ctx, requireBridgeSession, dcId, virtualForward)

  const dashboard = registerDashboard({
    ctx, platforms, stickers, systemPeers, loginTokens, subscriptions, serverHost, serverPort, apiPrefix,
    stickerRpcFor: (p, s) => stickerRpcs.get(p, s),
  })
  new BridgeManagementService(ctx, dashboard.managementSource)
  ctx.inject(['server'], (sctx) => {
    registerGroupFilesMiniApp(sctx, platforms, requireBridgeSession, config.groupFilesMiniApp)
  })

  const deliverScheduled = async (message: ScheduledMessage): Promise<number | undefined> => {
    const [row] = await ctx.database.get('mtproto_platform_session', { id: message.platformSessionId, active: true })
    if (!row) throw new Error(`platform session is not active: ${message.platformSessionId}`)
    const state = await resolveBridgeSession.buildState({ platformId: row.platformId, platformSessionId: message.platformSessionId })
    const delivered = await state.dialogs.deliverScheduled(message)
    await updates.publishAccountUpdates(state.session, [{
      _: 'updateDeleteScheduledMessages',
      peer: delivered.peer,
      messages: [message.tlMessageId],
      sentMessages: delivered.sentTlMessageId === undefined ? undefined : [delivered.sentTlMessageId],
    }])
    return delivered.sentTlMessageId
  }
  scheduledDispatcher = new ScheduledMessageDispatcher(ctx, scheduledStore, deliverScheduled)
  const memberSync = new ConversationMemberSyncWorker(
    ctx, () => platforms.sessions, store, conversationMembers,
    (id) => historySync.lastActivityAt(id),
    { enabled: config.memberSyncEnabled ?? true, log: (level, format, ...args) => log[level](format, ...args) },
  )

  const reserveAuthorization = createAuthorizationReservationQueue()
  registerActiveSessionRpc(ctx.mtproto, activeSessions, async (rpc) => (await requireBridgeSession(rpc)).session, reserveAuthorization)
  registerAuthRpc({ ctx, platforms, store, resolveSession: requireBridgeSession, reserveAuthorization, loginTokens })
  voice = registerVoice(ctx, { config, platforms, store, updates, requireSession: requireBridgeSession })
  registerRpcMessages({ ctx, resolveSession: requireBridgeSession, updates, uploads })
  registerRpcStubs(ctx, requireBridgeSession, { dcId, serverHost, serverPort, altEndpoints: config.altEndpoints })

  ctx.on('im-platform/session', (event, binding) => {
    if (event === 'deactivate') {
      syncEngine.onSessionDeactivated(binding.session.platformSessionId)
      stickerRpcs.delete(binding.session)
      reactionRpcs.delete(binding.session)
      stickers.releaseSession(binding.session.platformSessionId)
      resolveBridgeSession.releaseSession(binding.session.platformSessionId)
      return
    }
    void syncEngine.onSessionActivated(binding.session).catch((error) => log.warn('sync activation failed: %s', formatError(error)))
    void updates.warmContacts(binding.session).catch((error) => log.warn('contacts warmup failed: %s', formatError(error)))
    void systemPeers.bootstrap(binding.session).catch((error) => log.warn('system peer bootstrap failed: %s', formatError(error)))
  })
  ctx.on('im-platform/change', (event, platformId, platform) => {
    log.info('IM platform %sed: %s', event, platformId)
    if (event === 'register') {
      void ctx.database.prepared().then(async () => {
        await dashboard.provision(platformId)
        await dashboard.publishStickerPacks()
        await subscriptions.startActiveSessions(platformId)
      }).catch((error) => log.warn('failed to start platform sessions (%s): %s', platformId, formatError(error)))
      return
    }
    platforms.deactivateSession(platformId, platform)
    dashboard.removePlatform(platformId)
  })

  let stopped = false
  const ensureIndexes = () => {
    void ctx.database.prepared().then(() => store.ensureSearchIndexes()).catch((error) => {
      log.warn('postgres search index setup failed: %s', formatError(error))
      if (!stopped) ctx.timeout(ensureIndexes, 60_000)
    })
  }
  ctx.timeout(ensureIndexes, 1_500)
  memberSync.start()
  ctx.interval(() => {
    void drafts.pinnedUploadIds()
      .then((pinned) => uploads.sweep(UPLOAD_ABANDONED_TTL_MS, Date.now(), {
        keep: (sessionId, fileId) => pinned.get(sessionId)?.has(fileId) ?? false,
      }))
      .then((r) => {
        if (r.staged || r.prepared || r.directories) {
          log.info('released abandoned uploads staged=%d prepared=%d directories=%d', r.staged, r.prepared, r.directories)
        }
      })
      .catch((error) => log.warn('upload sweep failed: %s', formatError(error)))
  }, 10 * 60_000)
  ctx.effect(() => {
    void scheduledDispatcher!.start().catch((error) => log.warn('scheduled message dispatcher failed to start: %s', formatError(error)))
    return () => {
      stopped = true
      syncEngine.stop()
      scheduledDispatcher!.stop()
      resolveBridgeSession.clear()
      stickerRpcs.clear()
      reactionRpcs.clear()
    }
  }, 'mtproto-bridge.lifecycle')
  ctx.effect(async () => {
    await ctx.database.prepared()
    await Promise.all(platforms.ids.map((id) => dashboard.provision(id)))
    await dashboard.publishStickerPacks()
    await subscriptions.startActiveSessions()
    return () => subscriptions.stop()
  })

  ctx.mtproto.broadcastUpdate({ _: 'updateShort', update: { _: 'updateConfig' }, date: unixNow() })
  log.info('bridge backend registered (platforms: %s)', platforms.ids.join(', '))
}
