import type {} from '@cordisjs/plugin-loader'
import { Service, type Context } from 'cordis'
import type { PlatformSessionRow } from './models.js'
import type { IMConversation, IMEvent, IMMessage, IMPlatform, PlatformSession, Unsubscribe } from './platform.js'
import type {
  CommittedPlatformEvent, PlatformEventDeliveryOptions, PlatformEventPublishResult,
} from './platform-subscriptions.js'
import { DEFAULT_SYNC_CONFIG, normalizeSyncConfig, type SyncConfig } from './sync-policy.js'

export interface RegisterPlatformOptions {
  sync?: Partial<SyncConfig>
}

export type PlatformLookup = Pick<IMPlatformService, 'get' | 'require'>
export type PlatformRegistryEvent = 'register' | 'unregister'
export type RecalledMessageMode = 'hide' | 'show'
export type PlatformSessionEvent = 'activate' | 'deactivate'

export interface ActivePlatformSession {
  registrationId: string
  platform: IMPlatform
  session: PlatformSession
}

type PlatformEventIngress = (
  session: PlatformSession,
  event: IMEvent,
  options?: PlatformEventDeliveryOptions,
) => Promise<PlatformEventPublishResult>

export function resolvePlatformPluginId(ctx: Context, fallback?: string): string {
  const entryId = ctx.fiber.entry?.options?.id
  if (typeof entryId === 'string' && entryId) return entryId
  if (fallback) return fallback
  throw new Error('IM platform must be loaded from a named Cordis config entry')
}

export function sessionFromRow(row: PlatformSessionRow, virtualPhone?: string): PlatformSession {
  return {
    platformSessionId: row.id,
    platformId: row.platformId,
    userId: row.userId,
    credentials: row.credentials,
    metadata: row.metadata,
    virtualPhone,
  }
}

export class IMPlatformService extends Service {
  private readonly _platforms = new Map<string, IMPlatform>()
  private readonly _syncConfigs = new Map<string, Readonly<SyncConfig>>()
  private readonly _reserved = new Set<string>()
  private readonly _stopping = new Map<string, Promise<void>>()
  private readonly _activeSessions = new Map<string, ActivePlatformSession>()
  private _stopPlatform?: (platformId: string) => Promise<void>

  constructor(ctx: Context, private _ingest?: PlatformEventIngress) {
    super(ctx, 'imPlatform')
  }

  get(id: string): IMPlatform | undefined {
    return this._platforms.get(id)
  }

  require(id: string): IMPlatform {
    const platform = this._platforms.get(id)
    if (!platform) throw new Error(`IM platform is not registered: ${id}`)
    return platform
  }

  syncConfigFor(id: string): Readonly<SyncConfig> {
    return this._syncConfigs.get(id) ?? DEFAULT_SYNC_CONFIG
  }

  get ids(): string[] {
    return [...this._platforms.keys()]
  }

  get entries(): Array<[string, IMPlatform]> {
    return [...this._platforms.entries()]
  }

  get sessions(): ActivePlatformSession[] {
    return [...this._activeSessions.values()]
  }

  findSession(platformSessionId: string): ActivePlatformSession | undefined {
    for (const binding of this._activeSessions.values()) {
      if (binding.session.platformSessionId === platformSessionId) return binding
    }
  }

  async isPersistedSessionActive(platformSessionId: string): Promise<boolean> {
    return (await this.ctx.database.get('mtproto_platform_session', { id: platformSessionId, active: true })).length > 0
  }

  async listPersistedSessions(): Promise<PlatformSession[]> {
    const [rows, auths] = await Promise.all([
      this.ctx.database.get('mtproto_platform_session', { active: true }),
      this.ctx.database.get('mtproto_auth_session', {}),
    ])
    const phones = new Map(auths.map((auth) => [`${auth.platformId}\0${auth.platformSessionId}`, auth.virtualPhone]))
    return rows.map((row) => sessionFromRow(row, phones.get(`${row.platformId}\0${row.id}`)))
  }

