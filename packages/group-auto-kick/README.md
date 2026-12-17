# `@mtproto-relay/group-auto-kick`

群满员自动踢人插件：当指定群的人数达到 `maxMembers` 时，自动移出最久未发言的成员，将人数降到 `targetMembers`（若 `maxMembers` 与 `targetMembers` 设为同一数值，则仅踢出刚超出阈值的成员）。

## 服务依赖

`inject` / `cordis.service.required`：`database`、`imPlatform`、`timer`（无可选依赖）。仅在至少配置了一条有效群规则时注册 `ctx.groupAutoKick` 服务并启动定时巡检；否则保持空闲。

## 行为规则

- 通过 `timer` 服务每隔 `intervalMs`（默认 5 分钟）巡检一次，启动或平台会话上线（`im-platform/session` `activate`）后延迟 `startupDelayMs` 触发首轮巡检。
- 仅当 `群当前人数 >= maxMembers` 时拉取完整成员列表，并通过 `@mtproto-relay/bridge` 的 `MessageStore` 查询活跃时间后从旧到新排序：
  - `lastSpokeBySender` 直接在数据库侧按 `senderUserId` 聚合 `MAX(timestamp)`（不再执行 200 万行分页 `OFFSET` 扫描），结果按 `(platformSessionId, conversationId)` 缓存在 `TtlCache` 中，时长为 `rankingTtlMs`（最多缓存 256 个会话）；
  - `latestJoinedByUser` 读取 `members-joined` 系统消息，将入群（如「A 邀请 B 加入了群聊」）计入被邀请人 B 的活跃时间；
  - 没有任何发言或入群记录的成员默认排在最前（可通过 `unknownLastSpoke: 'newest'` 改为排在最后）；
  - 群主、当前登录账号与管理员（`protectAdministrators: true` 时）永不踢出。
- 单轮最多踢出 `maxKicksPerRound` 人，每次间隔 `kickIntervalMs`。处理每位候选人前会调用 `MessageStore.spokeSince` 做单人索引查找，核对排行快照之后是否有新发言，避免误踢刚发言的成员（非 `dryRun` 时会额外预留 20 名替补候选人）。
- 日志中的候选人格式已去除硬编码的 `QQ ` 标签，统一为 `<name> (<account>) [<userId>]`（无 `account` 时省略括号部分）。

## 配置

```yaml
- id: group-auto-kick
  name: '@mtproto-relay/group-auto-kick'
  config:
    dryRun: true # 建议先设为 true 观察日志名单，确认无误后改为 false
    intervalMs: 300000
    groups:
      - conversationId: 1002974327 # 平台会话 ID（如 QQ 群号）或 Telegram 群 chat id (-100...)
        label: 示例群
        maxMembers: 2000
        targetMembers: 1995
        maxKicksPerRound: 10
        protectAdministrators: true
        rejectAddRequest: false
```

### 群规则项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `conversationId` | 必填 | 平台会话 ID（如群号）或 Telegram 群 ID（`-100...`） |
| `label` | 优先取会话标题 | 仅用于日志显示名称（依次回退 `conversation.title` → `label` → `conversationId`） |
| `platformSessionId` | 全部在线会话 | 限定所属平台账号 |
| `maxMembers` | `2000` | 触发踢人的人数阈值 |
| `targetMembers` | `1995` | 踢人后保留的目标人数（须 `<= maxMembers`，否则忽略该规则） |
| `maxKicksPerRound` | `10` | 单轮最多踢出人数 |
| `protectAdministrators` | `true` | 是否跳过群管理员 |
| `unknownLastSpoke` | `'oldest'` | 无记录成员的排序位置（`'oldest'` 优先踢 / `'newest'` 排最后） |
| `rejectAddRequest` | `false` | 踢出后是否禁止再次加群 |

### 全局配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `groups` | `[]` | 群规则列表（为空或全部无效时插件保持空闲） |
| `dryRun` | `false` | 仅打印拟踢名单，不实际踢人 |
| `intervalMs` | `300000` | 巡检间隔（毫秒） |
| `startupDelayMs` | `30000` | 启动及会话上线后首次巡检延迟（毫秒） |
| `kickIntervalMs` | `1000` | 连续踢人间隔（毫秒） |
| `rankingTtlMs` | `1800000` | 消息活跃度排行缓存时间（毫秒） |
| `memberPageSize` | `500` | 成员分页拉取大小（须 `>= 1`） |
| `maxMemberScan` | `5000` | 单次扫描成员数上限（须 `>= 1`） |
| `scanDeadlineMs` | `60000` | 扫描群成员超时时间（毫秒） |
| `maxRankingScan` | `2000000` | 兼容保留字段（须 `>= 1`）；当前排行已改为 `MessageStore` 聚合查询，不再用于分页 `OFFSET` 扫描 |

## 手动触发

可通过 `ctx.groupAutoKick` 服务手动执行或清理缓存：

```ts
export function apply(ctx: any) {
  void ctx.groupAutoKick.run('manual')
  void ctx.groupAutoKick.invalidate()
}
```
