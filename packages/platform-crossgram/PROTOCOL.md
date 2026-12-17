# `platform-crossgram` ↔ `qqnt-bridge` 协议

本文描述 `@mtproto-relay/platform-qqnt`（`packages/platform-crossgram`）与 `qqnt-bridge` 之间的本地通信协议，包含三部分：

1. **HTTP JSON API**（默认 `http://127.0.0.1:18767/v1`）
2. **WebSocket 事件流**（`/v1/events/ws`）
3. **Unix Socket PCM 语音通道**（48 kHz 单声道 s16le 音频帧）

协议版本由 `/v1/status` 的 `protocolVersion` 返回（当前版本 `PROTOCOL_VERSION = 37`，适配器最低支持版本 `MIN_PROTOCOL_VERSION = 37`）。类型定义分别见 `packages/platform-crossgram/src/protocol.ts`（`Wire*`）与 `qqnt-bridge/src/protocol.ts`（`QQ*`）。

---

## 1. 传输与认证

- **认证头**：配置 `QQNT_BRIDGE_TOKEN` 后，所有 HTTP 与 WebSocket 握手请求必须携带 `Authorization: Bearer <token>`；校验失败返回 `401 {"error": "unauthorized"}`。
- **缓存协商**：`GET /v1/dialogs` 与 `GET /v1/conversations/:id/history` 返回 `ETag`，支持 `If-None-Match` 返回 `304 Not Modified`。
- **就绪状态**：QQNT 内核未就绪时，除 `GET /v1/status` 与 `/v1/login/*` 外均返回 `503 {"error": "QQNT kernel is not ready"}`（WebSocket 握手同样返回 `503`）。

---

