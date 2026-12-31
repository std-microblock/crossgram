import type { tl } from '@mtcute/core'
import Long from 'long'
import {
  BoundedMap, SingleFlight, encodeFileRef, formatError, projectDetachedMessage, sameBytes, stableId,
  type BridgeSessionState, type IMMedia, type IMMessageBundle, type IMMessageSnapshot,
  type MessageProjectionInput, type MessageProjectionResult,
  type VirtualForwardContent, type VirtualForwardMessage,
} from '@mtproto-relay/bridge'
import { RpcError } from '@mtproto-relay/mtproto'
import {
  bundleChatId, bundleParts, decodeBundleChatId, encodeBundleChatId, nestedBundles,
  parseBundleUsername, transcriptPhotoChatId, type BundleAddress,
} from './address.js'
import {
  computeTranscriptMessageIds, snapshotPreview, transcriptMessageId, transcriptMessageRank, transcriptRanks,
  messageDate, uniqueById,
} from './transcript.js'

export interface BundleRecord {
  platformSessionId: string
  chatId: number
  bundle: IMMessageBundle
  /** 编码进 `chatId` 的持久地址；仅进程内存活的转发没有该字段。 */
  address?: BundleAddress
  snapshots?: Promise<IMMessageSnapshot[]>
  messageIds?: Set<number>
  avatar?: Promise<IMMedia<any> | undefined>
  projection?: Promise<ProjectedBundle>
}

export interface AvatarEntry {
  media: IMMedia<any>
  peer: AvatarPeer
}

type AvatarPeer = { kind: 'user' | 'chat', id: number }

interface SessionAvatars {
  peers: BoundedMap<string, AvatarEntry>
  photos: BoundedMap<string, AvatarEntry>
}

export interface ProjectedBundle {
  messages: tl.TypeMessage[]
  chats: tl.TypeChat[]
  users: tl.TypeUser[]
}

export type BundleSessionState = Pick<BridgeSessionState, 'platform' | 'session'> & {
  dialogs?: Partial<Pick<BridgeSessionState['dialogs'], 'readStoredMessage'>>
}

const MAX_CACHED_RECORDS = 256
const MAX_NESTED_ADDRESSES = 4096
const MAX_AVATAR_SESSIONS = 64
const MAX_SESSION_AVATARS = 4096
const MAX_PHOTO_IDS = 16384
const BUNDLE_PHOTO_SIZE = 640
const BUNDLE_PHOTO_FILE_REFERENCE = encodeFileRef('crossgram-merged-forward-avatar', 'v1')

/**
 * 合并转发虚拟会话的缓存与投影。
 * 带持久地址的转发编码在 `chatId` 中，重启后可从 `MessageStore` 重建；转发内部消息 ID 按时间序递增分配以支持客户端游标分页。
 */
export class MergedForwardProjection {
  private readonly _records = new Map<string, Map<number, BundleRecord>>()
  private readonly _nestedAddresses = new Map<string, BoundedMap<string, BundleAddress>>()
  private readonly _rebuilds = new SingleFlight<string, BundleRecord | undefined>()
  private readonly _avatars = new BoundedMap<string, SessionAvatars>(MAX_AVATAR_SESSIONS)
  private readonly _photoIds = new BoundedMap<string, Set<string>>(MAX_PHOTO_IDS)

  constructor(
    private readonly _dcId = 1,
    private readonly _warn?: (format: string, ...args: unknown[]) => void,
  ) {}

  makeBundleUser(state: BridgeSessionState, snapshot: IMMessageSnapshot): tl.RawUser {
    const id = bundleUserId(state, snapshot.senderId)
    const source = snapshot.sender
    return {
      _: 'user', id, accessHash: Long.fromNumber(id),
      firstName: source?.firstName || snapshot.senderId,
      lastName: source?.lastName,
      username: source?.username,
      photo: source?.avatar
        ? this.registerAvatar(state.session.platformSessionId, { kind: 'user', id }, source.avatar).photo
        : { _: 'userProfilePhotoEmpty' },
    }
  }

