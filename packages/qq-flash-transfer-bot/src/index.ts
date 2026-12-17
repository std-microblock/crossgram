import type { Context } from 'cordis'
import {
  extractPlainText,
  formatBytes,
  formatError,
  parseBotCommand,
  type IMMediaInput,
  type IMMessage,
  type PlatformSession,
} from '@mtproto-relay/bridge'
import z from 'schemastery'

export const QQ_FLASH_TRANSFER_CONVERSATION_ID = 'bridge:qq-flash-transfer'

const WELCOME = '仅支持 QQ。转发已有 QQ 文件会直接复用 QQ 远端身份与哈希元数据，不读取或重新上传 QQNT 本地缓存；新文件通过 QQ 闪传分片协议上传。文件说明会用作闪传名称。'
const FAILURE_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ['no reusable md5/sha-1 identity', '该 QQ 文件缺少可复用的远端 MD5/SHA-1 元数据，无法直接创建闪传。'],
  ['cannot be reused without downloading it', '该 QQ 远端文件已不再命中秒传，按照无重复下载策略未重新拉取并上传。'],
]

export interface Config {
  maxFiles?: number
  maxTotalBytes?: number
}

export const Config = z.object({
  maxFiles: z.natural().min(1).max(100).default(100)
    .description('Maximum number of files accepted by one QQ flash-transfer request.'),
  maxTotalBytes: z.natural().min(1).max(100 * 1024 ** 3).default(100 * 1024 ** 3)
    .description('Maximum combined byte size accepted by one QQ flash-transfer request.'),
})

export const name = 'qq-flash-transfer-bot'
export const inject = ['imPlatform', 'systemPeer']

export function apply(ctx: Context, config: Config = {}): void {
  const { maxFiles, maxTotalBytes } = config as Required<Config>
  const flashTransferOf = (session: PlatformSession) => {
    const binding = ctx.imPlatform.findSession(session.platformSessionId)
    return binding?.session.platformId === session.platformId ? binding.platform.flashTransfer : undefined
  }

  ctx.systemPeer.registerBot({
    id: QQ_FLASH_TRANSFER_CONVERSATION_ID,
    title: 'QQ 闪传',
    username: 'QQFlashTransferBot',
    sourcePlugin: '@mtproto-relay/qq-flash-transfer-bot',
    welcome: WELCOME,
    matches: (session) => Boolean(flashTransferOf(session)),
    onPrepareMediaUpload: ({ session }, media) => Promise.resolve(flashTransferOf(session)?.prepareUpload?.(session, media)),
    onMessage: async ({ session, peer, peers, signal }, message, input) => {
      const parts = input?.parts ?? []
      const hasEntities = parts.some((part) => part.type === 'text' && part.entities?.length)
      const text = hasEntities
        ? undefined
        : extractPlainText({ ...message, content: { parts: parts as IMMessage['content']['parts'] } }).trim() || undefined
      const media = parts.flatMap((part) => part.type === 'media' ? [part.media] : [])
      if (!media.length) {
        const command = text ? parseBotCommand(text)?.command : undefined
        await peers.reply(session, peer, command === 'start' || command === 'help'
          ? '转发一个或多个已有 QQ 文件即可复用创建闪传；也可直接上传新文件。可附带文字作为闪传名称。'
          : '请发送文件；纯文字消息不会创建 QQ 闪传。')
        return
      }
      const flashTransfer = flashTransferOf(session)
      if (!flashTransfer || signal.aborted) return
      if (media.length > maxFiles) {
        await peers.reply(session, peer, `一次最多创建 ${maxFiles} 个文件的 QQ 闪传。`)
        return
      }
      const sizes = media.map((item) => item.source.size ?? item.size)
      if (sizes.some((size) => !Number.isSafeInteger(size) || size! < 0)) {
        await peers.reply(session, peer, '存在无法确定大小的文件，不能创建 QQ 闪传。')
        return
      }
      const totalBytes = sizes.reduce<number>((sum, size) => sum + size!, 0)
      if (!Number.isSafeInteger(totalBytes) || totalBytes > maxTotalBytes) {
        await peers.reply(session, peer, `文件总大小超过 ${formatBytes(maxTotalBytes)} 限制。`)
        return
      }
      const reused = media.filter((item) => item.origin?.locator).length
      const uploaded = media.length - reused
      const mode = [reused && `复用 ${reused} 个 QQ 文件`, uploaded && `上传 ${uploaded} 个新文件`].filter(Boolean).join('，')
      await peers.reply(session, peer, `正在创建 QQ 闪传：${media.length} 个文件，共 ${formatBytes(totalBytes)}（${mode}）……`)
      try {
        const result = await flashTransfer.create(session, media, { name: transferName(text, media), signal })
        if (signal.aborted) return
        const expires = result.expiresAt ? `\n有效期至：${new Date(result.expiresAt).toISOString()}` : ''
        const body = `QQ 闪传已创建：\n${result.shareLink}\n文件集 ID：${result.fileSetId}${expires}`
        const offset = body.indexOf(result.shareLink)
        await peers.reply(session, peer, {
          parts: [{
            type: 'text',
            text: body,
            ...(result.shareLink && offset >= 0
              ? { entities: [{ type: 'text-link', offset, length: result.shareLink.length, url: result.shareLink }] }
              : {}),
          }],
        })
      } catch (error) {
        if (signal.aborted) return
        ctx.logger('qq-flash-transfer-bot').warn('QQ flash transfer failed: %s', formatError(error, true))
        await peers.reply(session, peer, flashTransferFailureMessage(error))
      }
    },
  })
}

function transferName(text: string | undefined, media: readonly IMMediaInput[]): string {
  if (text && !text.startsWith('/')) return text.slice(0, 255)
  const first = media[0]!.name || 'CrossGram 文件'
  return (media.length === 1 ? first : `${first} 等 ${media.length} 个文件`).slice(0, 255)
}

function flashTransferFailureMessage(error: unknown): string {
  // platform-crossgram / qqnt-bridge currently surface plain Error strings without typed error codes.
  const message = formatError(error).toLowerCase()
  return FAILURE_MESSAGES.find(([needle]) => message.includes(needle))?.[1] ?? 'QQ 闪传创建失败，请稍后重试。'
}
