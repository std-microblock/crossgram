import { describe, it, expect, vi } from 'vitest'
import { bigint, typed, u8 } from '@fuman/utils'
import { Bytes } from '@fuman/io'
import { connect, type Socket } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TlBinaryReader, TlBinaryWriter, TlSerializationCounter, type TlReaderMap, type TlWriterMap } from '@mtcute/tl-runtime'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import { LogManager, generateKeyAndIvFromNonce, createAesIgeForMessage, computeSrpParams } from '@mtcute/core/utils.js'
import { NodePlatform } from '@mtcute/node'
import { ObfuscatedPacketCodec } from '@mtcute/core'
import Long from 'long'
import Bot from 'node-telegram-bot-api'
import { Context } from 'cordis'
import {
  AbridgedPacketCodec, CROSSGRAM_API_SCHEMA, CURRENT_API_LAYER, generateRsaKeyPair, type MtprotoDebugEvent,
} from '@mtproto-relay/mtproto'
import { generateWriterCodeForTlEntries, parseTlToEntries } from '@mtcute/tl-utils'
import * as bridge from '@mtproto-relay/bridge'
import * as staticPlatformPlugin from '@mtproto-relay/platform-static'
import * as telegramBotApi from '@mtproto-relay/telegram-bot-api'
import { openE2eClient, runE2eProbe, type E2eClientEvent } from '@mtproto-relay/mtproto-e2e-client'
import { updateToJson } from '../../bridge/src/util/json.js'
import { MessageStore } from '../../bridge/src/message-store.js'
import { getApiLayerReaderMap, getApiLayerWriterMap } from '@mtproto-relay/mtproto'
import {
  assignStaticStickerPacksThroughDashboard, postChunked, startApp, waitForPlatformLogin,
  waitForWebuiRoute,
} from './harness.js'

function stickerPathBounds(
  commands: NonNullable<ReturnType<typeof bridge.decodeTelegramStickerPath>>,
): { left: number, top: number, right: number, bottom: number } {
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  const include = (x: number, y: number) => {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x)
    bottom = Math.max(bottom, y)
  }
  for (const command of commands) {
    if (command._ === 'cubic') {
      include(command.x1, command.y1)
      include(command.x2, command.y2)
    }
    include(command.x, command.y)
  }
  return { left, top, right, bottom }
}

/** Full bridge login e2e: db + server + mtproto + bridge, real socket client. */

const crypto = new NodeCryptoProvider()
const log = new LogManager('e2e', new NodePlatform())
log.level = LogManager.OFF
const clientLog = log.create('client')
const dbg = (...a: unknown[]) => console.error('[test]', ...a)

function nowSec() { return Math.floor(Date.now() / 1000) }
function makeMsgId(sub: number) { return Long.fromBits((Date.now() % 1000 << 21) | sub, nowSec()) }

function rsaPad(data: Uint8Array, key: { modulus: string, exponent: string }): Uint8Array {
  const keyModulus = BigInt(`0x${key.modulus}`)
  const keyExponent = BigInt(`0x${key.exponent}`)
  const dataPadded = u8.alloc(192)
  dataPadded.set(data, 0)
  crypto.randomFill(dataPadded.subarray(data.length))
  data = dataPadded
  for (;;) {
    const aesIv = u8.alloc(32)
    const aesKey = crypto.randomBytes(32)
    const dataWithHash = u8.concat2(data, crypto.sha256(u8.concat2(aesKey, data)))
    dataWithHash.subarray(0, 192).reverse()
    const aes = crypto.createAesIge(aesKey, aesIv)
    const encrypted = aes.encrypt(dataWithHash)
    u8.xorInPlace(aesKey, crypto.sha256(encrypted))
    const decryptedData = u8.concat2(aesKey, encrypted)
    if (bigint.fromBytes(decryptedData) >= keyModulus) continue
    return bigint.toBytes(bigint.modPowBinary(bigint.fromBytes(decryptedData), keyExponent, keyModulus), 256)
  }
}

class TestClient {
  private _codec = new ObfuscatedPacketCodec(new AbridgedPacketCodec())
  private _recv = Bytes.alloc(65536)
  private _frames: Uint8Array[] = []
  private _waiter: ((f: Uint8Array) => void) | null = null
  private _processing: Promise<void> = Promise.resolve()
  private constructor(private _sock: Socket) {}

  static async connect(port: number): Promise<TestClient> {
    const sock = connect({ host: '127.0.0.1', port })
    await new Promise<void>((res, rej) => { sock.once('connect', res); sock.once('error', rej) })
    const client = new TestClient(sock)
    client._codec.setup(crypto, clientLog)
    sock.on('data', (d: Buffer) => client._onData(d))
    sock.write(await client._codec.tag())
    return client
  }

  private _onData(d: Buffer): void {
    this._recv.writeSync(d.length).set(new Uint8Array(d))
    this._processing = this._processing.then(() => this._drain())
  }

  private async _drain(): Promise<void> {
    for (;;) {
      const f = await this._codec.decode(this._recv, false)
      if (f === null) break
      const frame = new Uint8Array(f)
      if (this._waiter) { const w = this._waiter; this._waiter = null; w(frame) } else this._frames.push(frame)
    }
    this._recv.reclaim()
  }

  async send(frame: Uint8Array): Promise<void> {
    const into = Bytes.alloc(frame.length + 64)
    await this._codec.encode(frame, into)
    this._sock.write(into.result())
  }

  read(): Promise<Uint8Array> {
    if (this._frames.length > 0) return Promise.resolve(this._frames.shift()!)
    return new Promise((res) => { this._waiter = res })
  }

  defer(frames: readonly Uint8Array[]): void {
    this._frames.unshift(...frames)
  }

  async waitForClose(): Promise<void> {
    if (this._sock.destroyed) return
    await new Promise<void>(resolve => this._sock.once('close', resolve))
  }

  close(): void { this._sock.destroy() }
}

async function sendPlain(client: TestClient, obj: { _: string, [k: string]: unknown }, sub: number): Promise<void> {
  const len = TlSerializationCounter.countNeededBytes(__tlWriterMap, obj)
  const w = TlBinaryWriter.alloc(__tlWriterMap, len + 20)
  w.long(Long.ZERO); w.long(makeMsgId(sub)); w.uint(len); w.object(obj)
  await client.send(w.result())
}

async function readPlainObj(client: TestClient): Promise<any> {
  return new TlBinaryReader(__tlReaderMap, await client.read(), 20).object()
}

interface ClientKey { authKey: Uint8Array, authKeyId: Uint8Array, salt: Long }

/** Wire maps for a client that negotiates a historical API layer. */
interface ClientMaps { layer: number, write: TlWriterMap, read: TlReaderMap }

async function doClientHandshake(client: TestClient, pubKey: any): Promise<ClientKey> {
  const nonce = crypto.randomBytes(16)
  await sendPlain(client, { _: 'mt_req_pq_multi', nonce }, 4)
  const resPq = await readPlainObj(client)
  const serverNonce = resPq.serverNonce
  const [p, q] = await crypto.factorizePQ(resPq.pq)
  const newNonce = crypto.randomBytes(32)
  const pqInner = { _: 'mt_p_q_inner_data_dc', pq: resPq.pq, p, q, nonce, newNonce, serverNonce, dc: 1 }
  const encryptedData = rsaPad(TlBinaryWriter.serializeObject(__tlWriterMap, pqInner), pubKey)
  await sendPlain(client, {
    _: 'mt_req_DH_params', nonce, serverNonce, p, q,
    publicKeyFingerprint: Long.fromString(pubKey.fingerprint, true, 16), encryptedData,
  }, 8)
  const dhParams = await readPlainObj(client)
  const [aesKey, aesIv] = generateKeyAndIvFromNonce(crypto, serverNonce, newNonce)
  const ige = crypto.createAesIge(aesKey, aesIv)
  const dhInner = new TlBinaryReader(__tlReaderMap, ige.decrypt(dhParams.encryptedAnswer), 20).object() as any
  const dhPrime = bigint.fromBytes(dhInner.dhPrime)
  const g = BigInt(dhInner.g)
  const gA = bigint.fromBytes(dhInner.gA)
  const b = bigint.fromBytes(crypto.randomBytes(256))
  const gB = bigint.modPowBinary(g, b, dhPrime)
  const authKey = bigint.toBytes(bigint.modPowBinary(gA, b, dhPrime), 256)
  const clientDhInner = { _: 'mt_client_DH_inner_data', nonce, serverNonce, retryId: Long.ZERO, gB: bigint.toBytes(gB, 0) }
  let innerLen = TlSerializationCounter.countNeededBytes(__tlWriterMap, clientDhInner) + 20
  if (innerLen % 16) innerLen += 16 - (innerLen % 16)
  const iw = TlBinaryWriter.alloc(__tlWriterMap, innerLen)
  iw.pos = 20; iw.object(clientDhInner)
  const hash = crypto.sha1(iw.uint8View.subarray(20, iw.pos))
  iw.pos = 0; iw.raw(hash)
  await sendPlain(client, { _: 'mt_set_client_DH_params', nonce, serverNonce, encryptedData: ige.encrypt(iw.uint8View) }, 12)
  await readPlainObj(client) // dh_gen_ok
  const saltBytes = u8.xor(newNonce.subarray(0, 8), serverNonce.subarray(0, 8))
  const sdv = typed.toDataView(saltBytes)
  return { authKey, authKeyId: crypto.sha1(authKey).subarray(-8), salt: new Long(sdv.getInt32(0, true), sdv.getInt32(4, true)) }
}

function clientEncrypt(key: ClientKey, body: Uint8Array, salt: Long, sessionId: Long, sub: number): Uint8Array {
  const inner = TlBinaryWriter.manual(16 + body.length)
  inner.long(makeMsgId(sub)); inner.uint(1); inner.uint(body.length); inner.raw(body)
  const msg = inner.result()
  let padding = (16 + msg.length + 12) % 16
  padding = 12 + (padding ? 16 - padding : 0)
  const buf = u8.alloc(16 + msg.length + padding)
  const dv = typed.toDataView(buf)
  dv.setInt32(0, salt.low, true); dv.setInt32(4, salt.high, true)
  dv.setInt32(8, sessionId.low, true); dv.setInt32(12, sessionId.high, true)
  buf.set(msg, 16); crypto.randomFill(buf.subarray(16 + msg.length))
  const clientSalt = key.authKey.subarray(88, 120)
  const messageKey = crypto.sha256(u8.concat2(clientSalt, buf)).subarray(8, 24)
  return u8.concat3(key.authKeyId, messageKey, createAesIgeForMessage(crypto, key.authKey, messageKey, true).encrypt(buf))
}

function clientDecrypt(key: ClientKey, data: Uint8Array, readerMap: TlReaderMap = __tlReaderMap): TlBinaryReader {
  const messageKey = data.subarray(8, 24)
  let ct = data.subarray(24)
  if (ct.byteLength % 16) ct = ct.subarray(0, ct.byteLength - (ct.byteLength % 16))
  const plain = createAesIgeForMessage(crypto, key.authKey, messageKey, false).decrypt(ct)
  const reader = new TlBinaryReader(readerMap, plain)
  reader.seek(16); reader.long(true); reader.uint(); reader.uint()
  return reader
}

const initializedApiKeys = new Set<string>()

function initializedRpc(query: object, layer: number = CURRENT_API_LAYER): object {
  return {
    _: 'invokeWithLayer',
    layer,
    query: {
      _: 'initConnection',
      apiId: 1,
      deviceModel: 'mtproto-relay test',
      systemVersion: 'test',
      appVersion: 'test',
      systemLangCode: 'en',
      langPack: '',
      langCode: 'en',
      query,
    },
  }
}

async function sendRpc(
  client: TestClient,
  key: ClientKey,
  sessionId: Long,
  obj: object,
  sub: number,
  maps?: ClientMaps,
): Promise<any> {
  const body = TlBinaryWriter.serializeObject(maps?.write ?? __tlWriterMap, obj as any)
  return sendRawRpc(client, key, sessionId, body, sub, String((obj as any)._), maps)
}

async function sendRawRpc(
  client: TestClient,
  key: ClientKey,
  sessionId: Long,
  body: Uint8Array,
  sub: number,
  method: string,
  maps?: ClientMaps,
): Promise<any> {
  await client.send(clientEncrypt(key, body, key.salt, sessionId, sub))
  const deferred: Uint8Array[] = []
  try {
    for (let i = 0; i < 12; i++) {
      const frame = await readRpcFrame(client, method)
      const reader = clientDecrypt(key, frame, maps?.read)
      const rpcResult = decodeRpcResult(reader)
      if (rpcResult) return rpcResult.result
      try {
        const update = reader.object() as { _?: string }
        if (update._ === 'updates' || update._ === 'updateShort') deferred.push(frame)
      } catch { /* service msg */ }
    }
    throw new Error('no rpc_result')
  } finally {
    client.defer(deferred)
  }
}

function decodeRpcResult(reader: TlBinaryReader): { requestMessageId: Long, result: any } | null {
  const saved = reader.pos
  if (reader.uint() !== 0xf35c6d01) {
    reader.pos = saved
    return null
  }
  const requestMessageId = reader.long(true)
  const constructor = reader.uint()
  if (constructor === 0x997275b5) return { requestMessageId, result: { _: 'boolTrue' } }
  if (constructor === 0xbc799737) return { requestMessageId, result: { _: 'boolFalse' } }
  if (constructor === 0x1cb5c415) {
    const count = reader.uint()
    return {
      requestMessageId,
      result: Array.from({ length: count }, () => reader.object()),
    }
  }
  reader.pos -= 4
  return { requestMessageId, result: reader.object() }
}

async function sendRpcContainer(
  client: TestClient,
  key: ClientKey,
  sessionId: Long,
  bodies: readonly Uint8Array[],
  sub: number,
): Promise<any[]> {
  const messageIds = bodies.map((_, index) => makeMsgId(sub + (index + 1) * 4))
  const size = 8 + bodies.reduce((total, body) => total + 16 + body.length, 0)
  const container = TlBinaryWriter.manual(size)
  container.uint(0x73f1f8dc)
  container.uint(bodies.length)
  bodies.forEach((body, index) => {
    container.long(messageIds[index])
    container.uint(index * 2 + 1)
    container.uint(body.length)
    container.raw(body)
  })
  await client.send(clientEncrypt(key, container.result(), key.salt, sessionId, sub))

  const byMessageId = new Map<string, any>()
  for (let i = 0; i < 24 && byMessageId.size < bodies.length; i++) {
    const reader = clientDecrypt(key, await readRpcFrame(client, 'msg_container'))
    const rpcResult = decodeRpcResult(reader)
    if (rpcResult) {
      byMessageId.set(rpcResult.requestMessageId.toString(), rpcResult.result)
      continue
    }
    try { reader.object() } catch { /* service msg */ }
  }
  if (byMessageId.size !== bodies.length) throw new Error('missing container rpc_result')
  return messageIds.map(id => byMessageId.get(id.toString()))
}

function telegramAndroidRegisterDevice(token: string): Uint8Array {
  const encoded = shortTlString(token)
  const writer = TlBinaryWriter.manual(8 + encoded.length)
  writer.uint(0x637ea878)
  writer.uint(7)
  writer.raw(encoded)
  return writer.result()
}

function telegramAndroidGetLanguages(): Uint8Array {
  const writer = TlBinaryWriter.manual(4)
  writer.uint(0x800fd57d)
  return writer.result()
}

function shortTlString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value)
  if (bytes.length >= 254) throw new Error('test helper only supports short TL strings')
  const result = new Uint8Array(Math.ceil((bytes.length + 1) / 4) * 4)
  result[0] = bytes.length
  result.set(bytes, 1)
  return result
}

async function readRpcFrame(client: TestClient, method: string): Promise<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      client.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`RPC timed out: ${method}`)), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitForSocketClose(client: TestClient, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      client.waitForClose(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`socket did not close after ${label}`)), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function callRpc(
  client: TestClient,
  key: ClientKey,
  sessionId: Long,
  obj: object,
  sub: number,
  maps?: ClientMaps,
): Promise<any> {
  const keyId = Buffer.from(key.authKeyId).toString('hex')
  if (!initializedApiKeys.has(keyId)) {
    const result = await sendRpc(client, key, sessionId, initializedRpc(obj, maps?.layer), sub, maps)
    initializedApiKeys.add(keyId)
    return result
  }

  const result = await sendRpc(client, key, sessionId, obj, sub, maps)
  if (result?._ !== 'mt_rpc_error' || result.errorMessage !== 'CONNECTION_NOT_INITED') return result

  const retried = await sendRpc(client, key, sessionId, initializedRpc(obj, maps?.layer), sub + 1, maps)
  initializedApiKeys.add(keyId)
  return retried
}

async function readPush(client: TestClient, key: ClientKey): Promise<any> {
  for (let index = 0; index < 12; index++) {
    const reader = clientDecrypt(key, await client.read())
    const saved = reader.pos
    if (reader.uint() === 0xf35c6d01) continue
    reader.pos = saved
    try {
      const object = reader.object() as any
      if (object._ === 'updates' || object._ === 'updateShort') return object
    } catch { /* service message */ }
  }
  throw new Error('no pushed update')
}


describe('BotFather physical MTProto e2e', () => {
  it('round trips a BotFather-created bot through the public SDK with durable token messages', async () => {
    const debug: MtprotoDebugEvent[] = []
    const { ctx, port, pubKey, stop } = await startApp({ botApi: true })
    const originalFetch = globalThis.fetch
    let client: TestClient | undefined
    let sdk: Bot | undefined
    let polling: Promise<void> | undefined
    let nativeSendMessage: ReturnType<typeof vi.spyOn> | undefined
    const disposeDebug = ctx.on('mtproto/debug', (event) => debug.push(event))
    try {
      const account = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const session = Long.fromInt(0x42_424_242)
      let sub = 2
      const rpc = (request: object) => callRpc(client!, key, session, request, sub += 2)
      const sent = await rpc({
        _: 'auth.sendCode', phoneNumber: `+${account.auth.virtualPhone}`, apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      })
      await rpc({
        _: 'auth.signIn', phoneNumber: account.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(account.auth.totpSecret),
      })
      await rpc({ _: 'updates.getState' })
      const [father] = await ctx.database.get('mtproto_im_user', {
        platformId: 'static', platformUserId: telegramBotApi.BOT_FATHER_CONVERSATION_ID,
      })
      expect(father).toMatchObject({ username: 'BotFather', metadata: { bot: true } })
      const sendToFather = (message: string, randomId: number) => rpc({
        _: 'messages.sendMessage', peer: { _: 'inputPeerUser', userId: father.id, accessHash: Long.ZERO },
        message, randomId: Long.fromNumber(randomId),
      })
      const readToken = async () => {
        for (let index = 0; index < 12; index++) {
          const update = await readPush(client!, key)
          const messages = update.updates?.map((item: any) => item.message?.message).filter(Boolean) ?? []
          const token = messages.find((text: string) => /\d+:[A-Za-z0-9_-]{43}/u.test(text))
            ?.match(/\d+:[A-Za-z0-9_-]{43}/u)?.[0]
          if (token) return token
        }
        throw new Error('BotFather did not deliver a token')
      }
      const getFatherHistory = () => rpc({
        _: 'messages.getHistory', peer: { _: 'inputPeerUser', userId: father.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      })
      const waitForHistory = async (description: string) => {
        const deadline = Date.now() + 5_000
        let history: any
        while (Date.now() < deadline) {
          history = await rpc({
            _: 'messages.getHistory', peer: { _: 'inputPeerUser', userId: botUser.id, accessHash: Long.ZERO },
            offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
          })
          const texts = history.messages.map((message: any) => message.message)
          if (texts.filter((text: string) => text === 'physical hello').length === 1
            && texts.filter((text: string) => text === 'echo: physical hello').length === 1) return history
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        throw new Error(`timed out waiting for ${description}: ${JSON.stringify(history)}`)
      }

      await sendToFather('/newbot', 1001)
      await sendToFather('Physical E2E Bot', 1002)
      await sendToFather('physical_e2e_bot', 1003)
      const token = await readToken()
      expect(token).toMatch(/^\d+:[A-Za-z0-9_-]{43}$/u)

      const [identity] = await ctx.database.get('mtproto_bot_identity', { usernameNormalized: 'physical_e2e_bot' })
      expect(identity).toMatchObject({
        id: token.split(':')[0], ownerPlatformSessionId: account.session.id,
        conversationId: telegramBotApi.botConversationId(identity!.id), enabled: true,
      })
      const [botConversation] = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: account.session.id, platformConversationId: identity!.conversationId,
      })
      const [botUser] = await ctx.database.get('mtproto_im_user', {
        platformId: 'static', platformUserId: identity!.conversationId,
      })
      expect(botConversation).toMatchObject({ kind: 'direct', title: 'Physical E2E Bot', metadata: { bot: true } })
      expect(botUser).toMatchObject({ platformUserId: identity!.conversationId, firstName: 'Physical E2E Bot' })
      const dialogs = await rpc({
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      })
      expect(dialogs.dialogs).toContainEqual(expect.objectContaining({ peer: { _: 'peerUser', userId: botUser.id } }))
      expect(dialogs.users).toContainEqual(expect.objectContaining({ id: botUser.id, firstName: 'Physical E2E Bot' }))

      const localOrigin = new URL(ctx.server.baseUrl).origin
      let firstPoll!: () => void
      let firstPollFailed!: (error: unknown) => void
      let advancedPoll!: () => void
      const firstPollingRequest = new Promise<void>((resolve, reject) => { firstPoll = resolve; firstPollFailed = reject })
      const advancedPollingRequest = new Promise<void>((resolve) => { advancedPoll = resolve })
      let pollRequests = 0
      const guardedFetch: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : input)
        if (!['127.0.0.1', '::1', 'localhost'].includes(url.hostname) || url.origin !== localOrigin) {
          const error = new Error(`SDK attempted non-loopback origin: ${url.origin}`)
          firstPollFailed(error)
          throw error
        }
        if (url.pathname.endsWith('/getUpdates')) {
          pollRequests++
          if (pollRequests === 1) firstPoll()
          if (pollRequests === 2) advancedPoll()
        }
        return originalFetch(input, init)
      }
      let replySent!: () => void
      let replyFailed!: (error: unknown) => void
      let received = 0
      const reply = new Promise<void>((resolve, reject) => { replySent = resolve; replyFailed = reject })
      const pollingErrors = vi.fn()
      sdk = new Bot(token, { baseApiUrl: ctx.server.baseUrl, request: { fetch: guardedFetch }, polling: { params: { timeout: 1 } } })
      sdk.on('polling_error', pollingErrors)
      sdk.on('message', async (message) => {
        try {
          received++
          expect(message.text).toBe('physical hello')
          await sdk.sendMessage(message.chat.id, 'echo: physical hello')
          replySent()
        } catch (error) { replyFailed(error) }
      })
      polling = sdk.startPolling()
      await firstPollingRequest
      expect(sdk.isPolling()).toBe(true)

      nativeSendMessage = vi.spyOn(ctx.imPlatform.require('static'), 'sendMessage')
      await rpc({
        _: 'messages.sendMessage', peer: { _: 'inputPeerUser', userId: botUser.id, accessHash: Long.ZERO },
        message: 'physical hello', randomId: Long.fromNumber(1004),
      })
      await reply
      await advancedPollingRequest
      expect(received).toBe(1)
      const history = await waitForHistory('the MTProto and SDK messages')
      expect(history.messages.filter((message: any) => message.message === 'physical hello')).toHaveLength(1)
      expect(history.messages.filter((message: any) => message.message === 'echo: physical hello')).toHaveLength(1)
      const canonical = await ctx.database.get('mtproto_im_message', { conversationId: botConversation.id })
      expect(canonical.filter(message => message.text === 'physical hello')).toHaveLength(1)
      expect(canonical.filter(message => message.text === 'echo: physical hello')).toHaveLength(1)
      expect(nativeSendMessage).not.toHaveBeenCalled()

      await sendToFather('/token physical_e2e_bot', 1005)
      const replacementToken = await readToken()
      await expect(polling).resolves.toBeUndefined()
      await vi.waitFor(() => expect(pollingErrors).toHaveBeenCalledWith(expect.objectContaining({ code: 'ETELEGRAM' })))
      expect(sdk.isPolling()).toBe(true)
      await sdk.stopPolling()
      const replacement = new Bot(replacementToken, { baseApiUrl: ctx.server.baseUrl, request: { fetch: guardedFetch } })
      await expect(replacement.getMe()).resolves.toMatchObject({ username: 'physical_e2e_bot' })
      await sendToFather('/revoke physical_e2e_bot', 1006)
      await expect(replacement.getMe()).rejects.toMatchObject({ response: { status: 401 } })

      const fatherHistory = await getFatherHistory()
      const messages = await ctx.database.get('mtproto_im_message', {})
      const difference = await rpc({ _: 'updates.getDifference', pts: 0, date: 0, qts: 0 })
      expect(JSON.stringify(debug)).toContain(token)
      expect(JSON.stringify(debug)).toContain(replacementToken)
      expect(JSON.stringify(fatherHistory)).toContain(token)
      expect(JSON.stringify(fatherHistory)).toContain(replacementToken)
      expect(JSON.stringify(messages)).toContain(token)
      expect(JSON.stringify(messages)).toContain(replacementToken)
      expect(JSON.stringify(difference)).toContain(token)
      expect(JSON.stringify(difference)).toContain(replacementToken)
    } finally {
      disposeDebug()
      nativeSendMessage?.mockRestore()
      await sdk?.stopPolling()
      await polling?.catch(() => {})
      client?.close()
      await stop()
    }
  }, 30_000)
})