  remember(platformSessionId: string, bundle: IMMessageBundle, address?: BundleAddress): BundleRecord {
    const encoded = address ? encodeBundleChatId(address) : undefined
    const id = encoded ?? bundleChatId(bundle)
    let records = this._records.get(platformSessionId)
    if (!records) this._records.set(platformSessionId, records = new Map())
    const existing = records.get(id)
    if (existing?.bundle.id === bundle.id) {
      existing.bundle = bundle
      records.delete(id)
      records.set(id, existing)
      return existing
    }
    const record: BundleRecord = {
      platformSessionId, chatId: id, bundle,
      ...(encoded !== undefined ? { address: { storedMessageId: address!.storedMessageId, path: [...address!.path] } } : {}),
    }
    records.set(id, record)
    this.evict(records)
    return record
  }

  /** 只淘汰带持久地址的记录（可从 `MessageStore` 重建），保留进程内临时转发。 */
  private evict(records: Map<number, BundleRecord>): void {
    let addressed = 0
    for (const record of records.values()) if (record.address) addressed++
    for (const [chatId, record] of records) {
      if (addressed <= MAX_CACHED_RECORDS) break
      if (!record.address) continue
      records.delete(chatId)
      addressed--
    }
  }

  resolve(platformSessionId: string, chatId: number): BundleRecord | undefined {
    return this._records.get(platformSessionId)?.get(chatId)
  }

  /**
   * 查找虚拟群对应的转发记录；未命中缓存时根据 `chatId` 编码的地址从落库消息重建。
   * `strict` 供 `contacts.resolveUsername` 传播瞬时错误，避免客户端把临时故障记成死链。
   */
  lookup(state: BundleSessionState, chatId: number, options: { strict?: boolean } = {}): Promise<BundleRecord | undefined> {
    const platformSessionId = state.session.platformSessionId
    const cached = this.resolve(platformSessionId, chatId)
    if (cached) return Promise.resolve(cached)
    const address = decodeBundleChatId(chatId)
    if (!address || !state.dialogs?.readStoredMessage) return Promise.resolve(undefined)
    const pending = this._rebuilds.run(`${platformSessionId}\u0000${chatId}`, () => this.rebuild(state, address))
    return options.strict ? pending : pending.catch(() => undefined)
  }

  private async rebuild(state: BundleSessionState, address: BundleAddress): Promise<BundleRecord | undefined> {
    const source = await state.dialogs!.readStoredMessage!(address.storedMessageId)
    if (!source) return
    let bundle = bundleParts(source.content.parts)[address.path[0]!]
    for (let depth = 1; bundle && depth < address.path.length; depth++) {
      const parent = this.remember(state.session.platformSessionId, bundle, {
        storedMessageId: address.storedMessageId, path: address.path.slice(0, depth),
      })
      bundle = nestedBundles(await this.loadSnapshots(state, parent))[address.path[depth]!]
    }
    return bundle ? this.remember(state.session.platformSessionId, bundle, address) : undefined
  }

  records(platformSessionId: string): Iterable<BundleRecord> {
    return this._records.get(platformSessionId)?.values() ?? []
  }

  async knownMessageIds(record: BundleRecord): Promise<ReadonlySet<number> | undefined> {
    if (record.messageIds) return record.messageIds
    if (!record.snapshots) return undefined
    const snapshots = await record.snapshots.catch(() => undefined)
    return snapshots ? (record.messageIds ??= computeTranscriptMessageIds(snapshots)) : undefined
  }

  async resolveUsername(
    state: BundleSessionState,
    username: string,
    options: { strict?: boolean } = {},
  ): Promise<BundleRecord | undefined> {
    const chatId = parseBundleUsername(username)
    return chatId !== undefined ? this.lookup(state, chatId, options) : undefined
  }

