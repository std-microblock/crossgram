import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BoundedMap, isPlainObject, type IMMediaInput, type IMMediaSource, type IMMediaUploadPreparation, type IMMediaUploadProbe, type IMTransferOptions } from '@mtproto-relay/bridge'
import type { Agent, Dispatcher } from 'undici'
import WebSocket, { type RawData } from 'ws'
import {
  DirectMediaStore, hasDirectUrlIdentity, parseRangeOptions, qqAvatarUrl, streamBoundedRange,
  type DirectUrl, type RangeDownloadOptions,
} from './direct-media.js'
import { createHighwayDispatcher } from './highway.js'
import type {
  BridgeStatus, QQMediaLocator, QQMediaUploadPlan, QQStickerReference, WireConversation,
  WireConversationStateUpdate, WireEvent, WireFlashTransferResult, WireFolder, WireGroupFilePage,
  WireMarkReadResult, WireMemberPage, WireMessage, WireMultiForwardLocator, WirePokeResult,
  WireReactionActorPage, WireReactionAssetMeta, WireReactionContext, WireReactionState,
  WireRequest, WireRequestPage, WireSendOptions, WireSticker, WireStickerAssetMeta, WireStickerPack,
  WireStickerPackSummary, WireUploadMedia, WireUser,
} from './protocol.js'
import {
  bridgeErrorDetail, bridgeErrorText, createFlashTransfer, prepareFastUpload,
  QQNTMessageSendRejectedError, sendClientMessage, type QQOutboundMedia, type QQSendPart,
} from './upload.js'
import {
  BoundedResponse, bridgeRequestTimedOutError, nativeMediaBodyStalledError, nativeMediaTimedOutError,
  resolveQQNTClientTimeouts, UpstreamDeadline, type QQNTClientTimeouts,
} from './upstream-timeout.js'
import { extractVideoThumbnail, type GeneratedVideoThumbnail, type VideoThumbnailGenerator } from './video-frame.js'

export { QQNTMessageSendRejectedError, qqAvatarUrl }
export type { DirectUrl, GeneratedVideoThumbnail, QQOutboundMedia, QQSendPart, VideoThumbnailGenerator }

export interface QQNTClientOptions {
  endpoint?: string
  webSocketEndpoint?: string
  token?: string
  fetch?: typeof globalThis.fetch
  unrangedCachePath?: string
  videoThumbnail?: VideoThumbnailGenerator
  timeouts?: Partial<QQNTClientTimeouts>
}

export interface QQNTSubscribeOptions {
  lastEventId?: string
  onEventId?(eventId: string): void | Promise<void>
}

export interface QQNTMediaLease {
  version: 1
  socketPath: string
  leaseId: string
  token: Uint8Array
  expiry: number
}

const MAX_REVALIDATED_JSON = 256
let unrangedCacheSequence = 0

export class QQNTClient {
  readonly endpoint: string
  readonly webSocketEndpoint: string
  readonly fetchImpl: typeof globalThis.fetch
  readonly videoThumbnail: VideoThumbnailGenerator
  private readonly token?: string
  private readonly timeouts: QQNTClientTimeouts
  private readonly directMedia: DirectMediaStore
  private readonly revalidated = new BoundedMap<string, { etag: string, value: unknown }>(MAX_REVALIDATED_JSON)
  private _highwayDispatcher?: Agent

  constructor(options: QQNTClientOptions = {}) {
    this.endpoint = (options.endpoint ?? 'http://127.0.0.1:18767/v1').replace(/\/+$/, '')
    this.webSocketEndpoint = options.webSocketEndpoint ?? `${this.endpoint}/events/ws`
    this.token = options.token
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.timeouts = resolveQQNTClientTimeouts(options.timeouts)
    this.videoThumbnail = options.videoThumbnail ?? ((source, signal) => extractVideoThumbnail(source, signal).catch(() => undefined))
    const ownsCacheDir = options.unrangedCachePath === undefined
    const cachePath = options.unrangedCachePath ?? join(tmpdir(), `crossgram-qqnt-unranged-${process.pid}-${++unrangedCacheSequence}`)
    this.directMedia = new DirectMediaStore({
      fetchDirectUrl: (locator) => this.postJson<DirectUrl>('/files/direct-url', locator),
      openUpstream: (url, init) => this.openUpstream(url, init),
    }, cachePath, ownsCacheDir)
  }

