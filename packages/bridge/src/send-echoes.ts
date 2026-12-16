import type { IMMessage, PlatformSession } from './platform.js'

export class SendEchoes {
  private readonly _bySession = new Map<string, Map<string, string>>()
  bind(platformSessionId: string, messageIds: readonly string[], authKeyId?: string): void {
    if (!authKeyId || !messageIds.length) return
    let bound = this._bySession.get(platformSessionId)
    if (!bound) this._bySession.set(platformSessionId, bound = new Map())
    for (const id of messageIds) bound.set(id, authKeyId)
  }
  release(platformSessionId: string, messageIds: readonly string[]): void {
    const bound = this._bySession.get(platformSessionId)
    if (!bound) return
    for (const id of messageIds) bound.delete(id)
    if (!bound.size) this._bySession.delete(platformSessionId)
  }
  excludeFor(session: PlatformSession, message: IMMessage): string | undefined {
    const bound = this._bySession.get(session.platformSessionId)
    if (!bound) return
    for (const id of [message.id, ...(message.sourceIds ?? [])]) if (bound.has(id)) return bound.get(id)
  }
}
