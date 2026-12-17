import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { IMMessage, IMReactionContext } from './platform.js'
import type { MessageStore } from './message-store.js'
import type { BlockedPeerRow } from './models.js'
import { SingleFlight } from './util/async.js'

export type BlockedContentMode = 'show' | 'hide-user' | 'hide-related'
export interface BlockedPeerChange { changed: boolean, row?: BlockedPeerRow }

export function defineBlockedPeerModels(ctx: Context): void {
  ctx.model.extend('mtproto_blocked_peer', {
    id: 'unsigned', platformSessionId: 'string', platformUserId: 'text',
    source: { type: 'string', initial: 'local' }, blockedAt: 'timestamp',
  }, { primary: 'id', autoInc: true, unique: [['platformSessionId', 'platformUserId']], indexes: [['platformSessionId', 'blockedAt']] })
}

export class BlockedPeerStore {
  private readonly _blocked = new Map<string, Set<string>>()
  private readonly _loading = new SingleFlight<string, Set<string>>()

  constructor(private readonly _db: Database, readonly mode: BlockedContentMode = 'hide-user') {}

  ensureLoaded(platformSessionId: string): Promise<Set<string>> {
    const cached = this._blocked.get(platformSessionId)
    return cached ? Promise.resolve(cached) : this._loading.run(platformSessionId, async () => {
      const result = new Set((await this._db.get('mtproto_blocked_peer', { platformSessionId })).map((r) => r.platformUserId))
      this._blocked.set(platformSessionId, result)
      return result
    })
  }

  async block(platformSessionId: string, platformUserId: string, source: 'local' | 'platform' = 'local'): Promise<BlockedPeerChange> {
    const blocked = await this.ensureLoaded(platformSessionId)
    if (blocked.has(platformUserId)) {
      const existing = await this._find(platformSessionId, platformUserId)
      if (existing && source === 'platform' && existing.source !== 'platform') {
        await this._db.set('mtproto_blocked_peer', { id: existing.id }, { source })
        return { changed: false, row: { ...existing, source } }
      }
      return { changed: false, row: existing }
    }
    const row = { platformSessionId, platformUserId, source, blockedAt: new Date() }
    await this._db.upsert('mtproto_blocked_peer', [row], ['platformSessionId', 'platformUserId'])
    blocked.add(platformUserId)
    return { changed: true, row: await this._find(platformSessionId, platformUserId) }
  }

  async unblock(platformSessionId: string, platformUserId: string): Promise<BlockedPeerChange> {
    const blocked = await this.ensureLoaded(platformSessionId)
    if (!blocked.has(platformUserId)) return { changed: false }
    const row = await this._find(platformSessionId, platformUserId)
    await this._db.remove('mtproto_blocked_peer', { platformSessionId, platformUserId })
    blocked.delete(platformUserId)
    return { changed: true, row }
  }

  async list(platformSessionId: string): Promise<BlockedPeerRow[]> {
    await this.ensureLoaded(platformSessionId)
    return this._db.select('mtproto_blocked_peer', { platformSessionId }).orderBy('blockedAt', 'desc').execute()
  }

  isBlocked(platformSessionId: string, platformUserId: string): boolean {
    return this._blocked.get(platformSessionId)?.has(platformUserId) ?? false
  }

  async hidesMessage(sessionId: string, message: IMMessage, store?: Pick<MessageStore, 'findReplyTarget'>): Promise<boolean> {
    await this.ensureLoaded(sessionId)
    if (this.mode === 'show') return false
    if (this.isBlocked(sessionId, message.senderId)) return true
    if (this.mode !== 'hide-related') return false
    const mentionsBlocked = message.content.parts.some((p) => p.type === 'text'
      && p.entities?.some((e) => e.type === 'mention' && this.isBlocked(sessionId, e.userId)))
    if (mentionsBlocked) return true
    const replied = await store?.findReplyTarget(sessionId, message)
    return replied ? this.isBlocked(sessionId, replied.source.senderId) : false
  }

  filterReactionContext(sessionId: string, context: IMReactionContext | undefined): IMReactionContext | undefined {
    if (!context || this.mode === 'show') return context
    let changed = false
    const reactions = context.reactions.flatMap((summary) => {
      const actors = summary.recentActors
      const kept = actors?.filter((a) => !this.isBlocked(sessionId, a.userId))
      const removed = (actors?.length ?? 0) - (kept?.length ?? 0)
      if (removed) changed = true
      const count = Math.max(0, summary.count - removed)
      return count ? [{ ...summary, count, recentActors: actors?.length ? kept : actors }] : []
    })
    return changed ? { ...context, reactions } : context
  }

  filterMessageReactions(sessionId: string, message: IMMessage): IMMessage {
    const reactionContext = this.filterReactionContext(sessionId, message.reactionContext)
    return reactionContext === message.reactionContext ? message : { ...message, reactionContext }
  }

  private async _find(platformSessionId: string, platformUserId: string): Promise<BlockedPeerRow | undefined> {
    return (await this._db.get('mtproto_blocked_peer', { platformSessionId, platformUserId }))[0]
  }
}
