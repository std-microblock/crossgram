import {
  generateKeyPairSync,
  createPublicKey,
  createPrivateKey,
  privateDecrypt,
  generatePrimeSync,
  createHash,
  constants,
  type KeyObject,
} from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { bigint, hex, u8 } from '@fuman/utils'

export interface ServerRsaKey {
  /** 客户端 patch 所用的 PKCS#1 PEM 公钥 */
  publicKeyPem: string
  /** PKCS#8 PEM 私钥 */
  privateKeyPem: string
  /** Telegram 公钥指纹：SHA1(TL_bytes(n) ++ TL_bytes(e)) 低 64 位的 hex */
  fingerprint: string
  modulus: string
  exponent: string
}

/** TL bytes 编码：长度前缀 + 数据 + 4 字节对齐填充 */
function tlBytes(data: Uint8Array): Uint8Array {
  const head = data.length < 254
    ? [data.length]
    : [254, data.length & 0xff, (data.length >> 8) & 0xff, (data.length >> 16) & 0xff]
  const total = head.length + data.length
  const out = new Uint8Array(total + ((4 - (total % 4)) % 4))
  out.set(head, 0)
  out.set(data, head.length)
  return out
}

/** 计算 Telegram RSA 指纹：取 SHA1(TL_bytes(n) ++ TL_bytes(e)) 末尾 8 字节逆序后的 16 位 hex */
function computeFingerprint(n: bigint, e: bigint): string {
  const serialized = u8.concat2(tlBytes(bigint.toBytes(n)), tlBytes(bigint.toBytes(e)))
  const sha = createHash('sha1').update(serialized).digest()
  return hex.encode(u8.toReversed(sha.subarray(sha.length - 8)))
}

export function generateRsaKeyPair(): ServerRsaKey {
  while (true) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    const jwk = createPublicKey(publicKey).export({ format: 'jwk' }) as { n: string, e: string }
    const n = bigint.fromBytes(Buffer.from(jwk.n, 'base64url'))
    const e = bigint.fromBytes(Buffer.from(jwk.e, 'base64url'))
    const fingerprint = computeFingerprint(n, e)
    // `@mtcute/core` 以 16 位 hex 建索引，却按无前导零的 `toUnsigned().toString(16)` 查找指纹；避开前导 `0` 防止 1/16 概率握手失败。
    if (fingerprint.startsWith('0')) continue

    return {
      publicKeyPem: publicKey,
      privateKeyPem: privateKey,
      fingerprint,
      modulus: n.toString(16),
      exponent: e.toString(16),
    }
  }
}

/** 从 JSON 路径加载密钥对；若不存在则生成并写入 JSON 与 `<path>.pem` */
export function loadOrCreateRsaKeyPair(path: string): ServerRsaKey {
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, 'utf8')) as ServerRsaKey
  }
  const key = generateRsaKeyPair()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(key, null, 2))
  writeFileSync(`${path}.pem`, key.publicKeyPem)
  return key
}

/** 裸 RSA 解密（无 padding），返回 256 字节大端 `ciphertext^d mod n`，外层负责去除 MTProto 填充 */
export function rsaRawDecrypt(ciphertext: bigint, privateKey: KeyObject | string): Uint8Array {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey
  const out = privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, bigint.toBytes(ciphertext, 256))
  return new Uint8Array(out)
}

/** 生成两个 31 位素数之积 pq（pq < 2^63，供客户端分解） */
export function generatePq(): { pq: bigint, p: bigint, q: bigint } {
  let p = generatePrimeSync(31, { bigint: true }) as bigint
  let q = generatePrimeSync(31, { bigint: true }) as bigint
  if (p > q) [p, q] = [q, p]
  return { pq: p * q, p, q }
}
