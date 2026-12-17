# `@mtproto-relay/platform-admin-bot`

通过 `ctx.systemPeer.registerBot` 注册 `@CrossGramAdminBot`（会话 ID `bridge:platform-admin`）本地管理会话，用于查看服务器状态、平台账号、TOTP 登录码、客户端会话、服务器配置 JSON、已启用 Bot 列表，以及管理贴纸包关联与扫码登录审批。

## 服务依赖

`inject` / `cordis.service.required`：`bridgeManagement`、`systemPeer`（无可选依赖）。

## 配置

在 `app.yml` 中启用（或通过 WebUI 插件页开启）：

```yaml
- id: platform-admin-bot
  name: '@mtproto-relay/platform-admin-bot'
  disabled: false
  config:
    allowedPlatformSessionIds: [] # 为空时所有活跃账号可用但仅能管理自身；非空时仅白名单账号可用
    crossAccountAccess: false     # 设为 true 允许跨账号查看与管理（通常配合白名单使用）
    showLoginCodes: true          # 是否显示实时登录码
    webuiUrl: ''                  # 可选，合法 HTTP/HTTPS 地址时在主菜单显示「打开 WebUI」按钮
    pageSize: 6                   # 每页条数（1..12）
```

## 命令

| 命令 | 说明 |
|---|---|
| `/start`、`/menu` | 打开交互菜单 |
| `/help` | 打开菜单并显示命令帮助 |
| `/status` | 查看服务器运行时间、内存与连接数 |
| `/accounts [页码]` | 查看平台账号状态 |
| `/identities [页码]` | 查看虚拟手机号与实时登录码 |
| `/sessions [页码]`、`/clients [页码]` | 查看已登录的 Telegram 客户端会话 |
| `/server`、`/server_json` | 输出客户端导入用的服务器配置 JSON |
| `/stickers [页码]` | 查看并切换贴纸包绑定 |
| `/bots` | 查看已启用的 Bot 与 `t.me` 链接 |
| `/refresh` | 刷新平台账号与贴纸包 |
| `/approve <平台ID> <登录令牌>` | 批准二维码登录 |
| `/sticker <providerId> <packId> <on\|off> [身份ID]` | 绑定或解绑贴纸包 |

也支持无斜杠的常用中英文别名（如 `菜单`、`帮助`、`状态`、`账号`、`平台账号`、`身份`、`身份列表`、`会话`、`客户端`、`服务器`、`服务器json`、`表情包`、`刷新`、`机器人`、`bot`、`bots`）。
