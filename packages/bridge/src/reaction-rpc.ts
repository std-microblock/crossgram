import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import { RpcError } from '@mtproto-relay/mtproto'
import Long from 'long'
import type {
  IMDirectDownload, IMMessage, IMPlatform, IMReactionContext, IMReactionDefinition, IMReactionResource, PlatformSession,
} from './platform.js'
import { STICKER_DOCUMENT_DATE } from './projection/tl-media.js'
import { buildMessageReactionsTl } from './projection/tl-message.js'
import { BoundedMap, KeyedQueue } from './util/async.js'
import { readStreamRange } from './util/bytes.js'
import { encodeFileRef, stableId } from './util/ids.js'

const CATALOG_VERSION = 2
const CUSTOM_CACHE_LIMIT = 4_096
const STANDARD_REACTIONS = ['👍', '❤️', '😂', '😢', '🔥', '🎉', '👏', '🤔', '🤯'] as const

type CustomDefinition = IMReactionDefinition & {
  presentation: { type: 'custom', alt: string, resource: IMReactionResource }
}

interface RecentReaction {
  reactionType: 'emoji' | 'custom'
  reactionValue: string
  definitionKey?: string | null
  lastUsedAt: Date
}

export class ReactionRpc {
  private readonly _custom = new BoundedMap<number, CustomDefinition>(CUSTOM_CACHE_LIMIT)
  private readonly _currentByKey = new BoundedMap<string, number>(CUSTOM_CACHE_LIMIT)
  private readonly _recentQueue = new KeyedQueue()

  constructor(
    private readonly _platform: IMPlatform,
    private readonly _session: PlatformSession,
    private readonly _database: Database,
    private readonly _dcId = 1,
  ) {}

  async topReactions(limit: number): Promise<tl.messages.RawReactions> {
    const recent = await this._recentReactions(limit)
    const keys = new Set(recent.map(reactionKey))
    const defaults = STANDARD_REACTIONS
      .map((emoticon): tl.RawReactionEmoji => ({ _: 'reactionEmoji', emoticon }))
      .filter((r) => !keys.has(reactionKey(r)))
    return makeReactionList([...recent, ...defaults].slice(0, Math.max(0, limit)))
  }

  async recentReactions(limit: number): Promise<tl.messages.RawReactions> {
    return makeReactionList(await this._recentReactions(limit))
  }

  /** 记录一次回应使用；`append=false` 时仅刷新列表里已有的记录。 */
  markUsed(conversationId: string, definitions: readonly IMReactionDefinition[], options: { append?: boolean } = {}): Promise<boolean> {
    if (!definitions.length) return Promise.resolve(false)
    const append = options.append ?? true
    return this._recentQueue.run(this._session.platformSessionId, async () => {
      const existing = await this._recentRows()
      const trackedValues = new Set(existing.map((r) => `${r.reactionType}\u0000${r.reactionValue}`))
      const trackedKeys = new Set(existing.flatMap((r) => r.definitionKey ? [r.definitionKey] : []))
      const pending = definitions
        .map((definition) => ({ definition, reaction: this.toTlReaction(conversationId, definition) }))
        .filter(({ definition, reaction }) => append || trackedKeys.has(definition.key)
          || (reaction._ === 'reactionEmoji' && trackedValues.has(`emoji\u0000${reaction.emoticon}`))
          || (reaction._ === 'reactionCustomEmoji' && trackedValues.has(`custom\u0000${reaction.documentId.toString()}`)))
      if (!pending.length) return false
      let ts = existing.reduce((latest, r) => Math.max(latest, new Date(r.lastUsedAt).getTime() + 1), Date.now())
      for (const { definition, reaction } of pending) {
        await this._database.upsert('mtproto_reaction_recent', [{
          platformSessionId: this._session.platformSessionId,
          ...serializeReaction(reaction, new Date(ts++), definition),
        }], ['platformSessionId', 'reactionType', 'reactionValue'])
      }
      return true
    })
  }

  async clearRecentReactions(): Promise<void> {
    await this._recentQueue.run(this._session.platformSessionId, async () => {
      await this._database.remove('mtproto_reaction_recent', { platformSessionId: this._session.platformSessionId })
    })
  }

  registerContext(_conversationId: string, context?: IMReactionContext): void {
    for (const def of context?.available ?? []) this._remember(def)
  }

  registerInlineCustomEmoji(_conversationId: string, definition: IMReactionDefinition): number | undefined {
    return this._remember(definition)
  }

