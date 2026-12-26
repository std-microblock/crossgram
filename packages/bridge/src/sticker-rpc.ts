import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import { RpcError, type BareBool } from '@mtproto-relay/mtproto'
import Long from 'long'
import { createHash } from 'node:crypto'
import type { StickerSetInstallRow } from './models.js'
import type { IMDirectDownload, IMPlatform, PlatformSession } from './platform.js'
import { STICKER_DOCUMENT_DATE } from './projection/tl-media.js'
import { demotedStickerMediaId } from './projection/tl-message.js'
import { decodeTelegramStickerPath, telegramStickerPlaceholder } from './sticker-outline.js'
import {
  isAutomaticallyAssociated, providerBelongsToAccount,
  type IMSticker, type IMStickerAsset, type IMStickerPack, type IMStickerPackSummary,
  type IMStickerProvider, type IMStickerSendPlan, type IMStickerService, type StickerProviderContext,
} from './sticker-provider.js'
import { boolTl, BoundedMap, mapConcurrent, TtlCache } from './util/async.js'
import { readStreamRange } from './util/bytes.js'
import { decodeFileRef, encodeFileRef, stableId } from './util/ids.js'
import { paginate } from './util/json.js'

interface ResolvedSticker { providerId: string, provider: IMStickerProvider, sticker: IMSticker }
interface PackEntry<T extends IMStickerPackSummary = IMStickerPackSummary> { providerId: string, provider: IMStickerProvider, pack: T }

// 贴纸投影版本号（变更后使客户端缓存的贴纸包与 document 失效）：
// v8 改为宽位确定性 ID；v9 补齐收藏表情真实宽高比；v10 剔除客户端精简 SVG 解析器不支持的二次贝塞尔曲线轮廓。
const STICKER_PROJECTION_VERSION = 10
const STICKER_PROVIDER_CACHE_TTL_MS = 5 * 60_000
const STICKER_DOCUMENT_CACHE_LIMIT = 16_384
const STICKER_CACHE_LIMIT = 4_096
const MAX_PACK_PAGES = 100
const UNSUPPORTED_BUILTIN_SETS = new Set([
  'inputStickerSetAnimatedEmoji', 'inputStickerSetDice', 'inputStickerSetEmojiDefaultStatuses', 'inputStickerSetEmojiDefaultTopicIcons',
])
const INSTALL_KEYS = ['platformSessionId', 'providerId', 'providerPackId'] as const

export interface StickerRpcOptions {
  isFavoriteSyncEnabled?: () => boolean
  onFavoritesChanged?: (info: { providerId?: string, packId?: string, asPack: boolean }) => void | Promise<void>
}

export class StickerRpc {
  private readonly _documents = new BoundedMap<number, ResolvedSticker>(STICKER_DOCUMENT_CACHE_LIMIT)
  private readonly _sets = new BoundedMap<number, { providerId: string, packId: string }>(STICKER_CACHE_LIMIT)
  private readonly _providerCache: TtlCache<string, unknown>
  private _projectionRevision?: string

  constructor(
    private readonly _database: Database,
    private readonly _registry: Pick<IMStickerService, 'entries' | 'get' | 'require' | 'revisionFor'>,
    private readonly _platform: IMPlatform,
    private readonly _session: PlatformSession,
    private readonly _dcId = 1,
    providerCacheTtlMs = STICKER_PROVIDER_CACHE_TTL_MS,
    private readonly _options: StickerRpcOptions = {},
  ) {
    this._providerCache = new TtlCache(providerCacheTtlMs, STICKER_CACHE_LIMIT)
  }

  clearCache(): void {
    this._providerCache.clear()
  }

  async getAllStickers(req: tl.messages.RawGetAllStickersRequest): Promise<tl.messages.TypeAllStickers> {
    this._refreshProjectionCache()
    const packs = await this._listPackSummaries()
    for (const { providerId, pack } of packs) this._rememberSet(providerId, pack.packId)
    const installed = await this._installedPacks()
    const visible = packs
      .filter(({ provider, pack }) => this._isVisible(provider, pack, installed))
      .sort((left, right) => {
        const autoA = this._isAutomatic(left.provider, left.pack)
        const autoB = this._isAutomatic(right.provider, right.pack)
        if (autoA !== autoB) return autoA ? -1 : 1
        const a = installed.get(packKey(left.pack.providerId, left.pack.packId))
        const b = installed.get(packKey(right.pack.providerId, right.pack.packId))
        if (Boolean(a) !== Boolean(b)) return a ? -1 : 1
        return a && b ? a.sortOrder - b.sortOrder : 0
      })
    const hash = Long.fromNumber(catalogHash(visible.map(({ provider, pack }) => {
      const row = installed.get(packKey(pack.providerId, pack.packId))
      return `${pack.providerId}:${pack.packId}:${pack.version ?? 0}:${this._isAutomatic(provider, pack) ? 'a' : row?.sortOrder ?? '-'}:${row?.archived ? 1 : 0}`
    })))
    if (hashMatches(req.hash, hash)) return { _: 'messages.allStickersNotModified' }
    return {
      _: 'messages.allStickers', hash,
      sets: visible.map(({ provider, pack }) => this._makeSet(pack, installed.get(packKey(pack.providerId, pack.packId)), this._isAutomatic(provider, pack))),
    }
  }

