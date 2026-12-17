import type { Context } from 'cordis'
import type {} from '@cordisjs/plugin-timer'
import type { Entry } from 'cordis-webui-react'
import { formatError } from '@mtproto-relay/bridge'
import z from 'schemastery'
import { HistoryBackfillWorker } from './worker.js'
import type { BackfillSettings, HistoryBackfillData } from './types.js'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export * from './coverage.js'
export * from './worker.js'
export * from './types.js'

export const name = 'history-backfill'
export const inject = ['historySync', 'timer']

export type Config = Partial<BackfillSettings> & { enabled?: boolean }

export const Config = z.object({
  enabled: z.boolean().default(true),
  idleAfterMs: z.natural().role('ms').min(1_000).default(60_000),
  intervalMs: z.natural().role('ms').min(200).default(3_000),
  pageSize: z.natural().min(1).max(200).default(50),
  dailyRequestCap: z.natural().min(1).default(3_000),
  maxAgeDays: z.natural().default(180),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

/**
 * 空闲回填插件：账号一段时间没有客户端操作时，按 msgSeq 空洞或最早锚点慢慢回读各会话历史，
 * 只写入本地投影库，不向客户端推送 update。全部进度只保存在内存里；WebUI 可选挂载。
 */
export function apply(ctx: Context, config: Config = {}): void {
  const logger = ctx.logger('history-backfill')
  const worker = new HistoryBackfillWorker(ctx.historySync, {
    ...Config(config),
    log: (level, format, ...args) => logger[level](format, ...args),
  })

  let entry: Entry<HistoryBackfillData> | undefined
  let data: HistoryBackfillData | undefined
  let published = -1
  let recentRev = -1

  const sync = (keepData = false) => {
    if (!entry || !data || worker.revision === published) return
    if (!entry.hasSubscribers && !keepData) return
    const next = worker.snapshot()
    const recentChanged = recentRev !== worker.recentRevision
    const update = (value: HistoryBackfillData) => {
      const target = value.snapshot
      if (target.enabled !== next.enabled) target.enabled = next.enabled
      if (target.busy !== next.busy) target.busy = next.busy
      if (target.sessions.length || next.sessions.length) target.sessions = next.sessions
      if (recentChanged) target.recent = next.recent
    }
    if (entry.hasSubscribers) entry.mutate(update)
    else update(data)
    published = worker.revision
    recentRev = worker.recentRevision
  }

  let cancel: (() => void) | undefined
  let disposed = false
  const schedule = (delay: number) => {
    if (disposed) return
    cancel?.()
    cancel = ctx.timeout(run, delay)
  }
  const run = async () => {
    cancel = undefined
    try {
      await worker.tick()
    } catch (error) {
      logger.warn('history backfill tick failed: %s', formatError(error, true))
    }
    if (disposed) return
    sync()
    schedule(worker.nextDelay())
  }

  ctx.inject(['webui'], (wctx) => {
    published = worker.revision
    recentRev = worker.recentRevision
    const nextData: HistoryBackfillData = {
      snapshot: worker.snapshot(),
      async setEnabled(enabled) {
        worker.enabled = Boolean(enabled)
        logger.info('history backfill %s from WebUI', worker.enabled ? 'enabled' : 'disabled')
        sync(true)
        if (worker.enabled) schedule(0)
      },
      async resetConversation(platformSessionId, conversationId) {
        worker.resetConversation(platformSessionId, conversationId)
        sync(true)
      },
    }
    const mounted = wctx.webui.addEntry({
      baseUrl: import.meta.url,
      manifest: '../dist/manifest.json',
      routes: ['/history-backfill'],
    }, nextData)
    entry = mounted
    data = nextData
    wctx.on('webui/connection', () => sync(true))
    wctx.effect(() => () => {
      if (entry === mounted) entry = data = undefined
    }, 'history-backfill.webui')
  })

  ctx.effect(() => {
    schedule(worker.nextDelay())
    return () => {
      disposed = true
      cancel?.()
    }
  }, 'history-backfill.loop')
}
