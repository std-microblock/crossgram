# Cordis 开发说明

CrossGram 基于 [Cordis v4](https://github.com/cordiverse/cordis)（当前 `4.0.0-rc.7`）插件与依赖注入框架构建。

## 1. 核心概念

1. **Context（作用域树）**：`new Context()` 为根上下文，每个加载的插件运行在独立的派生 `Context` 与 `Fiber` 中。
2. **依赖注入（`inject`）**：插件通过 `export const inject = ['database', 'mtproto']` 声明必需依赖。只有当依赖的全部服务均已就绪时，插件的 `apply(ctx, config)`（或 `Service` 构造与初始化）才会执行；当任一依赖卸载时，当前插件会自动卸载并在依赖恢复后重新挂载。
3. **副作用自动回收（Effect）**：`ctx.on()`、`ctx.provide()`、`ctx.effect()`、`ctx.plugin()` 以及 `@cordisjs/plugin-timer` 提供的 `ctx.timeout()`、`ctx.interval()` 均绑定在当前插件的 `Fiber` 上，插件卸载或热重载时自动清理。
4. **服务（Service）**：继承 `Service` 并调用 **2 参数** `super(ctx, 'serviceName')`（无第 3 个 `immediate` 布尔参数）即可在上下文上挂载 `ctx.serviceName`。
5. **生命周期与卸载顺序**：
   - Cordis v4 **不使用** `ctx.on('ready')`。插件在 `apply(ctx, config)` 中直接启动，异步或分阶段初始化使用 `async *[Service.init]()`（逐段 `yield` 清理函数）和 `ctx.effect(...)`。
   - 同一个 `Fiber` 上的多个 `ctx.effect` 清理函数在卸载时会通过 `Promise.all` **并发**执行（`async *[Service.init]()` 多次 `yield` 的清理函数同样收集在该 `Fiber` 上）。若卸载步骤之间有严格的先后顺序要求，必须合并到**同一个** `ctx.effect` 的清理函数中按顺序 `await`。

## 2. 插件写法

定时器统一使用 `@cordisjs/plugin-timer`（声明 `inject` 含 `'timer'`，调用 `ctx.timeout` / `ctx.interval`，避免使用裸 `setTimeout` / `setInterval`）：

```ts
import type { Context } from 'cordis'
import type {} from '@cordisjs/plugin-timer'
import z from 'schemastery'

export const name = 'my-plugin'
export const inject = ['mtproto', 'database', 'timer']

export interface Config {
  enabled?: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
})

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('my-plugin')
  if (!config.enabled) return

  // 定时器随 Fiber 卸载自动取消
  ctx.interval(() => {
    logger.debug('tick')
  }, 5_000)

  // 注册需要有序清理的自定义资源
  ctx.effect(() => {
    const resource = openResource()
    return async () => {
      await resource.flush()
      await resource.close()
    }
  })
}
```

> **测试提示**：`ctx.plugin()` 是异步加载的。在单元测试或 E2E 测试中，需先执行 `await ctx.plugin(Timer)`，再挂载依赖 `timer` 的插件。

## 3. 编写 Service

```ts
import { Context, Service } from 'cordis'
import type {} from '@cordisjs/plugin-timer'

declare module 'cordis' {
  interface Context {
    myService: MyService
  }
}

export class MyService extends Service {
  static inject = ['database', 'timer']

  constructor(ctx: Context) {
    super(ctx, 'myService')
  }

  // 分阶段异步初始化：每拿到一个资源即 yield 对应清理函数
  async *[Service.init]() {
    const handle = await startHandle()
    yield async () => {
      await handle.close()
    }

    this.ctx.interval(() => handle.ping(), 5_000)
  }
}
```

### Shadow `ctx` 依赖检查

在 `Service` 方法内部读取 `this.ctx.<dep>` 时，Cordis v4 会通过 shadow `ctx` 检查**该 `Service` 所属源 `Fiber`**（及其祖先）的 `inject`，而不是调用方的 `inject`。因此，在单元测试中挂载会访问 `this.ctx.database` 的 `Service` 时，应通过声明了依赖的插件 `Fiber` 挂载：

```ts
await ctx.plugin({
  inject: ['database'],
  apply(sctx) {
    new MyService(sctx)
  },
})
```

## 4. 可选服务

对于 `server`、`webui`、`database` 等可选服务，不要放进顶层 `inject`，而是在代码中使用 `ctx.inject()` 条件挂载（`database` 需建表时同时注入 `model`）：

```ts
ctx.inject(['webui'], (wctx) => {
  wctx.webui.addEntry(/* ... */)
})
```

同时在对应包的 `package.json` 中声明 `cordis.service.optional`（并在 `peerDependenciesMeta` 中标记为可选）：

```json
{
  "cordis": {
    "service": {
      "optional": ["server", "webui"]
    }
  }
}
```

## 5. 事件分发机制

`serial` 与 `bail` 通过 `isBailed(v)` 判断是否提前中止：

```ts
isBailed(v) === (v !== null && v !== false && v !== undefined)
```

即返回 `null`、`false` 或 `undefined` 时继续向后派发；返回其他值（包括 `0`、`''`、对象等）时立即中止并返回该值。

- `ctx.emit(name, ...args)`：同步触发所有监听器（不等待 Promise）。
- `await ctx.parallel(name, ...args)`：并发执行所有监听器并等待全部完成（基于 `Promise.allSettled`，存在拒绝时抛出 `AggregateError`）。
- `await ctx.serial(name, ...args)`：按顺序异步执行监听器，首个返回值满足 `isBailed(v)` 时立即中止并返回。
- `ctx.bail(name, ...args)`：同步顺序执行，首个返回值满足 `isBailed(v)` 时立即中止并返回（非异步）。
- `ctx.waterfall([thisArg,] name, ...args, next)`：洋葱圈/管道模型，用于数据包、RPC、消息投影与语音转写等拦截链（同步或异步取决于事件定义）。

## 6. 日志级别（`LoggerLevel`）

Cordis 内置 `LoggerLevel` 的数值定义为：

```text
ERROR = 0, INFO = 1, WARN = 2, DEBUG = 3
```

Exporter 在 `targetLevel < level` 时丢弃日志（默认 `INFO = 1`）。由于 `WARN`（`2`）高于 `INFO`（`1`），**`INFO` 级别会丢弃 `warn` 日志**；需要输出警告时需将目标级别设为 `LoggerLevel.WARN`（`2`）或更高。

CrossGram 中 MTProto 与平台事件的具体管线设计见 [Cordis 管线与生命周期](cordis-native-pipelines.md)。
