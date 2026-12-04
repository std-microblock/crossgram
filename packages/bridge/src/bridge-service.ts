import { Service, type Context } from 'cordis'
import type { ServerRpcContext } from '@mtproto-relay/mtproto'
import type { DialogRpc } from './dialogs.js'
import type { IMPlatform, PlatformSession } from './platform.js'
import type { StickerRpc } from './sticker-rpc.js'
import type { MessageProjectionPipeline } from './message-projection.js'
import { VirtualForwardSources, type VirtualForwardSource } from './virtual-forward.js'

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
  provisionalIdentity?: { platformId: string, platformSessionId: string },
  cache?: boolean,
) => Promise<BridgeSessionState>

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
