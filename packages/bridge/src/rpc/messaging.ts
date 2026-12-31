import type { tl } from '@mtcute/core'
import Long from 'long'
import { RpcError, type ServerConnection } from '@mtproto-relay/mtproto'
import { messageNativeSequence, messageReplyNativeSequence } from '../message-id.js'
import type { ProjectedMessage } from '../message-store.js'
import type { TlMessagePartRow } from '../models.js'
import type { PlatformEventPublishResult } from '../platform-subscriptions.js'
import {
  IMMessageSendRejectedError, IMMessageTargetUnavailableError, isServiceMessage, messagePartText,
  type IMConversationRef, type IMForwardMessagesOptions, type IMMediaInput, type IMMessage,
  type IMMessageInput, type IMMessageTarget, type IMPlatform, type IMReactionActor,
  type IMReactionContext, type IMReactionSummary, type IMTextEntity, type IMTransferOptions,
  type PlatformSession,
} from '../platform.js'
import { buildForwardTargets } from '../projection/tl-message.js'
import { convertRichMessage, type ResolvedRichMedia, type RichMediaReference } from '../projection/tl-rich.js'
import { isRequestInboxConversation, REQUEST_RESOLVE_ERROR_MESSAGES } from '../request-inbox.js'
import type { IMStickerSendPlan } from '../sticker-provider.js'
import { SystemPeerCallbackError, type SystemPeerResolution } from '../system-peer.js'
import type { UploadedFile } from '../upload-manager.js'
import type { VirtualForwardContent } from '../virtual-forward.js'
import { mapConcurrent, type RecentPromiseCache, unixNow } from '../util/async.js'
import { formatError } from '../util/json.js'
import { clearDraftAfterSend, draftBeforeSend } from './drafts.js'
import { inputMediaForRef, mediaInputFromOrigin, resolveSendMedia, type ResolvedMediaUpload } from './media.js'
import { getContacts, hasSelfMemberPermission } from './peers.js'
import { scheduleTextMessage } from './scheduled.js'
import {
  isNewMessageUpdate, newMessageUpdate, normalizeUsername, plainUsernameMentions, pushTo, recentPromise,
  replyTopMessageId, uniqueById, type DispatchedSendResult, type MessageRef, type RpcState, type SpeechTranscriber,
} from './state.js'

export class MessageActionUnavailableError extends Error {
  constructor(readonly action: 'delete' | 'edit' | 'forward') {
    super(`platform message action is unavailable: ${action}`)
    this.name = 'MessageActionUnavailableError'
  }
}

export interface MessageEditResult { message: IMMessage, replacedMessageId?: string }

export class PlatformMessageActions {
  constructor(private readonly _platform: IMPlatform<any>, private readonly _session: PlatformSession) {}

  async delete(conversation: IMConversationRef, messageIds: readonly string[], forEveryone: boolean): Promise<void> {
    if (!this._platform.deleteMessages) throw new MessageActionUnavailableError('delete')
    await this._platform.deleteMessages(this._session, conversation, messageIds, { forEveryone })
  }

  async edit(target: IMMessageTarget, content: IMMessageInput, options?: IMTransferOptions): Promise<MessageEditResult> {
    const mode = this._platform.capabilities.messageActions?.edit.mode ?? 'unsupported'
    if (mode === 'native') {
      if (!this._platform.editMessage) throw new MessageActionUnavailableError('edit')
      return { message: await this._platform.editMessage(this._session, target, content, options) }
    }
    if (mode === 'delete-and-resend') {
      await this.delete({ id: target.conversationId }, [target.targetId], true)
      return { message: await this._platform.sendMessage(this._session, { id: target.conversationId }, content, options), replacedMessageId: target.messageId }
    }
    throw new MessageActionUnavailableError('edit')
  }

  async forward(from: IMConversationRef, messageIds: readonly string[], to: IMConversationRef, options?: IMForwardMessagesOptions): Promise<IMMessage[]> {
    const mode = this._platform.capabilities.messageActions?.forward.mode ?? 'unsupported'
    if (mode === 'unsupported' || !this._platform.forwardMessages) throw new MessageActionUnavailableError('forward')
    return this._platform.forwardMessages(this._session, from, messageIds, to, options)
  }
}

export const messageRuleAllows = (rule: { supported: boolean, maxAgeSeconds?: number } | undefined, messageTimestamp: number, now: number): boolean =>
  Boolean(rule?.supported && (rule.maxAgeSeconds === undefined || now - messageTimestamp <= rule.maxAgeSeconds))

const actionsFor = (state: RpcState) => new PlatformMessageActions(state.platform, state.session)
const throwMessageAction = (error: unknown, fallback: string): never => {
  if (error instanceof RpcError) throw error
  throw error instanceof MessageActionUnavailableError ? new RpcError(400, fallback) : error
}
const reactionTarget = (peerId: string, p: ProjectedMessage) => ({
  conversationId: peerId, messageId: p.source.id, targetId: p.source.sourceIds?.[0] ?? p.source.id,
  nativeSequence: p.parts[0]?.nativeSequence == null ? undefined : String(p.parts[0].nativeSequence),
})
const reactionRefreshKey = (t: { conversationId: string, targetId: string, nativeSequence?: string }) =>
  `${t.conversationId}\0${t.targetId}\0${t.nativeSequence ?? ''}`
const recentActorIds = (m: IMMessage): string[] => (m.reactionContext?.reactions ?? []).flatMap((s) => (s.recentActors ?? []).slice(0, 3).map((a) => a.userId))
const callbackAnswer = (a: { alert?: boolean, url?: string, message?: string, cacheTime?: number }): tl.messages.RawBotCallbackAnswer => ({
  _: 'messages.botCallbackAnswer', alert: a.alert || undefined, hasUrl: Boolean(a.url) || undefined, message: a.message, url: a.url, cacheTime: a.cacheTime ?? 0,
})
const findCallbackButton = (message: IMMessage | undefined, data: string) =>
  message?.content.inlineKeyboard?.rows.flatMap((r) => r.buttons).find((b) => b.type === 'callback' && b.data === data)
const deletedIdsFromPayload = (payload: PlatformEventPublishResult): number[] => {
  const p = payload as tl.TypeUpdates | void
  return p && (p._ === 'updates' || p._ === 'updatesCombined')
    ? p.updates.flatMap((u) => u._ === 'updateDeleteMessages' || u._ === 'updateDeleteChannelMessages' ? u.messages : [])
    : []
}

async function sendToPlatform(send: () => Promise<IMMessage>): Promise<IMMessage> {
  try { return await send() } catch (error) {
    if (error instanceof IMMessageSendRejectedError) {
      throw new RpcError(error.reason === 'permission-denied' ? 403 : 400, error.reason === 'permission-denied' ? 'CHAT_WRITE_FORBIDDEN' : error.message)
    }
    throw error
  }
}

