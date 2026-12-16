import { Context, type Logger } from 'cordis'
import type { tl } from '@mtcute/core'
import Long from 'long'
import { hasListeners, type CordisServerRpcContext, type ServerRpcContext } from './context.js'
import { unwrapRpcRequest, type Awaitable, type RpcHandler, type RpcResult } from './protocol.js'
import { RpcErrors, isRpcError, toRpcError } from './errors.js'

/** O(1) RPC 方法路由器，同一方法按 LIFO（后注册优先）依次调用并在 Fiber 卸载时自动注销 */
export class RpcRouter {
  readonly routes = new Map<string, RpcHandler[]>()
  readonly warnedNotImplemented = new Set<string>()

  constructor(private readonly _log?: Logger) {}

  register<M extends tl.RpcMethod['_']>(
    ctx: Context,
    method: M,
    handler: (rpc: ServerRpcContext, request: Extract<tl.RpcMethod, { _: M }>) => Awaitable<RpcResult | undefined>,
  ): () => void
  register(ctx: Context, method: string, handler: RpcHandler): () => void
  register(ctx: Context, method: string, handler: RpcHandler): () => void {
    return ctx.effect(() => {
      let handlers = this.routes.get(method)
      if (!handlers) this.routes.set(method, handlers = [])
      handlers.push(handler)
      return () => {
        const index = handlers.indexOf(handler)
        if (index >= 0) handlers.splice(index, 1)
        if (handlers.length === 0 && this.routes.get(method) === handlers) this.routes.delete(method)
      }
    }, `mtproto.register(${method})`)
  }

  async dispatch(
    owner: Context,
    source: ServerRpcContext,
    request: tl.RpcMethod,
    unwrapped = false,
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

    const runRoutes = async (): Promise<RpcResult | undefined> => {
      const handlers = this.routes.get(request._)
      if (!handlers?.length) return undefined
      if (handlers.length === 1) return handlers[0](rpcCtx, request)
      for (const handler of [...handlers].reverse()) {
        const result = await handler(rpcCtx, request)
        if (result !== undefined) return result
      }
    }

    try {
      const result = await (hasListeners(rpcCtx, 'mtproto/rpc')
        ? rpcCtx.events.waterfall(rpcCtx, 'mtproto/rpc', request, runRoutes)
        : runRoutes()) as RpcResult | undefined
      if (result !== undefined) return result
      if (!this.warnedNotImplemented.has(request._)) {
        this.warnedNotImplemented.add(request._)
        ;(this._log ?? owner.logger).warn('rpc method not implemented: %s', request._)
      }
      return toRpcError(RpcErrors.notImplemented(request._))
    } catch (error) {
      if (isRpcError(error)) return toRpcError(error)
      return toRpcError(RpcErrors.internal(error instanceof Error ? error.message : String(error)))
    }
  }
}

/** 解包请求并通过指定路由器在派生上下文中派发一次 RPC 调用 */
export function invokeRpc(
  owner: Context,
  router: RpcRouter,
  source: ServerRpcContext,
  request: tl.RpcMethod,
): Promise<RpcResult> {
  return router.dispatch(owner, source, request)
}
