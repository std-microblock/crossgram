# Telegram 消息 ID 分配

Telegram 消息 ID 是正数 `int32`（`1..0x7fffffff`）。Bridge 需要将平台消息映射为单调递增的 Telegram 消息 ID，同时支持历史消息乱序回填、同秒多条消息以及一条平台消息拆分为多个 Telegram 消息分片。

## 唯一域（Scope）

不同会话类型使用独立的 ID 命名空间与 Epoch：

| 会话类型 | 唯一域 | 说明 |
|---|---|---|
| 私聊 `direct` | `account:<platformSessionId>` | 同一账号下所有私聊共用递增 ID 空间 |
| 群聊 `group` / 频道 `channel` | `channel:<platformSessionId>:<conversationId>` | 每个群或频道独立分配 ID |
| 话题子频道（Forum Topic） | 父频道的 `channel` 域 | 与所属 Megagroup 共用 ID 空间 |

数据库在 `mtproto_tl_message_part` 上通过 `(tlMessageId, scope)`（语义上保证 `(scope, tlMessageId)` 域内唯一，将 `tlMessageId` 前置以贴近追加写）与 `(messageId, ordinal)` 唯一索引保证不冲突。该表已移除 `allocationVersion` 列，每条消息仅维护唯一一份投影。

## 时间戳分桶

每秒划分 16 个槽位（4 bit），剩余 27 bit 表示相对秒数（钳制在 `1..134,217,727`）：

```text
bucket = (timestampSeconds - epoch) * 16
tgid   = bucket + slot   (slot = 0..15)
```

最大相对秒数为 `134,217,727` 秒（约 4.25 年），超出窗口边界时由 `clampedTimestampMessageIdBucket` 钳制到最近合法桶。

每个唯一域首次分配 ID 时，将首条消息定在 ID 空间中点（`0x40000000`，即 `epoch = timestamp - 0x40000000 / 16`），前后各留约 2.13 年窗口，并将 `epoch` 持久化到 `mtproto_message_id_epoch`。

`MessageStore` 会在内存中按 `scope` 缓存不可变的 `mtproto_message_id_epoch` 记录，避免每次写入重复查库；当数据库事务失败或回滚时，会清空该缓存以防残留未提交的 `epoch`。

## 槽位选择、窗口查询与邻秒溢出

1. **同秒槽位分配（`middleOut`）**：带 `nativeSequence` 或 `nativeOrderKey` 的消息按 `middleOut` 顺序从当前秒可用槽位的中位数向两侧扩张，为乱序到达的同秒消息留出前后插入空间；无序号消息（如灰条）从最小空闲槽位递增分配。
2. **邻秒溢出与搜索顺序**：当目标秒 16 个槽位占满时，`allocateSlottedMessageIds` 严格按 `d = 0, ±1, ±2, ...` 的距离探测邻秒桶。实时消息、多图相册分片或追加分片（`allocation === 'live' || count > 1 || existingIds.length > 0`）优先先查 `+d` 后查 `-d`；其余历史回填消息优先先查 `-d` 后查 `+d`。最终返回的 ID 列表按升序排列。
3. **指数扩张的桶窗口查询**：在保持上述 `d = 0, ±1, ±2, ...` 与 `middleOut` 选择顺序完全不变的前提下，`allocateSlottedMessageIds` 按以目标桶为中心的**指数扩张窗口**分批查询已占用的 `tlMessageId`——先只查询 `d = 0`，当 `d` 超过已加载距离 `loadedDist` 时，按 `nextDist = Math.min(maxDist, Math.max(d, (loadedDist + 1) * 4))` 向两侧加载 `[loadedDist + 1, nextDist]`（即 `0`、`1..4`、`5..20`、`21..84`…）并裁剪到当前边界，避免全域扫描或逐桶往返查库。
4. **序号边界约束**：首轮搜索严格限制在同一会话相邻 `nativeSequence`（若无 `nativeSequence` 但有 `nativeOrderKey`，则限制在同一 `scope` 内相邻 `nativeOrderKey`，并以边界中点作为目标位置）对应的 Telegram ID 开区间内；若旧数据已将相邻序号夹紧到无足够空闲整数，第二轮搜索放宽序号边界并就近分配空闲槽位，优先保证消息入库不阻塞。

## 原生序号（`nativeSequence`）与持久化

- 适配器应直接填写 `IMMessage.nativeSequence` 与 `IMMessage.replyToNativeSequence`。Bridge 通过 `messageNativeSequence` / `messageReplyNativeSequence` 读取正安全整数；`metadata.qqMsgSeq` 与 `metadata.qqReplyToMsgSeq`（以及存在 `qqMsgSeq` 时的 `metadata.telegramReplyToMessageId`）仅作为兼容回退保留。
- 原生序号不直接编码进 ID 数值，而是持久化在 `mtproto_tl_message_part.nativeSequence`，用于排序边界约束、历史分页边界判断与回复目标反查。
- `mtproto_tl_message_part` 不再区分 `allocationVersion`，消息分片一旦分配 `tlMessageId` 便永不改变（仅在 `scope` 变更或分片数缩减时删除多余行）。发送回执后续修正临时 `nativeSequence`（或 `nativeOrderKey`）时，仅原地更新对应排序列，不重分 ID。
