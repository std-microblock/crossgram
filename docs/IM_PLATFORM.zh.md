# IMPlatform 适配器规范

本文定义 `@mtproto-relay/bridge` 的平台适配器接口契约。平台适配器只负责对接具体 IM 协议；消息入库、Telegram ID 分配、媒体分片与 MTProto TL 对象构造均由 Bridge 处理。

## 1. 注册与生命周期

Bridge 通过 `ctx.imPlatform` 直接提供 `IMPlatformService`（无外层 `PlatformRegistry` 包装）。每个 Cordis 配置项的 `id` 即为该平台账号的唯一 `platformId`，由 `resolvePlatformPluginId(ctx, fallback?)` 读取 `ctx.fiber.entry?.options?.id` 解析（`register()` 省略第二个参数时默认调用它）：

```ts
import type { Context } from 'cordis'
import { resolvePlatformPluginId } from '@mtproto-relay/bridge'

export const inject = ['imPlatform']

export function apply(ctx: Context, config: Config) {
  const id = resolvePlatformPluginId(ctx)
  ctx.imPlatform.register(new QQPlatform(config), id, { sync: config.sync })
}
```

同一个适配器包可在 `app.yml` 中挂载多次，每个条目对应一个独立的平台账号和虚拟手机号：

```yaml
- id: qq-primary
  name: '@mtproto-relay/platform-qqnt'
- id: qq-secondary
  name: '@mtproto-relay/platform-qqnt'
```

- **串行化启停与重注册**：`register()` 绑定在调用方 `ctx.effect` 上。注销时会移除实例、触发 `im-platform/change`（`'unregister'`）并在 disposer 中等待 `stopPlatform(platformId)` 完成。若旧实例仍在停止中，同 `platformId` 的重新注册会先占位，待上一次 `stopPlatform` 结束后再激活并触发 `'register'`（等待期间若被取消则直接放弃）。
- **账号配置与订阅**：注册后 Bridge 调用 `getAccount()` 获取 `IMPlatformAccount`（`{ user, credentials?, virtualPhone? }`；提供 `virtualPhone` 时校验唯一性并直接使用，否则自动分配 `888...` 虚拟手机号），创建或更新持久化会话，并调用 `subscribe()` 监听实时事件。`subscribe()` 回调返回的 Promise 具有背压语义：适配器必须等待该 Promise 完成后再推进上游游标，防止进程退出导致消息丢失。
- **会话查询**：`findSession(platformSessionId)` 查找当前内存中的活跃会话绑定（`ActivePlatformSession`）；`isPersistedSessionActive(platformSessionId)` 与 `listPersistedSessions()` 查询数据库中的持久化活跃会话（后者同时回填 `virtualPhone`）。
- **事件订阅**：统一使用原生 `ctx.on(...)` 监听 `im-platform/change`、`im-platform/session` 与 `im-platform/event-committed`，不提供 `onChange` / `onSessionChange` / `onCommittedEvent` 包装方法。

## 2. ID 与幂等

- 用户、会话、消息、媒体与消息组 ID 均为不透明字符串（opaque string），禁止强转为数字或定长哈希。
- 用户按 `(platformId, platformUserId)` 唯一标识，数据库自增主键即为其 Telegram `user_id`。面向用户的展示号（如 QQ 号）应填入 `IMUser.displayId?`，供搜索、好友/入群申请展示与别名解析使用，避免在 `metadata` 中硬编码平台字段。
- `IMMessage.id` 为逻辑消息 ID，`sourceIds` 包含该逻辑消息对应的全部平台物理消息 ID（例如多图合并为一条逻辑消息时）。
- 平台原生消息序号应直接写入 `IMMessage.nativeSequence?` 与 `IMMessage.replyToNativeSequence?`（`string | number`），用于排序、分页与回复目标反查（详见 [Telegram 消息 ID 分配](MESSAGE_ID_ALLOCATION.zh.md)）。
- Bridge 按会话内 `(conversationId, sourceId)`（会话行已绑定 `platformSessionId`）幂等入库。

## 3. 会话、成员与能力

```ts
interface IMConversation<L = unknown> {
  id: string
  kind: 'direct' | 'group' | 'channel'
  title: string
  parentId?: string
  spaceId?: string
  avatar?: IMMedia<L>
  selfRole?: 'owner' | 'administrator' | 'member' | 'guest'
  selfPermissions?: IMConversationPermissions
  metadata?: JsonObject
}
```