  async getStickerSet(req: tl.messages.RawGetStickerSetRequest): Promise<tl.messages.TypeStickerSet> {
    this._refreshProjectionCache()
    // Android 将 stickerSetNotModified 当作 stickerSet 子类，首次 hash=0 返回它会导致空 set 崩溃。
    if (UNSUPPORTED_BUILTIN_SETS.has(req.stickerset._)) throw new RpcError(400, 'STICKERSET_INVALID')
    const ref = await this._resolveSet(req.stickerset)
    const provider = this._registry.require(ref.providerId)
    const pack = await this._getPack(ref.providerId, provider, ref.packId)
    if (!pack) throw new RpcError(400, 'STICKERSET_INVALID')
    return hashMatches(req.hash, packStickersHash(pack.stickers))
      ? { _: 'messages.stickerSetNotModified' }
      : this._projectStickerSet(ref.providerId, provider, pack)
  }

  /** 关联或内容变化后推送给客户端的完整 `messages.stickerSet`。 */
  async makeStickerSetUpdate(providerId: string, packId: string): Promise<tl.messages.RawStickerSet | undefined> {
    this._refreshProjectionCache()
    const provider = this._registry.get(providerId)
    const pack = provider && await this._getPack(providerId, provider, packId)
    return provider && pack ? this._projectStickerSet(providerId, provider, pack) : undefined
  }

  async getStickers(req: tl.messages.RawGetStickersRequest): Promise<tl.messages.TypeStickers> {
    const resolved = await this._search(req.emoticon)
    return {
      _: 'messages.stickers',
      hash: Long.fromNumber(catalogHash(resolved.map((item) => `${item.providerId}:${item.sticker.stickerId}`))),
      stickers: resolved.map((item) => this._makeDocument(item)),
    }
  }

  async getRecentStickers(req: tl.messages.RawGetRecentStickersRequest): Promise<tl.messages.TypeRecentStickers> {
    const rows = await this._database.select('mtproto_sticker_recent', {
      platformSessionId: this._session.platformSessionId, attached: req.attached ?? false,
    }).orderBy('lastUsedAt', 'desc').limit(200).execute()
    const resolvedRows = uniqueBy(await this._resolveRows(rows), ({ resolved }) => stickerKey(resolved))
    const resolved = resolvedRows.map((item) => item.resolved)
    const hash = documentVectorHash(resolved)
    if (hashMatches(req.hash, hash)) return { _: 'messages.recentStickersNotModified' }
    return {
      _: 'messages.recentStickers', hash,
      packs: stickerPacks(resolved.map((item) => item.sticker)),
      stickers: resolved.map((item) => this._makeDocument(item)),
      dates: resolvedRows.map(({ row }) => Math.floor(row.lastUsedAt.getTime() / 1000)),
    }
  }

  async saveRecentSticker(req: tl.messages.RawSaveRecentStickerRequest): Promise<BareBool> {
    const resolved = await this._resolveInputDocument(req.id)
    if (req.unsave) {
      await this._database.remove('mtproto_sticker_recent', {
        platformSessionId: this._session.platformSessionId, providerId: resolved.providerId,
        providerStickerId: resolved.sticker.stickerId, attached: req.attached ?? false,
      })
    } else {
      await this.markUsedByRef(resolved.providerId, resolved.sticker.stickerId, req.attached ?? false)
    }
    return boolTl()
  }

  async clearRecentStickers(req: tl.messages.RawClearRecentStickersRequest): Promise<BareBool> {
    await this._database.remove('mtproto_sticker_recent', {
      platformSessionId: this._session.platformSessionId, attached: req.attached ?? false,
    })
    return boolTl()
  }

