import type { Logger } from 'cordis'
import {
  IMMessageTargetUnavailableError, SingleFlight, TtlCache, formatError, isPlainObject,
  mapConcurrent, sliceStream,
  type IMDirectDownload, type IMDownloadOptions, type IMMessage, type IMReactionActorPage,
  type IMReactionActorPageRequest, type IMReactionContext, type IMReactionDefinition,
  type IMReactionResource, type IMReactionTarget, type IMMessageTarget, type IMSticker,
} from '@mtproto-relay/bridge'
import type { QQNTClient } from './client.js'
import { isRemoteQQMediaLocator, type ReactionCatalogView } from './mapping.js'
import type { QQMediaLocator, QQStickerReference, WireReactionState } from './protocol.js'

const CATALOG_RETRY_DELAY_MS = 60_000
const CATALOG_RPC_GRACE_MS = 250
const RESOURCE_SIZE_TIMEOUT_MS = 5_000
const META_TTL_MS = 10 * 60_000
const META_CACHE_LIMIT = 4_096
const EMPTY_GROUP_CATALOG: IMReactionContext = { available: [], reactions: [], maxSelected: 20 }
const EMPTY_DIRECT_CATALOG: IMReactionContext = { available: [], reactions: [], maxSelected: 0 }
const STICKER_MIMES = new Set(['image/png', 'image/apng', 'image/gif', 'image/webp'])
const REACTION_TARGET_NOT_FOUND = /^QQNT bridge (?:404|500): QQ reaction target not found:/

interface ResolvedReactionMeta {
  size: number
  version?: number
  width?: number
  height?: number
}

interface ResolvedStickerMeta extends ResolvedReactionMeta {
  mimeType?: string
}

export async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer!: NodeJS.Timeout
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 管理 QQ 回应表情目录、自定义表情/系统大表情资源元数据缓存与后台预热。 */
export class QQReactionManager {
  private _catalog?: ReactionCatalogView
  private catalogPromise?: Promise<IMReactionContext>
  private retryAt = 0
  private readonly reactionMeta = new TtlCache<string, ResolvedReactionMeta>(META_TTL_MS, META_CACHE_LIMIT)
  private readonly reactionMetaFlight = new SingleFlight<string, ResolvedReactionMeta | undefined>()
  private readonly stickerMeta = new TtlCache<string, ResolvedStickerMeta>(META_TTL_MS, META_CACHE_LIMIT)
  private readonly stickerMetaFlight = new SingleFlight<string, ResolvedStickerMeta | undefined>()
  private warmup?: Promise<void>
  /** Definitions synthesized for Unicode reactions QQ reports but its face catalog omits. */
  private readonly discoveredReactions = new Map<string, IMReactionDefinition>()

  constructor(
    private readonly client: QQNTClient,
    private readonly isGroup: (conversationId: string) => boolean,
    private readonly signal: AbortSignal,
    private readonly logger?: Logger,
  ) {}

  get catalog(): ReactionCatalogView | undefined { return this._catalog }

  /** Catalog view including discovered Unicode reactions; registers them from the message state first. */
  viewFor(state?: WireReactionState): ReactionCatalogView | undefined {
    this.discoverUnicodeReactions(state?.reactions)
    if (this._catalog) return this._catalog
    if (!this.discoveredReactions.size) return undefined
    const available = [...this.discoveredReactions.values()]
    return {
      context: { available, reactions: [], maxSelected: EMPTY_GROUP_CATALOG.maxSelected },
      byKey: new Map(available.map((definition) => [definition.key, definition])),
    }
  }

  /** Available reaction definitions for a state, registering unknown Unicode reactions first. */
  availableFor(state?: WireReactionState): IMReactionDefinition[] {
    this.discoverUnicodeReactions(state?.reactions)
    return mergeReactionDefinitions(this._catalog?.context.available ?? [], this.discoveredReactions.values())
  }

