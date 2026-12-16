import { Service, type Context } from 'cordis'
import type { tl } from '@mtcute/core'
import type Long from 'long'
import type { Unsubscribe } from './platform.js'

export type TelegramStickerResourceKind = 'emoji' | 'emoji_animations' | 'emoji_generic'
export interface TelegramResourceFile { bytes: Uint8Array; mimeType: string }
type MaybeAsync<T> = T | Promise<T | undefined> | undefined

export interface TelegramResourceProvider {
  getAvailableReactions?(): MaybeAsync<tl.messages.RawAvailableReactions>
  getAvailableEffects?(): MaybeAsync<tl.messages.RawAvailableEffects>
  getStickerSet?(kind: TelegramStickerResourceKind): MaybeAsync<tl.messages.RawStickerSet>
  getFile?(documentId: Long): MaybeAsync<TelegramResourceFile>
}

export class TelegramResourceService extends Service {
  private readonly _providers = new Map<string, TelegramResourceProvider>()

  constructor(ctx: Context) { super(ctx, 'telegramResource') }

  register(provider: TelegramResourceProvider, id: string): Unsubscribe {
    return this.ctx.effect(() => {
      if (this._providers.has(id)) throw new Error(`duplicate Telegram resource provider ID: ${id}`)
      this._providers.set(id, provider)
      return () => { if (this._providers.get(id) === provider) this._providers.delete(id) }
    }, `telegramResource.register(${id})`)
  }

  get(id: string): TelegramResourceProvider | undefined { return this._providers.get(id) }

  private async _first<T>(read: (provider: TelegramResourceProvider) => MaybeAsync<T>): Promise<T | undefined> {
    for (const provider of [...this._providers.values()]) {
      const result = await read(provider)
      if (result) return result
    }
  }

  async availableReactions(): Promise<tl.messages.RawAvailableReactions> {
    return await this._first((p) => p.getAvailableReactions?.()) ?? { _: 'messages.availableReactions', hash: 0, reactions: [] }
  }

  async availableEffects(): Promise<tl.messages.RawAvailableEffects> {
    return await this._first((p) => p.getAvailableEffects?.()) ?? { _: 'messages.availableEffects', hash: 0, effects: [], documents: [] }
  }

  stickerSet(kind: TelegramStickerResourceKind): Promise<tl.messages.RawStickerSet | undefined> {
    return this._first((p) => p.getStickerSet?.(kind))
  }

  getFile(documentId: Long): Promise<TelegramResourceFile | undefined> {
    return this._first((p) => p.getFile?.(documentId))
  }
}