  async getFavedStickers(req: tl.messages.RawGetFavedStickersRequest): Promise<tl.messages.TypeFavedStickers> {
    const syncEnabled = this._favoriteSyncEnabled()
    if (this._useFavoritesPack()) {
      // 原生收藏已作为独立贴纸包暴露，不再重复塞入 Telegram 收藏栏。
      const hash = Long.fromNumber(catalogHash([]))
      return hashMatches(req.hash, hash) ? { _: 'messages.favedStickersNotModified' } : { _: 'messages.favedStickers', hash, packs: [], stickers: [] }
    }
    const rows = await this._database.select('mtproto_sticker_favorite', { platformSessionId: this._session.platformSessionId })
      .orderBy('createdAt', 'desc').limit(200).execute()
    const providerSaved = syncEnabled ? await this._providerSavedStickers() : []
    const resolved = uniqueBy([...(await this._resolveRows(rows)).map((item) => item.resolved), ...providerSaved], stickerKey)
    for (const item of resolved) this._documents.set(stickerDocumentId(item.providerId, item.sticker.stickerId), item)
    const hash = Long.fromNumber(catalogHash(resolved.map((item) => `${item.providerId}:${item.sticker.stickerId}:${item.sticker.version ?? 0}`)))
    if (hashMatches(req.hash, hash)) return { _: 'messages.favedStickersNotModified' }
    return {
      _: 'messages.favedStickers', hash,
      packs: stickerPacks(resolved.map((item) => item.sticker)),
      stickers: resolved.map((item) => this._makeDocument(item)),
    }
  }

  async faveSticker(req: tl.messages.RawFaveStickerRequest): Promise<BareBool> {
    const resolved = await this._resolveInputDocument(req.id)
    const isNative = this._providerBelongsToCurrentAccount(resolved.provider)
    const syncEnabled = this._favoriteSyncEnabled()
    if (this._useFavoritesPack()) {
      if (!isNative || !resolved.provider.setSavedSticker) throw new RpcError(400, 'STICKER_FAVORITES_UNSUPPORTED')
      await resolved.provider.setSavedSticker(this._context(), resolved.sticker, !req.unfave)
      this._providerCache.clear()
      await this._options.onFavoritesChanged?.({
        providerId: resolved.providerId,
        asPack: true,
      })
      return boolTl()
    }
    if (isNative && syncEnabled) await resolved.provider.setSavedSticker?.(this._context(), resolved.sticker, !req.unfave)
    this._providerCache.clear()
    const query = { platformSessionId: this._session.platformSessionId, providerId: resolved.providerId, providerStickerId: resolved.sticker.stickerId }
    if (req.unfave) await this._database.remove('mtproto_sticker_favorite', query)
    else await this._database.upsert('mtproto_sticker_favorite', [{ ...query, createdAt: new Date() }], ['platformSessionId', 'providerId', 'providerStickerId'])
    await this._options.onFavoritesChanged?.({ asPack: false })
    return boolTl()
  }

  async installStickerSet(req: tl.messages.RawInstallStickerSetRequest): Promise<tl.messages.RawStickerSetInstallResultSuccess> {
    const ref = await this._resolveSet(req.stickerset)
    const provider = this._registry.require(ref.providerId)
    const pack = await this._getPack(ref.providerId, provider, ref.packId)
    if (!pack || !this._isAutomatic(provider, pack)) {
      const rows = await this._database.get('mtproto_sticker_set_install', { platformSessionId: this._session.platformSessionId })
      await this._database.upsert('mtproto_sticker_set_install', [{
        platformSessionId: this._session.platformSessionId, providerId: ref.providerId, providerPackId: ref.packId,
        installedAt: new Date(), sortOrder: rows.reduce((v, r) => Math.max(v, r.sortOrder), -1) + 1,
        archived: req.archived, uninstalled: false,
      }], [...INSTALL_KEYS])
    }
    return { _: 'messages.stickerSetInstallResultSuccess' }
  }

  async uninstallStickerSet(req: tl.messages.RawUninstallStickerSetRequest): Promise<BareBool> {
    await this._updateInstallState(req.stickerset, { uninstall: true })
    return boolTl()
  }

  async reorderStickerSets(req: tl.messages.RawReorderStickerSetsRequest): Promise<BareBool> {
    await this._listPacks()
    for (const [sortOrder, id] of req.order.entries()) {
      const ref = this._sets.get(id.toNumber())
      if (ref) {
        await this._database.set('mtproto_sticker_set_install', {
          platformSessionId: this._session.platformSessionId, providerId: ref.providerId, providerPackId: ref.packId,
        }, { sortOrder })
      }
    }
    return boolTl()
  }

  async toggleStickerSets(req: tl.messages.RawToggleStickerSetsRequest): Promise<BareBool> {
    for (const input of req.stickersets) await this._updateInstallState(input, req)
    return boolTl()
  }

