import { createHash } from 'node:crypto'
import type Http from '@cordisjs/plugin-http'
import { canonicalJson, normalizeHttpUrl, parseBotCommand } from '@mtproto-relay/bridge'

export type TelegramBotHttp = (url: string | URL, config?: Http.RequestConfig) => Promise<Response>

export interface TelegramStickerThumbnail {
  file_id: string
  file_unique_id: string
  file_size?: number
  width?: number
  height?: number
}

export interface TelegramStickerFile extends TelegramStickerThumbnail {
  emoji?: string
  is_animated?: boolean
  is_video?: boolean
  thumbnail?: TelegramStickerThumbnail
}

export interface TelegramStickerSet {
  name: string
  title: string
  stickers: TelegramStickerFile[]
}

export interface TelegramFile {
  file_id: string
  file_unique_id: string
  file_size?: number
  file_path?: string
}

export interface ImportedSticker {
  stickerId: string
  fileId: string
  title: string
  emoji?: string[]
  format: 'static' | 'animated' | 'video'
  mimeType: string
  size?: number
  width?: number
  height?: number
  thumbnail?: {
    fileId: string
    fileUniqueId: string
    mimeType: string
    size: number
    width: number
    height: number
  }
}

export interface ImportedStickerSet {
  shortName: string
  title: string
  count: number
  version: number
  stickers: ImportedSticker[]
}

export class TelegramStickerImportError extends Error {}

/** Parse only official, whole sticker-set links. The set name remains opaque legacy data. */
export function parseStickerSetUrl(input: string): string | undefined {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'https:' || (url.hostname !== 't.me' && url.hostname !== 'telegram.me')) return
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length !== 2 || parts[0] !== 'addstickers') return
    const shortName = decodeURIComponent(parts[1]!)
    return shortName && shortName.length <= 128 && !/[\u0000-\u001f\x7f\\/]/u.test(shortName) ? shortName : undefined
  } catch {
    return
  }
}

export function importShortName(input: string): string | undefined {
  const parsed = parseBotCommand(input)
  return parseStickerSetUrl(parsed ? (parsed.command === 'import' ? parsed.args : '') : input)
}

export class HostedTelegramBotApi {
  private readonly _base: string

  constructor(
    private readonly _token: string,
    apiBase: string,
    private readonly _http: TelegramBotHttp,
  ) {
    this._base = normalizeHttpUrl(apiBase, 'apiBase').replace(/\/$/u, '')
  }

  async getStickerSet(shortName: string, signal?: AbortSignal): Promise<ImportedStickerSet> {
    return mapStickerSet(await this._call<TelegramStickerSet>('getStickerSet', { name: shortName }, signal))
  }

  getFile(fileId: string, signal?: AbortSignal): Promise<TelegramFile> {
    return this._call<TelegramFile>('getFile', { file_id: fileId }, signal)
  }

  async download(fileId: string, options: { offset?: number, limit?: number, signal?: AbortSignal } = {}): Promise<Response> {
    const file = await this.getFile(fileId, options.signal)
    if (!file.file_path) throw new TelegramStickerImportError('Telegram did not return a downloadable sticker file.')
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit))
    const headers: Record<string, string> = offset || limit !== undefined
      ? { range: `bytes=${offset}-${limit === undefined ? '' : offset + limit - 1}` }
      : {}
    const response = await this._request(`${this._base}/file/bot${this._token}/${file.file_path}`, { headers, signal: options.signal })
    if (!response.ok) throw new TelegramStickerImportError(`Telegram sticker download failed (HTTP ${response.status}).`)
    if (!response.body) throw new TelegramStickerImportError('Telegram sticker download returned no body.')
    return response
  }

  private async _request(url: string | URL, config: Http.RequestConfig): Promise<Response> {
    try {
      return await this._http(url, config)
    } catch {
      throw new TelegramStickerImportError('Telegram Bot API request failed.')
    }
  }

  private async _call<T>(method: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const url = new URL(`${this._base}/bot${this._token}/${method}`)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const response = await this._request(url, { signal })
    let body: { ok?: boolean, result?: T, description?: string }
    try {
      body = await response.json() as { ok?: boolean, result?: T, description?: string }
    } catch {
      throw new TelegramStickerImportError(`Telegram Bot API request failed (HTTP ${response.status}).`)
    }
    if (!response.ok || !body.ok || body.result === undefined) {
      if (/file is too big|file is too large|20\s*MB/ui.test(body.description ?? '')) {
        throw new TelegramStickerImportError('Telegram Hosted Bot API cannot download this file because it exceeds its 20 MB limit.')
      }
      throw new TelegramStickerImportError(`Telegram Bot API request failed (HTTP ${response.status}).`)
    }
    return body.result
  }
}

export function mapStickerSet(set: TelegramStickerSet): ImportedStickerSet {
  const stickers = set.stickers.map((sticker) => mapSticker(sticker, set.name, set.title))
  const version = createHash('sha256').update(canonicalJson([set.name, set.title, stickers])).digest().readUInt32BE(0)
  return { shortName: set.name, title: set.title, count: stickers.length, version, stickers }
}

function mapSticker(sticker: TelegramStickerFile, shortName: string, title: string): ImportedSticker {
  const format = sticker.is_animated ? 'animated' : sticker.is_video ? 'video' : 'static'
  const thumb = sticker.thumbnail
  return {
    stickerId: JSON.stringify([shortName, sticker.file_unique_id]),
    fileId: sticker.file_id,
    title,
    emoji: sticker.emoji ? [sticker.emoji] : undefined,
    format,
    mimeType: format === 'animated' ? 'application/x-tgsticker' : format === 'video' ? 'video/webm' : 'image/webp',
    size: sticker.file_size,
    width: sticker.width,
    height: sticker.height,
    thumbnail: thumb && {
      fileId: thumb.file_id,
      fileUniqueId: thumb.file_unique_id,
      mimeType: 'image/webp',
      size: thumb.file_size ?? 0,
      width: thumb.width ?? 0,
      height: thumb.height ?? 0,
    },
  }
}