  chatReactions(conversationId: string, context?: IMReactionContext): tl.TypeChatReactions {
    this.registerContext(conversationId, context)
    for (const def of context?.available ?? []) {
      if (def.presentation.type === 'custom') this._currentByKey.set(def.key, this.customDocumentId(def))
    }
    return context?.available.length
      ? { _: 'chatReactionsSome', reactions: context.available.map((d) => this.toTlReaction(conversationId, d)) }
      : { _: 'chatReactionsNone' }
  }

  messageReactions(conversationId: string, message: IMMessage, resolveUserId?: (id: string) => number): tl.RawMessageReactions {
    this.registerContext(conversationId, message.reactionContext)
    return buildMessageReactionsTl({
      context: message.reactionContext, timestamp: message.timestamp,
      toReaction: (def) => this.toTlReaction(conversationId, def),
      resolveUserId: (id) => {
        if (!resolveUserId) throw new Error(`missing persisted user resolver for ${id}`)
        return resolveUserId(id)
      },
      canSeeList: this._platform.capabilities.reactions?.actorList,
      selfUserId: this._session.userId,
    })
  }

  toTlReaction(_conversationId: string, definition: IMReactionDefinition): tl.TypeReaction {
    return definition.presentation.type === 'emoji'
      ? { _: 'reactionEmoji', emoticon: definition.presentation.emoticon }
      : { _: 'reactionCustomEmoji', documentId: Long.fromNumber(this._remember(definition)!) }
  }

  resolveInput(conversationId: string, reaction: tl.TypeReaction, context: IMReactionContext): IMReactionDefinition {
    this.registerContext(conversationId, context)
    const found = context.available.find((d) => reaction._ === 'reactionEmoji'
      ? d.presentation.type === 'emoji' && d.presentation.emoticon === reaction.emoticon
      : reaction._ === 'reactionCustomEmoji' && d.presentation.type === 'custom' && this.customDocumentId(d) === reaction.documentId.toNumber())
    if (found) return found
    if (reaction._ === 'reactionCustomEmoji') {
      const retired = this._custom.get(reaction.documentId.toNumber())
      const current = retired && context.available.find((d) => d.key === retired.key)
      if (current) return current
    }
    throw new RpcError(400, 'REACTION_INVALID')
  }

  customDocumentId(definition: IMReactionDefinition): number {
    return customReactionDocumentId(this._session.platformSessionId, definition)
  }

  resolveCustomEmoji(documentId: number): IMReactionDefinition | undefined {
    return this._custom.get(documentId)
  }

  getCustomEmojiDocuments(ids: readonly Long[]): tl.RawDocument[] {
    return ids.flatMap((id) => {
      const def = this._custom.get(id.toNumber())
      return def ? [this._customDocument(id.toNumber(), def)] : []
    })
  }

  getEmojiStickers(): tl.messages.RawAllStickers {
    if (!this._custom.size) return { _: 'messages.allStickers', hash: Long.ZERO, sets: [] }
    const id = this._customSetId()
    const hash = stableId([...this._custom.keys()].map(String).join('\u0000'))
    return {
      _: 'messages.allStickers', hash: Long.fromNumber(hash),
      sets: [{
        _: 'stickerSet', emojis: true, id: Long.fromNumber(id), accessHash: Long.fromNumber(id),
        title: 'Platform Reactions', shortName: `bridge_platform_reactions_${id}`, count: this._custom.size, hash,
      }],
    }
  }

  getStickerSet(req: tl.messages.RawGetStickerSetRequest): tl.messages.TypeStickerSet | undefined {
    if (req.stickerset._ !== 'inputStickerSetID' || req.stickerset.id.toNumber() !== this._customSetId()) return
    const [set] = this.getEmojiStickers().sets
    if (!set) throw new RpcError(400, 'STICKERSET_INVALID')
    const documents = [...this._custom].map(([id, def]) => this._customDocument(id, def))
    return {
      _: 'messages.stickerSet', set, keywords: [], documents,
      packs: documents.map((d) => ({ _: 'stickerPack', emoticon: '', documents: [d.id] })),
    }
  }

  async getFile(documentId: number, offset: number, limit: number): Promise<{ bytes: Uint8Array, mimeType: IMReactionResource['mimeType'] } | undefined> {
    const custom = this._custom.get(documentId)
    if (!custom || !this._platform.downloadReactionResource) return
    const { resource } = custom.presentation
    return {
      bytes: await readStreamRange(this._platform.downloadReactionResource(this._session, resource, { offset, limit }), 0, limit),
      mimeType: resource.mimeType,
    }
  }

  async getFileUrl(documentId: number): Promise<IMDirectDownload | undefined> {
    const custom = this._custom.get(documentId)
    return custom ? this._platform.resolveReactionResourceUrl?.(this._session, custom.presentation.resource) : undefined
  }