  async close(): Promise<void> {
    const dispatcher = this._highwayDispatcher
    this._highwayDispatcher = undefined
    await Promise.allSettled([this.directMedia.close(), dispatcher?.close()])
  }

  highwayDispatcher(): Dispatcher | undefined {
    if (this.fetchImpl !== globalThis.fetch) return
    return this._highwayDispatcher ??= createHighwayDispatcher()
  }

  status(): Promise<BridgeStatus> { return this.json('/status') }

  createFlashTransfer(media: readonly IMMediaInput[], options?: { name?: string, signal?: AbortSignal }): Promise<WireFlashTransferResult> {
    return createFlashTransfer(this, media, options)
  }

  prepareFlashTransferUpload(conversationId: string, media: IMMediaUploadProbe, signal?: AbortSignal): Promise<IMMediaUploadPreparation> {
    return prepareFastUpload(this, conversationId, media, signal, 'file')
  }

  prepareFastUpload(conversationId: string, media: IMMediaUploadProbe, signal?: AbortSignal, kind?: 'image' | 'video' | 'file'): Promise<IMMediaUploadPreparation> {
    return prepareFastUpload(this, conversationId, media, signal, kind)
  }

  sendMessage(conversationId: string, parts: readonly QQSendPart[], options?: IMTransferOptions, transfer?: WireSendOptions): Promise<WireMessage> {
    return sendClientMessage(this, conversationId, parts, options, transfer)
  }

  getRequests(query: { kind?: 'friend' | 'group-join', cursor?: string, limit?: number } = {}): Promise<WireRequestPage> {
    return this.json(`/requests${queryString(query)}`)
  }

  resolveRequest(id: string, action: 'accept' | 'reject'): Promise<WireRequest> {
    return this.postJson(`/requests/${encodeURIComponent(id)}/resolve`, { action })
  }

  async mediaLease(callId: string): Promise<QQNTMediaLease> {
    try {
      const bounded = await this.openBridge('/calls/media-lease', this.jsonPostInit({ callId }))
      try {
        if (!bounded.ok) throw new Error('media lease request rejected')
        return parseMediaLease(await bounded.json())
      } finally {
        await bounded.discard()
        bounded.dispose()
      }
    } catch {
      throw new Error('QQNT media lease request failed')
    }
  }

  async controlCall(callId: string, operation: 'accept' | 'reject' | 'hangup'): Promise<void> {
    try {
      const bounded = await this.openBridge('/calls/control', this.jsonPostInit({ callId, operation }))
      try {
        if (!bounded.ok) throw new Error('call control rejected')
      } finally {
        await bounded.discard()
        bounded.dispose()
      }
    } catch {
      throw new Error('QQNT call control failed')
    }
  }

  getDialogs(query: { cursor?: string, afterId?: string, limit?: number } = {}, signal?: AbortSignal): Promise<{ conversations: WireConversation[], nextCursor?: string, total?: number }> {
    return this.revalidatedJson(`/dialogs${queryString(query)}`, { signal })
  }

  getContacts(query: { cursor?: string, limit?: number } = {}): Promise<{ users: WireUser[], nextCursor?: string }> {
    return this.json(`/contacts${queryString(query)}`)
  }

  getConversation(id: string): Promise<WireConversation> { return this.json(`/conversations/${encodeURIComponent(id)}`) }

  resolveConversation(kind: 'direct' | 'group', numericId: string): Promise<WireConversation> {
    return this.json(`/conversations/resolve?kind=${kind}&id=${encodeURIComponent(numericId)}`)
  }