function sendCachedWithDraft(
  state: RpcState, cache: RecentPromiseCache<string, tl.TypeUpdates>, key: string,
  peer: tl.TypeInputPeer, replyTo: tl.TypeInputReplyTo | undefined, clearDraft: boolean | undefined,
  run: () => Promise<tl.TypeUpdates>,
): Promise<tl.TypeUpdates> {
  return recentPromise(cache, key, async () => {
    const draft = clearDraft ? await draftBeforeSend(state, peer, replyTo) : undefined
    const result = await run()
    if (clearDraft) await clearDraftAfterSend(state, peer, replyTo, draft)
    return result
  })
}

async function finalizeDispatchedSend(
  state: RpcState,
  dispatched: DispatchedSendResult,
  randomIds: readonly Long[],
  excludeConnection?: ServerConnection,
  options: { resolveDisplayParent?: boolean, requireNewMessageUpdate?: boolean } = {},
): Promise<{ updates: tl.TypeUpdates, publishMs: number, cleanupMs: number, fallbackMs?: number }> {
  const { peerId, source, input, topId, systemPeer, uploads } = dispatched
  const publishAt = performance.now()
  const published = await state.withSendEchoes([source], () =>
    state.publishLocalMessage(peerId, source, excludeConnection, randomIds, topId))
  const publishMs = performance.now() - publishAt
  const cleanupAt = performance.now()
  try {
    if (systemPeer && !dispatched.systemPeerReceived) {
      await systemPeer.provider.receive?.(state.session, systemPeer.peer, source, state.systemPeers!, input)
      dispatched.systemPeerReceived = true
    }
  } finally {
    if (uploads.length) {
      const toComplete = uploads.splice(0, uploads.length)
      await Promise.all(toComplete.map((u) => state.uploads!.complete(u)))
    }
  }
  const cleanupMs = performance.now() - cleanupAt
  if (published) {
    if (options.requireNewMessageUpdate && !published.updates.some(isNewMessageUpdate)) {
      throw new RpcError(500, 'MESSAGE_UPDATE_NOT_FOUND')
    }
    return { updates: state.withMessageIds(published, randomIds, topId), publishMs, cleanupMs }
  }
  const fallbackAt = performance.now()
  const updates = await state.ingestPartsToUpdates(peerId, [source], {
    randomIds, replyToTopId: topId, includePeerUser: true,
    resolveDisplayParent: options.resolveDisplayParent, date: source.timestamp,
  })
  return { updates, publishMs, cleanupMs, fallbackMs: performance.now() - fallbackAt }
}

async function requireVisibleMessage(state: RpcState, peerId: string, tlId: number): Promise<ProjectedMessage> {
  const projected = await state.store.findProjectedByTlId(state.sid, tlId, peerId)
  if (!projected || await state.messageHidden(projected.source)) throw new RpcError(400, 'MSG_ID_INVALID')
  return projected
}

async function tryRefreshReaction<T>(
  state: RpcState, key: string, label: string, peerId: string, messageId: string, fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    const result = await fn()
    state.index.reactionRefreshFailures.delete(key)
    return result
  } catch (error) {
    state.index.reactionRefreshFailures.set(key, Date.now())
    state.options.onTrace?.(`reaction ${label} refresh failed peer=%s message=%s error=%s`, peerId, messageId, formatError(error))
  }
}

