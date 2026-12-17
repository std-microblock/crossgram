import { createHash, createHmac, pbkdf2 as nodePbkdf2, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import { bigint, u8 } from '@fuman/utils'
import { RpcError, authKeyIdHex, type ServerRpcContext } from '@mtproto-relay/mtproto'
import Long from 'long'
import type { ReserveAuthorization } from './active-sessions.js'
import type { MessageStore } from './message-store.js'
import type { PlatformLookup } from './platform-service.js'
import {
  ensureSelfUser, finalizeAuthorizedSession, requireAuthKey,
  type BridgeSessionIdentity, type BridgeSessionResolver,
} from './session-service.js'
import { makeUser } from './synthetic.js'
import { bytesToHex, hexToBytes } from './util/bytes.js'

export const LOGIN_CODE_PERIOD_SECONDS = 30
export const LOGIN_CODE_DIGITS = 6

export interface LoginCodeState {
  code: string
  period: number
  validUntil: number
  remainingSeconds: number
}

/** Generate a process-independent secret suitable for RFC 6238 TOTP. */
export function generateLoginSecret(): string {
  return randomBytes(20).toString('hex')
}

/** Return the six-digit RFC 6238 code for a hexadecimal secret. */
export function generateLoginCode(secret: string, now = Date.now()): string {
  const counter = Math.floor(now / 1000 / LOGIN_CODE_PERIOD_SECONDS)
  const input = Buffer.alloc(8)
  input.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac('sha1', Buffer.from(secret, 'hex')).update(input).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24)
    | (digest[offset + 1] << 16)
    | (digest[offset + 2] << 8)
    | digest[offset + 3]
  return String(binary % 10 ** LOGIN_CODE_DIGITS).padStart(LOGIN_CODE_DIGITS, '0')
}

/** Verify only the currently displayed period, matching the Cordis countdown. */
export function verifyLoginCode(secret: string, candidate: string, now = Date.now()): boolean {
  if (!/^\d{6}$/.test(candidate)) return false
  return timingSafeEqual(Buffer.from(generateLoginCode(secret, now)), Buffer.from(candidate))
}

export function getLoginCodeState(secret: string, now = Date.now()): LoginCodeState {
  const period = Math.floor(now / 1000 / LOGIN_CODE_PERIOD_SECONDS)
  const validUntil = (period + 1) * LOGIN_CODE_PERIOD_SECONDS * 1000
  return {
    code: generateLoginCode(secret, now),
    period,
    validUntil,
    remainingSeconds: Math.max(1, Math.ceil((validUntil - now) / 1000)),
  }
}

/** Telegram 2048 位 SRP 安全素数（与 MTProto DH 交换相同）。 */
// eslint-disable-next-line style/max-len
export const SRP_PRIME_HEX = 'C71CAEB9C6B1C9048E6C522F70F13F73980D40238E3E21C14934D037563D930F48198A0AA7C14058229493D22530F4DBFA336F6E0AC925139543AED44CCE7C3720FD51F69458705AC68CD4FE6B6B13ABDC9746512969328454F18FAF8C595F642477FE96BB2A941D5BCD1D4AC8CC49880708FA9B378E3C4F3A9060BEE67CF9A4A4A695811051907E162753B56B0F6B410DBA74D8A84B2A14B3144E0EF1284754FD17ED950D5965B4B9DD46582DB1178D169C6BC465B0D6FF9CA3928FEF5B9AE4E418FC15E83EBEA0F87FA9FF5EED70050DED2849F47BF959D956850CE929851F0D8115F635B105EE2E4E15D04B2454BF6F4FADF034B10403119CD8E3B92FCC5B'

