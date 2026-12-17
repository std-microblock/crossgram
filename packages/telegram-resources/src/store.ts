import type { tl } from '@mtcute/core'
import {
  mapConcurrent, stableId,
  type TelegramResourceFile, type TelegramResourceProvider, type TelegramStickerResourceKind,
} from '@mtproto-relay/bridge'
import Long from 'long'
import { Buffer } from 'node:buffer'
import { readFile, stat } from 'node:fs/promises'
import { URL } from 'node:url'

/**
 * 异步加载预生成的官方 Telegram 资源（reactions / 大 emoji / 特效的 TGS 文件与 `index.json` 元数据），
 * 原样回放并缓存官方 `Document` 对象，按真实 doc id 异步提供本地字节。
 */

interface DocMeta {
  _: 'document'; id: string; accessHash: string; fileReference: string
  date: number; mimeType: string; size: number; dcId: number
  attributes: unknown[]; thumbs: unknown[]; videoThumbs?: unknown[]
}

export interface AssetRef { file: string; doc: DocMeta }
export type StickerKind = TelegramStickerResourceKind

type AssetGroup = { assets: AssetRef[] | Record<string, AssetRef> }
interface ReactionEntry { emoji: string; title: string; premium: boolean; inactive: boolean; assets: Record<string, AssetRef> }
interface EmojiEntry { emoji: string; assets: AssetRef[] }
interface EffectEntry { id: string; emoticon: string; premium_required: boolean; assets: Record<string, AssetRef> }
interface IndexFile {
  feeds: Record<string, number>; reactions: ReactionEntry[]
  emoji: EmojiEntry[]; emoji_animations: EmojiEntry[]; emoji_generic: EmojiEntry[]; effects: EffectEntry[]
}
interface AssetEntry { file: string; meta: DocMeta; size: number; doc?: tl.RawDocument }
interface LoadedIndex { index: IndexFile; assets: Map<string, AssetEntry> }

const CATEGORIES = ['reactions', 'emoji', 'emoji_animations', 'emoji_generic', 'effects'] as const
const LONG_KEYS = new Set(['id', 'accessHash', 'documentId'])
const STAT_CONCURRENCY = 64

const assetsOf = (item: AssetGroup): AssetRef[] => Array.isArray(item.assets) ? item.assets : Object.values(item.assets)
const reviveList = <T>(items?: unknown[]): T[] | undefined => items?.length ? items.map(reviveTlValue) as T[] : undefined

function requireAsset(assets: Record<string, AssetRef>, name: string): AssetRef {
  const asset = assets[name]
  if (!asset) throw new Error(`Telegram resource index is missing required asset: ${name}`)
  return asset
}

export class TelegramResources implements TelegramResourceProvider {
  private _loaded?: Promise<LoadedIndex>

  constructor(private readonly _assetsBase: URL = new URL('../assets/', import.meta.url)) {}

  private _ready(): Promise<LoadedIndex> {
    return this._loaded ??= this._load().catch((error) => { this._loaded = undefined; throw error })
  }

  private async _load(): Promise<LoadedIndex> {
    const index = JSON.parse(await readFile(new URL('index.json', this._assetsBase), 'utf-8')) as IndexFile
    const assets = new Map<string, AssetEntry>()
    for (const cat of CATEGORIES) {
      for (const item of index[cat]) {
        for (const a of assetsOf(item)) assets.set(a.doc.id, { file: a.file, meta: a.doc, size: a.doc.size })
      }
    }
    await mapConcurrent([...assets.values()], STAT_CONCURRENCY, async (entry) => {
      entry.size = (await stat(new URL(entry.file, this._assetsBase))).size
    })
    return { index, assets }
  }

  private _doc(state: LoadedIndex, meta: DocMeta): tl.RawDocument {
    const entry = state.assets.get(meta.id)
    if (entry?.doc) return entry.doc
    const doc: tl.RawDocument = {
      _: 'document',
      id: Long.fromString(meta.id),
      accessHash: Long.fromString(meta.accessHash),
      fileReference: Buffer.from(meta.fileReference, 'hex'),
      date: meta.date,
      mimeType: meta.mimeType,
      // 以磁盘实际文件大小为准：抓取元数据偶有 1~2 字节偏差，会导致客户端在 EOF 处一直等待下一分片并阻塞下载队列。
      size: entry?.size ?? meta.size,
      dcId: meta.dcId,
      attributes: meta.attributes.map(reviveTlValue) as tl.TypeDocumentAttribute[],
      thumbs: reviveList<tl.TypePhotoSize>(meta.thumbs),
      videoThumbs: reviveList<tl.TypeVideoSize>(meta.videoThumbs),
    }
    if (entry) entry.doc = doc
    return doc
  }

