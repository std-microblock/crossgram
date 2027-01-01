import { Service, type Context } from 'cordis'
import type { tl } from '@mtcute/core'
import {
  RpcError, authKeyIdHex, type Awaitable, type RpcResult, type ServerRpcContext,
} from '@mtproto-relay/mtproto'
import type { BlockedPeerStore } from './blocked-peers.js'
import type { CardThumbnailCache } from './card-thumbnail.js'
import type { ConversationMemberStore } from './conversation-members.js'
import type { DialogFolderStore } from './dialog-folders.js'
import type { DraftStore } from './draft-store.js'
import type { LinkPreviewService } from './link-preview.js'
import type { MessageStore } from './message-store.js'
import type { IMUserRow } from './models.js'
import type { NotificationSettingsStore } from './notification-settings.js'
import { sessionFromRow, type PlatformLookup } from './platform-service.js'
import type { PlatformSubscriptionManager } from './platform-subscriptions.js'
import type { IMPlatform, IMTransferProgress, JsonObject, PlatformSession } from './platform.js'
import { MessageProjectionPipeline } from './projection/pipeline.js'
import type { ReactionRpc } from './reaction-rpc.js'
import type { TelegramResourceService } from './resource-provider.js'
import { DialogRpc, SessionIndex } from './rpc/index.js'
import type { ScheduledMessageStore } from './scheduled-messages.js'
import type { SendEchoes } from './send-echoes.js'
import type { StickerRpc } from './sticker-rpc.js'
import type { SyncEngine } from './sync-engine.js'
import type { SystemPeerService } from './system-peer.js'
import type { UploadManager } from './upload-manager.js'
import { VirtualForwardSources, type VirtualForwardSource } from './virtual-forward.js'
import { SingleFlight } from './util/async.js'

/** 已授权连接静默超过该时长后重新发起 RPC，视为客户端从休眠/冻结恢复，重发补差通知。 */
const CONNECTION_RESUME_GAP_MS = 120_000

export interface BridgeSessionIdentity {
  platformId: string
  platformSessionId: string
}

export interface BridgeSessionState {
  generation: object
  platform: IMPlatform
  session: PlatformSession
  /** The sole bridge capability reused by virtual message features. */
  projection: MessageProjectionPipeline
  dialogs: DialogRpc
  stickers: StickerRpc
}

export type BridgeSessionResolver = (
  rpc: ServerRpcContext,
  provisionalIdentity?: BridgeSessionIdentity,
  cache?: boolean,
) => Promise<BridgeSessionState>

export interface ManagedBridgeSessionResolver extends BridgeSessionResolver {
  buildState(identity: BridgeSessionIdentity): Promise<BridgeSessionState>
  updateConversationCache(platformSessionId: string, conversation: import('./platform.js').IMConversation): void
  releaseSession(platformSessionId: string): void
  clear(): void
}

export interface SessionResolverOptions {
  ctx: Context
  platforms: PlatformLookup
  stickerRpcFor: (platform: IMPlatform, session: PlatformSession) => StickerRpc
  reactionRpcFor: (platform: IMPlatform, session: PlatformSession) => ReactionRpc
  resources: TelegramResourceService
  store: MessageStore
  drafts: DraftStore
  notificationSettings: NotificationSettingsStore
  blockedPeers: BlockedPeerStore
  dialogFolders: DialogFolderStore
  subscriptions: PlatformSubscriptionManager
  uploads: UploadManager
  systemPeers: SystemPeerService
  generation?: object
  onDraftUpdate: (
    session: PlatformSession,
    update: tl.RawUpdateDraftMessage,
    excludeAuthKeyId?: string,
  ) => Promise<void>
  onTransferProgress?: (session: PlatformSession, progress: IMTransferProgress) => void | Promise<void>
  dcId?: number
  historyTrace?: (format: string, ...args: unknown[]) => void
  onAuthorizedSession?: (
    session: PlatformSession,
    authKeyId: string,
    rpc: ServerRpcContext,
  ) => void | Promise<void>
  /**
   * 一条已授权连接在长时间静默（客户端休眠/后台冻结）后再次发起 RPC 时回调。
   * 服务端认为连接一直存活、没有触发过 `onAuthorizedSession`，但客户端实际上错过了静默期间的推送。
   */
  onResumedConnection?: (
    session: PlatformSession,
    authKeyId: string,
    rpc: ServerRpcContext,
    idleMs: number,
  ) => void | Promise<void>
  messageProjection?: MessageProjectionPipeline
  sendEchoes?: SendEchoes
  scheduled?: ScheduledMessageStore
  onScheduledChange?: () => void
  conversationMembers?: ConversationMemberStore
  linkPreviews?: LinkPreviewService
  cardThumbnails?: CardThumbnailCache
  calendarUtcOffsetSeconds?: number
  sync?: SyncEngine
  publishFolderPeers?: (
    session: PlatformSession,
    folderPeers: tl.RawFolderPeer[],
    ptsCount: number,
    options?: { excludeAuthKeyId?: string, deliveredViaRpc?: boolean, date?: number },
  ) => Promise<tl.RawUpdates>
  /** Shared per-`platformSessionId` ID index map (defaults to an internal map). */
  sharedStates?: Map<string, SessionIndex>
  /** Peers the relay only projects, so plugins can make their messages forwardable. */
  virtualForward?: VirtualForwardSources
}

