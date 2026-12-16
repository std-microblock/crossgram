import { randomBytes, randomInt } from 'node:crypto'
import type { Database } from '@cordisjs/plugin-database'
import { generateLoginSecret } from './auth.js'
import type { AuthSessionRow } from './models.js'
import type { IMPlatform, IMPlatformAccount, IMUser, JsonValue, PlatformSession } from './platform.js'
import { sessionFromRow } from './platform-service.js'
import { SingleFlight } from './util/async.js'

export interface ProvisionedPlatformAccount {
  auth: AuthSessionRow
  profile: IMUser
  session: PlatformSession
}

export class PlatformAccountProvisioner {
  private readonly _flight = new SingleFlight<string, ProvisionedPlatformAccount | undefined>()

  constructor(private readonly _database: Database) {}

  provision(platformId: string, platform: IMPlatform): Promise<ProvisionedPlatformAccount | undefined> {
    return this._flight.run(platformId, () => provisionPlatformAccount(this._database, platformId, platform))
  }
}

export async function provisionPlatformAccount(
  database: Database,
  platformId: string,
  platform: IMPlatform,
  account?: IMPlatformAccount,
): Promise<ProvisionedPlatformAccount | undefined> {
  if (!platform.getAccount && !account) return
  const resolved = account ?? await platform.getAccount!()
  const { user } = resolved
  const metadata = {
    ...(user.metadata ?? {}),
    firstName: user.firstName,
    ...(user.lastName ? { lastName: user.lastName } : {}),
    ...(user.username ? { username: user.username } : {}),
  }

  const existingSessions = await database.get('mtproto_platform_session', { platformId })
  const first = existingSessions[0]
  const sessionPatch = { userId: user.id, credentials: resolved.credentials ?? first?.credentials ?? {}, metadata, active: true }
  const row = first
    ? { ...first, ...sessionPatch }
    : { id: randomId(), platformId, ...sessionPatch, createdAt: new Date() }
  if (first) await database.set('mtproto_platform_session', { id: first.id }, sessionPatch)
  else await database.create('mtproto_platform_session', row)

  for (const duplicate of existingSessions.slice(1)) {
    if (duplicate.active) await database.set('mtproto_platform_session', { id: duplicate.id }, { active: false })
  }

  await database.upsert('mtproto_im_user', [{
    platformId,
    platformUserId: user.id,
    firstName: user.firstName,
    lastName: user.lastName ?? null,
    username: user.username ?? null,
    avatar: (user.avatar ?? null) as unknown as JsonValue | null,
    metadata: user.metadata ?? {},
    updatedAt: new Date(),
  }], ['platformId', 'platformUserId'])

  const existingAuth = await database.get('mtproto_auth_session', { platformId })
  const existing = existingAuth.find((item) => item.platformSessionId === row.id) ?? existingAuth[0]
  const requestedPhone = resolved.virtualPhone
  const virtualPhone = requestedPhone
    ?? (existing?.virtualPhone.startsWith('888') ? existing.virtualPhone : await allocateVirtualPhone(database))
  if (requestedPhone) await ensureVirtualPhoneAvailable(database, virtualPhone, existing?.id)
  const totpSecret = existing?.totpSecret || generateLoginSecret()
  const auth: AuthSessionRow = existing
    ? { ...existing, platformSessionId: row.id, totpSecret, virtualPhone }
    : { id: randomId(), virtualPhone, totpSecret, platformId, platformSessionId: row.id }
  if (existing) await database.set('mtproto_auth_session', { id: existing.id }, { platformSessionId: row.id, totpSecret, virtualPhone })
  else await database.create('mtproto_auth_session', auth)

  return { auth, profile: user, session: sessionFromRow(row, auth.virtualPhone) }
}

async function allocateVirtualPhone(database: Database): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const virtualPhone = `888${String(randomInt(0, 1_000_000)).padStart(6, '0')}${String(randomInt(0, 1_000_000)).padStart(6, '0')}`
    if (!(await database.get('mtproto_auth_session', { virtualPhone })).length) return virtualPhone
  }
  throw new Error('failed to allocate a unique virtual phone')
}

async function ensureVirtualPhoneAvailable(database: Database, virtualPhone: string, authId?: string): Promise<void> {
  if ((await database.get('mtproto_auth_session', { virtualPhone })).some((auth) => auth.id !== authId)) {
    throw new Error(`virtual phone ${virtualPhone} is already assigned to another auth session`)
  }
}

const randomId = () => randomBytes(16).toString('hex')