  private _collectDocs(state: LoadedIndex, entries: AssetGroup[]): tl.RawDocument[] {
    const out: tl.RawDocument[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      for (const { doc } of assetsOf(entry)) {
        if (seen.has(doc.id)) continue
        seen.add(doc.id)
        out.push(this._doc(state, doc))
      }
    }
    return out
  }

  async getAvailableReactions(): Promise<tl.messages.RawAvailableReactions> {
    const state = await this._ready()
    const req = (assets: Record<string, AssetRef>, key: string) => this._doc(state, requireAsset(assets, key).doc)
    const opt = (asset?: AssetRef) => asset && this._doc(state, asset.doc)
    return {
      _: 'messages.availableReactions',
      hash: state.index.feeds.reactions ?? 0,
      reactions: state.index.reactions.map((r) => ({
        _: 'availableReaction',
        inactive: r.inactive || undefined,
        premium: r.premium || undefined,
        reaction: r.emoji,
        title: r.title,
        staticIcon: req(r.assets, 'static_icon'),
        appearAnimation: req(r.assets, 'appear_animation'),
        selectAnimation: req(r.assets, 'select_animation'),
        activateAnimation: req(r.assets, 'activate_animation'),
        effectAnimation: req(r.assets, 'effect_animation'),
        aroundAnimation: opt(r.assets.around_animation),
        centerIcon: opt(r.assets.center_icon),
      })),
    }
  }

  async getStickerSet(kind: StickerKind): Promise<tl.messages.RawStickerSet> {
    const state = await this._ready()
    const items = state.index[kind]
    const documents = this._collectDocs(state, items)
    const id = Long.fromNumber(stableId(`tg_${kind}`))
    return {
      _: 'messages.stickerSet',
      set: {
        _: 'stickerSet', id, accessHash: id, title: `Telegram ${kind}`, shortName: `tg_${kind}`,
        count: documents.length, hash: state.index.feeds[kind] ?? 0, thumbs: [],
      },
      packs: items.map((it) => ({
        _: 'stickerPack' as const, emoticon: it.emoji, documents: it.assets.map((a) => this._doc(state, a.doc).id),
      })),
      keywords: [],
      documents,
    }
  }

  async getAvailableEffects(): Promise<tl.messages.RawAvailableEffects> {
    const state = await this._ready()
    const { effects, feeds } = state.index
    const docId = (asset?: AssetRef) => asset && this._doc(state, asset.doc).id
    return {
      _: 'messages.availableEffects',
      hash: feeds.effects ?? 0,
      effects: effects.map((e) => ({
        _: 'availableEffect',
        premiumRequired: e.premium_required || undefined,
        id: Long.fromString(e.id),
        emoticon: e.emoticon,
        staticIconId: docId(e.assets.static_icon),
        effectStickerId: this._doc(state, requireAsset(e.assets, 'effect_sticker').doc).id,
        effectAnimationId: docId(e.assets.effect_animation),
      })),
      documents: this._collectDocs(state, effects),
    }
  }

  /** 按 doc id 异步读取本地资源字节；非官方资源返回 `undefined`。 */
  async getFile(docId: string | number | Long): Promise<TelegramResourceFile | undefined> {
    const entry = (await this._ready()).assets.get(String(docId))
    if (!entry) return undefined
    const buf = await readFile(new URL(entry.file, this._assetsBase))
    return {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      mimeType: entry.meta.mimeType ?? 'application/octet-stream',
    }
  }
}

function reviveTlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveTlValue)
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'bytes' && typeof nested === 'string') output[key] = Buffer.from(nested, 'hex')
    else if (LONG_KEYS.has(key) && (typeof nested === 'string' || typeof nested === 'number')) output[key] = Long.fromString(String(nested))
    else output[key] = reviveTlValue(nested)
  }
  return output
}