- QQ/微信群使用 `group`（Bridge 统一投影为 Telegram Megagroup）。
- Discord 服务器放入 `spaceId`，频道/子线程使用 `channel`，父频道或分类放入 `parentId`（当 `parentId` 指向同一会话下的另一个 `channel` 时，自动投影为 Forum Topic）。
- 实时消息事件必须携带完整的 `IMConversation` 对象，以便在未拉取会话列表时直接入库。
- 成员列表通过 `getConversationMembers()` 按游标分页，角色分为 `owner | administrator | member | guest`，具体权限通过 `IMConversationPermissions` 显式声明。
- 好友/入群申请使用 `IMRequest`，额外展示行通过 `IMRequest.details?: string[]` 传入，由内置请求收件箱按行渲染。
- 静音、归档、置顶、分组、未读标记、`@` 提及、拉黑、收藏表情与草稿等状态统一通过第 5 节的 `capabilities.sync`、`IMDialog.state` 与 `updateConversationState()` 同步（旧版 `resolveNotificationPolicy` / `setConversationNotificationMask` 已移除）。
- `PlatformCapabilities` 中的通用行为开关：
  - `recallAsTombstone`：收到上游（非本地 RPC 触发）`message-delete` 时标记 `recalled: true`，并按 `recalledMessageMode`（`'show'` / `'hide'`）转为编辑或删除。
  - `favoriteStickersAsPack`：原生收藏表情已作为独立贴纸包暴露，`messages.getFavedStickers` 返回空列表避免重复，`messages.faveSticker` 直接转发给 `setSavedSticker()`。
  - `countFilteredFolderTotals`：拉取带文件夹/归档过滤的会话列表首页时扫描全部分页以计算精确总数。
  - `voiceCalls`：声明支持语音通话（配合 `IMPlatform.voiceCalls` / `voiceMedia` 与 `voice-call` 事件使用）。

## 4. 消息与媒体

### 4.1 媒体定位器（Locator）

`IMMedia<L>` 的 `locator` 是适配器自定义的强类型凭据，Bridge 仅在落库时将其序列化为 JSON，并在调用 `downloadMedia(session, media, options)` 时原样传回。

图片可附带 `strippedThumbnail: Uint8Array`（Telegram `photoStrippedSize` 格式），Bridge 会将其直接内联进消息，无需客户端额外请求缩略图。

### 4.2 发送与服务消息

`sendMessage(session, conversation, input, options)` 接收有序的 `parts`（支持文字、图片、文件、贴纸混排），返回带平台最终消息 ID 的 `IMMessage`。若平台消息正文原生为 Markdown（如 QQ 官方机器人），适配器除了提供渲染后的 `parts`，还可在 `content.richMarkdown` 中附上原始 Markdown，由 Bridge 转换为 Telegram 富文本（Article）消息块以支持表格、列表与多级标题。

系统提示使用 `content.serviceAction`：
- `{ type: 'custom', text }`：通用灰条提示。
- `{ type: 'phone-call', duration? }`：通话记录提示。
- `{ type: 'members-joined', text, members, actor?, viaInviteLink? }`：结构化入群通知，投影为可点击成员姓名的原生入群消息。

> **QQ 灰条特例**：QQ 灰条与伴随的普通消息共用同一个 `msgSeq`。Bridge 会将指向灰条的回复重定向到同序号的正文消息，且删除灰条时仅在本地隐藏，绝不向 QQ 发起撤回请求（避免误撤回同序号的正文消息）。

### 4.3 链接预览（web page）

Telegram 的链接预览本来由服务端抓取生成；Bridge 自己就是服务端，因此由 Bridge 合成：正文里第一条裸 `http(s)` 链接会被异步抓取（OpenGraph / Twitter card / `<title>`），缩略图落在 `linkPreview.cachePath`（默认 `data/bridge-link-preview`），再投影成 `messageMediaWebPage`（`manual` 卡片，与 QQ ark 卡片同一条路）。

- 抓取不在投影路径上：消息先以普通链接投递，抓取完成后补一条 `message-edit`（`eventId = link-preview:<会话>:<消息>`，`forceDelivery`）让客户端重画同一条消息。
- 防护：只允许 http/https，解析后拒绝回环、RFC1918、CGNAT、link-local、私网 IPv6 与内网域名；超时、HTML 与图片大小上限、并发与缓存 TTL 都可配置；失败只留普通链接，并短暂负缓存避免重试风暴。
- QQ ark / 小程序 / 合并转发卡片本身已经带预览，不再重复抓取；`messages.getWebPagePreview`（客户端输入框预览）未实现。
- 反方向（Telegram → QQ）不需要处理：QQ 服务端自己给链接出卡片。

