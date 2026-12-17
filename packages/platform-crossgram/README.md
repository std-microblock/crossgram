# `@mtproto-relay/platform-qqnt`

对接 `qqnt-bridge` 本地服务的 QQ 平台适配器（源码目录 `packages/platform-crossgram`，插件名 `im-platform-qqnt`）。要求 `qqnt-bridge` 协议版本不低于 `36`（`MIN_PROTOCOL_VERSION = 36`），通信细节见 [PROTOCOL.md](./PROTOCOL.md)。

## 服务依赖

`inject` / `cordis.service.required`：`imPlatform`、`imSticker`、`database`、`model`（无可选依赖）。

插件在 `src/models.ts` 中注册两张表：`mtproto_qqnt_event_checkpoint`（事件流断点）与 `mtproto_qqnt_inline_preview`（内联缩略图缓存）。

## 配置

```yaml
- id: qqnt
  name: '@mtproto-relay/platform-qqnt'
  config:
    endpoint: http://127.0.0.1:18767/v1
    # 可选：单独指定 WebSocket 事件流地址（默认从 endpoint 推导为 ws://.../v1/events/ws）
    # webSocketEndpoint: ws://127.0.0.1:18767/v1/events/ws
    # 可选：访问令牌，省略时读取环境变量 QQNT_BRIDGE_TOKEN
    # token: your-secret-token
    # 屏蔽包含指定文字的灰条提示，设为 [] 则保留全部灰条
    grayTipFilters:
      - 回应了你的消息
    # 是否在消息送达后异步生成 40px 内联模糊缩略图（photoStrippedSize）
    generatePreviews: false
    previewConcurrency: 2 # 1..8
    # 上游 IO 有界超时预算（毫秒，各项均按 z.natural().min(1) 校验，禁止设为 0）
    timeouts:
      bridgeMs: 20000      # bridge JSON RPC（含响应体）总超时
      connectMs: 15000     # 直连 QQ CDN 建连 + 响应头超时
      bodyStallMs: 20000   # 直连 QQ CDN 流式响应体两帧间最大停顿（收到数据重置）
      longBridgeMs: 120000 # bridge 长任务（如语音转写）总超时
```

## 核心机制与生命周期

- **媒体直链与原始格式**：图片、视频、文件、贴纸与回应图标均保持 QQ 原始格式，不在服务端做 GIF/APNG/WebM 转码。支持直连的客户端通过 `crossgram.getFileUrl` 向 `/v1/files/direct-url` 刷新直链后，直接以 HTTP Range 从 QQ CDN 拉取；用户与群头像直连 qlogo CDN。
- **秒传与 Highway 流式上传**：客户端调用 `crossgram.prepareMediaUpload*` 提交文件哈希。若命中 QQ 秒传则直接跳过上传；未命中时，Bridge 将客户端上传的分片在内存窗口内按序拼成 1 MiB 分块，直接流式推送至 QQ Highway 服务器，无需落盘中转。
- **语音消息（PTT）**：QQ 语音投影为 Telegram 语音消息（`audio/ogg`），发送 Telegram 语音消息时以原始请求体流式提交并转码为原生 QQ PTT 语音条。
- **会话与联系人分离**：会话列表来自 QQ `RecentContact`，联系人列表来自完整好友列表，避免将全部好友和群塞进聊天列表；群成员昵称与群名片分别映射为 Telegram 用户名和群头衔（tag）。
- **表情回应（Reaction）**：Unicode 表情映射为 Telegram 标准回应，QQ 系统黄脸（SysFace）映射为自定义 Emoji 文档；默认过滤冗余的「回应了你的消息」灰条。
- **关闭与清理（`platform.stop()`）**：`apply()` 在单个 `ctx.effect` 内按确定顺序完成卸载——依次注销 `bridge/speech/transcribe` 监听、`imSticker`、`imPlatform`，再调用 `platform.stop()` 与 `voiceMedia.close()`。`platform.stop()` 幂等执行：中止 `lifecycle` 信号（取消挂起的内联预览、已读边界与预热任务）、清理去重定时器、停止全部订阅（`subscriptions.stopAll()`）、等待在途预览任务退出，并调用 `client.close()` 清理无 Range 临时缓存目录与 Highway 连接池。

## 模块布局

- `src/index.ts`：插件入口（`Config`、`inject`、`apply`）与 `QQNTPlatform`
- `src/protocol.ts`：`Wire*` 通信协议类型定义
- `src/client.ts`、`src/subscription.ts`：`QQNTClient`（HTTP/WS、`ETag` 缓存协商、通话租约）与事件订阅管理
- `src/upload.ts`、`src/highway.ts`、`src/sha1-state.ts`、`src/send.ts`：上传预检、Highway 分块直传、闪传、消息发送与转发回退（Protobuf 位于 `proto/qqnt/highway.proto` → `src/generated/qqnt/highway_pb.ts`）
- `src/direct-media.ts`、`src/upstream-timeout.ts`：QQ CDN 直链下载、无 Range 缓存与超时/停顿看门狗
- `src/media-preview.ts`、`src/video-frame.ts`：内联模糊缩略图与视频首帧提取
- `src/mapping.ts`、`src/markdown.ts`：协议对象映射与 QQ Markdown 解析
- `src/reactions.ts`、`src/sticker-provider.ts`、`src/multi-forward.ts`：表情回应、贴纸提供器与合并转发缓存
- `src/voice-media.ts`、`src/qq-bridge-pcm-transport.ts`：语音通话 PCM 媒体与 Unix Socket 传输
- `src/models.ts`：数据库表定义

> 注：旧版一次性迁移与清理模块 `raw-media-migration.ts`、`user-name-migration.ts`、`sanitize.ts`（以及 `legacy-media-schema.ts`、`event-checkpoint.ts`）已移除，表定义统一收口到 `src/models.ts`。

## 测试

```sh
yarn workspace @mtproto-relay/platform-qqnt test
```

针对运行中的真实 `qqnt-bridge` 执行端到端测试（仅向白名单测试号/测试群发信）：

```sh
yarn workspace @mtproto-relay/platform-qqnt test:e2e
```