  getHistory(
    id: string,
    query: { cursor?: string, limit?: number, beforeId?: string, afterId?: string, aroundUnreadSeq?: string, latest?: number, beforeSeq?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ messages: WireMessage[], nextCursor?: string, sequenceRange?: { min: string, max: string } }> {
    return this.revalidatedJson(`/conversations/${encodeURIComponent(id)}/history${queryString(query)}`, { signal })
  }

  getGroupFiles(id: string, query: { folderId?: string, cursor?: string, limit?: number } = {}): Promise<WireGroupFilePage> {
    return this.json(`/conversations/${encodeURIComponent(id)}/group-files${queryString(query)}`)
  }

  getMembers(id: string, query: { cursor?: string, limit?: number } = {}): Promise<WireMemberPage> {
    return this.json(`/conversations/${encodeURIComponent(id)}/members${queryString(query)}`)
  }

  async setMemberRole(conversationId: string, userId: string, role: 'administrator' | 'member'): Promise<void> {
    await this.postJson(`/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(userId)}/role`, { role })
  }

  sendPoke(conversationId: string, userId: string, count: number): Promise<WirePokeResult> {
    return this.postJson(`/conversations/${encodeURIComponent(conversationId)}/pokes`, { userId, count })
  }

  async moderateMember(
    conversationId: string,
    userId: string,
    action: { type: 'mute', untilDate: number } | { type: 'unmute' } | { type: 'kick', rejectAddRequest?: boolean },
  ): Promise<void> {
    await this.postJson(`/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(userId)}/moderate`, action)
  }

  async setUserBlocked(userId: string, blocked: boolean): Promise<void> {
    await this.postJson(`/users/${encodeURIComponent(userId)}/block`, { blocked })
  }

  getBlockedUsers(): Promise<{ userIds: string[] }> {
    return this.json('/blocked-users')
  }

  getFolders(): Promise<{ folders: WireFolder[] }> {
    return this.json('/folders')
  }

  upsertFolder(input: { id?: string, title: string, memberIds: readonly string[] }): Promise<{ folder: WireFolder }> {
    const body = { title: input.title, memberIds: [...input.memberIds] }
    return input.id !== undefined
      ? this.json(`/folders/${encodeURIComponent(input.id)}`, false, {
          method: 'PUT', headers: this.headers({ 'content-type': 'application/json' }), body: JSON.stringify(body),
        })
      : this.postJson('/folders', body)
  }

  async deleteFolder(folderId: string): Promise<void> {
    await this.json(`/folders/${encodeURIComponent(folderId)}`, false, { method: 'DELETE', headers: this.headers() })
  }

  async reorderFolders(folderIds: readonly string[]): Promise<void> {
    await this.postJson('/folders/reorder', { folderIds: [...folderIds] })
  }

  getUser(id: string): Promise<WireUser | null> { return this.json(`/users/${encodeURIComponent(id)}`, true) }

  getStickerPacks(query: { cursor?: string, limit?: number } = {}): Promise<{ packs: WireStickerPackSummary[], nextCursor?: string }> {
    return this.json(`/stickers/packs${queryString(query)}`)
  }

  getStickerPack(packId: string): Promise<WireStickerPack | null> { return this.json(`/stickers/packs/${encodeURIComponent(packId)}`, true) }
  getSticker(stickerId: string): Promise<WireSticker | null> { return this.json(`/stickers/${encodeURIComponent(stickerId)}`, true) }

  getSavedStickers(query: { cursor?: string, limit?: number } = {}): Promise<{ stickers: WireSticker[], nextCursor?: string }> {
    return this.json(`/stickers/saved${queryString(query)}`)
  }

  stickerSource(reference: QQStickerReference, size?: number): IMMediaSource {
    return {
      size,
      stream: (options = {}) => this.downloadBridgeAsset('/stickers/asset', reference, 'QQNT sticker response has no body', { signal: options.signal }, true),
      streamRange: (options) => this.downloadBridgeAsset('/stickers/asset', reference, 'QQNT sticker response has no body', options, true),
    }
  }

  async setSavedSticker(reference: QQStickerReference, saved: boolean): Promise<void> {
    await this.postJson('/stickers/saved', { reference, saved })
  }

  async prepareMediaUpload(conversationId: string, media: WireUploadMedia, signal?: AbortSignal): Promise<QQMediaUploadPlan> {
    const bounded = await this.openBridge('/uploads/prepare', this.jsonPostInit({ conversationId, media }, {}, signal))
    try {
      if (bounded.status === 422) throw new QQNTMessageSendRejectedError(bridgeErrorDetail(bounded.status, bounded.statusText, await bounded.text()))
      return await boundedJson<QQMediaUploadPlan>(bounded)
    } finally {
      await bounded.discard()
      bounded.dispose()
    }
  }

  async deleteMessages(conversationId: string, messageIds: readonly string[], forEveryone: boolean): Promise<void> {
    await this.postJson('/messages/delete', { conversationId, messageIds, forEveryone })
  }

  markRead(conversationId: string, target: string | { messageId?: string, markAll?: boolean }): Promise<WireMarkReadResult> {
    const body = typeof target === 'string'
      ? { conversationId, messageId: target }
      : {
          conversationId,
          ...(target.messageId ? { messageId: target.messageId } : {}),
          ...(target.markAll ? { markAll: true } : {}),
        }
    return this.postJson('/messages/read', body)
  }

  updateConversationState(conversationId: string, patch: WireConversationStateUpdate): Promise<{ ok: true, conversation: WireConversation }> {
    return this.postJson(`/conversations/${encodeURIComponent(conversationId)}/state`, patch)
  }

  getMessage(conversationId: string, messageId: string): Promise<WireMessage | null> {
    return this.postJson('/messages/get', { conversationId, messageId }, true)
  }

  async getMultiForwardMessages(locator: WireMultiForwardLocator): Promise<WireMessage[]> {
    return (await this.postJson<{ messages: WireMessage[] }>('/messages/multi-forward', locator)).messages
  }

  async forwardMessages(from: string, messageIds: readonly string[], to: string, merged: boolean, originRequestId?: string): Promise<WireMessage[]> {
    return (await this.postJson<{ messages: WireMessage[] }>('/messages/forward', { from, to, messageIds, merged, originRequestId })).messages
  }

  getReactionCatalog(): Promise<WireReactionContext> { return this.json('/reactions/catalog') }
  getReactionAssetMeta(reactionKey: string): Promise<WireReactionAssetMeta | null> { return this.postJson('/reactions/meta', { reactionKey }, true) }
  resolveStickerAssetMeta(reference: QQStickerReference): Promise<WireStickerAssetMeta | null> { return this.postJson('/stickers/meta', reference, true) }

  getMessageReactions(conversationId: string, messageId: string, messageSequence?: string): Promise<WireReactionState> {
    return this.json(`/messages/reactions${queryString({ conversationId, messageId, messageSequence })}`)
  }

  getMessageReactionActors(conversationId: string, messageId: string, reactionKey: string | undefined, offset: string | undefined, limit: number, messageSequence?: string): Promise<WireReactionActorPage> {
    return this.json(`/messages/reactions/list${queryString({ conversationId, messageId, reactionKey, offset, limit, messageSequence })}`)
  }

  setMessageReactions(conversationId: string, messageId: string, reactionKeys: readonly string[], messageSequence?: string): Promise<WireReactionState> {
    return this.postJson('/messages/reactions', { conversationId, messageId, messageSequence, reactionKeys })
  }

  clickInlineKeyboard(input: { conversationId: string, messageId: string, messageSequence?: string, buttonId: string, callbackData: string, botAppid: string }) {
    return this.postJson<{ status: number, promptText: string, promptType: number, promptIcon: number }>('/messages/inline-keyboard/click', input)
  }

  acceptGroupInvite(invite: { groupCode: string, msgSeq: string }): Promise<Record<string, never>> {
    return this.postJson('/group-invites/accept', invite)
  }

  transcribeVoice(locator: QQMediaLocator, signal?: AbortSignal): Promise<{ transcript: string }> {
    return this.postJson('/messages/voice/transcribe', locator, false, this.timeouts.longBridgeMs, signal)
  }

  async *downloadFile(locator: QQMediaLocator, options: RangeDownloadOptions = {}): AsyncIterable<Uint8Array> {
    const { limit, rangeHeaders } = parseRangeOptions(options)
    if (limit === 0) return
    const avatarUrl = qqAvatarUrl(locator)
    if (locator.filePath && !avatarUrl) {
      const bounded = await this.openBridge('/files/asset', this.jsonPostInit(locator, rangeHeaders, options.signal))
      let fallbackToDirect = false
      try {
        if (!bounded.ok && bounded.status === 404 && hasDirectUrlIdentity(locator)) {
          await bounded.discard()
          fallbackToDirect = true
        } else {
          if (!bounded.ok) throw new Error(await bridgeBoundedError(bounded))
          yield* streamBoundedRange(bounded, options, 'QQNT media asset response has no body')
          return
        }
      } finally {
        bounded.dispose()
      }
      if (fallbackToDirect) {
        yield* this.directMedia.streamDirect(locator, undefined, options)
        return
      }
    }
    if (!avatarUrl && !hasDirectUrlIdentity(locator)) {
      throw new Error('QQNT media locator has no remote direct-link identity')
    }
    yield* this.directMedia.streamDirect(locator, avatarUrl, options)
  }

  async *downloadReactionResource(reactionKey: string, options: RangeDownloadOptions = {}): AsyncIterable<Uint8Array> {
    if (!reactionKey) throw new Error('QQ reaction resource has no catalog key')
    yield* this.downloadBridgeAsset('/reactions/asset', { reactionKey }, 'QQ reaction asset response has no body', options, false)
  }

  resolveFileUrl(locator: QQMediaLocator, signal?: AbortSignal) { return this.directMedia.resolveFileUrl(locator, signal) }
  resolveFileUrlForDirectDownload(locator: QQMediaLocator, signal?: AbortSignal) { return this.directMedia.resolveFileUrlForDirectDownload(locator, signal) }
  inspectDirectUrl(url: string, expiresAt: number, signal?: AbortSignal) { return this.directMedia.inspectDirectUrl(url, expiresAt, signal) }
  probeRemoteSticker(url: string, signal?: AbortSignal) { return this.directMedia.probeRemoteSticker(url, signal) }

  async subscribe(handler: (event: WireEvent, eventId?: string) => void | Promise<void>, signal: AbortSignal, options: QQNTSubscribeOptions = {}): Promise<void> {
    if (signal.aborted) return
    const url = new URL(this.webSocketEndpoint)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    if (options.lastEventId) url.searchParams.set('lastEventId', options.lastEventId)
    const webSocket = new WebSocket(url, { headers: this.headers() })
    const messages = new WebSocketMessageQueue(webSocket)
    const abort = () => webSocket.terminate()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await waitForWebSocketOpen(webSocket)
      for (;;) {
        const { done, value } = await messages.next()
        if (done) return
        const frame = JSON.parse(rawDataText(value)) as { id?: string, event?: WireEvent }
        if (!frame.event) throw new Error('QQNT WebSocket frame has no event')
        await handler(frame.event, frame.id)
        if (frame.id) await options.onEventId?.(frame.id)
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      signal.removeEventListener('abort', abort)
      if (webSocket.readyState === WebSocket.OPEN) webSocket.close()
      else if (webSocket.readyState === WebSocket.CONNECTING) webSocket.terminate()
      messages.dispose()
    }
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...extra }
  }