## 5. 历史分页与双向状态同步

- `getDialogs()` 与 `getHistory()` 每次调用只返回一页数据，严禁在单次调用内自动循环拉取后续游标。
- **10 维状态同步与账号级开关（`Config.sync`）**：
  - `@mtproto-relay/bridge` 导出 `SyncFeature`、`SyncConfig`、`createSyncConfigSchema(defaults?)` 与 `SyncPolicyResolver`，覆盖 10 个维度：`readState`、`unreadMentions`、`unreadMark`、`mute`、`archive`、`pin`、`folders`、`block`、`favoriteStickers`、`drafts`。
  - 每个平台插件在自身 `Config` 中挂载 `sync: createSyncConfigSchema(...)`（所有布尔字段均带显式 `.default(...)`，避免 WebUI schema 折叠为 `false`），并在注册时传入 `ctx.imPlatform.register(platform, id, { sync: config.sync })`。
  - 默认值：`readState / unreadMentions / unreadMark / mute / archive / pin / block / favoriteStickers` 为 `true`，`folders / drafts` 为 `false`；**`platform-discord` 默认将 `block` 设为 `false`**（Discord selfbot 写关系接口 `PUT/DELETE /users/@me/relationships/{id}` 存在风控风险，需用户显式开启）。
  - 开关设为 `false` 或平台未声明对应能力时，该维度仅在 Bridge 本地持久化并在 Telegram 多端间同步（含离线 `updates.getDifference` 折叠补齐），不向平台写入也不接受平台覆盖。
- **能力声明与契约（`capabilities.sync`）**：
  - 适配器在 `PlatformCapabilities.sync`（替代旧版 `capabilities.readState`）中按维度声明读写与事件能力（如 `mute.timed`、`archive.couplesArchiveWithMute`、`pin.ordered`、`folders.memberKinds` / `mutuallyExclusive`、`unreadMentions.clear`）。
  - `IMDialog.state?: IMConversationState` 携带初始/快照状态（`mute`、`archived`、`remoteShield`、`pinned`、`pinnedAt`、`pinOrder`、`unreadMark`、`unreadMentions`、`draft`）。
  - 出站方法：`markRead()`（支持 `markAll?: boolean`，可返回 `{ unreadCount?, readMessageId? }`）、`clearUnreadMentions()`（仅支持独立清 `@` 的平台实现，如 Discord；QQ/Matrix 仅在 TG 本地清除，不悄悄推进已读位点）、`updateConversationState(session, conversationId, patch)`（统一接收 `mute | archived | pinned | pinOrder | unreadMark`，便于 QQ 这类二合一掩码平台按会话串行合并）、`getFolders()` / `upsertFolder()` / `deleteFolder()` / `reorderFolders()`、`getBlockedUsers()` / `blockUser()`、`setDraft()`。
  - **QQ 群归档与静音耦合**：声明 `archive.couplesArchiveWithMute = true` 后，Bridge 采用「归档优先于静音」——归档期间保持群助手（`msgMask = 2`），修改静音仅更新本地 `unarchivedMuted`，取消归档时原子恢复为 `1`（提醒）或 `4`（接收不提醒，未知默认 `4`）；屏蔽（`3`）通过 `remoteShield` 保护，仅在用户于 TG 主动修改归档或静音时解除。
  - **平台限制说明**：
    - **QQ 草稿（`drafts`）**：仅与当前运行的 QQNT 本地实例双向同步，通常不会云同步到手机 QQ。
    - **Discord 分组（`folders`）**：读取 `READY.user_settings.guild_folders`，写回优先调用 `PATCH /users/@me/settings`（`discord.js-selfbot-v13` 使用 `capabilities: 0`）。
    - **Matrix 分组（`folders`）**：双向同步房间自定义标签 `u.<名称>`（不含 `m.space`）。

## 6. 实时事件与消息操作