  ensureCatalog(): Promise<IMReactionContext> {
    if (this._catalog) return Promise.resolve(this._catalog.context)
    if (this.catalogPromise) return this.catalogPromise
    if (Date.now() < this.retryAt) return Promise.resolve(EMPTY_GROUP_CATALOG)
    const pending = this.loadCatalog().catch((error) => {
      this.retryAt = Date.now() + CATALOG_RETRY_DELAY_MS
      this.logger?.warn(
        'QQ reaction catalog refresh failed; serving cached/empty catalog retryAt=%s error=%s',
        new Date(this.retryAt).toISOString(), formatError(error, true),
      )
      return this._catalog?.context ?? EMPTY_GROUP_CATALOG
    })
    this.catalogPromise = pending
    return pending.finally(() => { if (this.catalogPromise === pending) this.catalogPromise = undefined })
  }

  async getAvailable(target: IMReactionTarget): Promise<IMReactionContext> {
    if (!this.isGroup(target.conversationId)) return { ...EMPTY_DIRECT_CATALOG }
    await waitAtMost(this.ensureCatalog(), CATALOG_RPC_GRACE_MS)
    const context = this._catalog?.context
    if (!this.discoveredReactions.size) return context ?? EMPTY_GROUP_CATALOG
    const available = mergeReactionDefinitions(context?.available ?? [], this.discoveredReactions.values())
    return context && available.length === context.available.length
      ? context
      : { available, reactions: [], maxSelected: context?.maxSelected ?? EMPTY_GROUP_CATALOG.maxSelected }
  }

  async getMessageReactions(target: IMMessageTarget): Promise<IMReactionContext> {
    if (!this.isGroup(target.conversationId)) return { ...EMPTY_DIRECT_CATALOG }
    return this.withCatalog(await this.client.getMessageReactions(target.conversationId, target.targetId, target.nativeSequence))
  }

  async getMessageReactionActors(target: IMMessageTarget, request: IMReactionActorPageRequest): Promise<IMReactionActorPage> {
    if (!this.isGroup(target.conversationId)) return { context: { ...EMPTY_DIRECT_CATALOG }, actors: [] }
    const page = await this.client.getMessageReactionActors(
      target.conversationId, target.targetId, request.reactionKey, request.offset, request.limit, target.nativeSequence,
    )
    return { context: await this.withCatalog(page.state), actors: page.actors, nextOffset: page.nextOffset }
  }

  async setMessageReactions(target: IMMessageTarget, reactionKeys: readonly string[]): Promise<IMReactionContext> {
    if (!this.isGroup(target.conversationId)) throw new Error('QQ reactions are unavailable in direct conversations')
    try {
      return this.withCatalog(await this.client.setMessageReactions(
        target.conversationId, target.targetId, reactionKeys, target.nativeSequence,
      ))
    } catch (error) {
      if (error instanceof Error && REACTION_TARGET_NOT_FOUND.test(error.message)) {
        throw new IMMessageTargetUnavailableError(error.message, { cause: error })
      }
      throw error
    }
  }

  async *downloadResource(resource: IMReactionResource, options: IMDownloadOptions = {}): AsyncIterable<Uint8Array> {
    const locator = resource.locator
    if (!isPlainObject(locator)) throw new Error('QQ reaction resource has no usable locator')
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('download aborted')
    let transferredBytes = 0
    const report = (size: number) => {
      transferredBytes += size
      return options.onProgress?.({ phase: 'download', mediaIndex: 0, transferredBytes, totalBytes: resource.size })
    }
    if (typeof locator.reactionKey === 'string') {
      yield* this.client.downloadReactionResource(locator.reactionKey, {
        signal: options.signal, offset: options.offset, limit: options.limit, onChunk: report,
      })
      return
    }
    if (!isRemoteQQMediaLocator(locator)) throw new Error('QQ reaction resource has no cached remote asset')
    for await (const chunk of sliceStream(
      this.client.downloadFile(locator, { signal: options.signal }),
      options.offset ?? 0,
      options.limit ?? Number.POSITIVE_INFINITY,
    )) {
      await report(chunk.length)
      yield chunk
    }
  }

  resolveResourceUrl(resource: IMReactionResource): Promise<IMDirectDownload | undefined> {
    return isRemoteQQMediaLocator(resource.locator)
      ? this.client.resolveFileUrlForDirectDownload(resource.locator)
      : Promise.resolve(undefined)
  }