  private async *downloadBridgeAsset(
    path: string, body: unknown, missingBody: string, options: RangeDownloadOptions, emptyOn416: boolean,
  ): AsyncIterable<Uint8Array> {
    const { offset, limit, rangeHeaders } = parseRangeOptions(options)
    if (limit === 0) return
    const bounded = await this.openBridge(path, this.jsonPostInit(body, rangeHeaders, options.signal))
    try {
      if (emptyOn416 && bounded.status === 416 && offset > 0) {
        await bounded.discard()
        return
      }
      if (!bounded.ok) throw new Error(await bridgeBoundedError(bounded))
      yield* streamBoundedRange(bounded, options, missingBody)
    } finally {
      bounded.dispose()
    }
  }

  private async revalidatedJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const cached = this.revalidated.get(path)
    const bounded = await this.openBridge(path, { ...init, headers: this.headers(cached ? { 'if-none-match': cached.etag } : {}) })
    try {
      if (bounded.status === 304) {
        await bounded.discard()
        if (!cached) throw new Error('QQNT bridge returned 304 without a cached response')
        this.revalidated.set(path, cached)
        return cached.value as T
      }
      const value = await boundedJson<T>(bounded)
      const etag = bounded.header('etag')
      if (etag) this.revalidated.set(path, { etag, value })
      else this.revalidated.delete(path)
      return value
    } finally {
      bounded.dispose()
    }
  }

  private async openBridge(path: string, init: RequestInit = {}, timeoutMs = this.timeouts.bridgeMs): Promise<BoundedResponse> {
    return this.openBounded(`${this.endpoint}${path}`, { ...init, headers: init.headers ?? this.headers() }, timeoutMs, timeoutMs,
      () => bridgeRequestTimedOutError(timeoutMs), () => bridgeRequestTimedOutError(timeoutMs))
  }

  private openUpstream(url: string, init: RequestInit = {}): Promise<BoundedResponse> {
    const { connectMs, bodyStallMs } = this.timeouts
    return this.openBounded(url, init, connectMs, bodyStallMs, () => nativeMediaTimedOutError(connectMs), () => nativeMediaBodyStalledError(bodyStallMs))
  }

  private async openBounded(
    url: string, init: RequestInit, headerMs: number, stallMs: number, headerErr: () => Error, stallErr: () => Error,
  ): Promise<BoundedResponse> {
    const deadline = new UpstreamDeadline(init.signal ?? undefined)
    deadline.arm(headerMs, headerErr)
    try {
      const response = await this.fetchImpl(url, { ...init, signal: deadline.signal })
      deadline.disarm()
      return new BoundedResponse(response, deadline, stallMs, stallErr)
    } catch (error) {
      deadline.dispose()
      throw deadline.translate(error)
    }
  }

  private postJson<T>(path: string, body: unknown, nullable404 = false, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    return this.json(path, nullable404, this.jsonPostInit(body, {}, signal), timeoutMs)
  }

  private jsonPostInit(body: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): RequestInit {
    return { method: 'POST', headers: this.headers({ 'content-type': 'application/json', ...extra }), body: JSON.stringify(body), signal }
  }

  private async json<T>(path: string, nullable404 = false, init: RequestInit = {}, timeoutMs = this.timeouts.bridgeMs): Promise<T> {
    const bounded = await this.openBridge(path, init, timeoutMs)
    try {
      if (nullable404 && bounded.status === 404) {
        await bounded.discard()
        return null as T
      }
      return await boundedJson<T>(bounded)
    } finally {
      bounded.dispose()
    }
  }
}

