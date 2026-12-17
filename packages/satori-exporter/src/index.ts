import type { Context } from 'cordis'
import type { CommittedPlatformEvent } from '@mtproto-relay/bridge'
import type {} from '@cordisjs/plugin-http'
import type {} from '@satorijs/core'
import z from 'schemastery'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import { SatoriExporter, type SatoriExportConfig } from './exporter.js'

export type Config = SatoriExportConfig

export const Config = z.object({
  platformId: z.string().required(),
  platform: z.string(),
  maxMediaBytes: z.natural().min(1).max(64 * 1024 * 1024).default(8 * 1024 * 1024),
  userIdSpace: z.union([z.const('uin'), z.const('uid')]).default('uin'),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'satori-exporter'
export const inject = ['http', 'imPlatform', 'imSticker', 'satori']

export function apply(ctx: Context, config: Config): void {
  const exporter = new SatoriExporter(ctx, config, ctx.logger('satori-exporter'))
  for (const { platform, session } of ctx.imPlatform.sessions) exporter.start(platform, session)
  ctx.on('im-platform/session', (event, binding) => {
    if (event === 'activate') exporter.start(binding.platform, binding.session)
    else exporter.stop(binding.session.platformId)
  })
  ctx.on('im-platform/event-committed', (session, committed) => {
    const { event } = committed
    if (event.type === 'message') {
      const { result } = committed as Extract<CommittedPlatformEvent, { event: { type: 'message' } }>
      exporter.handleMessage(session, event.conversation, event.message, result)
      exporter.handleMemberAdded(session, event.conversation, event.message, result)
    } else if (event.type === 'message-delete') {
      exporter.handleDelete(session, event.conversation, event.messageIds, event.timestamp * 1_000)
    } else if (event.type === 'message-edit' && event.message.recalled) {
      exporter.handleDelete(session, event.conversation, [event.message.id], event.message.timestamp * 1_000)
    }
  })
  ctx.effect(() => () => exporter.stop(), 'satori-exporter.lifecycle')
}

export * from './exporter.js'
