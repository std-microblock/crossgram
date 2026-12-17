import type { tl } from '@mtcute/core'
import { stableId, type IMMessageBundle, type IMMessageSnapshot } from '@mtproto-relay/bridge'

/**
 * 合并转发的位置：承载它的持久化消息行 ID，以及从外到内的 bundle 序号路径。
 * `path[0]` 是落库消息中的第几个 bundle，后续每一级对应父级转发内归档消息的 bundle 序号。
 */
export interface BundleAddress {
  storedMessageId: number
  path: number[]
}

/** 合并转发虚拟群 ID 的起始值。高于普通 peer 与 `stableId`（< 2^31），避免与普通会话冲突。 */
const BUNDLE_CHAT_ID_BASE = 2 ** 32
const BUNDLE_PATH_CODES = 1024
/** TDLib 客户端接受的普通群（basic chat）最大 ID 上限。 */
const MAX_BUNDLE_CHAT_ID = 999_999_999_999
const BUNDLE_USERNAME_RE = /^bridgebundle_(\d+)$/i

/** 将 `BundleAddress` 编码进虚拟群 `chatId`，使重启后仅凭客户端持有的 ID 即可还原；超出编码范围时返回 `undefined`。 */
export function encodeBundleChatId(address: BundleAddress): number | undefined {
  const { storedMessageId, path } = address
  if (!Number.isSafeInteger(storedMessageId) || storedMessageId <= 0) return
  const code = encodeBundlePath(path)
  if (code === undefined || code >= BUNDLE_PATH_CODES) return
  const id = BUNDLE_CHAT_ID_BASE + storedMessageId * BUNDLE_PATH_CODES + code
  return Number.isSafeInteger(id) && id <= MAX_BUNDLE_CHAT_ID ? id : undefined
}

export function decodeBundleChatId(chatId: number): BundleAddress | undefined {
  if (!Number.isSafeInteger(chatId) || chatId < BUNDLE_CHAT_ID_BASE || chatId > MAX_BUNDLE_CHAT_ID) return
  const relative = chatId - BUNDLE_CHAT_ID_BASE
  const storedMessageId = Math.floor(relative / BUNDLE_PATH_CODES)
  if (storedMessageId <= 0) return
  const path = decodeBundlePath(relative % BUNDLE_PATH_CODES)
  return path ? { storedMessageId, path } : undefined
}

/** 用带前导哨兵位的 Elias-gamma 编码将 `ordinal + 1` 序列打包进 10 bit 整数，首条顶层转发编码为 0。 */
function encodeBundlePath(path: readonly number[]): number | undefined {
  if (!path.length || path.some((ordinal) => !Number.isSafeInteger(ordinal) || ordinal < 0)) return
  let bits = '1'
  for (const ordinal of path) {
    const binary = (ordinal + 1).toString(2)
    bits += '0'.repeat(binary.length - 1) + binary
    if (bits.length > 16) return
  }
  return parseInt(bits, 2) - 3
}

function decodeBundlePath(code: number): number[] | undefined {
  const bits = (code + 3).toString(2).slice(1)
  const path: number[] = []
  let cursor = 0
  while (cursor < bits.length) {
    let zeros = 0
    while (cursor + zeros < bits.length && bits[cursor + zeros] === '0') zeros++
    const end = cursor + zeros * 2 + 1
    if (end > bits.length) return
    path.push(parseInt(bits.slice(cursor + zeros, end), 2) - 1)
    cursor = end
  }
  return path.length && encodeBundlePath(path) === code ? path : undefined
}

export function bundleChatId(bundle: IMMessageBundle): number {
  return stableId(`merged-forward-chat:${bundle.id}`)
}

export function parseBundleUsername(username: string): number | undefined {
  const match = BUNDLE_USERNAME_RE.exec(username)
  return match ? Number(match[1]) : undefined
}

export function bundleParts(parts: readonly { type: string }[]): IMMessageBundle[] {
  return parts.flatMap((part) => part.type === 'message-bundle'
    ? [(part as { type: 'message-bundle', bundle: IMMessageBundle }).bundle]
    : [])
}

export function nestedBundles(snapshots: readonly IMMessageSnapshot[]): IMMessageBundle[] {
  return snapshots.flatMap((snapshot) => bundleParts(snapshot.content.parts))
}

export function transcriptPhotoChatId(location: tl.TypeInputFileLocation): number | undefined {
  if (location._ !== 'inputPeerPhotoFileLocation' || location.peer._ !== 'inputPeerChat') return
  return decodeBundleChatId(location.peer.chatId) ? location.peer.chatId : undefined
}