class WebSocketMessageQueue {
  private readonly values: RawData[] = []
  private readonly waiters: Array<{ resolve(v: IteratorResult<RawData>): void, reject(e: unknown): void }> = []
  private ended = false
  private error?: unknown

  constructor(private readonly ws: WebSocket) {
    ws.on('message', this.onMessage)
    ws.once('close', this.onClose)
    ws.once('error', this.onError)
  }

  next(): Promise<IteratorResult<RawData>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ value, done: false })
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  dispose(): void {
    this.ws.off('message', this.onMessage)
    this.ws.off('close', this.onClose)
    this.ws.off('error', this.onError)
    this.finish()
  }

  private readonly onMessage = (data: RawData) => {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve({ value: data, done: false })
    else this.values.push(data)
  }
  private readonly onClose = () => this.finish()
  private readonly onError = (error: Error) => {
    this.error = error
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }
  private finish(): void {
    if (this.ended) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }
}

function waitForWebSocketOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { ws.off('open', onOpen); ws.off('error', onError); ws.off('close', onClose) }
    const onOpen = () => { cleanup(); resolve() }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onClose = (code: number) => { cleanup(); reject(new Error(`QQNT WebSocket closed before opening: ${code}`)) }
    ws.once('open', onOpen)
    ws.once('error', onError)
    ws.once('close', onClose)
  })
}