const SRP_PRIME = BigInt(`0x${SRP_PRIME_HEX}`)
const SRP_G = 3n
const SRP_G_BYTES = (() => {
  const bytes = u8.alloc(256)
  bytes[255] = Number(SRP_G)
  return bytes
})() // 与客户端一致：g 按 256 字节大端序编码
const SRP_P_BYTES = Buffer.from(SRP_PRIME_HEX, 'hex')
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest()
const K = BigInt(`0x${createHash('sha256').update(SRP_P_BYTES).update(SRP_G_BYTES).digest('hex')}`)
const to256 = (value: bigint): Uint8Array => bigint.toBytes(value, 256)
const fromU8 = (value: Uint8Array): bigint => bigint.fromBytes(value)

export interface SrpVerifier {
  /** g^x mod p，256 字节十六进制字符串。 */
  v: string
  salt1: string
  salt2: string
}

/** 校验 `passwordSrp` 是否包含完整验证子（Minato JSON 默认空对象 `{}` 视为未设置密码）。 */
export function isValidSrpVerifier(value: unknown): value is SrpVerifier {
  if (!value || typeof value !== 'object') return false
  const { v, salt1, salt2 } = value as Record<string, unknown>
  return typeof v === 'string' && v.length > 0
    && typeof salt1 === 'string' && salt1.length > 0
    && typeof salt2 === 'string' && salt2.length > 0
}

// 与 mtcute computePasswordHash 一致：
// SH(d, s) = SHA256(s || d || s); x = SH(PBKDF2(SH(SH(pwd, s1), s2), s1, 100k, 64), s2)
async function computePasswordHash(password: string, salt1: Uint8Array, salt2: Uint8Array): Promise<bigint> {
  const SH = (data: Uint8Array, salt: Uint8Array) => sha256(u8.concat3(salt, data, salt))
  const ph1 = SH(SH(Buffer.from(password, 'utf8'), salt1), salt2)
  const stretched = await new Promise<Buffer>((resolve, reject) => nodePbkdf2(
    ph1, salt1, 100_000, 64, 'sha512', (err, buf) => err ? reject(err) : resolve(buf),
  ))
  return fromU8(SH(stretched, salt2))
}

export async function generateSrpVerifier(password: string): Promise<SrpVerifier> {
  const salt1 = randomBytes(32)
  const salt2 = randomBytes(16)
  const x = await computePasswordHash(password, salt1, salt2)
  const v = bigint.modPowBinary(SRP_G, x, SRP_PRIME)
  return { v: bytesToHex(to256(v)), salt1: salt1.toString('hex'), salt2: salt2.toString('hex') }
}

export interface SrpChallenge {
  srpId: Long
  b: bigint
  /** 服务端公钥 `B = (k·v + g^b) mod p`。 */
  B: bigint
  verifier: SrpVerifier
}

const CHALLENGE_TTL_MS = 5 * 60_000

export class SrpChallengeStore {
  private readonly _entries = new Map<string, { challenge: SrpChallenge, expiresAt: number }>()

  constructor(private readonly _now: () => number = Date.now) {}

  begin(authKeyId: string, verifier: SrpVerifier): SrpChallenge {
    pruneExpired(this._entries, this._now())
    const b = fromU8(randomBytes(256))
    const B = (K * fromU8(Buffer.from(verifier.v, 'hex')) + bigint.modPowBinary(SRP_G, b, SRP_PRIME)) % SRP_PRIME
    const random = randomBytes(8)
    const challenge: SrpChallenge = {
      srpId: new Long(random.readInt32LE(0) | 0, random.readInt32LE(4) | 0),
      b,
      B,
      verifier,
    }
    this._entries.set(authKeyId, { challenge, expiresAt: this._now() + CHALLENGE_TTL_MS })
    return challenge
  }

  get(authKeyId: string): SrpChallenge | undefined {
    pruneExpired(this._entries, this._now())
    return this._entries.get(authKeyId)?.challenge
  }

  delete(authKeyId: string): void {
    this._entries.delete(authKeyId)
  }
}

export interface SrpCheckRequest {
  srpId: Long
  /** 客户端公钥 `A`（256 字节）。 */
  A: Uint8Array
  /** 客户端证明 `M1`（32 字节）。 */
  M1: Uint8Array
}