  async resolveSend(id: tl.TypeInputDocument): Promise<{ providerId: string, stickerId: string, plan: IMStickerSendPlan } | undefined> {
    if (id._ !== 'inputDocument') return
    const resolved = await this._resolveInputDocument(id).catch(() => undefined)
    if (!resolved) return
    const context = this._context()
    const plan = (this._providerBelongsToCurrentAccount(resolved.provider) ? await resolved.provider.prepareSend?.(context, resolved.sticker) : undefined)
      ?? uploadPlan(resolved, await resolved.provider.openAsset(context, resolved.sticker))
    return { providerId: resolved.providerId, stickerId: resolved.sticker.stickerId, plan }
  }

  async markUsedByRef(providerId: string, stickerId: string, attached = false): Promise<void> {
    const query = { platformSessionId: this._session.platformSessionId, providerId, providerStickerId: stickerId, attached }
    const [existing] = await this._database.get('mtproto_sticker_recent', query)
    await this._database.upsert('mtproto_sticker_recent', [{
      ...query, useCount: (existing?.useCount ?? 0) + 1, lastUsedAt: new Date(),
    }], ['platformSessionId', 'providerId', 'providerStickerId', 'attached'] as any)
  }

  async getFile(documentId: number, offset: number, limit: number, fileReference?: Uint8Array, thumbSize?: string): Promise<Uint8Array | undefined> {
    return (await this.getFileAsset(documentId, offset, limit, fileReference, thumbSize))?.bytes
  }

  async getFileAsset(
    documentId: number, offset: number, limit: number, fileReference?: Uint8Array, thumbSize?: string,
  ): Promise<{ bytes: Uint8Array, mimeType: string } | undefined> {
    const resolved = await this._resolveDocument(documentId, fileReference)
    if (!resolved) return
    const asset = thumbSize
      ? await resolved.provider.openThumbnail?.(this._context(), resolved.sticker)
      : await resolved.provider.openAsset(this._context(), resolved.sticker)
    if (!asset) return
    return { bytes: await readAssetRange(asset, offset, limit), mimeType: asset.mimeType || resolved.sticker.mimeType }
  }

  async getFileUrl(documentId: number, fileReference?: Uint8Array): Promise<IMDirectDownload | undefined> {
    const resolved = await this._resolveDocument(documentId, fileReference)
    return resolved?.provider.resolveAssetUrl?.(this._context(), resolved.sticker)
  }

  async getSetThumb(input: tl.TypeInputStickerSet, offset: number, limit: number): Promise<Uint8Array | undefined> {
    const ref = await this._resolveSet(input).catch(() => undefined)
    const provider = ref && this._registry.get(ref.providerId)
    const pack = ref && provider && await this._getPack(ref.providerId, provider, ref.packId)
    const sticker = pack && packCover(pack)
    if (!ref || !provider || !sticker) return
    const normalized = { ...sticker, providerId: ref.providerId }
    const asset = await provider.openThumbnail?.(this._context(), normalized) ?? await provider.openAsset(this._context(), normalized)
    return readAssetRange(asset, offset, limit)
  }

  makeMessageMedia(sticker: IMSticker, providerId = sticker.providerId): tl.RawMessageMediaDocument {
    this._refreshProjectionCache()
    const provider = this._registry.get(providerId)
    const normalized = { ...sticker, providerId }
    if (provider && !provider.capabilities?.canonicalLookup) {
      this._documents.set(stickerDocumentId(providerId, sticker.stickerId), { providerId, provider, sticker: normalized })
    }
    return {
      _: 'messageMediaDocument',
      document: this._makeDocument({ providerId, provider: provider ?? missingProvider(), sticker: normalized }),
    }
  }

  private async _updateInstallState(input: tl.TypeInputStickerSet, action: { uninstall?: boolean, archive?: boolean, unarchive?: boolean }): Promise<void> {
    const ref = await this._resolveSet(input)
    const provider = this._registry.require(ref.providerId)
    const pack = await this._getPack(ref.providerId, provider, ref.packId)
    if (pack && this._isAutomatic(provider, pack)) return
    const query = { platformSessionId: this._session.platformSessionId, providerId: ref.providerId, providerPackId: ref.packId }
    const [existing] = await this._database.get('mtproto_sticker_set_install', query)
    await this._database.upsert('mtproto_sticker_set_install', [{
      ...query,
      installedAt: existing?.installedAt ?? new Date(),
      sortOrder: existing?.sortOrder ?? 0,
      archived: action.uninstall ? false : action.archive ? true : action.unarchive ? false : existing?.archived ?? false,
      uninstalled: Boolean(action.uninstall),
    }], [...INSTALL_KEYS])
  }

