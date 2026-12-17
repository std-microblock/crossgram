import type { tl } from '@mtcute/core'
import { RpcError } from '@mtproto-relay/mtproto'
import type { StoredDraft } from '../draft-store.js'
import { makeStagedMessageMedia } from '../projection/tl-media.js'
import { convertRichMessage, mediaBlockId, type ResolvedRichMedia, type RichMediaReference } from '../projection/tl-rich.js'
import { unixNow } from '../util/async.js'
import { formatError } from '../util/json.js'
import { ensureTopics } from './history.js'
import { inputMediaForRef, resolveSendMedia } from './media.js'
import { toBool, type RpcState } from './state.js'

export async function saveDraft(state: RpcState, req: tl.messages.RawSaveDraftRequest): Promise<tl.TlObject> {
  const drafts = state.options.drafts
  if (!drafts) throw new RpcError(500, 'DRAFT_STORE_UNAVAILABLE')
  await state.hydratePeers()
  const { conversationId, topMsgId } = await resolveDraftScope(state, req.peer, req.replyTo)
  state.assertWritableConversation(conversationId)
  const date = unixNow()
  if (hasDraftContent(req)) {
    let message = req.message, entities = req.entities, richMessage: tl.RawRichMessage | undefined
    if (req.richMessage) {
      const c = await convertRichMessage(req.richMessage, (ref) => resolveDraftMedia(state, ref))
      richMessage = { _: 'richMessage', blocks: c?.blocks ?? [], photos: c?.photos ?? [], documents: c?.documents ?? [] }
      message = c?.text ?? ''
      entities = undefined
    }
    const draft: tl.RawDraftMessage = {
      _: 'draftMessage', noWebpage: req.noWebpage, invertMedia: req.invertMedia, replyTo: req.replyTo,
      message, entities, media: richMessage ? undefined : req.media, richMessage, date, effect: req.effect, suggestedPost: req.suggestedPost,
    }
    await drafts.save(state.sid, conversationId, topMsgId, draft)
    await publishDraft(state, conversationId, topMsgId, servableDraft(state, draft))
    const isRich = Boolean(richMessage || req.media || req.suggestedPost || (req.effect && !req.effect.isZero()))
    if (topMsgId === 0 && !isRich && state.sync) {
      const replyTarget = req.replyTo?._ === 'inputReplyToMessage' && req.replyTo.replyToMsgId > 0
        ? await state.resolveReplyTarget(conversationId, req.replyTo)
        : undefined
      state.sync.onLocalDraftUpdated(state.session, state.conversation(conversationId), {
        text: message,
        ...(replyTarget ? { replyToId: replyTarget.id, replyToNativeSequence: replyTarget.nativeSequence } : {}),
        date,
      })
    }
  } else {
    await drafts.remove(state.sid, conversationId, topMsgId)
    await publishDraft(state, conversationId, topMsgId, { _: 'draftMessageEmpty', date })
    if (topMsgId === 0) state.sync?.onLocalDraftUpdated(state.session, state.conversation(conversationId), null)
  }
  return toBool(true)
}

export async function getAllDrafts(state: RpcState): Promise<tl.TypeUpdates> {
  const drafts = await state.options.drafts?.list(state.sid) ?? []
  const s = await state.store.getUpdateState(state.sid)
  return {
    _: 'updates', users: [], chats: [], date: s.date ?? unixNow(), seq: s.seq,
    updates: drafts.map((stored) => makeDraftUpdate(state, { ...stored, draft: servableDraft(state, stored.draft as tl.RawDraftMessage) })),
  }
}

export async function mainDrafts(state: RpcState): Promise<Map<string, StoredDraft>> {
  const drafts = await state.options.drafts?.list(state.sid) ?? []
  return new Map(drafts.filter((d) => d.topMsgId === 0).map((d) => [d.conversationId, { ...d, draft: servableDraft(state, d.draft as tl.RawDraftMessage) }]))
}

export async function resolveDraftScope(state: RpcState, peer: tl.TypeInputPeer, replyTo?: tl.TypeInputReplyTo): Promise<{ conversationId: string, topMsgId: number }> {
  const parentId = state.resolvePeer(peer)
  if (replyTo?._ !== 'inputReplyToMessage') return { conversationId: parentId, topMsgId: 0 }
  if (replyTo.topMsgId !== undefined && !state.index.topicToConversation.has(replyTo.topMsgId) && state.conversation(parentId).kind === 'channel') {
    await ensureTopics(state, parentId)
  }
  const topMsgId = replyTo.topMsgId ?? (state.index.topicToConversation.has(replyTo.replyToMsgId) ? replyTo.replyToMsgId : 0)
  const childId = topMsgId ? state.index.topicToConversation.get(topMsgId) : undefined
  return childId && state.conversation(childId).parentId === parentId ? { conversationId: childId, topMsgId } : { conversationId: parentId, topMsgId: 0 }
}