export const sendMessage = (state: RpcState, req: tl.messages.RawSendMessageRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> => {
  const key = state.randomIdKey(req.randomId.toString())
  return sendCachedWithDraft(state, state.sentByRandomId, key, req.peer, req.replyTo, req.clearDraft, () => sendMessageNow(state, req, excludeConnection))
}

export async function sendMessageNow(state: RpcState, req: tl.messages.RawSendMessageRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
  const dispatchKey = state.randomIdKey(`msg:${req.randomId.toString()}`)
  const existing = state.index.dispatchedSends.get(dispatchKey)
  if (existing) {
    await state.hydratePeers()
    return (await finalizeDispatchedSend(state, existing, [req.randomId], excludeConnection, {
      resolveDisplayParent: !req.richMessage,
      requireNewMessageUpdate: !req.richMessage,
    })).updates
  }
  if (req.richMessage) {
    if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
    const uploads: UploadedFile[] = []
    const content = await richMessageContent(state, req.richMessage, uploads, req.message, req.entities)
    if (!content) throw new RpcError(400, 'MESSAGE_EMPTY')
    return sendRichContent(state, req.peer, content, uploads, [req.randomId], req.replyTo, excludeConnection, dispatchKey)
  }
  if (!req.message.length) throw new RpcError(400, 'MESSAGE_EMPTY')
  if (Array.from(req.message).length > state.platform.capabilities.send.maxTextLength) throw new RpcError(400, 'MESSAGE_TOO_LONG')
  if (req.scheduleDate !== undefined) return scheduleTextMessage(state, req)
  await state.hydratePeers()
  const peerId = state.resolveMessageTarget(req.peer, req.replyTo)
  state.assertWritableConversation(peerId)
  const replyTarget = await state.resolveReplyTarget(peerId, req.replyTo)
  const replyToId = replyTarget?.id
  await hydrateMentionUsernames(state, req.message, req.entities)
  const input: IMMessageInput = { parts: [state.inputTextPart(req.message, req.entities)], replyToId }
  const systemPeer = await state.systemPeers?.resolve(state.session, peerId)
  if (!systemPeer && !state.platform.capabilities.send.text) throw new RpcError(400, 'MESSAGE_SEND_UNAVAILABLE')
  const sent = systemPeer
    ? state.systemPeers!.makeOutgoing(state.session, systemPeer, input)
    : await sendToPlatform(() => state.platform.sendMessage(state.session, { id: peerId }, { ...input, ...(replyTarget?.nativeSequence ? { replyToNativeSequence: replyTarget.nativeSequence } : {}) }))
  const source: IMMessage = { ...sent, conversationId: peerId, outgoing: true, replyToId: sent.replyToId ?? replyToId }
  const topId = replyTopMessageId(req.replyTo)
  const dispatched: DispatchedSendResult = { peerId, source, input, topId, systemPeer, uploads: [] }
  state.index.dispatchedSends.set(dispatchKey, dispatched)
  return (await finalizeDispatchedSend(state, dispatched, [req.randomId], excludeConnection, {
    resolveDisplayParent: true,
    requireNewMessageUpdate: true,
  })).updates
}

export async function sendMedia(state: RpcState, req: tl.messages.RawSendMediaRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
  if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  const cacheKey = state.randomIdKey(req.randomId.toString())
  const dispatchKey = state.randomIdKey(`media:${req.randomId.toString()}`)
  return sendCachedWithDraft(state, state.sentMediaByRandomId, cacheKey, req.peer, req.replyTo, req.clearDraft, async () => {
    const existing = state.index.dispatchedSends.get(dispatchKey)
    if (existing) {
      await state.hydratePeers()
      const { updates } = await finalizeDispatchedSend(state, existing, [req.randomId], excludeConnection)
      if (existing.stickerRef) await state.stickers?.markUsedByRef(existing.stickerRef.providerId, existing.stickerRef.stickerId)
      return updates
    }
    const startedAt = performance.now()
    const resolved = await resolveSendMedia(state, req.media)
    const resolveMs = performance.now() - startedAt
    const parts: IMMessageInput['parts'] = req.message ? [state.inputTextPart(req.message, req.entities)] : []
    const sendAt = performance.now()
    parts.push('sticker' in resolved ? { type: 'sticker', sticker: resolved.sticker } : { type: 'media', media: resolved.media })
    const stickerRef = 'sticker' in resolved ? { providerId: resolved.providerId, stickerId: resolved.stickerId } : undefined
    const updates = await sendRichContent(
      state, req.peer, { parts }, 'sticker' in resolved ? [] : [resolved.upload], [req.randomId], req.replyTo, excludeConnection, dispatchKey, stickerRef,
    )
    if (stickerRef) await state.stickers?.markUsedByRef(stickerRef.providerId, stickerRef.stickerId)
    state.traceSlowMediaRpc('sendMedia', { resolveMs, sendMs: performance.now() - sendAt, totalMs: performance.now() - startedAt })
    return updates
  })
}

export async function sendMultiMedia(state: RpcState, req: tl.messages.RawSendMultiMediaRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
  if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  const rawKey = req.multiMedia.map((i) => i.randomId.toString()).join(':')
  const cacheKey = state.randomIdKey(rawKey)
  const dispatchKey = state.randomIdKey(`multi:${rawKey}`)
  return sendCachedWithDraft(state, state.sentMediaByRandomId, cacheKey, req.peer, req.replyTo, req.clearDraft, async () => {
    const existing = state.index.dispatchedSends.get(dispatchKey)
    if (existing) {
      await state.hydratePeers()
      return (await finalizeDispatchedSend(state, existing, req.multiMedia.map((i) => i.randomId), excludeConnection)).updates
    }
    if (!req.multiMedia.length) throw new RpcError(400, 'MEDIA_EMPTY')
    const resolved = await Promise.all(req.multiMedia.map((i) => resolveSendMedia(state, i.media)))
    if (resolved.some((i) => 'sticker' in i)) throw new RpcError(400, 'MEDIA_INVALID')
    const mediaResolved = resolved as ResolvedMediaUpload[]
    const parts: IMMessageInput['parts'] = []
    const captions = req.multiMedia.filter((i) => i.message)
    if (captions.length) {
      const textParts = captions.map((i) => state.inputTextPart(i.message, i.entities) as Extract<IMMessageInput['parts'][number], { type: 'text' }>)
      const entities: IMTextEntity[] = []
      let base = 0
      for (const [idx, part] of textParts.entries()) {
        entities.push(...(part.entities ?? []).map((e) => ({ ...e, offset: e.offset + base })))
        base += part.text.length + (idx + 1 < textParts.length ? 1 : 0)
      }
      parts.push({ type: 'text', text: textParts.map((p) => p.text).join('\n'), entities: entities.length ? entities : undefined })
    }
    for (const item of mediaResolved) parts.push({ type: 'media', media: item.media })
    return sendRichContent(state, req.peer, { parts }, mediaResolved.map((i) => i.upload), req.multiMedia.map((i) => i.randomId), req.replyTo, excludeConnection, dispatchKey)
  })
}

export async function getBotCallbackAnswer(state: RpcState, req: tl.messages.RawGetBotCallbackAnswerRequest): Promise<tl.messages.RawBotCallbackAnswer> {
  const conversationId = state.resolvePeer(req.peer)
  const data = Buffer.from(req.data ?? []).toString('utf8')
  const projected = await state.store.findProjectedByTlId(state.sid, req.msgId, conversationId)
  const systemPeer = projected && await state.systemPeers?.resolve(state.session, conversationId)
  if (systemPeer) {
    if (projected.source.content.inlineKeyboard && !findCallbackButton(projected.source, data)) throw new RpcError(400, 'DATA_INVALID')
    try {
      const answer = await systemPeer.provider.callback?.(state.session, systemPeer.peer, { message: projected.source, data }, state.systemPeers!)
      if (answer) return callbackAnswer(answer)
    } catch (error) {
      if (error instanceof SystemPeerCallbackError) {
        const message = isRequestInboxConversation(systemPeer.peer.conversation) ? REQUEST_RESOLVE_ERROR_MESSAGES[error.code] : undefined
        if (message) return callbackAnswer({ alert: true, message })
        throw new RpcError(400, error.code)
      }
      throw error
    }
  }
  if (!state.platform.clickInlineButton) throw new RpcError(400, 'BOT_RESPONSE_TIMEOUT')
  const remembered = state.index.tlToMessage.get(req.msgId)
  const peerProj = remembered && state.belongsToDisplayPeer(remembered.peerId, conversationId)
    ? undefined
    : projected ?? await state.findPeerProjection(conversationId, req.msgId)
  const target: MessageRef | undefined = peerProj
    ? { peerId: peerProj.source.conversationId, platformMessageId: peerProj.source.id, ordinal: 0, nativeSequence: messageNativeSequence(peerProj.source)?.toString() }
    : remembered
  if (!target || !state.belongsToDisplayPeer(target.peerId, conversationId)) throw new RpcError(400, 'MESSAGE_ID_INVALID')
  const message = await state.platform.getMessage?.(state.session, { id: target.peerId }, target.platformMessageId) ?? peerProj?.source
  const button = findCallbackButton(message, data)
  if (!button || button.type !== 'callback') throw new RpcError(400, 'DATA_INVALID')
  const answer = await state.platform.clickInlineButton(state.session, { conversationId: target.peerId, messageId: target.platformMessageId, nativeSequence: target.nativeSequence }, button)
  if (answer.refresh && message) {
    await state.options.onLocalEvent?.(state.session, {
      type: 'message-edit', eventId: `inline-keyboard-refresh:${encodeURIComponent(conversationId)}:${encodeURIComponent(message.id)}`,
      conversation: state.conversation(message.conversationId), message: { ...message, content: { ...message.content, inlineKeyboard: undefined } },
    })
  }
  return callbackAnswer(answer)
}

export async function deleteMessages(
  state: RpcState, req: tl.messages.RawDeleteMessagesRequest | tl.channels.RawDeleteMessagesRequest, channel?: tl.TypeInputChannel,
): Promise<tl.messages.RawAffectedMessages> {
  const emptyResult = async (): Promise<tl.messages.RawAffectedMessages> => ({
    _: 'messages.affectedMessages', ptsCount: 0,
    pts: (channel && 'channelId' in channel ? await state.store.getChannelUpdateState(state.sid, channel.channelId) : await state.store.getUpdateState(state.sid)).pts,
  })
  if (!req.id.length) return emptyResult()
  await state.hydratePeers(true)
  const expectedConv = channel ? state.resolveChannel(channel).id : undefined
  const grouped = new Map<string, Array<{ source: IMMessage<any>, targetId: string }>>()
  for (const tlId of req.id) {
    const projected = await state.store.findProjectedByTlId(state.sid, tlId, expectedConv, expectedConv ? undefined : 'direct')
    if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
    const ordinal = projected.parts.find((p) => p.tlMessageId === tlId)?.ordinal ?? 0
    pushTo(grouped, projected.source.conversationId, { source: projected.source, targetId: projected.source.sourceIds?.[ordinal] ?? projected.source.id })
  }
  const actions = actionsFor(state)
  const policy = state.platform.capabilities.messageActions?.delete
  const affected = new Set<number>()
  for (const [cid, targets] of grouped) {
    state.assertWritableConversation(cid)
    const conv = state.conversation(cid)
    const now = unixNow()
    // 系统灰条可能与正文共用序号，仅在本地移除以免向上游误撤回正文。
    const notices = targets.filter((t) => isServiceMessage(t.source))
    const messages = targets.filter((t) => !isServiceMessage(t.source))
    const canDeleteAny = messages.length ? await hasSelfMemberPermission(state, cid, 'deleteAnyMessage') : false
    const allowed = messages.every(({ source }) => {
      const own = source.outgoing || source.senderId === state.session.userId
      const rule = own || !canDeleteAny ? (own ? policy?.own : policy?.others) : { supported: policy?.others?.supported ?? false }
      return messageRuleAllows(rule, source.timestamp, now)
    })
    if (!allowed) throw new RpcError(400, 'MESSAGE_DELETE_FORBIDDEN')
    if (messages.length) {
      try { await actions.delete(conv, [...new Set(messages.map((t) => t.targetId))], req._ === 'channels.deleteMessages' || !!req.revoke) }
      catch (error) { throwMessageAction(error, 'MESSAGE_DELETE_FORBIDDEN') }
      for (const id of (await state.store.deleteMessages(state.session, conv, [...new Set(messages.map((t) => t.source.id))])).tlMessageIds) affected.add(id)
    }
    if (notices.length) {
      const messageIds = [...new Set(notices.map((t) => t.source.id))]
      const published = await state.options.onLocalEvent?.(state.session, {
        type: 'message-delete', eventId: `relay-notice-delete:${cid}:${messageIds.join(',')}:${Date.now()}`, conversation: conv, messageIds, timestamp: now,
      }, state.localDelivery())
      const publishedIds = deletedIdsFromPayload(published)
      const ids = publishedIds.length ? publishedIds : state.options.onLocalEvent ? [] : (await state.store.deleteMessages(state.session, conv, messageIds)).tlMessageIds
      for (const id of ids) affected.add(id)
    }
  }
  if (!affected.size) return emptyResult()
  return { _: 'messages.affectedMessages', pts: await state.reservePts(affected.size, unixNow(), expectedConv ? state.conversation(expectedConv) : undefined), ptsCount: affected.size }
}

export async function editMessage(state: RpcState, req: tl.messages.RawEditMessageRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
  if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  if (req.media || (req.message === undefined && !req.richMessage)) throw new RpcError(400, 'MESSAGE_EDIT_UNSUPPORTED')
  if (!req.richMessage && !req.message!.length) throw new RpcError(400, 'MESSAGE_EMPTY')
  if (!req.richMessage && Array.from(req.message!).length > state.platform.capabilities.send.maxTextLength) throw new RpcError(400, 'MESSAGE_TOO_LONG')
  await state.hydratePeers()
  const cid = state.resolvePeer(req.peer)
  state.assertWritableConversation(cid)
  const projected = await state.store.findProjectedByTlId(state.sid, req.id, cid)
  if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
  const editPolicy = state.platform.capabilities.messageActions?.edit
  if (editPolicy?.maxAgeSeconds !== undefined && unixNow() - projected.source.timestamp > editPolicy.maxAgeSeconds
    && !await hasSelfMemberPermission(state, cid, 'editAnyMessage')) throw new RpcError(400, 'MESSAGE_EDIT_TIME_EXPIRED')
  const ordinal = projected.parts.find((p) => p.tlMessageId === req.id)?.ordinal ?? 0
  const replySeq = messageReplyNativeSequence(projected.source)
  const editUploads: UploadedFile[] = []
  let content: IMMessageInput
  if (req.richMessage) {
    if ((projected.source.sourceIds?.length ?? 1) > 1) throw new RpcError(400, 'MESSAGE_EDIT_UNSUPPORTED')
    const rich = await richMessageContent(state, req.richMessage, editUploads, req.message, req.entities)
    if (!rich) throw new RpcError(400, 'MESSAGE_EMPTY')
    assertSendableContent(state, rich)
    assertSendableMedia(state, rich.parts.flatMap((p) => p.type === 'media' ? [p.media] : []), [], rich.parts.some((p) => p.type === 'text' && p.text.length > 0))
    content = rich
  } else {
    await hydrateMentionUsernames(state, req.message!, req.entities)
    content = { parts: [state.inputTextPart(req.message!, req.entities)] }
  }
  content = { ...content, ...(projected.source.replyToId !== undefined ? { replyToId: projected.source.replyToId } : {}), ...(replySeq !== undefined ? { replyToNativeSequence: String(replySeq) } : {}) }
  let edited: MessageEditResult
  try {
    edited = await actionsFor(state).edit({ conversationId: cid, messageId: projected.source.id, targetId: projected.source.sourceIds?.[ordinal] ?? projected.source.id }, content)
  } catch (error) { throwMessageAction(error, 'MESSAGE_EDIT_FORBIDDEN') }
  await Promise.all(editUploads.map((u) => state.uploads?.complete(u)))
  const conv = state.conversation(cid)
  const source: IMMessage<any> = {
    ...edited!.message, conversationId: cid,
    ...(edited!.replacedMessageId ? { outgoing: true } : { senderId: projected.source.senderId, outgoing: projected.source.outgoing }),
    ...(edited!.message.replyToId === undefined && projected.source.replyToId !== undefined ? { replyToId: projected.source.replyToId } : {}),
  }
  const now = source.timestamp || unixNow()
  if (edited!.replacedMessageId && state.options.onLocalEvent) {
    const delivery = state.localDelivery(excludeConnection)
    const deleted = await state.options.onLocalEvent(state.session, {
      type: 'message-delete', eventId: `local-edit-replace:${edited!.replacedMessageId}:${source.id}`, conversation: conv, messageIds: [edited!.replacedMessageId], timestamp: now,
    }, delivery)
    const replacement = await state.options.onLocalEvent(state.session, { type: 'message', conversation: conv, message: source }, delivery)
    const payloads = [deleted, replacement].filter((p): p is tl.RawUpdates => Boolean(p && p._ === 'updates'))
    if (payloads.length === 1) return payloads[0]!
    if (payloads.length > 1) {
      return {
        _: 'updatesCombined', updates: payloads.flatMap((p) => p.updates),
        users: uniqueById(payloads.flatMap((p) => p.users) as tl.RawUser[]), chats: uniqueById(payloads.flatMap((p) => p.chats)),
        date: payloads.at(-1)!.date, seqStart: payloads[0]!.seq, seq: payloads.at(-1)!.seq,
      }
    }
    return state.updates(conv, [], now)
  }
  const isChannel = state.isTelegramChannel(conv)
  const updates: tl.TypeUpdate[] = []
  let ptsCount = 0
  if (edited!.replacedMessageId) {
    const deleted = await state.store.deleteMessages(state.session, conv, [edited!.replacedMessageId])
    ptsCount += deleted.tlMessageIds.length
    updates.push({
      _: isChannel ? 'updateDeleteChannelMessages' : 'updateDeleteMessages',
      ...(isChannel ? { channelId: state.peerId(cid) } : {}), messages: deleted.tlMessageIds, pts: 0, ptsCount: deleted.tlMessageIds.length,
    } as tl.TypeUpdate)
  }
  const persisted = await state.store.ingest(state.session, conv, source)
  ptsCount += edited!.replacedMessageId ? persisted.projection.length : 1
  let pts = await state.reservePts(ptsCount, now, conv) - ptsCount
  for (const u of updates) if (u._ === 'updateDeleteMessages' || u._ === 'updateDeleteChannelMessages') u.pts = pts += u.ptsCount
  const idsToEmit = edited!.replacedMessageId ? persisted.projection.map((p) => p.tlMessageId) : [req.id]
  for (const tlId of idsToEmit) {
    updates.push(newMessageUpdate(isChannel, await state.projectMessage(await state.projectedItem(tlId, cid)), ++pts, !edited!.replacedMessageId))
  }
  return state.updates(conv, updates, now)
}

export async function forwardMessages(state: RpcState, req: tl.messages.RawForwardMessagesRequest, excludeConnection?: ServerConnection): Promise<tl.TypeUpdates> {
  if (req.scheduleDate !== undefined) throw new RpcError(400, 'SCHEDULED_MESSAGES_UNAVAILABLE')
  if (req.id.length !== req.randomId.length) throw new RpcError(400, 'RANDOM_ID_INVALID')
  if (!req.randomId.length) return forwardMessagesNow(state, req, excludeConnection)
  const key = state.randomIdKey(req.randomId.map((id) => id.toString()).join(':'))
  return recentPromise(state.forwardedByRandomId, key, () => forwardMessagesNow(state, req, excludeConnection, key))
}

async function publishForwardedMessages(
  state: RpcState, toId: string, forwarded: readonly IMMessage<any>[], randomIds: readonly Long[], excludeConnection?: ServerConnection,
): Promise<tl.TypeUpdates> {
  const payloads: tl.RawUpdates[] = []
  const unIngested: IMMessage[] = []
  await state.withSendEchoes(forwarded, async () => {
    for (const output of forwarded) {
      const source: IMMessage<any> = { ...output, conversationId: toId, outgoing: true }
      const published = await state.publishLocalMessage(toId, source, excludeConnection)
      if (published) payloads.push(published)
      else unIngested.push(source)
    }
  })
  if (unIngested.length) payloads.push(await state.ingestPartsToUpdates(toId, unIngested, { date: unixNow() }))
  return state.confirmForwardRandomIds(payloads.length ? mergeForwardUpdates(payloads) : state.updates(state.conversation(toId), [], unixNow()), randomIds)
}

async function finalizeSystemForward(
  state: RpcState, dispatched: DispatchedSendResult, randomIds: readonly Long[], excludeConnection?: ServerConnection,
): Promise<tl.TypeUpdates> {
  const { peerId, source, input, systemPeer } = dispatched
  const published = await state.withSendEchoes([source], () => state.publishLocalMessage(peerId, source, excludeConnection))
  if (systemPeer && !dispatched.systemPeerReceived) {
    await systemPeer.provider.receive?.(state.session, systemPeer.peer, source, state.systemPeers!, input)
    dispatched.systemPeerReceived = true
  }
  if (published) return state.confirmForwardRandomIds(published, randomIds)
  if (systemPeer && !state.index.conversations.has(peerId)) state.index.conversations.set(peerId, systemPeer.peer.conversation)
  return state.confirmForwardRandomIds(await state.ingestPartsToUpdates(peerId, [source], { date: source.timestamp }), randomIds)
}

async function forwardMessagesNow(state: RpcState, req: tl.messages.RawForwardMessagesRequest, excludeConnection?: ServerConnection, dispatchKey?: string): Promise<tl.TypeUpdates> {
  await state.hydratePeers()
  if (dispatchKey) {
    const existing = state.index.dispatchedForwards.get(dispatchKey)
    if (existing) return publishForwardedMessages(state, existing.toId, existing.forwarded, req.randomId, excludeConnection)
    const existingSystem = state.index.dispatchedSends.get(`fwd-sys:${dispatchKey}`)
    if (existingSystem) return finalizeSystemForward(state, existingSystem, req.randomId, excludeConnection)
  }
  const toId = state.resolveMessageTarget(req.toPeer, req.replyTo)
  state.assertWritableConversation(toId)
  // 合成 peer（合并转发的聊天记录就是其中一种）的消息没有落库，`resolvePeer`
  // 认不出来。先问投影它的插件要存档内容，拿到就按复制语义转发。
  const virtual = req.fromPeer._ === 'inputPeerEmpty'
    ? undefined
    : await state.options.virtualForward?.resolve(req.fromPeer, req.id)
  let fromId = req.fromPeer._ === 'inputPeerEmpty'
    ? undefined
    : virtual ? virtual.conversation.id : state.resolvePeer(req.fromPeer)
  const selected: Array<{ projected: ProjectedMessage, part: TlMessagePartRow }> = []
  if (virtual) {
    if (!virtual.messages.length) throw new RpcError(400, 'MSG_ID_INVALID')
  } else {
    for (const tlId of req.id) {
      const projected = await state.store.findProjectedByTlId(state.sid, tlId, fromId, fromId === undefined ? 'direct' : undefined)
      if (!projected) throw new RpcError(400, 'MSG_ID_INVALID')
      if (fromId === undefined) fromId = projected.source.conversationId
      else if (projected.source.conversationId !== fromId) throw new RpcError(400, 'MSG_ID_INVALID')
      const part = projected.parts.find((c) => c.tlMessageId === tlId)
      if (!part) throw new RpcError(400, 'MSG_ID_INVALID')
      selected.push({ projected, part })
    }
  }
  if (!fromId) throw new RpcError(400, 'MSG_ID_INVALID')
  const systemPeer = await state.systemPeers?.resolve(state.session, toId)
  if (systemPeer) {
    const input = virtual
      ? virtualForwardInput(state, virtual, Boolean(req.dropMediaCaptions))
      : systemPeerForwardInput(state, selected, Boolean(req.dropMediaCaptions))
    return forwardToSystemPeer(state, systemPeer, input, req.randomId, excludeConnection, dispatchKey)
  }
  // 合成 peer 没有平台消息可以原生转发，永远走复制。
  const { sourceIds, sourceMessages, requiresCopy } = virtual
    ? {
        sourceIds: virtual.messages.map((message) => message.sourceId),
        sourceMessages: virtual.messages.map((message) => message.source),
        requiresCopy: true,
      }
    : buildForwardTargets(selected, Boolean(req.dropMediaCaptions))
  let forwarded: IMMessage<any>[]
  try {
    forwarded = await actionsFor(state).forward({ id: fromId }, sourceIds, { id: toId }, { dropAuthor: requiresCopy ? true : req.dropAuthor, sourceMessages })
  } catch (error) { throwMessageAction(error, 'MESSAGE_FORWARD_FORBIDDEN') }
  if (dispatchKey) state.index.dispatchedForwards.set(dispatchKey, { toId, forwarded: forwarded! })
  return publishForwardedMessages(state, toId, forwarded!, req.randomId, excludeConnection)
}

function systemPeerForwardInput(
  state: RpcState,
  selected: readonly { projected: ProjectedMessage, part: TlMessagePartRow }[],
  dropMediaCaptions: boolean,
): IMMessageInput {
  const parts: IMMessageInput['parts'] = []
  const textSources = new Set<string>()
  const seenMedia = new Set<number>()
  for (const { projected, part } of selected) {
    if (part.ordinal === 0 && !textSources.has(projected.source.id) && !(dropMediaCaptions && projected.media.length > 0)) {
      textSources.add(projected.source.id)
      parts.push(...projected.source.content.parts.filter((i) => i.type === 'text'))
    }
    if (part.mediaId === null || seenMedia.has(part.mediaId)) continue
    seenMedia.add(part.mediaId)
    const stored = projected.media.find((m) => m.id === part.mediaId)
    const sourcePart = stored && projected.source.content.parts[stored.partIndex]
    if (!stored || sourcePart?.type !== 'media') throw new RpcError(400, 'MEDIA_INVALID')
    parts.push({ type: 'media', media: mediaInputFromOrigin(state, sourcePart.media) })
  }
  return { parts }
}

/**
 * 合成 peer 的内容按复制语义变成一条发送内容。贴纸、卡片这类合成 peer 才有
 * 原样重发能力的部件留给适配器的复制转发去处理，这里只覆盖文本与媒体。
 */
function virtualForwardInput(
  state: RpcState,
  content: VirtualForwardContent,
  dropMediaCaptions: boolean,
): IMMessageInput {
  const parts: IMMessageInput['parts'] = []
  for (const { source } of content.messages) {
    const media = source.content.parts.filter((part) => part.type === 'media')
    if (!(dropMediaCaptions && media.length)) {
      for (const part of source.content.parts) {
        // 卡片与嵌套转发只有一句可读的标题，复制成文本比丢掉更接近原意。
        if (part.type === 'card' || part.type === 'message-bundle') {
          const text = messagePartText(part)
          if (text) parts.push({ type: 'text', text })
          continue
        }
        if (part.type === 'text') parts.push({ ...part })
      }
    }
    for (const part of media) {
      if (part.type !== 'media') continue
      parts.push({ type: 'media', media: mediaInputFromOrigin(state, part.media) })
    }
  }
  if (!parts.length) throw new RpcError(400, 'MESSAGE_FORWARD_FORBIDDEN')
  return { parts }
}

async function forwardToSystemPeer(
  state: RpcState, resolution: SystemPeerResolution, input: IMMessageInput,
  randomIds: Long[], excludeConnection?: ServerConnection, dispatchKey?: string,
): Promise<tl.TypeUpdates> {
  const peerId = resolution.peer.id
  const source: IMMessage = { ...state.systemPeers!.makeOutgoing(state.session, resolution, input), conversationId: peerId, outgoing: true }
  const dispatched: DispatchedSendResult = { peerId, source, input, systemPeer: resolution, uploads: [] }
  if (dispatchKey) state.index.dispatchedSends.set(`fwd-sys:${dispatchKey}`, dispatched)
  return finalizeSystemForward(state, dispatched, randomIds, excludeConnection)
}

export async function transcribeAudio(state: RpcState, req: tl.messages.RawTranscribeAudioRequest, transcribe?: SpeechTranscriber): Promise<tl.messages.RawTranscribedAudio> {
  const cid = state.resolveMessageTarget(req.peer)
  const projected = await state.store.findProjectedByTlId(state.sid, req.msgId, cid)
  if (!projected) throw new RpcError(400, 'MESSAGE_ID_INVALID')
  const part = projected.source.content.parts.find((i) => i.type === 'media' && i.media.voice)
  if (!part || part.type !== 'media') throw new RpcError(400, 'VOICE_TRANSCRIPTION_FAILED')
  const existing = part.media.transcript?.trim()
  const result = existing ? { text: existing }
    : await (transcribe ?? state.options.transcribeSpeech)?.({ platform: state.platform, session: state.session, conversation: state.conversation(cid), message: projected.source, media: part.media })
  const text = result?.text.trim()
  if (!text) throw new RpcError(400, 'VOICE_TRANSCRIPTION_FAILED')
  return { _: 'messages.transcribedAudio', pending: false, transcriptionId: Long.fromNumber(req.msgId), text }
}

export async function getReactionStickerSet(state: RpcState, req: tl.messages.RawGetStickerSetRequest): Promise<tl.messages.TypeStickerSet | undefined> {
  const kind = req.stickerset._ === 'inputStickerSetAnimatedEmoji' ? 'emoji'
    : req.stickerset._ === 'inputStickerSetAnimatedEmojiAnimations' ? 'emoji_animations'
    : req.stickerset._ === 'inputStickerSetEmojiGenericAnimations' ? 'emoji_generic' : undefined
  return kind ? state.options.resources?.stickerSet(kind) : state.reactions?.getStickerSet(req)
}

export async function sendReaction(state: RpcState, req: tl.messages.RawSendReactionRequest): Promise<tl.TypeUpdates> {
  if (!state.platform.capabilities.reactions?.write || !state.platform.setMessageReactions) throw new RpcError(400, 'REACTION_INVALID')
  await state.hydratePeers()
  const peerId = state.resolvePeer(req.peer)
  state.assertWritableConversation(peerId)
  const projected = await requireVisibleMessage(state, peerId, req.msgId)
  const target = reactionTarget(peerId, projected)
  const context = await state.platform.getAvailableReactions?.(state.session, target) ?? projected.source.reactionContext ?? { available: [], reactions: [], maxSelected: 0 }
  const selected = (req.reaction ?? []).map((r) => state.reactions!.resolveInput(peerId, r, context))
  if (selected.length > context.maxSelected) throw new RpcError(400, 'REACTIONS_TOO_MANY')
  const prevSelected = new Set(context.reactions.filter((r) => r.selected).map((r) => r.key))
  const newlySelected = selected.filter((d) => !prevSelected.has(d.key))
  const selectedOrder = new Map<string, number>()
  let nextOrder = 0
  for (const [idx, r] of (projected.source.reactionContext?.reactions.filter((x) => x.selected) ?? []).entries()) {
    const order = r.selectedOrder ?? idx + 1
    selectedOrder.set(r.key, order)
    nextOrder = Math.max(nextOrder, order)
  }
  for (const d of selected) if (!selectedOrder.has(d.key) && prevSelected.has(d.key)) selectedOrder.set(d.key, ++nextOrder)
  for (const d of newlySelected) selectedOrder.set(d.key, ++nextOrder)
  let updated: IMReactionContext
  try {
    const raw = await state.platform.setMessageReactions(state.session, target, selected.map((i) => i.key))
    updated = { ...raw, reactions: raw.reactions.map((s) => selectedOrder.has(s.key) ? { ...s, selected: true, selectedOrder: selectedOrder.get(s.key) } : { ...s, selectedOrder: undefined }) }
  } catch (error) {
    if (error instanceof IMMessageTargetUnavailableError) throw new RpcError(400, 'REACTION_INVALID')
    throw error
  }
  const conv = state.conversation(peerId)
  const saved = (await state.store.setReactions(state.session, conv, target, updated))!
  // `add_to_recent` 仅在用户从回应面板主动挑选时置位；未置位时只刷新已有记录。
  const recentChanged = await state.reactions!.markUsed(peerId, newlySelected, { append: Boolean(req.addToRecent) })
  const visible = state.options.blockedPeers?.filterMessageReactions(state.sid, saved.message) ?? saved.message
  return state.updates(conv, [
    { _: 'updateMessageReactions', peer: state.conversationPeer(conv), msgId: req.msgId, reactions: state.reactions!.messageReactions(peerId, visible, (id) => state.userId(id)) },
    ...(recentChanged ? [{ _: 'updateRecentReactions' as const }] : []),
  ], unixNow())
}

export async function getMessagesReactions(state: RpcState, req: tl.messages.RawGetMessagesReactionsRequest): Promise<tl.TypeUpdates> {
  const peerId = state.resolvePeer(req.peer)
  const conv = state.conversation(peerId)
  const refreshed = await mapConcurrent(req.id, 4, async (id) => {
    const projected = await state.store.findProjectedByTlId(state.sid, id, peerId)
    if (!projected || await state.messageHidden(projected.source)) return
    let message = projected.source
    if (message.reactionContext?.reactions.some((s) => s.count > 0 || s.selected) && state.platform.getMessageReactions) {
      const target = reactionTarget(peerId, projected)
      const refreshKey = reactionRefreshKey(target)
      if (!state.reactionRefreshCoolingDown(refreshKey)) {
        const context = await tryRefreshReaction(state, refreshKey, 'preview', peerId, message.id, () => state.platform.getMessageReactions!(state.session, target))
        if (context) message = (await state.store.setReactions(state.session, conv, target, context))?.message ?? message
      }
    }
    return { id, message: state.options.blockedPeers?.filterMessageReactions(state.sid, message) ?? message }
  })
  const entries = refreshed.filter((e): e is NonNullable<typeof e> => Boolean(e))
  const actorUsers = await Promise.all([...new Set(entries.flatMap((e) => recentActorIds(e.message)))].map((id) => state.getPeerUser(id)))
  const peer = state.conversationPeer(conv)
  return state.updates(conv, entries.map(({ id, message }): tl.RawUpdateMessageReactions => ({
    _: 'updateMessageReactions', peer, msgId: id, reactions: state.reactions!.messageReactions(peerId, message, (uid) => state.userId(uid)),
  })), unixNow(), uniqueById([...actorUsers, state.makeSelfUser()]))
}

export async function getMessageReactionsList(state: RpcState, req: tl.messages.RawGetMessageReactionsListRequest): Promise<tl.messages.RawMessageReactionsList> {
  const peerId = state.resolvePeer(req.peer)
  const projected = await requireVisibleMessage(state, peerId, req.id)
  const target = reactionTarget(peerId, projected)
  const baseContext = projected.source.reactionContext ?? await state.platform.getAvailableReactions?.(state.session, target)
  const filter = req.reaction && baseContext ? state.reactions!.resolveInput(peerId, req.reaction, baseContext).key : undefined
  const blocked = await state.options.blockedPeers?.ensureLoaded(state.sid)
  const canPageUpstream = Boolean(state.platform.getMessageReactionActors && (state.options.blockedPeers?.mode === 'show' || !blocked?.size))
  const refreshKey = reactionRefreshKey(target)
  const coolingDown = state.reactionRefreshCoolingDown(refreshKey)

  let context: IMReactionContext | undefined
  let actors: Array<{ summary: IMReactionSummary, actor: IMReactionActor }> = []
  let nextOffset: string | undefined
  const useStored = async (refresh: boolean) => {
    const refreshed = refresh && state.platform.getMessageReactions
      ? await tryRefreshReaction(state, refreshKey, 'actor fallback', peerId, projected.source.id, () => state.platform.getMessageReactions!(state.session, target))
      : undefined
    const unfiltered = refreshed
      ? (await state.store.setReactions(state.session, state.conversation(peerId), target, refreshed))?.message.reactionContext
      : projected.source.reactionContext
    context = state.options.blockedPeers?.filterReactionContext(state.sid, unfiltered) ?? unfiltered
    const allActors = (context?.reactions ?? []).flatMap((summary) =>
      summary.key === filter || filter === undefined ? (summary.recentActors ?? []).map((actor) => ({ summary, actor })) : [])
    const offset = !req.offset ? 0 : /^\d+$/.test(req.offset) ? Number(req.offset) : -1
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RpcError(400, 'OFFSET_INVALID')
    actors = allActors.slice(offset, offset + Math.max(0, req.limit))
    nextOffset = offset + actors.length < allActors.length ? String(offset + actors.length) : undefined
  }

  const page = canPageUpstream && !coolingDown
    ? await tryRefreshReaction(state, refreshKey, 'actor page', peerId, projected.source.id, () =>
        state.platform.getMessageReactionActors!(state.session, target, { reactionKey: filter, offset: req.offset || undefined, limit: Math.max(0, req.limit) }))
    : undefined
  if (page) {
    const preserved = new Map((projected.source.reactionContext?.reactions ?? []).map((s) => [s.key, s.recentActors]))
    const pageActors = new Map<string, IMReactionActor[]>()
    for (const item of page.actors) pushTo(pageActors, item.reactionKey, item.actor)
    const firstPage = !req.offset
    const completeFirst = firstPage && !page.nextOffset
    await state.store.setReactions(state.session, state.conversation(peerId), target, {
      ...page.context,
      reactions: page.context.reactions.map((s) => ({
        ...s,
        recentActors: firstPage && (filter !== undefined ? s.key === filter : completeFirst || pageActors.has(s.key)) ? pageActors.get(s.key) ?? [] : preserved.get(s.key),
      })),
    })
    context = page.context
    const summaries = new Map(context.reactions.map((s) => [s.key, s]))
    actors = page.actors.flatMap(({ reactionKey, actor }) => { const summary = summaries.get(reactionKey); return summary ? [{ summary, actor }] : [] })
    nextOffset = page.nextOffset
  } else {
    await useStored(!canPageUpstream && !coolingDown)
  }

  const definitions = new Map((context?.available ?? []).map((i) => [i.key, i]))
  const users = await Promise.all([...new Set(actors.map((a) => a.actor.userId))].map((id) => state.getPeerUser(id)))
  return {
    _: 'messages.messageReactionsList',
    count: (context?.reactions ?? []).reduce((n, s) => s.key === filter || filter === undefined ? n + s.count : n, 0),
    reactions: actors.flatMap(({ summary, actor }): tl.RawMessagePeerReaction[] => {
      const def = definitions.get(summary.key)
      return def ? [{
        _: 'messagePeerReaction', peerId: { _: 'peerUser', userId: state.userId(actor.userId) },
        date: actor.timestamp ?? projected.source.timestamp, reaction: state.reactions!.toTlReaction(peerId, def),
        my: actor.userId === state.session.userId || undefined,
      }] : []
    }),
    chats: [], users: uniqueById([...users, state.makeSelfUser()]), nextOffset,
  }
}

async function richMessageContent(
  state: RpcState, input: tl.TypeInputRichMessage, uploads: UploadedFile[], text?: string, entities?: tl.TypeMessageEntity[],
): Promise<IMMessageInput | undefined> {
  await state.hydratePeers()
  await hydrateMentionUsernames(state, text ?? '', entities)
  const conversion = await convertRichMessage(input, async (ref: RichMediaReference): Promise<ResolvedRichMedia | undefined> => {
    const resolved = await resolveSendMedia(state, inputMediaForRef(ref))
    if ('sticker' in resolved) throw new RpcError(400, 'MEDIA_INVALID')
    uploads.push(resolved.upload)
    return { media: resolved.media }
  })
  if (!conversion) return
  return {
    parts: [
      ...(text?.length ? [state.inputTextPart(text, entities)] : []),
      ...conversion.parts.map((p) => p.type === 'text' ? state.inputTextPart(p.text, p.entities) : { type: 'media' as const, media: p.media }),
    ],
  }
}

async function hydrateMentionUsernames(state: RpcState, text: string, entities?: tl.TypeMessageEntity[]): Promise<void> {
  const ranges = [
    ...(entities ?? []).flatMap((e) => e._ === 'messageEntityMention' ? [{ offset: e.offset, length: e.length }] : []),
    ...plainUsernameMentions(text),
  ]
  if (!ranges.length || ranges.some((r) => state.mentionedUserId(text, r.offset, r.length))) return
  const candidates = ranges
    .filter((r) => r.offset >= 0 && r.length > 1 && r.offset + r.length <= text.length && text[r.offset] === '@')
    .flatMap((r) => { const raw = text.slice(r.offset + 1, r.offset + r.length); return [raw, normalizeUsername(raw)] })
  const missing = [...new Set(candidates)].filter((id) => !state.index.storedUsers.has(id))
  if (missing.length) for (const row of await state.store.readUsers(state.pid, missing)) state.registerUser(row)
  if (!ranges.some((r) => state.mentionedUserId(text, r.offset, r.length))) await getContacts(state)
}

function assertSendableContent(state: RpcState, content: IMMessageInput): void {
  const text = content.parts.flatMap((p) => p.type === 'text' ? [p.text] : []).join('\n')
  if (Array.from(text).length > state.platform.capabilities.send.maxTextLength) throw new RpcError(400, 'MESSAGE_TOO_LONG')
}

function assertSendableMedia(state: RpcState, media: readonly IMMediaInput[], stickers: readonly IMStickerSendPlan[], hasText: boolean): void {
  const { send, stickers: stickerCaps } = state.platform.capabilities
  if (media.length > send.maxMedia) throw new RpcError(400, 'MEDIA_TOO_MANY')
  if (media.some((i) => i.kind === 'image') && !send.images) throw new RpcError(400, 'PHOTO_SEND_UNAVAILABLE')
  if (media.some((i) => i.kind === 'file') && !send.files) throw new RpcError(400, 'FILE_SEND_UNAVAILABLE')
  if (hasText && media.length && !send.mixed) throw new RpcError(400, 'MIXED_SEND_UNAVAILABLE')
  if ((stickers.some((i) => i.type === 'native') && !stickerCaps?.native) || (stickers.some((i) => i.type === 'upload') && !stickerCaps?.upload)) {
    throw new RpcError(400, 'STICKER_SEND_UNAVAILABLE')
  }
}

async function sendRichContent(
  state: RpcState, inputPeer: tl.TypeInputPeer, content: IMMessageInput, uploads: UploadedFile[],
  randomIds: Long[], replyTo?: tl.TypeInputReplyTo, excludeConnection?: ServerConnection,
  dispatchKey?: string, stickerRef?: { providerId: string, stickerId: string },
): Promise<tl.TypeUpdates> {
  const startedAt = performance.now()
  const media = content.parts.flatMap((p) => p.type === 'media' ? [p.media] : [])
  const stickers = content.parts.flatMap((p) => p.type === 'sticker' ? [p.sticker] : [])
  const hasText = content.parts.some((p) => p.type === 'text' && p.text.length > 0)
  if (stickers.length > 1) throw new RpcError(400, 'STICKERS_TOO_MUCH')
  assertSendableContent(state, content)
  await state.hydratePeers()
  const hydrateMs = performance.now() - startedAt
  const peerId = state.resolveMessageTarget(inputPeer, replyTo)
  state.assertWritableConversation(peerId)
  const replyAt = performance.now()
  const replyTarget = await state.resolveReplyTarget(peerId, replyTo)
  const replyMs = performance.now() - replyAt
  const systemPeer = await state.systemPeers?.resolve(state.session, peerId)
  if (!systemPeer) assertSendableMedia(state, media, stickers, hasText)
  const resolvedContent: IMMessageInput = { ...content, replyToId: replyTarget?.id, ...(replyTarget?.nativeSequence ? { replyToNativeSequence: replyTarget.nativeSequence } : {}) }
  const platformAt = performance.now()
  const sent = systemPeer
    ? state.systemPeers!.makeOutgoing(state.session, systemPeer, resolvedContent)
    : await sendToPlatform(() => state.platform.sendMessage(state.session, { id: peerId }, resolvedContent, {
        onProgress: (progress) => state.options.onTransferProgress?.(state.session, progress),
      }))
  const platformMs = performance.now() - platformAt
  const source: IMMessage = { ...sent, conversationId: peerId, outgoing: true }
  const topId = replyTopMessageId(replyTo)
  const dispatched: DispatchedSendResult = { peerId, source, input: resolvedContent, topId, systemPeer, uploads, stickerRef }
  if (dispatchKey) state.index.dispatchedSends.set(dispatchKey, dispatched)
  const { updates, publishMs, cleanupMs, fallbackMs } = await finalizeDispatchedSend(state, dispatched, randomIds, excludeConnection)
  state.traceSlowMediaRpc('sendRichContent', {
    hydrateMs, replyMs, platformMs, publishMs, cleanupMs,
    ...(fallbackMs === undefined ? {} : { fallbackMs }), totalMs: performance.now() - startedAt,
  })
  return updates
}

function mergeForwardUpdates(payloads: readonly tl.RawUpdates[]): tl.RawUpdates {
  const users = new Map<string, tl.TypeUser>()
  const chats = new Map<string, tl.TypeChat>()
  for (const p of payloads) {
    for (const u of p.users) users.set(`${u._}:${u.id}`, u)
    for (const c of p.chats) chats.set(`${c._}:${c.id}`, c)
  }
  return { _: 'updates', updates: payloads.flatMap((p) => p.updates), users: [...users.values()], chats: [...chats.values()], date: Math.max(...payloads.map((p) => p.date)), seq: 0 }
}