  /** 补齐消息内联表情、回应表情及 QQ 系统大表情的精确字节大小、版本与 MIME 类型。 */
  async hydrateMessage(message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>> {
    const withReactions = await this.hydrateReactions(message)
    return this.hydrateStickers(withReactions)
  }

  private async loadCatalog(): Promise<IMReactionContext> {
    const source = await this.client.getReactionCatalog()
    const available: IMReactionDefinition[] = source.available.map((definition) => {
      if (definition.presentation.type !== 'custom') return definition
      const { resource } = definition.presentation
      if (!reactionKeyOf(resource) && !isRemoteQQMediaLocator(resource.locator)) return definition
      const animated = resource.format === 'video'
      return {
        ...definition,
        presentation: {
          ...definition.presentation,
          resource: { ...resource, format: animated ? 'animated' : 'static', mimeType: animated ? 'image/apng' : 'image/png' },
        },
      }
    })
    const merged = mergeReactionDefinitions(available, this.discoveredReactions.values())
    const context: IMReactionContext = { available: merged, reactions: [], maxSelected: source.maxSelected }
    this._catalog = { context, byKey: new Map(merged.map((def) => [def.key, def])) }
    return context
  }

  private async withCatalog(state: WireReactionState): Promise<IMReactionContext> {
    const loading = this.ensureCatalog()
    this.discoverUnicodeReactions(state.reactions)
    const catalog = state.reactions.length ? await loading : this._catalog?.context ?? EMPTY_GROUP_CATALOG
    this.discoverUnicodeReactions(state.reactions)
    return {
      available: mergeReactionDefinitions(catalog.available, this.discoveredReactions.values()),
      reactions: state.reactions,
      maxSelected: state.maxSelected,
    }
  }

  /**
   * QQ encodes emoji reactions as type `2` with the decimal Unicode code point
   * as id (`2:12951` is ㊗, U+3297). QQ accepts reactions that its local
   * `face_config.json` never lists, so the bridge catalog has no definition for
   * them and the bridge drops the reaction count while clients never offer it
   * in the picker. Derive the emoji presentation from the code point itself.
   */
  private discoverUnicodeReactions(reactions: WireReactionState['reactions'] | undefined): void {
    if (!reactions?.length) return
    for (const reaction of reactions) {
      if (this._catalog?.byKey.has(reaction.key) || this.discoveredReactions.has(reaction.key)) continue
      const definition = unicodeReactionDefinition(reaction.key)
      if (!definition) continue
      this.discoveredReactions.set(definition.key, definition)
      if (!this._catalog) continue
      this._catalog.context.available.push(definition)
      this._catalog = {
        context: this._catalog.context,
        byKey: new Map([...this._catalog.byKey, [definition.key, definition]]),
      }
    }
  }

  private async hydrateReactions(message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>> {
    const targets = new Map<string, IMReactionResource>()
    const collect = (resource: IMReactionResource) => {
      const key = reactionKeyOf(resource)
      if (key && !targets.has(key)) targets.set(key, resource)
    }
    for (const part of message.content.parts) {
      if (part.type !== 'text') continue
      for (const entity of part.entities ?? []) {
        if (entity.type === 'custom-emoji' && entity.definition.presentation.type === 'custom') {
          collect(entity.definition.presentation.resource)
        }
      }
    }
    const referenced = new Set((message.reactionContext?.reactions ?? []).map((r) => r.key))
    if (referenced.size) {
      for (const def of message.reactionContext?.available ?? []) {
        if (referenced.has(def.key) && def.presentation.type === 'custom') collect(def.presentation.resource)
      }
    }
    this.scheduleWarmup()
    if (!targets.size) return message
    const resolved = await resolveAll(targets, (key, resource) => this.resolveReactionMeta(key, resource))

    let changed = false
    const parts = message.content.parts.map((part) => {
      if (part.type !== 'text' || !part.entities?.length) return part
      let partChanged = false
      const entities = part.entities.map((entity) => {
        if (entity.type !== 'custom-emoji' || entity.definition.presentation.type !== 'custom') return entity
        const next = applyReactionMeta(entity.definition.presentation.resource, resolved, this.reactionMeta)
        if (!next) return entity
        partChanged = true
        return { ...entity, definition: { ...entity.definition, presentation: { ...entity.definition.presentation, resource: next } } }
      })
      if (!partChanged) return part
      changed = true
      return { ...part, entities }
    })
    let reactionContext = message.reactionContext
    if (reactionContext?.available.length) {
      let ctxChanged = false
      const available = reactionContext.available.map((def) => {
        if (def.presentation.type !== 'custom') return def
        const next = applyReactionMeta(def.presentation.resource, resolved, this.reactionMeta)
        if (!next) return def
        ctxChanged = true
        return { ...def, presentation: { ...def.presentation, resource: next } }
      })
      if (ctxChanged) reactionContext = { ...reactionContext, available }
    }
    if (!changed && reactionContext === message.reactionContext) return message
    return {
      ...message,
      content: { ...message.content, parts },
      ...(reactionContext !== message.reactionContext ? { reactionContext } : {}),
    }
  }

  private async hydrateStickers(message: IMMessage<QQMediaLocator>): Promise<IMMessage<QQMediaLocator>> {
    const targets = new Map<string, IMSticker>()
    for (const part of message.content.parts) {
      if (part.type === 'sticker' && isPlainObject(part.sticker.locator) && part.sticker.locator.kind === 'sysface') {
        if (!targets.has(part.sticker.stickerId)) targets.set(part.sticker.stickerId, part.sticker)
      }
    }
    if (!targets.size) return message
    const resolved = await resolveAll(targets, (id, sticker) => this.resolveStickerMeta(id, sticker))
    if (!resolved.size) return message
    let changed = false
    const parts = message.content.parts.map((part) => {
      if (part.type !== 'sticker') return part
      const meta = resolved.get(part.sticker.stickerId)
      const next = meta ? applyStickerMeta(part.sticker, meta) : undefined
      if (!next) return part
      changed = true
      return { ...part, sticker: next }
    })
    return changed ? { ...message, content: { ...message.content, parts } } : message
  }

  private resolveReactionMeta(key: string, resource: IMReactionResource): Promise<ResolvedReactionMeta | undefined> {
    const cached = this.reactionMeta.get(key)
    if (cached) return Promise.resolve(cached)
    return this.reactionMetaFlight.run(key, async () => {
      try {
        const meta = await this.client.getReactionAssetMeta(key)
        if (meta && meta.size > 0) {
          const entry: ResolvedReactionMeta = {
            size: meta.size,
            version: typeof meta.version === 'number' ? meta.version : undefined,
            width: positiveDim(meta.width),
            height: positiveDim(meta.height),
          }
          this.reactionMeta.set(key, entry)
          return entry
        }
      } catch {}
      const measured = await this.measureResourceSize(resource)
      if (!measured) return
      const entry: ResolvedReactionMeta = { size: measured }
      this.reactionMeta.set(key, entry)
      return entry
    })
  }

  private async measureResourceSize(resource: IMReactionResource): Promise<number | undefined> {
    const signal = AbortSignal.any([AbortSignal.timeout(RESOURCE_SIZE_TIMEOUT_MS), this.signal])
    try {
      let size = 0
      for await (const chunk of this.downloadResource(resource, { signal })) size += chunk.length
      return size > 0 ? size : undefined
    } catch {
      return undefined
    }
  }

  private resolveStickerMeta(stickerId: string, sticker: IMSticker): Promise<ResolvedStickerMeta | undefined> {
    const cached = this.stickerMeta.get(stickerId)
    if (cached) return Promise.resolve(cached)
    return this.stickerMetaFlight.run(stickerId, async () => {
      try {
        const meta = await this.client.resolveStickerAssetMeta(sticker.locator as QQStickerReference)
        if (meta && meta.size > 0) {
          const entry: ResolvedStickerMeta = {
            size: meta.size,
            version: typeof meta.version === 'number' ? meta.version : undefined,
            mimeType: typeof meta.mimeType === 'string' ? meta.mimeType : undefined,
            ...(meta.width === undefined ? {} : { width: meta.width }),
            ...(meta.height === undefined ? {} : { height: meta.height }),
          }
          this.stickerMeta.set(stickerId, entry)
          return entry
        }
      } catch {}
      return undefined
    })
  }

  private scheduleWarmup(): void {
    if (!this._catalog || this.warmup || this.signal.aborted) return
    const targets = this._catalog.context.available.filter((def) =>
      def.presentation.type === 'custom' && def.presentation.resource.size === undefined && reactionKeyOf(def.presentation.resource))
    this.warmup = mapConcurrent(targets, 4, async (def) => {
      if (this.signal.aborted || def.presentation.type !== 'custom') return
      const resource = def.presentation.resource
      const key = reactionKeyOf(resource)
      if (!key) return
      const meta = await this.resolveReactionMeta(key, resource).catch(() => undefined)
      if (!meta || this.signal.aborted) return
      if (resource.size !== meta.size) resource.size = meta.size
      if (meta.version !== undefined && resource.version !== meta.version) resource.version = meta.version
      if (meta.width !== undefined && resource.width !== meta.width) resource.width = meta.width
      if (meta.height !== undefined && resource.height !== meta.height) resource.height = meta.height
    }).then(() => {}, () => {})
  }
}

function mergeReactionDefinitions(
  base: readonly IMReactionDefinition[],
  extra: Iterable<IMReactionDefinition>,
): IMReactionDefinition[] {
  const known = new Set(base.map((definition) => definition.key))
  let merged: IMReactionDefinition[] | undefined
  for (const definition of extra) {
    if (known.has(definition.key)) continue
    if (!merged) merged = [...base]
    known.add(definition.key)
    merged.push(definition)
  }
  return merged ?? [...base]
}

function unicodeReactionDefinition(key: string): IMReactionDefinition | undefined {
  const match = /^2:(\d+)$/.exec(key)
  if (!match) return
  const codePoint = Number(match[1])
  if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return
  const emoticon = String.fromCodePoint(codePoint)
  if (!/\p{Extended_Pictographic}/u.test(emoticon)) return
  return { key, title: emoticon, presentation: { type: 'emoji', emoticon } }
}

async function resolveAll<T, R>(targets: ReadonlyMap<string, T>, load: (key: string, value: T) => Promise<R | undefined>): Promise<Map<string, R>> {
  const resolved = new Map<string, R>()
  await Promise.all([...targets.entries()].map(async ([key, value]) => {
    const meta = await load(key, value).catch(() => undefined)
    if (meta) resolved.set(key, meta)
  }))
  return resolved
}

const reactionKeyOf = (resource: IMReactionResource): string | undefined =>
  isPlainObject(resource.locator) && typeof resource.locator.reactionKey === 'string' ? resource.locator.reactionKey : undefined
const positiveDim = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined

function applyReactionMeta(
  resource: IMReactionResource,
  resolved: ReadonlyMap<string, ResolvedReactionMeta>,
  cache: TtlCache<string, ResolvedReactionMeta>,
): IMReactionResource | undefined {
  const key = reactionKeyOf(resource)
  const meta = key ? (resolved.get(key) ?? cache.get(key)) : undefined
  if (!meta) return
  const version = meta.version ?? resource.version
  const width = meta.width ?? resource.width
  const height = meta.height ?? resource.height
  if (resource.size === meta.size && resource.version === version && resource.width === width && resource.height === height) return
  return { ...resource, size: meta.size, version, width, height }
}

function applyStickerMeta(sticker: IMSticker, meta: ResolvedStickerMeta): IMSticker | undefined {
  const mimeType = meta.mimeType && STICKER_MIMES.has(meta.mimeType) ? meta.mimeType : sticker.mimeType
  const format: IMSticker['format'] = mimeType === 'image/apng' || mimeType === 'image/gif' ? 'animated' : 'static'
  const width = meta.width ?? sticker.width
  const height = meta.height ?? sticker.height
  if (sticker.size === meta.size && (meta.version === undefined || sticker.version === meta.version)
    && sticker.mimeType === mimeType && sticker.format === format && sticker.width === width && sticker.height === height) return
  return {
    ...sticker, size: meta.size, mimeType, format,
    ...(meta.version === undefined ? {} : { version: meta.version }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  }
}