  private addressOf(input: MessageProjectionInput, bundle: IMMessageBundle, ordinal: number): BundleAddress | undefined {
    if (input.mode !== 'bundle') {
      return input.storedMessageId ? { storedMessageId: input.storedMessageId, path: [ordinal] } : undefined
    }
    return this._nestedAddresses.get(input.session.platformSessionId)?.get(bundle.id)
  }

  private registerNested(record: BundleRecord, snapshots: readonly IMMessageSnapshot[]): void {
    if (!record.address) return
    const nested = nestedBundles(snapshots)
    if (!nested.length) return
    let addresses = this._nestedAddresses.get(record.platformSessionId)
    if (!addresses) this._nestedAddresses.set(record.platformSessionId, addresses = new BoundedMap(MAX_NESTED_ADDRESSES))
    for (const [index, bundle] of nested.entries()) {
      addresses.set(bundle.id, { storedMessageId: record.address.storedMessageId, path: [...record.address.path, index] })
    }
  }

  async project(
    input: MessageProjectionInput,
    next: () => MessageProjectionResult | Promise<MessageProjectionResult>,
  ): Promise<MessageProjectionResult> {
    if (input.ordinal !== 0) return next()
    const bundles = input.draft.source.content.parts
      .filter((part): part is Extract<typeof part, { type: 'message-bundle' }> => part.type === 'message-bundle')
    if (!bundles.length) return next()

    const links = new Map<string, string>()
    const targets = new Map<string, number>()
    const records = new Map<string, BundleRecord>()
    for (const [ordinal, part] of bundles.entries()) {
      const record = this.remember(input.session.platformSessionId, part.bundle, this.addressOf(input, part.bundle, ordinal))
      records.set(part.bundle.id, record)
      // 转发内容读不到时只降级这张卡片，不能让整页历史跟着失败。
      const snapshots = await this.loadSnapshots(input, record).catch((error: unknown) => {
        this._warn?.('merged-forward bundle load failed bundle=%s error=%s', record.bundle.id, formatError(error))
        return [] as IMMessageSnapshot[]
      })
      if (!record.bundle.preview?.trim()) {
        const preview = snapshotPreview(snapshots)
        if (preview) record.bundle = { ...record.bundle, preview }
      }
      // 链接锚定在转发首条消息，使客户端从头打开聊天记录而非跳到末尾。
      const target = snapshots.length ? transcriptMessageId(0, 0) : undefined
      if (target) targets.set(part.bundle.id, target)
      links.set(part.bundle.id, this.makeLink(record, target))
      input.draft.chats.push(this.makeChat(record, snapshots, await this.loadAvatar(input, record)))
    }

    const source = input.draft.source
    const label = '查看聊天记录'
    input.draft.source = {
      ...source,
      content: {
        ...source.content,
        parts: source.content.parts.map((part) => part.type !== 'message-bundle' ? part : {
          type: 'text' as const, text: label,
          entities: [{ type: 'text-link' as const, offset: 0, length: label.length, url: links.get(part.bundle.id)! }],
        }),
      },
    }
    if (!source.content.parts.some((part) => part.type === 'media' || part.type === 'sticker' || part.type === 'card')) {
      const first = bundles[0]!.bundle.id
      const record = records.get(first)
      if (record) input.draft.media = this.makePreview(record, targets.get(first))
    }
    return next()
  }

