import type { Context } from 'cordis'
import type {} from '@cordisjs/plugin-http'
import { extractPlainText, formatError, parseBotCommand } from '@mtproto-relay/bridge'
import z from 'schemastery'
import { HostedTelegramBotApi, importShortName } from './api.js'
import {
  defineTelegramStickerImportModels,
  TELEGRAM_STICKER_IMPORTER_PROVIDER_ID,
  TelegramStickerImporterProvider,
} from './provider.js'

export const TELEGRAM_STICKER_IMPORTER_CONVERSATION_ID = 'bridge:telegram-sticker-importer'
export { HostedTelegramBotApi, TelegramStickerImportError, importShortName, mapStickerSet, parseStickerSetUrl, type TelegramBotHttp } from './api.js'
export {
  defineTelegramStickerImportModels,
  TELEGRAM_STICKER_IMPORTER_PROVIDER_ID,
  TelegramStickerImporterProvider,
  type TelegramStickerImportRow,
} from './provider.js'

export interface Config {
  botToken: string
  apiBase?: string
  maxImportsPerSession?: number
  importCooldownMs?: number
}

export const Config = z.object({
  botToken: z.string().role('secret').required()
    .description('Telegram Bot token used to read public sticker packs from the Bot API.'),
  apiBase: z.string().default('https://api.telegram.org')
    .description('Base URL of the hosted or local Telegram Bot API server.'),
  maxImportsPerSession: z.natural().min(1).max(10_000).default(100)
    .description('Maximum number of sticker packs imported by each platform session.'),
  importCooldownMs: z.natural().min(0).max(60_000).default(3_000)
    .description('Minimum delay in milliseconds between imports from the same platform session.'),
})

class ImportCancelledError extends Error {}

export const name = 'telegram-sticker-importer'
export const inject = ['database', 'http', 'imSticker', 'model', 'systemPeer']

export function apply(ctx: Context, config: Config): void {
  const { botToken, apiBase, maxImportsPerSession, importCooldownMs } = config as Required<Config>
  defineTelegramStickerImportModels(ctx)
  const api = new HostedTelegramBotApi(botToken, apiBase, ctx.http)
  const provider = new TelegramStickerImporterProvider(ctx.database, api)
  const lastImportAt = new Map<string, number>()
  ctx.imSticker.register(provider, TELEGRAM_STICKER_IMPORTER_PROVIDER_ID)

  ctx.systemPeer.registerBot({
    id: TELEGRAM_STICKER_IMPORTER_CONVERSATION_ID,
    title: 'Sticker Importer',
    username: 'StickerImporterBot',
    sourcePlugin: '@mtproto-relay/telegram-sticker-importer',
    welcome: 'Send an official https://t.me/addstickers/<short_name> link to import a sticker pack. You can also use /import <url>.',
    onMessage: async ({ session, peer, peers, signal }, message) => {
      if (!message.content.parts.length || message.content.parts.some((part) => part.type !== 'text' || part.entities?.length)) return
      const text = extractPlainText(message)
      const command = parseBotCommand(text)?.command
      if (command === 'start' || command === 'help') {
        await peers.reply(session, peer, 'Paste an official https://t.me/addstickers/<short_name> link, or use /import <url>.')
        return
      }
      const shortName = importShortName(text)
      if (!shortName) {
        await peers.reply(session, peer, 'Please send an official https://t.me/addstickers/<short_name> link or /import <url>.')
        return
      }
      const now = Date.now()
      const remainingCooldown = importCooldownMs - (now - (lastImportAt.get(session.platformSessionId) ?? 0))
      if (remainingCooldown > 0) {
        await peers.reply(session, peer, `Please wait ${Math.ceil(remainingCooldown / 1_000)} seconds before importing another sticker pack.`)
        return
      }
      if (!await provider.hasPack(session.platformSessionId, shortName)
        && await provider.countPacks(session.platformSessionId) >= maxImportsPerSession) {
        await peers.reply(session, peer, `This session has reached its ${maxImportsPerSession}-pack import limit.`)
        return
      }
      lastImportAt.set(session.platformSessionId, now)
      try {
        const set = await api.getStickerSet(shortName, signal)
        if (signal.aborted) return
        await ctx.database.withTransaction(async (database) => {
          if (signal.aborted) return
          await provider.upsert(session.platformSessionId, set, database)
          if (signal.aborted) throw new ImportCancelledError()
        })
        if (signal.aborted) return
        await ctx.imSticker.setPackAssigned(session.platformSessionId, TELEGRAM_STICKER_IMPORTER_PROVIDER_ID, set.shortName, true)
        if (signal.aborted) return
        // setPackAssigned does not bump revisionFor(); touch only this session so other cached catalogs stay warm.
        ctx.imSticker.touch(TELEGRAM_STICKER_IMPORTER_PROVIDER_ID, session.platformSessionId)
        await peers.reply(session, peer, `Imported ${set.title} (${set.count} stickers).`)
      } catch (error) {
        if (error instanceof ImportCancelledError || signal.aborted) return
        const safe = (error instanceof Error ? formatError(error) : 'Unexpected error.').replace(/bot[^/\s]+/giu, 'bot<redacted>')
        ctx.logger('telegram-sticker-importer').warn('Sticker import failed: %s', safe)
        await peers.reply(session, peer, `Could not import that sticker pack: ${safe}`)
      }
    },
  })
}