  setIngress(ingest: PlatformEventIngress): void {
    this._ingest = ingest
  }

  setStopPlatform(fn: (platformId: string) => Promise<void>): void {
    this._stopPlatform = fn
  }

  ingestLocalEvent(
    session: PlatformSession,
    event: IMEvent,
    options?: PlatformEventDeliveryOptions,
  ): Promise<PlatformEventPublishResult> {
    if (!this._ingest) return Promise.reject(new Error('platform event ingress is not attached'))
    return this._ingest(session, event, options)
  }

  ingestLocalMessage(
    session: PlatformSession,
    conversation: IMConversation,
    message: IMMessage,
  ): Promise<PlatformEventPublishResult> {
    return this.ingestLocalEvent(session, { type: 'message', conversation, message })
  }

  activateSession(registrationId: string, platform: IMPlatform, session: PlatformSession): void {
    const current = this._activeSessions.get(registrationId)
    if (current?.platform === platform && current.session === session) return
    if (current && (current.platform !== platform || current.session.platformSessionId !== session.platformSessionId)) {
      this.ctx.emit('im-platform/session', 'deactivate', current)
    }
    const binding = { registrationId, platform, session }
    this._activeSessions.set(registrationId, binding)
    this.ctx.emit('im-platform/session', 'activate', binding)
  }

  deactivateSession(registrationId: string, platform?: IMPlatform): void {
    const binding = this._activeSessions.get(registrationId)
    if (!binding || (platform && binding.platform !== platform)) return
    this._activeSessions.delete(registrationId)
    this.ctx.emit('im-platform/session', 'deactivate', binding)
  }

  emitCommittedEvent(session: PlatformSession, event: CommittedPlatformEvent): void {
    this.ctx.emit('im-platform/event-committed', session, event)
  }

  register(
    platform: IMPlatform,
    registrationId = resolvePlatformPluginId(this.ctx),
    options?: RegisterPlatformOptions,
  ): Unsubscribe {
    const ctx = this.ctx
    const syncConfig = Object.freeze(normalizeSyncConfig(options?.sync))
    return ctx.effect(() => {
      if (this._platforms.has(registrationId) || this._reserved.has(registrationId)) {
        throw new Error(`duplicate IM platform ID: ${registrationId}`)
      }
      let disposed = false
      let registered = false
      const activate = () => {
        if (disposed) return
        this._reserved.delete(registrationId)
        this._platforms.set(registrationId, platform)
        this._syncConfigs.set(registrationId, syncConfig)
        registered = true
        ctx.emit('im-platform/change', 'register', registrationId, platform)
      }
      const pendingStop = this._stopping.get(registrationId)
      if (pendingStop) {
        this._reserved.add(registrationId)
        void pendingStop.then(activate)
      } else {
        activate()
      }
      return () => {
        disposed = true
        this._reserved.delete(registrationId)
        if (!registered) return
        registered = false
        if (this._platforms.get(registrationId) === platform) {
          this._platforms.delete(registrationId)
          this._syncConfigs.delete(registrationId)
        }
        ctx.emit('im-platform/change', 'unregister', registrationId, platform)
        return this._stop(registrationId)
      }
    }, `imPlatform.register(${registrationId})`)
  }

  private _stop(platformId: string): Promise<void> | undefined {
    const stop = this._stopPlatform
    if (!stop) return
    const prev = this._stopping.get(platformId)
    const invoke = () => {
      try { return Promise.resolve(stop(platformId)) } catch (error) { return Promise.reject(error) }
    }
    const task = prev ? prev.then(invoke) : invoke()
    const clear = () => { if (this._stopping.get(platformId) === settled) this._stopping.delete(platformId) }
    const settled = task.then(clear, clear)
    this._stopping.set(platformId, settled)
    return task
  }
}
