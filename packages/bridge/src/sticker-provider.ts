import { Service, type Context } from 'cordis'
import type {
  IMConversationRef, IMDirectDownload, IMMediaSource, JsonValue, PlatformSession, Unsubscribe,
} from './platform.js'

export type IMStickerFormat = 'static' | 'animated' | 'video'

export interface IMStickerRef {
  providerId: string
  stickerId: string
}

export interface IMStickerThumbnail {
  mimeType: string
  size: number
  width: number
  height: number
  locator?: JsonValue
}

export interface IMSticker extends IMStickerRef {
  packId?: string
  title?: string
  emoji?: string[]
  keywords?: string[]
  format: IMStickerFormat
  mimeType: string
  width?: number
  height?: number
  size?: number
  version?: number
  thumbnail?: IMStickerThumbnail
  outline?: Uint8Array
  locator?: JsonValue
}

export interface IMStickerPackSummary {
  providerId: string
  packId: string
  title: string
  shortName?: string
  count?: number
  cover?: IMStickerRef
  version?: number
  automaticAssociation?: 'provider-account'
}

export interface IMStickerPack extends IMStickerPackSummary {
  stickers: IMSticker[]
}

export interface StickerProviderContext {
  session: PlatformSession
  conversation?: IMConversationRef
  platformKind: string
}

export interface StickerPageQuery {
  cursor?: string
  limit?: number
}

export interface IMStickerPackPage {
  packs: IMStickerPackSummary[]
  nextCursor?: string
}

export interface IMStickerPage {
  stickers: IMSticker[]
  nextCursor?: string
}

export interface IMStickerAsset {
  source: IMMediaSource
  mimeType: string
  size?: number
  width?: number
  height?: number
}

export type IMStickerSendPlan =
  | { type: 'native', providerId: string, stickerId: string, packId?: string, reference: JsonValue }
  | {
      type: 'upload', providerId: string, stickerId: string, packId?: string,
      format: IMStickerFormat, mimeType: string, emoji?: string[], width?: number, height?: number,
      source: IMMediaSource,
    }

export interface StickerProviderCapabilities {
  platformKinds?: string[]
  ownerPlatformId?: string
  sessionScoped?: boolean
  conversationScoped?: boolean
  search?: boolean
  canonicalLookup?: boolean
}

export interface IMStickerProvider {
  readonly capabilities?: StickerProviderCapabilities
  listPacks(context: StickerProviderContext, query?: StickerPageQuery): Promise<IMStickerPackPage>
  getPack(context: StickerProviderContext, packId: string): Promise<IMStickerPack | null>
  getSticker(context: StickerProviderContext, stickerId: string): Promise<IMSticker | null>
  search?(context: StickerProviderContext, query: {
    text?: string, emoji?: string, cursor?: string, limit?: number,
  }): Promise<IMStickerPage>
  listSavedStickers?(context: StickerProviderContext, query?: StickerPageQuery): Promise<IMStickerPage>
  openAsset(context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset>
  resolveAssetUrl?(context: StickerProviderContext, sticker: IMSticker): Promise<IMDirectDownload | undefined>
  openThumbnail?(context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset | null>
  prepareSend?(context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerSendPlan | null>
  setSavedSticker?(context: StickerProviderContext, sticker: IMSticker, saved: boolean): Promise<void>
}

export function isAutomaticallyAssociated(
  provider: IMStickerProvider,
  pack: IMStickerPackSummary,
  targetPlatformId: string,
): boolean {
  return pack.automaticAssociation === 'provider-account'
    && provider.capabilities?.ownerPlatformId === targetPlatformId
}

export function providerBelongsToAccount(
  provider: IMStickerProvider,
  targetPlatformId: string,
  targetPlatformKind: string,
): boolean {
  const owner = provider.capabilities?.ownerPlatformId
  if (owner) return owner === targetPlatformId
  const kinds = provider.capabilities?.platformKinds
  return !kinds?.length || kinds.includes(targetPlatformKind)
}

export class IMStickerService extends Service {
  private readonly _providers = new Map<string, IMStickerProvider>()
  private readonly _sessionRevisions = new Map<string, number>()
  private _revision = 0

  constructor(ctx: Context) {
    super(ctx, 'imSticker')
  }

  register(provider: IMStickerProvider, id: string): Unsubscribe {
    return this.ctx.effect(() => {
      if (this._providers.has(id)) throw new Error(`duplicate sticker provider ID: ${id}`)
      this._providers.set(id, provider)
      this._revision++
      this.ctx.emit('im-sticker/change')
      return () => {
        if (this._providers.get(id) !== provider) return
        this._providers.delete(id)
        this._revision++
        this.ctx.emit('im-sticker/change')
      }
    }, `imSticker.register(${id})`)
  }

  touch(id: string, platformSessionId?: string): void {
    if (!this._providers.has(id)) throw new Error(`sticker provider is not registered: ${id}`)
    if (!platformSessionId) this._revision++
    else this._sessionRevisions.set(platformSessionId, (this._sessionRevisions.get(platformSessionId) ?? 0) + 1)
    this.ctx.emit('im-sticker/change')
  }

  revisionFor(platformSessionId: string): string {
    return `${this._revision}:${this._sessionRevisions.get(platformSessionId) ?? 0}`
  }

  releaseSession(platformSessionId: string): void {
    this._sessionRevisions.delete(platformSessionId)
  }

  get(id: string): IMStickerProvider | undefined {
    return this._providers.get(id)
  }

  require(id: string): IMStickerProvider {
    const provider = this._providers.get(id)
    if (!provider) throw new Error(`sticker provider is not registered: ${id}`)
    return provider
  }

  get entries(): Array<[string, IMStickerProvider]> {
    return [...this._providers.entries()]
  }

  get ids(): string[] {
    return [...this._providers.keys()]
  }

  async setPackAssigned(
    platformSessionId: string,
    providerId: string,
    providerPackId: string,
    assigned: boolean,
  ): Promise<void> {
    const query = { platformSessionId, providerId, providerPackId }
    const [existing] = await this.ctx.database.get('mtproto_sticker_set_install', query)
    if (!assigned && !existing) return
    const sortOrder = existing?.sortOrder
      ?? (assigned ? await this.ctx.database.get('mtproto_sticker_set_install', { platformSessionId }) : [])
        .reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1
    await this.ctx.database.upsert('mtproto_sticker_set_install', [{
      ...query,
      installedAt: existing?.installedAt ?? new Date(),
      sortOrder,
      archived: false,
      uninstalled: !assigned,
    }], ['platformSessionId', 'providerId', 'providerPackId'])
    this.ctx.emit('im-sticker/change')
  }
}