  private async _projectStickerSet(providerId: string, provider: IMStickerProvider, pack: IMStickerPack): Promise<tl.messages.RawStickerSet> {
    const installed = (await this._installedPacks()).get(packKey(providerId, pack.packId))
    return {
      _: 'messages.stickerSet',
      set: this._makeSet(pack, installed, this._isAutomatic(provider, pack)),
      packs: stickerPacks(pack.stickers),
      keywords: [],
      documents: pack.stickers.map((sticker) => this._makeDocument({ providerId, provider, sticker })),
    }
  }

  private _listPackSummaries(): Promise<PackEntry[]> {
    return this._cached('catalog-summaries', async () => {
      const result: PackEntry[] = []
      for (const [providerId, provider] of this._registry.entries) {
        let pages = 0
        await paginate(
          (cursor) => provider.listPacks(this._context(), { cursor, limit: 200 }),
          (page) => {
            for (const pack of page.packs) result.push({ providerId, provider, pack: { ...pack, providerId } })
            if (page.nextCursor && ++pages >= MAX_PACK_PAGES) throw new Error(`sticker pack pagination exceeded ${MAX_PACK_PAGES} pages`)
          },
        )
      }
      const listed = new Set(result.map(({ providerId, pack }) => packKey(providerId, pack.packId)))
      for (const row of await this._database.get('mtproto_sticker_set_install', { platformSessionId: this._session.platformSessionId })) {
        const key = packKey(row.providerId, row.providerPackId)
        const provider = !row.uninstalled && !listed.has(key) ? this._registry.get(row.providerId) : undefined
        if (!provider) continue
        // provider 的列表接口在重启初期可能尚未完整返回，按本地已安装记录用 getPack 补齐。
        const pack = await this._getPack(row.providerId, provider, row.providerPackId).catch(() => null)
        if (!pack) continue
        const { stickers, ...summary } = pack
        result.push({ providerId: row.providerId, provider, pack: { ...summary, count: pack.count ?? stickers.length } })
        listed.add(key)
      }
      return result
    })
  }

  private async _listPacks(): Promise<PackEntry<IMStickerPack>[]> {
    const all = await this._cached('catalog', async () => {
      const result: PackEntry<IMStickerPack>[] = []
      for (const { providerId, provider, pack: summary } of await this._listPackSummaries()) {
        const pack = await this._getPack(providerId, provider, summary.packId)
        if (pack) result.push({ providerId, provider, pack })
      }
      return result
    })
    const installed = await this._installedPacks()
    return all.filter(({ provider, pack }) => this._isVisible(provider, pack, installed))
  }

  private async _getPack(providerId: string, provider: IMStickerProvider, packId: string): Promise<IMStickerPack | null> {
    const pack = await this._cached(`pack:${packKey(providerId, packId)}`, async () => {
      const loaded = await provider.getPack(this._context(), packId)
      return loaded ? normalizePack(providerId, loaded) : null
    })
    if (pack) {
      this._rememberSet(providerId, pack.packId)
      if (!provider.capabilities?.canonicalLookup) {
        for (const sticker of pack.stickers) this._documents.set(stickerDocumentId(providerId, sticker.stickerId), { providerId, provider, sticker })
      }
    }
    return pack
  }

