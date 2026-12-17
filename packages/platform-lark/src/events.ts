import { formatError } from '@mtproto-relay/bridge'
import { fetch as undiciFetch, ProxyAgent as UndiciProxyAgent } from 'undici'
import type { LarkIdSet, LarkMessageRecalledEvent, LarkMessageReceiveEvent } from './types.js'

export type LarkReceiveEventData = LarkMessageReceiveEvent
export type LarkRecalledEventData = LarkMessageRecalledEvent

export interface LarkReactionEventData {
  event_id?: string
  message_id?: string
  chat_id?: string
  operator?: { operator_id?: LarkIdSet, operator_type?: string }
  reaction?: { emoji_key?: string }
  action_time?: string
}

export interface LarkEventSink {
  onMessage(data: LarkReceiveEventData): Promise<void>
  onRecalled(data: LarkRecalledEventData): Promise<void>
  onReactionCreated?(data: LarkReactionEventData): Promise<void>
  onReactionDeleted?(data: LarkReactionEventData): Promise<void>
}

export interface LarkWsClientLike {
  start(params: { eventDispatcher: unknown }): Promise<void>
  close(params?: { force?: boolean }): void
}

export interface LarkEventPumpOptions {
  appId: string
  appSecret: string
  baseUrl: string
  proxy?: string
  createWsClient?: (options: { appId: string, appSecret: string }) => LarkWsClientLike
  createEventDispatcher?: () => { register: (handles: Record<string, (data: unknown) => unknown>) => unknown }
}

/** 串行事件泵：WS 回调必须在 3 秒内返回，只入队并由队列逐条 await 下游。 */
export class LarkEventPump {
  private wsClient?: LarkWsClientLike
  private proxyAgent?: UndiciProxyAgent
  private wsAgent?: { destroy(): void }
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly sink: LarkEventSink,
    private readonly options: LarkEventPumpOptions,
    private readonly logger?: { warn: (format: string, ...args: unknown[]) => void },
  ) {}

  async start(): Promise<void> {
    if (this.closed) return
    const { WSClient, EventDispatcher, LoggerLevel } = await import('@larksuiteoapi/node-sdk')
    if (this.closed) return
    const proxy = this.options.proxy?.trim()
    let wsClient: LarkWsClientLike
    if (this.options.createWsClient) {
      wsClient = this.options.createWsClient({ appId: this.options.appId, appSecret: this.options.appSecret })
    } else {
      let proxyExtras: Record<string, unknown> = {}
      if (proxy) {
        const { HttpsProxyAgent } = await import('https-proxy-agent')
        if (this.closed) return
        this.proxyAgent = new UndiciProxyAgent(proxy)
        this.wsAgent = new HttpsProxyAgent(proxy)
        proxyExtras = { httpInstance: createProxyHttpInstance(this.proxyAgent), agent: this.wsAgent }
      }
      wsClient = new WSClient({
        appId: this.options.appId,
        appSecret: this.options.appSecret,
        domain: this.options.baseUrl,
        loggerLevel: LoggerLevel.warn,
        // SDK 默认无握手超时：网络黑洞时 connect() 永不 settle
        handshakeTimeoutMs: 15_000,
        ...proxyExtras,
      }) as unknown as LarkWsClientLike
    }
    const dispatcher = this.options.createEventDispatcher
      ? this.options.createEventDispatcher()
      : new EventDispatcher({}) as unknown as { register: (handles: Record<string, (data: unknown) => unknown>) => unknown }
    const on = <T>(fn: (data: T) => Promise<void>) => (data: unknown) => this.enqueue(() => fn(data as T))
    dispatcher.register({
      'im.message.receive_v1': on((data: LarkReceiveEventData) => this.sink.onMessage(data)),
      'im.message.message-recalled_v1': on((data: LarkRecalledEventData) => this.sink.onRecalled(data)),
      ...(this.sink.onReactionCreated
        ? { 'im.message.reaction.created_v1': on((data: LarkReactionEventData) => this.sink.onReactionCreated!(data)) }
        : {}),
      ...(this.sink.onReactionDeleted
        ? { 'im.message.reaction.deleted_v1': on((data: LarkReactionEventData) => this.sink.onReactionDeleted!(data)) }
        : {}),
    })
    this.wsClient = wsClient
    try {
      await wsClient.start({ eventDispatcher: dispatcher })
    } catch (error) {
      await this.releaseResources()
      throw error
    }
    if (this.closed) await this.releaseResources()
  }

  private enqueue(work: () => Promise<void>): void {
    if (this.closed) return
    this.tail = this.tail.then(work).catch((error: unknown) => {
      this.logger?.warn('Lark event processing failed: %s', formatError(error))
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.tail.catch(() => {})
    await this.releaseResources()
  }

  private async releaseResources(): Promise<void> {
    const [ws, proxy, wsAgent] = [this.wsClient, this.proxyAgent, this.wsAgent]
    this.wsClient = undefined
    this.proxyAgent = undefined
    this.wsAgent = undefined
    ws?.close()
    wsAgent?.destroy()
    await proxy?.close().catch(() => {})
  }
}

/** SDK 的 endpoint 发现走 httpInstance.request（axios 风格）；代理模式下复用 undici ProxyAgent。 */
function createProxyHttpInstance(dispatcher: UndiciProxyAgent) {
  const request = async (options: {
    method?: string, url: string, data?: unknown, headers?: Record<string, string>, timeout?: number,
  }): Promise<unknown> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    let body: string | undefined
    if (options.data !== undefined) {
      headers['content-type'] = 'application/json'
      body = typeof options.data === 'string' ? options.data : JSON.stringify(options.data)
    }
    const response = await undiciFetch(options.url, {
      method: options.method ?? 'POST',
      headers,
      body,
      dispatcher,
      signal: AbortSignal.timeout(options.timeout ?? 15_000),
    })
    return response.json()
  }
  return { request } as unknown as import('@larksuiteoapi/node-sdk').HttpInstance
}