/** Public Cordis seam for feature plugins that extend authorized Bridge RPCs. */
export class MtprotoBridgeService extends Service {
  constructor(
    ctx: Context,
    private readonly _resolveSession: BridgeSessionResolver,
    /** Data centre this bridge advertises for its own synthetic media locations. */
    readonly dcId = 1,
    /** Peers the relay only projects, so plugins can make their messages forwardable. */
    readonly virtualForward = new VirtualForwardSources(),
  ) {
    super(ctx, 'mtprotoBridge')
  }

  resolveSession(rpc: ServerRpcContext): Promise<BridgeSessionState> {
    return this._resolveSession(rpc)
  }

  /** Register forwarded content for a peer this plugin projects instead of the platform. */
  registerForwardSource(source: VirtualForwardSource): () => void {
    return this.virtualForward.register(source)
  }
}

export function requireAuthKey(rpc: ServerRpcContext): Uint8Array {
  if (!rpc.authKeyId) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
  return rpc.authKeyId
}

export function authedRpc<M extends tl.RpcMethod['_']>(
  ctx: Context,
  resolveSession: BridgeSessionResolver,
  method: M,
  handler: (
    state: BridgeSessionState,
    request: Extract<tl.RpcMethod, { _: M }>,
    rpc: ServerRpcContext,
  ) => Awaitable<RpcResult | undefined>,
): () => void
export function authedRpc(
  ctx: Context,
  resolveSession: BridgeSessionResolver,
  method: string,
  handler: (
    state: BridgeSessionState,
    request: tl.RpcMethod,
    rpc: ServerRpcContext,
  ) => Awaitable<RpcResult | undefined>,
): () => void
export function authedRpc(
  ctx: Context,
  resolveSession: BridgeSessionResolver,
  method: string,
  handler: (
    state: BridgeSessionState,
    request: tl.RpcMethod,
    rpc: ServerRpcContext,
  ) => Awaitable<RpcResult | undefined>,
): () => void {
  return ctx.mtproto.register(method, async (rpc, request) =>
    handler(await resolveSession(rpc), request, rpc))
}

export async function ensureSelfUser(
  store: MessageStore,
  session: PlatformSession,
  metadata: JsonObject,
): Promise<IMUserRow> {
  return await store.getUser(session.platformId, session.userId)
    ?? await store.upsertUser(session, {
      id: session.userId,
      firstName: (metadata.firstName as string) ?? 'Bridge',
      lastName: metadata.lastName as string | undefined,
      username: metadata.username as string | undefined,
      metadata,
    })
}

/** 先持久化绑定并挂载平台状态，确保后续能接收瞬态重放后再完成会话初始化。 */
export async function finalizeAuthorizedSession(
  rpc: ServerRpcContext,
  state: BridgeSessionState,
  persistBinding: () => Promise<unknown>,
  resolveSession: (rpc: ServerRpcContext) => Promise<BridgeSessionState>,
): Promise<void> {
  await persistBinding()
  rpc.setPlatformData(state)
  await resolveSession(rpc)
}