const rawDataText = (data: RawData) =>
  Array.isArray(data) ? Buffer.concat(data).toString() : data instanceof ArrayBuffer ? Buffer.from(data).toString() : data.toString()

function parseMediaLease(value: unknown): QQNTMediaLease {
  if (!isPlainObject(value)) throw new Error('invalid media lease')
  const { version, socketPath, leaseId, token: encoded, expiry } = value
  if (version !== 1
    || typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath.length > 4_096 || socketPath.includes('\0')
    || typeof leaseId !== 'string' || !/^[0-9a-f]{32}$/.test(leaseId)
    || typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(encoded)
    || typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry < 0) {
    throw new Error('invalid media lease')
  }
  const token = Buffer.from(encoded, 'base64url')
  try {
    if (token.byteLength !== 32) throw new Error('invalid media lease')
    return { version: 1, socketPath, leaseId, token: new Uint8Array(token), expiry }
  } finally {
    token.fill(0)
  }
}

function queryString(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value))
  const out = params.toString()
  return out ? `?${out}` : ''
}

const bridgeBoundedError = async (bounded: BoundedResponse) => bridgeErrorText(bounded.status, bounded.statusText, await bounded.text())

async function boundedJson<T>(bounded: BoundedResponse): Promise<T> {
  if (!bounded.ok) throw new Error(await bridgeBoundedError(bounded))
  return bounded.json<T>()
}
