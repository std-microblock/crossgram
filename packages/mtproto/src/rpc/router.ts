import { Context, type Logger } from 'cordis'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { hasListeners, type CordisServerRpcContext, type ServerRpcContext } from './context.js'
import { unwrapRpcRequest, type Awaitable, type RpcHandler, type RpcResult } from './protocol.js'
import { RpcErrors, isRpcError, toRpcError } from './errors.js'

const warnedByRoot = new WeakMap<Context, Set<string>>()

export type RpcMethodEvent<M extends string = string> = `mtproto/rpc:${M}`

/** 返回单个 RPC 方法对应的 Cordis 事件名（按方法名分桶实现 O(1) 派发）。 */
export function rpcMethodEvent<M extends string>(method: M): RpcMethodEvent<M> {
  return `mtproto/rpc:${method}`
}

/** 在当前 Cordis Fiber 上注册单个 RPC 方法路由，后注册优先（LIFO），随 Fiber 卸载自动注销。 */
export function registerRpcRoute<M extends tl.RpcMethod['_']>(
  ctx: Context,
  method: M,
  handler: (rpc: ServerRpcContext, request: Extract<tl.RpcMethod, { _: M }>) => Awaitable<RpcResult | undefined>,
): () => boolean
export function registerRpcRoute(ctx: Context, method: string, handler: RpcHandler): () => boolean
export function registerRpcRoute(ctx: Context, method: string, handler: RpcHandler): () => boolean {
  return ctx.on(rpcMethodEvent(method), function (this: CordisServerRpcContext, request: tl.RpcMethod) {
    return handler(this, request)
  }, { prepend: true })
}

/** 解包请求并在派生上下文中依次经由 `mtproto/rpc`（waterfall）与 `mtproto/rpc:${method}`（serial）派发。 */
export async function invokeRpc(
  owner: Context,
  source: ServerRpcContext,
  request: tl.RpcMethod,
  unwrapped = false,
  log?: Logger,
): Promise<RpcResult> {
  if (!unwrapped) request = unwrapRpcRequest(request).request
  const base = Context.is(source) ? source : owner.extend(source)
  const connection = source.connection
  const existingConn = 'mtprotoConnection' in source ? source.mtprotoConnection : undefined
  const existingRpc = 'mtprotoRpc' in source ? source.mtprotoRpc : undefined
  const connectionScope = existingConn ?? {
    id: 'direct-dispatch',
    connection,
    session: undefined as never,
    remoteAddress: connection.remoteAddress,
  }
  const rpcCtx = Context.is(source) && existingConn && existingRpc?.request === request
    ? source as CordisServerRpcContext
    : base.extend({
        mtprotoConnection: connectionScope,
        mtprotoRpc: existingRpc ?? {
          connection: connectionScope,
          request,
          messageId: Long.ZERO,
          receivedAt: Date.now(),
        },
      }) as CordisServerRpcContext

  const event = rpcMethodEvent(request._)
  const runMethod = async (): Promise<RpcResult | undefined> =>
    hasListeners(rpcCtx, event) ? rpcCtx.events.serial(rpcCtx, event, request) : undefined

  try {
    const result = await (hasListeners(rpcCtx, 'mtproto/rpc')
      ? rpcCtx.events.waterfall(rpcCtx, 'mtproto/rpc', request, runMethod)
      : runMethod()) as RpcResult | undefined
    if (result !== undefined) return result
    let warned = warnedByRoot.get(owner.root)
    if (!warned) warnedByRoot.set(owner.root, warned = new Set())
    if (!warned.has(request._)) {
      warned.add(request._)
      ;(log ?? owner.logger).warn('rpc method not implemented: %s', request._)
    }
    return toRpcError(RpcErrors.notImplemented(request._))
  } catch (error) {
    if (isRpcError(error)) return toRpcError(error)
    return toRpcError(RpcErrors.internal(error instanceof Error ? error.message : String(error)))
  }
}