  /**
   * 客户端在聊天记录里点「转发」时给出的内容。
   *
   * 聊天记录是合成 peer：它的消息只按需投影出来，从未落库，所以 `forwardMessages`
   * 找不到来源会直接报 `PEER_ID_INVALID`，客户端只能把本地占位画成发送失败。这里把
   * 选中的归档消息原样交给 bridge 按复制语义重发。
   */
  async forwardContent(
    state: BridgeSessionState,
    fromPeer: tl.TypeInputPeer,
    messageIds: readonly number[],
  ): Promise<VirtualForwardContent | undefined> {
    if (fromPeer._ !== 'inputPeerChat') return
    const record = await this.lookup(state, fromPeer.chatId)
    if (!record) return
    const snapshots = await this.loadSnapshots(state, record)
    const ranks = transcriptRanks(snapshots)
    const byRank = new Map<number, IMMessageSnapshot>()
    for (const snapshot of snapshots) byRank.set(ranks.get(snapshot.id) ?? 0, snapshot)
    // 只有真正投影出来的消息才能转发：客户端缓存的旧 ID 不该被当成某条消息。
    const projected = await this.materialize(state, record)
    const rendered = new Set(projected.messages.map((message) => message.id))
    // 适配器在 locator 里留了归档来源会话时就用它，否则退回转发自身的标识。
    const conversation = { id: archivedConversationId(record.bundle.locator) ?? record.bundle.id }
    const messages: VirtualForwardMessage[] = []
    for (const tlId of messageIds) {
      const rank = transcriptMessageRank(tlId)
      const snapshot = rank === undefined ? undefined : byRank.get(rank)
      // 不是这份聊天记录里的消息：聊天记录是只读的，不能假装转发成功。
      if (!snapshot || !rendered.has(tlId)) throw new RpcError(400, 'MSG_ID_INVALID')
      // 一条归档消息会拆成多个 part，一起选中时只复制一次。
      if (messages.some((entry) => entry.sourceId === snapshot.id)) continue
      messages.push({
        sourceId: snapshot.id,
        source: { ...snapshot, conversationId: conversation.id },
      })
    }
    return messages.length ? { conversation, messages } : undefined
  }

  makeLink(record: BundleRecord, messageId?: number): string {
    return `https://t.me/bridgebundle_${record.chatId}${messageId ? `/${messageId}` : ''}`
  }

  makeChat(record: BundleRecord, snapshots: readonly IMMessageSnapshot[] = [], avatar?: IMMedia<any>): tl.RawChat {
    return {
      _: 'chat', left: true, id: record.chatId, title: record.bundle.title,
      photo: avatar
        ? this.registerAvatar(record.platformSessionId, { kind: 'chat', id: record.chatId }, avatar).photo
        : { _: 'chatPhotoEmpty' },
      participantsCount: Math.max(1, new Set(snapshots.map((item) => item.senderId)).size),
      date: 0, version: 1,
    }
  }

  /** 不附带 `photo`，避免 Android 客户端将 `telegram_message` 预览渲染为通栏大图。 */
  makePreview(record: BundleRecord, messageId?: number): tl.RawMessageMediaWebPage {
    return {
      _: 'messageMediaWebPage', manual: true, safe: true,
      webpage: {
        _: 'webPage',
        id: Long.fromNumber(stableId(`merged-forward-preview:${record.bundle.id}`)),
        url: this.makeLink(record, messageId), displayUrl: record.bundle.title, hash: 0,
        type: 'telegram_message', title: record.bundle.title,
        description: record.bundle.preview?.trim() || undefined,
      },
    }
  }

  makeFullChat(record: BundleRecord, snapshots: readonly IMMessageSnapshot[], avatar?: IMMedia<any>): tl.messages.RawChatFull {
    return {
      _: 'messages.chatFull',
      fullChat: {
        _: 'chatFull', id: record.chatId, about: '',
        participants: { _: 'chatParticipantsForbidden', chatId: record.chatId },
        chatPhoto: avatar ? this.makeBundlePhoto(record.platformSessionId, record.chatId, avatar) : { _: 'photoEmpty', id: Long.ZERO },
        notifySettings: { _: 'peerNotifySettings' }, botInfo: [],
      },
      chats: [this.makeChat(record, snapshots, avatar)], users: [],
    }
  }

  loadAvatar(input: Pick<MessageProjectionInput, 'platform' | 'session'>, record: BundleRecord): Promise<IMMedia<any> | undefined> {
    if (record.avatar) return record.avatar
    const pending = Promise.resolve().then(() => input.platform.messageBundles?.avatar?.(input.session, record.bundle.locator))
    record.avatar = pending
    pending.catch(() => { if (record.avatar === pending) record.avatar = undefined })
    return pending.catch(() => undefined)
  }