```ts
type IMEvent =
  | { type: 'message', conversation: IMConversation, message: IMMessage, delivery?: 'recovery' }
  | { type: 'message-edit', eventId: string, conversation: IMConversation, message: IMMessage }
  | { type: 'message-delete', eventId: string, conversation: IMConversation, messageIds: string[], timestamp: number }
  | { type: 'message-reactions', eventId: string, conversation: IMConversation, target: IMMessageTarget, context: IMReactionContext, timestamp: number }
  | { type: 'conversation', conversation: IMConversation }
  | { type: 'request', request: IMRequest, delivery?: 'recovery' }
  | { type: 'read', conversationId: string, upToMessageId?: string, nativeSequence?: string, unreadCount?: number, unreadMentions?: IMUnreadMentionsState, clearMentions?: boolean, clearUnreadMark?: boolean }
  | { type: 'conversation-state', conversationId: string, conversation?: IMConversation, patch: IMConversationState }
  | { type: 'folders-snapshot', folders: IMConversationFolder[] }
  | { type: 'block', userId: string, blocked: boolean }
  | { type: 'blocks-snapshot', userIds: string[] }
  | { type: 'favorite-stickers-changed', packId?: string }
  | { type: 'voice-transcript', eventId: string, conversation: IMConversation, messageId: string, transcript: string, timestamp: number }
  | { type: 'voice-call', callRef: string, signal: 'incoming' | 'accept-requested' | 'refuse-requested' | 'logout-requested' | 'ended', media: 'voice' | 'unknown', conversation: IMConversation, timestamp: number }
```

- 撤回采用 Tombstone 机制：消息从会话与历史中隐藏（启用 `capabilities.recallAsTombstone` 且 `recalledMessageMode = 'show'` 时标记为已撤回），平台 ID 与 Telegram ID 映射永久保留。
- `capabilities.messageActions` 声明撤回、编辑（`native | delete-and-resend | unsupported`）与转发能力。
- 支持「戳一戳」的平台声明 `capabilities.poke = { maxCount }` 并实现 `sendPoke()`。

## 7. 媒体上传与下载

### 7.1 预检秒传与流式直传

支持 `crossgram.prepareMediaUpload` 的客户端在上传分片前会先提交文件哈希（MD5、SHA-1、前 10 MiB MD5 及分块 SHA-1 状态）。适配器实现 `prepareMediaUpload()`：

- **秒传命中**：返回不含 `sink` 的结果，客户端跳过所有 `upload.saveFilePart` 分片上传。
- **流式直传**：返回带 `sink` 的上传计划，Bridge 在内存中重排乱序分片（上限 32 个分片 / 16 MiB）并直接按序写入 `sink`（如 QQ Highway 1 MiB 分块直传），全程不落盘临时文件。
- **回退模式**：未预检的客户端上传分片暂存至磁盘，发送时通过 `media.source.stream()` 边读边传。

### 7.2 按需下载与直链

适配器可实现 `downloadMedia(session, media, { offset, limit, signal })` 支持字节区间读取。若平台支持客户端直连 CDN，可额外实现 `resolveMediaUrl()`（表情回应资源对应 `resolveReactionResourceUrl()`）返回带过期时间的 HTTP(S) URL，不得返回仅本地可达的地址。

## 8. 贴纸、资源与表情回应

### 8.1 贴纸服务（`IMStickerService` / `ctx.imSticker`）

`IMStickerService` 为单一 `Service` 类，贴纸目录独立于 `IMPlatform`，通过 `ctx.imSticker.register(provider, id)` 注册：

- `IMStickerProvider` 提供 `listPacks()`、`getPack()`、`getSticker()`、`openAsset()` 及可选的 `search()`、`listSavedStickers()`、`openThumbnail()`、`resolveAssetUrl()`、`prepareSend()`、`setSavedSticker()`。
- `setPackAssigned(platformSessionId, providerId, providerPackId, assigned)` 持久化贴纸包的安装/卸载状态并触发 `'im-sticker/change'`。
- 变更通过原生 `ctx.on('im-sticker/change', ...)` 订阅（配合 `touch()`、`revisionFor()`、`releaseSession()` 维护缓存修订号）。
- 导出辅助函数 `isAutomaticallyAssociated(provider, pack, targetPlatformId)`（判断 `pack.automaticAssociation === 'provider-account'` 且 `ownerPlatformId === targetPlatformId`）与 `providerBelongsToAccount(provider, targetPlatformId, targetPlatformKind)`（优先匹配 `ownerPlatformId`，否则匹配 `platformKinds` 或无限制）。
- QQ 收藏表情可配合 `capabilities.favoriteStickersAsPack` 作为独立贴纸包暴露，客户端收藏/取消收藏直接映射为 `setSavedSticker()`。

### 8.2 Telegram 公共资源服务（`TelegramResourceService` / `ctx.telegramResource`）

`TelegramResourceService` 为单一 `Service` 类，用于提供 Telegram 内置动画表情、特效与资源文件：

- 通过 `ctx.telegramResource.register(provider, id)` 注册 `TelegramResourceProvider`，各接口均支持同步或异步返回：`getAvailableReactions()`、`getStickerSet(kind)`、`getAvailableEffects()`、`getFile(documentId)`。
- 服务侧提供异步查询方法 `availableReactions()`、`stickerSet(kind)`、`availableEffects()`、`getFile(documentId)`，按注册顺序返回首个命中结果。

