import type { tl } from '@mtcute/core'
import type { IMConversationRef, IMMessage } from './platform.js'
import type { BridgeSessionState } from './session-service.js'

/** 合成 peer（例如合并转发的聊天记录）里一条可以被复制重发的消息。 */
export interface VirtualForwardMessage {
  /** 来源平台消息 id；原生转发可能用到，复制转发时只作占位。 */
  sourceId: string
  /** 存档内容自身；`copy` 语义的适配器按它重发。 */
  source: IMMessage<any>
}

/** 一次合成 peer 转发请求解析出的内容。 */
export interface VirtualForwardContent {
  /** 存档内容所属的平台会话；`copy` 语义的适配器只把它当来源标识。 */
  conversation: IMConversationRef
  /** 按请求顺序给出的内容，同一条消息的多个相册分片已经合并。 */
  messages: readonly VirtualForwardMessage[]
}

/**
 * 扩展点：relay 会投影一些不存在于平台存储里的 peer（合并转发的聊天记录就是
 * 其中之一），这些 peer 的消息没有落库，普通转发只能报 `PEER_ID_INVALID`。
 * 拥有这类 peer 的插件注册一个来源，就能让自己的消息按复制语义转发出去。
 */
export interface VirtualForwardSource {
  /** 不是本插件的 peer 时返回 `undefined`，由 bridge 走默认实现。 */
  resolve(
    state: BridgeSessionState,
    fromPeer: tl.TypeInputPeer,
    messageIds: readonly number[],
  ): Promise<VirtualForwardContent | undefined>
}

/** bridge 侧的解析入口：`bridge` 已经把它绑到了当前会话上。 */
export interface VirtualForwardResolver {
  resolve(
    fromPeer: tl.TypeInputPeer,
    messageIds: readonly number[],
  ): Promise<VirtualForwardContent | undefined>
}

/** 合成 peer 转发来源的注册表；bridge 与插件共用同一个实例。 */
export class VirtualForwardSources {
  private readonly _sources = new Set<VirtualForwardSource>()

  register(source: VirtualForwardSource): () => void {
    this._sources.add(source)
    return () => {
      this._sources.delete(source)
    }
  }

  async resolve(
    state: BridgeSessionState,
    fromPeer: tl.TypeInputPeer,
    messageIds: readonly number[],
  ): Promise<VirtualForwardContent | undefined> {
    for (const source of this._sources) {
      const content = await source.resolve(state, fromPeer, messageIds)
      if (content) return content
    }
    return undefined
  }
}
