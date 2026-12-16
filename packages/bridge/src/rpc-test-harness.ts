import { Context } from 'cordis'
import type { tl } from '@mtcute/core'
import {
  RpcRouter,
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
  const router = new RpcRouter()
  return {
    register(method, handler) {
      router.register(ctx, method, handler)
    },
    dispatch(context, request) {
      return router.dispatch(ctx, context, request)
    },
    dispose() {
      void ctx.fiber.dispose()
    },
  }
}