## 2. HTTP 接口总览

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/v1/status` | 服务状态、当前登录账号、登录状态与 `protocolVersion` |
| `GET` | `/v1/login/status` | 登录状态 |
| `GET` | `/v1/login/qrcode.png` | 登录二维码 PNG |
| `GET` | `/v1/login/qrcode/url` | 登录二维码 URL 文本 |
| `POST` | `/v1/login/qrcode/refresh` | 刷新登录二维码（成功返回 `202`） |
| `GET` | `/v1/dialogs` | 会话列表（`cursor`、`limit`、`afterId`；支持 `ETag`） |
| `GET` | `/v1/contacts` | 好友列表（`cursor`、`limit`） |
| `GET` | `/v1/users/:uid` | 按 UID 查询用户资料 |
| `GET` | `/v1/conversations/resolve` | 按 QQ 号或群号解析会话（`kind=direct\|group&id=...`；非 `group` 均按私聊处理） |
| `GET` | `/v1/conversations/:id` | 会话详情 |
| `GET` | `/v1/conversations/:id/history` | 历史消息（`cursor`、`beforeId`、`afterId`、`aroundUnreadSeq`、`latest=1`、`beforeSeq`、`limit`；按 `beforeSeq` 查询时附带 `sequenceRange`；支持 `ETag`） |
| `GET` | `/v1/conversations/:id/members` | 群成员分页（`cursor`、`limit`） |
| `GET` | `/v1/conversations/:id/group-files` | 群文件与文件夹列表（`folderId`、`cursor`、`limit`） |
| `POST` | `/v1/conversations/:id/pokes` | 发送戳一戳（`{ userId, count? }`，`userId` 必填，`count` 为 `1..10`） |
| `POST` | `/v1/conversations/:id/members/:userId/role` | 设置或取消群管理员（`{ role: 'administrator' \| 'member' }`） |
| `POST` | `/v1/conversations/:id/members/:userId/moderate` | 群成员管理（`type`: `mute` / `unmute` / `kick`） |
| `POST` | `/v1/conversations/:id/state` | 统一更新会话状态（v37：`{ groupMsgMask?, muted?, pinned?, unreadMark?, draft? }`；`muted` 仅用于私聊，`groupMsgMask` 仅用于群聊，`draft: null` 清空草稿） |
| `POST` | `/v1/conversations/:chatType/:peerUin/notification-mask` | （旧版兼容）设置群消息通知策略（仅支持 `chatType=2`，`msgMask: 0..4`） |
| `POST` | `/v1/group-invites/accept` | 接受群邀请卡片（`{ groupCode, msgSeq }`） |
| `GET` / `POST` | `/v1/groups/:id/join-option` | 查询或设置加群验证方式（`addOption: 1..5`） |
| `GET` / `POST` | `/v1/groups/:id/bulletin` | 列出或发布群公告 |
| `POST` | `/v1/groups/:id/bulletin/delete` | 删除群公告（`{ feedsIds? }`） |
| `POST` | `/v1/users/:userId/block` | 拉黑或解除拉黑用户（`{ blocked }`） |
| `GET` | `/v1/blocked-users` | 获取当前已知被拉黑的用户 UID 列表（v37：`{ userIds }`） |
| `GET` | `/v1/folders` | 获取 QQ 好友分组列表（v37：`{ folders }`） |
| `POST` | `/v1/folders` | 创建好友分组并移动成员（v37：`{ title, memberIds }`） |
| `PUT` | `/v1/folders/:id` | 重命名好友分组或调整成员（v37：`{ title, memberIds }`） |
| `DELETE` | `/v1/folders/:id` | 删除好友分组（v37；默认分组 `0` 返回 `400`） |
| `POST` | `/v1/folders/reorder` | 调整好友分组排序（v37：`{ folderIds }`） |
| `POST` | `/v1/uploads/prepare` | 预检媒体上传（秒传判定与 Highway 计划；被拒返回 `422`） |
| `POST` | `/v1/flash-transfers` | 创建 QQ 闪传文件集（请求头 `x-qqnt-flash-manifest` 传 base64url JSON；已有媒体秒传 / 新文件流式上传） |
| `POST` | `/v1/messages` | 发送消息（请求头 `x-qqnt-manifest` 传 base64url JSON；语音超限返回 `413`，上传/发送被拒返回 `422`，不返回 `403`） |
| `POST` | `/v1/messages/delete` | 撤回消息 |
| `POST` | `/v1/messages/get` | 按 ID 获取单条消息 |
| `POST` | `/v1/messages/forward` | 逐条或合并转发消息 |
| `POST` | `/v1/messages/multi-forward` | 展开合并转发聊天记录 |
| `POST` | `/v1/messages/read` | 标记会话已读（v37 支持 `{ conversationId, messageId?, markAll? }`，返回 `{ ok, unreadCount?, readMessageId?, firstUnread? }`） |
| `POST` | `/v1/messages/voice/transcribe` | 语音转文字（请求体为 `QQMediaLocator`） |
| `POST` | `/v1/messages/inline-keyboard/click` | 触发机器人内联按钮回调 |
| `GET` | `/v1/reactions/catalog` | 可用表情回应目录 |
| `GET` | `/v1/messages/reactions` | 获取单条消息的回应状态（`conversationId`、`messageId`、`messageSequence?`） |
| `GET` | `/v1/messages/reactions/list` | 获取某条消息的回应成员列表（`conversationId`、`messageId`、`reactionKey?`、`offset?`、`limit?`、`messageSequence?`） |
| `POST` | `/v1/messages/reactions` | 设置消息表情回应（目标不存在时桥接侧抛出 `QQ reaction target not found: ...`；当前路由未单独映射，会以 `500` 返回，适配器将 `404` 或 `500` 且匹配该前缀的响应统一转为 `IMMessageTargetUnavailableError`） |
| `POST` | `/v1/reactions/meta` | 获取自定义回应资源元数据 |
| `POST` | `/v1/reactions/asset` | 获取自定义回应图标字节（支持 `Range`） |
| `GET` | `/v1/faces/catalog` | 系统表情（SysFace）目录 |
| `GET` | `/v1/stickers/packs` | 贴纸包列表 |
| `GET` | `/v1/stickers/packs/:packId` | 贴纸包详情 |
| `GET` | `/v1/stickers/saved` | 收藏表情列表 |
| `GET` | `/v1/stickers/:stickerId` | 单个贴纸元数据 |
| `POST` | `/v1/stickers/saved` | 添加或移除收藏表情 |
| `POST` | `/v1/stickers/meta` | 获取贴纸资源元数据 |
| `POST` | `/v1/stickers/asset` | 获取贴纸文件字节（支持 `Range`） |
| `POST` | `/v1/files/direct-url` | 刷新直链并返回 QQ CDN `{ url, expiresAt }` |
| `POST` | `/v1/files/asset` | 流式读取本地/远端媒体字节（支持 `Range`） |
| `GET` | `/v1/requests` | 好友与加群申请列表（`kind=friend\|group-join`、`cursor`、`limit`） |
| `POST` | `/v1/requests/:id/resolve` | 同意或拒绝申请（`{ action: 'accept' \| 'reject' }`） |
| `POST` | `/v1/calls/media-lease` | 申请语音通话 PCM 通道租约（未授权 `403`，不可用 `503`） |
| `POST` | `/v1/calls/control` | 控制语音通话（`accept` / `reject` / `hangup`；未授权 `403`，不可用 `503`） |

> 注：非升级的 `GET /v1/events/ws` 请求返回 `426`；维护调试端点 `/v1/debug/kernel/*` 仅在设置 `QQNT_BRIDGE_DEBUG_KERNEL=1` 时启用（默认返回 `404`）。

---

## 3. 关键流程说明

### 3.1 媒体上传与发送（`/v1/uploads/prepare` + `/v1/messages`）

1. **预检（Prepare）**：适配器向 `POST /v1/uploads/prepare` 提交目标会话与文件大小、MD5、SHA-1、前 10 MiB MD5（视频可附带首帧缩略图与每 1 MiB 边界的 `sha1Checkpoints`；图片可附带 `picSubType`）。若被 QQ 拒绝返回 `422`。
2. **直传（Highway）**：若返回结果包含 `highway` 计划，适配器直接连接 QQ Highway 服务器上传 1 MiB 数据块（若含 `auxiliaryHighways` 则同步上传视频缩略图等辅助资源）；若不含 `highway`，说明已命中 QQ 服务端秒传。
3. **发送（Send）**：适配器调用 `POST /v1/messages`，通过请求头 `x-qqnt-manifest` 传入 base64url 编码的 JSON 清单：
   - **普通与媒体消息**：始终使用有序的 `parts`（每个媒体项附带预检返回的 `prepared`），请求体为空；适配器已移除旧版扁平清单（`text`/`textParts` + `uploadedMedia`）回退逻辑（服务端 `SendManifest` 类型与 `normalizeSendBody` 仍保留兼容）。
   - **语音消息（PTT）**：清单仅包含单个 `media: [{ kind: 'voice', ... }]`（不可与文本、贴纸、`uploadedMedia` 或 `replyToSequence` 混用），**不设置 `mediaFraming`**，直接将原始音频字节流作为 HTTP 请求体上传（服务端 `send()` 对语音直接读取原始请求体，不经过分帧解包；超过 `voiceInputLimit` 返回 `413`）。`SendManifest.mediaFraming: 'length-prefixed-v1'` 仅用于服务端直接接收多个未预检的非语音媒体流。
   - **错误响应**：`POST /v1/messages` 在上传/发送被拒时返回 `422`（`QQNTMessageSendRejectedError`），不返回 `403`（适配器已移除旧的 `403` 拒发映射；`403` 仅用于通话租约/控制接口）。

### 3.2 QQ 闪传（`POST /v1/flash-transfers`）

请求头 `x-qqnt-flash-manifest` 携带 base64url 编码的 JSON 文件清单（`framing` 固定为 `'length-prefixed-v1'`，1..100 个文件，总大小不超过 100 GiB；清单非法返回 `400`，创建失败返回 `502`），分为三类来源：
- `qq-media`：引用已有 QQ 消息中的文件 Locator，直接复用远端哈希秒传。
- `uploaded`：引用已通过预检上传到 QQ CDN 的文件哈希（`md5`、`sha1`）。
- `upload`：在请求体中按 4 字节大端长度分帧（以 0 长度帧结尾）流式上传的新文件。

服务端通过原生协议创建文件集并返回 `{ fileSetId, shareLink, expiresAt? }`。

### 3.3 媒体下载（`/v1/files/direct-url` 与 `/v1/files/asset`）

- **直链优先**：图片（`imageSpec`: `0` 原图、`198`/`720` 缩略图）、视频与文件优先通过 `/v1/files/direct-url` 获取带 `expiresAt` 的 QQ CDN 直链（内部经数据包客户端刷新 RKey，如 `OidbSvcTrpcTcp.0x9067_202`；不可用时返回 `404`），由客户端或适配器直接发起 HTTP `Range` 请求。
- **流式读取**：语音（PTT 解码为 OGG）或带 `filePath` 的本地缓存资源通过 `/v1/files/asset` 流式读取（支持 `Range` 返回 `206` / `416`）；当本地路径返回 `404` 且具备远端直链标识时，适配器自动回退到 `/v1/files/direct-url`。

### 3.4 历史消息锚点与按序号回填（`GET /v1/conversations/:id/history`）

- **未读边界（`aroundUnreadSeq`）**：无游标/消息锚点且未传 `latest=1` 时，可传入 `aroundUnreadSeq`（或由服务端回退使用会话的 `firstUnread.msgSeq`）围绕未读边界加载历史。
- **按序号回填（`beforeSeq`）**：传入正十进制 `msgSeq` 字符串时，按 `msgSeq` 向更早方向加载一页（含 `beforeSeq`，`limit` 限制为 `1..200`），并在响应中返回 `sequenceRange: { min, max }`，表示过滤撤回与灰条前原始记录覆盖的序号区间。

---

## 4. WebSocket 事件流（`/v1/events/ws`）

服务端每 15 秒发送一次 Ping，推送消息格式为：

```json
{ "id": "<eventId>", "event": { "type": "...", ... } }
```

v37 新增事件类型（`event.type`）：`conversation-state`（会话状态增量变更：`groupMsgMask`/`muted`/`pinned`/`pinnedAt`/`unreadMark`/`unreadMentions`/`draft`）、`folders-snapshot`（好友分组全量快照）、`block`（拉黑状态变更）、`favorite-stickers-changed`（收藏表情变化通知）。`read` 事件新增 `nativeSequence`、`unreadMentions`、`clearMentions`、`clearUnreadMark` 字段，并支持部分已读（`unreadCount > 0`）。

事件类型包括：
- `message`：新消息（含完整 `conversation` 与 `message`）
- `message-edit`：消息编辑或更新
- `message-delete`：消息撤回
- `message-reactions`：表情回应变更
- `voice-transcript`：语音转文字结果
- `read`：已读状态变更
- `request`：好友或加群申请变更
- `call-signal`：语音通话信令与状态（旧版 `native-avsdk` 事件已移除）

支持在连接时附加 `?lastEventId=<id>` 从断点之后重放缓存事件。

---

## 5. 语音通话 PCM 通道

1. 调用 `POST /v1/calls/media-lease` 获取 `{ version: 1, socketPath, leaseId, token, expiry }`（`leaseId` 为 32 位十六进制字符串，`token` 为 base64url 编码的 32 字节随机数）。
2. 连接 `socketPath` 对应的本地 Unix Socket，发送认证帧：
   - 格式：`[type: 1B][length: 4B BE][payload]`
   - 认证帧（`type = 0x01`）：`[version=1 (1B)][leaseId 原始字节 (16B)][token (32B)]`
   - 服务端就绪后返回 `type = 0x80`（载荷 `[version=1 (1B)]`）。
3. 双向收发 20 ms 音频帧（48 kHz、单声道、s16le，固定 1920 字节）：
   - 上行（`type = 0x02`）：客户端 → Bridge
   - 下行（`type = 0x81`）：Bridge → 客户端