export function createSessionResolver(options: SessionResolverOptions): ManagedBridgeSessionResolver {
  const {
    ctx, platforms, stickerRpcFor, reactionRpcFor, resources, store, drafts,
    notificationSettings, blockedPeers, dialogFolders, subscriptions, uploads, systemPeers,
    onDraftUpdate, onTransferProgress, dcId = 1, historyTrace, onAuthorizedSession,
    sendEchoes, scheduled, onScheduledChange, conversationMembers, linkPreviews,
    cardThumbnails, calendarUtcOffsetSeconds, sync, publishFolderPeers, virtualForward,
  } = options
  const generation = options.generation ?? {}
  const projection = options.messageProjection ?? new MessageProjectionPipeline(ctx)
  const loading = new SingleFlight<string, BridgeSessionState>()
  const authorizingConnections = new SingleFlight<object, void>()
  const authorizedConnections = new WeakSet<object>()
  const connectionLastRpcAt = new WeakMap<object, number>()
  const sharedStates = options.sharedStates ?? new Map<string, SessionIndex>()

  const sharedStateFor = (platformSessionId: string): SessionIndex => {
    let index = sharedStates.get(platformSessionId)
    if (!index) {
      index = new SessionIndex()
      sharedStates.set(platformSessionId, index)
    }
    return index
  }

  const notifyAuthorizedSession = async (session: PlatformSession, rpc: ServerRpcContext): Promise<void> => {
    if (!rpc.authKeyId) return
    const connection = rpc.connection
    const now = Date.now()
    const seenAt = connectionLastRpcAt.get(connection)
    connectionLastRpcAt.set(connection, now)
    if (authorizedConnections.has(connection)) {
      // 服务端看到的连接一直活着（服务端推送会重置 socket 空闲超时），但客户端可能整夜休眠/被系统冻结：
      // 它错过了静默期间的全部推送，却拿不到 updatesTooLong（只在连接首次授权时发）。客户端恢复后的
      // 第一条 RPC 就是触发补差的时机。
      if (seenAt !== undefined && now - seenAt >= CONNECTION_RESUME_GAP_MS) {
        try {
          await options.onResumedConnection?.(session, authKeyIdHex(rpc.authKeyId), rpc, now - seenAt)
        } catch {
          // 补差通知失败不能影响当前 RPC；下次恢复还会再触发。
        }
      }
      return
    }
    if (!onAuthorizedSession) return
    await authorizingConnections.run(connection, async () => {
      if (authorizedConnections.has(connection)) return
      await onAuthorizedSession(session, authKeyIdHex(rpc.authKeyId!), rpc)
      authorizedConnections.add(connection)
    })
  }

  const makeState = async (
    identity: BridgeSessionIdentity,
    stateOptions: { notifyRpc?: ServerRpcContext, authKeyId?: string } = {},
  ): Promise<BridgeSessionState> => {
    const platform = platforms.get(identity.platformId)
    if (!platform) throw new RpcError(500, 'PLATFORM_NOT_AVAILABLE')
    const [row] = await ctx.database.get('mtproto_platform_session', {
      id: identity.platformSessionId,
      active: true,
    })
    if (!row) throw new RpcError(401, 'PLATFORM_SESSION_REVOKED')
    const [auth] = await ctx.database.get('mtproto_auth_session', {
      platformId: identity.platformId,
      platformSessionId: identity.platformSessionId,
    })
    if (!auth) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
    const session = sessionFromRow(row, auth.virtualPhone)
    const selfRow = await ensureSelfUser(store, session, row.metadata)
    await subscriptions.ensure(session)
    if (stateOptions.notifyRpc) await notifyAuthorizedSession(session, stateOptions.notifyRpc)
    const stickers = stickerRpcFor(platform, session)
    const state: BridgeSessionState = {
      generation, platform, session, projection, stickers,
      dialogs: undefined as never,
    }
    state.dialogs = new DialogRpc(platform, session, store, {
      uploads,
      onTransferProgress,
      dcId,
      stickers,
      reactions: reactionRpcFor(platform, session),
      resources,
      onLocalEvent: (localSession, event, eventOptions) =>
        subscriptions.ingestLocalEvent(localSession, event, eventOptions),
      authKeyId: stateOptions.authKeyId,
      onTrace: historyTrace,
      drafts,
      onDraftUpdate,
      notificationSettings,
      authenticatedSelfId: selfRow.id,
      blockedPeers,
      dialogFolders,
      systemPeers,
      messageProjection: projection,
      virtualForward: virtualForward && {
        resolve: (fromPeer, messageIds) => virtualForward.resolve(state, fromPeer, messageIds),
      },
      sendEchoes,
      scheduled,
      onScheduledChange,
      conversationMembers,
      linkPreviews,
      cardThumbnails,
      sharedState: sharedStateFor(session.platformSessionId),
      calendarUtcOffsetSeconds,
      sync,
      publishFolderPeers,
      transcribeSpeech: (input) => Promise.resolve(
        ctx.waterfall(ctx, 'bridge/speech/transcribe', input, () => undefined),
      ),
    })
    return state
  }

  const requireSession: ManagedBridgeSessionResolver = Object.assign(
    async (
      rpc: ServerRpcContext,
      provisionalIdentity?: BridgeSessionIdentity,
      cache = true,
    ): Promise<BridgeSessionState> => {
      const cached = cache ? rpc.getPlatformData<BridgeSessionState | null>() : undefined
      if (
        cached?.generation === generation
        && platforms.get(cached.session.platformId) === cached.platform
      ) {
        await notifyAuthorizedSession(cached.session, rpc)
        return cached
      }
      const authKeyId = authKeyIdHex(requireAuthKey(rpc))
      if (!cache) {
        if (!provisionalIdentity) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
        return makeState(provisionalIdentity, { authKeyId })
      }

      while (true) {
        const state = await loading.run(authKeyId, async () => {
          const [binding] = await ctx.database.get('mtproto_auth_binding', { authKeyId })
          if (!binding) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
          return makeState(binding, { notifyRpc: rpc, authKeyId })
        })
        if (platforms.get(state.session.platformId) !== state.platform) continue
        rpc.setPlatformData(state)
        await notifyAuthorizedSession(state.session, rpc)
        return state
      }
    },
    {
      buildState: (identity: BridgeSessionIdentity) => makeState(identity),
      updateConversationCache: (platformSessionId: string, conversation: import('./platform.js').IMConversation) => {
        const index = sharedStates.get(platformSessionId)
        if (index) index.conversations.set(conversation.id, conversation)
      },
      releaseSession: (platformSessionId: string) => { sharedStates.delete(platformSessionId) },
      clear: () => { sharedStates.clear() },
    },
  )
  return requireSession
}