  private _cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    this._refreshProjectionCache()
    return this._providerCache.getOrLoad(key, load) as Promise<T>
  }

  private async _search(emoji: string): Promise<ResolvedSticker[]> {
    const result: ResolvedSticker[] = []
    for (const { providerId, provider, pack } of await this._listPacks()) {
      for (const sticker of pack.stickers) {
        if (!emoji || sticker.emoji?.includes(emoji)) {
          const item = { providerId, provider, sticker: { ...sticker, providerId } }
          this._documents.set(stickerDocumentId(providerId, sticker.stickerId), item)
          result.push(item)
        }
      }
    }
    return result
  }

  private async _resolveRows<T extends { providerId: string, providerStickerId: string }>(rows: T[]) {
    const resolved = await mapConcurrent(rows, 8, async (row) => {
      const provider = this._registry.get(row.providerId)
      if (!provider) return
      const sticker = await this._cached(`sticker:${packKey(row.providerId, row.providerStickerId)}`, () => provider.getSticker(this._context(), row.providerStickerId)).catch(() => null)
      return sticker ? { row, resolved: { providerId: row.providerId, provider, sticker: { ...sticker, providerId: row.providerId } } } : undefined
    })
    return resolved.filter((item): item is { row: T, resolved: ResolvedSticker } => item !== undefined)
  }

  private async _resolveInputDocument(input: tl.TypeInputDocument): Promise<ResolvedSticker> {
    if (input._ !== 'inputDocument') throw new RpcError(400, 'DOCUMENT_INVALID')
    // file reference 携带贴纸身份，支持重启或投影版本轮换后继续解析旧贴纸。
    const resolved = await this._resolveDocument(input.id.toNumber(), input.fileReference)
    if (!resolved) throw new RpcError(400, 'DOCUMENT_INVALID')
    return resolved
  }

  private async _resolveDocument(id: number, fileReference?: Uint8Array): Promise<ResolvedSticker | undefined> {
    this._refreshProjectionCache()
    const cached = this._documents.get(id) ?? await this._resolveDocumentReference(id, fileReference)
    if (cached) return cached
    await this._listPacks()
    return this._documents.get(id)
      ?? (await this._providerSavedStickers()).find((item) => {
        const baseId = stickerDocumentId(item.providerId, item.sticker.stickerId)
        return baseId === id || demotedStickerMediaId(baseId).toNumber() === id
      })
  }

  private async _resolveDocumentReference(id: number, fileReference?: Uint8Array): Promise<ResolvedSticker | undefined> {
    const body = fileReference?.byteLength ? decodeFileRef(fileReference, 'bridge-sticker') : undefined
    if (!body) return
    for (const [providerId, provider] of [...this._registry.entries].sort(([a], [b]) => b.length - a.length)) {
      const prefix = `${providerId}:`
      if (!body.startsWith(prefix)) continue
      const sep = body.lastIndexOf(':')
      if (sep < prefix.length || !/^\d+$/.test(body.slice(sep + 1))) return
      const stickerId = body.slice(prefix.length, sep)
      // 降级伴随贴纸使用派生 ID，但消息中携带的原始 locator 缓存在原贴纸 ID 下，先命中缓存避免丢失非收藏贴纸的 locator。
      if (!provider.capabilities?.canonicalLookup) {
        const cached = this._documents.get(stickerDocumentId(providerId, stickerId))
        if (cached) {
          this._documents.set(id, cached)
          return cached
        }
      }
      // 不要求 id 与当前投影一致：投影版本轮换或别名归一后，旧 document id 仍需通过 file reference 解析。
      const sticker = stickerId ? await provider.getSticker(this._context(), stickerId) : null
      if (!sticker) return
      const resolved = { providerId, provider, sticker: { ...sticker, providerId } }
      this._documents.set(id, resolved)
      return resolved
    }
  }

  private _makeSet(pack: IMStickerPackSummary | IMStickerPack, installed?: StickerSetInstallRow, automatic = false): tl.RawStickerSet {
    const id = stickerSetId(pack.providerId, pack.packId)
    const stickers = 'stickers' in pack ? pack.stickers : []
    const cover = 'stickers' in pack ? packCover(pack) : undefined
    const coverMeta = cover?.thumbnail ?? cover
    this._sets.set(id, { providerId: pack.providerId, packId: pack.packId })
    return {
      _: 'stickerSet',
      installedDate: automatic ? STICKER_DOCUMENT_DATE
        : installed && !installed.archived && !installed.uninstalled ? Math.floor(installed.installedAt.getTime() / 1000) : undefined,
      archived: !automatic && installed && !installed.uninstalled && installed.archived || undefined,
      id: Long.fromNumber(id), accessHash: Long.fromNumber(id),
      title: pack.title, shortName: shortName(pack), count: pack.count ?? stickers.length,
      thumbs: cover && coverMeta ? [{ _: 'photoSize', type: 'm', w: coverMeta.width ?? 100, h: coverMeta.height ?? 100, size: Math.min(coverMeta.size ?? 0, 0x7fffffff) }] : undefined,
      thumbDcId: cover ? this._dcId : undefined,
      // Telegram Desktop 按 dc_id + thumb_version 缓存贴纸包缩略图，不同贴纸包需区分版本。
      thumbVersion: cover ? packThumbVersion(pack, cover) : undefined,
      thumbDocumentId: cover ? Long.fromNumber(stickerDocumentId(pack.providerId, cover.stickerId)) : undefined,
      hash: stickers.length ? packStickersHash(stickers) : catalogHash([`v${STICKER_PROJECTION_VERSION}:${pack.providerId}:${pack.packId}:${pack.version ?? 0}`]),
    }
  }

  private _makeDocument(item: ResolvedSticker): tl.RawDocument {
    const { sticker } = item
    const id = stickerDocumentId(item.providerId, sticker.stickerId)
    if (!item.provider.capabilities?.canonicalLookup) this._documents.set(id, item)
    if (sticker.packId) this._rememberSet(item.providerId, sticker.packId)
    const w = sticker.width ?? 512
    const h = sticker.height ?? 512
    const setId = sticker.packId ? stickerSetId(item.providerId, sticker.packId) : undefined
    const attributes: tl.TypeDocumentAttribute[] = [
      {
        _: 'documentAttributeSticker', alt: sticker.emoji?.[0] ?? '',
        stickerset: setId !== undefined ? { _: 'inputStickerSetID', id: Long.fromNumber(setId), accessHash: Long.fromNumber(setId) } : { _: 'inputStickerSetEmpty' },
      },
      { _: 'documentAttributeImageSize', w, h },
      ...(sticker.format === 'video' ? [{ _: 'documentAttributeVideo' as const, nosound: true, duration: 0, w, h }] : []),
    ]
    return {
      _: 'document', id: Long.fromNumber(id), accessHash: Long.fromNumber(id),
      fileReference: encodeFileRef('bridge-sticker', `${item.providerId}:${sticker.stickerId}:${sticker.version ?? 0}`),
      date: STICKER_DOCUMENT_DATE, mimeType: sticker.mimeType, size: sticker.size ?? 0,
      thumbs: [{
        _: 'photoPathSize', type: 'j',
        // 仅透传客户端精简 SVG 解析器可解码的轮廓，否则回退为圆角矩形占位框。
        bytes: sticker.outline?.byteLength && decodeTelegramStickerPath(sticker.outline) ? sticker.outline : telegramStickerPlaceholder(w, h),
      }, ...(sticker.thumbnail ? [{ _: 'photoSize' as const, type: 'm', w: sticker.thumbnail.width, h: sticker.thumbnail.height, size: Math.min(sticker.thumbnail.size, 0x7fffffff) }] : [])],
      dcId: this._dcId, attributes,
    }
  }

  private _favoriteSyncEnabled = (): boolean => this._options.isFavoriteSyncEnabled?.() ?? true
  private _useFavoritesPack = (): boolean => this._platform.capabilities.favoriteStickersAsPack === true && this._favoriteSyncEnabled()
  private _isAutomatic = (provider: IMStickerProvider, pack: IMStickerPackSummary) =>
    !(this._platform.capabilities.favoriteStickersAsPack === true && !this._favoriteSyncEnabled())
    && isAutomaticallyAssociated(provider, pack, this._session.platformId)
  private _isVisible(provider: IMStickerProvider, pack: IMStickerPackSummary, installed: ReadonlyMap<string, StickerSetInstallRow>): boolean {
    if (this._isAutomatic(provider, pack)) return true
    const row = installed.get(packKey(pack.providerId, pack.packId))
    return Boolean(row && !row.uninstalled)
  }
  private _providerBelongsToCurrentAccount = (provider: IMStickerProvider) =>
    providerBelongsToAccount(provider, this._session.platformId, this._platform.platformKind ?? this._session.platformId)
  private _context = (): StickerProviderContext => ({ session: this._session, platformKind: this._platform.platformKind ?? this._session.platformId })
  private _rememberSet = (providerId: string, packId: string) => void this._sets.set(stickerSetId(providerId, packId), { providerId, packId })

  private _refreshProjectionCache(): void {
    const revision = this._registry.revisionFor(this._session.platformSessionId)
    if (revision === this._projectionRevision) return
    this._projectionRevision = revision
    this._documents.clear()
    this._sets.clear()
    this._providerCache.clear()
  }

  private async _installedPacks(): Promise<Map<string, StickerSetInstallRow>> {
    const rows = await this._database.get('mtproto_sticker_set_install', { platformSessionId: this._session.platformSessionId })
    return new Map(rows.map((row) => [packKey(row.providerId, row.providerPackId), row]))
  }

  private async _resolveSet(input: tl.TypeInputStickerSet): Promise<{ providerId: string, packId: string }> {
    if (input._ === 'inputStickerSetID') {
      const ref = this._sets.get(input.id.toNumber())
      if (ref) return ref
    }
    const packs = await this._listPacks()
    if (input._ === 'inputStickerSetID') {
      const ref = this._sets.get(input.id.toNumber())
      if (ref) return ref
    } else if (input._ === 'inputStickerSetShortName') {
      const found = packs.find(({ pack }) => shortName(pack) === input.shortName)
      if (found) return { providerId: found.providerId, packId: found.pack.packId }
    }
    throw new RpcError(400, 'STICKERSET_INVALID')
  }

  private _providerSavedStickers(): Promise<ResolvedSticker[]> {
    return this._cached('saved', async () => {
      const result: ResolvedSticker[] = []
      for (const [providerId, provider] of this._registry.entries) {
        if (!this._providerBelongsToCurrentAccount(provider) || !provider.listSavedStickers) continue
        for (const sticker of (await provider.listSavedStickers(this._context(), { limit: 200 })).stickers) {
          const resolved = { providerId, provider, sticker: { ...sticker, providerId } }
          this._documents.set(stickerDocumentId(providerId, sticker.stickerId), resolved)
          result.push(resolved)
        }
      }
      return result
    })
  }
}