  private makeBundlePhoto(platformSessionId: string, chatId: number, media: IMMedia<any>): tl.RawPhoto {
    const { photoId } = this.registerAvatar(platformSessionId, { kind: 'chat', id: chatId }, media)
    const width = media.width ?? BUNDLE_PHOTO_SIZE
    const height = media.height ?? BUNDLE_PHOTO_SIZE
    return {
      _: 'photo', id: photoId,
      accessHash: Long.fromNumber(stableId(`merged-forward-photo:${media.id}`)),
      fileReference: BUNDLE_PHOTO_FILE_REFERENCE, date: 0,
      sizes: [
        { _: 'photoSize', type: 'm', w: width, h: height, size: 0 },
        { _: 'photoSize', type: 'x', w: width, h: height, size: media.size ?? 0 },
      ],
      dcId: this._dcId,
    }
  }

  private registerAvatar(sid: string, peer: { kind: 'user', id: number }, media: IMMedia<any>): { photoId: Long, photo: tl.RawUserProfilePhoto }
  private registerAvatar(sid: string, peer: { kind: 'chat', id: number }, media: IMMedia<any>): { photoId: Long, photo: tl.RawChatPhoto }
  private registerAvatar(sid: string, peer: AvatarPeer, media: IMMedia<any>): { photoId: Long, photo: tl.RawUserProfilePhoto | tl.RawChatPhoto } {
    const photoId = Long.fromNumber(stableId(`avatar:${media.id}`))
    const photoKey = photoId.toString()
    let session = this._avatars.get(sid)
    if (!session) {
      if (this._avatars.size >= MAX_AVATAR_SESSIONS) this.dropSessionAvatars(this._avatars.keys().next().value!)
      session = { peers: new BoundedMap(MAX_SESSION_AVATARS), photos: new BoundedMap(MAX_SESSION_AVATARS) }
      this._avatars.set(sid, session)
    }
    const entry: AvatarEntry = { media, peer }
    session.peers.set(`${peer.kind}:${peer.id}:${photoKey}`, entry)
    if (!session.photos.has(photoKey)) session.photos.set(photoKey, entry)
    const owners = this._photoIds.get(photoKey) ?? new Set<string>()
    owners.add(sid)
    this._photoIds.set(photoKey, owners)
    return {
      photoId,
      photo: peer.kind === 'user'
        ? { _: 'userProfilePhoto', photoId, dcId: this._dcId }
        : { _: 'chatPhoto', photoId, dcId: this._dcId },
    }
  }

  private dropSessionAvatars(platformSessionId: string): void {
    const removed = this._avatars.get(platformSessionId)
    if (!removed) return
    this._avatars.delete(platformSessionId)
    for (const photoKey of removed.photos.keys()) {
      const owners = this._photoIds.get(photoKey)
      if (!owners) continue
      owners.delete(platformSessionId)
      if (!owners.size) this._photoIds.delete(photoKey)
    }
  }

  /** 在解析平台会话前快速判断文件位置是否可能属于合并转发头像，避免影响普通媒体下载路径。 */
  mightServeLocation(location: tl.TypeInputFileLocation): boolean {
    if (transcriptPhotoChatId(location) !== undefined) return true
    if (!this._photoIds.size) return false
    if (location._ === 'inputPeerPhotoFileLocation') return this._photoIds.has(location.photoId.toString())
    return location._ === 'inputPhotoFileLocation'
      && sameBytes(location.fileReference, BUNDLE_PHOTO_FILE_REFERENCE)
      && this._photoIds.has(location.id.toString())
  }

  resolveAvatarLocation(platformSessionId: string, location: tl.TypeInputFileLocation): AvatarEntry | undefined {
    const session = this._avatars.get(platformSessionId)
    if (!session) return
    if (location._ === 'inputPeerPhotoFileLocation') {
      const peer = location.peer._ === 'inputPeerUser' ? `user:${location.peer.userId}`
        : location.peer._ === 'inputPeerChat' ? `chat:${location.peer.chatId}` : undefined
      return peer ? session.peers.get(`${peer}:${location.photoId}`) : undefined
    }
    if (location._ === 'inputPhotoFileLocation' && sameBytes(location.fileReference, BUNDLE_PHOTO_FILE_REFERENCE)) {
      return session.photos.get(location.id.toString())
    }
  }