  private async _recentReactions(limit: number): Promise<tl.TypeReaction[]> {
    if (limit <= 0) return []
    await this._recentQueue.drain()
    const catalogKnown = this._currentByKey.size > 0
    const seen = new Set<string>()
    const seenKeys = new Set<string>()
    const reactions: tl.TypeReaction[] = []
    for (const row of await this._recentRows()) {
      if (reactions.length >= limit) break
      let reaction: tl.TypeReaction
      if (row.reactionType === 'emoji') {
        reaction = { _: 'reactionEmoji', emoticon: row.reactionValue }
      } else {
        const resolved = this._recentDocumentId(row, catalogKnown)
        if (resolved === undefined || (row.definitionKey && seenKeys.has(row.definitionKey))) continue
        if (row.definitionKey) seenKeys.add(row.definitionKey)
        reaction = { _: 'reactionCustomEmoji', documentId: Long.fromNumber(resolved) }
      }
      const key = reactionKey(reaction)
      if (!seen.has(key)) { seen.add(key); reactions.push(reaction) }
    }
    return reactions
  }

  private _recentDocumentId(row: RecentReaction, catalogKnown: boolean): number | undefined {
    const id = Number(row.reactionValue)
    if (catalogKnown) {
      const key = row.definitionKey ?? this._custom.get(id)?.key
      const current = key !== undefined ? this._currentByKey.get(key) : (this._custom.has(id) ? id : undefined)
      if (current !== undefined) return current
    }
    return this._custom.has(id) || !catalogKnown ? id : undefined
  }

  private _remember(definition: IMReactionDefinition): number | undefined {
    if (definition.presentation.type !== 'custom') return undefined
    const id = this.customDocumentId(definition)
    this._custom.set(id, definition as CustomDefinition)
    return id
  }

  private _recentRows(): Promise<RecentReaction[]> {
    return this._database.select('mtproto_reaction_recent', { platformSessionId: this._session.platformSessionId }).orderBy('lastUsedAt', 'desc').execute()
  }

  private _customDocument(id: number, definition: CustomDefinition): tl.RawDocument {
    const { alt, resource } = definition.presentation
    const setId = this._customSetId()
    const attributes: tl.TypeDocumentAttribute[] = [
      { _: 'documentAttributeCustomEmoji', free: true, alt, stickerset: { _: 'inputStickerSetID', id: Long.fromNumber(setId), accessHash: Long.fromNumber(setId) } },
      resource.format === 'video'
        ? { _: 'documentAttributeVideo', nosound: true, duration: 1.5, w: resource.width, h: resource.height }
        : { _: 'documentAttributeImageSize', w: resource.width, h: resource.height },
      ...(resource.format === 'animated' ? [{ _: 'documentAttributeAnimated' as const }] : []),
    ]
    return {
      _: 'document', id: Long.fromNumber(id), accessHash: Long.fromNumber(id),
      fileReference: encodeFileRef('bridge-reaction-resource', `${id}:${resource.version}`),
      date: STICKER_DOCUMENT_DATE, mimeType: resource.mimeType, size: resource.size ?? 0,
      thumbs: [], dcId: this._dcId, attributes,
    }
  }

  private _customSetId(): number {
    return stableId(`platform-reaction-set:v${CATALOG_VERSION}:${this._session.platformSessionId}`)
  }
}

export function customReactionDocumentId(platformSessionId: string, definition: IMReactionDefinition): number {
  if (definition.presentation.type !== 'custom') throw new Error('not a custom reaction')
  return stableId(['reaction-resource', CATALOG_VERSION, platformSessionId, definition.key, definition.presentation.resource.version].join(':'))
}

const reactionKey = (r: tl.TypeReaction): string =>
  r._ === 'reactionEmoji' ? `emoji:${r.emoticon}` : r._ === 'reactionCustomEmoji' ? `custom:${r.documentId.toString()}` : 'empty'

function serializeReaction(reaction: tl.TypeReaction, lastUsedAt: Date, definition: IMReactionDefinition): RecentReaction {
  if (reaction._ === 'reactionEmoji') return { reactionType: 'emoji', reactionValue: reaction.emoticon, definitionKey: null, lastUsedAt }
  if (reaction._ === 'reactionCustomEmoji') return { reactionType: 'custom', reactionValue: reaction.documentId.toString(), definitionKey: definition.key, lastUsedAt }
  throw new RpcError(400, 'REACTION_INVALID')
}

const makeReactionList = (reactions: tl.TypeReaction[]): tl.messages.RawReactions => ({
  _: 'messages.reactions', hash: Long.fromNumber(stableId(reactions.map(reactionKey).join('\u0000'))), reactions,
})
