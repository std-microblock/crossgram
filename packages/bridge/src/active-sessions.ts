import { isIP } from 'node:net'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import { RpcError, authKeyIdHex, type RpcHandler, type ServerRpcContext } from '@mtproto-relay/mtproto'
import Long from 'long'
import type { ClientAuthorizationRow } from './models.js'
import { requireAuthKey } from './session-service.js'
import { KeyedQueue, boolTl, mapConcurrent } from './util/async.js'
import { hexToBytes } from './util/bytes.js'
import { isPrivateAddress } from './util/net.js'

const DEFAULT_TTL_DAYS = 180
const OFFICIAL_API_IDS = new Set([1, 5, 6, 7, 24, 1026, 1083, 2040, 2458, 2496, 2521, 2834, 10840, 16352, 21724])
const AUTH_KEY_CHECK_CONCURRENCY = 16

export interface ActiveSessionIdentity {
  platformSessionId: string
}

export type RevokeAuthKey = (authKeyId: Uint8Array) => Promise<unknown>
export type BeginAuthKeyRevocation = (
  authKeyId: Uint8Array,
  originConnection?: ServerRpcContext['connection'],
) => Promise<void>
export type FinishAuthKeyRevocation = (authKeyId: Uint8Array) => Promise<unknown>
export type IsAuthKeyRegistered = (authKeyId: Uint8Array) => Promise<boolean>

export interface ActiveSessionRpcRegistrar {
  register(method: string, handler: RpcHandler): unknown
}

export type ResolveActiveSessionIdentity = (rpc: ServerRpcContext) => Promise<ActiveSessionIdentity>

export interface AuthorizationReservation {
  wait(): Promise<void>
  release(): void
}

export type ReserveAuthorization = (authKeyId: string, terminal?: boolean) => AuthorizationReservation

/** Serialize authorization transitions and fence a logged-out key until revocation completes. */
export function createAuthorizationReservationQueue(): ReserveAuthorization {
  const queue = new KeyedQueue()
  const terminalKeys = new Set<string>()
  return (authKeyId, terminal = false) => {
    if (terminalKeys.has(authKeyId)) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
    if (terminal) terminalKeys.add(authKeyId)
    let enter!: () => void
    let leave!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const done = new Promise<void>((resolve) => { leave = resolve })
    void queue.run(authKeyId, () => {
      enter()
      return done
    })
    let released = false
    return {
      wait: () => entered,
      release: () => {
        if (released) return
        released = true
        if (terminal) terminalKeys.delete(authKeyId)
        leave()
      },
    }
  }
}

export function registerActiveSessionRpc(
  rpc: ActiveSessionRpcRegistrar,
  sessions: ActiveSessionStore,
  resolveIdentity: ResolveActiveSessionIdentity,
  reserveAuthorization: ReserveAuthorization,
): void {
  rpc.register('account.getAuthorizations', async (context) =>
    sessions.list(context, await resolveIdentity(context)))
  rpc.register('auth.logOut', async (context) => {
    const authKey = requireAuthKey(context)
    if (!context.afterResponseSettled) throw new RpcError(500, 'INTERNAL')
    const reservation = reserveAuthorization(authKeyIdHex(authKey), true)
    try {
      await reservation.wait()
      await sessions.beginLogout(context)
    } catch (error) {
      reservation.release()
      throw error
    }
    context.afterResponseSettled(async () => {
      try {
        const errors = await sessions.logout(context)
        try {
          await sessions.finishLogout(context)
        } catch (error) {
          errors.push(error)
        }
        if (errors.length) throw new AggregateError(errors, 'logout cleanup failed')
      } finally {
        reservation.release()
      }
    })
    return context.apiLayer !== null && context.apiLayer < 135 ? boolTl() : { _: 'auth.loggedOut' }
  })
  rpc.register('account.resetAuthorization', async (context, request) => boolTl(await sessions.reset(
    context, await resolveIdentity(context), (request as tl.account.RawResetAuthorizationRequest).hash,
  )))
  rpc.register('auth.resetAuthorizations', async (context) => {
    await sessions.resetOthers(context, await resolveIdentity(context))
    return boolTl()
  })
  rpc.register('account.setAuthorizationTTL', async (context, request) => {
    await sessions.setTtl(
      await resolveIdentity(context),
      (request as tl.account.RawSetAuthorizationTTLRequest).authorizationTtlDays,
    )
    return boolTl()
  })
  rpc.register('account.changeAuthorizationSettings', async (context, request) => boolTl(await sessions.changeSettings(
    context, await resolveIdentity(context), request as tl.account.RawChangeAuthorizationSettingsRequest,
  )))
}