/** 发送前快照草稿；发送完成后仅当草稿未被用户继续改写时才删除，避免覆盖新输入。 */
export async function draftBeforeSend(state: RpcState, peer: tl.TypeInputPeer, replyTo?: tl.TypeInputReplyTo): Promise<StoredDraft | undefined> {
  if (!state.options.drafts) return
  try {
    await state.hydratePeers()
    const scope = await resolveDraftScope(state, peer, replyTo)
    return await state.options.drafts.get(state.sid, scope.conversationId, scope.topMsgId)
  } catch (error) {
    state.options.onTrace?.('draft snapshot before send failed: %s', formatError(error))
  }
}

export async function clearDraftAfterSend(state: RpcState, peer: tl.TypeInputPeer, replyTo: tl.TypeInputReplyTo | undefined, sentDraft: StoredDraft | undefined): Promise<void> {
  if (!state.options.drafts || !sentDraft) return
  try {
    const scope = await resolveDraftScope(state, peer, replyTo)
    const current = await state.options.drafts.get(state.sid, scope.conversationId, scope.topMsgId)
    if (current && current.draft.date === sentDraft.draft.date && current.draft.message === sentDraft.draft.message) {
      await state.options.drafts.remove(state.sid, scope.conversationId, scope.topMsgId)
      await publishDraft(state, scope.conversationId, scope.topMsgId, { _: 'draftMessageEmpty', date: unixNow() })
      if (scope.topMsgId === 0) {
        state.sync?.onLocalDraftUpdated(state.session, state.conversation(scope.conversationId), null, true)
      }
    }
  } catch (error) {
    state.options.onTrace?.('draft clear after send failed: %s', formatError(error))
  }
}

export function servableDraft(state: RpcState, draft: tl.RawDraftMessage): tl.RawDraftMessage {
  const rich = draft.richMessage
  if (!rich || (!rich.photos.length && !rich.documents.length)) return draft
  const servable = new Set<string>()
  for (const media of [...rich.photos, ...rich.documents]) if (state.uploads?.getStaged(state.sid, media.id.toString())) servable.add(media.id.toString())
  if (servable.size === rich.photos.length + rich.documents.length) return draft
  return {
    ...draft,
    richMessage: {
      ...rich,
      photos: rich.photos.filter((p) => servable.has(p.id.toString())),
      documents: rich.documents.filter((d) => servable.has(d.id.toString())),
      blocks: rich.blocks.filter((b) => { const id = mediaBlockId(b); return id === undefined || servable.has(id) }),
    },
  }
}

async function resolveDraftMedia(state: RpcState, reference: RichMediaReference): Promise<ResolvedRichMedia | undefined> {
  if (!reference.input || !state.uploads) return
  const resolved = await resolveSendMedia(state, inputMediaForRef(reference)).catch(() => undefined)
  if (!resolved || 'sticker' in resolved) return
  const staged = state.uploads.getStaged(state.sid, String(resolved.upload.fileId))
  if (!staged) return
  const media = makeStagedMessageMedia(staged, state.dcId)
  return {
    media: staged.media,
    ...(media._ === 'messageMediaPhoto' && media.photo._ === 'photo' ? { rawPhoto: media.photo } : {}),
    ...(media._ === 'messageMediaDocument' && media.document._ === 'document' ? { rawDocument: media.document } : {}),
  }
}

function makeDraftUpdate(state: RpcState, stored: { conversationId: string, topMsgId: number, draft: tl.TypeDraftMessage }): tl.RawUpdateDraftMessage {
  const conv = state.conversation(stored.conversationId)
  return { _: 'updateDraftMessage', peer: state.conversationPeer(stored.topMsgId ? state.parentConv(conv) : conv), topMsgId: stored.topMsgId || undefined, draft: stored.draft }
}

const publishDraft = (state: RpcState, conversationId: string, topMsgId: number, draft: tl.TypeDraftMessage) =>
  state.options.onDraftUpdate?.(state.session, makeDraftUpdate(state, { conversationId, topMsgId, draft }), state.options.authKeyId)

const hasDraftContent = (req: tl.messages.RawSaveDraftRequest): boolean => Boolean(
  req.message.length || req.media || req.suggestedPost || req.richMessage
  || (req.effect && !req.effect.isZero())
  || req.replyTo?._ === 'inputReplyToStory'
  || (req.replyTo?._ === 'inputReplyToMessage' && req.replyTo.replyToMsgId > 0),
)