### 8.3 表情回应（Reaction）

- 标准 Emoji 回应声明 `presentation: { type: 'emoji', emoticon }`，复用 Bridge 接入的 Telegram 动画资源。
- 平台自定义回应声明 `presentation: { type: 'custom', alt, resource }`，由 `downloadReactionResource()` 提供图片字节。
- `setMessageReactions(session, target, reactionKeys)` 接收消息最终选中的回应 Key 列表。

## 9. 系统对端（`SystemPeerService` / `ctx.systemPeer`）

`SystemPeerService` 用于向会话注入 Bridge 本地托管的虚拟会话与内置 Bot（如请求收件箱或插件工具 Bot）：

- `registerBot(spec)`：接收 `SystemBotSpec`，自动生成 `bootstrap` / `resolve` / `listBots`；`onMessage` 与 `onCallback` 自动按 `platformSessionId` 经由 `KeyedQueue` 串行执行，并注入 `AbortController.signal`（`SystemBotContext.signal`）。卸载时在单个 `ctx.effect` disposer 中依次置为非活跃、移除 provider、调用 `controller.abort()` 并 `await queue.drain()`。
- 辅助 API：`makeSystemBotPeer(spec)` 构造带 `bridgeOwned`/`localOnly`/`bot` 元数据的 `SystemPeer`；`reply(session, peer, textOrContent, options?)` 发送系统 Bot 回复；`extractPlainText(message)` 提取纯文本；`parseBotCommand(text)` 解析 `/command args`（去除 `@bot` 后缀并将命令名转为小写）。
- 底层亦提供 `register(provider)`、`bootstrap()`、`resolve()`、`resolveUsername()`、`listBots()`、`notifyChanged()`、`makeOutgoing()` 与 `emit()`。
- 变更通过原生 `ctx.on('system-peer/change', ...)` 订阅（不提供 `.attach()`、`onChanged` 或单行 `receive` 透传方法）。

## 10. 共享工具与实现约定

- **共享工具**：`@mtproto-relay/bridge` 重新导出了 `util/` 下的通用模块，适配器应直接复用：
  - `util/async.ts`：`KeyedQueue`、`SingleFlight`、`Semaphore`、`BoundedMap`、`RecentPromiseCache`、`TtlCache`、`mapConcurrent`、`abortable`、`nextBackoffMs`、`unixNow`、`profileMs`、`clampInt`、`boolTl`
  - `util/bytes.ts`：`concatBytes`、`sameBytes`、`decodeUtf8Fatal`、`exactArrayBuffer`、`sliceStream`、`readStreamRange`、`readCappedBody`、`readMediaSource`、`streamResponseSlice`、`bytesToHex`、`hexToBytes`
  - `util/ids.ts`：`stableId`、`peerTlSeed`、`sha256LongPair`、`encodeFileRef`、`decodeFileRef`
  - `util/json.ts`：`sanitizePostgresJson`、`canonicalJson`、`jsonEquals`、`jsonContains`、`isPlainObject`、`updateToJson`、`updateFromJson`、`toUnixSeconds`、`formatError`、`formatBytes`、`userDisplayName`、`normalizeTelegramUsername`、`clampLimit`、`pageStart`、`slicePage`、`paginate`
  - `util/net.ts`：`isHttpUrl`、`normalizeHttpUrl`、`isPublicAddress`、`isPrivateAddress`、`isDirectIceHost`、`resolvePublicAddresses`、`assertPublicUrl`、`fetchPublic`、`decodeHtmlEntities`
- **PostgreSQL JSON/文本清洗**：`sanitizePostgresJson` 已在 `MessageStore` 入库入口（消息 `content`/`senderTitle`/`metadata`、会话、用户、媒体、请求与回应）统一执行，将 NUL（`\u0000`）与孤立 UTF-16 代理项替换为 `.`（保持 UTF-16 长度不变；无非法字符时原样返回引用）。适配器无需再自行实现独立的 NUL 字节清洗逻辑。
- **HTTP 代理连接池**：`@cordisjs/plugin-http` 的 `proxyAgent` 配置会在每次请求时新建 `undici.ProxyAgent` 且不缓存。需要代理的适配器不要在每请求上使用未缓存的 `ctx.http` `proxyAgent`，而应在客户端生命周期内复用单个池化的 `undici.ProxyAgent` 作为 `dispatcher`，并在关闭时调用 `close()`。