  loadSnapshots(input: Pick<MessageProjectionInput, 'platform' | 'session'>, record: BundleRecord): Promise<IMMessageSnapshot[]> {
    if (record.snapshots) return record.snapshots
    const provider = input.platform.messageBundles
    const pending = provider ? provider.load(input.session, record.bundle.locator) : Promise.resolve([])
    record.snapshots = pending
    pending.then(
      (snapshots) => { if (record.snapshots === pending) record.messageIds = computeTranscriptMessageIds(snapshots) },
      () => { if (record.snapshots === pending) record.snapshots = undefined },
    )
    return pending
  }

  materialize(state: BridgeSessionState, record: BundleRecord): Promise<ProjectedBundle> {
    if (record.projection) return record.projection
    const pending = this.buildProjection(state, record)
    record.projection = pending
    pending.catch(() => { if (record.projection === pending) record.projection = undefined })
    return pending
  }

  releaseSession(platformSessionId: string): void {
    this._records.delete(platformSessionId)
    this._nestedAddresses.delete(platformSessionId)
    this.dropSessionAvatars(platformSessionId)
  }

  clear(): void {
    this._records.clear()
    this._nestedAddresses.clear()
    this._avatars.clear()
    this._photoIds.clear()
  }

  private async buildProjection(state: BridgeSessionState, record: BundleRecord): Promise<ProjectedBundle> {
    const snapshots = await this.loadSnapshots(state, record)
    this.registerNested(record, snapshots)
    const peer = { _: 'peerChat' as const, chatId: record.chatId }
    const ranks = transcriptRanks(snapshots)
    const replyIds = new Map(snapshots.map((s) => [s.id, transcriptMessageId(ranks.get(s.id) ?? 0, 0)]))
    const messages: tl.TypeMessage[] = []
    const chats: tl.TypeChat[] = [this.makeChat(record, snapshots, await this.loadAvatar(state, record))]
    const users = new Map<number, tl.TypeUser>()

    for (const snapshot of snapshots) {
      users.set(bundleUserId(state, snapshot.senderId), this.makeBundleUser(state, snapshot))
      const rendered = await projectDetachedMessage({
        pipeline: state.projection, platform: state.platform, session: state.session, stickers: state.stickers,
        source: snapshot, target: { peer, title: record.bundle.title },
        messageId: (ordinal) => transcriptMessageId(ranks.get(snapshot.id) ?? 0, ordinal),
        mediaId: (partIndex) => stableId(`merged-forward-media:${record.bundle.id}:${snapshot.id}:${partIndex}`),
        userId: (id) => bundleUserId(state, id),
        replyToMessageId: snapshot.replyToId ? replyIds.get(snapshot.replyToId) : undefined,
        groupedId: String(stableId(`merged-forward-group:${record.bundle.id}:${snapshot.groupId ?? snapshot.id}`)),
      })
      messages.push(...rendered.messages)
      chats.push(...rendered.chats)
    }
    // 历史分页按最新在前返回；同秒消息用按归档序递增的 ID 决胜。
    messages.sort((left, right) => messageDate(right) - messageDate(left) || right.id - left.id)
    record.messageIds = new Set(messages.map((message) => message.id))
    return { messages, chats: uniqueById(chats), users: [...users.values()] }
  }
}

const bundleUserId = (state: BridgeSessionState, platformUserId: string): number =>
  stableId(`merged-forward-user:${state.session.platformSessionId}:${platformUserId}`)

/** 适配器在 bundle locator 里记下的归档来源会话。 */
function archivedConversationId(locator: unknown): string | undefined {
  if (!locator || typeof locator !== 'object') return
  const value = (locator as { conversationId?: unknown }).conversationId
  return typeof value === 'string' && value ? value : undefined
}
