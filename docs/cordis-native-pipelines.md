# Cordis 管线与生命周期

CrossGram 将连接生命周期、中间件拦截链与资源清理建模在 Cordis `Fiber` 树和 `ctx.effect` 上，不维护全局回调表，连接断开或插件卸载时自动回收关联资源。

## MTProto 生命周期树

```text
Mtproto service fiber
└─ connectionFiber (每个 TCP/WS 连接一个)
   ├─ ctx.mtprotoConnection
   ├─ ctx.mtprotoPacket (仅存在 mtproto/packet 监听器时派生)
   └─ derived Context (每次解码后的 RPC 一个，无独立 Fiber)
      └─ ctx.mtprotoRpc + ServerRpcContext
```

- 关闭底层连接会自动销毁 `connectionFiber` 及其下属所有监听器与资源。
- **RPC 派发（`mtproto/rpc:${method}`）**：单次 RPC 不再创建独立 `Fiber`，也不再维护手写路由表。`ctx.mtproto.register<M extends tl.RpcMethod['_']>(method, handler)`（亦提供字符串重载与 `registerRpcRoute`）直接以 `{ prepend: true }` 订阅按方法名分桶的 Cordis 原生事件 `mtproto/rpc:${method}`，兼顾 `O(1)` 查表、Cordis `Context.filter` 隔离、**LIFO（后注册优先）** `serial` 派发与插件卸载自动注销；外部插件也可直接 `ctx.on('mtproto/rpc:...', ...)` 监听。
- `mtproto/packet`：原始帧处理拦截链（Waterfall），用于追踪、校验或限流。观察者若不拒绝数据包，必须调用 `next()`。
- `mtproto/rpc`：RPC 路由拦截链（Waterfall），在派发 `mtproto/rpc:${method}` 前挂载跨切面策略。
- `mtproto/connection`：连接状态变更事件，参数为 `(connection, 'open' | 'close')`。
- `mtproto/debug` 与 `mtproto/traffic`：协议调试与流量采样观测事件。
- **零监听器跳过**：`mtproto/rpc`、`mtproto/rpc:${method}`、`mtproto/packet`、`mtproto/debug`、`mtproto/traffic` 派发前都会通过 `hasListeners()` 检查；**监听器数为 0 时直接跳过**（不构造事件对象或 `packetCtx`，也不走 waterfall）。例如 `mtproto-debug` 仅在开启捕获（capturing）时挂载 `mtproto/debug` 监听器，暂停时立即移除。

## 平台事件管线

平台事件由 `PlatformSubscriptionManager` 管理，内部通过按 `platformSessionId` 分键的 `KeyedQueue` 实现每会话保序处理（订阅的启动与停止则由按 `platformId` 分键的生命周期 `KeyedQueue` 串行化）：

- 不同会话并发处理，同一会话内部严格按上游顺序串行处理。
- 停止适配器或卸载 Bridge 时，先将订阅标记为已关闭并等待该会话队列中已有事件处理完毕，再调用 `unsubscribe()`。

单条事件的处理流程：

1. **入队**：上游 `subscribe()` 回调或 `ingestLocalEvent()` 将 `IMEvent` 推入对应会话的 `KeyedQueue`。
2. **持久化**：`MessageStore` 事务写入数据库并生成 `CommittedPlatformEvent`（`conversation` 仅更新会话行；`request` 入库并转为系统收件箱消息/编辑事件；开启 `recallAsTombstone` 的非本地 `message-delete` 会标记 `recalled` 并按 `recalledMessageMode` 转为编辑或删除；瞬态 `voice-call` 不落库直接进入下一步）。
3. **发布回调（`onCommit`）**：Bridge 在 `onCommit` 中调用 `UpdateManager.publish()` 将事件投影为 MTProto 更新并推送给客户端（`voice-call` 交由语音模块 `handleEvent()` 处理）。
4. **提交通知**：持久化与发布完成后，调用 `imPlatform.emitCommittedEvent()` 在 `ctx` 上触发 `im-platform/event-committed`。

## 投影与语音管线

- `bridge/message/project`（Waterfall）：由 `MessageProjectionPipeline`（`ctx.messageProjection`）暴露，用于扩展或改写单条消息的 TL 投影（如合并转发等）。
- `bridge/speech/transcribe`（Waterfall）：由会话层直接通过 `ctx.waterfall(ctx, 'bridge/speech/transcribe', input, () => undefined)` 调用，供语音转文字插件或适配器拦截实现。

## 领域事件一览

| 事件名 | 载荷 | 说明 |
|---|---|---|
| `im-platform/change` | `(event: 'register' \| 'unregister', registrationId, platform)` | 平台适配器注册或注销 |
| `im-platform/session` | `(event: 'activate' \| 'deactivate', binding)` | 活跃平台会话绑定或解绑 |
| `im-platform/event-committed` | `(session, event: CommittedPlatformEvent)` | 平台事件持久化并发布完成 |
| `im-sticker/change` | `()` | 贴纸提供方注册/注销、修订号变更或贴纸包安装状态变更 |
| `system-peer/change` | `()` | 系统对端 / 内置 Bot 列表变更 |
| `bot-registry/change` | `(bot: BotIdentity)` | Bot 创建、重置令牌或吊销（由 `telegram-bot-api` 的 `BotRegistry` 发出） |

## 作用域规则

- 进程级状态放在 Cordis `Service`。
- 连接级状态放在对应的长生命周期子 `Fiber`；会话级订阅与保序队列由 `PlatformSubscriptionManager` 的 `KeyedQueue` 管理。
- 单次数据包与 RPC 调用的上下文放在派生 `Context`。
- 所有路由注册、提供方注册与外部资源监听都必须绑定为 `ctx.effect`。