/**
 * 校验客户端 SRP 证明。
 * 不主动清理 challenge，由调用方在验证通过后删除，确保验证失败后客户端重试可继续复用同一个 `B`。
 */
export function verifySrpChallenge(challenge: SrpChallenge, request: SrpCheckRequest): boolean {
  if (!request.srpId.eq(challenge.srpId)) return false
  const A = fromU8(request.A)
  if (A <= 1n || A >= SRP_PRIME) return false
  const ABytes = to256(A)
  const BBytes = to256(challenge.B)
  const u = fromU8(sha256(u8.concat2(ABytes, BBytes)))
  const v = fromU8(Buffer.from(challenge.verifier.v, 'hex'))
  const S = bigint.modPowBinary(A * bigint.modPowBinary(v, u, SRP_PRIME) % SRP_PRIME, challenge.b, SRP_PRIME)
  const KSession = sha256(to256(S))
  const expected = sha256(u8.concat([
    u8.xor(sha256(SRP_P_BYTES), sha256(SRP_G_BYTES)),
    sha256(Buffer.from(challenge.verifier.salt1, 'hex')),
    sha256(Buffer.from(challenge.verifier.salt2, 'hex')),
    ABytes,
    BBytes,
    KSession,
  ]))
  return request.M1.length === expected.length && timingSafeEqual(expected, request.M1)
}

export type AuthTransferIdentity = BridgeSessionIdentity

export interface ExportedAuthTransfer {
  id: Long
  bytes: Uint8Array
}

interface AuthTransferEntry extends AuthTransferIdentity {
  bytes: Uint8Array
  targetDcId: number
  expiresAt: number
}

/** Short-lived, one-shot tickets used to authorize a second logical DC connection. */
export class AuthTransferStore {
  private readonly entries = new Map<string, AuthTransferEntry>()

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly random: (size: number) => Uint8Array = randomBytes,
  ) {}

  issue(identity: AuthTransferIdentity, targetDcId: number): ExportedAuthTransfer {
    pruneExpired(this.entries, this.now())
    let id: Long
    let key: string
    do {
      id = Long.fromBytesLE([...this.random(8)], true)
      key = id.toUnsigned().toString()
    } while (this.entries.has(key))

    const bytes = this.random(32)
    this.entries.set(key, { ...identity, bytes: bytes.slice(), targetDcId, expiresAt: this.now() + this.ttlMs })
    return { id, bytes }
  }

  take(id: Long, bytes: Uint8Array): AuthTransferIdentity | undefined {
    const key = id.toUnsigned().toString()
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return
    }
    if (entry.bytes.length !== bytes.length || !timingSafeEqual(Buffer.from(entry.bytes), Buffer.from(bytes))) return
    this.entries.delete(key)
    return { platformId: entry.platformId, platformSessionId: entry.platformSessionId }
  }
}

export type LoginTokenIdentity = BridgeSessionIdentity

export interface LoginTokenClaim {
  identity: LoginTokenIdentity
  token: string
  authKeyId: string
}

interface LoginTokenEntry {
  authKeyId: string
  expiresAt: number
  identity?: LoginTokenIdentity
  claimed?: boolean
  source?: string
}

export class LoginTokenStoreFullError extends Error {
  constructor() {
    super('login token store is full')
  }
}

export class LoginTokenSourceLimitError extends Error {
  constructor() {
    super('login token source limit reached')
  }
}

