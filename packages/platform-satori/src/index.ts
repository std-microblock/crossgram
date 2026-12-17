import type { Context } from 'cordis'
import z from 'schemastery'
import { createSyncConfigSchema, resolvePlatformPluginId, type SyncConfig, type Unsubscribe } from '@mtproto-relay/bridge'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'
import { SatoriPlatform } from './platform.js'

export interface Config {
  /** Satori Bot SID (`platform:selfId`). Optional only when exactly one Bot exists. */
  bot?: string
  sync?: Partial<SyncConfig>
}

export const Config = z.object({
  bot: z.string(),
  sync: createSyncConfigSchema(),
}).i18n({ 'en-US': enUS, 'zh-CN': zhCN })

export const name = 'im-platform-satori'
export const inject = ['http', 'imPlatform', 'satori']

export function apply(ctx: Context, config: Config = {}): void {
  const id = resolvePlatformPluginId(ctx, 'satori')
  const platform = new SatoriPlatform(ctx, config.bot)
  let unregister: Unsubscribe | undefined
  let activeSid: string | undefined
  const detach = () => {
    const dispose = unregister
    unregister = undefined
    activeSid = undefined
    platform.clearCache()
    void dispose?.()
  }
  const sync = (removedSid?: string) => {
    const bot = platform.bot
    if (!bot || bot.sid === removedSid) {
      if (unregister) detach()
      return
    }
    if (activeSid && activeSid !== bot.sid) detach()
    if (!unregister) {
      activeSid = bot.sid
      unregister = ctx.imPlatform.register(platform, id, { sync: config.sync })
    }
  }
  sync()
  ctx.on('login-added', () => sync())
  ctx.on('login-updated', () => sync())
  ctx.on('login-removed', (session) => sync(session.bot?.sid))
}

export * from './convert.js'
export * from './platform.js'
