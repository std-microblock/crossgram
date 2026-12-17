import type { Context } from 'cordis'
import { $, type Database } from '@cordisjs/plugin-database'
import {
  clampInt,
  streamResponseSlice,
  type IMMediaSource,
  type IMSticker,
  type IMStickerAsset,
  type IMStickerPack,
  type IMStickerPackSummary,
  type IMStickerProvider,
  type JsonValue,
  type StickerPageQuery,
  type StickerProviderContext,
} from '@mtproto-relay/bridge'
import type { HostedTelegramBotApi, ImportedSticker, ImportedStickerSet } from './api.js'

export const TELEGRAM_STICKER_IMPORTER_PROVIDER_ID = 'telegram-sticker-importer'

export interface TelegramStickerImportRow {
  platformSessionId: string
  shortName: string
  title: string
  count: number
  version: number
  payload: JsonValue
  updatedAt: Date
}

declare module '@cordisjs/plugin-database' {
  interface Tables {
    telegram_sticker_import: TelegramStickerImportRow
  }
}

export function defineTelegramStickerImportModels(ctx: Context): void {
  ctx.model.extend('telegram_sticker_import', {
    platformSessionId: 'string',
    shortName: 'string',
    title: 'text',
    count: 'unsigned',
    version: 'unsigned',
    payload: 'json',
    updatedAt: 'timestamp',
  }, {
    primary: ['platformSessionId', 'shortName'],
    indexes: [['platformSessionId', 'updatedAt']],
  })
}

type FileLocator = { fileId: string }

function parseStickerId(stickerId: string): { shortName: string, fileUniqueId: string } | undefined {
  try {
    const value: unknown = JSON.parse(stickerId)
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string'
      || JSON.stringify(value) !== stickerId) return
    return { shortName: value[0], fileUniqueId: value[1] }
  } catch {
    return
  }
}

export class TelegramStickerImporterProvider implements IMStickerProvider {
  readonly capabilities = { canonicalLookup: true }

  constructor(
    private readonly _database: Database,
    private readonly _api: HostedTelegramBotApi,
    private readonly _providerId = TELEGRAM_STICKER_IMPORTER_PROVIDER_ID,
  ) {}

  async listPacks(context: StickerProviderContext, query: StickerPageQuery = {}) {
    const parsed = query.cursor ? Number.parseInt(query.cursor, 10) : 0
    const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
    const limit = clampInt(query.limit, 200, 1, 200)
    const rows = await this._database.get('telegram_sticker_import', {
      platformSessionId: context.session.platformSessionId,
    }, { fields: ['shortName', 'title', 'count', 'version'], sort: { shortName: 'asc' }, offset, limit: limit + 1 })
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    return {
      packs: page.map(({ shortName, title, count, version }): IMStickerPackSummary => ({
        providerId: this._providerId, packId: shortName, shortName, title, count, version,
      })),
      nextCursor: hasMore ? String(offset + page.length) : undefined,
    }
  }

  async getPack(context: StickerProviderContext, packId: string): Promise<IMStickerPack | null> {
    const [row] = await this._database.get('telegram_sticker_import', {
      platformSessionId: context.session.platformSessionId, shortName: packId,
    }, ['payload'])
    return row ? this._pack(row.payload as unknown as ImportedStickerSet) : null
  }

  async getSticker(context: StickerProviderContext, stickerId: string): Promise<IMSticker | null> {
    const parsed = parseStickerId(stickerId)
    if (!parsed) return null
    return (await this.getPack(context, parsed.shortName))?.stickers.find((item) => item.stickerId === stickerId) ?? null
  }

  async openAsset(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset> {
    const locator = sticker.locator as unknown as FileLocator | undefined
    if (!locator?.fileId) throw new Error(`Imported Telegram sticker ${sticker.stickerId} has no file reference.`)
    return { source: this._source(locator.fileId, sticker.size), mimeType: sticker.mimeType, size: sticker.size, width: sticker.width, height: sticker.height }
  }

  async openThumbnail(_context: StickerProviderContext, sticker: IMSticker): Promise<IMStickerAsset | null> {
    const thumb = sticker.thumbnail
    const locator = thumb?.locator as unknown as FileLocator | undefined
    if (!locator?.fileId || !thumb) return null
    return { source: this._source(locator.fileId, thumb.size), mimeType: thumb.mimeType, size: thumb.size, width: thumb.width, height: thumb.height }
  }

  async upsert(platformSessionId: string, set: ImportedStickerSet, database: Database = this._database): Promise<void> {
    await database.upsert('telegram_sticker_import', [{
      platformSessionId,
      shortName: set.shortName,
      title: set.title,
      count: set.count,
      version: set.version,
      payload: set as unknown as JsonValue,
      updatedAt: new Date(),
    }], ['platformSessionId', 'shortName'])
  }

  async hasPack(platformSessionId: string, shortName: string): Promise<boolean> {
    return (await this._database.get('telegram_sticker_import', { platformSessionId, shortName }, { fields: ['shortName'], limit: 1 })).length > 0
  }

  countPacks(platformSessionId: string): Promise<number> {
    return this._database.eval('telegram_sticker_import', (row) => $.count(row.shortName), { platformSessionId })
  }

  private _pack(set: ImportedStickerSet): IMStickerPack {
    const stickers = set.stickers.map((sticker) => this._sticker(set, sticker))
    return {
      providerId: this._providerId,
      packId: set.shortName,
      shortName: set.shortName,
      title: set.title,
      count: set.count,
      version: set.version,
      cover: stickers[0] && { providerId: this._providerId, stickerId: stickers[0].stickerId },
      stickers,
    }
  }

  private _sticker(set: ImportedStickerSet, sticker: ImportedSticker): IMSticker {
    return {
      providerId: this._providerId,
      packId: set.shortName,
      stickerId: sticker.stickerId,
      title: sticker.title,
      emoji: sticker.emoji,
      format: sticker.format,
      mimeType: sticker.mimeType,
      size: sticker.size,
      width: sticker.width,
      height: sticker.height,
      version: set.version,
      locator: { fileId: sticker.fileId },
      thumbnail: sticker.thumbnail && {
        mimeType: sticker.thumbnail.mimeType,
        size: sticker.thumbnail.size,
        width: sticker.thumbnail.width,
        height: sticker.thumbnail.height,
        locator: { fileId: sticker.thumbnail.fileId },
      },
    }
  }

  private _source(fileId: string, size?: number): IMMediaSource {
    return {
      size,
      stream: (options = {}) => this._stream(fileId, options),
      streamRange: (options) => this._stream(fileId, options),
    }
  }

  private async *_stream(fileId: string, options: { offset?: number, limit?: number, signal?: AbortSignal }): AsyncIterable<Uint8Array> {
    if (options.limit !== undefined && Math.max(0, Math.trunc(options.limit)) === 0) return
    const response = await this._api.download(fileId, options)
    yield* streamResponseSlice(response, options)
  }
}