/** In-memory, single-use QR login tokens. Never persist or log these values. */
export class LoginTokenStore {
  private readonly entries = new Map<string, LoginTokenEntry>()
  private readonly tokenByAuthKey = new Map<string, string>()
  private readonly approvedByAuthKey = new Map<string, string>()
  private readonly tokensBySource = new Map<string, Set<string>>()
  private nextCleanupAt = 0

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 1_024,
    private readonly maxEntriesPerSource = 64,
  ) {}

  issue(authKeyId: Uint8Array, token: Uint8Array = randomBytes(32), source?: string): Uint8Array {
    this.cleanupIfDue()
    const authKey = bytesToHex(authKeyId)
    const previous = this.tokenByAuthKey.get(authKey)
    const previousEntry = previous ? this.get(previous) : undefined
    if (previousEntry?.identity || previousEntry?.claimed) throw new LoginTokenStoreFullError()
    const copy = new Uint8Array(token)
    const key = bytesToHex(copy)
    if (key !== previous && this.entries.has(key)) throw new LoginTokenStoreFullError()
    if (
      source
      && (this.tokensBySource.get(source)?.size ?? 0) >= this.maxEntriesPerSource
      && previousEntry?.source !== source
    ) throw new LoginTokenSourceLimitError()
    if (!previousEntry && this.entries.size >= this.maxEntries && !this.evictOldest()) {
      throw new LoginTokenStoreFullError()
    }
    if (previous) this.delete(previous)
    const expiresAt = Math.floor((this.now() + this.ttlMs) / 1_000) * 1_000
    this.entries.set(key, { authKeyId: authKey, expiresAt, source })
    this.tokenByAuthKey.set(authKey, key)
    if (source) {
      const tokens = this.tokensBySource.get(source) ?? new Set<string>()
      tokens.add(key)
      this.tokensBySource.set(source, tokens)
    }
    return copy
  }

  approve(token: Uint8Array, identity: LoginTokenIdentity): Uint8Array | undefined {
    const key = bytesToHex(token)
    const entry = this.get(key)
    if (!entry || entry.identity || entry.claimed) return
    entry.identity = identity
    this.approvedByAuthKey.set(entry.authKeyId, key)
    return hexToBytes(entry.authKeyId)
  }

  expiresAt(token: Uint8Array): number | undefined {
    return this.get(bytesToHex(token))?.expiresAt
  }

  claim(token: Uint8Array, authKeyId: Uint8Array): LoginTokenClaim | undefined {
    return this.claimEntry(bytesToHex(token), bytesToHex(authKeyId))
  }

  claimApprovedForAuthKey(authKeyId: Uint8Array): LoginTokenClaim | undefined {
    const key = bytesToHex(authKeyId)
    const token = this.approvedByAuthKey.get(key)
    return token ? this.claimEntry(token, key) : undefined
  }

  commit(claim: LoginTokenClaim): void {
    const entry = this.entries.get(claim.token)
    if (entry?.claimed && entry.authKeyId === claim.authKeyId) this.delete(claim.token)
  }

  rollback(claim: LoginTokenClaim): void {
    const entry = this.entries.get(claim.token)
    if (entry?.claimed && entry.authKeyId === claim.authKeyId) entry.claimed = false
  }

  private claimEntry(token: string, authKeyId: string): LoginTokenClaim | undefined {
    const entry = this.get(token)
    if (!entry || entry.authKeyId !== authKeyId || !entry.identity || entry.claimed) return
    entry.claimed = true
    return { token, authKeyId, identity: entry.identity }
  }

  private get(key: string): LoginTokenEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.expiresAt <= this.now()) {
      this.delete(key)
      return
    }
    return entry
  }

  private cleanupIfDue(): void {
    const now = this.now()
    if (now < this.nextCleanupAt) return
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(key)
    }
    this.nextCleanupAt = now + Math.min(this.ttlMs, 10_000)
  }

  private evictOldest(): boolean {
    for (const [token, entry] of this.entries) {
      if (!entry.identity && !entry.claimed) {
        this.delete(token)
        return true
      }
    }
    return false
  }

  private delete(token: string): void {
    const entry = this.entries.get(token)
    if (!entry) return
    this.entries.delete(token)
    if (this.tokenByAuthKey.get(entry.authKeyId) === token) this.tokenByAuthKey.delete(entry.authKeyId)
    if (this.approvedByAuthKey.get(entry.authKeyId) === token) this.approvedByAuthKey.delete(entry.authKeyId)
    if (entry.source) {
      const tokens = this.tokensBySource.get(entry.source)
      tokens?.delete(token)
      if (!tokens?.size) this.tokensBySource.delete(entry.source)
    }
  }
}

