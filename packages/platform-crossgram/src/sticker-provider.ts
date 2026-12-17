import {
  BoundedMap, formatError, isHttpUrl, mapConcurrent,
  type IMSticker, type IMStickerAsset, type IMStickerPack, type IMStickerProvider, type JsonValue,
  type StickerPageQuery, type StickerProviderContext,
} from '@mtproto-relay/bridge'
import type { QQNTClient } from './client.js'
import type { QQStickerReference, WireSticker, WireStickerPack } from './protocol.js'

const STICKER_IMAGE_MIMES = new Set(['image/gif', 'image/apng', 'image/png', 'image/jpeg', 'image/webp', 'image/bmp'] as const)
type StickerImageMime = typeof STICKER_IMAGE_MIMES extends Set<infer T> ? T : never

interface QQStickerLogger {
  warn(format: string, ...args: unknown[]): void
}

export class QQStickerProvider implements IMStickerProvider {
  readonly capabilities
  private readonly favoriteAssets = new BoundedMap<string, { url: string, size: number, mimeType?: string }>(512)

  constructor(
    private readonly client: QQNTClient,
    private readonly providerId: string,
    private readonly logger?: QQStickerLogger,
    ownerPlatformId?: string,
  ) {
    this.capabilities = { platformKinds: ['qq'], sessionScoped: true, ownerPlatformId }
  }

  async listPacks(_context: StickerProviderContext, query: StickerPageQuery = {}) {
    const page = await this.client.getStickerPacks(query)
    return {
      packs: page.packs.map((pack) => ({
        ...pack,
        providerId: this.providerId,
        automaticAssociation: pack.packId === 'qq-favorites' ? 'provider-account' as const : undefined,
      })),
      nextCursor: page.nextCursor,
    }
  }

  async getPack(_context: StickerProviderContext, packId: string): Promise<IMStickerPack | null> {
    const pack = await this.client.getStickerPack(packId)
    return pack ? this.mapPack(pack) : null
  }

  async getSticker(_context: StickerProviderContext, stickerId: string): Promise<IMSticker | null> {
    const sticker = await this.client.getSticker(stickerId)
    return sticker ? this.mapSticker(sticker) : null
  }

  async listSavedStickers(_context: StickerProviderContext, query: StickerPageQuery = {}) {
    const page = await this.client.getSavedStickers(query)
    return {
      stickers: await this.mapStickers(page.stickers, (id, err) =>
        this.logger?.warn('Skipping QQ saved sticker %s because its asset could not be prepared: %s', id, err)),
      nextCursor: page.nextCursor,
    }
  }