function stickerProjectionId(value: string): number {
  const hash = createHash('sha256').update(value).digest()
  return 1 + hash.readUInt32BE(0) * 0x10_0000 + (hash.readUInt32BE(4) & 0x0f_ffff)
}

const stickerSetId = (providerId: string, packId: string) => stickerProjectionId(`sticker-set:v${STICKER_PROJECTION_VERSION}:${providerId}:${packId}`)
const stickerDocumentId = (providerId: string, stickerId: string) => stickerProjectionId(`sticker-document:v${STICKER_PROJECTION_VERSION}:${providerId}:${stickerId}`)
const shortName = (pack: IMStickerPackSummary) => pack.shortName ?? `bridge_${stickerSetId(pack.providerId, pack.packId)}`
const packKey = (providerId: string, packId: string) => `${providerId}\u0000${packId}`
const stickerKey = (item: ResolvedSticker) => packKey(item.providerId, item.sticker.stickerId)
const catalogHash = (values: string[]) => stableId(values.join('\u0000'))
const packStickersHash = (stickers: readonly IMSticker[]) => catalogHash(stickers.map((s) => `v${STICKER_PROJECTION_VERSION}:${s.stickerId}:${s.version ?? 0}`))
const packCover = (pack: IMStickerPack) => pack.cover
  ? pack.stickers.find((s) => s.providerId === pack.cover!.providerId && s.stickerId === pack.cover!.stickerId) ?? pack.stickers[0]
  : pack.stickers[0]
