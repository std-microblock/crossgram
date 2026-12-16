import type { tl } from '@mtcute/core'
import { RpcError } from '@mtproto-relay/mtproto'
import { toBool, type RpcState } from './state.js'

export interface GetFeaturesRequest { peer: tl.TypeInputPeer }
export interface SendPokeRequest { peer: tl.TypeInputPeer, userId: tl.TypeInputUser, count: number }
export interface CrossgramFeatures { poke?: { maxCount: number } }

export async function getFeatures(state: RpcState, req: GetFeaturesRequest): Promise<tl.RawDataJSON> {
  const features: CrossgramFeatures = {}
  const poke = state.platform.capabilities.poke
  if (poke && poke.maxCount > 0 && req.peer) {
    await state.hydratePeers()
    const cid = state.resolvePeer(req.peer)
    if (state.conversation(cid).kind !== 'channel' && !await state.systemPeers?.resolve(state.session, cid)) {
      features.poke = { maxCount: poke.maxCount }
    }
  }
  return { _: 'dataJSON', data: JSON.stringify(features) }
}

export async function sendPoke(state: RpcState, req: SendPokeRequest): Promise<tl.TlObject> {
  const poke = state.platform.capabilities.poke
  if (!poke || poke.maxCount <= 0 || !state.platform.sendPoke) throw new RpcError(400, 'POKE_NOT_SUPPORTED')
  const count = Math.trunc(Number(req.count))
  if (!Number.isInteger(count) || count < 1 || count > poke.maxCount) throw new RpcError(400, 'POKE_COUNT_INVALID')
  await state.hydratePeers()
  const cid = state.resolvePeer(req.peer)
  const conv = state.conversation(cid)
  if (conv.kind === 'channel') throw new RpcError(400, 'POKE_TARGET_INVALID')
  const targetUserId = state.resolveInputUser(req.userId)
  if ((conv.kind === 'direct' && targetUserId !== cid) || await state.systemPeers?.resolve(state.session, cid)) {
    throw new RpcError(400, 'POKE_TARGET_INVALID')
  }
  const notice = await state.platform.sendPoke(state.session, { id: cid }, { userId: targetUserId }, count)
  if (notice) await state.publishLocalMessage(cid, { ...notice, conversationId: cid, outgoing: true })
  return toBool(true)
}