  async openAsset(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset> {
    const reference = sticker.locator as unknown as QQStickerReference | undefined
    if (!reference) throw new Error(`QQ sticker ${sticker.stickerId} has no native reference`)
    return {
      source: this.client.stickerSource(reference, sticker.size),
      mimeType: sticker.mimeType,
      size: sticker.size,
      width: sticker.width,
      height: sticker.height,
    }
  }

  async openThumbnail(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset | null> {
    const reference = sticker.locator as unknown as QQStickerReference | undefined
    if (!reference || reference.kind !== 'market' || !reference.animated || !sticker.thumbnail) return null
    return {
      source: this.client.stickerSource({ ...reference, animated: false, mimeType: 'image/png' }, sticker.thumbnail.size),
      mimeType: sticker.thumbnail.mimeType,
      size: sticker.thumbnail.size,
      width: sticker.thumbnail.width,
      height: sticker.thumbnail.height,
    }
  }

  async resolveAssetUrl(_context: StickerProviderContext, sticker: IMSticker) {
    const reference = sticker.locator as unknown as QQStickerReference | undefined
    if (!reference) return
    if (reference.kind === 'favorite' && reference.locator) {
      return this.client.resolveFileUrlForDirectDownload(reference.locator)
    }
    const url = reference.kind === 'sysface'
      ? reference.url
      : reference.kind === 'favorite'
        ? reference.url ?? reference.path
        : reference.animated ? reference.dynamicPath : reference.staticPath
    if (!url || !isHttpUrl(url)) return
    return this.client.inspectDirectUrl(url, Date.now() + 5 * 60_000)
  }

  async prepareSend(_context: StickerProviderContext, sticker: IMSticker) {
    const reference = sticker.locator as unknown as QQStickerReference | undefined
    if (!reference) return null
    return {
      type: 'native' as const,
      providerId: this.providerId,
      stickerId: sticker.stickerId,
      packId: sticker.packId,
      reference: reference as unknown as JsonValue,
    }
  }

  async setSavedSticker(_context: StickerProviderContext, sticker: IMSticker, saved: boolean): Promise<void> {
    const reference = sticker.locator as unknown as QQStickerReference | undefined
    if (!reference) throw new Error(`QQ sticker ${sticker.stickerId} has no native reference`)
    await this.client.setSavedSticker(reference, saved)
  }

  private async mapPack(pack: WireStickerPack): Promise<IMStickerPack> {
    const stickers = await this.mapStickers(pack.stickers, (id, err) =>
      this.logger?.warn('Skipping QQ sticker %s from pack %s because its asset could not be prepared: %s', id, pack.packId, err))
    return {
      providerId: this.providerId,
      packId: pack.packId,
      title: pack.title,
      count: stickers.length,
      cover: stickers[0] && { providerId: this.providerId, stickerId: stickers[0].stickerId },
      version: pack.version,
      automaticAssociation: pack.packId === 'qq-favorites' ? 'provider-account' : undefined,
      stickers,
    }
  }

  private async mapStickers(items: readonly WireSticker[], onSkip: (id: string, error: string) => void): Promise<IMSticker[]> {
    const mapped = await mapConcurrent(items, 4, async (sticker) => {
      try {
        return await this.mapSticker(sticker)
      } catch (error) {
        onSkip(sticker.stickerId, formatError(error))
      }
    })
    return mapped.filter((item): item is IMSticker => item !== undefined)
  }

  private async mapSticker(sticker: WireSticker): Promise<IMSticker> {
    const reference = sticker.reference
    const favorite = await this.servableFavoriteAsset(reference)
    return {
      providerId: this.providerId,
      stickerId: sticker.stickerId,
      packId: sticker.packId,
      title: sticker.title,
      format: sticker.format,
      mimeType: favorite?.mimeType ?? sticker.mimeType,
      width: sticker.width,
      height: sticker.height,
      size: favorite?.size ?? sticker.size,
      version: sticker.version,
      locator: (favorite?.reference ?? reference) as unknown as JsonValue,
      thumbnail: reference.kind === 'market' && reference.animated
        && reference.staticPath && Number.isSafeInteger(reference.staticSize) && reference.staticSize > 0
        ? {
            mimeType: 'image/png', size: reference.staticSize,
            width: reference.width, height: reference.height,
            locator: { ...reference, animated: false } as unknown as JsonValue,
          }
        : undefined,
    }
  }

  /** 无界面环境下收藏商城表情缺失本地文件，改用 `favoriteResId` 指向的 QQ 表情 CDN 副本。 */
  private async servableFavoriteAsset(
    reference: QQStickerReference,
  ): Promise<{ reference: QQStickerReference, size: number, mimeType?: string } | undefined> {
    if (reference.kind !== 'market' || !reference.favoriteResId) return
    const resId = reference.favoriteResId
    const url = favoriteStickerUrl(resId)
    if (!url) return
    let measured = this.favoriteAssets.get(resId)
    if (!measured) {
      const probed = await this.client.probeRemoteSticker(url).catch(() => undefined)
      if (!probed) return
      measured = { url, ...probed }
      this.favoriteAssets.set(resId, measured)
    }
    const mimeType = measured.mimeType && STICKER_IMAGE_MIMES.has(measured.mimeType as StickerImageMime)
      ? measured.mimeType as StickerImageMime
      : reference.mimeType
    return {
      reference: {
        kind: 'favorite', resId, url, path: '',
        name: reference.name, animated: reference.animated,
        mimeType, width: reference.width, height: reference.height, size: measured.size,
      },
      size: measured.size,
      mimeType: measured.mimeType ?? reference.mimeType,
    }
  }
}

/** 根据 `<uin>_...` 格式的 `resId` 构造 QQ 收藏表情 CDN URL。 */
export function favoriteStickerUrl(resId: string): string | undefined {
  const [uin] = resId.split('_')
  if (!uin || !/^\d+$/.test(uin) || !/^[\w-]+$/.test(resId)) return
  return `https://p.qpic.cn/qq_expression/${uin}/${resId}/0`
}
