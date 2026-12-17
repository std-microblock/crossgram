# `@mtproto-relay/platform-wechat`

对接 Windows 端 **ComWeChat** HTTP 与本地 TCP 回调接口的微信适配器。

## 服务依赖

`inject` / `cordis.service.required`：`imPlatform`（无可选依赖，不依赖 `@cordisjs/plugin-server`）。

## 配置

```yaml
- id: wechat
  name: '@mtproto-relay/platform-wechat'
  disabled: true
  config:
    endpoint: http://127.0.0.1:18888/api/
    callbackPort: 23456           # 1..65535
    requestTimeoutMs: 30000       # 1..300000（毫秒）
    maxCallbackBytes: 1048576     # 1..16777216（字节，默认 1 MiB）
    maxCallbackConnections: 32    # 1..1024
```

## 能力与安全边界

- **只读接收**：仅支持账号信息、联系人与群会话同步、群成员列表、实时文本消息接收与撤回事件（`type = 2005`）；媒体消息（图片、文件、语音、视频、动画表情）统一渲染为文本占位说明，不支持发送消息（`sendMessage` 直接拒绝）或拉取历史。
- **原始 TCP 回调服务（`node:net`）**：回调监听直接使用 `node:net` 原生 TCP 服务器（非 HTTP），每条连接读取单个以换行或 EOF 结束的 JSON 对象并回复纯文本 `200 OK`，内置 30 秒连接空闲超时、最大连接数与单包字节上限校验；`stop()` / 取消订阅时销毁所有连接、关闭监听并调用 ComWeChat `stopCallback`（`type=10`）解除挂钩。
- **安全隔离**：ComWeChat 自身无鉴权机制，切勿将其端口暴露到公网。本适配器的回调监听仅绑定 `127.0.0.1` 并拒绝非回环来源连接，且拒绝读取回调中携带的本地磁盘文件路径，防止任意文件读取风险。
