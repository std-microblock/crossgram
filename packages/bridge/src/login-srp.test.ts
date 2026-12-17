import { describe, expect, it, vi } from 'vitest'
import Long from 'long'
import { computeSrpParams } from '@mtcute/core/utils.js'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import type { Context } from 'cordis'
import type { RpcHandler, ServerRpcContext } from '@mtproto-relay/mtproto'
import {
  LoginTokenStore, SRP_PRIME_HEX, SrpChallengeStore, generateSrpVerifier, isValidSrpVerifier, registerAuthRpc, verifySrpChallenge,
} from './auth.js'

const crypto = new NodeCryptoProvider()
const AUTH_KEY = '0123456789abcdef'

function toBufferHex(value: bigint): Uint8Array {
  return Buffer.from(value.toString(16).padStart(512, '0'), 'hex')
}

/** Client side of the exchange, byte-for-byte what mtcute clients compute. */
async function clientCheck(
  verifierPassword: string,
  challengeB: bigint,
  srpId: Long,
  salt1: string,
  salt2: string,
): Promise<{ srpId: Long, A: Uint8Array, M1: Uint8Array }> {
  return await computeSrpParams(crypto, {
    currentAlgo: {
      _: 'passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow',
      salt1: Buffer.from(salt1, 'hex'),
      salt2: Buffer.from(salt2, 'hex'),
      g: 3,
      p: Buffer.from(SRP_PRIME_HEX, 'hex'),
    },
    srpB: toBufferHex(challengeB),
    srpId,
  } as never, verifierPassword)
}

describe('two-step verification SRP', () => {
  it('treats empty or partial passwordSrp records as unset', async () => {
    expect(isValidSrpVerifier({})).toBe(false)
    expect(isValidSrpVerifier(null)).toBe(false)
    expect(isValidSrpVerifier({ v: 'ab' })).toBe(false)
    expect(isValidSrpVerifier(await generateSrpVerifier('hunter2'))).toBe(true)
  })

  it('remembers the pending login account after auth.resendCode for account.getPassword', async () => {
    const verifier = await generateSrpVerifier('hunter2')
    const handlers = new Map<string, RpcHandler>()
    const authRow = {
      id: 'auth-1',
      virtualPhone: '888123456789',
      totpSecret: '00'.repeat(20),
      platformId: 'test',
      platformSessionId: 'session-1',
      passwordSrp: verifier,
    }
    const ctx = {
      mtproto: { register: vi.fn((method: string, handler: RpcHandler) => { handlers.set(method, handler) }) },
      database: {
        get: vi.fn(async (_table: string, query: Record<string, unknown>) =>
          query.virtualPhone === authRow.virtualPhone || query.id === authRow.id ? [authRow] : []),
      },
    } as unknown as Context
    registerAuthRpc({
      ctx,
      platforms: { get: vi.fn(), require: vi.fn() },
      store: {} as never,
      resolveSession: vi.fn(),
      reserveAuthorization: () => ({ wait: async () => {}, release: () => {} }),
      loginTokens: new LoginTokenStore(),
    })
    const rpc = { authKeyId: Uint8Array.from(Buffer.from(AUTH_KEY, 'hex')), connection: {} } as unknown as ServerRpcContext
    await handlers.get('auth.resendCode')!(rpc, {
      _: 'auth.resendCode', phoneNumber: '+888 123 456 789', phoneCodeHash: 'hash_auth-1',
    })
    const password = await handlers.get('account.getPassword')!(rpc, { _: 'account.getPassword' })
    expect(password).toMatchObject({ _: 'account.password', hasPassword: true })
  })

  it('round-trips a correct password against the mtcute client computation', async () => {
    const verifier = await generateSrpVerifier('hunter2')
    const store = new SrpChallengeStore()
    const challenge = store.begin(AUTH_KEY, verifier)
    expect(challenge.B).toBeGreaterThan(0n)

    const check = await clientCheck(
      'hunter2', challenge.B, challenge.srpId, verifier.salt1, verifier.salt2,
    )
    expect(verifySrpChallenge(challenge, check)).toBe(true)
  })

  it('rejects a wrong password, wrong srp id, and out-of-range A', async () => {
    const verifier = await generateSrpVerifier('hunter2')
    const store = new SrpChallengeStore()
    const challenge = store.begin(AUTH_KEY, verifier)

    const good = await clientCheck(
      'hunter2', challenge.B, challenge.srpId, verifier.salt1, verifier.salt2,
    )
    const badPassword = await clientCheck(
      'hunter3', challenge.B, challenge.srpId, verifier.salt1, verifier.salt2,
    )
    expect(verifySrpChallenge(challenge, badPassword)).toBe(false)
    expect(verifySrpChallenge(challenge, { ...good, srpId: Long.fromInt(1) })).toBe(false)
    expect(verifySrpChallenge(challenge, { ...good, A: Buffer.alloc(256, 0xff) })).toBe(false)
  })

  it('keeps one challenge per auth key and expires stale ones', async () => {
    let now = 0
    const verifier = await generateSrpVerifier('hunter2')
    const store = new SrpChallengeStore(() => now)
    store.begin(AUTH_KEY, verifier)
    const second = store.begin(AUTH_KEY, verifier)
    expect(store.get(AUTH_KEY)?.srpId.eq(second.srpId)).toBe(true)

    now = 5 * 60_001
    expect(store.get(AUTH_KEY)).toBeUndefined()

    store.delete(AUTH_KEY)
    expect(store.get(AUTH_KEY)).toBeUndefined()
  })
})
