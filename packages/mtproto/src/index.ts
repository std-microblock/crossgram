/// <reference path="./cordis.d.ts" />
export { Config, Mtproto, authKeyIdHex, normalizeRemoteAddress, default } from './service.js'
export type { MtprotoConfig } from './service.js'

export { bareVector, isBareVector } from './rpc/protocol.js'
export type { Awaitable, RpcHandler, RpcResult, BareBool, BareVector } from './rpc/protocol.js'
export { invokeRpc, registerRpcRoute, rpcMethodEvent, type RpcMethodEvent } from './rpc/router.js'
export type {
  CordisServerRpcContext,
  MtprotoConnectionScope,
  MtprotoClientInfo,
  MtprotoDebugDirection,
  MtprotoDebugEvent,
  MtprotoDebugPhase,
  MtprotoPacketScope,
  MtprotoRpcScope,
  MtprotoTrafficSample,
  ServerRpcContext,
} from './rpc/context.js'
export {
  CURRENT_API_LAYER,
  getApiLayerReaderMap,
  getApiLayerSchemaWriterMap,
  getApiLayerWriterMap,
  resolveApiSchemaLayer,
} from './rpc/api-layer.js'
export { CROSSGRAM_API_SCHEMA } from './rpc/server-reader-map.js'
export { RpcError, RpcErrors, toRpcError, isRpcError } from './rpc/errors.js'

export { ServerConnection, type ServerTransportSocket } from './transport/server-connection.js'
export { AbridgedPacketCodec } from './transport/server-obfuscation.js'
export { MemoryAuthKeyStore, FileAuthKeyStore, type AuthKeyStore, type StoredAuthKey } from './session/auth-key-store.js'
export { ServerSession, type ServerSessionOptions } from './session/server-session.js'
export { generateRsaKeyPair, type ServerRsaKey } from './crypto/rsa-keygen.js'
