import type { Context } from 'cordis'
import type {} from '@mtproto-relay/bridge'
import type {} from '@mtproto-relay/mtproto'
import { MergedForwardProjection } from './projection.js'
import { routeMergedForwardRpc } from './rpc.js'

export const name = 'merged-forward-viewer'
export const inject = ['mtproto', 'mtprotoBridge']

export { decodeBundleChatId, encodeBundleChatId, type BundleAddress } from './address.js'
export { MergedForwardProjection, type BundleSessionState } from './projection.js'
export {
  collectVirtualMessages, searchTranscript, selectTranscriptPage, snapshotPreview,
  transcriptMessageId, transcriptMessageRank, type VirtualMessageIndex,
} from './transcript.js'

export function apply(ctx: Context): void {
  const projection = new MergedForwardProjection(
    ctx.mtprotoBridge.dcId, (format, ...args) => ctx.logger.warn(format, ...args),
  )
  ctx.on('bridge/message/project', (input, next) => projection.project(input, next))
  ctx.on('mtproto/rpc', async function (request, next) {
    const result = await routeMergedForwardRpc(ctx, projection, this, request)
    if (result !== undefined) return result
    return next()
  }, { prepend: true })
  ctx.on('im-platform/session', (event, binding) => {
    if (event === 'deactivate') projection.releaseSession(binding.session.platformSessionId)
  })
  ctx.effect(() => () => projection.clear(), 'mergedForward.clear')
  ctx.effect(() => ctx.mtprotoBridge.registerForwardSource({
    resolve: (state, fromPeer, messageIds) => projection.forwardContent(state, fromPeer, messageIds),
  }), 'mergedForward.forwardSource')
}
