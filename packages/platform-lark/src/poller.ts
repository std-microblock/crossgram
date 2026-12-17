import { formatError, paginate, type IMConversation, type IMEvent } from '@mtproto-relay/bridge'
import type { LarkClient } from './client.js'
import { toConversation, toIncomingMessage } from './convert.js'
import { larkMessageTimestamp, type LarkChat, type LarkMediaLocator } from './types.js'

export interface LarkPollerDeps {
  client: LarkClient
  getToken: () => Promise<string>
  selfId: string
  pollIntervalMs: number
  /** 测试注入休眠。 */
  sleep?: (ms: number) => Promise<void>
  logger?: { warn: (format: string, ...args: unknown[]) => void }
}

interface ChatCursor {
  conversation: IMConversation<LarkMediaLocator>
  lastTime: number
  seenInSecond: Set<string>
}

type EventEmit = (event: IMEvent<LarkMediaLocator>) => void | Promise<void>

/** 按会话轮询 `im/v1/messages` 增量拉取；重复投递由 bridge 幂等摄入兜底。 */
export class LarkPoller {
  private readonly chats = new Map<string, ChatCursor>()
  private wake?: () => void
  private running?: Promise<void>
  private closed = false

  constructor(private readonly deps: LarkPollerDeps) {}

  async start(emit: EventEmit): Promise<void> {
    this.running = this.loop(emit)
  }

  async close(): Promise<void> {
    this.closed = true
    this.wake?.()
    await this.running?.catch(() => {})
  }

  private async loop(emit: EventEmit): Promise<void> {
    while (!this.closed) {
      try {
        await this.pollOnce(emit)
      } catch (error: unknown) {
        this.deps.logger?.warn('Lark 轮询失败: %s', formatError(error))
      }
      if (this.closed) return
      await this.sleep(this.deps.pollIntervalMs)
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        if (this.wake !== done) return
        this.wake = undefined
        clearTimeout(timer)
        resolve()
      }
      this.wake = done
      if (this.deps.sleep) {
        void this.deps.sleep(ms).then(done, done)
      } else {
        timer = setTimeout(done, ms)
        timer.unref()
      }
    })
  }

  private async pollOnce(emit: EventEmit): Promise<void> {
    const token = await this.deps.getToken()
    const chats: LarkChat[] = []
    await paginate(
      async (pageToken) => {
        const page = await this.deps.client.getChats(token, { pageSize: 100, pageToken })
        return { items: page.items ?? [], nextCursor: page.has_more ? page.page_token : undefined }
      },
      (page) => { chats.push(...page.items) },
    )
    for (const chat of chats) {
      if (this.closed) return
      await this.pollChat(token, chat, emit)
    }
  }

  private async pollChat(token: string, chat: LarkChat, emit: EventEmit): Promise<void> {
    const existing = this.chats.get(chat.chat_id)
    const first = !existing
    const conversation = existing?.conversation ?? toConversation(chat, chat.chat_id, { kind: 'group' })
    const response = await this.deps.client.listMessages(token, {
      containerId: chat.chat_id,
      sortType: first ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
      pageSize: first ? 20 : 50,
      ...(first ? {} : { startTime: existing.lastTime }),
    })
    const cursor: ChatCursor = existing ?? { conversation, lastTime: 0, seenInSecond: new Set() }
    const ordered = first ? [...response.items].reverse() : response.items
    for (const message of ordered) {
      const time = larkMessageTimestamp(message.create_time, 0)
      if (!first && (time < cursor.lastTime || (time === cursor.lastTime && cursor.seenInSecond.has(message.message_id)))) {
        continue
      }
      const projected = toIncomingMessage(message, this.deps.selfId)
      if (projected) {
        await emit({ type: 'message', conversation, message: projected, ...(first ? { delivery: 'recovery' as const } : {}) })
      }
      if (time > cursor.lastTime) {
        cursor.lastTime = time
        cursor.seenInSecond.clear()
      }
      cursor.seenInSecond.add(message.message_id)
    }
    this.chats.set(chat.chat_id, cursor)
  }
}