const packThumbVersion = (pack: IMStickerPackSummary, cover: IMSticker) =>
  stableId([`sticker-thumb:v${STICKER_PROJECTION_VERSION}`, pack.providerId, pack.packId, String(pack.version ?? 0), cover.stickerId, String(cover.version ?? 0)].join('\u0000'))
const normalizePack = (providerId: string, pack: IMStickerPack): IMStickerPack => ({
  ...pack, providerId, cover: pack.cover && { ...pack.cover, providerId },
  stickers: pack.stickers.map((s) => ({ ...s, providerId, packId: pack.packId })),
})

function documentVectorHash(items: readonly ResolvedSticker[]): Long {
  let hash = Long.ZERO
  for (const item of items) {
    hash = hash.xor(hash.shiftRightUnsigned(21))
    hash = hash.xor(hash.shiftLeft(35))
    hash = hash.xor(hash.shiftRightUnsigned(4))
    hash = hash.add(Long.fromNumber(stickerDocumentId(item.providerId, item.sticker.stickerId)))
  }
  return hash
}

function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = keyOf(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const uploadPlan = ({ providerId, sticker }: ResolvedSticker, asset: IMStickerAsset): IMStickerSendPlan => ({
  type: 'upload', providerId, stickerId: sticker.stickerId, packId: sticker.packId, format: sticker.format,
  mimeType: asset.mimeType, emoji: sticker.emoji, width: asset.width ?? sticker.width, height: asset.height ?? sticker.height, source: asset.source,
})

function stickerPacks(stickers: readonly IMSticker[]): tl.RawStickerPack[] {
  const byEmoji = new Map<string, Long[]>()
  for (const sticker of stickers) {
    const id = Long.fromNumber(stickerDocumentId(sticker.providerId, sticker.stickerId))
    for (const emoji of sticker.emoji ?? ['']) {
      let list = byEmoji.get(emoji)
      if (!list) byEmoji.set(emoji, list = [])
      list.push(id)
    }
  }
  return [...byEmoji].map(([emoticon, documents]) => ({ _: 'stickerPack', emoticon, documents }))
}

function hashMatches(input: number | Long, hash: number | Long): boolean {
  const a = Long.isLong(input) ? input : Long.fromNumber(input)
  const b = Long.isLong(hash) ? hash : Long.fromNumber(hash)
  return !a.isZero() && a.equals(b)
}

const missingProvider = (): IMStickerProvider => ({
  listPacks: async () => ({ packs: [] }), getPack: async () => null, getSticker: async () => null,
  openAsset: async () => { throw new Error('sticker provider unavailable') },
})

const readAssetRange = (asset: IMStickerAsset, offset: number, limit: number): Promise<Uint8Array> =>
  asset.source.streamRange
    ? readStreamRange(asset.source.streamRange({ offset, limit }), 0, limit)
    : readStreamRange(asset.source.stream(), offset, limit)
