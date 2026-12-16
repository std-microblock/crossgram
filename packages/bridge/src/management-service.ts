import { Service, type Context } from 'cordis'
import type { CrossGramServerConfig, PlatformAccountView, StickerDashboardAccount, StickerDashboardPack } from './dashboard-types.js'
import type { ClientAuthorizationRow } from './models.js'
import type { PlatformSession } from './platform.js'

export type BridgeManagementClientAuthorization = ClientAuthorizationRow
export type BridgeManagementErrorCode =
  | 'AUTH_TOKEN_INVALID' | 'PLATFORM_ACCOUNT_UNAVAILABLE'
  | 'STICKER_PACK_NOT_FOUND' | 'STICKER_ACCOUNT_NOT_FOUND' | 'STICKER_ASSIGNMENT_AUTOMATIC'

export interface BridgeManagementRuntimeStatus {
  generatedAt: number
  uptimeSeconds: number
  memory: { rssBytes: number, heapUsedBytes: number, heapTotalBytes: number, externalBytes: number }
  mtproto: { host: string, port: number, activeConnections: number, authorizedConnections: number }
  platforms: { registered: string[], activeSessions: number }
  storage: { platformSessions: number, activePlatformSessions: number, identities: number, authBindings: number, clientAuthorizations: number }
}

export interface BridgeManagementIdentity {
  platformId: string, platformSessionId: string, userId: string, active: boolean, createdAt: number
  virtualPhone?: string, loginCode?: string, loginCodeValidUntil?: number
  authBindingCount: number, clientAuthorizationCount: number
}

export interface BridgeManagementStickerSnapshot {
  accounts: StickerDashboardAccount[], packs: StickerDashboardPack[], updatedAt: number
}

export class BridgeManagementError extends Error {
  constructor(readonly code: BridgeManagementErrorCode, message: string = code) { super(message); this.name = 'BridgeManagementError' }
}

export interface BridgeManagementSource {
  serverConfig(): CrossGramServerConfig
  accounts(now?: number): PlatformAccountView[]
  registeredPlatformIds(): string[]
  activeSessions(): PlatformSession[]
  refresh(): Promise<void>
  approveLoginToken(platformId: string, token: string): void
  stickers(): BridgeManagementStickerSnapshot
  refreshStickers(): Promise<void>
  setStickerPackAssigned(platformSessionId: string, providerId: string, packId: string, assigned: boolean): Promise<void>
}

export class BridgeManagementService extends Service {
  constructor(ctx: Context, private readonly _source: BridgeManagementSource) { super(ctx, 'bridgeManagement') }
  async status(): Promise<BridgeManagementRuntimeStatus> {
    const db = this.ctx.database
    const [platformSessions, identities, bindings, clients] = await Promise.all([
      db.get('mtproto_platform_session', {}), db.get('mtproto_auth_session', {}),
      db.get('mtproto_auth_binding', {}), db.get('mtproto_client_authorization', {}),
    ])
    const { rss, heapUsed, heapTotal, external } = process.memoryUsage()
    const { config, port, activeConnectionCount, authorizedConnectionCount } = this.ctx.mtproto
    return {
      generatedAt: Date.now(),
      uptimeSeconds: Math.floor(process.uptime()),
      memory: { rssBytes: rss, heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, externalBytes: external },
      mtproto: { host: config.host ?? '127.0.0.1', port, activeConnections: activeConnectionCount, authorizedConnections: authorizedConnectionCount },
      platforms: { registered: this._source.registeredPlatformIds().sort(), activeSessions: this._source.activeSessions().length },
      storage: {
        platformSessions: platformSessions.length, activePlatformSessions: platformSessions.filter((r) => r.active).length,
        identities: identities.length, authBindings: bindings.length, clientAuthorizations: clients.length,
      },
    }
  }
  serverConfig(): CrossGramServerConfig { return this._source.serverConfig() }
  accounts(platformSessionId?: string): PlatformAccountView[] {
    const accounts = this._source.accounts()
    if (!platformSessionId) return accounts
    const session = this._source.activeSessions().find((item) => item.platformSessionId === platformSessionId)
    return session ? accounts.filter((account) => account.platformId === session.platformId) : []
  }
  async identities(platformSessionId?: string): Promise<BridgeManagementIdentity[]> {
    const db = this.ctx.database
    const related = platformSessionId ? { platformSessionId } : {}
    const [sessions, identities, bindings, clients] = await Promise.all([
      db.get('mtproto_platform_session', platformSessionId ? { id: platformSessionId } : {}),
      db.get('mtproto_auth_session', related), db.get('mtproto_auth_binding', related), db.get('mtproto_client_authorization', related),
    ])
    const identityBySession = new Map(identities.map((item) => [item.platformSessionId, item]))
    const activeByPlatform = new Map(this._source.activeSessions().map((item) => [item.platformId, item.platformSessionId]))
    const accountBySession = new Map(this._source.accounts().flatMap((a) => {
      const id = activeByPlatform.get(a.platformId)
      return id ? [[id, a] as const] : []
    }))
    return sessions.map((s): BridgeManagementIdentity => {
      const identity = identityBySession.get(s.id)
      const account = accountBySession.get(s.id)
      return {
        platformId: s.platformId, platformSessionId: s.id, userId: s.userId, active: s.active, createdAt: s.createdAt.getTime(),
        virtualPhone: identity ? `+${identity.virtualPhone}` : undefined,
        loginCode: account?.loginCode, loginCodeValidUntil: account?.validUntil,
        authBindingCount: bindings.filter((b) => b.platformSessionId === s.id).length,
        clientAuthorizationCount: clients.filter((c) => c.platformSessionId === s.id).length,
      }
    }).sort((a, b) => a.platformId.localeCompare(b.platformId) || a.platformSessionId.localeCompare(b.platformSessionId))
  }
  async clientAuthorizations(platformSessionId?: string): Promise<BridgeManagementClientAuthorization[]> {
    const rows = await this.ctx.database.get('mtproto_client_authorization', platformSessionId ? { platformSessionId } : {})
    return rows.sort((a, b) => b.dateActive - a.dateActive || a.authKeyId.localeCompare(b.authKeyId))
  }
  refresh(): Promise<void> { return this._source.refresh() }
  approveLoginToken(platformId: string, token: string): void { this._source.approveLoginToken(platformId, token) }
  stickers(platformSessionId?: string): BridgeManagementStickerSnapshot {
    const snapshot = this._source.stickers()
    if (!platformSessionId) return snapshot
    const accounts = snapshot.accounts.filter((a) => a.platformSessionId === platformSessionId)
    const ids = new Set(accounts.map((a) => a.platformSessionId))
    return { accounts, updatedAt: snapshot.updatedAt, packs: snapshot.packs.map((p) => ({ ...p, assignments: p.assignments.filter((a) => ids.has(a.platformSessionId)) })) }
  }
  refreshStickers(): Promise<void> { return this._source.refreshStickers() }
  setStickerPackAssigned(platformSessionId: string, providerId: string, packId: string, assigned: boolean): Promise<void> {
    return this._source.setStickerPackAssigned(platformSessionId, providerId, packId, assigned)
  }
}