/** Parses the `token` query parameter from a Telegram login QR URL. */
export function parseTelegramLoginToken(value: string): Uint8Array | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return
  }
  if (url.protocol !== 'tg:' || url.hostname !== 'login' || (url.pathname && url.pathname !== '/')) return
  const encoded = url.searchParams.get('token')
  if (!encoded || !/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) return
  const token = new Uint8Array(Buffer.from(encoded, 'base64url'))
  const canonical = Buffer.from(token).toString('base64url')
  const paddedCanonical = canonical.padEnd(Math.ceil(canonical.length / 4) * 4, '=')
  return token.length === 32 && (encoded === canonical || encoded === paddedCanonical) ? token : undefined
}

export interface RegisterAuthRpcOptions {
  ctx: Context
  platforms: PlatformLookup
  store: MessageStore
  resolveSession: BridgeSessionResolver
  reserveAuthorization: ReserveAuthorization
  loginTokens: LoginTokenStore
}

export function registerAuthRpc(options: RegisterAuthRpcOptions): void {
  const { ctx, platforms, store, resolveSession, reserveAuthorization, loginTokens } = options
  const rpc = ctx.mtproto
  const authTransfers = new AuthTransferStore()
  const srpChallenges = new SrpChallengeStore()
  // 记录各 authKey 最近一次请求验证码对应的账号，供后续 2FA 流程（`account.getPassword` / `auth.checkPassword`）关联。
  const pendingCodeLogins = new Map<string, { authId: string, expiresAt: number }>()

  const rememberCodeLogin = (authKeyId: Uint8Array | null, authId: string): void => {
    if (!authKeyId) return
    const now = Date.now()
    pruneExpired(pendingCodeLogins, now)
    pendingCodeLogins.set(authKeyIdHex(authKeyId), { authId, expiresAt: now + 10 * 60_000 })
  }

  const codeLoginAuthId = (authKeyId: Uint8Array | null): string | undefined => {
    if (!authKeyId) return
    const key = authKeyIdHex(authKeyId)
    const entry = pendingCodeLogins.get(key)
    if (!entry) return
    if (entry.expiresAt <= Date.now()) {
      pendingCodeLogins.delete(key)
      return
    }
    return entry.authId
  }

  const withAuthorizationLock = async <T>(authKeyId: string, callback: () => Promise<T>): Promise<T> => {
    const reservation = reserveAuthorization(authKeyId)
    await reservation.wait()
    try {
      return await callback()
    } finally {
      reservation.release()
    }
  }

  const authorizePlatformSession = async (
    context: ServerRpcContext,
    identity: BridgeSessionIdentity,
  ): Promise<tl.auth.RawAuthorization> => {
    if (context.connection.closed) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
    const authKey = new Uint8Array(requireAuthKey(context))
    const authKeyId = authKeyIdHex(authKey)
    const [platformSession] = await ctx.database.get('mtproto_platform_session', {
      id: identity.platformSessionId,
      platformId: identity.platformId,
      active: true,
    })
    if (!platformSession) throw new RpcError(401, 'PLATFORM_SESSION_REVOKED')
    const [authSession] = await ctx.database.get('mtproto_auth_session', identity)
    if (!authSession) throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
    if (!platforms.get(identity.platformId)) throw new RpcError(500, 'PLATFORM_NOT_AVAILABLE')

    return withAuthorizationLock(authKeyId, async () => {
      if (context.connection.closed || !await ctx.mtproto.hasAuthKey(authKey)) {
        throw new RpcError(401, 'AUTH_KEY_UNREGISTERED')
      }
      const [binding] = await ctx.database.get('mtproto_auth_binding', { authKeyId })
      if (
        binding
        && (binding.platformId !== identity.platformId || binding.platformSessionId !== identity.platformSessionId)
      ) throw new RpcError(400, 'AUTH_KEY_ALREADY_BOUND')

      const created = !binding
      const state = created
        ? await resolveSession(context, identity, false)
        : await resolveSession(context)
      const metadata = platformSession.metadata
      const selfRow = await ensureSelfUser(store, state.session, metadata)
      if (created) {
        await finalizeAuthorizedSession(
          context,
          state,
          () => ctx.database.upsert('mtproto_auth_binding', [{ authKeyId, ...identity }]),
          resolveSession,
        )
      }
      return {
        _: 'auth.authorization',
        setupPasswordRequired: false,
        user: makeUser({
          id: selfRow.id,
          self: true,
          premium: true,
          firstName: (metadata.firstName as string) ?? 'Bridge',
          lastName: metadata.lastName as string | undefined,
          username: metadata.username as string | undefined,
          phone: authSession.virtualPhone,
        }),
      }
    })
  }

  const sendCode = async (context: ServerRpcContext, req: { phoneNumber: string }): Promise<tl.auth.RawSentCode> => {
    const [auth] = await ctx.database.get('mtproto_auth_session', { virtualPhone: normPhone(req.phoneNumber) })
    if (!auth) throw new RpcError(400, 'PHONE_NUMBER_UNOCCUPIED')
    rememberCodeLogin(context.authKeyId, auth.id)
    return {
      _: 'auth.sentCode',
      type: { _: 'auth.sentCodeTypeApp', length: LOGIN_CODE_DIGITS },
      phoneCodeHash: `hash_${auth.id}`,
    }
  }

  const completeLoginToken = async (
    context: ServerRpcContext,
    claim: LoginTokenClaim,
  ): Promise<tl.auth.RawLoginTokenSuccess> => {
    try {
      const authorization = await authorizePlatformSession(context, claim.identity)
      loginTokens.commit(claim)
      return { _: 'auth.loginTokenSuccess', authorization }
    } catch (error) {
      loginTokens.rollback(claim)
      throw error
    }
  }

  rpc.register('auth.sendCode', sendCode)
  rpc.register('auth.resendCode', sendCode)

  rpc.register('auth.signIn', async (context, req) => {
    const [auth] = await ctx.database.get('mtproto_auth_session', { virtualPhone: normPhone(req.phoneNumber) })
    if (!auth) throw new RpcError(400, 'PHONE_NUMBER_UNOCCUPIED')
    const code = req.phoneCode ?? ''
    // 输入全 0 验证码（如 `000000`）时触发两步验证密码登录（`auth.checkPassword`）。
    if (/^0+$/.test(code) && isValidSrpVerifier(auth.passwordSrp)) throw new RpcError(400, 'SESSION_PASSWORD_NEEDED')
    if (!verifyLoginCode(auth.totpSecret, code)) throw new RpcError(400, 'PHONE_CODE_INVALID')
    return authorizePlatformSession(context, {
      platformId: auth.platformId,
      platformSessionId: auth.platformSessionId,
    })
  })

  rpc.register('account.getPassword', async (context) => {
    const authKeyId = context.authKeyId ? authKeyIdHex(context.authKeyId) : undefined
    const authId = codeLoginAuthId(context.authKeyId)
    const [auth] = authId ? await ctx.database.get('mtproto_auth_session', { id: authId }) : []
    // 密码由管理后台维护，将设置新密码的算法标记为 unknown 以阻止客户端发起修改密码流程。
    const base = {
      _: 'account.password' as const,
      hasRecovery: false,
      hasSecureValues: false,
      newAlgo: { _: 'passwordKdfAlgoUnknown' as const },
      newSecureAlgo: { _: 'securePasswordKdfAlgoUnknown' as const },
      secureRandom: randomBytes(32),
    }
    if (!isValidSrpVerifier(auth?.passwordSrp) || !authKeyId) return { ...base, hasPassword: false }
    const challenge = srpChallenges.begin(authKeyId, auth.passwordSrp)
    return {
      ...base,
      hasPassword: true,
      currentAlgo: {
        _: 'passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow',
        salt1: Buffer.from(auth.passwordSrp.salt1, 'hex'),
        salt2: Buffer.from(auth.passwordSrp.salt2, 'hex'),
        g: 3,
        p: SRP_P_BYTES,
      },
      srpB: Buffer.from(to256(challenge.B)),
      srpId: challenge.srpId,
    }
  })

  rpc.register('auth.checkPassword', async (context, req) => {
    const authKeyId = context.authKeyId ? authKeyIdHex(context.authKeyId) : undefined
    const challenge = authKeyId ? srpChallenges.get(authKeyId) : undefined
    if (!challenge || !authKeyId || req.password._ !== 'inputCheckPasswordSRP') {
      throw new RpcError(400, 'PASSWORD_HASH_INVALID')
    }
    if (!verifySrpChallenge(challenge, req.password)) throw new RpcError(400, 'PASSWORD_HASH_INVALID')
    srpChallenges.delete(authKeyId)
    const authId = codeLoginAuthId(context.authKeyId)
    const [auth] = authId ? await ctx.database.get('mtproto_auth_session', { id: authId }) : []
    if (!auth) throw new RpcError(400, 'PASSWORD_HASH_INVALID')
    return authorizePlatformSession(context, {
      platformId: auth.platformId,
      platformSessionId: auth.platformSessionId,
    })
  })

  rpc.register('auth.exportAuthorization', async (context, req) => {
    if (!Number.isInteger(req.dcId) || req.dcId < 1 || req.dcId > 6) {
      throw new RpcError(400, 'DC_ID_INVALID')
    }
    const { session } = await resolveSession(context)
    return {
      _: 'auth.exportedAuthorization',
      ...authTransfers.issue({ platformId: session.platformId, platformSessionId: session.platformSessionId }, req.dcId),
    }
  })

  rpc.register('auth.importAuthorization', async (context, req) => {
    requireAuthKey(context)
    const identity = authTransfers.take(req.id, req.bytes)
    if (!identity) throw new RpcError(400, 'AUTH_BYTES_INVALID')
    return authorizePlatformSession(context, identity)
  })

  // 扫码登录 token 绑定到发起请求的永久 authKey；管理端确认后，客户端轮询即收到登录成功结果。
  rpc.register('auth.exportLoginToken', async (context) => {
    const authKey = requireAuthKey(context)
    const claim = loginTokens.claimApprovedForAuthKey(authKey)
    if (claim) return completeLoginToken(context, claim)
    try {
      const token = loginTokens.issue(authKey, undefined, context.connection.remoteAddress)
      const expiresAt = loginTokens.expiresAt(token)
      if (!expiresAt) throw new LoginTokenStoreFullError()
      return { _: 'auth.loginToken', expires: Math.floor(expiresAt / 1_000), token }
    } catch (error) {
      if (error instanceof LoginTokenSourceLimitError) throw new RpcError(420, 'FLOOD_WAIT_60')
      if (error instanceof LoginTokenStoreFullError) throw new RpcError(500, 'AUTH_TOKEN_RETRY')
      throw error
    }
  })

  rpc.register('auth.importLoginToken', async (context, req) => {
    const claim = loginTokens.claim(req.token, requireAuthKey(context))
    if (!claim) throw new RpcError(400, 'AUTH_TOKEN_INVALID')
    return completeLoginToken(context, claim)
  })
}

/** 只保留数字（客户端在 `sendCode` 时带 `+`，`signIn` 时不带）。 */
function normPhone(phone: string): string {
  return phone.replace(/\D/g, '')
}

function pruneExpired(entries: Map<string, { expiresAt: number }>, now: number): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key)
  }
}