const alwaysRegistered: IsAuthKeyRegistered = async () => true
const noopBeginRevocation: BeginAuthKeyRevocation = async () => {}

/** Durable implementation of Telegram's Settings > Active Sessions RPCs. */
export class ActiveSessionStore {
  private readonly _touchQueue = new KeyedQueue()

  constructor(
    private readonly _database: Database,
    private readonly _revokeAuthKey: RevokeAuthKey,
    private readonly _now: () => number = Date.now,
    private readonly _isAuthKeyRegistered: IsAuthKeyRegistered = alwaysRegistered,
    private readonly _beginAuthKeyRevocation: BeginAuthKeyRevocation = noopBeginRevocation,
    private readonly _finishAuthKeyRevocation: FinishAuthKeyRevocation = _revokeAuthKey,
    private readonly _onError?: (error: unknown, authKeyId: string) => void,
  ) {}

  private _removeRows(authKeyId: string): Promise<PromiseSettledResult<unknown>[]> {
    return Promise.allSettled([
      this._database.remove('mtproto_auth_binding', { authKeyId }),
      this._database.remove('mtproto_client_authorization', { authKeyId }),
    ])
  }

  private async _revokeStored(authKeyId: string): Promise<void> {
    await this._database.remove('mtproto_auth_binding', { authKeyId })
    await this._database.remove('mtproto_client_authorization', { authKeyId })
    await this._revokeAuthKey(hexToBytes(authKeyId))
  }

  async touch(rpc: ServerRpcContext, identity: ActiveSessionIdentity): Promise<void> {
    const authKey = new Uint8Array(requireAuthKey(rpc))
    const authKeyId = authKeyIdHex(authKey)
    await this._touchQueue.run(authKeyId, async () => {
      if (!await this._isAuthKeyRegistered(authKey)) return
      const [binding] = await this._database.get('mtproto_auth_binding', {
        authKeyId, platformSessionId: identity.platformSessionId,
      })
      if (!binding) return
      const [stored] = await this._database.get('mtproto_client_authorization', { authKeyId })
      const now = Math.floor((rpc.lastActiveAt ?? this._now()) / 1000)
      const created = Math.floor((rpc.connectedAt ?? rpc.lastActiveAt ?? this._now()) / 1000)
      const client = rpc.clientInfo
      const ip = rpc.connection.remoteAddress?.replace(/^::ffff:/, '') ?? ''
      await this._database.upsert('mtproto_client_authorization', [{
        authKeyId,
        platformSessionId: identity.platformSessionId,
        apiId: client?.apiId ?? stored?.apiId ?? 0,
        deviceModel: client?.deviceModel || stored?.deviceModel || 'Unknown device',
        platform: client ? platformName(client.langPack, client.systemVersion) : stored?.platform || 'Unknown',
        systemVersion: client?.systemVersion || stored?.systemVersion || 'Unknown',
        appName: client ? applicationName(client.langPack) : stored?.appName || 'Telegram',
        appVersion: client?.appVersion || stored?.appVersion || '',
        dateCreated: stored?.dateCreated ?? created,
        dateActive: Math.max(stored?.dateActive ?? 0, now),
        ip: ip || stored?.ip || '0.0.0.0',
        country: locationName(ip || stored?.ip),
        region: stored?.region ?? '',
        encryptedRequestsDisabled: stored?.encryptedRequestsDisabled ?? false,
        callRequestsDisabled: stored?.callRequestsDisabled ?? false,
        unconfirmed: stored?.unconfirmed ?? false,
      }], ['authKeyId'])
    })
  }

