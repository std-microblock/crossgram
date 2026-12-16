import type { mtp, tl } from '@mtcute/core'
import { createAesIgeForMessageOld, type ICryptoProvider } from '@mtcute/core/utils.js'
import { TlBinaryReader, type TlReaderMap } from '@mtcute/tl-runtime'
import { hex, typed } from '@fuman/utils'
import type { Logger } from 'cordis'
import type Long from 'long'
import { RpcError, RpcErrors, toRpcError } from '../rpc/errors.js'
import type { AuthKeyStore, StoredAuthKey } from './auth-key-store.js'
import { ServerAuthKey } from './server-auth-key.js'

export function longToBytesLE(v: Long): Uint8Array {
  const b = new Uint8Array(8)
  const dv = new DataView(b.buffer)
  dv.setInt32(0, v.low, true)
  dv.setInt32(4, v.high, true)
  return b
}

export interface BindTempKeyParams {
  req: tl.auth.RawBindTempAuthKeyRequest
  permAuthKey: ServerAuthKey
  tempAuthKey: ServerAuthKey | null
  crypto: ICryptoProvider
  readerMap: TlReaderMap
  log: Logger
  connectionId: string
  keyStore?: AuthKeyStore
}

export type BindTempKeyOutcome =
  | { ok: true, permanent?: StoredAuthKey }
  | { ok: false, error: mtp.RawMt_rpc_error, close?: boolean }

/**
 * 校验并持久化 `auth.bindTempAuthKey`：先用永久 key 校验内部 `bind_auth_key_inner` 签名，
 * 通过后写入临时 key 绑定并在切换到不同永久 key 前再次核对是否被并发吊销。
 */
export async function bindTempAuthKey(params: BindTempKeyParams): Promise<BindTempKeyOutcome> {
  const { req, permAuthKey, tempAuthKey, crypto, readerMap, log, connectionId, keyStore } = params
  const permanentId = longToBytesLE(req.permAuthKeyId)
  let candidate: ServerAuthKey | null = permAuthKey.match(permanentId) ? permAuthKey : null

  if (!candidate) {
    let storedPermanent: StoredAuthKey | undefined
    try {
      storedPermanent = await keyStore?.get(permanentId)
    } catch (err) {
      log.warn('[%s] failed to load permanent auth key for temp-key binding: %s', connectionId, err instanceof Error ? err.message : err)
      return { ok: false, error: toRpcError(RpcErrors.internal()) }
    }
    if (storedPermanent && !storedPermanent.permanentKeyId) {
      const storedCandidate = new ServerAuthKey(crypto, log, readerMap)
      storedCandidate.setup(storedPermanent.key)
      if (storedCandidate.match(permanentId)) candidate = storedCandidate
    }
  }

  if (!candidate || !verifyBindInner(req, candidate, tempAuthKey, crypto, readerMap, log, connectionId)) {
    log.warn('[%s] bindTempAuthKey verification failed', connectionId)
    return { ok: false, error: toRpcError(RpcErrors.badRequest('ENCRYPTED_MESSAGE_INVALID')) }
  }

  try {
    await keyStore?.save(tempAuthKey!.id, {
      key: tempAuthKey!.key,
      permanentKeyId: new Uint8Array(candidate.id),
      expiresAt: req.expiresAt,
    })
  } catch (err) {
    log.warn('[%s] failed to persist bound temp auth key: %s', connectionId, err instanceof Error ? err.message : err)
    return { ok: false, error: toRpcError(RpcErrors.internal()) }
  }

  if (candidate !== permAuthKey) {
    // 保存临时 key 期间永久 key 可能被并发吊销，安装前再次核对存储状态
    const revalidated = await keyStore?.get(permanentId)
    if (!revalidated || revalidated.permanentKeyId || !typed.equal(revalidated.key, candidate.key)) {
      return { ok: false, error: toRpcError(new RpcError(401, 'AUTH_KEY_UNREGISTERED')), close: true }
    }
    return { ok: true, permanent: revalidated }
  }

  return { ok: true }
}

/** 用永久 key 解密并校验 `auth.bindTempAuthKey` 内部的 `bind_auth_key_inner`（使用 MTProto v1 消息加密方案） */
export function verifyBindInner(
  req: tl.auth.RawBindTempAuthKeyRequest,
  permanent: ServerAuthKey,
  tempAuthKey: ServerAuthKey | null,
  crypto: ICryptoProvider,
  readerMap: TlReaderMap,
  log: Logger,
  connectionId: string,
): boolean {
  try {
    if (!permanent.ready || !tempAuthKey?.ready) return false
    const enc = req.encryptedMessage
    if (enc.length < 40) return false

    const keyId = enc.subarray(0, 8)
    if (!typed.equal(keyId, permanent.id)) {
      log.warn('[%s] bindTempAuthKey: encrypted_message key id %s != perm key id %s', connectionId, hex.encode(keyId), hex.encode(permanent.id))
      return false
    }

    const msgKey = enc.subarray(8, 24)
    const dec = createAesIgeForMessageOld(crypto, permanent.key, msgKey, true).decrypt(enc.subarray(24))
    if (dec.length < 32) return false

    // 布局：random(16) + msg_id(8) + seq_no(4) + length(4) + bind_auth_key_inner + padding
    const msgEnd = 32 + typed.toDataView(dec).getUint32(28, true)
    if (msgEnd > dec.length) return false

    const expectedMsgKey = crypto.sha1(dec.subarray(0, msgEnd)).subarray(4, 20)
    if (!typed.equal(msgKey, expectedMsgKey)) {
      log.warn('[%s] bindTempAuthKey: inner msg_key mismatch', connectionId)
      return false
    }

    const inner = new TlBinaryReader(readerMap, dec, 32).object() as mtp.TlObject
    if (inner._ !== 'mt_bind_auth_key_inner') {
      log.warn('[%s] bindTempAuthKey: unexpected inner object %s', connectionId, inner._)
      return false
    }
    const bind = inner as mtp.RawMt_bind_auth_key_inner
    const tempIdOk = typed.equal(longToBytesLE(bind.tempAuthKeyId), tempAuthKey.id)
    const permIdOk = typed.equal(longToBytesLE(bind.permAuthKeyId), permanent.id)
    const nonceOk = bind.nonce.eq(req.nonce)
    const expiryOk = bind.expiresAt === req.expiresAt && req.expiresAt > Math.floor(Date.now() / 1000)
    if (!tempIdOk || !permIdOk || !nonceOk || !expiryOk) {
      log.warn(
        '[%s] bindTempAuthKey: field mismatch (temp=%s perm=%s nonce=%s expiry=%s)',
        connectionId, tempIdOk, permIdOk, nonceOk, expiryOk,
      )
      return false
    }
    return true
  } catch (err) {
    log.warn('[%s] bindTempAuthKey: verification error: %s', connectionId, err instanceof Error ? err.message : err)
    return false
  }
}