describe('bridge login e2e', () => {
  it('returns auth.loggedOut before revoking only the current authenticated device', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let currentClient: TestClient | undefined
    let sameKeyClient: TestClient | undefined
    let otherClient: TestClient | undefined
    let revokedClient: TestClient | undefined
    let finishAuthKeyRevocation: ReturnType<typeof vi.spyOn> | undefined
    let disposeDebug: (() => void) | undefined
    try {
      const account = await waitForPlatformLogin(ctx, 'static')
      currentClient = await TestClient.connect(port)
      const currentKey = await doClientHandshake(currentClient, pubKey)
      const currentSession = Long.fromInt(0x77331126)
      const otherSession = Long.fromInt(0x77331127)
      const authenticate = async (client: TestClient, key: ClientKey, session: Long, sub: number) => {
        const sent = await callRpc(client, key, session, {
          _: 'auth.sendCode', phoneNumber: `+${account.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
          settings: { _: 'codeSettings' },
        }, sub)
        return callRpc(client, key, session, {
          _: 'auth.signIn', phoneNumber: account.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(account.auth.totpSecret),
        }, sub + 2)
      }
      await expect(authenticate(currentClient, currentKey, currentSession, 2))
        .resolves.toMatchObject({ _: 'auth.authorization' })
      sameKeyClient = await TestClient.connect(port)
      await expect(callRpc(sameKeyClient, currentKey, Long.fromInt(0x77331129), {
        _: 'account.getAuthorizations',
      }, 2)).resolves.toMatchObject({ _: 'account.authorizations', authorizations: [{ current: true }] })
      otherClient = await TestClient.connect(port)
      const otherKey = await doClientHandshake(otherClient, pubKey)
      await expect(authenticate(otherClient, otherKey, otherSession, 2))
        .resolves.toMatchObject({ _: 'auth.authorization' })

      const currentAuthKeyId = Buffer.from(currentKey.authKeyId).toString('hex')
      const otherAuthKeyId = Buffer.from(otherKey.authKeyId).toString('hex')
      await expect(ctx.database.get('mtproto_auth_binding', { authKeyId: currentAuthKeyId }))
        .resolves.toHaveLength(1)
      await expect(ctx.database.get('mtproto_client_authorization', { authKeyId: currentAuthKeyId }))
        .resolves.toHaveLength(1)
      const order: string[] = []
      disposeDebug = ctx.on('mtproto/debug', (event) => {
        const payload = event.payload as { _?: string, result?: { _?: string } }
        if (event.direction === 'server->client' && payload._ === 'rpc_result'
          && payload.result?._ === 'auth.loggedOut') order.push('rpc-result')
      })
      const originalFinishAuthKeyRevocation = ctx.mtproto.finishAuthKeyRevocation.bind(ctx.mtproto)
      finishAuthKeyRevocation = vi.spyOn(ctx.mtproto, 'finishAuthKeyRevocation').mockImplementation(async (authKeyId) => {
        order.push('finish-auth-key-revocation')
        return originalFinishAuthKeyRevocation(authKeyId)
      })

      await expect(callRpc(currentClient, currentKey, currentSession, { _: 'auth.logOut' }, 6))
        .resolves.toEqual({ _: 'auth.loggedOut' })
      await vi.waitFor(() => expect(finishAuthKeyRevocation).toHaveBeenCalledOnce())
      expect(typed.equal(finishAuthKeyRevocation.mock.calls[0]![0], currentKey.authKeyId)).toBe(true)
      await waitForSocketClose(currentClient, 'auth.logOut')
      await waitForSocketClose(sameKeyClient, 'auth.logOut from another connection sharing the key')

      expect(order).toEqual(['rpc-result', 'finish-auth-key-revocation'])
      await expect(ctx.database.get('mtproto_auth_binding', { authKeyId: currentAuthKeyId })).resolves.toEqual([])
      await expect(ctx.database.get('mtproto_client_authorization', { authKeyId: currentAuthKeyId })).resolves.toEqual([])
      const hasAuthKey = vi.spyOn(ctx.mtproto, 'hasAuthKey')
      await expect(ctx.mtproto.dispatch({
        connection: { closed: false } as never,
        apiLayer: 228,
        authKeyId: currentKey.authKeyId,
        sessionId: currentSession,
        isAuthorized: true,
        sendUpdate: () => {},
        getPlatformData: <T>() => undefined as T,
        setPlatformData: () => {},
      }, {
        _: 'auth.signIn',
        phoneNumber: account.auth.virtualPhone,
        phoneCode: bridge.generateLoginCode(account.auth.totpSecret),
      } as never)).resolves.toMatchObject({
        _: 'mt_rpc_error', errorCode: 401, errorMessage: 'AUTH_KEY_UNREGISTERED',
      })
      expect(hasAuthKey).toHaveBeenCalledOnce()
      expect(typed.equal(hasAuthKey.mock.calls[0]![0], currentKey.authKeyId)).toBe(true)
      hasAuthKey.mockRestore()
      await expect(ctx.database.get('mtproto_auth_binding', { authKeyId: currentAuthKeyId })).resolves.toEqual([])
      await expect(ctx.database.get('mtproto_platform_session', { id: account.session.id })).resolves.toHaveLength(1)
      await expect(ctx.database.get('mtproto_auth_session', { id: account.auth.id })).resolves.toHaveLength(1)
      await expect(ctx.database.get('mtproto_auth_binding', { authKeyId: otherAuthKeyId })).resolves.toHaveLength(1)
      await expect(callRpc(otherClient, otherKey, otherSession, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 1, hash: Long.ZERO,
      }, 6)).resolves.toMatchObject({ _: expect.stringMatching(/^messages\.dialogs/) })

      revokedClient = await TestClient.connect(port)
      await revokedClient.send(clientEncrypt(
        currentKey,
        TlBinaryWriter.serializeObject(__tlWriterMap, { _: 'help.getConfig' }),
        currentKey.salt,
        Long.fromInt(0x77331128),
        8,
      ))
      const rejected = await readRpcFrame(revokedClient, 'revoked auth key')
      expect(rejected).toHaveLength(4)
      expect(new DataView(rejected.buffer, rejected.byteOffset, rejected.byteLength).getInt32(0, true)).toBe(-404)
    } finally {
      disposeDebug?.()
      finishAuthKeyRevocation?.mockRestore()
      revokedClient?.close()
      otherClient?.close()
      sameKeyClient?.close()
      currentClient?.close()
      await stop()
    }
  }, 30_000)

  it('lets any account-list viewer approve QR tokens and keeps permanent keys bound', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    const debugEvents: MtprotoDebugEvent[] = []
    const disposeDebug = ctx.on('mtproto/debug', event => debugEvents.push(event))
    let issuer: TestClient | undefined
    let other: TestClient | undefined
    try {
      const accountA = await waitForPlatformLogin(ctx, 'static')
      ctx.imPlatform.register(new staticPlatformPlugin.StaticPlatform({ instanceId: 'second' }), 'static-b')
      const accountB = await waitForPlatformLogin(ctx, 'static-b')
      issuer = await TestClient.connect(port)
      other = await TestClient.connect(port)
      const issuerKey = await doClientHandshake(issuer, pubKey)
      const otherKey = await doClientHandshake(other, pubKey)
      const issuerSession = Long.fromInt(0x77331122)
      const otherSession = Long.fromInt(0x77331123)
      const approvalUrl = `http://127.0.0.1:${ctx.server.port}/api/login-tokens/static/approve`

      const first = await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 2)
      expect(first.token).toHaveLength(32)
      ctx.mtproto.sendUpdateToAuthKey(issuerKey.authKeyId, {
        _: 'updateShort', update: { _: 'updateConfig' }, date: nowSec(),
      })
      expect(debugEvents.filter((event) => (
        event.direction === 'server->client'
        && (event.payload as { _?: string })._ === 'updateShort'
      ))).toEqual([])
      const firstUrl = `tg://login?token=${Buffer.from(first.token).toString('base64url')}=`
      const invalidToken = await fetch(approvalUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'tg://login?token=short' }),
      })
      expect(invalidToken.status).toBe(400)
      expect(await invalidToken.json()).toEqual({ error: 'AUTH_TOKEN_INVALID' })
      const unavailableAccount = await fetch(`http://127.0.0.1:${ctx.server.port}/api/login-tokens/missing/approve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: firstUrl }),
      })
      expect(unavailableAccount.status).toBe(404)
      expect(await unavailableAccount.json()).toEqual({ error: 'PLATFORM_ACCOUNT_UNAVAILABLE' })
      const oversized = new TextEncoder().encode(JSON.stringify({ token: 'a'.repeat(257) }))
      const chunkedOversized = await postChunked(ctx.server.port, '/api/login-tokens/static/approve', [
        oversized.subarray(0, 128), oversized.subarray(128),
      ])
      expect(chunkedOversized.status).toBe(413)
      expect(JSON.parse(chunkedOversized.body)).toEqual({ error: 'REQUEST_TOO_LARGE' })
      const malformed = await postChunked(ctx.server.port, '/api/login-tokens/static/approve', [Uint8Array.of(0xff)])
      expect(malformed.status).toBe(400)
      expect(JSON.parse(malformed.body)).toEqual({ error: 'INVALID_REQUEST' })
      expect((await fetch(approvalUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: firstUrl }),
      })).status).toBe(200)
      expect(await readPush(issuer, issuerKey)).toMatchObject({
        _: 'updateShort', update: { _: 'updateLoginToken' },
      })

      expect(await callRpc(other, otherKey, otherSession, {
        _: 'auth.importLoginToken', token: first.token,
      }, 2)).toMatchObject({ _: 'mt_rpc_error', errorMessage: 'AUTH_TOKEN_INVALID' })
      const exportedAuthorization = await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 4)
      expect(exportedAuthorization).toMatchObject({
        _: 'auth.loginTokenSuccess', authorization: { _: 'auth.authorization', user: { firstName: 'Static User' } },
      })
      expect(await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(issuerKey.authKeyId).toString('hex'),
      })).toMatchObject([{ platformId: 'static', platformSessionId: accountA.session.id }])
      expect(await callRpc(issuer, issuerKey, issuerSession, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 1, hash: Long.ZERO,
      }, 6)).toMatchObject({ _: expect.stringMatching(/^messages\.dialogs/) })

      const second = await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 8)
      const secondUrl = `tg://login?token=${Buffer.from(second.token).toString('base64url')}`
      expect((await fetch(approvalUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: secondUrl }),
      })).status).toBe(200)
      expect(await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.importLoginToken', token: second.token,
      }, 10)).toMatchObject({ _: 'auth.loginTokenSuccess' })

      const switchToken = await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 12)
      const switchUrl = `http://127.0.0.1:${ctx.server.port}/api/login-tokens/static-b/approve`
      expect((await fetch(switchUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tg://login?token=${Buffer.from(switchToken.token).toString('base64url')}` }),
      })).status).toBe(200)
      expect(await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.importLoginToken', token: switchToken.token,
      }, 14)).toMatchObject({ _: 'mt_rpc_error', errorMessage: 'AUTH_KEY_ALREADY_BOUND' })
      expect(await callRpc(issuer, issuerKey, issuerSession, {
        _: 'auth.importLoginToken', token: switchToken.token,
      }, 15)).toMatchObject({ _: 'mt_rpc_error', errorMessage: 'AUTH_KEY_ALREADY_BOUND' })
      expect(await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(issuerKey.authKeyId).toString('hex'),
      })).toMatchObject([{ platformId: 'static', platformSessionId: accountA.session.id }])
      expect(accountB.session.id).not.toBe(accountA.session.id)
      expect(await callRpc(issuer, issuerKey, issuerSession, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 1, hash: Long.ZERO,
      }, 16)).toMatchObject({ _: expect.stringMatching(/^messages\.dialogs/) })
    } finally {
      disposeDebug()
      other?.close()
      issuer?.close()
      await stop()
    }
  }, 30_000)

  it('notifies only the connection that issued the approved replacement token', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    const debugEvents: MtprotoDebugEvent[] = []
    const disposeDebug = ctx.on('mtproto/debug', event => debugEvents.push(event))
    let first: TestClient | undefined
    let second: TestClient | undefined
    try {
      await waitForPlatformLogin(ctx, 'static')
      first = await TestClient.connect(port)
      const key = await doClientHandshake(first, pubKey)
      const firstSession = Long.fromInt(0x77331130)
      const firstToken = await callRpc(first, key, firstSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 2)
      const firstConnectionId = debugEvents.find((event) => (
        event.direction === 'client->server'
        && event.phase === 'connection'
        && (event.payload as { _?: string })._ === 'connection_opened'
      ))?.connectionId
      expect(firstConnectionId).toBeTruthy()

      second = await TestClient.connect(port)
      const secondSession = Long.fromInt(0x77331131)
      const secondToken = await callRpc(second, key, secondSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 4)
      expect(secondToken.token).not.toEqual(firstToken.token)
      const secondConnectionId = debugEvents.filter((event) => (
        event.direction === 'client->server'
        && event.phase === 'connection'
        && (event.payload as { _?: string })._ === 'connection_opened'
      )).at(-1)?.connectionId
      expect(secondConnectionId).toBeTruthy()
      ctx.mtproto.sendUpdateToAuthKey(key.authKeyId, {
        _: 'updateShort', update: { _: 'updateConfig' }, date: nowSec(),
      })
      expect(await readPush(first, key)).toMatchObject({
        _: 'updateShort', update: { _: 'updateConfig' },
      })

      debugEvents.length = 0
      const approvalUrl = `http://127.0.0.1:${ctx.server.port}/api/login-tokens/static/approve`
      expect((await fetch(approvalUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tg://login?token=${Buffer.from(secondToken.token).toString('base64url')}` }),
      })).status).toBe(200)
      expect(await readPush(second, key)).toMatchObject({
        _: 'updateShort', update: { _: 'updateLoginToken' },
      })
      expect(debugEvents.filter((event) => (
        event.direction === 'server->client'
        && (event.payload as { _?: string })._ === 'updateShort'
      )).map(event => event.connectionId)).toEqual([secondConnectionId])
      expect(secondConnectionId).not.toBe(firstConnectionId)

      expect(await callRpc(second, key, secondSession, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 6)).toMatchObject({ _: 'auth.loginTokenSuccess' })
    } finally {
      disposeDebug()
      second?.close()
      first?.close()
      await stop()
    }
  }, 30_000)

  it('serializes concurrent first bindings from two connections sharing an auth key', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let first: TestClient | undefined
    let second: TestClient | undefined
    try {
      const accountA = await waitForPlatformLogin(ctx, 'static')
      ctx.imPlatform.register(new staticPlatformPlugin.StaticPlatform({ instanceId: 'second' }), 'static-b')
      const accountB = await waitForPlatformLogin(ctx, 'static-b')
      first = await TestClient.connect(port)
      const key = await doClientHandshake(first, pubKey)
      second = await TestClient.connect(port)
      const firstSession = Long.fromInt(0x77331124)
      const secondSession = Long.fromInt(0x77331125)
      const [firstCode, secondCode] = await Promise.all([
        callRpc(first, key, firstSession, {
          _: 'auth.sendCode', phoneNumber: `+${accountA.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
          settings: { _: 'codeSettings' },
        }, 2),
        callRpc(second, key, secondSession, {
          _: 'auth.sendCode', phoneNumber: `+${accountB.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
          settings: { _: 'codeSettings' },
        }, 2),
      ])
      const results = await Promise.all([
        callRpc(first, key, firstSession, {
          _: 'auth.signIn', phoneNumber: accountA.auth.virtualPhone, phoneCodeHash: firstCode.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(accountA.auth.totpSecret),
        }, 4),
        callRpc(second, key, secondSession, {
          _: 'auth.signIn', phoneNumber: accountB.auth.virtualPhone, phoneCodeHash: secondCode.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(accountB.auth.totpSecret),
        }, 4),
      ])
      expect(results.filter(result => result._ === 'auth.authorization')).toHaveLength(1)
      expect(results.filter(result => result.errorMessage === 'AUTH_KEY_ALREADY_BOUND')).toHaveLength(1)
      const [binding] = await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(key.authKeyId).toString('hex'),
      })
      expect(binding).toMatchObject(results[0]!._ === 'auth.authorization'
        ? { platformId: 'static', platformSessionId: accountA.session.id }
        : { platformId: 'static-b', platformSessionId: accountB.session.id })
    } finally {
      second?.close()
      first?.close()
      await stop()
    }
  }, 30_000)

  it('rolls back a newly created binding when authorization initialization fails', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const account = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const session = Long.fromInt(0x77331126)
      const sent = await callRpc(client, key, session, {
        _: 'auth.sendCode', phoneNumber: `+${account.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      const getUser = vi.spyOn(bridge.MessageStore.prototype, 'getUser').mockResolvedValueOnce(undefined)
      const upsertUser = vi.spyOn(bridge.MessageStore.prototype, 'upsertUser')
        .mockRejectedValueOnce(new Error('initialization failed'))
      try {
        expect(await callRpc(client, key, session, {
          _: 'auth.signIn', phoneNumber: account.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(account.auth.totpSecret),
        }, 4)).toMatchObject({ _: 'mt_rpc_error', errorMessage: 'INTERNAL: initialization failed' })
      } finally {
        upsertUser.mockRestore()
        getUser.mockRestore()
      }
      expect(await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(key.authKeyId).toString('hex'),
      })).toEqual([])
      expect(await callRpc(client, key, session, {
        _: 'auth.signIn', phoneNumber: account.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(account.auth.totpSecret),
      }, 6)).toMatchObject({ _: 'auth.authorization' })
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('signs in through the two-step verification password after entering 000000', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const account = await waitForPlatformLogin(ctx, 'static')
      // Rows migrated before the column existed carry the column default '{}'.
      await ctx.database.set('mtproto_auth_session', { id: account.auth.id }, {
        passwordSrp: {},
      })
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const session = Long.fromInt(0x77331127)
      await callRpc(client, key, session, {
        _: 'auth.sendCode', phoneNumber: `+${account.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)

      const emptyInfo = await callRpc(client, key, session, { _: 'account.getPassword' }, 4)
      expect(emptyInfo).toMatchObject({ _: 'account.password', hasPassword: false })
      expect(await callRpc(client, key, session, {
        _: 'auth.signIn', phoneNumber: account.auth.virtualPhone,
        phoneCodeHash: `hash_${account.auth.id}`,
        phoneCode: '000000',
      }, 6)).toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'PHONE_CODE_INVALID' })

      await ctx.database.set('mtproto_auth_session', { id: account.auth.id }, {
        passwordSrp: await bridge.generateSrpVerifier('e2e-password'),
      })
      const passwordInfo = await callRpc(client, key, session, { _: 'account.getPassword' }, 8)
      expect(passwordInfo).toMatchObject({ _: 'account.password', hasPassword: true })
      expect(passwordInfo.currentAlgo).toMatchObject({
        _: 'passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow', g: 3,
      })

      expect(await callRpc(client, key, session, {
        _: 'auth.signIn', phoneNumber: account.auth.virtualPhone,
        phoneCodeHash: `hash_${account.auth.id}`,
        phoneCode: '000000',
      }, 10)).toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'SESSION_PASSWORD_NEEDED' })
      // Five-digit clients ask for 00000 instead; any all-zero code opts in.
      expect(await callRpc(client, key, session, {
        _: 'auth.signIn', phoneNumber: account.auth.virtualPhone,
        phoneCodeHash: `hash_${account.auth.id}`,
        phoneCode: '00000',
      }, 12)).toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'SESSION_PASSWORD_NEEDED' })

      const wrongCheck = await computeSrpParams(crypto, passwordInfo, 'wrong-password')
      expect(await callRpc(client, key, session, {
        _: 'auth.checkPassword', password: wrongCheck,
      }, 14)).toMatchObject({ _: 'mt_rpc_error', errorCode: 400, errorMessage: 'PASSWORD_HASH_INVALID' })

      const check = await computeSrpParams(crypto, passwordInfo, 'e2e-password')
      expect(await callRpc(client, key, session, {
        _: 'auth.checkPassword', password: check,
      }, 16)).toMatchObject({ _: 'auth.authorization', user: { self: true } })
      expect(await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(key.authKeyId).toString('hex'),
      })).toMatchObject([
        { platformId: 'static', platformSessionId: account.session.id },
      ])
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('authorizes an Android media DC connection and downloads a peer avatar', async () => {
    const { ctx, port, pubKey, stop } = await startApp({
      bridgeConfig: {
        dcId: 1, serverHost: '10.20.30.40', serverPort: 8443,
        altEndpoints: [
          '10.20.30.41:9443',
          '10.20.30.42:10443',
        ],
      },
    })
    let mainClient: TestClient | undefined
    let mediaClient: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      mainClient = await TestClient.connect(port)
      const mainKey = await doClientHandshake(mainClient, pubKey)
      const mainSid = new Long(0x76543200, 0x4abc, false)

      expect(await callRpc(mainClient, mainKey, mainSid, { _: 'help.getConfig' }, 2)).toMatchObject({
        _: 'config',
        thisDc: 1,
        webfileDcId: 1,
        dcOptions: [
          { _: 'dcOption', id: 1, ipAddress: '10.20.30.40', port: 8443, tcpoOnly: true, static: true },
          { _: 'dcOption', id: 1, ipAddress: '10.20.30.41', port: 9443, tcpoOnly: true, static: true },
          { _: 'dcOption', id: 1, ipAddress: '10.20.30.42', port: 10443, tcpoOnly: true, static: true },
        ],
      })

      const sent = await callRpc(mainClient, mainKey, mainSid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 4)
      expect(await callRpc(mainClient, mainKey, mainSid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 6)).toMatchObject({ _: 'auth.authorization' })

      const exported = await callRpc(mainClient, mainKey, mainSid, {
        _: 'auth.exportAuthorization', dcId: 1,
      }, 8)
      expect(exported).toMatchObject({
        _: 'auth.exportedAuthorization', id: expect.anything(), bytes: expect.any(Uint8Array),
      })
      expect(await ctx.mtproto.dispatch({
        connection: {} as never,
        apiLayer: null,
        authKeyId: null,
        sessionId: Long.ZERO,
        isAuthorized: false,
        sendUpdate: () => {},
        getPlatformData: <T>() => undefined as T,
        setPlatformData: () => {},
      }, { _: 'auth.importAuthorization', id: exported.id, bytes: exported.bytes } as never)).toMatchObject({
        _: 'mt_rpc_error', errorCode: 401, errorMessage: 'AUTH_KEY_UNREGISTERED',
      })

      mediaClient = await TestClient.connect(port)
      const mediaKey = await doClientHandshake(mediaClient, pubKey)
      const mediaSid = new Long(0x76543201, 0x4abc, false)
      expect(await callRpc(mediaClient, mediaKey, mediaSid, {
        _: 'auth.importAuthorization', id: exported.id, bytes: exported.bytes,
      }, 2)).toMatchObject({ _: 'auth.authorization', user: { self: true } })

      const [binding] = await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(mediaKey.authKeyId).toString('hex'),
      })
      expect(binding).toMatchObject({
        platformId: 'static', platformSessionId: platformLogin.session.id,
      })

      const contacts = await callRpc(mediaClient, mediaKey, mediaSid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 4)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      expect(alice).toMatchObject({
        _: 'user', accessHash: Long.ONE,
        photo: { _: 'userProfilePhoto', dcId: 1 },
      })
      const avatar = await callRpc(mediaClient, mediaKey, mediaSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerUser', userId: alice.id, accessHash: alice.accessHash },
          photoId: alice.photo.photoId,
        },
      }, 6)
      expect([...avatar.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

      expect(await callRpc(mediaClient, mediaKey, mediaSid, {
        _: 'auth.importAuthorization', id: exported.id, bytes: exported.bytes,
      }, 8)).toMatchObject({
        _: 'mt_rpc_error', errorCode: 400, errorMessage: 'AUTH_BYTES_INVALID',
      })
    } finally {
      mainClient?.close()
      mediaClient?.close()
      await stop()
    }
  }, 15_000)

  it('returns RPC errors for unsupported Android built-in sticker sets', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x7654320f, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      const requests = [
        { _: 'messages.getStickerSet', stickerset: { _: 'inputStickerSetDice', emoticon: '🎲' }, hash: 0 },
        { _: 'messages.getStickerSet', stickerset: { _: 'inputStickerSetEmojiDefaultStatuses' }, hash: 0 },
        { _: 'messages.getStickerSet', stickerset: { _: 'inputStickerSetEmojiDefaultTopicIcons' }, hash: 0 },
      ]
      for (let index = 0; index < requests.length; index++) {
        expect(await callRpc(client, key, sid, requests[index]!, 6 + index * 2)).toMatchObject({
          _: 'mt_rpc_error', errorCode: 400, errorMessage: 'STICKERSET_INVALID',
        })
      }

      // Resource-backed built-ins still return a complete set, proving the
      // unsupported fallback does not shadow the supported animated emoji pack.
      expect(await callRpc(client, key, sid, {
        _: 'messages.getStickerSet', stickerset: { _: 'inputStickerSetAnimatedEmoji' }, hash: 0,
      }, 12)).toMatchObject({ _: 'messages.stickerSet', set: { _: 'stickerSet' } })
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('keeps the authorization user and self lookups on one Telegram ID', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    let media: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x7654321e, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      const authorization = await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      expect(authorization).toMatchObject({
        _: 'auth.authorization', user: {
          self: true, premium: true, phone: platformLogin.auth.virtualPhone,
        },
      })

      const selfUsers = await callRpc(client, key, sid, {
        _: 'users.getUsers', id: [{ _: 'inputUserSelf' }],
      }, 6)
      const selfFull = await callRpc(client, key, sid, {
        _: 'users.getFullUser', id: { _: 'inputUserSelf' },
      }, 8)
      expect(selfUsers).toMatchObject([{
        _: 'user', id: authorization.user.id, self: true, premium: true,
        phone: platformLogin.auth.virtualPhone,
      }])
      expect(selfFull).toMatchObject({
        _: 'users.userFull', fullUser: { _: 'userFull', id: authorization.user.id },
        users: [{
          _: 'user', id: authorization.user.id, self: true, premium: true,
          phone: platformLogin.auth.virtualPhone,
        }],
      })

      const exported = await callRpc(client, key, sid, { _: 'auth.exportAuthorization', dcId: 2 }, 10)
      media = await TestClient.connect(port)
      const mediaKey = await doClientHandshake(media, pubKey)
      const mediaSid = new Long(0x7654321d, 0x4abc, false)
      const imported = await callRpc(media, mediaKey, mediaSid, {
        _: 'auth.importAuthorization', id: exported.id, bytes: exported.bytes,
      }, 12)
      const importedFull = await callRpc(media, mediaKey, mediaSid, {
        _: 'users.getFullUser', id: { _: 'inputUserSelf' },
      }, 14)
      expect(imported).toMatchObject({ _: 'auth.authorization', user: {
        id: authorization.user.id, self: true, premium: true,
        phone: platformLogin.auth.virtualPhone,
      } })
      expect(importedFull).toMatchObject({
        _: 'users.userFull', fullUser: { _: 'userFull', id: authorization.user.id },
        users: [{
          _: 'user', id: authorization.user.id, self: true, premium: true,
          phone: platformLogin.auth.virtualPhone,
        }],
      })
    } finally {
      media?.close()
      client?.close()
      await stop()
    }
  })

  it('serves every optional RPC observed in the Telegram Android layer-228 capture', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x7654321f, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      const self = { _: 'inputPeerSelf' }
      const calls: Array<[object, unknown]> = [
        [{ _: 'account.getAutoDownloadSettings' }, {
          _: 'account.autoDownloadSettings',
          low: { _: 'autoDownloadSettings', photoSizeMax: 1_048_576, videoSizeMax: 512_000 },
          medium: { _: 'autoDownloadSettings', videoSizeMax: 10_485_760 },
          high: { _: 'autoDownloadSettings', videoSizeMax: 15_728_640, fileSizeMax: 3_145_728 },
        }],
        [{ _: 'messages.getEmojiKeywords', langCode: 'zh-hans' }, {
          _: 'emojiKeywordsDifference', langCode: 'zh-hans', keywords: [],
        }],
        [{ _: 'messages.getOnlines', peer: self }, { _: 'chatOnlines', onlines: 0 }],
        [{
          _: 'messages.getSavedHistory', peer: self, offsetId: 0, offsetDate: 0,
          addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
        }, { _: 'messages.messages', messages: [] }],
        [{
          _: 'messages.getMessageReadParticipants', peer: self, msgId: 1,
        }, []],
        [{
          _: 'messages.getSearchCounters', peer: self,
          filters: [{ _: 'inputMessagesFilterPhotos' }, { _: 'inputMessagesFilterVideo' }],
        }, [
          { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterPhotos' }, count: 0 },
          { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterVideo' }, count: 0 },
        ]],
        [{
          _: 'messages.reportReadMetrics', peer: self, metrics: [],
        }, { _: 'boolTrue' }],
        [{
          _: 'channels.getChannelRecommendations',
        }, { _: 'messages.chats', chats: [] }],
        [{
          _: 'payments.getSavedStarGifts', peer: self, offset: '', limit: 100,
        }, { _: 'payments.savedStarGifts', count: 0, gifts: [] }],
        [{
          _: 'payments.getStarGiftCollections', peer: self, hash: Long.ZERO,
        }, { _: 'payments.starGiftCollections', collections: [] }],
        [{
          _: 'stories.getAlbums', peer: self, hash: Long.ZERO,
        }, { _: 'stories.albums', albums: [] }],
        [{
          _: 'stories.getPeerMaxIDs', id: [self, self],
        }, [{ _: 'recentStory' }, { _: 'recentStory' }]],
        [{
          _: 'premium.getBoostsStatus', peer: self,
        }, { _: 'premium.boostsStatus', level: 0, currentLevelBoosts: 0, boosts: 0 }],
      ]

      for (let index = 0; index < calls.length; index++) {
        const [request, expected] = calls[index]!
        const response = await callRpc(client, key, sid, request, 6 + index * 2)
        expect(response).toMatchObject(expected as object)
        expect(response?._).not.toBe('mt_rpc_error')
      }

      // The Android fast-upload patch probes with the V2/V3 constructors
      // (0xf75adc0f / 0xf75adc10) before uploading any part. These must route
      // to the bridge and answer Bool, never METHOD_NOT_IMPLEMENTED — the
      // client treats that error as a lost response and the upload stalls at 0%.
      const crossgramGenerated = new Function(`${generateWriterCodeForTlEntries(
        parseTlToEntries(CROSSGRAM_API_SCHEMA),
        { variableName: 'm', includePrelude: true, includeStaticSizes: true },
      )};return m`)() as TlWriterMap
      const crossgramWriters = Object.assign(Object.create(null), __tlWriterMap, crossgramGenerated) as TlWriterMap
      const crossgramMaps: ClientMaps = {
        layer: CURRENT_API_LAYER, write: crossgramWriters, read: __tlReaderMap,
      }
      let sub = 6 + calls.length * 2
      for (const probe of ['crossgram.prepareMediaUploadV2', 'crossgram.prepareMediaUploadV3'] as const) {
        expect(await callRpc(client, key, sid, {
          _: probe,
          peer: self, fileId: Long.fromNumber(9_005), name: 'probe.jpg', size: Long.fromNumber(4),
          kind: 'image', mimeType: 'image/jpeg',
          md5: new Uint8Array(16), sha1: new Uint8Array(20), sha1Checkpoints: new Uint8Array(0),
          file10mMd5: new Uint8Array(16), width: 0, height: 0, duration: 0,
          thumbnail: new Uint8Array(0), thumbnailWidth: 0, thumbnailHeight: 0,
        }, sub += 2, crossgramMaps)).toEqual({ _: 'boolFalse' })
      }
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('pages desktop shared media in both directions across the legacy 30-bit sentinel', async () => {
    const conversation: bridge.IMConversation = { id: 'media-pages', kind: 'group', title: 'Shared media pages' }
    const messages: bridge.IMMessage[] = Array.from({ length: 125 }, (_, index) => ({
      id: `media-${index}`, conversationId: conversation.id, senderId: 'self', timestamp: 1_790_000_000 + index,
      content: { parts: [
        { type: 'text', text: `media ${index}` },
        { type: 'media', media: { id: `photo-${index}`, kind: 'image', name: `${index}.png`,
          mimeType: 'image/png', size: 10, width: 10, height: 10, locator: { index } } },
        { type: 'media', media: { id: `video-${index}`, kind: 'file', name: `${index}.mp4`,
          mimeType: 'video/mp4', size: 10, width: 10, height: 10, locator: { index } } },
        { type: 'media', media: { id: `file-${index}`, kind: 'file', name: `${index}.pdf`,
          mimeType: 'application/pdf', size: 10, locator: { index } } },
      ] },
    }))
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() { return { credentials: {}, user: { id: 'self', firstName: 'Media pages' } } },
      async subscribe() { return () => {} },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0 }] } },
      async getHistory() { return { messages: messages.slice().reverse() } },
      async getUser(_session, id) { return { id, firstName: 'Media pages' } },
      async sendMessage() { throw new Error('unused') },
    }
    const platformId = 'media-pages-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    let client: TestClient | undefined
    try {
      const login = await waitForPlatformLogin(ctx, platformId)
      await new MessageStore(ctx.database).ingestMany({
        ...login.session, platformSessionId: login.session.id,
      }, conversation, messages, { allocation: 'history' })
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543212, 0x4abd, false)
      let sub = 0
      const rpc = (request: object) => callRpc(client!, key, sid, request, sub += 2)
      const sent = await rpc({
        _: 'auth.sendCode', phoneNumber: '+' + login.auth.virtualPhone, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      })
      await rpc({
        _: 'auth.signIn', phoneNumber: login.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(login.auth.totpSecret),
      })
      const dialogs = await rpc({
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      })
      const peer = { _: 'inputPeerChannel', channelId: dialogs.chats[0].id, accessHash: Long.ZERO }
      for (const type of ['inputMessagesFilterPhotos', 'inputMessagesFilterVideo', 'inputMessagesFilterDocument']) {
        const search = (offsetId: number, addOffset = 0, limit = 100) => rpc({
          _: 'messages.search', peer, q: '', filter: { _: type }, minDate: 0, maxDate: 0,
          offsetId, addOffset, limit, maxId: 0, minId: 0, hash: Long.ZERO,
        })
        expect(await search(0, 0, 0)).toMatchObject({ count: 125, messages: [] })
        const first = await search(0x3fffffff, -50)
        expect(first).toMatchObject({ count: 125, offsetIdOffset: 0 })
        expect(first.messages).toHaveLength(100)
        expect(first.messages.every((message: any) => message.id > 0x3fffffff && message.date > 0)).toBe(true)
        const next = await search(first.messages.at(-1).id)
        expect(next).toMatchObject({ count: 125, offsetIdOffset: 100 })
        expect(next.messages).toHaveLength(25)
        expect(new Set([...first.messages, ...next.messages].map((message: any) => message.id)).size).toBe(125)
        // 抓包中不断重试的“当前最新 ID + 1，往更新方向取 100 条”必须明确返回顶部边界。
        const newer = await search(first.messages[0].id + 1, -100)
        expect(newer).toMatchObject({ count: 125, offsetIdOffset: 0 })
        expect(newer.messages.map((message: any) => message.id)).toEqual(first.messages.map((message: any) => message.id))
        const end = await search(next.messages.at(-1).id)
        expect(end).toMatchObject({ count: 125, offsetIdOffset: 125, messages: [] })
        if (type === 'inputMessagesFilterVideo') {
          expect(first.messages[0].media.document.attributes).toEqual(expect.arrayContaining([
            expect.objectContaining({ _: 'documentAttributeVideo' }),
          ]))
        }
      }
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('discovers QQ Archive through pinned dialogs over an authenticated desktop connection', async () => {
    const conversation: bridge.IMConversation = {
      id: 'desktop-archive', kind: 'group', title: 'Archived group', metadata: { qqGroupMsgMask: 2 },
    }
    const message: bridge.IMMessage = {
      id: 'archive-preview', conversationId: conversation.id, senderId: 'self', timestamp: 1_700_000_000,
      content: { parts: [{ type: 'text', text: 'Archived preview' }] },
    }
    const platform: bridge.IMPlatform = {
      platformKind: 'qq',
      capabilities: {
        history: true,
        sync: {
          mute: { read: true, write: true, group: true },
          archive: { read: true, write: true, group: true, couplesArchiveWithMute: true },
        },
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() { return { credentials: {}, user: { id: 'self', firstName: 'Archive test', metadata: { qq: '123456789' } } } },
      async subscribe() { return () => {} },
      async getDialogs(_session, query) {
        return {
          dialogs: query?.afterId ? [] : [{
            conversation, unreadCount: 2, lastMessage: message,
            state: { archived: true, mute: { muted: true } },
          }],
          total: 1,
        }
      },
      async getHistory() { return { messages: [message] } },
      async getUser(_session, id) { return { id, firstName: 'Archive test' } },
      async sendMessage() { throw new Error('unused') },
    }
    const platformId = 'desktop-archive-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    let client: TestClient | undefined
    try {
      const login = await waitForPlatformLogin(ctx, platformId)
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543210, 0x4abd, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+' + login.auth.virtualPhone, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: login.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(login.auth.totpSecret),
      }, 4)
      const pinned = await callRpc(client, key, sid, { _: 'messages.getPinnedDialogs', folderId: 0 }, 6)
      expect(pinned.dialogs).toHaveLength(1)
      expect(pinned.dialogs[0]).toMatchObject({
        _: 'dialogFolder', pinned: true, folder: { id: 1 }, unreadMutedPeersCount: 1, unreadMutedMessagesCount: 2,
      })
      const archive = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: pinned.dialogs[0].folder.id,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 20, hash: Long.ZERO,
      }, 8)
      expect(archive.dialogs).toMatchObject([{
        _: 'dialog', folderId: 1, peer: pinned.dialogs[0].peer, topMessage: pinned.dialogs[0].topMessage,
      }])
      expect(await callRpc(client, key, sid, { _: 'messages.getPinnedDialogs', folderId: 1 }, 10))
        .toMatchObject({ dialogs: [] })
      const refreshed = await callRpc(client, key, sid, {
        _: 'messages.getPeerDialogs', peers: [{ _: 'inputDialogPeerFolder', folderId: 1 }],
      }, 12)
      expect(refreshed.dialogs).toMatchObject([{ _: 'dialogFolder', folder: { id: 1 } }])
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('serves a parseable dialog list with inline keyboards to a layer 228 desktop client', async () => {
    const conversation: bridge.IMConversation = {
      id: 'buttons-room', kind: 'group', title: 'Buttons room',
    }
    const message: bridge.IMMessage = {
      id: 'buttons-message', conversationId: conversation.id, senderId: 'alice',
      sender: { id: 'alice', firstName: 'Alice' }, timestamp: 1_700_001_000,
      content: {
        parts: [{ type: 'text', text: 'CrossGram 平台管理助手\n\n查看服务器状态。' }],
        inlineKeyboard: {
          rows: [{
            buttons: [
              { type: 'url', text: 'Status', url: 'https://example.com/status', style: 'primary' },
              { type: 'callback', text: 'Refresh', data: 'refresh' },
            ],
          }],
        },
      },
    }
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() { return { credentials: {}, user: { id: 'self', firstName: 'Buttons User' } } },
      async subscribe() { return () => {} },
      async getDialogs() { return { dialogs: [{ conversation, unreadCount: 0, lastMessage: message }], total: 1 } },
      async getHistory() { return { messages: [message] } },
      async getUser(_session, id) { return id === 'alice' ? { id, firstName: 'Alice' } : { id, firstName: id } },
      async sendMessage() { throw new Error('sending is disabled for the inline keyboard e2e platform') },
    }
    const platformId = 'inline-keyboard-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    let client: TestClient | undefined
    try {
      const login = await waitForPlatformLogin(ctx, platformId)
      const legacyRead = getApiLayerReaderMap(228)
      expect(legacyRead).not.toBeNull()
      // A patched desktop build negotiates layer 228, which cannot decode the
      // layer-229 keyboardInlineButtonRow constructor.
      const maps = {
        layer: 228,
        write: getApiLayerWriterMap(__tlWriterMap, 228),
        read: legacyRead!,
      }
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x77889900, 0x11223344)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+' + login.auth.virtualPhone, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2, maps)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: login.auth.virtualPhone, phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(login.auth.totpSecret),
      }, 4, maps)

      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0, offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 20, hash: Long.ZERO,
      }, 6, maps)

      expect(dialogs.chats).toMatchObject([{ _: 'channel', title: 'Buttons room' }])
      const preview = dialogs.messages.find((item: any) => item.message?.includes('平台管理助手'))
      expect(preview).toBeTruthy()
      expect(preview.replyMarkup).toMatchObject({
        _: 'replyInlineMarkup',
        rows: [{
          _: 'keyboardButtonRow',
          buttons: [
            { _: 'keyboardButtonUrl', text: 'Status', url: 'https://example.com/status' },
            { _: 'keyboardButtonCallback', text: 'Refresh' },
          ],
        }],
      })
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('keeps users seen only in dialogs out of MTProto contacts', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543210, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      const contacts = await callRpc(client, key, sid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 6)
      expect(contacts.users.map((user: any) => user.firstName)).toEqual(['Alice', 'Bob'])
      expect(contacts.users.every((user: any) => user.contact && user.mutualContact)).toBe(true)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      await expect(callRpc(client, key, sid, {
        _: 'users.getFullUser',
        id: { _: 'inputUser', userId: alice.id, accessHash: Long.ZERO },
      }, 7)).resolves.toMatchObject({
        _: 'users.userFull',
        fullUser: { _: 'userFull', id: alice.id, about: 'Static Alice signature' },
      })
      await expect(callRpc(client, key, sid, {
        _: 'users.getFullUser', id: { _: 'inputUserSelf' },
      }, 8)).resolves.toMatchObject({
        _: 'users.userFull',
        fullUser: { _: 'userFull', about: 'Static self signature' },
        users: [{ _: 'user', self: true, firstName: 'Static User' }],
      })

      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 10)
      const users = new Map(dialogs.users.map((user: any) => [user.firstName, user]))
      expect(users.get('Alice')).toMatchObject({ contact: true, mutualContact: true })
      expect(users.get('Bob')).toMatchObject({ contact: true, mutualContact: true })
      expect(users.get('Carol')).toMatchObject({ contact: false, mutualContact: false })
      expect(users.get('Mirror User')).toMatchObject({ contact: false, mutualContact: false })
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('preserves contact flags in live message updates and difference replay for Contacts-only folders', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    let secondClient: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      const staticPlatform = ctx.imPlatform.require('static')
      staticPlatform.getContacts = async () => ({
        users: [
          { id: 'alice', firstName: 'Alice', username: 'alice' },
          { id: 'bob', firstName: 'Bob', username: 'bob' },
        ],
      })
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543211, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      // Establish update state and create a Contacts-only folder without calling getContacts/getDialogs first.
      const initialState = await callRpc(client, key, sid, { _: 'updates.getState' }, 6)
      await callRpc(client, key, sid, {
        _: 'messages.updateDialogFilter',
        id: 2,
        filter: {
          _: 'dialogFilter',
          id: 2,
          title: { _: 'textWithEntities', text: 'Friends', entities: [] },
          contacts: true,
          excludeArchived: true,
          pinnedPeers: [],
          includePeers: [],
          excludePeers: [],
        },
      }, 8)

      const pushedUpdates: any[] = []
      ctx.on('mtproto/debug', (event) => {
        if (event.direction === 'server->client' && (event.payload as { _?: string })?._ === 'updates') {
          pushedUpdates.push(event.payload)
        }
      })

      const sessionObj: bridge.PlatformSession = {
        platformId: platformLogin.session.platformId,
        platformSessionId: platformLogin.session.id,
        userId: platformLogin.session.userId,
        credentials: platformLogin.session.credentials,
        metadata: platformLogin.session.metadata,
        virtualPhone: platformLogin.auth.virtualPhone,
      }
      const now = nowSec()
      await ctx.imPlatform.ingestLocalEvent(sessionObj, {
        type: 'message',
        conversation: { id: 'alice', kind: 'direct', title: 'Alice' },
        message: {
          id: 'live-contact-dm-1',
          conversationId: 'alice',
          senderId: 'alice',
          sender: { id: 'alice', firstName: 'Alice' },
          timestamp: now,
          content: { parts: [{ type: 'text', text: 'live ping from contact' }] },
        },
      })
      await ctx.imPlatform.ingestLocalEvent(sessionObj, {
        type: 'message',
        conversation: { id: 'carol', kind: 'direct', title: 'Carol' },
        message: {
          id: 'live-stranger-dm-1',
          conversationId: 'carol',
          senderId: 'carol',
          sender: { id: 'carol', firstName: 'Carol' },
          timestamp: now + 1,
          content: { parts: [{ type: 'text', text: 'live ping from stranger' }] },
        },
      })

      await vi.waitFor(() => {
        const alicePushed = pushedUpdates.find((u) => u.users?.some((user: any) => user.firstName === 'Alice'))
        const carolPushed = pushedUpdates.find((u) => u.users?.some((user: any) => user.firstName === 'Carol'))
        expect(alicePushed).toBeDefined()
        expect(carolPushed).toBeDefined()
        expect(alicePushed.users.find((user: any) => user.firstName === 'Alice')).toMatchObject({
          firstName: 'Alice', contact: true, mutualContact: true,
        })
        expect(carolPushed.users.find((user: any) => user.firstName === 'Carol')).toMatchObject({
          firstName: 'Carol', contact: undefined, mutualContact: undefined,
        })
      })

      // A second device catching up via updates.getDifference also receives accurate contact flags.
      secondClient = await TestClient.connect(port)
      const secondKey = await doClientHandshake(secondClient, pubKey)
      const secondSid = new Long(0x76543212, 0x4abc, false)
      const secondCode = await callRpc(secondClient, secondKey, secondSid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(secondClient, secondKey, secondSid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: secondCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const diff = await callRpc(secondClient, secondKey, secondSid, {
        _: 'updates.getDifference', pts: initialState.pts, date: initialState.date, qts: 0,
      }, 6)
      const diffUsers = new Map(diff.users.map((user: any) => [user.firstName, user]))
      expect(diffUsers.get('Alice')).toMatchObject({ contact: true, mutualContact: true })
      expect(diffUsers.get('Carol')).toMatchObject({ contact: false, mutualContact: false })

      // Folder 2 (contacts-only) includes Alice and excludes non-contact Carol.
      const folderDialogs = await callRpc(secondClient, secondKey, secondSid, {
        _: 'messages.getDialogs', excludePinned: false, folderId: 2,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 8)
      const folderUsers = new Map(folderDialogs.users.map((user: any) => [user.firstName, user]))
      expect(folderUsers.get('Alice')).toMatchObject({ contact: true, mutualContact: true })
      expect(folderUsers.has('Carol')).toBe(false)
    } finally {
      secondClient?.close()
      client?.close()
      await stop()
    }
  }, 30_000)

  it('persists Telegram drafts inside the bridge without syncing them to the platform', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      const platform = ctx.imPlatform.require('static')
      const sendMessage = vi.spyOn(platform, 'sendMessage')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x7654322a, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      const requestDialogs = (messageId: number) => callRpc(client!, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' },
        limit: 100, hash: Long.ZERO,
      }, messageId)
      const initial = await requestDialogs(6)
      const alice = initial.users.find((user: any) => user.firstName === 'Alice')
      const peer = { _: 'inputPeerUser', userId: alice.id, accessHash: alice.accessHash }

      await expect(callRpc(client, key, sid, {
        _: 'messages.saveDraft', peer, noWebpage: true,
        message: 'bridge-side draft',
        entities: [{ _: 'messageEntityBold', offset: 0, length: 11 }],
      }, 8)).resolves.toEqual({ _: 'boolTrue' })
      expect(sendMessage).not.toHaveBeenCalled()

      const projected = await requestDialogs(10)
      const aliceDialog = projected.dialogs.find((dialog: any) =>
        dialog.peer._ === 'peerUser' && dialog.peer.userId === alice.id)
      expect(aliceDialog.draft).toMatchObject({
        _: 'draftMessage', noWebpage: true, message: 'bridge-side draft',
        entities: [{ _: 'messageEntityBold', offset: 0, length: 11 }],
      })

      const allDrafts = await callRpc(client, key, sid, { _: 'messages.getAllDrafts' }, 12)
      expect(allDrafts).toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateDraftMessage', peer: { _: 'peerUser', userId: alice.id },
          draft: { _: 'draftMessage', message: 'bridge-side draft' },
        }],
      })

      await expect(callRpc(client, key, sid, {
        _: 'messages.sendMessage', peer, message: 'consume local draft',
        randomId: Long.fromNumber(0x42), clearDraft: true,
      }, 14)).resolves.toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(0x42) },
          { _: 'updateNewMessage', message: { message: 'consume local draft' } },
        ],
      })
      expect(sendMessage).toHaveBeenCalledTimes(1)
      await expect(callRpc(client, key, sid, { _: 'messages.getAllDrafts' }, 16))
        .resolves.toMatchObject({ _: 'updates', updates: [] })
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('reconciles sends locally, suppresses same-auth echoes, and syncs forwards to another device', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    const debugEvents: MtprotoDebugEvent[] = []
    const disposeDebug = ctx.on('mtproto/debug', (event) => debugEvents.push(event))
    let requester: TestClient | undefined
    let parallel: TestClient | undefined
    let observer: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      requester = await TestClient.connect(port)
      const key = await doClientHandshake(requester, pubKey)
      const requesterSid = new Long(0x7654322b, 0x4abc, false)
      const sentCode = await callRpc(requester, key, requesterSid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(requester, key, requesterSid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sentCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(requester, key, requesterSid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const alice = dialogs.users.find((user: any) => user.firstName === 'Alice')
      const group = dialogs.chats.find((chat: any) => chat.title === 'Static QQ Group')
      expect(alice).toMatchObject({ _: 'user' })
      expect(group).toMatchObject({ _: 'channel' })

      parallel = await TestClient.connect(port)
      const parallelSid = new Long(0x7654322c, 0x4abc, false)
      await expect(callRpc(parallel, key, parallelSid, { _: 'updates.getState' }, 8))
        .resolves.toMatchObject({ _: 'updates.state' })
      const parallelConnectionId = debugEvents
        .filter((event) => event.phase === 'connection' && event.payload
          && (event.payload as { _?: string })._ === 'connection_opened')
        .at(-1)?.connectionId
      expect(parallelConnectionId).toBeTruthy()
      debugEvents.length = 0

      const confirmation = await callRpc(requester, key, requesterSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: alice.accessHash },
        message: 'single confirmation path', randomId: Long.fromNumber(0x43),
      }, 10)
      expect(confirmation).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(0x43) },
          { _: 'updateNewMessage', message: { out: true, message: 'single confirmation path' } },
        ],
      })

      const groupConfirmation = await callRpc(requester, key, requesterSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: group.accessHash },
        message: 'single group confirmation path', randomId: Long.fromNumber(0x44),
      }, 12)
      expect(groupConfirmation).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(0x44) },
          {
            _: 'updateNewChannelMessage',
            message: { out: true, message: 'single group confirmation path' },
          },
        ],
      })

      const echoedUpdates = debugEvents.filter((event) => {
        if (event.direction !== 'server->client' || event.connectionId !== parallelConnectionId) return false
        const payload = event.payload as { _?: string, updates?: Array<{ _?: string }> } | undefined
        return payload?._ === 'updates'
          && payload.updates?.some((update) =>
            update._ === 'updateNewMessage' || update._ === 'updateNewChannelMessage')
      })
      expect(echoedUpdates).toEqual([])

      observer = await TestClient.connect(port)
      const observerKey = await doClientHandshake(observer, pubKey)
      const observerSid = new Long(0x7654322d, 0x4abc, false)
      const observerCode = await callRpc(observer, observerKey, observerSid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 14)
      await callRpc(observer, observerKey, observerSid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: observerCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 16)
      await callRpc(observer, observerKey, observerSid, { _: 'updates.getState' }, 18)
      const bindings = await ctx.database.get('mtproto_auth_binding', {
        platformSessionId: platformLogin.session.id,
      })
      expect(bindings).toHaveLength(2)
      expect(bindings.map((binding) => binding.authKeyId)).toContain(
        Buffer.from(observerKey.authKeyId).toString('hex'),
      )
      debugEvents.length = 0

      const forwarded = await callRpc(requester, key, requesterSid, {
        _: 'messages.forwardMessages', fromPeer: { _: 'inputPeerEmpty' },
        id: [confirmation.updates[1].message.id], randomId: [Long.fromNumber(0x45)],
        toPeer: { _: 'inputPeerChannel', channelId: group.id, accessHash: group.accessHash },
      }, 20)
      expect(forwarded).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(0x45) },
          {
            _: 'updateNewChannelMessage',
            message: { out: true, message: 'single confirmation path' },
          },
        ],
      })
      await expect(readPush(observer, observerKey)).resolves.toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateNewChannelMessage',
          message: { out: true, message: 'single confirmation path' },
        }],
      })
    } finally {
      disposeDebug()
      observer?.close()
      parallel?.close()
      requester?.close()
      await stop()
    }
  }, 30_000)

  it('returns nonzero peer access hashes and serves user and channel avatars', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543219, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)

      const contacts = await callRpc(client, key, sid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 6)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      expect(alice).toMatchObject({
        _: 'user', accessHash: Long.ONE, photo: { _: 'userProfilePhoto', dcId: 1 },
      })

      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 8)
      expect(dialogs.users.every((user: any) => user.accessHash.equals(Long.ONE))).toBe(true)
      expect(dialogs.chats.every((chat: any) => chat._ !== 'channel' || chat.accessHash.equals(Long.ONE))).toBe(true)
      const group = dialogs.chats.find((chat: any) => chat.title === 'Static QQ Group')
      expect(group).toMatchObject({
        _: 'channel', accessHash: Long.ONE, photo: { _: 'chatPhoto', dcId: 1 },
      })

      const userAvatar = await callRpc(client, key, sid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerUser', userId: alice.id, accessHash: alice.accessHash },
          photoId: alice.photo.photoId,
        },
      }, 10)
      expect([...userAvatar.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

      const groupAvatar = await callRpc(client, key, sid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: group.accessHash },
          photoId: group.photo.photoId,
        },
      }, 12)
      expect([...groupAvatar.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('revalidates the same 100-message history page without duplicate persistence', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const getHistory = vi.spyOn(ctx.imPlatform.require('static'), 'getHistory')
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x76543211, 0x4abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const longHistoryGroup = dialogs.chats.find((chat: any) => chat.title === 'Group D - Long History')
      expect(longHistoryGroup).toMatchObject({ _: 'channel', megagroup: true })
      const request = {
        _: 'messages.getHistory' as const,
        peer: { _: 'inputPeerChannel' as const, channelId: longHistoryGroup.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }

      const first = await callRpc(client, key, sid, request, 8)
      expect(first.messages).toHaveLength(100)
      expect(first.messages[0].message).toBe('Group D history message 10000')
      const upstreamCallsAfterFirstPage = getHistory.mock.calls.length
      expect(upstreamCallsAfterFirstPage).toBeGreaterThan(0)
      const [conversation] = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: platformLogin.session.id, platformConversationId: 'group-d',
      })
      const persistedBefore = await ctx.database.get('mtproto_im_message', { conversationId: conversation.id })

      const databaseGet = vi.spyOn(ctx.database, 'get')
      const databaseSelect = vi.spyOn(ctx.database, 'select')
      const repeated = await callRpc(client, key, sid, request, 10)
      databaseGet.mockClear()
      databaseSelect.mockClear()
      const cached = await callRpc(client, key, sid, request, 12)
      const historyTables = new Set([
        'mtproto_im_message', 'mtproto_im_message_alias', 'mtproto_im_message_reaction',
        'mtproto_tl_message_part', 'mtproto_im_media',
      ])
      const cachedHistoryGets = databaseGet.mock.calls.filter(([table]) => historyTables.has(table))
      const cachedHistorySelects = databaseSelect.mock.calls.filter(([table]) => historyTables.has(table))
      const persistedAfter = await ctx.database.get('mtproto_im_message', { conversationId: conversation.id })

      expect(repeated.messages.map((item: any) => [item.id, item.message]))
        .toEqual(first.messages.map((item: any) => [item.id, item.message]))
      expect(cached.messages.map((item: any) => [item.id, item.message]))
        .toEqual(first.messages.map((item: any) => [item.id, item.message]))
      expect(persistedAfter).toHaveLength(persistedBefore.length)
      expect(getHistory).toHaveBeenCalledTimes(upstreamCallsAfterFirstPage + 2)
      expect(cachedHistoryGets.length + cachedHistorySelects.length).toBeGreaterThan(0)
    } finally {
      client?.close()
      await stop()
    }
  }, 30_000)

  it('logs in, resumes on a fresh connection, reads contacts/history, and sends a message', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_001_000_000)
    const { ctx, port, pubKey, stop } = await startApp()
    dbg('app started, mtproto port', port)
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      const phone = platformLogin.auth.virtualPhone
      dbg('platform supplied identity and bridge provisioned phone', phone)
      const accountEntry = await waitForWebuiRoute(ctx, '/platform-accounts')
      expect(accountEntry?.data).toMatchObject({
        accounts: [{
          platformId: 'static', platformKind: 'static', status: 'ready',
          displayName: 'Static User', username: 'static_user', userId: 'self',
          virtualPhone: `+${phone}`, loginCode: expect.stringMatching(/^\d{6}$/),
        }],
      })
      expect(JSON.stringify(accountEntry?.data)).not.toContain(platformLogin.auth.totpSecret)
      await assignStaticStickerPacksThroughDashboard(ctx, platformLogin.session.id)

      const avatarResponse = await fetch(`http://127.0.0.1:${ctx.server.port}/api/platforms/static/avatar`)
      expect(avatarResponse.status).toBe(200)
      expect(avatarResponse.headers.get('content-type')).toBe('image/png')
      expect([...new Uint8Array(await avatarResponse.arrayBuffer()).subarray(0, 8)])
        .toEqual([137, 80, 78, 71, 13, 10, 26, 10])

      const client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      dbg('handshake done, authKeyId', Buffer.from(key.authKeyId).toString('hex'))
      const sid = new Long(0x12345678, 0x1abc, false)

      const loginToken = await callRpc(client, key, sid, {
        _: 'auth.exportLoginToken', apiId: 1, apiHash: 'x', exceptIds: [],
      }, 2)
      expect(loginToken).toMatchObject({ _: 'auth.loginToken' })
      expect(loginToken.token).toHaveLength(32)

      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${phone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 4)
      dbg('sendCode result', sent._)
      expect(sent._).toBe('auth.sentCode')

      const auth = await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: phone,
        phoneCodeHash: (sent as any).phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 6)
      dbg('signIn result', auth._)
      expect(auth._).toBe('auth.authorization')
      expect((auth as any).user.firstName).toBe('Static User')
      const [binding] = await ctx.database.get('mtproto_auth_binding', {
        authKeyId: Buffer.from(key.authKeyId).toString('hex'),
      })
      expect(binding).toMatchObject({
        platformId: 'static', platformSessionId: platformLogin.session.id,
      })

      // Telegram Desktop opens a fresh main connection after login. Reuse only
      // the permanent auth key; all bridge identity and dialog ID maps must
      // follow it to this transport.
      client.close()
      const resumed = await TestClient.connect(port)
      const resumedSid = new Long(0x23456789, 0x2abc, false)

      // Post-login initial-sync calls (must not stall the client).
      const state = await callRpc(resumed, key, resumedSid, { _: 'updates.getState' }, 8)
      expect(state._).toBe('updates.state')
      const status = await callRpc(resumed, key, resumedSid, { _: 'account.updateStatus', offline: false }, 10)
      expect(status._).toBe('boolTrue')
      const filters = await callRpc(resumed, key, resumedSid, { _: 'messages.getDialogFilters' }, 12)
      expect(filters._).toBe('messages.dialogFilters')
      const countries = await callRpc(resumed, key, resumedSid, { _: 'help.getCountriesList', langCode: 'en', hash: 0 }, 14)
      expect(countries._).toBe('help.countriesList')
      const config = await callRpc(resumed, key, resumedSid, { _: 'help.getConfig' }, 15)
      expect(config).toMatchObject({
        _: 'config', thisDc: 1,
      })
      expect((config as any).dcOptions).toEqual([expect.objectContaining({
        id: 1, ipAddress: '127.0.0.1', port: 4430, tcpoOnly: true, static: true,
      })])
      dbg('post-login sync ok:', state._, status._, filters._, countries._)

      const contacts = await callRpc(resumed, key, resumedSid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 18)
      expect(contacts._).toBe('contacts.contacts')
      expect(contacts.users.map((user: any) => user.firstName)).toEqual(['Alice', 'Bob'])
      expect(contacts.users.every((user: any) => user.contact && user.mutualContact)).toBe(true)
      expect(contacts.users.every((user: any) => user.accessHash.equals(Long.ONE))).toBe(true)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      const bob = contacts.users.find((user: any) => user.firstName === 'Bob')
      const platformUsers = await ctx.database.get('mtproto_im_user', { platformId: 'static' })
      const selfRow = platformUsers.find(user => user.platformUserId === 'self')
      const aliceRow = platformUsers.find(user => user.platformUserId === 'alice')
      expect(selfRow).toMatchObject({
        id: (auth as any).user.id, firstName: 'Static User', username: 'static_user',
      })
      expect(aliceRow).toMatchObject({
        id: alice.id, firstName: 'Alice',
        avatar: expect.objectContaining({
          id: 'avatar:user:alice', locator: { mediaId: 'avatar:user:alice' },
        }),
      })
      expect(alice.photo).toMatchObject({ _: 'userProfilePhoto', dcId: 1 })
      const avatar = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerUser', userId: alice.id, accessHash: alice.accessHash },
          photoId: alice.photo.photoId,
        },
      }, 17)
      expect([...avatar.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

      const users = await callRpc(resumed, key, resumedSid, {
        _: 'users.getUsers',
        id: [{ _: 'inputUser', userId: alice.id, accessHash: Long.ZERO }],
      }, 18)
      expect(users).toMatchObject([{ _: 'user', id: alice.id, firstName: 'Alice' }])

      const fullUser = await callRpc(resumed, key, resumedSid, {
        _: 'users.getFullUser',
        id: { _: 'inputUser', userId: alice.id, accessHash: Long.ZERO },
      }, 20)
      expect(fullUser).toMatchObject({
        _: 'users.userFull',
        fullUser: { _: 'userFull', id: alice.id },
      })

      // Real reference-adapter data: every conversation kind, grouped media,
      // range download, direct history, and sends over the MTProto socket.
      const dialogs = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 22)
      expect(dialogs._).toBe('messages.dialogs')
      expect(dialogs.dialogs).toHaveLength(9)
      expect(dialogs.dialogs.map((dialog: any) => dialog.peer._)).toEqual([
        'peerChannel', 'peerChannel', 'peerChannel', 'peerChannel',
        'peerChannel', 'peerUser', 'peerUser', 'peerChannel', 'peerChannel',
      ])
      expect(new Set(dialogs.users.map((user: any) => user.firstName)))
        .toEqual(new Set(['Carol', 'Mirror User', 'Alice', 'Bob']))
      const dialogUsers = new Map(dialogs.users.map((user: any) => [user.firstName, user]))
      expect(dialogs.users.every((user: any) => user.accessHash.equals(Long.ONE))).toBe(true)
      expect(dialogUsers.get('Alice')).toMatchObject({ contact: true, mutualContact: true })
      expect(dialogUsers.get('Bob')).toMatchObject({ contact: true, mutualContact: true })
      expect(dialogUsers.get('Carol')).toMatchObject({ contact: false, mutualContact: false })
      expect(dialogUsers.get('Mirror User')).toMatchObject({ contact: false, mutualContact: false })
      expect(dialogs.chats.map((chat: any) => chat.title)).toEqual([
        'Group A - Live Mutations', 'Static QQ Group', 'Group C - Mirror Target',
        'Group B - Mirror Source', 'general', 'Reaction & Sticker Lab', 'Group D - Long History',
      ])
      expect(dialogs.chats.every((chat: any) => chat._ !== 'channel' || chat.accessHash.equals(Long.ONE))).toBe(true)
      const group = dialogs.chats.find((chat: any) => chat.title === 'Static QQ Group')
      expect(group).toMatchObject({ _: 'channel', megagroup: true, accessHash: Long.ONE })
      expect(group.photo).toMatchObject({ _: 'chatPhoto', dcId: 1 })
      const groupAvatar = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: group.accessHash },
          photoId: group.photo.photoId,
        },
      }, 23)
      expect([...groupAvatar.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
      const mirrorSourceGroup = dialogs.chats.find((chat: any) => chat.title === 'Group B - Mirror Source')
      const mirrorTargetGroup = dialogs.chats.find((chat: any) => chat.title === 'Group C - Mirror Target')
      const longHistoryGroup = dialogs.chats.find((chat: any) => chat.title === 'Group D - Long History')
      const reactionStickerLab = dialogs.chats.find((chat: any) => chat.title === 'Reaction & Sticker Lab')
      const generalChannel = dialogs.chats.find((chat: any) => chat.title === 'general')
      expect(generalChannel).toMatchObject({ _: 'channel', megagroup: true, forum: true })
      const [supportConversation] = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: platformLogin.session.id, platformConversationId: 'discord-support',
      })
      expect(supportConversation).toMatchObject({
        kind: 'channel', parentPlatformConversationId: 'discord-general', spacePlatformId: 'discord-guild',
      })

      const pinned = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getPinnedDialogs', folderId: 0,
      }, 24)
      expect(pinned).toMatchObject({
        _: 'messages.peerDialogs', dialogs: [], messages: [], chats: [], users: [],
        state: { _: 'updates.state', pts: 1 },
      })

      const aliceDialog = dialogs.dialogs.find((dialog: any) =>
        dialog.peer._ === 'peerUser' && dialog.peer.userId === alice.id)
      expect(aliceDialog).toMatchObject({ unreadCount: 1 })
      const peerDialogs = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getPeerDialogs',
        peers: [{
          _: 'inputDialogPeer',
          peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        }],
      }, 25)
      expect(peerDialogs).toMatchObject({
        _: 'messages.peerDialogs',
        dialogs: [{ peer: { _: 'peerUser', userId: alice.id }, unreadCount: 1 }],
        messages: [{ _: 'message', message: 'How are you?' }],
        users: expect.arrayContaining([
          expect.objectContaining({ _: 'user', id: alice.id, firstName: 'Alice' }),
        ]),
        state: { _: 'updates.state', pts: 1 },
      })
      const unreadWindow = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        offsetId: aliceDialog.readInboxMaxId, offsetDate: 0, addOffset: -25, limit: 50,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 26)
      expect(unreadWindow.messages.map((message: any) => message.message)).toEqual([
        'How are you?', 'Hey there!',
      ])

      const history = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 27)
      expect(history._).toBe('messages.messages')
      expect(history.messages.map((message: any) => message.message)).toEqual([
        'How are you?', 'Hey there!',
      ])
      expect(history.users.some((user: any) => user.self && user.firstName === 'Static User')).toBe(true)
      const [aliceConversation] = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: platformLogin.session.id, platformConversationId: 'alice',
      })
      const storedAliceMessages = await ctx.database.get('mtproto_im_message', {
        conversationId: aliceConversation.id,
      })
      expect(storedAliceMessages).toHaveLength(2)
      expect(storedAliceMessages.every(row => row.senderUserId === aliceRow!.id)).toBe(true)

      const getMessagesAdapter = ctx.imPlatform.require('static') as staticPlatformPlugin.StaticPlatform
      const getDialogsForMessage = vi.spyOn(getMessagesAdapter, 'getDialogs')
      const getHistoryForMessage = vi.spyOn(getMessagesAdapter, 'getHistory')
      const message = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getMessages',
        id: [{ _: 'inputMessageID', id: history.messages[0].id }],
      }, 28)
      expect(message._).toBe('messages.messages')
      expect(message.messages).toHaveLength(1)
      expect(message.messages[0]).toMatchObject({
        _: 'message', id: history.messages[0].id, message: 'How are you?',
      })
      expect(getDialogsForMessage).not.toHaveBeenCalled()
      expect(getHistoryForMessage).not.toHaveBeenCalled()
      getDialogsForMessage.mockRestore()
      getHistoryForMessage.mockRestore()
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.readHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        maxId: history.messages[0].id,
      }, 29)).toMatchObject({ _: 'messages.affectedMessages', ptsCount: 0 })
      const readStateAdapter = ctx.imPlatform.require('static') as staticPlatformPlugin.StaticPlatform
      await expect(readStateAdapter.getDialogs(bridge.sessionFromRow(platformLogin.session)))
        .resolves.toMatchObject({
          dialogs: expect.arrayContaining([
            expect.objectContaining({
              conversation: expect.objectContaining({ id: 'alice' }), unreadCount: 0,
            }),
          ]),
        })

      const groupHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 2,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 30)
      expect(groupHistory._).toBe('messages.messagesSlice')
      expect(groupHistory.messages.map((item: any) => item.message)).toEqual(['', 'Seeded image and file'])
      expect(groupHistory.messages.map((item: any) => item.media?._)).toEqual([
        'messageMediaDocument', 'messageMediaPhoto',
      ])
      expect(groupHistory.messages.map((item: any) => item.groupedId)).toEqual([undefined, undefined])
      const reactionHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 10,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 31)
      const reactionMessage = reactionHistory.messages.find((item: any) => item.message === 'Group history works')
      expect(reactionMessage.reactions).toMatchObject({
        _: 'messageReactions',
        results: [{ reaction: { _: 'reactionEmoji', emoticon: '👍' }, count: 2 }],
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'contacts.block',
        id: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
      }, 10_031)).toMatchObject({ _: 'boolTrue' })
      const blockedPeers = await callRpc(resumed, key, resumedSid, {
        _: 'contacts.getBlocked', offset: 0, limit: 100,
      }, 10_032)
      expect(blockedPeers).toMatchObject({
        _: 'contacts.blocked',
        blocked: [{ peerId: { _: 'peerUser', userId: alice.id } }],
        users: [expect.objectContaining({ _: 'user', id: alice.id, firstName: 'Alice' })],
      })
      const blockedAliceFull = await callRpc(resumed, key, resumedSid, {
        _: 'users.getFullUser',
        id: { _: 'inputUser', userId: alice.id, accessHash: Long.ZERO },
      }, 10_033)
      expect(blockedAliceFull).toMatchObject({ fullUser: { blocked: true } })
      const blockedAliceHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 10_034)
      expect(blockedAliceHistory.messages).toEqual([])
      const blockedGroupHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 10_035)
      expect(blockedGroupHistory.messages.some((item: any) => item.message === 'Welcome to the group')).toBe(false)
      const blockedGroupReactionMessage = blockedGroupHistory.messages
        .find((item: any) => item.message === 'Group history works')
      expect(blockedGroupReactionMessage).toMatchObject({ reactions: { results: [{ count: 1 }] } })
      expect(blockedGroupReactionMessage.reactions.recentReactions ?? []).toEqual([])
      const blockedReactionList = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getMessageReactionsList',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        id: reactionMessage.id, offset: '', limit: 100,
      }, 10_036)
      expect(blockedReactionList).toMatchObject({ count: 1, reactions: [] })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'contacts.unblock',
        id: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
      }, 10_037)).toMatchObject({ _: 'boolTrue' })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'contacts.getBlocked', offset: 0, limit: 100,
      }, 10_038)).toMatchObject({ _: 'contacts.blocked', blocked: [], users: [] })
      const seededDocument = groupHistory.messages[0].media.document
      const seededPhoto = groupHistory.messages[1].media.photo
      expect(seededPhoto.sizes).toMatchObject([
        { _: 'photoStrippedSize', type: 'i', bytes: expect.any(Uint8Array) },
        { _: 'photoSize', type: 'm', w: 28, h: 40 },
        { _: 'photoSize', type: 'y', w: 1240, h: 1754 },
      ])
      expect(seededPhoto.sizes.map((size: any) => size.type)).toEqual(['i', 'm', 'y'])
      expect([...seededPhoto.sizes[0].bytes.subarray(0, 3)]).toEqual([1, 40, 28])
      const seededFile = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 64,
        location: {
          _: 'inputDocumentFileLocation', id: seededDocument.id, accessHash: seededDocument.accessHash,
          fileReference: seededDocument.fileReference, thumbSize: '',
        },
      }, 32)
      expect(new TextDecoder().decode(seededFile.bytes)).toBe('static seeded file')
      const seededLegacyThumbnailRequest = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPhotoFileLocation', id: seededPhoto.id, accessHash: seededPhoto.accessHash,
          fileReference: seededPhoto.fileReference, thumbSize: 'm',
        },
      }, 35)
      expect([...seededLegacyThumbnailRequest.bytes.subarray(0, 8)])
        .toEqual([255, 216, 255, 224, 0, 16, 74, 70])
      const seededImage = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPhotoFileLocation', id: seededPhoto.id, accessHash: seededPhoto.accessHash,
          fileReference: seededPhoto.fileReference, thumbSize: 'x',
        },
      }, 34)
      expect([...seededImage.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

      const longHistoryFirst = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: longHistoryGroup.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 33)
      expect(longHistoryFirst.messages).toHaveLength(100)
      expect(longHistoryFirst.messages[0].message).toBe('Group D history message 10000')
      const longHistorySecond = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: longHistoryGroup.id, accessHash: Long.ZERO },
        offsetId: longHistoryFirst.messages.at(-1).id,
        offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 35)
      expect(longHistorySecond.messages).toHaveLength(100)
      expect(longHistorySecond.messages[0].message).toBe('Group D history message 9900')
      expect(new Set([
        ...longHistoryFirst.messages.map((item: any) => item.id),
        ...longHistorySecond.messages.map((item: any) => item.id),
      ]).size).toBe(200)
      const [longConversation] = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: platformLogin.session.id, platformConversationId: 'group-d',
      })
      const persistedLongHistory = await ctx.database.get('mtproto_im_message', {
        conversationId: longConversation.id,
      })
      expect(persistedLongHistory.length).toBeGreaterThanOrEqual(200)
      expect(persistedLongHistory.length).toBeLessThanOrEqual(205)

      const sentMessage = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        message: 'Sent through MTProto', randomId: Long.fromNumber(987654321),
      }, 37)
      expect(sentMessage).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(987654321) },
          {
            _: 'updateNewMessage', ptsCount: 1,
            message: { _: 'message', out: true, message: 'Sent through MTProto' },
          },
        ],
      })
      const sentMessageId = sentMessage.updates.find(
        (update: any) => update._ === 'updateMessageID',
      ).id

      const sentGroupMessage = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        message: 'Sent to group through MTProto', randomId: Long.fromNumber(987654322),
      }, 38)
      expect(sentGroupMessage).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(987654322) },
          {
            _: 'updateNewChannelMessage', ptsCount: 1,
            message: {
              _: 'message', out: true, message: 'Sent to group through MTProto',
              fromId: { _: 'peerUser', userId: selfRow!.id },
              peerId: { _: 'peerChannel', channelId: group.id },
            },
          },
        ],
        users: [{ _: 'user', id: selfRow!.id, self: true }],
        chats: [{ _: 'channel', id: group.id }],
      })
      const mentionText = 'hello @BoB and @missing'
      const sentMention = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        message: mentionText, randomId: Long.fromNumber(987654323),
        entities: [
          { _: 'messageEntityMention', offset: mentionText.indexOf('@BoB'), length: '@BoB'.length },
          {
            _: 'messageEntityMention', offset: mentionText.indexOf('@missing'),
            length: '@missing'.length,
          },
        ],
      }, 10_039)
      const mentionPlatformHistory = await readStateAdapter.getHistory(
        bridge.sessionFromRow(platformLogin.session),
        { id: 'qq-group' },
        { limit: 20 },
      )
      expect(mentionPlatformHistory.messages.find((message) => message.content.parts.some(
        (part) => part.type === 'text' && part.text === mentionText,
      ))).toMatchObject({ content: { parts: [{
        type: 'text', text: mentionText,
        entities: [{ type: 'mention', offset: mentionText.indexOf('@BoB'), length: '@BoB'.length, userId: 'bob' }],
      }] } })
      const sentMentionMessage = sentMention.updates.find(
        (update: any) => update._ === 'updateNewChannelMessage',
      ).message
      expect(sentMentionMessage).toMatchObject({
        _: 'message', out: true, message: mentionText,
        entities: [{
          _: 'messageEntityMentionName', offset: mentionText.indexOf('@BoB'),
          length: '@BoB'.length, userId: bob.id,
        }],
      })

      const mentionHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 10_040)
      expect(mentionHistory.messages).toContainEqual(expect.objectContaining({
        _: 'message', id: sentMentionMessage.id, message: mentionText,
        entities: [{
          _: 'messageEntityMentionName', offset: mentionText.indexOf('@BoB'),
          length: '@BoB'.length, userId: bob.id,
        }],
      }))
      const updatedHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 39)
      expect(updatedHistory.messages[0]).toMatchObject({
        _: 'message', id: sentMessageId, out: true, message: 'Sent through MTProto',
      })

      const socketPng = new Uint8Array(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAYAAAC0VX7mAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGklEQVR4nGNQTrn0n5qYYdTA/6Nh+H/4JRsAlX7U0I1qB6QAAAAASUVORK5CYII=',
        'base64',
      ))
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'upload.saveFilePart', fileId: Long.fromNumber(800), filePart: 0,
        bytes: socketPng,
      }, 41)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'upload.saveFilePart', fileId: Long.fromNumber(801), filePart: 0,
        bytes: new TextEncoder().encode('static socket file'),
      }, 43)).toEqual({ _: 'boolTrue' })
      const sentAlbum = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMultiMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        multiMedia: [
          {
            _: 'inputSingleMedia', randomId: Long.fromNumber(800), message: 'socket album',
            media: {
              _: 'inputMediaUploadedPhoto',
              file: { _: 'inputFile', id: Long.fromNumber(800), parts: 1, name: 'socket.png', md5Checksum: '' },
            },
          },
          {
            _: 'inputSingleMedia', randomId: Long.fromNumber(801), message: '',
            media: {
              _: 'inputMediaUploadedDocument',
              file: { _: 'inputFile', id: Long.fromNumber(801), parts: 1, name: 'socket.txt', md5Checksum: '' },
              mimeType: 'text/plain', attributes: [{ _: 'documentAttributeFilename', fileName: 'socket.txt' }],
            },
          },
        ],
      }, 45)
      expect(sentAlbum.updates.filter((update: any) => update._ === 'updateMessageID')).toMatchObject([
        { randomId: Long.fromNumber(800) },
        { randomId: Long.fromNumber(801) },
      ])
      const sentAlbumMessages = sentAlbum.updates
        .filter((update: any) => update._ === 'updateNewChannelMessage')
        .map((update: any) => update.message)
      expect(sentAlbumMessages.map((item: any) => item.message)).toEqual(['socket album', ''])
      expect(sentAlbumMessages.map((item: any) => item.media?._)).toEqual([
        'messageMediaPhoto', 'messageMediaDocument',
      ])
      expect(sentAlbumMessages.map((item: any) => item.groupedId)).toEqual([undefined, undefined])
      const sentPhoto = sentAlbumMessages[0].media.photo
      expect(sentPhoto.sizes).toMatchObject([
        { _: 'photoSize', type: 'x', w: 20, h: 10, size: socketPng.length },
      ])
      expect(sentPhoto.sizes.map((size: any) => size.type)).toEqual(['x'])
      const legacyThumbnailRequest = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPhotoFileLocation', id: sentPhoto.id, accessHash: sentPhoto.accessHash,
          fileReference: sentPhoto.fileReference, thumbSize: 'm',
        },
      }, 44)
      expect(legacyThumbnailRequest.bytes).toEqual(socketPng)
      const downloadedPhoto = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPhotoFileLocation', id: sentPhoto.id, accessHash: sentPhoto.accessHash,
          fileReference: sentPhoto.fileReference, thumbSize: 'x',
        },
      }, 46)
      expect(downloadedPhoto.bytes).toEqual(socketPng)

      const sentToMirrorSource = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: mirrorSourceGroup.id, accessHash: Long.ZERO },
        message: 'bridge mirror check', randomId: Long.fromNumber(802),
      }, 47)
      expect(sentToMirrorSource).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(802) },
          {
            _: 'updateNewChannelMessage',
            message: {
              _: 'message', out: true, message: 'bridge mirror check',
              fromId: { _: 'peerUser', userId: selfRow!.id },
              peerId: { _: 'peerChannel', channelId: mirrorSourceGroup.id },
            },
          },
        ],
      })
      const mirroredHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: mirrorTargetGroup.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 1,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 49)
      expect(mirroredHistory.messages).toMatchObject([{
        _: 'message', message: 'bridge mirror check',
        peerId: { _: 'peerChannel', channelId: mirrorTargetGroup.id },
      }])
      expect(mirroredHistory.users).toContainEqual(expect.objectContaining({
        firstName: 'Mirror User',
      }))

      expect(await callRpc(resumed, key, resumedSid, {
        _: 'upload.saveBigFilePart', fileId: Long.fromNumber(803), filePart: 0, fileTotalParts: 2,
        bytes: new TextEncoder().encode('desktop-'),
      }, 51)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'upload.saveBigFilePart', fileId: Long.fromNumber(803), filePart: 1, fileTotalParts: 2,
        bytes: new TextEncoder().encode('upload'),
      }, 53)).toEqual({ _: 'boolTrue' })
      const stagedMedia = await callRpc(resumed, key, resumedSid, {
        _: 'messages.uploadMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        media: {
          _: 'inputMediaUploadedDocument',
          file: { _: 'inputFileBig', id: Long.fromNumber(803), parts: 2, name: 'desktop.txt' },
          mimeType: 'text/plain',
          attributes: [{ _: 'documentAttributeFilename', fileName: 'desktop.txt' }],
        },
      }, 55)
      expect(stagedMedia).toMatchObject({
        _: 'messageMediaDocument', document: { _: 'document', mimeType: 'text/plain', size: 14 },
      })
      const stagedDocument = stagedMedia.document
      expect(stagedDocument.accessHash).not.toEqual(Long.ZERO)
      const stagedPreview = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 8, limit: 6,
        location: {
          _: 'inputDocumentFileLocation', id: stagedDocument.id, accessHash: stagedDocument.accessHash,
          fileReference: stagedDocument.fileReference, thumbSize: '',
        },
      }, 57)
      expect(new TextDecoder().decode(stagedPreview.bytes)).toBe('upload')
      const stagedSent = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        randomId: Long.fromNumber(803), message: 'desktop two-stage',
        media: {
          _: 'inputMediaDocument',
          id: {
            _: 'inputDocument', id: stagedDocument.id, accessHash: stagedDocument.accessHash,
            fileReference: stagedDocument.fileReference,
          },
        },
      }, 59)
      expect(stagedSent).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(803) },
          {
            _: 'updateNewChannelMessage',
            message: { message: 'desktop two-stage', media: { _: 'messageMediaDocument' } },
          },
        ],
      })
      const finalDocument = stagedSent.updates[1].message.media.document
      expect(finalDocument.accessHash).not.toEqual(Long.ZERO)
      const finalFile = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 64,
        location: {
          _: 'inputDocumentFileLocation', id: finalDocument.id, accessHash: finalDocument.accessHash,
          fileReference: finalDocument.fileReference, thumbSize: '',
        },
      }, 61)
      expect(new TextDecoder().decode(finalFile.bytes)).toBe('desktop-upload')

      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.setTyping',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        action: { _: 'sendMessageUploadDocumentAction', progress: 0 },
      }, 62)).toEqual({ _: 'boolTrue' })

      const peerSettings = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getPeerSettings',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
      }, 63)
      expect(peerSettings).toMatchObject({
        _: 'messages.peerSettings', chats: [{ _: 'channel', id: generalChannel.id }],
      })
      const channelHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 1,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 64)
      expect(channelHistory.messages).toMatchObject([{
        _: 'message', message: 'General channel message',
        peerId: { _: 'peerChannel', channelId: generalChannel.id },
      }])
      const fullChannel = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
      }, 65)
      expect(fullChannel).toMatchObject({
        _: 'messages.chatFull', fullChat: { _: 'channelFull', id: generalChannel.id },
        chats: [{
          _: 'channel', id: generalChannel.id,
          defaultBannedRights: { _: 'chatBannedRights', untilDate: 0, sendMessages: false },
        }],
      })
      const channelMessages = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getMessages',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        id: [{ _: 'inputMessageID', id: channelHistory.messages[0].id }],
      }, 66)
      expect(channelMessages).toMatchObject({
        _: 'messages.channelMessages',
        messages: [{ _: 'message', message: 'General channel message' }],
        chats: [{ _: 'channel', id: generalChannel.id }],
      })
      const participant = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getParticipant',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        participant: { _: 'inputPeerSelf' },
      }, 67)
      expect(participant).toMatchObject({
        _: 'channels.channelParticipant', participant: { _: 'channelParticipantCreator' },
      })
      const channelMembers = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getParticipants',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        filter: { _: 'channelParticipantsRecent' }, offset: 0, limit: 100, hash: Long.ZERO,
      }, 68)
      expect(channelMembers).toMatchObject({
        _: 'channels.channelParticipants', count: 4,
        participants: [
          { _: 'channelParticipantCreator' },
          { _: 'channelParticipantAdmin', adminRights: { deleteMessages: true } },
          { _: 'channelParticipant' },
          { _: 'channelParticipant' },
        ],
      })
      const sendAs = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getSendAs',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
      }, 69)
      expect(sendAs).toMatchObject({ _: 'channels.sendAsPeers', peers: [{ peer: { _: 'peerUser' } }] })
      const channels = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getChannels',
        id: [
          { _: 'inputChannel', channelId: group.id, accessHash: Long.ZERO },
          { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        ],
      }, 70)
      expect(channels).toMatchObject({
        _: 'messages.chats',
        chats: [
          { _: 'channel', id: group.id },
          { _: 'channel', id: generalChannel.id },
        ],
      })

      const forum = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getForumTopics',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100,
      }, 71)
      expect(forum).toMatchObject({
        _: 'messages.forumTopics', count: 1,
        topics: [{ _: 'forumTopic', title: 'support thread' }],
        messages: [{ _: 'message', peerId: { _: 'peerChannel', channelId: generalChannel.id } }],
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'channels.readHistory',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        maxId: channelHistory.messages[0].id,
      }, 72)).toEqual({ _: 'boolTrue' })
      const topic = forum.topics[0]
      const topicHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getReplies',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        msgId: topic.id, offsetId: 0, offsetDate: 0, addOffset: 0,
        limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 73)
      expect(topicHistory).toMatchObject({
        _: 'messages.channelMessages', topics: [{ id: topic.id, title: 'support thread' }],
        messages: [{ message: 'Support thread message' }],
      })
      await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        replyTo: { _: 'inputReplyToMessage', replyToMsgId: topic.id, topMsgId: topic.id },
        message: 'sent to Discord thread', randomId: Long.fromNumber(804),
      }, 75)
      const updatedTopic = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getReplies',
        peer: { _: 'inputPeerChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        msgId: topic.id, offsetId: 0, offsetDate: 0, addOffset: 0,
        limit: 1, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 77)
      expect(updatedTopic.messages[0]).toMatchObject({
        message: 'sent to Discord thread',
        replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: topic.id },
      })

      const documentSearch = await callRpc(resumed, key, resumedSid, {
        _: 'messages.search',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO }, q: '',
        filter: { _: 'inputMessagesFilterDocument' }, minDate: 0, maxDate: 0,
        offsetId: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 79)
      expect(documentSearch.messages).toEqual(expect.arrayContaining([expect.objectContaining({
        _: 'message',
        media: expect.objectContaining({
          _: 'messageMediaDocument',
          document: expect.objectContaining({
            mimeType: 'text/plain',
            attributes: [expect.objectContaining({ fileName: 'seed.txt' })],
          }),
        }),
      })]))
      const sharedMediaCount = await callRpc(resumed, key, resumedSid, {
        _: 'messages.search',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO }, q: '',
        filter: { _: 'inputMessagesFilterPhotoVideo' }, minDate: 0, maxDate: 0,
        offsetId: 0, addOffset: 0, limit: 0, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 80)
      expect(sharedMediaCount).toMatchObject({
        _: 'messages.messagesSlice', count: 1, messages: [],
      })
      const sharedMediaCounters = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getSearchCounters',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        filters: [
          { _: 'inputMessagesFilterPhotos' },
          { _: 'inputMessagesFilterDocument' },
          { _: 'inputMessagesFilterVideo' },
          { _: 'inputMessagesFilterUrl' },
        ],
      }, 82)
      expect(sharedMediaCounters).toMatchObject([
        { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterPhotos' } },
        { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterDocument' } },
        { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterVideo' }, count: 0 },
        { _: 'messages.searchCounter', filter: { _: 'inputMessagesFilterUrl' }, count: 0 },
      ])
      expect(sharedMediaCounters[0].count).toBeGreaterThan(0)
      expect(sharedMediaCounters[1].count).toBeGreaterThan(0)
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.readHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO }, maxId: 0x40000010,
      }, 84)).toMatchObject({ _: 'messages.affectedMessages', ptsCount: 0 })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.getScheduledHistory',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO }, hash: Long.ZERO,
      }, 86)).toMatchObject({ _: 'messages.messages', messages: [] })
      const blockedChannelDifference = await callRpc(resumed, key, resumedSid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
      }, 88)
      expect(blockedChannelDifference).toMatchObject({
        _: 'updates.channelDifference', final: true,
        otherUpdates: [expect.objectContaining({
          _: 'updateDeleteChannelMessages', channelId: generalChannel.id,
          messages: expect.any(Array),
        })],
      })
      expect(blockedChannelDifference.otherUpdates[0].messages.length).toBeGreaterThan(0)
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'channels.toggleViewForumAsMessages',
        channel: { _: 'inputChannel', channelId: generalChannel.id, accessHash: Long.ZERO },
        enabled: false,
      }, 87)).toMatchObject({ _: 'updates', updates: [] })

      const desktopStartupBatch: Array<[object, string]> = [
        [{ _: 'help.getPeerColors', hash: 0 }, 'help.peerColors'],
        [{ _: 'help.getPeerProfileColors', hash: 0 }, 'help.peerColors'],
        [{ _: 'messages.getAvailableReactions', hash: 0 }, 'messages.availableReactions'],
        [{ _: 'account.getDefaultEmojiStatuses', hash: Long.ZERO }, 'account.emojiStatuses'],
        [{ _: 'messages.getStickerSet', stickerset: { _: 'inputStickerSetAnimatedEmoji' }, hash: 0 }, 'messages.stickerSet'],
        [{ _: 'help.getPromoData' }, 'help.promoDataEmpty'],
        [{ _: 'help.getTermsOfServiceUpdate' }, 'help.termsOfServiceUpdateEmpty'],
        [{ _: 'messages.getEmojiGroups', hash: 0 }, 'messages.emojiGroups'],
        [{ _: 'messages.getEmojiStickerGroups', hash: 0 }, 'messages.emojiGroups'],
        [{ _: 'messages.getAttachMenuBots', hash: Long.ZERO }, 'attachMenuBots'],
        [{ _: 'stories.getAllStories' }, 'stories.allStories'],
        [{ _: 'messages.getAllStickers', hash: Long.ZERO }, 'messages.allStickers'],
        [{ _: 'messages.getEmojiStickers', hash: Long.ZERO }, 'messages.allStickers'],
        [{ _: 'messages.getRecentStickers', attached: false, hash: Long.ZERO }, 'messages.recentStickers'],
        [{ _: 'messages.getFavedStickers', hash: Long.ZERO }, 'messages.favedStickers'],
        [{ _: 'messages.getFeaturedStickers', hash: Long.ZERO }, 'messages.featuredStickers'],
        [{ _: 'messages.getFeaturedEmojiStickers', hash: Long.ZERO }, 'messages.featuredStickers'],
        [{ _: 'messages.getSavedGifs', hash: Long.ZERO }, 'messages.savedGifs'],
        [{ _: 'help.getPremiumPromo' }, 'help.premiumPromo'],
        [{ _: 'messages.getStickers', emoticon: '🙂', hash: Long.ZERO }, 'messages.stickers'],
        [{ _: 'account.getReactionsNotifySettings' }, 'reactionsNotifySettings'],
        [{ _: 'messages.getTopReactions', limit: 100, hash: Long.ZERO }, 'messages.reactions'],
        [{ _: 'messages.getRecentReactions', limit: 100, hash: Long.ZERO }, 'messages.reactions'],
        [{ _: 'messages.getSavedReactionTags', hash: Long.ZERO }, 'messages.savedReactionTags'],
        [{ _: 'messages.getDefaultTagReactions', hash: Long.ZERO }, 'messages.reactions'],
        [{ _: 'messages.getAvailableEffects', hash: 0 }, 'messages.availableEffects'],
        [{ _: 'payments.getStarGiftActiveAuctions', hash: Long.ZERO }, 'payments.starGiftActiveAuctions'],
        [{
          _: 'stories.getStoriesArchive', peer: { _: 'inputPeerSelf' }, offsetId: 0, limit: 100,
        }, 'stories.stories'],
      ]
      let startupSub = 100
      for (const [request, expected] of desktopStartupBatch) {
        const response = await callRpc(resumed, key, resumedSid, request, startupSub)
        expect(response._).toBe(expected)
        startupSub += 2
      }

      // Sticker providers are aggregated by bridge: static exposes one native
      // provider and one standalone/plugin provider in the same account.
      const allStickers = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getAllStickers', hash: Long.ZERO,
      }, 170)
      expect(allStickers).toMatchObject({
        _: 'messages.allStickers',
        sets: expect.arrayContaining([
          expect.objectContaining({ title: 'Static Native Stickers', count: 2 }),
          expect.objectContaining({ title: 'Static Plugin Stickers', count: 4 }),
        ]),
      })
      const nativeSet = allStickers.sets.find((set: any) => set.title === 'Static Native Stickers')
      const pluginSet = allStickers.sets.find((set: any) => set.title === 'Static Plugin Stickers')
      expect(nativeSet).toBeTruthy()
      expect(pluginSet).toBeTruthy()

      const nativePack = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getStickerSet',
        stickerset: { _: 'inputStickerSetID', id: nativeSet.id, accessHash: nativeSet.accessHash },
        hash: 0,
      }, 172)
      const pluginPack = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getStickerSet',
        stickerset: { _: 'inputStickerSetID', id: pluginSet.id, accessHash: pluginSet.accessHash },
        hash: 0,
      }, 174)
      expect(nativePack).toMatchObject({
        _: 'messages.stickerSet',
        set: { title: 'Static Native Stickers' },
        documents: [
          expect.objectContaining({
            _: 'document', date: 1_700_000_000, mimeType: 'image/webp',
            thumbs: [expect.objectContaining({
              _: 'photoPathSize', type: 'j', bytes: expect.any(Uint8Array),
            })],
            attributes: expect.arrayContaining([expect.objectContaining({ _: 'documentAttributeSticker' })]),
          }),
          expect.anything(),
        ],
      })
      expect(pluginPack).toMatchObject({
        _: 'messages.stickerSet',
        set: {
          title: 'Static Plugin Stickers', installedDate: expect.any(Number),
          thumbs: [expect.objectContaining({ _: 'photoSize' })],
          thumbDcId: 1,
          thumbVersion: expect.any(Number),
          thumbDocumentId: expect.any(Long),
        },
        documents: expect.arrayContaining([expect.objectContaining({ _: 'document', mimeType: 'image/webp' })]),
      })
      const packThumb = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024 * 1024,
        location: {
          _: 'inputStickerSetThumb',
          stickerset: { _: 'inputStickerSetID', id: pluginSet.id, accessHash: pluginSet.accessHash },
          thumbVersion: pluginPack.set.thumbVersion,
        },
      }, 175)
      expect([...packThumb.bytes.subarray(0, 4)]).toEqual([0x52, 0x49, 0x46, 0x46])
      const availableReactions = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getAvailableReactions', hash: 0,
      }, 176)
      expect(availableReactions).toMatchObject({
        _: 'messages.availableReactions',
        reactions: expect.arrayContaining([
          expect.objectContaining({
            reaction: '👍', title: 'Thumbs Up',
            staticIcon: expect.objectContaining({ mimeType: 'image/webp' }),
            appearAnimation: expect.objectContaining({ mimeType: 'application/x-tgsticker' }),
          }),
          expect.objectContaining({ reaction: '❤', title: 'Red Heart' }),
          expect.objectContaining({ reaction: '😂', title: 'Face with Tears of Joy' }),
          expect.objectContaining({ reaction: '😢', title: 'Crying Face' }),
          expect.objectContaining({ reaction: '🔥', title: 'Fire' }),
          expect.objectContaining({ reaction: '🎉', title: 'Party Popper' }),
          expect.objectContaining({ reaction: '👏', title: 'Clapping Hands' }),
          expect.objectContaining({ reaction: '🤔', title: 'Thinking Face' }),
          expect.objectContaining({ reaction: '🤯', title: 'Exploding Head' }),
        ]),
      })
      const topReactions = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getTopReactions', limit: 100, hash: Long.ZERO,
      }, 177)
      expect(topReactions).toMatchObject({
        _: 'messages.reactions',
        reactions: [
          { _: 'reactionEmoji', emoticon: '👍' },
          { _: 'reactionEmoji', emoticon: '❤️' },
          { _: 'reactionEmoji', emoticon: '😂' },
          { _: 'reactionEmoji', emoticon: '😢' },
          { _: 'reactionEmoji', emoticon: '🔥' },
          { _: 'reactionEmoji', emoticon: '🎉' },
          { _: 'reactionEmoji', emoticon: '👏' },
          { _: 'reactionEmoji', emoticon: '🤔' },
          { _: 'reactionEmoji', emoticon: '🤯' },
        ],
      })
      await callRpc(resumed, key, resumedSid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: reactionStickerLab.id, accessHash: Long.ZERO },
      }, 178)
      await callRpc(resumed, key, resumedSid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: longHistoryGroup.id, accessHash: Long.ZERO },
      }, 179)
      const emojiStickerSets = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getEmojiStickers', hash: Long.ZERO,
      }, 180)
      expect(emojiStickerSets).toMatchObject({
        _: 'messages.allStickers',
        sets: [expect.objectContaining({ emojis: true, title: 'Platform Reactions', count: 2 })],
      })
      const customReactionPack = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getStickerSet',
        stickerset: {
          _: 'inputStickerSetID',
          id: emojiStickerSets.sets[0].id,
          accessHash: emojiStickerSets.sets[0].accessHash,
        },
        hash: 0,
      }, 181)
      expect(customReactionPack).toMatchObject({
        _: 'messages.stickerSet',
        documents: expect.arrayContaining([
          expect.objectContaining({
            date: 1_700_000_000, mimeType: 'image/webp',
            attributes: expect.arrayContaining([
              expect.objectContaining({ _: 'documentAttributeCustomEmoji', alt: 'lab-static' }),
            ]),
          }),
          expect.objectContaining({
            date: 1_700_000_000, mimeType: 'video/webm',
            attributes: expect.arrayContaining([
              expect.objectContaining({ _: 'documentAttributeCustomEmoji', alt: 'lab-video' }),
            ]),
          }),
        ]),
      })

      const emojiStickers = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getStickers', emoticon: '🙂', hash: Long.ZERO,
      }, 182)
      expect(emojiStickers).toMatchObject({ _: 'messages.stickers', stickers: { length: 1 } })

      const pluginDocument = pluginPack.documents[0]
      const customReactionDocument = customReactionPack.documents[0]
      const initialFavorites = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getFavedStickers', hash: Long.ZERO,
      }, 187)
      const looseStickerDocument = initialFavorites.stickers.find((document: any) =>
        document.attributes.some((attribute: any) =>
          attribute._ === 'documentAttributeSticker'
          && attribute.stickerset._ === 'inputStickerSetEmpty'))
      expect(looseStickerDocument).toMatchObject({
        _: 'document',
        mimeType: 'image/apng',
        attributes: expect.arrayContaining([
          expect.objectContaining({
            _: 'documentAttributeSticker',
            stickerset: { _: 'inputStickerSetEmpty' },
          }),
        ]),
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.getCustomEmojiDocuments',
        documentId: [customReactionDocument.id],
      }, 184)).toMatchObject([
        expect.objectContaining({ id: customReactionDocument.id }),
      ])
      const customReactionBytes = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024 * 1024,
        location: {
          _: 'inputDocumentFileLocation',
          id: customReactionDocument.id,
          accessHash: customReactionDocument.accessHash,
          fileReference: customReactionDocument.fileReference,
          thumbSize: '',
        },
      }, 185)
      expect(customReactionBytes.bytes.length).toBeGreaterThan(100)
      const stickerBytes = await callRpc(resumed, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024 * 1024,
        location: {
          _: 'inputDocumentFileLocation',
          id: pluginDocument.id,
          accessHash: pluginDocument.accessHash,
          fileReference: pluginDocument.fileReference,
          thumbSize: '',
        },
      }, 186)
      expect(stickerBytes).toMatchObject({ _: 'upload.file' })
      expect(stickerBytes.bytes.length).toBeGreaterThan(100)

      const reacted = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendReaction',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        msgId: reactionMessage.id,
        reaction: [
          { _: 'reactionEmoji', emoticon: '👍' },
        ],
        addToRecent: true,
      }, 188)
      expect(reacted).toMatchObject({
        _: 'updates',
        updates: [
          {
            _: 'updateMessageReactions',
            msgId: reactionMessage.id,
            reactions: {
              results: expect.arrayContaining([
                expect.objectContaining({ reaction: { _: 'reactionEmoji', emoticon: '👍' }, count: 3 }),
              ]),
            },
          },
          { _: 'updateRecentReactions' },
        ],
      })
      const reactionList = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getMessageReactionsList',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        id: reactionMessage.id,
        offset: '', limit: 100,
      }, 190)
      expect(reactionList).toMatchObject({
        _: 'messages.messageReactionsList',
        reactions: expect.arrayContaining([
          expect.objectContaining({ my: true, reaction: { _: 'reactionEmoji', emoticon: '👍' } }),
        ]),
      })
      const heartReacted = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendReaction',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        msgId: reactionMessage.id,
        reaction: [{ _: 'reactionEmoji', emoticon: '❤️' }],
        addToRecent: true,
      }, 1_188)
      expect(heartReacted).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageReactions' },
          { _: 'updateRecentReactions' },
        ],
      })
      const recentReactions = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getRecentReactions', limit: 100, hash: Long.ZERO,
      }, 1_189)
      expect(recentReactions).toMatchObject({
        _: 'messages.reactions',
        reactions: [
          { _: 'reactionEmoji', emoticon: '❤️' },
          { _: 'reactionEmoji', emoticon: '👍' },
        ],
      })
      const reorderedTopReactions = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getTopReactions', limit: 4, hash: Long.ZERO,
      }, 1_190)
      expect(reorderedTopReactions).toMatchObject({
        _: 'messages.reactions',
        reactions: [
          { _: 'reactionEmoji', emoticon: '❤️' },
          { _: 'reactionEmoji', emoticon: '👍' },
          { _: 'reactionEmoji', emoticon: '😂' },
          { _: 'reactionEmoji', emoticon: '😢' },
        ],
      })
      // A recent custom reaction published under an asset version the
      // platform has since replaced, and one whose key left the catalog.
      // Desktop keeps a placeholder for any id getCustomEmojiDocuments cannot
      // resolve, so the relay must translate or drop both.
      const staticAdapter = ctx.imPlatform.require('static') as staticPlatformPlugin.StaticPlatform
      const labParty = (await staticAdapter.getAvailableReactions(
        bridge.sessionFromRow(platformLogin.session), { conversationId: 'reaction-sticker-lab' },
      )).available.find((definition) => definition.key === 'party')!
      const retiredParty = structuredClone(labParty)
      if (retiredParty.presentation.type !== 'custom') throw new Error('expected custom party reaction')
      retiredParty.presentation.resource.version = 0
      const retiredPartyId = bridge.customReactionDocumentId(platformLogin.session.id, retiredParty)
      const currentPartyId = bridge.customReactionDocumentId(platformLogin.session.id, labParty)
      await ctx.database.create('mtproto_reaction_recent', {
        platformSessionId: platformLogin.session.id, reactionType: 'custom',
        reactionValue: String(retiredPartyId), definitionKey: 'party', lastUsedAt: new Date(Date.now() + 60_000),
      })
      await ctx.database.create('mtproto_reaction_recent', {
        platformSessionId: platformLogin.session.id, reactionType: 'custom',
        reactionValue: '424242', definitionKey: 'removed-face', lastUsedAt: new Date(Date.now() + 120_000),
      })
      const renderableRecent = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getRecentReactions', limit: 100, hash: Long.ZERO,
      }, 1_191)
      expect(renderableRecent.reactions).toEqual([
        { _: 'reactionCustomEmoji', documentId: Long.fromNumber(currentPartyId) },
        { _: 'reactionEmoji', emoticon: '❤️' },
        { _: 'reactionEmoji', emoticon: '👍' },
      ])
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.getCustomEmojiDocuments',
        documentId: [Long.fromNumber(currentPartyId)],
      }, 1_192)).toMatchObject([expect.objectContaining({ mimeType: 'image/webp' })])
      await ctx.database.remove('mtproto_reaction_recent', {
        platformSessionId: platformLogin.session.id, reactionType: 'custom',
      })
      const adapterSession = bridge.sessionFromRow(platformLogin.session)
      const pushedContext = await staticAdapter.getAvailableReactions(
        adapterSession,
        { conversationId: 'qq-group', messageId: 'group:2', targetId: 'group:2' },
      )
      await staticAdapter.emitReactions(
        adapterSession,
        { id: 'qq-group', kind: 'group', title: 'Static QQ Group' },
        'group:2',
        {
          ...pushedContext,
          reactions: [{
            key: 'heart', count: 4,
            recentActors: [{ userId: 'bob', timestamp: 1_700_000_500 }],
          }],
        },
        'static-reaction-event-1',
      )
      let pushedReaction: any
      for (let index = 0; index < 12; index++) {
        const update = await readPush(resumed, key)
        if (update.updates?.some((item: any) => item._ === 'updateMessageReactions'
          && item.msgId === reactionMessage.id
          && item.reactions?.results?.some((reaction: any) => reaction.reaction?.emoticon === '❤️' && reaction.count === 4))) {
          pushedReaction = update
          break
        }
      }
      expect(pushedReaction).toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateMessageReactions',
          msgId: reactionMessage.id,
          reactions: {
            results: [{
              reaction: { _: 'reactionEmoji', emoticon: '❤️' },
              count: 4,
            }],
          },
        }],
      })

      const inputSticker = (document: any) => ({
        _: 'inputMediaDocument',
        id: {
          _: 'inputDocument', id: document.id,
          accessHash: document.accessHash, fileReference: document.fileReference,
        },
      })
      const sentNativeSticker = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        media: inputSticker(nativePack.documents[0]),
        message: '',
        randomId: Long.fromNumber(901),
      }, 192)
      expect(sentNativeSticker._).toBe('updates')
      const nativeStickerUpdate = sentNativeSticker.updates
        .find((update: any) => update._ === 'updateNewChannelMessage')
      expect(nativeStickerUpdate.message.media._).toBe('messageMediaDocument')
      expect(nativeStickerUpdate.message.media.document.attributes)
        .toEqual(expect.arrayContaining([expect.objectContaining({ _: 'documentAttributeSticker' })]))
      const sentPluginSticker = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        media: inputSticker(pluginDocument),
        message: '',
        randomId: Long.fromNumber(902),
      }, 194)
      expect(sentPluginSticker._).toBe('updates')
      expect(sentPluginSticker.updates.find((update: any) => update._ === 'updateNewChannelMessage'))
        .toMatchObject({ message: { media: { _: 'messageMediaDocument' } } })
      const sentLooseSticker = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendMedia',
        peer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
        media: inputSticker(looseStickerDocument),
        message: '',
        randomId: Long.fromNumber(903),
      }, 195)
      expect(sentLooseSticker.updates.find((update: any) => update._ === 'updateNewChannelMessage'))
        .toMatchObject({
          message: {
            media: {
              document: {
                attributes: expect.arrayContaining([
                  expect.objectContaining({ stickerset: { _: 'inputStickerSetEmpty' } }),
                ]),
              },
            },
          },
        })

      const recentStickers = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getRecentStickers', attached: false, hash: Long.ZERO,
      }, 196)
      expect(recentStickers).toMatchObject({
        _: 'messages.recentStickers',
        stickers: expect.arrayContaining([
          expect.objectContaining({ id: nativePack.documents[0].id }),
          expect.objectContaining({ id: pluginDocument.id }),
          expect.objectContaining({ id: looseStickerDocument.id }),
        ]),
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.faveSticker',
        id: {
          _: 'inputDocument', id: pluginDocument.id,
          accessHash: pluginDocument.accessHash, fileReference: pluginDocument.fileReference,
        },
        unfave: false,
      }, 198)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.getFavedStickers', hash: Long.ZERO,
      }, 200)).toMatchObject({
        _: 'messages.favedStickers',
        stickers: expect.arrayContaining([
          expect.objectContaining({ id: pluginDocument.id }),
          expect.objectContaining({ id: looseStickerDocument.id }),
        ]),
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.clearRecentStickers', attached: false,
      }, 202)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.getRecentStickers', attached: false, hash: Long.ZERO,
      }, 204)).toMatchObject({ _: 'messages.recentStickers', stickers: [] })

      const labFull = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: reactionStickerLab.id, accessHash: Long.ZERO },
      }, 206)
      expect(labFull).toMatchObject({
        _: 'messages.chatFull',
        fullChat: {
          availableReactions: {
            _: 'chatReactionsSome',
            reactions: { length: 11 },
          },
        },
      })
      const qqFull = await callRpc(resumed, key, resumedSid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: group.id, accessHash: Long.ZERO },
      }, 207)
      expect(qqFull.fullChat.availableReactions).toMatchObject({
        _: 'chatReactionsSome',
        reactions: [
          { _: 'reactionEmoji', emoticon: '👍' },
          { _: 'reactionEmoji', emoticon: '❤️' },
          { _: 'reactionEmoji', emoticon: '😂' },
        ],
      })
      const labHistory = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: reactionStickerLab.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 10,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 208)
      expect(labHistory.messages.map((item: any) => item.message)).toEqual([
        'This message only allows ❤️ and 👏',
        'Custom reactions: static / video',
        'Standard reactions: 👍 ❤️ 😂 😢 🔥 🎉 👏 🤔 🤯',
        '', '', '', '', '', '',
      ])
      expect(labHistory.messages[0].reactions).toBeUndefined()
      expect(labHistory.messages[1].reactions.results).toHaveLength(2)
      expect(labHistory.messages[2].reactions.results).toHaveLength(9)
      const customLabReaction = labHistory.messages[1].reactions.results
        .find((item: any) => item.reaction._ === 'reactionCustomEmoji').reaction
      const customReacted = await callRpc(resumed, key, resumedSid, {
        _: 'messages.sendReaction',
        peer: { _: 'inputPeerChannel', channelId: reactionStickerLab.id, accessHash: Long.ZERO },
        msgId: labHistory.messages[1].id,
        reaction: [customLabReaction],
      }, 209)
      expect(customReacted).toMatchObject({
        _: 'updates',
        updates: [
          {
            _: 'updateMessageReactions',
            msgId: labHistory.messages[1].id,
            reactions: {
              results: expect.arrayContaining([
                expect.objectContaining({ reaction: customLabReaction, chosenOrder: 1 }),
              ]),
            },
          },
          { _: 'updateRecentReactions' },
        ],
      })
      const labStickerDocuments = labHistory.messages.slice(3).map((item: any) => item.media.document)
      expect(labStickerDocuments.map((document: any) => document.mimeType)).toEqual([
        'image/apng', 'image/apng', 'image/gif', 'video/webm', 'image/apng', 'image/webp',
      ])
      for (const document of labStickerDocuments) {
        expect(document.thumbs).toEqual(expect.arrayContaining([expect.objectContaining({
          _: 'photoPathSize', type: 'j', bytes: expect.any(Uint8Array),
        })]))
        const outline = document.thumbs.find((thumb: any) => thumb._ === 'photoPathSize')
        expect(outline.bytes.byteLength).toBeGreaterThan(0)
        // Clients parse these bytes with a reduced SVG parser of their own and
        // scale the result by the document image size. A sticker whose path
        // does not decode stays blank instead of showing its loading frame.
        const commands = bridge.decodeTelegramStickerPath(outline.bytes)
        expect(commands).toBeDefined()
        const size = document.attributes.find((attribute: any) =>
          attribute._ === 'documentAttributeImageSize' || attribute._ === 'documentAttributeVideo')
        expect(size).toBeDefined()
        expect(stickerPathBounds(commands!)).toEqual({
          left: 0, top: 0, right: size.w, bottom: size.h,
        })
      }
      expect(labStickerDocuments[3].attributes)
        .toEqual(expect.arrayContaining([expect.objectContaining({ _: 'documentAttributeVideo' })]))
      expect(labStickerDocuments[0].attributes)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({
            _: 'documentAttributeSticker', stickerset: { _: 'inputStickerSetEmpty' },
          }),
        ]))
      expect(labStickerDocuments[0].attributes)
        .not.toEqual(expect.arrayContaining([
          expect.objectContaining({ _: 'documentAttributeAnimated' }),
        ]))
      expect(labStickerDocuments[4].attributes)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ stickerset: { _: 'inputStickerSetEmpty' } }),
        ]))
      const labAssetHeaders: number[][] = []
      for (const [index, document] of labStickerDocuments.entries()) {
        const file = await callRpc(resumed, key, resumedSid, {
          _: 'upload.getFile', offset: 0, limit: 16,
          location: {
            _: 'inputDocumentFileLocation', id: document.id, accessHash: document.accessHash,
            fileReference: document.fileReference, thumbSize: '',
          },
        }, 210 + index)
        labAssetHeaders.push([...file.bytes.subarray(0, 4)])
      }
      expect(labAssetHeaders).toEqual([
        [0x89, 0x50, 0x4e, 0x47],
        [0x89, 0x50, 0x4e, 0x47],
        [0x47, 0x49, 0x46, 0x38],
        [0x1a, 0x45, 0xdf, 0xa3],
        [0x89, 0x50, 0x4e, 0x47],
        [0x52, 0x49, 0x46, 0x46],
      ])
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.installStickerSet',
        stickerset: { _: 'inputStickerSetID', id: pluginSet.id, accessHash: pluginSet.accessHash },
        archived: false,
      }, 214)).toEqual({ _: 'messages.stickerSetInstallResultSuccess' })
      const installedPluginPack = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getStickerSet',
        stickerset: { _: 'inputStickerSetID', id: pluginSet.id, accessHash: pluginSet.accessHash },
        hash: 0,
      }, 216)
      expect(installedPluginPack.set.installedDate).toBeGreaterThan(0)
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.uninstallStickerSet',
        stickerset: { _: 'inputStickerSetID', id: pluginSet.id, accessHash: pluginSet.accessHash },
      }, 217)).toEqual({ _: 'boolTrue' })
      const catalogAfterUninstall = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getAllStickers', hash: Long.ZERO,
      }, 218)
      expect(catalogAfterUninstall).toMatchObject({ _: 'messages.allStickers' })
      expect(catalogAfterUninstall.sets).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: pluginSet.id }),
      ]))
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.reorderStickerSets',
        order: [pluginSet.id],
      }, 219)).toEqual({ _: 'boolTrue' })

      const edited = await callRpc(resumed, key, resumedSid, {
        _: 'messages.editMessage',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        id: sentMessageId, message: 'Edited through MTProto',
      }, 220)
      expect(edited).toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateEditMessage', ptsCount: 1,
          message: { id: sentMessageId, message: 'Edited through MTProto' },
        }],
      })
      const forwarded = await callRpc(resumed, key, resumedSid, {
        _: 'messages.forwardMessages',
        // Telegram Android sends inputPeerEmpty for direct/basic-group sources;
        // only channel forwards carry an explicit source peer.
        fromPeer: { _: 'inputPeerEmpty' },
        id: [sentMessageId], randomId: [Long.fromNumber(900)],
        toPeer: { _: 'inputPeerChannel', channelId: group.id, accessHash: Long.ZERO },
      }, 222)
      expect(forwarded).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(900) },
          { _: 'updateNewChannelMessage', message: { message: 'Edited through MTProto' }, ptsCount: 1 },
        ],
      })
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'messages.deleteMessages', revoke: true, id: [sentMessageId],
      }, 224)).toMatchObject({ _: 'messages.affectedMessages', ptsCount: 1 })
      const afterDelete = await callRpc(resumed, key, resumedSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerUser', userId: alice.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 226)
      expect(afterDelete.messages.some((item: any) => item.id === sentMessageId)).toBe(false)
      dbg('bridge contacts/dialogs/history/send ok')

      resumed.close()
    } finally {
      await stop()
      clock.mockRestore()
    }
  }, 30000)

  it('catches up every static channel after reconnect without opening the chats', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let initial: TestClient | undefined
    let resumed: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      initial = await TestClient.connect(port)
      const key = await doClientHandshake(initial, pubKey)
      await ctx.database.upsert('mtproto_auth_binding', [{
        authKeyId: Buffer.from(key.authKeyId).toString('hex'),
        platformId: 'static', platformSessionId: platformLogin.session.id,
      }])
      const initialSid = new Long(0x3456789a, 0x3abc, false)
      const before = await callRpc(initial, key, initialSid, { _: 'updates.getState' }, 8)
      initial.close()
      initial = undefined

      const staticAdapter = ctx.imPlatform.require('static') as staticPlatformPlugin.StaticPlatform
      const adapterSession = bridge.sessionFromRow(platformLogin.session)
      await staticAdapter.emitMessage(
        adapterSession,
        { id: 'group-a', kind: 'group', title: 'Static Group A' },
        {
          id: 'offline-group-a', conversationId: 'group-a', senderId: 'alice',
          timestamp: before.date + 1, content: { parts: [{ type: 'text', text: 'offline alpha' }] },
        },
      )
      await staticAdapter.emitMessage(
        adapterSession,
        { id: 'group-b', kind: 'group', title: 'Static Group B' },
        {
          id: 'offline-group-b', conversationId: 'group-b', senderId: 'bob',
          timestamp: before.date + 2, content: { parts: [{ type: 'text', text: 'offline beta' }] },
        },
      )

      resumed = await TestClient.connect(port)
      const resumedSid = new Long(0x456789ab, 0x4abc, false)
      expect(await callRpc(resumed, key, resumedSid, {
        _: 'users.getUsers', id: [{ _: 'inputUserSelf' }],
      }, 10)).toMatchObject([{
        _: 'user', self: true, phone: platformLogin.auth.virtualPhone,
      }])
      const difference = await callRpc(resumed, key, resumedSid, {
        _: 'updates.getDifference', pts: before.pts, date: before.date, qts: before.qts,
      }, 12)
      expect(difference).toMatchObject({
        _: 'updates.difference',
        // Channel messages ride in the account difference so a device without
        // a local dialog can resolve the channel before the too-long markers.
        newMessages: [
          { message: 'offline alpha' },
          { message: 'offline beta' },
        ],
        otherUpdates: [
          { _: 'updateChannelTooLong', pts: 2 },
          { _: 'updateChannelTooLong', pts: 2 },
        ],
      })
      const chatsById = new Map<string, string>(
        difference.chats.map((chat: any): [string, string] => [String(chat.id), String(chat.title)]),
      )
      expect(difference.otherUpdates.map((update: any) => chatsById.get(String(update.channelId))).sort())
        .toEqual(['Static Group A', 'Static Group B'])

      const caughtUp = new Map<string, string>()
      for (let index = 0; index < difference.otherUpdates.length; index++) {
        const update = difference.otherUpdates[index]
        const channelDifference = await callRpc(resumed, key, resumedSid, {
          _: 'updates.getChannelDifference', force: true,
          channel: { _: 'inputChannel', channelId: update.channelId, accessHash: Long.ZERO },
          filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
        }, 20 + index * 2)
        caughtUp.set(chatsById.get(String(update.channelId))!, channelDifference.newMessages.at(-1).message)
      }
      expect(Object.fromEntries(caughtUp)).toEqual({
        'Static Group A': 'offline alpha',
        'Static Group B': 'offline beta',
      })
    } finally {
      initial?.close()
      resumed?.close()
      await stop()
    }
  }, 30000)

  it('projects adjacent URL and mention boundaries without turning bare filenames into links', async () => {
    const conversation: bridge.IMConversation = {
      id: 'link-room', kind: 'group', title: 'Link boundary room',
    }
    const text = '地址 http://aaa.com@某个群友，附件 这不是一个链接啊.zip'
    const mentionOffset = text.indexOf('@')
    const message: bridge.IMMessage = {
      id: 'link-boundary-message', conversationId: conversation.id,
      senderId: 'alice', timestamp: 1_700_001_000,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [{
        type: 'text', text,
        entities: [{ type: 'mention', offset: mentionOffset, length: '@某个群友'.length, userId: 'bob' }],
      }] },
    }
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() {
        return { credentials: {}, user: { id: 'self', firstName: 'Link Test User' } }
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return { dialogs: [{ conversation, unreadCount: 0, lastMessage: message }] }
      },
      async getHistory() { return { messages: [message] } },
      async getUser(_session, id) {
        return id === 'alice' ? { id, firstName: 'Alice' }
          : id === 'bob' ? { id, firstName: 'Bob' }
            : null
      },
      async sendMessage() {
        throw new Error('sending is disabled for the link boundary e2e platform')
      },
    }
    const platformId = 'link-boundary-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    try {
      const platformLogin = await waitForPlatformLogin(ctx, platformId)
      const client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x34567890, 0x5abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const chat = dialogs.chats.find((item: any) => item.title === conversation.title)
      const history = await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chat.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)

      expect(history.messages).toHaveLength(1)
      expect(history.messages[0]).toMatchObject({
        _: 'message', message: text,
        entities: [
          { _: 'messageEntityUrl', offset: text.indexOf('http://'), length: 'http://aaa.com'.length },
          { _: 'messageEntityMentionName', offset: mentionOffset, length: '@某个群友'.length },
        ],
      })
      client.close()
    } finally {
      await stop()
    }
  }, 30000)

  it('projects native search hits whose mentioned users were not loaded by dialogs or history', async () => {
    const conversation: bridge.IMConversation = {
      id: 'search-mention-room', kind: 'group', title: 'Search mention room',
    }
    const lastMessage: bridge.IMMessage = {
      id: 'search-baseline', conversationId: conversation.id,
      senderId: 'alice', sender: { id: 'alice', firstName: 'Alice' },
      timestamp: 1_700_001_000,
      content: { parts: [{ type: 'text', text: 'baseline' }] },
    }
    const searchText = '@Carol discussed gpt'
    const searchMessage: bridge.IMMessage = {
      id: 'search-native-hit', conversationId: conversation.id,
      senderId: 'alice', sender: { id: 'alice', firstName: 'Alice' },
      timestamp: 1_700_000_999,
      content: { parts: [{
        type: 'text', text: searchText,
        entities: [{ type: 'mention', offset: 0, length: '@Carol'.length, userId: 'carol' }],
      }] },
    }
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() {
        return { credentials: {}, user: { id: 'self', firstName: 'Search Test User' } }
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return { dialogs: [{ conversation, unreadCount: 0, lastMessage }] }
      },
      async getHistory() { return { messages: [lastMessage, searchMessage] } },
      async getUser(_session, id) {
        return id === 'alice' ? { id, firstName: 'Alice' }
          : id === 'carol' ? { id, firstName: 'Carol' }
            : null
      },
      async sendMessage() {
        throw new Error('sending is disabled for the search mention e2e platform')
      },
    }
    const platformId = 'search-mention-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, platformId)
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x34567894, 0x5abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const chat = dialogs.chats.find((item: any) => item.title === conversation.title)
      const peer = { _: 'inputPeerChannel', channelId: chat.id, accessHash: Long.ZERO }
      // 搜索只看本地投影：先打开会话把历史拉进库里。
      await callRpc(client, key, sid, {
        _: 'messages.getHistory', peer, offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)
      const searched = await callRpc(client, key, sid, {
        _: 'messages.search', peer,
        q: 'gpt', filter: { _: 'inputMessagesFilterEmpty' }, minDate: 0, maxDate: 0,
        offsetId: 0, addOffset: 0, limit: 20, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 10)

      expect(searched.messages).toHaveLength(1)
      expect(searched.messages[0]).toMatchObject({
        _: 'message', message: searchText,
        entities: [{
          _: 'messageEntityMentionName', offset: 0, length: '@Carol'.length,
          userId: expect.any(Number),
        }],
      })
      const mentionedUserId = searched.messages[0].entities[0].userId
      const users = await callRpc(client, key, sid, {
        _: 'users.getUsers',
        id: [{ _: 'inputUser', userId: mentionedUserId, accessHash: Long.ZERO }],
      }, 12)
      expect(users).toMatchObject([{ _: 'user', id: mentionedUserId, firstName: 'Carol' }])
    } finally {
      client?.close()
      await stop()
    }
  }, 30000)

  it('forwards gray-tip service notifications silently without silencing ordinary messages', async () => {
    const conversation: bridge.IMConversation = {
      id: 'gray-tip-room', kind: 'group', title: 'Gray-tip room',
    }
    const serviceMessage: bridge.IMMessage = {
      id: 'gray-tip', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_001_000,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [], serviceAction: { type: 'custom', text: 'Alice joined the group' } },
    }
    const ordinaryMessage: bridge.IMMessage = {
      id: 'ordinary-message', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_000_999,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [{ type: 'text', text: 'ordinary message' }] },
    }
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() {
        return { credentials: {}, user: { id: 'self', firstName: 'Gray-tip Test User' } }
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return { dialogs: [{ conversation, unreadCount: 0, lastMessage: serviceMessage }] }
      },
      async getHistory() { return { messages: [serviceMessage, ordinaryMessage] } },
      async getUser(_session, id) { return id === 'alice' ? { id, firstName: 'Alice' } : null },
      async sendMessage() {
        throw new Error('sending is disabled for the gray-tip e2e platform')
      },
    }
    const platformId = 'gray-tip-silent-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    try {
      const platformLogin = await waitForPlatformLogin(ctx, platformId)
      const client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x34567891, 0x5abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const chat = dialogs.chats.find((item: any) => item.title === conversation.title)
      const history = await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chat.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)
      const service = history.messages.find((message: any) => message._ === 'messageService')
      const ordinary = history.messages.find((message: any) => message._ === 'message')

      expect(service).toMatchObject({
        _: 'messageService', silent: true,
        action: { _: 'messageActionCustomAction', message: 'Alice joined the group' },
      })
      expect(ordinary).toMatchObject({ _: 'message', message: 'ordinary message', silent: false })
      client.close()
    } finally {
      await stop()
    }
  }, 30000)

  it('projects a group join notice as a native join service message over MTProto', async () => {
    const conversation: bridge.IMConversation = {
      id: 'join-room', kind: 'group', title: 'Join room',
    }
    const joinNotice: bridge.IMMessage = {
      id: 'join-notice', conversationId: conversation.id, senderId: 'alice', timestamp: 1_700_001_000,
      sender: { id: 'alice', firstName: 'Alice' },
      content: {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
    }
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
      },
      async getAccount() {
        return { credentials: {}, user: { id: 'self', firstName: 'Join Notice Test User' } }
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return { dialogs: [{ conversation, unreadCount: 0, lastMessage: joinNotice }] }
      },
      async getHistory() { return { messages: [joinNotice] } },
      async getUser(_session, id) {
        if (id === 'bob' || id === 'alice') return { id, firstName: id === 'bob' ? 'Bob' : 'Alice' }
        return null
      },
      async sendMessage() {
        throw new Error('sending is disabled for the join notice e2e platform')
      },
    }
    const platformId = 'join-notice-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    try {
      const platformLogin = await waitForPlatformLogin(ctx, platformId)
      const client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x34567892, 0x5abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const chat = dialogs.chats.find((item: any) => item.title === conversation.title)
      const history = await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chat.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)
      const service = history.messages.find((message: any) => message._ === 'messageService')

      expect(service).toMatchObject({
        _: 'messageService', silent: true,
        fromId: { _: 'peerUser', userId: expect.any(Number) },
        action: { _: 'messageActionChatAddUser', users: [expect.any(Number)] },
      })
      // The joined member is part of the history payload, which is how clients
      // resolve and link the name the join action points at.
      const [joinedUserId] = service.action.users
      expect(history.users).toEqual(expect.arrayContaining([
        expect.objectContaining({ _: 'user', id: joinedUserId, firstName: 'Bob' }),
      ]))
      expect(service.fromId.userId).not.toBe(joinedUserId)
      client.close()
    } finally {
      await stop()
    }
  }, 30000)

  it('opens message-bundle previews through the Cordis projection plugin', async () => {
    const parent: bridge.IMConversation = {
      id: 'parent-room', kind: 'group', title: 'Parent room',
    }
    const outerBundle: bridge.IMMessageBundle = {
      id: 'bundle:outer', title: 'Alice 和 Bob 的聊天记录',
      preview: 'Bob: 查看嵌套聊天记录\nAlice: outer last message',
      locator: { id: 'outer' },
    }
    const innerBundle: bridge.IMMessageBundle = {
      id: 'bundle:inner', title: 'Bob 和 Carol 的聊天记录',
      preview: 'Carol: inner first message', locator: { id: 'inner' },
    }
    const merged: bridge.IMMessage = {
      id: 'merged-root', conversationId: parent.id, senderId: 'alice', timestamp: 1_700_001_000,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [{ type: 'message-bundle', bundle: outerBundle }] },
    }
    const avatarPayloads = new Map<string, string>([
      ['avatar:user:bob:original-v1', 'bob-avatar-bytes'],
      ['avatar:user:carol:original-v1', 'carol-avatar-bytes'],
    ])
    const bundleAvatar = {
      id: 'avatar:group:parent-room:original-v1',
      kind: 'image' as const,
      mimeType: 'image/jpeg',
      locator: { avatar: 'parent-room' },
    }
    const outerFirst: bridge.IMMessageSnapshot = {
      id: 'outer-first', senderId: 'bob', timestamp: 1_700_000_997,
      sender: {
        id: 'bob', firstName: 'Bob',
        avatar: {
          id: 'avatar:user:bob:original-v1', kind: 'image', mimeType: 'image/jpeg',
          locator: { avatar: 'bob' },
        },
      },
      content: { parts: [{ type: 'message-bundle', bundle: innerBundle }] },
    }
    const outerLast: bridge.IMMessageSnapshot = {
      id: 'outer-last', senderId: 'alice', timestamp: 1_700_000_999,
      sender: { id: 'alice', firstName: 'Alice' },
      content: { parts: [{ type: 'text', text: 'outer last message' }] },
    }
    const innerFirst: bridge.IMMessageSnapshot = {
      id: 'inner-first', senderId: 'carol', timestamp: 1_700_000_995,
      sender: {
        id: 'carol', firstName: 'Carol',
        avatar: {
          id: 'avatar:user:carol:original-v1', kind: 'image', mimeType: 'image/jpeg',
          locator: { avatar: 'carol' },
        },
      },
      content: { parts: [{ type: 'text', text: 'inner first message' }] },
    }
    const innerLast: bridge.IMMessageSnapshot = {
      id: 'inner-last', senderId: 'bob', timestamp: 1_700_000_996,
      sender: { id: 'bob', firstName: 'Bob' },
      content: { parts: [{ type: 'text', text: 'inner last message' }] },
    }
    let virtualMemberCalls = 0
    let virtualReactionCalls = 0
    const readTargets: bridge.IMReadTarget[] = []
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    const historyCalls: string[] = []
    const bundleLoads: string[] = []
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        sync: { readState: { read: true, write: true, events: false } },
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: false, subchannels: false },
        members: { list: true, administrators: true, permissions: true },
        reactions: { read: true, write: false, events: false, actorList: false, maxSelected: 0 },
      },
      messageBundles: {
        async load(_session, locator) {
          const id = (locator as { id: string }).id
          bundleLoads.push(id)
          return id === 'outer' ? [outerFirst, outerLast] : [innerFirst, innerLast]
        },
        async avatar() {
          return bundleAvatar
        },
      },
      async *downloadMedia(_session, media) {
        const id = (media.locator as { avatar?: string }).avatar
        yield new TextEncoder().encode(
          id ? (avatarPayloads.get(media.id) ?? 'bundle-avatar-bytes') : 'bundle-media',
        )
      },
      async getAccount() {
        return { credentials: {}, user: { id: 'self', firstName: 'Virtual Test User' } }
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() {
        return { dialogs: [{ conversation: parent, unreadCount: 0, lastMessage: merged }] }
      },
      async getHistory(_session, conversation) {
        historyCalls.push(conversation.id)
        return { messages: conversation.id === parent.id ? [merged] : [] }
      },
      async getUser(_session, id) {
        return id === 'alice' ? { id, firstName: 'Alice' }
          : id === 'bob' ? { id, firstName: 'Bob' }
            : id === 'carol' ? { id, firstName: 'Carol' }
            : null
      },
      async sendMessage() {
        throw new Error('sending is disabled for the message-bundle e2e platform')
      },
      async getConversationMembers() {
        virtualMemberCalls++
        throw new Error('message bundles must not query conversation members')
      },
      async getAvailableReactions() {
        virtualReactionCalls++
        throw new Error('message bundles must not query conversation reactions')
      },
      async markRead(_session, target) {
        readTargets.push(target)
      },
    }
    const platformId = 'virtual-preview-e2e'
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    try {
      const platformLogin = await waitForPlatformLogin(ctx, platformId)
      const client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x34567890, 0x3abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+' + platformLogin.auth.virtualPhone,
        apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 4)
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', excludePinned: true, folderId: 0,
        offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 6)
      const parentChat = dialogs.chats.find((chat: any) => chat.title === parent.title)
      const parentHistory = await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: parentChat.id, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)
      const preview = parentHistory.messages[0]
      const outerChat = parentHistory.chats.find((chat: any) => chat.title === outerBundle.title)
      const outerUrl = new RegExp('^https://t\\.me/bridgebundle_' + outerChat.id + '/[1-9][0-9]*$')
      expect(preview).toMatchObject({
        _: 'message', message: '查看聊天记录',
        entities: [{ _: 'messageEntityTextUrl', url: expect.stringMatching(outerUrl) }],
        media: { webpage: {
          _: 'webPage', type: 'telegram_message', title: outerBundle.title,
          description: outerBundle.preview, url: expect.stringMatching(outerUrl),
        } },
      })
      expect(bundleLoads).toEqual(['outer'])

      expect(handler).toBeTypeOf('function')
      await handler!({
        type: 'message', conversation: parent,
        message: { ...merged, id: 'merged-live', timestamp: merged.timestamp + 1 },
      })
      const livePreview = await readPush(client, key)
      // The live message is its own stored row, so it carries its own copy of
      // the merged forward: the transcript keeps the durable chat id of the
      // message it belongs to, which is not the one the first copy got.
      const liveUrl = livePreview.updates[0].message.entities[0].url as string
      const liveChatId = Number(/bridgebundle_(\d+)\//.exec(liveUrl)![1])
      expect(liveChatId).not.toBe(outerChat.id)
      expect(livePreview).toMatchObject({
        _: 'updates',
        updates: [{ message: {
          _: 'message', message: '查看聊天记录',
          entities: [{ _: 'messageEntityTextUrl', url: liveUrl }],
        } }],
        chats: [{ _: 'channel', title: parent.title }, { _: 'chat', id: liveChatId }],
      })

      client.close()
      const fresh = await TestClient.connect(port)
      const freshSid = new Long(0x45678901, 0x4abc, false)
      const peer = { _: 'inputPeerChat', chatId: outerChat.id }
      expect(await callRpc(fresh, key, freshSid, {
        _: 'contacts.resolveUsername', username: 'bridgebundle_' + outerChat.id,
      }, 10)).toMatchObject({
        _: 'contacts.resolvedPeer', peer: { _: 'peerChat', chatId: outerChat.id },
      })
      const outerHistory = await callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer,
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 11)
      // Both the transcript senders and the archive's own chat carry the
      // avatars the adapter reported, and the file route serves their bytes.
      const transcriptChat = (outerHistory.chats as any[])
        .find((chat) => chat.id === outerChat.id)
      const outerChatPhoto = transcriptChat?.photo
      expect(outerChatPhoto?._).toBe('chatPhoto')
      const bobUser = (outerHistory.users as any[]).find((user) => user.firstName === 'Bob')
      expect(bobUser?.photo).toMatchObject({
        _: 'userProfilePhoto',
        photoId: Long.fromNumber(bridge.stableId('avatar:avatar:user:bob:original-v1')),
      })
      const transcriptUserAvatar = await callRpc(fresh, key, freshSid, {
        _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
        location: {
          _: 'inputPeerPhotoFileLocation', big: false,
          peer: { _: 'inputPeerUser', userId: bobUser.id, accessHash: bobUser.accessHash },
          photoId: bobUser.photo.photoId,
        },
      }, 60)
      expect(transcriptUserAvatar._).toBe('upload.file')
      expect(new TextDecoder().decode(transcriptUserAvatar.bytes)).toBe('bob-avatar-bytes')
      const transcriptChatAvatar = await callRpc(fresh, key, freshSid, {
        _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
        location: {
          _: 'inputPeerPhotoFileLocation', big: true,
          peer: { _: 'inputPeerChat', chatId: outerChat.id },
          photoId: outerChatPhoto.photoId,
        },
      }, 61)
      expect(new TextDecoder().decode(transcriptChatAvatar.bytes)).toBe('bundle-avatar-bytes')
      // The card carries no image at all: a `telegram_message` web page photo
      // is a full-width banner in Telegram Android, so the archived chat
      // avatar stays on the transcript peer only.
      expect(preview.media?.webpage?.photo).toBeUndefined()
      const fullChat = await callRpc(fresh, key, freshSid, {
        _: 'messages.getFullChat', chatId: outerChat.id,
      }, 62)
      const fullChatPhoto = fullChat.fullChat?.chatPhoto
      expect(fullChatPhoto?._).toBe('photo')
      const profilePhoto = await callRpc(fresh, key, freshSid, {
        _: 'upload.getFile', precise: false, cdnSupported: false, offset: 0, limit: 64,
        location: {
          _: 'inputPhotoFileLocation', id: fullChatPhoto.id,
          accessHash: fullChatPhoto.accessHash,
          fileReference: fullChatPhoto.fileReference, thumbSize: 'x',
        },
      }, 63)
      expect(new TextDecoder().decode(profilePhoto.bytes)).toBe('bundle-avatar-bytes')
      const nestedPreview = outerHistory.messages.find((message: any) => message.message === '查看聊天记录')
      const innerChat = outerHistory.chats.find((chat: any) => chat.title === innerBundle.title)
      const innerUrl = new RegExp('^https://t\\.me/bridgebundle_' + innerChat.id + '/[1-9][0-9]*$')
      expect(outerHistory.messages).toMatchObject([
        { _: 'message', message: 'outer last message' },
        { _: 'message', message: '查看聊天记录' },
      ])
      expect(nestedPreview).toMatchObject({
        media: { webpage: {
          _: 'webPage', title: innerBundle.title,
          description: innerBundle.preview, url: expect.stringMatching(innerUrl),
        } },
      })
      // One load per distinct source message plus the nested archive: the live
      // message carries its own copy of the same merged forward, and a
      // transcript is addressed by the stored row it came from.
      expect(bundleLoads).toEqual(['outer', 'outer', 'inner'])
      // The deep link opens the transcript from its first message, so a
      // desktop client that loads history around the anchor must receive the
      // anchor itself with the rest of the bundle below it.
      const outerAnchor = Number(new URL(preview.entities[0].url).pathname.split('/').at(-1))
      expect(nestedPreview.id).toBe(outerAnchor)
      await expect(callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer,
        offsetId: outerAnchor, offsetDate: 0, addOffset: -25, limit: 50,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 40)).resolves.toMatchObject({
        messages: [
          { _: 'message', message: 'outer last message' },
          { _: 'message', id: outerAnchor, message: '查看聊天记录' },
        ],
      })
      // A client whose cached deep link still points at the newest message asks
      // for the beginning of the transcript with the documented sentinel.
      await expect(callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer,
        offsetId: 1, offsetDate: 0, addOffset: 0, limit: 1,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 42)).resolves.toMatchObject({
        messages: [{ _: 'message', id: outerAnchor, message: '查看聊天记录' }],
      })
      const innerAnchor = Number(new URL(nestedPreview.media.webpage.url).pathname.split('/').at(-1))
      await expect(callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer: { _: 'inputPeerChat', chatId: innerChat.id },
        offsetId: 1, offsetDate: 0, addOffset: 0, limit: 1,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 43)).resolves.toMatchObject({
        messages: [{ _: 'message', id: innerAnchor, message: 'inner first message' }],
      })
      await expect(callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer: { _: 'inputPeerChat', chatId: innerChat.id },
        offsetId: innerAnchor, offsetDate: 0, addOffset: -25, limit: 50,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 41)).resolves.toMatchObject({
        messages: [
          { _: 'message', message: 'inner last message' },
          { _: 'message', id: innerAnchor, message: 'inner first message' },
        ],
      })
      await expect(callRpc(fresh, key, freshSid, {
        _: 'messages.readHistory', peer, maxId: outerHistory.messages[0].id,
      }, 12)).resolves.toMatchObject({ _: 'messages.affectedMessages' })
      expect(readTargets).toEqual([])
      expect(await callRpc(fresh, key, freshSid, {
        _: 'contacts.resolveUsername', username: 'bridgebundle_' + innerChat.id,
      }, 13)).toMatchObject({
        _: 'contacts.resolvedPeer', peer: { _: 'peerChat', chatId: innerChat.id },
      })
      expect(await callRpc(fresh, key, freshSid, {
        _: 'messages.getHistory', peer: { _: 'inputPeerChat', chatId: innerChat.id },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 15)).toMatchObject({
        messages: [{ message: 'inner last message' }, { message: 'inner first message' }],
      })
      expect(await callRpc(fresh, key, freshSid, {
        _: 'messages.getFullChat', chatId: outerChat.id,
      }, 17)).toMatchObject({
        _: 'messages.chatFull',
        fullChat: {
          _: 'chatFull', id: outerChat.id,
          chatPhoto: { _: 'photo', id: outerChatPhoto.photoId },
        },
        chats: [{ _: 'chat', left: true, id: outerChat.id, photo: { _: 'chatPhoto' } }],
      })
      expect(await callRpc(fresh, key, freshSid, {
        _: 'messages.getScheduledHistory', peer, hash: Long.ZERO,
      }, 19)).toMatchObject({ _: 'messages.messages', messages: [] })
      expect(virtualMemberCalls).toBe(0)
      expect(virtualReactionCalls).toBe(0)
      expect(historyCalls.every((id) => id === parent.id)).toBe(true)
      const persisted = await ctx.database.get('mtproto_im_conversation', {
        platformSessionId: platformLogin.session.id,
      })
      expect(persisted.map((row) => row.platformConversationId)).not.toContain(outerBundle.id)
      expect(persisted.map((row) => row.platformConversationId)).not.toContain(innerBundle.id)
      fresh.close()
    } finally {
      await stop()
    }
  }, 30000)

  it('persists a push-only platform event and delivers it only after commit', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    let currentConversation: bridge.IMConversation | undefined
    let currentMessage: bridge.IMMessage | undefined
    let remoteBytes = new Uint8Array()
    let sentSequence = 0
    const deletedMessageIds: string[] = []
    const transferProgress: bridge.IMTransferProgress[] = []
    const platformId = 'push-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
        conversations: { groups: true, channels: true, subchannels: true },
        messageActions: {
          delete: { own: { supported: true }, others: { supported: false } },
          edit: { mode: 'delete-and-resend' },
          forward: { mode: 'unsupported', preservesAuthor: false },
        },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() {
        return {
          dialogs: currentConversation && currentMessage
            ? [{ conversation: currentConversation, unreadCount: 1, lastMessage: currentMessage }]
            : [],
        }
      },
      async getHistory(_session, conversation) {
        return {
          messages: currentMessage?.conversationId === conversation.id ? [currentMessage] : [],
        }
      },
      async sendMessage(_session, target, content, options) {
        const output: bridge.IMMessagePart[] = []
        for (const part of content.parts) {
          if (part.type === 'text') {
            output.push(part)
            continue
          }
          if (part.type !== 'media') throw new Error('sticker input is not supported by this harness')
          const chunks: Uint8Array[] = []
          let size = 0
          for await (const chunk of part.media.source.stream({ signal: options?.signal })) {
            chunks.push(chunk)
            size += chunk.length
            await options?.onProgress?.({
              phase: 'upload', mediaIndex: 0, transferredBytes: size, totalBytes: part.media.source.size,
            })
          }
          remoteBytes = new Uint8Array(size)
          let offset = 0
          for (const chunk of chunks) {
            remoteBytes.set(chunk, offset)
            offset += chunk.length
          }
          output.push({
            type: 'media',
            media: {
              id: 'remote-file', kind: part.media.kind, name: part.media.name,
              mimeType: part.media.mimeType, size, locator: { id: 'remote-file' },
            },
          })
        }
        return {
          id: `sent-${++sentSequence}`, conversationId: target.id, senderId: 'self', outgoing: true,
          timestamp: 1_800_000_101, content: { parts: output },
        }
      },
      async deleteMessages(_session, _target, ids) {
        deletedMessageIds.push(...ids)
      },
      async *downloadMedia(_session, _media, options) {
        const offset = options?.offset ?? 0
        const bytes = remoteBytes.subarray(offset, offset + (options?.limit ?? remoteBytes.length))
        await options?.onProgress?.({
          phase: 'download', mediaIndex: 0, transferredBytes: bytes.length, totalBytes: bytes.length,
        })
        yield bytes
      },
      async getUser(_session, id) { return { id, firstName: id === 'sender' ? 'Sender' : id } },
    }
    const uploadPath = await mkdtemp(join(tmpdir(), 'mtproto-bridge-upload-e2e-'))
    const { ctx, port, pubKey, stop } = await startApp({
      bridgeConfig: {
        uploadPath,
        onTransferProgress: (_session, progress) => { transferProgress.push(progress) },
      },
      platform: { id: platformId, adapter: platform },
    })
    let client: TestClient | undefined
    let observer: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'push-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Push User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'push-auth', virtualPhone: '88800777', totpSecret: '22'.repeat(20),
        platformId, platformSessionId: 'push-ps',
      })
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x56789abc, 0x5abc, false)
      const code = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+88800777', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 4)
      const authorization = await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: '88800777', phoneCodeHash: code.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('22'.repeat(20)),
      }, 6)
      expect(authorization).toMatchObject({
        _: 'auth.authorization', user: { self: true, premium: true, phone: '88800777' },
      })
      expect(handler).toBeTypeOf('function')
      expect(await callRpc(client, key, sid, {
        _: 'users.getUsers',
        id: [{ _: 'inputUser', userId: authorization.user.id, accessHash: Long.ZERO }],
      }, 7)).toMatchObject([{
        _: 'user', id: authorization.user.id, self: true, premium: true,
      }])
      expect(await callRpc(client, key, sid, { _: 'updates.getState' }, 8)).toMatchObject({ pts: 1, seq: 0 })

      const conversation: bridge.IMConversation = { id: 'push-group', kind: 'group', title: 'Push Group' }
      const message: bridge.IMMessage = {
        id: `opaque:${'x'.repeat(8_192)}`, conversationId: conversation.id, senderId: 'self', outgoing: true,
        timestamp: 1_800_000_100, metadata: { qqMsgSeq: '250000', telegramMessageId: 250_000 },
        content: { parts: [{ type: 'text', text: 'arrived by subscribe' }] },
      }
      currentConversation = conversation
      currentMessage = message
      await handler!({ type: 'message', conversation, message })

      const pushed = await readPush(client, key)
      expect(pushed).toMatchObject({
        _: 'updates', seq: 1,
        updates: [{
          _: 'updateNewChannelMessage', pts: 2, ptsCount: 1,
          message: { id: 0x40000007, peerId: { _: 'peerChannel' }, message: 'arrived by subscribe' },
        }],
        chats: [{ _: 'channel', megagroup: true, title: 'Push Group' }],
        users: [{ _: 'user', self: true, premium: true, phone: '88800777' }],
      })
      expect(pushed.users).toHaveLength(1)
      const [stored] = await ctx.database.get('mtproto_im_message', {})
      expect(stored).toMatchObject({ primaryPlatformMessageId: message.id, text: 'arrived by subscribe' })

      const editedMessage: bridge.IMMessage = {
        ...message,
        content: { parts: [{ type: 'text', text: 'edited by subscribe' }] },
        metadata: { revision: 2 },
      }
      currentMessage = editedMessage
      await handler!({
        type: 'message-edit', eventId: 'push-edit-2', conversation, message: editedMessage,
      })
      const editedPush = await readPush(client, key)
      expect(editedPush).toMatchObject({
        _: 'updates', seq: 2,
        updates: [{
          _: 'updateEditChannelMessage', pts: 3, ptsCount: 1,
          message: { id: pushed.updates[0].message.id, message: 'edited by subscribe' },
        }],
      })
      const [editedStored] = await ctx.database.get('mtproto_im_message', { id: stored.id })
      expect(editedStored).toMatchObject({ text: 'edited by subscribe', deleted: false })
      const chatId = pushed.chats[0].id
      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 10_009)
      expect(dialogs.dialogs).toMatchObject([{
        _: 'dialog', peer: { _: 'peerChannel', channelId: chatId },
        topMessage: pushed.updates[0].message.id, pts: editedPush.updates[0].pts,
      }])
      expect(await callRpc(client, key, sid, {
        _: 'channels.getFullChannel',
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
      }, 10_010)).toMatchObject({
        _: 'messages.chatFull', fullChat: { _: 'channelFull', id: chatId, pts: editedPush.updates[0].pts },
      })
      expect(await callRpc(client, key, sid, {
        _: 'channels.getMessages',
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
        id: [{ _: 'inputMessageID', id: pushed.updates[0].message.id }],
      }, 10_011)).toMatchObject({
        _: 'messages.channelMessages', pts: editedPush.updates[0].pts,
        messages: [{ _: 'message', id: pushed.updates[0].message.id, message: 'edited by subscribe' }],
      })

      await handler!({
        type: 'message-delete', eventId: 'push-delete-1', conversation,
        messageIds: [message.id], timestamp: 1_800_000_102,
      })
      const deletedPush = await readPush(client, key)
      expect(deletedPush).toMatchObject({
        _: 'updates', seq: 3,
        updates: [{
          _: 'updateDeleteChannelMessages', pts: 4, ptsCount: 1,
          messages: [pushed.updates[0].message.id],
        }],
      })
      const [deletedStored] = await ctx.database.get('mtproto_im_message', { id: stored.id })
      expect(deletedStored.deleted).toBe(true)
      expect(await callRpc(client, key, sid, { _: 'updates.getState' }, 10)).toMatchObject({ pts: 1, seq: 3 })
      expect(await callRpc(client, key, sid, {
        _: 'updates.getDifference', pts: 1, date: 0, qts: 0,
      }, 11)).toMatchObject({
        _: 'updates.difference',
        otherUpdates: [{ _: 'updateChannelTooLong', channelId: chatId, pts: 4 }],
        state: { seq: 3 },
      })
      const channelDifference = await callRpc(client, key, sid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
      }, 12)
      expect(channelDifference).toMatchObject({
        _: 'updates.channelDifference', final: true, pts: 4,
        newMessages: [{ _: 'message', message: 'arrived by subscribe' }],
        otherUpdates: [
          { _: 'updateEditChannelMessage', message: { message: 'edited by subscribe' } },
          { _: 'updateDeleteChannelMessages', messages: [pushed.updates[0].message.id] },
        ],
      })
      const storedUpdates = await ctx.database.get('mtproto_update_delivery', {})
      expect(storedUpdates).toHaveLength(3)
      expect(storedUpdates.every((delivery) => delivery.payload instanceof ArrayBuffer)).toBe(true)

      const raceStore = new bridge.MessageStore(ctx.database, undefined, ctx.updateStore)
      const raceEventKey = 'push-ps:e2e:pending-channel-payload'
      const pending = await raceStore.prepareUpdateDelivery(
        raceEventKey, 'push-ps', 1, 1_800_000_103, chatId,
      )
      expect(await callRpc(client, key, sid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 4, limit: 100,
      }, 13)).toMatchObject({
        _: 'updates.channelDifferenceEmpty', final: true, pts: 4, timeout: 1,
      })
      expect(await raceStore.updateStore.get(raceEventKey)).toMatchObject({
        pts: 5, payload: null, published: false,
      })

      const replayMessageId = pushed.updates[0].message.id + 16
      await raceStore.updateStore.setPayload(raceEventKey, updateToJson({
        _: 'updates',
        updates: [{
          _: 'updateNewChannelMessage',
          message: {
            ...pushed.updates[0].message,
            id: replayMessageId,
            date: pending.date,
            message: 'payload completed after difference',
          },
          pts: pending.pts,
          ptsCount: pending.ptsCount,
        }],
        users: pushed.users,
        chats: pushed.chats,
        date: pending.date,
        seq: pending.seq,
      }))
      expect(await callRpc(client, key, sid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 4, limit: 100,
      }, 15)).toMatchObject({
        _: 'updates.channelDifference', final: true, pts: 5,
        newMessages: [{ id: replayMessageId, message: 'payload completed after difference' }],
      })

      expect(await callRpc(client, key, sid, {
        _: 'upload.saveFilePart', fileId: Long.fromNumber(700), filePart: 0,
        bytes: new TextEncoder().encode('stream-'),
      }, 14)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(client, key, sid, {
        _: 'upload.saveFilePart', fileId: Long.fromNumber(700), filePart: 1,
        bytes: new TextEncoder().encode('through'),
      }, 16)).toEqual({ _: 'boolTrue' })
      const sentMedia = await callRpc(client, key, sid, {
        _: 'messages.sendMedia',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        randomId: Long.fromNumber(700),
        message: 'file caption',
        media: {
          _: 'inputMediaUploadedDocument',
          file: { _: 'inputFile', id: Long.fromNumber(700), parts: 2, name: 'stream.txt', md5Checksum: '' },
          mimeType: 'text/plain', attributes: [{ _: 'documentAttributeFilename', fileName: 'stream.txt' }],
        },
      }, 18)
      expect(sentMedia).toMatchObject({
        _: 'updates', seq: 0,
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(700) },
          {
            _: 'updateNewChannelMessage',
            message: { message: 'file caption', media: { _: 'messageMediaDocument' } },
          },
        ],
      })
      expect(new TextDecoder().decode(remoteBytes)).toBe('stream-through')
      const sentDocument = sentMedia.updates[1].message.media.document
      const downloaded = await callRpc(client, key, sid, {
        _: 'upload.getFile', offset: 7, limit: 7,
        location: {
          _: 'inputDocumentFileLocation', id: sentDocument.id, accessHash: sentDocument.accessHash,
          fileReference: sentDocument.fileReference, thumbSize: '',
        },
      }, 20)
      expect(new TextDecoder().decode(downloaded.bytes)).toBe('through')
      expect(transferProgress).toMatchObject([
        { phase: 'upload', transferredBytes: 7, totalBytes: 14 },
        { phase: 'upload', transferredBytes: 14, totalBytes: 14 },
        { phase: 'download', transferredBytes: 7, totalBytes: 7 },
      ])

      observer = await TestClient.connect(port)
      const observerKey = await doClientHandshake(observer, pubKey)
      const observerSid = new Long(0x6789abcd, 0x6abc, false)
      const observerCode = await callRpc(observer, observerKey, observerSid, {
        _: 'auth.sendCode', phoneNumber: '+88800777', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 22)
      await callRpc(observer, observerKey, observerSid, {
        _: 'auth.signIn', phoneNumber: '88800777', phoneCodeHash: observerCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('22'.repeat(20)),
      }, 24)

      const editResult = await callRpc(client, key, sid, {
        _: 'messages.editMessage',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        id: sentMedia.updates[1].message.id, message: 'replacement after recall',
      }, 26)
      expect(editResult).toMatchObject({
        _: 'updatesCombined', seqStart: 6, seq: 7,
        updates: [
          {
            _: 'updateDeleteChannelMessages', messages: [sentMedia.updates[1].message.id], ptsCount: 1,
          },
          {
            _: 'updateNewChannelMessage', ptsCount: 1,
            message: { message: 'replacement after recall', out: true },
          },
        ],
      })
      expect(deletedMessageIds).toEqual(['sent-1'])

      const recalledPush = await readPush(observer, observerKey)
      const replacementPush = await readPush(observer, observerKey)
      expect(recalledPush).toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateDeleteChannelMessages', messages: [sentMedia.updates[1].message.id], ptsCount: 1,
        }],
      })
      expect(replacementPush).toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateNewChannelMessage', ptsCount: 1,
          message: { message: 'replacement after recall', out: true },
        }],
      })
      expect(replacementPush.updates[0].message.id).not.toBe(sentMedia.updates[1].message.id)
      expect(replacementPush.updates[0].pts).toBe(recalledPush.updates[0].pts + 1)
      expect(editResult.updates).toEqual([recalledPush.updates[0], replacementPush.updates[0]])

      const replacementHistory = await callRpc(observer, observerKey, observerSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 28)
      expect(replacementHistory.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: replacementPush.updates[0].message.id, message: 'replacement after recall' }),
      ]))
      expect(replacementHistory.messages.some((item: any) => item.id === sentMedia.updates[1].message.id)).toBe(false)
    } finally {
      observer?.close()
      client?.close()
      await stop()
      await rm(uploadPath, { recursive: true, force: true })
    }
  }, 15000)

  it('pushes a platform message to every parallel connection that has no updates stream yet', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    let currentConversation: bridge.IMConversation | undefined
    let currentMessage: bridge.IMMessage | undefined
    const platformId = 'parallel-push-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
        conversations: { groups: true, channels: true, subchannels: true },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() { return { dialogs: [] } },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
      async getUser(_session, id) { return { id, firstName: id === 'sender' ? 'Sender' : id } },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let main: TestClient | undefined
    let parallel: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'parallel-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Parallel User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'parallel-auth', virtualPhone: '88800780', totpSecret: '22'.repeat(20),
        platformId, platformSessionId: 'parallel-ps',
      })

      main = await TestClient.connect(port)
      const key = await doClientHandshake(main, pubKey)
      const sid = new Long(0x3333cccc, 0x3ccc, false)
      const code = await callRpc(main, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+88800780', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 300)
      const authorization = await callRpc(main, key, sid, {
        _: 'auth.signIn', phoneNumber: '88800780', phoneCodeHash: code.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('22'.repeat(20)),
      }, 302)
      // Deliberately no updates.getState here. Telegram Desktop opens parallel
      // main/upload/download connections on one auth key, and a reconnecting
      // client has a window where none of them has declared an updates stream.
      // Sending to an arbitrary one of them drops the push on the others.
      parallel = await TestClient.connect(port)
      const parallelSid = new Long(0x4444dddd, 0x4ddd, false)
      // Any authorized RPC binds this connection to the stored auth key without
      // marking it as accepting updates.
      await expect(callRpc(parallel, key, parallelSid, {
        _: 'users.getUsers',
        id: [{ _: 'inputUser', userId: authorization.user.id, accessHash: Long.ZERO }],
      }, 304)).resolves.toBeTruthy()

      currentConversation = { id: 'parallel-group', kind: 'group', title: 'Parallel Group' }
      currentMessage = {
        id: 'parallel-1', conversationId: 'parallel-group', senderId: 'sender',
        timestamp: 1_800_000_300, content: { parts: [{ type: 'text', text: 'to every connection' }] },
      }
      await handler!({ type: 'message', conversation: currentConversation, message: currentMessage })

      const parallelPush = await readPush(parallel, key)
      expect(parallelPush).toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateNewChannelMessage', message: { message: 'to every connection' } }],
      })
      const mainPush = await readPush(main, key)
      expect(mainPush).toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateNewChannelMessage', message: { message: 'to every connection' } }],
      })
    } finally {
      parallel?.close()
      main?.close()
      await stop()
    }
  }, 15000)

  it('serves the inline custom emoji document its live update advertises', async () => {
    const asset = Uint8Array.from({ length: 160 }, (_, index) => (index * 7 + 3) & 0xff)
    const definition: bridge.IMReactionDefinition = {
      key: '1:14', title: 'QQ 微笑',
      presentation: {
        type: 'custom', alt: '🙂',
        resource: {
          version: 7, format: 'static', mimeType: 'image/png',
          width: 128, height: 128, size: asset.length, locator: { asset: 'inline-emoji' },
        },
      },
    }
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    const platformId = 'inline-emoji-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
        conversations: { groups: true, channels: true, subchannels: true },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() { return { dialogs: [] } },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
      async getUser(_session, id) { return { id, firstName: id } },
      async *downloadReactionResource(_session, _resource, options = {}) {
        const offset = Math.max(0, options.offset ?? 0)
        yield asset.subarray(offset, offset + (options.limit ?? asset.length))
      },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let client: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'inline-emoji-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Inline Emoji User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'inline-emoji-auth', virtualPhone: '88800781', totpSecret: '33'.repeat(20),
        platformId, platformSessionId: 'inline-emoji-ps',
      })

      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x5555eeee, 0x5eee, false)
      const code = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+88800781', apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 400)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: '88800781', phoneCodeHash: code.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('33'.repeat(20)),
      }, 401)
      await callRpc(client, key, sid, { _: 'updates.getState' }, 402)

      const conversation: bridge.IMConversation = {
        id: 'inline-emoji-group', kind: 'group', title: 'Inline Emoji Group',
      }
      const message: bridge.IMMessage = {
        id: 'inline-emoji-1', conversationId: conversation.id, senderId: 'sender',
        timestamp: 1_800_000_400,
        content: { parts: [{
          type: 'text', text: '🙂',
          entities: [{ type: 'custom-emoji', offset: 0, length: 2, definition }],
        }] },
      }
      await handler!({ type: 'message', conversation, message })

      const push = await readPush(client, key)
      const pushed = push.updates
        .find((update: any) => update._ === 'updateNewChannelMessage').message
      const entity = pushed.entities
        .find((item: any) => item._ === 'messageEntityCustomEmoji')
      // The entity must name the document every lookup resolves, otherwise the
      // client asks for an id the relay cannot answer and renders nothing.
      expect(entity.documentId.toNumber())
        .toBe(bridge.customReactionDocumentId('inline-emoji-ps', definition))

      const documents = await callRpc(client, key, sid, {
        _: 'messages.getCustomEmojiDocuments', documentId: [entity.documentId],
      }, 403)
      expect(documents).toMatchObject([{
        _: 'document', mimeType: 'image/png', size: asset.length,
      }])
      expect(documents[0].id.toString()).toBe(entity.documentId.toString())
      const file = await callRpc(client, key, sid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputDocumentFileLocation',
          id: entity.documentId, accessHash: entity.documentId,
          fileReference: documents[0].fileReference, thumbSize: '',
        },
      }, 404)
      expect(file.bytes).toEqual(asset)
    } finally {
      client?.close()
      await stop()
    }
  }, 15000)

  it('pushes a platform message to a second authorized device', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    let currentConversation: bridge.IMConversation | undefined
    let currentMessage: bridge.IMMessage | undefined
    const platformId = 'second-device-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: true, files: true, mixed: true, maxTextLength: 4096, maxMedia: 10 },
        conversations: { groups: true, channels: true, subchannels: true },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() { return { dialogs: [] } },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
      async getUser(_session, id) { return { id, firstName: id === 'sender' ? 'Sender' : id } },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let desktop: TestClient | undefined
    let mobile: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'second-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Second User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'second-auth', virtualPhone: '88800781', totpSecret: '22'.repeat(20),
        platformId, platformSessionId: 'second-ps',
      })

      // Two sign-ins on the same account produce two distinct permanent auth
      // keys, which is what a phone and a desktop look like to the bridge.
      const signIn = async (client: TestClient, sid: Long, base: number) => {
        const key = await doClientHandshake(client, pubKey)
        const code = await callRpc(client, key, sid, {
          _: 'auth.sendCode', phoneNumber: '+88800781', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
        }, base)
        await callRpc(client, key, sid, {
          _: 'auth.signIn', phoneNumber: '88800781', phoneCodeHash: code.phoneCodeHash,
          phoneCode: bridge.generateLoginCode('22'.repeat(20)),
        }, base + 2)
        await expect(callRpc(client, key, sid, { _: 'updates.getState' }, base + 4))
          .resolves.toMatchObject({ _: 'updates.state' })
        return key
      }

      desktop = await TestClient.connect(port)
      const desktopKey = await signIn(desktop, new Long(0x5555eeee, 0x5eee, false), 400)
      mobile = await TestClient.connect(port)
      const mobileKey = await signIn(mobile, new Long(0x6666ffff, 0x6fff, false), 420)

      currentConversation = { id: 'second-group', kind: 'group', title: 'Second Group' }
      currentMessage = {
        id: 'second-1', conversationId: 'second-group', senderId: 'sender',
        timestamp: 1_800_000_400, content: { parts: [{ type: 'text', text: 'to both devices' }] },
      }
      await handler!({ type: 'message', conversation: currentConversation, message: currentMessage })

      const desktopPush = await readPush(desktop, desktopKey)
      const mobilePush = await readPush(mobile, mobileKey)
      expect(desktopPush).toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateNewChannelMessage', message: { message: 'to both devices' } }],
      })
      expect(mobilePush).toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateNewChannelMessage', message: { message: 'to both devices' } }],
      })
    } finally {
      mobile?.close()
      desktop?.close()
      await stop()
    }
  }, 15000)

  it('broadcasts the recent-reaction refresh to the other authorized device', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    const platformId = 'reaction-recent-e2e'
    const available: bridge.IMReactionDefinition[] = [
      { key: 'like', presentation: { type: 'emoji', emoticon: '👍' } },
      { key: 'fire', presentation: { type: 'emoji', emoticon: '🔥' } },
    ]
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: true },
        reactions: { read: true, write: true, events: false, actorList: false, maxSelected: 20 },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getDialogs() { return { dialogs: [] } },
      async getHistory() { return { messages: [] } },
      async sendMessage() { throw new Error('unused') },
      async getUser(_session, id) { return { id, firstName: id } },
      async getAvailableReactions() { return { available, reactions: [], maxSelected: 20 } },
      async setMessageReactions(_session, _target, keys) {
        return {
          available,
          reactions: keys.map((key) => ({ key, count: 1, selected: true })),
          maxSelected: 20,
        }
      },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let desktop: TestClient | undefined
    let mobile: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'reaction-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Reaction User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'reaction-auth', virtualPhone: '88800791', totpSecret: '33'.repeat(20),
        platformId, platformSessionId: 'reaction-ps',
      })
      const signIn = async (client: TestClient, sid: Long, base: number) => {
        const key = await doClientHandshake(client, pubKey)
        const code = await callRpc(client, key, sid, {
          _: 'auth.sendCode', phoneNumber: '+88800791', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
        }, base)
        await callRpc(client, key, sid, {
          _: 'auth.signIn', phoneNumber: '88800791', phoneCodeHash: code.phoneCodeHash,
          phoneCode: bridge.generateLoginCode('33'.repeat(20)),
        }, base + 2)
        await expect(callRpc(client, key, sid, { _: 'updates.getState' }, base + 4))
          .resolves.toMatchObject({ _: 'updates.state' })
        return key
      }

      const desktopSid = new Long(0x7777aaaa, 0x7aaa, false)
      const mobileSid = new Long(0x8888bbbb, 0x8bbb, false)
      desktop = await TestClient.connect(port)
      const desktopKey = await signIn(desktop, desktopSid, 500)
      mobile = await TestClient.connect(port)
      const mobileKey = await signIn(mobile, mobileSid, 520)

      const conversation: bridge.IMConversation = { id: 'reaction-group', kind: 'group', title: 'Reaction Group' }
      await handler!({
        type: 'message',
        conversation,
        message: {
          id: 'reaction-1', conversationId: conversation.id, senderId: 'self',
          timestamp: 1_800_000_500, content: { parts: [{ type: 'text', text: 'react to me' }] },
        },
      })
      const desktopPush = await readPush(desktop, desktopKey)
      const mobileMessagePush = await readPush(mobile, mobileKey)
      expect((mobileMessagePush.updates[0] as any).message.message).toBe('react to me')
      const reactionMessage = (desktopPush.updates[0] as any).message
      const peer = {
        _: 'inputPeerChannel', channelId: reactionMessage.peerId.channelId, accessHash: Long.ZERO,
      }

      // 桌面端从回应面板里挑 👍：本端在 RPC 结果里拿到刷新通知，手机端靠账号级广播拿到同一条通知。
      await expect(callRpc(desktop, desktopKey, desktopSid, {
        _: 'messages.sendReaction', peer, msgId: reactionMessage.id, addToRecent: true,
        reaction: [{ _: 'reactionEmoji', emoticon: '👍' }],
      }, 540)).resolves.toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateMessageReactions' }, { _: 'updateRecentReactions' }],
      })
      await expect(readPush(mobile, mobileKey)).resolves.toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateRecentReactions' }],
      })
      await expect(callRpc(mobile, mobileKey, mobileSid, {
        _: 'messages.getRecentReactions', limit: 50, hash: Long.ZERO,
      }, 542)).resolves.toMatchObject({
        reactions: [{ _: 'reactionEmoji', emoticon: '👍' }],
      })

      // 不带 add_to_recent 的回应（双击快速回应）不写入最近使用，也不广播刷新。
      await expect(callRpc(desktop, desktopKey, desktopSid, {
        _: 'messages.sendReaction', peer, msgId: reactionMessage.id,
        reaction: [{ _: 'reactionEmoji', emoticon: '🔥' }],
      }, 544)).resolves.toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateMessageReactions' }],
      })
      await expect(callRpc(mobile, mobileKey, mobileSid, {
        _: 'messages.getRecentReactions', limit: 50, hash: Long.ZERO,
      }, 546)).resolves.toMatchObject({
        reactions: [{ _: 'reactionEmoji', emoticon: '👍' }],
      })
    } finally {
      mobile?.close()
      desktop?.close()
      await stop()
    }
  }, 15000)

  it('keeps the live Telegram ID when QQ finalizes msgSeq before a recall', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    const platformId = 'qq-final-sequence-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: false,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: true },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async getUser(_session, id) { return { id, firstName: id } },
      async sendMessage() { throw new Error('unused') },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let client: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'qq-final-sequence-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'QQ User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'qq-final-sequence-auth', virtualPhone: '88800889', totpSecret: '44'.repeat(20),
        platformId, platformSessionId: 'qq-final-sequence-ps',
      })
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x3456cdef, 0x7cde, false)
      const code = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: '+88800889', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: '88800889', phoneCodeHash: code.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('44'.repeat(20)),
      }, 4)

      const conversation: bridge.IMConversation = {
        id: 'qq-final-sequence-group', kind: 'group', title: 'QQ final sequence group',
      }
      const make = (id: string, sequence: number, text: string): bridge.IMMessage => ({
        id, conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_300,
        metadata: { qqMsgSeq: String(sequence) },
        content: { parts: [{ type: 'text', text }] },
      })
      await handler!({ type: 'message', conversation, message: make('previous', 100, 'previous') })
      const previousPush = await readPush(client, key)
      await handler!({ type: 'message', conversation, message: make('target', 99, 'target') })
      const targetPush = await readPush(client, key)
      const targetId = targetPush.updates[0].message.id

      await handler!({ type: 'message', conversation, message: make('target', 101, 'target') })
      await handler!({
        type: 'message-delete', eventId: 'recall-target', conversation,
        messageIds: ['target'], timestamp: 1_800_000_301,
      })
      const deletePush = await readPush(client, key)
      expect(deletePush).toMatchObject({
        _: 'updates',
        updates: [{ _: 'updateDeleteChannelMessages', messages: [targetId], ptsCount: 1 }],
      })

      const chatId = previousPush.chats[0].id
      const difference = await callRpc(client, key, sid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId: chatId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts: 1, limit: 100,
      }, 6)
      expect(difference).toMatchObject({ _: 'updates.channelDifference', final: true })
      expect(difference.newMessages).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: targetId, message: 'target' }),
      ]))
      expect(difference.newMessages.filter((message: any) => message.id === targetId)).toHaveLength(1)
      expect(difference.otherUpdates).toEqual([
        expect.objectContaining({ _: 'updateDeleteChannelMessages', messages: [targetId] }),
      ])

      const history = await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 8)
      expect(history.messages).toMatchObject([{ message: 'previous' }])
    } finally {
      client?.close()
      await stop()
    }
  }, 15000)

  it('preserves reply and mention context in recall-and-resend edits for requester and observers', async () => {
    let handler: ((event: bridge.IMEvent) => void | Promise<void>) | undefined
    let sentSequence = 0
    const deletedMessageIds: string[] = []
    const sentInputs: bridge.IMMessageInput[] = []
    const platformId = 'edit-replacement-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: false,
        send: { text: true, images: false, files: false, mixed: false, maxTextLength: 4096, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: true },
        messageActions: {
          delete: { own: { supported: true }, others: { supported: false } },
          edit: { mode: 'delete-and-resend' },
          forward: { mode: 'unsupported', preservesAuthor: false },
        },
      },
      async subscribe(_session, next) {
        handler = next
        return () => { handler = undefined }
      },
      async sendMessage(_session, target, content) {
        sentInputs.push(structuredClone(content))
        return {
          id: `replacement-${++sentSequence}`,
          conversationId: target.id,
          senderId: 'self',
          outgoing: true,
          timestamp: 1_800_000_201 + sentSequence,
          content: {
            parts: content.parts.flatMap((part) => part.type === 'text' ? [part] : []),
          },
          replyToId: content.replyToId,
          metadata: content.replyToNativeSequence
            ? { qqReplyToMsgSeq: content.replyToNativeSequence }
            : undefined,
        }
      },
      async deleteMessages(_session, _target, ids) {
        deletedMessageIds.push(...ids)
      },
      async getUser(_session, id) { return { id, firstName: id } },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let requester: TestClient | undefined
    let observer: TestClient | undefined
    try {
      await ctx.database.create('mtproto_platform_session', {
        id: 'edit-replacement-ps', platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Edit User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'edit-replacement-auth', virtualPhone: '88800888', totpSecret: '33'.repeat(20),
        platformId, platformSessionId: 'edit-replacement-ps',
      })
      requester = await TestClient.connect(port)
      const requesterKey = await doClientHandshake(requester, pubKey)
      const requesterSid = new Long(0x1234abcd, 0x7abc, false)
      const requesterCode = await callRpc(requester, requesterKey, requesterSid, {
        _: 'auth.sendCode', phoneNumber: '+88800888', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(requester, requesterKey, requesterSid, {
        _: 'auth.signIn', phoneNumber: '88800888', phoneCodeHash: requesterCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('33'.repeat(20)),
      }, 4)

      const conversation: bridge.IMConversation = {
        id: 'edit-replacement-group', kind: 'group', title: 'Edit Replacement Group',
      }
      await handler!({
        type: 'message', conversation,
        message: {
          id: 'seed', conversationId: conversation.id, senderId: 'alice', timestamp: 1_800_000_200,
          metadata: { qqMsgSeq: '571', telegramMessageId: 571 },
          content: { parts: [{ type: 'text', text: 'seed' }] },
        },
      })
      const seedPush = await readPush(requester, requesterKey)
      const chatId = seedPush.chats[0].id
      const seedMessageId = seedPush.updates[0].message.id
      const aliceId = seedPush.updates[0].message.fromId.userId
      await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' },
        limit: 100, hash: Long.ZERO,
      }, 5)
      const sent = await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.sendMessage',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        message: 'before @Alice', randomId: Long.fromNumber(801),
        entities: [{
          _: 'inputMessageEntityMentionName', offset: 7, length: 6,
          userId: { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
        }],
        replyTo: { _: 'inputReplyToMessage', replyToMsgId: seedMessageId },
      }, 6)
      expect(sent).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId: Long.fromNumber(801) },
          {
            _: 'updateNewChannelMessage', ptsCount: 1,
            message: {
              _: 'message', out: true, message: 'before @Alice',
              peerId: { _: 'peerChannel', channelId: chatId },
              replyTo: { _: 'messageReplyHeader', replyToMsgId: seedMessageId },
              entities: [{ _: 'messageEntityMentionName', offset: 7, length: 6, userId: aliceId }],
            },
          },
        ],
      })
      expect(sentInputs).toMatchObject([{
        replyToId: 'seed', replyToNativeSequence: '571',
        parts: [{ type: 'text', text: 'before @Alice', entities: [
          { type: 'mention', offset: 7, length: 6, userId: 'alice' },
        ] }],
      }])
      const originalMessageId = sent.updates
        .find((update: any) => update._ === 'updateMessageID').id

      observer = await TestClient.connect(port)
      const observerKey = await doClientHandshake(observer, pubKey)
      const observerSid = new Long(0x2345bcde, 0x7bcd, false)
      const observerCode = await callRpc(observer, observerKey, observerSid, {
        _: 'auth.sendCode', phoneNumber: '+88800888', apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 8)
      await callRpc(observer, observerKey, observerSid, {
        _: 'auth.signIn', phoneNumber: '88800888', phoneCodeHash: observerCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode('33'.repeat(20)),
      }, 10)

      const editResult = await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.editMessage',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        id: originalMessageId,
        message: 'after @Alice',
        entities: [{
          _: 'inputMessageEntityMentionName', offset: 6, length: 6,
          userId: { _: 'inputUser', userId: aliceId, accessHash: Long.ZERO },
        }],
      }, 12)
      expect(editResult).toMatchObject({
        _: 'updatesCombined',
        updates: [
          { _: 'updateDeleteChannelMessages', messages: [originalMessageId], ptsCount: 1 },
          { _: 'updateNewChannelMessage', message: {
            message: 'after @Alice', out: true,
            replyTo: { _: 'messageReplyHeader', replyToMsgId: seedMessageId },
            entities: [{ _: 'messageEntityMentionName', offset: 6, length: 6, userId: aliceId }],
          }, ptsCount: 1 },
        ],
      })
      expect(editResult.seq).toBe(editResult.seqStart + 1)
      expect(deletedMessageIds).toEqual(['replacement-1'])
      expect(sentInputs[1]).toMatchObject({
        replyToId: 'seed', replyToNativeSequence: '571',
        parts: [{ type: 'text', text: 'after @Alice', entities: [
          { type: 'mention', offset: 6, length: 6, userId: 'alice' },
        ] }],
      })

      const deletePush = await readPush(observer, observerKey)
      const replacementPush = await readPush(observer, observerKey)
      expect(editResult.updates).toEqual([deletePush.updates[0], replacementPush.updates[0]])
      expect(replacementPush.updates[0].pts).toBe(deletePush.updates[0].pts + 1)
      expect(replacementPush.updates[0].message.id).not.toBe(originalMessageId)
      expect(replacementPush.updates[0].message).toMatchObject({
        message: 'after @Alice',
        replyTo: { _: 'messageReplyHeader', replyToMsgId: seedMessageId },
        entities: [{ _: 'messageEntityMentionName', offset: 6, length: 6, userId: aliceId }],
      })

      const history = await callRpc(observer, observerKey, observerSid, {
        _: 'messages.getHistory',
        peer: { _: 'inputPeerChannel', channelId: chatId, accessHash: Long.ZERO },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 14)
      expect(history).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: replacementPush.updates[0].message.id,
            message: 'after @Alice',
            replyTo: expect.objectContaining({ _: 'messageReplyHeader', replyToMsgId: seedMessageId }),
            entities: expect.arrayContaining([{
              _: 'messageEntityMentionName', offset: 6, length: 6, userId: aliceId,
            }]),
          }),
        ]),
      })
      expect(history.messages.some((message: any) => message.id === originalMessageId)).toBe(false)
    } finally {
      observer?.close()
      requester?.close()
      await stop()
    }
  }, 15000)

  it('keeps reconnect traffic constant with a large offline backlog and recovers each device by cursor', async () => {
    const platformId = 'reconnect-backlog-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: false,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getUser(_session, id) { return { id, firstName: id } },
      async sendMessage() { throw new Error('unused') },
    }
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    const clients: TestClient[] = []
    try {
      const platformSessionId = 'reconnect-backlog-session'
      const phone = '88800889', totpSecret = '66'.repeat(20)
      await ctx.database.create('mtproto_platform_session', {
        id: platformSessionId, platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Recovery User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'reconnect-backlog-auth', virtualPhone: phone, totpSecret, platformId, platformSessionId,
      })
      const signIn = async (sid: Long) => {
        const client = await TestClient.connect(port)
        clients.push(client)
        const key = await doClientHandshake(client, pubKey)
        const code = await callRpc(client, key, sid, {
          _: 'auth.sendCode', phoneNumber: phone, apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
        }, 2)
        await callRpc(client, key, sid, {
          _: 'auth.signIn', phoneNumber: phone, phoneCodeHash: code.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(totpSecret),
        }, 4)
        await callRpc(client, key, sid, { _: 'updates.getState' }, 6)
        return { client, key, sid }
      }
      const desktop = await signIn(Long.fromNumber(13001))
      const mobile = await signIn(Long.fromNumber(13002))
      mobile.client.close()
      await vi.waitFor(() => expect(ctx.mtproto.activeConnectionCount).toBe(1))
      const store = new bridge.MessageStore(ctx.database, undefined, ctx.updateStore)
      // 1 MiB of deliberately pending old payloads; none should be pushed on reconnect.
      for (let index = 0; index < 128; index++) {
        const key = 'backlog-' + index
        const delivery = await store.prepareUpdateDelivery(key, platformSessionId, 1, nowSec())
        await ctx.updateStore.setPayload(key, updateToJson({
          _: 'updates', users: [], chats: [], date: delivery.date, seq: delivery.seq,
          updates: [{ _: 'updateNewMessage', pts: delivery.pts, ptsCount: 1, message: {
            _: 'message', id: index + 1, peerId: { _: 'peerUser', userId: 1 },
            date: delivery.date, message: 'x'.repeat(8192),
          } }],
        }))
      }
      const getPending = vi.spyOn(ctx.updateStore, 'getPending')
      const pushed: Array<{ connectionId: string, kind: string }> = []
      let sentBytes = 0
      ctx.on('mtproto/debug', event => {
        const kind = (event.payload as { _?: string })?._
        if (event.direction === 'server->client' && (kind === 'updates' || kind === 'updatesTooLong')) {
          pushed.push({ connectionId: event.connectionId, kind })
        }
      })
      ctx.on('mtproto/traffic', event => { if (event.direction === 'sent') sentBytes += event.bytes })
      const resumed = await TestClient.connect(port)
      clients.push(resumed)
      const sid = Long.fromNumber(13003)
      expect(await callRpc(resumed, mobile.key, sid, { _: 'updates.getState' }, 10)).toMatchObject({ _: 'updates.state', pts: 129 })
      // Decode the recovery notification from the actual encrypted transport.
      let recovered = false
      for (let i = 0; i < 12; i++) {
        const reader = clientDecrypt(mobile.key, await readRpcFrame(resumed, 'recovery'))
        const object = reader.object() as { _: string }
        if (object._ === 'updatesTooLong') { recovered = true; break }
      }
      expect(recovered).toBe(true)
      await callRpc(resumed, mobile.key, sid, { _: 'updates.getState' }, 12)
      expect(getPending).not.toHaveBeenCalled()
      expect(pushed.map(event => event.kind)).toEqual(['updatesTooLong'])
      expect(sentBytes).toBeLessThan(4096)
      const request = { _: 'updates.getDifference', pts: 1, date: 0, qts: 0, ptsLimit: 20 }
      const first = await callRpc(resumed, mobile.key, sid, request, 14)
      expect(first).toMatchObject({ _: 'updates.differenceSlice', intermediateState: { pts: 21 } })
      expect(first.newMessages).toHaveLength(20)
      const independent = await callRpc(desktop.client, desktop.key, desktop.sid, request, 16)
      expect(independent.newMessages.map((message: any) => message.id)).toEqual(first.newMessages.map((message: any) => message.id))
      let cursor = first.intermediateState, count = first.newMessages.length
      for (let page = 0; page < 10; page++) {
        const difference = await callRpc(resumed, mobile.key, sid, {
          ...request, pts: cursor.pts, date: cursor.date, qts: cursor.qts,
        }, 20 + page * 2)
        count += difference.newMessages.length
        expect(difference.newMessages.length).toBeLessThanOrEqual(20)
        if (difference._ === 'updates.difference') break
        cursor = difference.intermediateState
      }
      expect(count).toBe(128)
      expect(pushed.map(event => event.kind)).toEqual(['updatesTooLong'])
    } finally {
      for (const client of clients) client.close()
      await stop()
    }
  }, 30_000)

  it('paces three concurrent devices at an unfinished channel update without losing their independent cursors', async () => {
    const platformId = 'multi-device-poll-e2e'
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: false,
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getUser(_session, id) { return { id, firstName: id } },
      async sendMessage() { throw new Error('unused') },
    }
    const { ctx, port, pubKey, stop } = await startApp({ platform: { id: platformId, adapter: platform } })
    const clients: Array<{ client: TestClient, key: ClientKey, sid: Long }> = []
    try {
      const platformSessionId = 'multi-device-poll-session'
      const phone = '88800888'
      const totpSecret = '55'.repeat(20)
      await ctx.database.create('mtproto_platform_session', {
        id: platformSessionId, platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Polling User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'multi-device-poll-auth', virtualPhone: phone, totpSecret, platformId, platformSessionId,
      })
      for (let i = 0; i < 3; i++) {
        const client = await TestClient.connect(port)
        const key = await doClientHandshake(client, pubKey)
        const sid = Long.fromNumber(12000 + i)
        clients.push({ client, key, sid })
        const code = await callRpc(client, key, sid, {
          _: 'auth.sendCode', phoneNumber: phone, apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
        }, 2)
        expect(await callRpc(client, key, sid, {
          _: 'auth.signIn', phoneNumber: phone, phoneCodeHash: code.phoneCodeHash,
          phoneCode: bridge.generateLoginCode(totpSecret),
        }, 4)).toMatchObject({ _: 'auth.authorization' })
      }
      const channelId = 12001
      const store = new bridge.MessageStore(ctx.database, undefined, ctx.updateStore)
      const pending = await store.prepareUpdateDelivery('multi-device-pending', platformSessionId, 1, nowSec(), channelId)
      const poll = (pts: number, sub: number) => Promise.all(clients.map(({ client, key, sid }) => callRpc(client, key, sid, {
        _: 'updates.getChannelDifference', force: true,
        channel: { _: 'inputChannel', channelId, accessHash: Long.ZERO },
        filter: { _: 'channelMessagesFilterEmpty' }, pts, limit: 100,
      }, sub)))
      for (const result of await poll(1, 6)) expect(result).toMatchObject({
        _: 'updates.channelDifferenceEmpty', final: true, pts: 1, timeout: 1,
      })
      expect(await store.updateStore.get('multi-device-pending')).toMatchObject({ payload: null, published: false })
      await store.updateStore.setPayload('multi-device-pending', updateToJson({
        _: 'updates', users: [], chats: [], date: pending.date, seq: pending.seq,
        updates: [{ _: 'updateNewChannelMessage', pts: pending.pts, ptsCount: 1, message: {
          _: 'message', id: 10, peerId: { _: 'peerChannel', channelId }, date: pending.date, message: 'all three receive this',
        } }],
      }))
      for (const result of await poll(1, 8)) expect(result).toMatchObject({
        _: 'updates.channelDifference', final: true, pts: 2, timeout: 30,
        newMessages: [{ id: 10, message: 'all three receive this' }],
      })
      for (const result of await poll(2, 10)) expect(result).toMatchObject({
        _: 'updates.channelDifferenceEmpty', final: true, pts: 2, timeout: 30,
      })

      // A reservation whose publisher is gone — the production stall, where a
      // publish died before it could store its payload — used to pin every
      // device at the previous pts, so they replayed the same channel messages
      // forever. Readers release it and leave the durable cursor where it is.
      const abandonedKey = 'multi-device-abandoned'
      const abandoned = await ctx.updateStore.create({
        eventKey: abandonedKey, platformSessionId, scope: `channel:${channelId}`,
        pts: pending.pts + 1, ptsCount: 1, seq: pending.seq + 1, date: nowSec(),
        published: false, claimedAt: null, payload: null,
      })
      expect(abandoned.pts).toBe(pending.pts + 1)
      for (const result of await poll(2, 12)) expect(result).toMatchObject({
        _: 'updates.channelDifferenceEmpty', final: true, pts: 2, timeout: 30,
      })
      expect(await ctx.updateStore.get(abandonedKey)).toBeUndefined()
    } finally {
      for (const { client } of clients) client.close()
      await stop()
    }
  }, 30_000)

  it('keeps the durable delivery journal across application restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mtproto-bridge-journal-'))
    const databasePath = pathToFileURL(join(directory, 'journal.sqlite')).href
    const payload = {
      _: 'updates', updates: [], users: [], chats: [], date: 1_800_000_000, seq: 1,
    }
    const first = await startApp({ databasePath })
    await vi.waitFor(() => expect(first.ctx.updateStore).toBeDefined())
    try {
      await first.ctx.updateStore.create({
        eventKey: 'journal-restart', platformSessionId: 'journal-session', scope: 'account',
        pts: 2, ptsCount: 1, seq: 1, date: 1_800_000_000, published: true,
        claimedAt: null, payload,
      })
      expect(await first.ctx.updateStore.get('journal-restart')).toMatchObject({ pts: 2, payload })
    } finally {
      await first.stop()
    }

    const second = await startApp({ databasePath })
    await vi.waitFor(() => expect(second.ctx.updateStore).toBeDefined())
    try {
      // A restart used to run a stale migration that cleared every retained
      // row, which left reconnecting devices without a difference journal.
      expect(await second.ctx.updateStore.get('journal-restart')).toMatchObject({ pts: 2, payload })
    } finally {
      await second.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('synchronizes local read boundaries between two authorized devices', async () => {
    const platformId = 'read-device-sync-e2e'
    const direct: bridge.IMConversation = { id: 'read-direct', kind: 'direct', title: 'Direct Peer' }
    const group: bridge.IMConversation = { id: 'read-group', kind: 'group', title: 'Read Group' }
    const messages: Record<string, bridge.IMMessage> = {
      [direct.id]: {
        id: 'direct-message', conversationId: direct.id, senderId: direct.id, timestamp: 1_800_000_401,
        content: { parts: [{ type: 'text', text: 'direct unread' }] },
      },
      [group.id]: {
        id: 'group-message', conversationId: group.id, senderId: 'alice', timestamp: 1_800_000_402,
        content: { parts: [{
          type: 'text', text: '@Read User group unread',
          entities: [{ type: 'mention', offset: 0, length: 10, userId: 'self' }],
        }] },
      },
    }
    const unread = new Set([direct.id, group.id])
    const readTargets: bridge.IMReadTarget[] = []
    const readReleases: Array<ReturnType<typeof Promise.withResolvers<void>>> = []
    const platform: bridge.IMPlatform = {
      capabilities: {
        history: true,
        sync: { readState: { read: true, write: true, events: true } },
        send: { text: false, images: false, files: false, mixed: false, maxTextLength: 0, maxMedia: 0 },
        conversations: { groups: true, channels: true, subchannels: false },
      },
      async subscribe() { return () => {} },
      async getDialogs() {
        return {
          dialogs: [direct, group].map((conversation) => ({
            conversation,
            unreadCount: unread.has(conversation.id) ? 1 : 0,
            lastMessage: messages[conversation.id],
            readInboxMaxMessage: unread.has(conversation.id) ? undefined : messages[conversation.id],
          })),
        }
      },
      async getHistory(_session, conversation) {
        return { messages: [messages[conversation.id]!] }
      },
      async getUser(_session, id) { return { id, firstName: id === direct.id ? direct.title : id } },
      async markRead(_session, target) {
        readTargets.push(target)
        const release = Promise.withResolvers<void>()
        readReleases.push(release)
        await release.promise
        unread.delete(target.conversationId)
      },
      async sendMessage() { throw new Error('send is disabled') },
    }
    const { ctx, port, pubKey, stop } = await startApp({
      platform: { id: platformId, adapter: platform },
    })
    let requester: TestClient | undefined
    let observer: TestClient | undefined
    try {
      const platformSessionId = 'read-device-sync-ps'
      const phone = '88800887'
      const totpSecret = '44'.repeat(20)
      await ctx.database.create('mtproto_platform_session', {
        id: platformSessionId, platformId, userId: 'self', credentials: {},
        metadata: { firstName: 'Read User' }, active: true, createdAt: new Date(),
      })
      await ctx.database.create('mtproto_auth_session', {
        id: 'read-device-sync-auth', virtualPhone: phone, totpSecret,
        platformId, platformSessionId,
      })

      requester = await TestClient.connect(port)
      const requesterKey = await doClientHandshake(requester, pubKey)
      const requesterSid = new Long(0x3456cdef, 0x7cde, false)
      const requesterCode = await callRpc(requester, requesterKey, requesterSid, {
        _: 'auth.sendCode', phoneNumber: `+${phone}`, apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 2)
      await callRpc(requester, requesterKey, requesterSid, {
        _: 'auth.signIn', phoneNumber: phone, phoneCodeHash: requesterCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(totpSecret),
      }, 4)

      observer = await TestClient.connect(port)
      const observerKey = await doClientHandshake(observer, pubKey)
      const observerSid = new Long(0x4567def0, 0x7def, false)
      const observerCode = await callRpc(observer, observerKey, observerSid, {
        _: 'auth.sendCode', phoneNumber: `+${phone}`, apiId: 1, apiHash: 'x', settings: { _: 'codeSettings' },
      }, 6)
      await callRpc(observer, observerKey, observerSid, {
        _: 'auth.signIn', phoneNumber: phone, phoneCodeHash: observerCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(totpSecret),
      }, 8)

      const dialogs = await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 10)
      const directUser = dialogs.users.find((user: any) => user._ === 'user' && user.firstName === direct.title)
      const groupChat = dialogs.chats.find((chat: any) => chat._ === 'channel' && chat.title === group.title)
      expect(directUser).toMatchObject({ _: 'user' })
      expect(groupChat).toMatchObject({ _: 'channel' })
      const directPeer = { _: 'inputPeerUser' as const, userId: directUser.id, accessHash: Long.ZERO }
      const groupPeer = { _: 'inputPeerChannel' as const, channelId: groupChat.id, accessHash: Long.ZERO }
      const directHistory = await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.getHistory', peer: directPeer, offsetId: 0, offsetDate: 0, addOffset: 0,
        limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 12)
      const groupHistory = await callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.getHistory', peer: groupPeer, offsetId: 0, offsetDate: 0, addOffset: 0,
        limit: 100, maxId: 0, minId: 0, hash: Long.ZERO,
      }, 14)
      expect(groupHistory.messages[0]).toMatchObject({ mentioned: true, mediaUnread: true })

      await expect(callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.readMentions', peer: groupPeer,
      }, 16)).resolves.toMatchObject({ _: 'messages.affectedHistory', ptsCount: 0, offset: 0 })
      await expect(readPush(observer, observerKey)).resolves.toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateChannelReadMessagesContents', channelId: groupChat.id,
          messages: [groupHistory.messages[0].id],
        }],
      })
      await expect(callRpc(observer, observerKey, observerSid, {
        _: 'messages.getPeerDialogs',
        peers: [{ _: 'inputDialogPeer', peer: groupPeer }],
      }, 18)).resolves.toMatchObject({
        dialogs: [{ unreadCount: 1, unreadMentionsCount: 0 }],
      })

      const directRead = callRpc(requester, requesterKey, requesterSid, {
        _: 'messages.readHistory', peer: directPeer, maxId: directHistory.messages[0].id,
      }, 20)
      await vi.waitFor(() => expect(readReleases).toHaveLength(1))
      const directAck = await Promise.race([
        directRead.then((value) => ({ type: 'ack' as const, value })),
        new Promise<{ type: 'timeout' }>((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 1_000)),
      ])
      readReleases[0]?.resolve()
      expect(directAck).toMatchObject({
        type: 'ack', value: { _: 'messages.affectedMessages', ptsCount: 0 },
      })
      await expect(readPush(observer, observerKey)).resolves.toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateReadHistoryInbox', peer: { _: 'peerUser', userId: directUser.id },
          maxId: directHistory.messages[0].id, stillUnreadCount: 0, ptsCount: 1,
        }],
      })

      const channelRead = callRpc(requester, requesterKey, requesterSid, {
        _: 'channels.readHistory',
        channel: { _: 'inputChannel', channelId: groupChat.id, accessHash: Long.ZERO },
        maxId: groupHistory.messages[0].id,
      }, 22)
      await vi.waitFor(() => expect(readReleases).toHaveLength(2))
      const channelAck = await Promise.race([
        channelRead.then((value) => ({ type: 'ack' as const, value })),
        new Promise<{ type: 'timeout' }>((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 1_000)),
      ])
      readReleases[1]?.resolve()
      expect(channelAck).toEqual({ type: 'ack', value: { _: 'boolTrue' } })
      await expect(readPush(observer, observerKey)).resolves.toMatchObject({
        _: 'updates',
        updates: [{
          _: 'updateReadChannelInbox', channelId: groupChat.id,
          maxId: groupHistory.messages[0].id, stillUnreadCount: 0,
        }],
      })
      expect(readTargets).toEqual([
        { conversationId: direct.id, messageId: messages[direct.id].id },
        { conversationId: group.id, messageId: messages[group.id].id },
      ])

      await expect(callRpc(observer, observerKey, observerSid, {
        _: 'messages.getPeerDialogs',
        peers: [
          { _: 'inputDialogPeer', peer: directPeer },
          { _: 'inputDialogPeer', peer: groupPeer },
        ],
      }, 24)).resolves.toMatchObject({
        _: 'messages.peerDialogs',
        dialogs: expect.arrayContaining([
          expect.objectContaining({ unreadCount: 0, peer: { _: 'peerUser', userId: directUser.id } }),
          expect.objectContaining({ unreadCount: 0, peer: { _: 'peerChannel', channelId: groupChat.id } }),
        ]),
      })
    } finally {
      observer?.close()
      requester?.close()
      await stop()
    }
  }, 15000)

  it('restores the platform binding from the database after a full service restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mtproto-bridge-e2e-'))
    const databasePath = pathToFileURL(join(directory, 'bridge.db')).href
    const authKeyStorePath = join(directory, 'auth-keys.json')
    const rsaKey = generateRsaKeyPair()
    let first: Awaited<ReturnType<typeof startApp>> | undefined
    let second: Awaited<ReturnType<typeof startApp>> | undefined
    let client: TestClient | undefined

    try {
      first = await startApp({ rsaKey, databasePath, authKeyStorePath })
      const platformLogin = await waitForPlatformLogin(first.ctx, 'static')
      await assignStaticStickerPacksThroughDashboard(first.ctx, platformLogin.session.id)

      client = await TestClient.connect(first.port)
      const key = await doClientHandshake(client, first.pubKey)
      const sid = new Long(0x3456789a, 0x3abc, false)
      const sentCode = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 4)
      const authorization = await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sentCode.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 6)
      expect(authorization._).toBe('auth.authorization')
      const contacts = await callRpc(client, key, sid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 7)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      expect(alice).toMatchObject({
        _: 'user', id: expect.any(Number),
        photo: { _: 'userProfilePhoto', photoId: expect.any(Long) },
      })
      const persistedAliceId = alice.id
      const persistedAlicePhotoId = alice.photo.photoId
      const stickerSets = await callRpc(client, key, sid, {
        _: 'messages.getAllStickers', hash: Long.ZERO,
      }, 8)
      const persistedSet = stickerSets.sets.find((set: any) => set.title === 'Static Plugin Stickers')
      const persistedPack = await callRpc(client, key, sid, {
        _: 'messages.getStickerSet',
        stickerset: {
          _: 'inputStickerSetID', id: persistedSet.id, accessHash: persistedSet.accessHash,
        },
        hash: 0,
      }, 9)
      const persistedDocument = persistedPack.documents[0]
      const persistedInputDocument = {
        _: 'inputDocument', id: persistedDocument.id,
        accessHash: persistedDocument.accessHash, fileReference: persistedDocument.fileReference,
      }
      expect(await callRpc(client, key, sid, {
        _: 'messages.saveRecentSticker', attached: false,
        id: persistedInputDocument, unsave: false,
      }, 11)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(client, key, sid, {
        _: 'messages.faveSticker', id: persistedInputDocument, unfave: false,
      }, 13)).toEqual({ _: 'boolTrue' })
      expect(await callRpc(client, key, sid, {
        _: 'messages.installStickerSet',
        stickerset: {
          _: 'inputStickerSetID', id: persistedSet.id, accessHash: persistedSet.accessHash,
        },
        archived: false,
      }, 15)).toEqual({ _: 'messages.stickerSetInstallResultSuccess' })
      const historicalFavorites = await callRpc(client, key, sid, {
        _: 'messages.getFavedStickers', hash: Long.ZERO,
      }, 17)
      const historicalLooseDocument = historicalFavorites.stickers.find((document: any) =>
        document.attributes.some((attribute: any) =>
          attribute._ === 'documentAttributeSticker'
          && attribute.stickerset._ === 'inputStickerSetEmpty'))
      expect(historicalLooseDocument).toMatchObject({
        _: 'document', mimeType: 'image/apng', fileReference: expect.any(Uint8Array),
      })
      const initialDialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 19)
      const persistedGroup = initialDialogs.chats.find((chat: any) => chat.title === 'Static QQ Group')
      expect(persistedGroup).toMatchObject({ _: 'channel', id: expect.any(Number) })
      const persistedGroupId = persistedGroup.id
      // QQ user numbers and QQ group numbers occupy separate namespaces and
      // can legitimately be identical. Persist the exact collision observed
      // in the Android capture before restarting the whole service.
      await new bridge.MessageStore(first.ctx.database).upsertUser(
        bridge.sessionFromRow(platformLogin.session),
        { id: 'qq-group', firstName: 'Conflicting QQ user' },
      )
      client.close()
      client = undefined
      await first.stop()
      first = undefined

      second = await startApp({ rsaKey, databasePath, authKeyStorePath })
      client = await TestClient.connect(second.port)
      const resumedSid = new Long(0x456789ab, 0x4abc, false)
      expect(await callRpc(client, key, resumedSid, {
        _: 'messages.getPeerDialogs', peers: [{
          _: 'inputDialogPeer',
          peer: { _: 'inputPeerChannel', channelId: persistedGroupId, accessHash: Long.ONE },
        }],
      }, 4)).toMatchObject({
        _: 'messages.peerDialogs',
        dialogs: [{ peer: { _: 'peerChannel', channelId: persistedGroupId } }],
        chats: [{ _: 'channel', id: persistedGroupId, title: 'Static QQ Group' }],
      })
      expect(await callRpc(client, key, resumedSid, {
        _: 'users.getUsers',
        id: [{ _: 'inputUser', userId: persistedAliceId, accessHash: Long.ZERO }],
      }, 6)).toMatchObject([{
        _: 'user', id: persistedAliceId, firstName: 'Alice',
        photo: { _: 'userProfilePhoto', photoId: persistedAlicePhotoId },
      }])
      // Simulate a historical QQ favorite that is no longer returned by the
      // current pack/favorite listings. A fresh service must recover the exact
      // sticker through the cached Telegram document's file_reference.
      const pluginProvider = second.ctx.imSticker.require('static:plugin') as
        staticPlatformPlugin.StaticStickerProvider
      const listPacks = vi.spyOn(pluginProvider, 'listPacks').mockResolvedValue({ packs: [] })
      const listSaved = vi.spyOn(pluginProvider, 'listSavedStickers').mockResolvedValue({ stickers: [] })
      const getSticker = vi.spyOn(pluginProvider, 'getSticker')
      const historicalSticker = await callRpc(client, key, resumedSid, {
        _: 'upload.getFile', offset: 4, limit: 12,
        location: {
          _: 'inputDocumentFileLocation',
          id: historicalLooseDocument.id,
          accessHash: historicalLooseDocument.accessHash,
          fileReference: historicalLooseDocument.fileReference,
          thumbSize: '',
        },
      }, 7)
      expect(historicalSticker).toMatchObject({ _: 'upload.file', bytes: { length: 12 } })
      expect(getSticker).toHaveBeenCalledWith(expect.anything(), 'loose-saved')
      expect(listPacks).not.toHaveBeenCalled()
      expect(listSaved).not.toHaveBeenCalled()
      listPacks.mockRestore()
      listSaved.mockRestore()
      getSticker.mockRestore()
      const persistedAvatar = await callRpc(client, key, resumedSid, {
        _: 'upload.getFile', offset: 0, limit: 1024,
        location: {
          _: 'inputPeerPhotoFileLocation',
          peer: { _: 'inputPeerUser', userId: persistedAliceId, accessHash: Long.ZERO },
          photoId: persistedAlicePhotoId,
        },
      }, 9)
      expect([...persistedAvatar.bytes.subarray(0, 8)])
        .toEqual([137, 80, 78, 71, 13, 10, 26, 10])
      const dialogs = await callRpc(client, key, resumedSid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 10)
      expect(dialogs._).toBe('messages.dialogs')
      expect(new Set(dialogs.users.map((user: any) => user.firstName)))
        .toEqual(new Set(['Carol', 'Mirror User', 'Alice', 'Bob']))
      expect(await callRpc(client, key, resumedSid, {
        _: 'messages.getRecentStickers', attached: false, hash: Long.ZERO,
      }, 12)).toMatchObject({
        _: 'messages.recentStickers',
        stickers: [expect.objectContaining({ id: persistedDocument.id })],
      })
      expect(await callRpc(client, key, resumedSid, {
        _: 'messages.getFavedStickers', hash: Long.ZERO,
      }, 14)).toMatchObject({
        _: 'messages.favedStickers',
        stickers: expect.arrayContaining([
          expect.objectContaining({ id: persistedDocument.id }),
          expect.objectContaining({
            attributes: expect.arrayContaining([
              expect.objectContaining({ stickerset: { _: 'inputStickerSetEmpty' } }),
            ]),
          }),
        ]),
      })
      expect(await callRpc(client, key, resumedSid, {
        _: 'messages.getStickerSet',
        stickerset: {
          _: 'inputStickerSetID', id: persistedSet.id, accessHash: persistedSet.accessHash,
        },
        hash: 0,
      }, 16)).toMatchObject({
        _: 'messages.stickerSet',
        set: { installedDate: expect.any(Number) },
      })
    } finally {
      client?.close()
      await second?.stop()
      await first?.stop()
      await rm(directory, { recursive: true, force: true })
    }
  }, 15000)

  it('accepts Android compatibility probes and empty deletes without delaying a batched sendMessage', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x6abcde00, 0x6abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 4)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 6)

      expect(await sendRawRpc(
        client,
        key,
        sid,
        telegramAndroidRegisterDevice('internal-push-token'),
        8,
        'account.registerDevice#637ea878',
      )).toEqual({ _: 'boolTrue' })

      const contacts = await callRpc(client, key, sid, {
        _: 'contacts.getContacts', hash: Long.ZERO,
      }, 12)
      const alice = contacts.users.find((user: any) => user.firstName === 'Alice')
      expect(alice).toMatchObject({ _: 'user', id: expect.any(Number) })

      const dialogs = await callRpc(client, key, sid, {
        _: 'messages.getDialogs', offsetDate: 0, offsetId: 0,
        offsetPeer: { _: 'inputPeerEmpty' }, limit: 100, hash: Long.ZERO,
      }, 14)
      const group = dialogs.chats.find((chat: any) => chat._ === 'channel')
      expect(group).toMatchObject({ _: 'channel', id: expect.any(Number), accessHash: expect.anything() })

      const emptyDelete = TlBinaryWriter.serializeObject(__tlWriterMap, {
        _: 'channels.deleteMessages',
        channel: { _: 'inputChannel', channelId: group.id, accessHash: group.accessHash },
        id: [],
      } as any)

      const sendMessage = TlBinaryWriter.serializeObject(__tlWriterMap, {
        _: 'messages.sendMessage',
        peer: {
          _: 'inputPeerChannel', channelId: group.id,
          accessHash: group.accessHash ?? Long.ZERO,
        },
        message: 'sent after Android cleanup probes',
        randomId: Long.fromString('7000000000000001'),
      } as any)
      const [languages, firstDelete, secondDelete, thirdDelete, sendResult] = await sendRpcContainer(
        client,
        key,
        sid,
        [telegramAndroidGetLanguages(), emptyDelete, emptyDelete, emptyDelete, sendMessage],
        20,
      )

      expect(languages).toEqual([])
      for (const result of [firstDelete, secondDelete, thirdDelete]) {
        expect(result).toMatchObject({ _: 'messages.affectedMessages', pts: expect.any(Number), ptsCount: 0 })
      }
      expect(sendResult).toMatchObject({
        _: 'updates',
        updates: [
          { _: 'updateMessageID', randomId: Long.fromString('7000000000000001') },
          {
            _: 'updateNewChannelMessage',
            message: {
              _: 'message', out: true, message: 'sent after Android cleanup probes',
              peerId: { _: 'peerChannel', channelId: group.id },
            },
          },
        ],
        date: expect.any(Number),
      })

      expect(await callRpc(client, key, sid, {
        _: 'messages.getHistory',
        peer: {
          _: 'inputPeerChannel', channelId: group.id,
          accessHash: group.accessHash ?? Long.ZERO,
        },
        offsetId: 0, offsetDate: 0, addOffset: 0, limit: 20,
        maxId: 0, minId: 0, hash: Long.ZERO,
      }, 32)).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({ message: 'sent after Android cleanup probes', out: true }),
        ]),
      })
    } finally {
      client?.close()
      await stop()
    }
  }, 15000)

  it('returns not-modified for unchanged sticker background refreshes', async () => {
    const { ctx, port, pubKey, stop } = await startApp()
    let client: TestClient | undefined
    try {
      const platformLogin = await waitForPlatformLogin(ctx, 'static')
      await assignStaticStickerPacksThroughDashboard(ctx, platformLogin.session.id)
      client = await TestClient.connect(port)
      const key = await doClientHandshake(client, pubKey)
      const sid = new Long(0x56789abc, 0x5abc, false)
      const sent = await callRpc(client, key, sid, {
        _: 'auth.sendCode', phoneNumber: `+${platformLogin.auth.virtualPhone}`, apiId: 1, apiHash: 'x',
        settings: { _: 'codeSettings' },
      }, 4)
      await callRpc(client, key, sid, {
        _: 'auth.signIn', phoneNumber: platformLogin.auth.virtualPhone,
        phoneCodeHash: sent.phoneCodeHash,
        phoneCode: bridge.generateLoginCode(platformLogin.auth.totpSecret),
      }, 6)

      const all = await callRpc(client, key, sid, {
        _: 'messages.getAllStickers', hash: Long.ZERO,
      }, 8)
      expect(all).toMatchObject({ _: 'messages.allStickers', sets: { length: 2 } })
      expect(await callRpc(client, key, sid, {
        _: 'messages.getAllStickers', hash: all.hash,
      }, 10)).toEqual({ _: 'messages.allStickersNotModified' })

      const set = all.sets[0]
      const pack = await callRpc(client, key, sid, {
        _: 'messages.getStickerSet',
        stickerset: { _: 'inputStickerSetID', id: set.id, accessHash: set.accessHash },
        hash: 0,
      }, 12)
      expect(pack).toMatchObject({ _: 'messages.stickerSet', documents: { length: 2 } })
      expect(await callRpc(client, key, sid, {
        _: 'messages.getStickerSet',
        stickerset: { _: 'inputStickerSetID', id: set.id, accessHash: set.accessHash },
        hash: pack.set.hash,
      }, 14)).toEqual({ _: 'messages.stickerSetNotModified' })

      const saved = await callRpc(client, key, sid, {
        _: 'messages.getFavedStickers', hash: Long.ZERO,
      }, 16)
      expect(saved).toMatchObject({ _: 'messages.favedStickers', stickers: { length: 1 } })
      expect(await callRpc(client, key, sid, {
        _: 'messages.getFavedStickers', hash: saved.hash,
      }, 18)).toEqual({ _: 'messages.favedStickersNotModified' })
    } finally {
      client?.close()
      await stop()
    }
  }, 15000)

  it('uses an mtcute probe client with automatic QR approval and persisted credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mtproto-e2e-client-'))
    const profileRoot = join(directory, 'profiles')
    const { ctx, port, rsaKey, stop } = await startApp()
    const firstEvents: E2eClientEvent[] = []
    try {
      await waitForPlatformLogin(ctx, 'static')
      const first = await openE2eClient({
        root: profileRoot,
        profile: 'local-server',
        host: '127.0.0.1',
        port,
        publicKeyPem: rsaKey.publicKeyPem,
        approval: {
          kind: 'http',
          origin: `http://127.0.0.1:${ctx.server.port}`,
          platformId: 'static',
        },
        onEvent: event => firstEvents.push(event),
      })
      try {
        await expect(first.client.call({ _: 'updates.getState' })).resolves.toMatchObject({
          _: 'updates.state', pts: expect.any(Number),
        })
      } finally {
        await first.close()
      }
      expect(firstEvents.map(event => event.event)).toContain('auth-required')
      expect(firstEvents.map(event => event.event)).toContain('auth-approved')

      const secondEvents: E2eClientEvent[] = []
      const second = await openE2eClient({
        root: profileRoot,
        profile: 'local-server',
        host: '127.0.0.1',
        port,
        publicKeyPem: rsaKey.publicKeyPem,
        onEvent: event => secondEvents.push(event),
      })
      try {
        await expect(second.client.call({
          _: 'messages.getDialogs', excludePinned: false,
          offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' },
          limit: 10, hash: Long.ZERO,
        })).resolves.toMatchObject({ _: expect.stringMatching(/^messages\.dialogs/) })
      } finally {
        await second.close()
      }
      expect(secondEvents.map(event => event.event)).not.toContain('auth-required')
      expect(secondEvents.map(event => event.event)).not.toContain('auth-approved')
      expect(secondEvents.map(event => event.event)).toContain('authenticated')

      const probePath = join(directory, 'state-probe.ts')
      await writeFile(probePath, [
        'export async function run({ call, publish }) {',
        "  const state = await call({ _: 'updates.getState' })",
        "  publish({ stage: 'state', result: state._, pts: state.pts })",
        "  return { ok: state._ === 'updates.state' }",
        '}',
        '',
      ].join('\n'))
      const results: unknown[] = []
      await runE2eProbe(probePath, {
        root: profileRoot,
        profile: 'local-server',
        host: '127.0.0.1',
        port,
        publicKeyPem: rsaKey.publicKeyPem,
        onResult: value => results.push(value),
      })
      expect(results).toEqual([
        { stage: 'state', result: 'updates.state', pts: expect.any(Number) },
        { ok: true },
      ])
    } finally {
      await stop()
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
})