  async list(rpc: ServerRpcContext, identity: ActiveSessionIdentity): Promise<tl.account.RawAuthorizations> {
    const currentAuthKeyId = authKeyIdHex(requireAuthKey(rpc))
    await this.touch(rpc, identity)
    const { platformSessionId } = identity
    const [bindings, rows, [settings]] = await Promise.all([
      this._database.get('mtproto_auth_binding', { platformSessionId }),
      this._database.get('mtproto_client_authorization', { platformSessionId }),
      this._database.get('mtproto_authorization_settings', { platformSessionId }),
    ])
    const revoked = new Set<string>()
    const authKeyIds = [...new Set([...bindings.map(b => b.authKeyId), ...rows.map(r => r.authKeyId)])]
    await mapConcurrent(authKeyIds, AUTH_KEY_CHECK_CONCURRENCY, async (authKeyId) => {
      try {
        if (await this._isAuthKeyRegistered(hexToBytes(authKeyId))) return
      } catch (error) {
        // Skip opportunistic cleanup on transient auth-key lookup failures.
        this._onError?.(error, authKeyId)
        return
      }
      revoked.add(authKeyId)
      void this._removeRows(authKeyId)
    })
    const rowByAuthKey = new Map(rows.filter(r => !revoked.has(r.authKeyId)).map(r => [r.authKeyId, r]))
    const authorizations = bindings
      .filter(b => !revoked.has(b.authKeyId))
      .map(b => rowByAuthKey.get(b.authKeyId))
      .filter((row): row is ClientAuthorizationRow => Boolean(row))
      .sort((a, b) => a.authKeyId === currentAuthKeyId ? -1 : b.authKeyId === currentAuthKeyId ? 1 : b.dateActive - a.dateActive)
      .map(row => makeAuthorization(row, row.authKeyId === currentAuthKeyId))
    return {
      _: 'account.authorizations',
      authorizationTtlDays: settings?.ttlDays ?? DEFAULT_TTL_DAYS,
      authorizations,
    }
  }

  async reset(rpc: ServerRpcContext, identity: ActiveSessionIdentity, hash: Long): Promise<boolean> {
    const currentAuthKeyId = authKeyIdHex(requireAuthKey(rpc))
    const targetAuthKeyId = authKeyHexFromHash(hash)
    if (!targetAuthKeyId || targetAuthKeyId === currentAuthKeyId) return false
    const [binding] = await this._database.get('mtproto_auth_binding', {
      authKeyId: targetAuthKeyId, platformSessionId: identity.platformSessionId,
    })
    if (!binding) return false
    await this._revokeStored(targetAuthKeyId)
    return true
  }

  async resetOthers(rpc: ServerRpcContext, identity: ActiveSessionIdentity): Promise<void> {
    const currentAuthKeyId = authKeyIdHex(requireAuthKey(rpc))
    const bindings = await this._database.get('mtproto_auth_binding', {
      platformSessionId: identity.platformSessionId,
    })
    for (const binding of bindings) {
      if (binding.authKeyId !== currentAuthKeyId) await this._revokeStored(binding.authKeyId)
    }
  }

  async beginLogout(rpc: ServerRpcContext): Promise<void> {
    await this._beginAuthKeyRevocation(new Uint8Array(requireAuthKey(rpc)), rpc.connection)
  }

  async logout(rpc: ServerRpcContext): Promise<unknown[]> {
    const authKeyId = authKeyIdHex(requireAuthKey(rpc))
    return this._touchQueue.run(authKeyId, async () => {
      rpc.setPlatformData(null)
      return (await this._removeRows(authKeyId))
        .flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    })
  }

  async finishLogout(rpc: ServerRpcContext): Promise<void> {
    await this._finishAuthKeyRevocation(new Uint8Array(requireAuthKey(rpc)))
  }

