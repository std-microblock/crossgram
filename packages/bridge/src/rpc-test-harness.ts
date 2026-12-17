import { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import {
  invokeRpc,
  registerRpcRoute,
  type RpcHandler,
  type RpcResult,
  type ServerRpcContext,
} from '@mtproto-relay/mtproto'

/** Decoded-RPC harness used by bridge protocol tests. */
export interface CordisRpcTestHarness {
  register(method: string, handler: RpcHandler): void
  dispatch(context: ServerRpcContext, request: tl.RpcMethod): Promise<RpcResult>
  dispose(): void
}

export function createCordisRpcTestHarness(): CordisRpcTestHarness {
  const ctx = new Context()
  return {
    register(method, handler) {
      registerRpcRoute(ctx, method, handler)
    },
    dispatch(context, request) {
      return invokeRpc(ctx, context, request)
    },
    dispose() {
      void ctx.fiber.dispose()
    },
  }
}