  async setTtl(identity: ActiveSessionIdentity, ttlDays: number): Promise<void> {
    if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 365) {
      throw new RpcError(400, 'AUTHORIZATION_TTL_INVALID')
    }
    await this._database.upsert('mtproto_authorization_settings', [{
      platformSessionId: identity.platformSessionId, ttlDays,
    }])
  }

  async changeSettings(
    rpc: ServerRpcContext,
    identity: ActiveSessionIdentity,
    request: tl.account.RawChangeAuthorizationSettingsRequest,
  ): Promise<boolean> {
    const authKey = requireAuthKey(rpc)
    const targetAuthKeyId = request.hash.isZero() ? authKeyIdHex(authKey) : authKeyHexFromHash(request.hash)
    if (!targetAuthKeyId) return false
    const [[binding], [stored]] = await Promise.all([
      this._database.get('mtproto_auth_binding', {
        authKeyId: targetAuthKeyId, platformSessionId: identity.platformSessionId,
      }),
      this._database.get('mtproto_client_authorization', { authKeyId: targetAuthKeyId }),
    ])
    if (!binding || !stored) return false
    await this._database.set('mtproto_client_authorization', { authKeyId: targetAuthKeyId }, {
      ...(request.encryptedRequestsDisabled !== undefined ? { encryptedRequestsDisabled: request.encryptedRequestsDisabled } : {}),
      ...(request.callRequestsDisabled !== undefined ? { callRequestsDisabled: request.callRequestsDisabled } : {}),
      ...(request.confirmed ? { unconfirmed: false } : {}),
    })
    return true
  }
}

export function authorizationHash(authKeyId: Uint8Array): Long {
  return Long.fromBytesLE([...authKeyId], false)
}

export function authKeyHexFromHash(hash: Long): string | undefined {
  if (hash.isZero()) return
  return Buffer.from(hash.toBytesLE()).toString('hex')
}

function makeAuthorization(row: ClientAuthorizationRow, current: boolean): tl.RawAuthorization {
  return {
    _: 'authorization',
    ...(current ? { current: true } : {}),
    ...(OFFICIAL_API_IDS.has(row.apiId) ? { officialApp: true } : {}),
    ...(row.encryptedRequestsDisabled ? { encryptedRequestsDisabled: true } : {}),
    ...(row.callRequestsDisabled ? { callRequestsDisabled: true } : {}),
    ...(row.unconfirmed ? { unconfirmed: true } : {}),
    hash: current ? Long.ZERO : authorizationHash(hexToBytes(row.authKeyId)),
    deviceModel: row.deviceModel,
    platform: row.platform,
    systemVersion: row.systemVersion,
    apiId: row.apiId,
    appName: row.appName,
    appVersion: row.appVersion,
    dateCreated: row.dateCreated,
    dateActive: row.dateActive,
    ip: row.ip,
    country: row.country,
    region: row.region,
  }
}

function locationName(address?: string): string {
  if (!address || address === '0.0.0.0' || !isIP(address)) return 'Unknown'
  return isPrivateAddress(address) ? 'Local network' : 'Unknown'
}

const APP_NAMES: ReadonlyArray<readonly [string, string]> = [
  ['tdesktop', 'Telegram Desktop'],
  ['android', 'Telegram for Android'],
  ['ios', 'Telegram for iOS'],
  ['macos', 'Telegram for macOS'],
]

function applicationName(langPack: string): string {
  const normalized = langPack.toLowerCase()
  return APP_NAMES.find(([key]) => normalized.includes(key))?.[1] ?? 'Telegram'
}

function platformName(langPack: string, systemVersion: string): string {
  const normalized = langPack.toLowerCase()
  if (normalized.includes('android')) return 'Android'
  if (normalized.includes('ios')) return 'iOS'
  if (normalized.includes('macos')) return 'macOS'
  if (normalized.includes('tdesktop')) {
    const system = systemVersion.toLowerCase()
    return system.includes('windows') ? 'Windows' : system.includes('mac') ? 'macOS' : 'Linux'
  }
  return langPack || 'Unknown'
}
