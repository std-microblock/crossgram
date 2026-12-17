import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import z from 'schemastery'
import {
  BridgeManagementError,
  extractPlainText,
  formatBytes,
  formatError,
  isHttpUrl,
  parseBotCommand,
  SystemPeerCallbackError,
  unixNow,
  type BridgeManagementClientAuthorization,
  type BridgeManagementIdentity,
  type IMInlineKeyboard,
  type IMInlineKeyboardButton,
  type IMTextEntity,
  type JsonObject,
  type PlatformAccountView,
  type PlatformSession,
  type SystemBot,
  type SystemPeer,
  type SystemPeerService,
} from '@mtproto-relay/bridge'

export const PLATFORM_ADMIN_CONVERSATION_ID = 'bridge:platform-admin'
export const PLATFORM_ADMIN_USERNAME = 'CrossGramAdminBot'

const CALLBACK_PREFIX = 'cgadmin:'
const ACCOUNT_STATUS = { ready: '正常', loading: '加载中', error: '错误', unsupported: '不支持' } as const
const CALLBACK_TOASTS: Record<string, string> = { toggle: '表情包关联已更新', refresh: '刷新完成' }
const CALLBACK_ERRORS: Record<string, string> = {
  CHAT_ADMIN_REQUIRED: '当前身份无权执行此操作。',
  DATA_INVALID: '按钮已失效，请重新打开菜单。',
}
const ALIASES: Record<string, string> = {
  菜单: 'menu', 帮助: 'menu', 状态: 'status', 账号: 'accounts', 平台账号: 'accounts',
  身份: 'identities', 身份列表: 'identities', 会话: 'clients', 客户端: 'clients',
  服务器: 'server', 服务器json: 'server', 表情包: 'stickers', 刷新: 'refresh',
  机器人: 'bots', bot: 'bots', bots: 'bots',
}
const HELP_LINES = [
  '', '命令：',
  '/status — 服务器状态',
  '/accounts — 平台账号',
  '/identities — 身份列表与登录码',
  '/sessions — Telegram 客户端会话',
  '/server — 服务器 JSON',
  '/stickers [页码] — 表情包关联',
  '/bots — 已启用 Bot 与 t.me 链接',
  '/approve <平台ID> <登录令牌> — 批准二维码登录',
  '/sticker <providerId> <packId> <on|off> [身份ID] — 修改表情包关联',
  '/refresh — 刷新账号和表情包',
]

export interface Config {
  /** 允许使用管理机器人的平台会话 ID；留空表示允许每个活跃身份管理自身数据。 */
  allowedPlatformSessionIds?: string[]
  crossAccountAccess?: boolean
  showLoginCodes?: boolean
  webuiUrl?: string
  pageSize?: number
}

export const Config = z.object({
  allowedPlatformSessionIds: z.array(z.string()).default([])
    .description('Platform session IDs allowed to use the administration bot; empty allows self-service access.'),
  crossAccountAccess: z.boolean().default(false)
    .description('Allow approved operators to inspect and manage every platform account.'),
  showLoginCodes: z.boolean().default(true)
    .description('Show rotating Telegram login codes in account and identity views.'),
  webuiUrl: z.string().default('').role('link')
    .description('Public WebUI URL displayed as a button in the administration bot.'),
  pageSize: z.natural().min(1).max(12).default(6)
    .description('Number of accounts or identities displayed on each administration page.'),
})

export const name = 'platform-admin-bot'
export const inject = ['bridgeManagement', 'systemPeer']

interface BotView {
  text: string
  keyboard: IMInlineKeyboard
  entities?: IMTextEntity[]
  metadata?: JsonObject
}

interface CallbackMetadata extends JsonObject {
  page?: number
  providerId?: string
  packId?: string
  platformSessionId?: string
}

export function apply(ctx: Context, config: Config = {}): void {
  const management = ctx.bridgeManagement
  const { allowedPlatformSessionIds, crossAccountAccess, showLoginCodes, pageSize } = config as Required<Config>
  const allowed = new Set(allowedPlatformSessionIds)
  const webuiUrl = config.webuiUrl && isHttpUrl(config.webuiUrl) ? new URL(config.webuiUrl).toString() : ''
  const scope = (session: PlatformSession) => crossAccountAccess ? undefined : session.platformSessionId
  const canAccess = (session: PlatformSession, sessionId: string) => crossAccountAccess || session.platformSessionId === sessionId

  const mainKeyboard = (): IMInlineKeyboard => ({
    rows: [
      { buttons: [cb('📊 状态', 'status', {}, 'primary'), cb('👤 身份', 'identities', { page: 0 })] },
      { buttons: [cb('🧩 平台账号', 'accounts', { page: 0 }), cb('📱 客户端', 'clients', { page: 0 })] },
      { buttons: [cb('🧾 服务器 JSON', 'server'), cb('😀 表情包', 'stickers', { page: 0 })] },
      { buttons: [cb('🤖 Bot 管理', 'bots')] },
      { buttons: [cb('🔄 全部刷新', 'refresh', {}, 'success')] },
      ...(webuiUrl ? [{ buttons: [{ type: 'url' as const, text: '🌐 打开 WebUI', url: webuiUrl }] }] : []),
    ],
  })

  const menuView = (withHelp = false): BotView => ({
    text: [
      'CrossGram 平台管理助手', '',
      '可查看服务器状态、平台账号、登录身份、客户端会话、服务器 JSON 和表情包关联。',
      ...(withHelp ? HELP_LINES : []),
    ].join('\n'),
    keyboard: mainKeyboard(),
  })

  const errorView = (error: unknown): BotView => ({
    text: `操作失败：${error instanceof SystemPeerCallbackError ? (CALLBACK_ERRORS[error.code] ?? error.code) : formatError(error)}`,
    keyboard: mainKeyboard(),
  })

  const pagedList = <T>(
    title: string, empty: string, items: T[], page: number, action: string, render: (item: T) => string,
  ): BotView => {
    const paged = paginate(items, page, pageSize)
    const lines = [`${title}（${items.length}）`, '']
    if (!paged.items.length) lines.push(empty)
    else for (const item of paged.items) lines.push(render(item), '')
    return { text: lines.join('\n').trimEnd(), keyboard: { rows: pageKeyboardRows(action, paged.page, paged.pages) } }
  }

  const statusView = async (): Promise<BotView> => {
    const status = await management.status()
    return {
      text: [
        'CrossGram 服务器状态', '',
        `运行时间：${formatDuration(status.uptimeSeconds)}`,
        `内存：RSS ${formatBytes(status.memory.rssBytes)} / Heap ${formatBytes(status.memory.heapUsedBytes)}`,
        `MTProto：${status.mtproto.host}:${status.mtproto.port}`,
        `连接：${status.mtproto.activeConnections}（已认证 ${status.mtproto.authorizedConnections}）`,
        `平台：${status.platforms.registered.length} 个已注册 / ${status.platforms.activeSessions} 个活跃身份`,
        `存储：${status.storage.identities} 个身份 / ${status.storage.authBindings} 个绑定 / ${status.storage.clientAuthorizations} 个客户端`,
        `更新时间：${formatDate(status.generatedAt)}`,
      ].join('\n'),
      keyboard: backKeyboard('status'),
    }
  }

  const serverView = (): BotView => {
    const text = JSON.stringify(management.serverConfig(), null, 2)
    return { text, entities: [{ type: 'pre', offset: 0, length: text.length, language: 'json' }], keyboard: backKeyboard('server') }
  }

  const botsView = async (peers: SystemPeerService): Promise<BotView> => {
    const bots = await peers.listBots()
    const lines = [`Bot 管理（${bots.length}）`, '']
    if (!bots.length) lines.push('暂无已启用的 Bot。')
    else for (const bot of bots) lines.push(formatBot(bot), '')
    lines.push('提示：通过 @BotFather 可创建、查看、重置或撤销自建 Bot。')
    return { text: lines.join('\n').trimEnd(), keyboard: backKeyboard('bots') }
  }

  const stickersView = (session: PlatformSession, page: number): BotView => {
    const snapshot = management.stickers(scope(session))
    const paged = paginate(snapshot.packs, page, pageSize)
    const lines = [
      `表情包（${snapshot.packs.length}）`,
      `账号：${snapshot.accounts.length} / 更新时间：${formatDate(snapshot.updatedAt)}`,
      '',
      ...(!paged.items.length
        ? ['暂无可管理的表情包。']
        : paged.items.map((pack) => `${pack.title} · ${pack.assignments.filter((a) => a.assigned).length}/${pack.assignments.length} 个账号已关联`)),
    ]
    const rows: IMInlineKeyboard['rows'] = paged.items.map((pack, index) => ({
      buttons: [cb(`📦 ${truncate(pack.title, 36)}`, `pack:${paged.page}:${index}`, { providerId: pack.providerId, packId: pack.packId })],
    }))
    rows.push(...pageKeyboardRows('stickers', paged.page, paged.pages))
    return { text: lines.join('\n'), keyboard: { rows } }
  }

  const stickerPackView = (session: PlatformSession, providerId: string, packId: string): BotView => {
    const snapshot = management.stickers(scope(session))
    const pack = snapshot.packs.find((item) => item.providerId === providerId && item.packId === packId)
    if (!pack) throw new BridgeManagementError('STICKER_PACK_NOT_FOUND', '表情包不存在，请刷新后重试。')
    const accounts = new Map(snapshot.accounts.map((account) => [account.platformSessionId, account.displayName]))
    const nameOf = (id: string) => accounts.get(id) ?? id
    const lines = [
      pack.title, `Provider：${pack.providerId}`, `Pack：${pack.packId}`,
      ...(pack.count === undefined ? [] : [`数量：${pack.count}`]), '',
      ...pack.assignments.map((a) => `${a.assigned ? '✅' : '⬜'} ${nameOf(a.platformSessionId)}${a.automatic ? '（固有）' : ''}`),
    ]
    const rows: IMInlineKeyboard['rows'] = pack.assignments.map((a, index) => ({
      buttons: [cb(
        `${a.assigned ? '取消' : '关联'} · ${truncate(nameOf(a.platformSessionId), 28)}`,
        `toggle:${index}`,
        { providerId: pack.providerId, packId: pack.packId, platformSessionId: a.platformSessionId },
        a.automatic ? undefined : a.assigned ? 'danger' : 'success',
      )],
    }))
    rows.push({ buttons: [cb('⬅️ 返回表情包', 'stickers', { page: 0 })] })
    return { text: lines.join('\n'), keyboard: { rows } }
  }

  const toggleStickerView = async (session: PlatformSession, providerId: string, packId: string, targetSessionId: string): Promise<BotView> => {
    if (!canAccess(session, targetSessionId)) throw new SystemPeerCallbackError('CHAT_ADMIN_REQUIRED')
    const pack = management.stickers(scope(session)).packs.find((item) => item.providerId === providerId && item.packId === packId)
    const assignment = pack?.assignments.find((item) => item.platformSessionId === targetSessionId)
    if (!pack || !assignment) throw new BridgeManagementError('STICKER_ACCOUNT_NOT_FOUND', '表情包或目标账号不存在，请刷新后重试。')
    if (assignment.automatic && assignment.assigned) throw new BridgeManagementError('STICKER_ASSIGNMENT_AUTOMATIC', '账号固有表情包不能取消关联。')
    await management.setStickerPackAssigned(targetSessionId, providerId, packId, !assignment.assigned)
    return stickerPackView(session, providerId, packId)
  }

  const refreshView = async (): Promise<BotView> => {
    await management.refresh()
    await management.refreshStickers()
    const view = await statusView()
    return { ...view, text: `刷新完成。\n\n${view.text}` }
  }

  const approveView = (session: PlatformSession, args: string[]): BotView => {
    if (args.length !== 2) return { text: '用法：/approve <平台ID> <登录令牌>', keyboard: backKeyboard('usage') }
    const [platformId, token] = args as [string, string]
    if (!management.accounts(scope(session)).some((item) => item.platformId === platformId)) {
      throw new BridgeManagementError('PLATFORM_ACCOUNT_UNAVAILABLE', '当前身份无权管理该平台账号。')
    }
    management.approveLoginToken(platformId, token)
    return { text: `已批准 ${platformId} 的登录请求。`, keyboard: backKeyboard('approve') }
  }

  const stickerCommandView = async (session: PlatformSession, args: string[]): Promise<BotView> => {
    if (args.length < 3 || args.length > 4 || (args[2] !== 'on' && args[2] !== 'off')) {
      return { text: '用法：/sticker <providerId> <packId> <on|off> [身份ID]', keyboard: backKeyboard('usage') }
    }
    const targetSessionId = args[3] ?? session.platformSessionId
    if (!canAccess(session, targetSessionId)) {
      throw new BridgeManagementError('STICKER_ACCOUNT_NOT_FOUND', '当前身份无权管理目标账号。')
    }
    await management.setStickerPackAssigned(targetSessionId, args[0]!, args[1]!, args[2] === 'on')
    return stickerPackView(session, args[0]!, args[1]!)
  }

  const dispatch = async (session: PlatformSession, peers: SystemPeerService, action: string, page: number, withHelp = false): Promise<BotView | undefined> => {
    switch (action) {
      case 'menu': return menuView(withHelp)
      case 'status': return statusView()
      case 'accounts': return pagedList('平台账号', '暂无平台账号。', management.accounts(scope(session)), page, 'accounts', (a) => formatAccount(a, showLoginCodes))
      case 'identities': return pagedList('身份列表', '暂无身份。', await management.identities(scope(session)), page, 'identities', (i) => formatIdentity(i, showLoginCodes))
      case 'clients': return pagedList('Telegram 客户端会话', '暂无客户端会话。', await management.clientAuthorizations(scope(session)), page, 'clients', formatClient)
      case 'server': return serverView()
      case 'stickers': return stickersView(session, page)
      case 'bots': return botsView(peers)
      case 'refresh': return refreshView()
    }
  }

  const handleCommand = async (session: PlatformSession, peers: SystemPeerService, input: string): Promise<BotView> => {
    const parsed = parseBotCommand(input)
    if (!parsed) {
      const alias = ALIASES[input.toLocaleLowerCase('zh-CN')]
      return (alias && await dispatch(session, peers, alias, 0))
        ?? { text: `未知命令：${input}\n发送 /help 查看可用命令。`, keyboard: mainKeyboard() }
    }
    const args = parsed.args ? parsed.args.split(/\s+/u) : []
    if (parsed.command === 'approve') return approveView(session, args)
    if (parsed.command === 'sticker') return stickerCommandView(session, args)
    const action = { start: 'menu', help: 'menu', sessions: 'clients', server_json: 'server' }[parsed.command] ?? parsed.command
    return await dispatch(session, peers, action, parsePage(args[0]), parsed.command === 'help')
      ?? { text: `未知命令：${parsed.command}\n发送 /help 查看可用命令。`, keyboard: mainKeyboard() }
  }

  ctx.systemPeer.registerBot({
    id: PLATFORM_ADMIN_CONVERSATION_ID,
    title: 'CrossGram 管理助手',
    username: PLATFORM_ADMIN_USERNAME,
    sourcePlugin: '@mtproto-relay/platform-admin-bot',
    matches: (session) => !allowed.size || allowed.has(session.platformSessionId),
    onBootstrap: ({ session, peer, peers }) =>
      sendView(session, peer, peers, { ...menuView(), metadata: { platformAdminView: 'welcome' } }, `${peer.id}:welcome`),
    onMessage: async ({ session, peer, peers }, message) => {
      if (!message.content.parts.length || message.content.parts.some((part) => part.type !== 'text')) return
      const text = extractPlainText(message).trim()
      if (!text) return
      try {
        await sendView(session, peer, peers, await handleCommand(session, peers, text))
      } catch (error) {
        await sendView(session, peer, peers, errorView(error))
      }
    },
    onCallback: async ({ session, peer, peers }, input) => {
      const button = input.message.content.inlineKeyboard?.rows
        .flatMap((row) => row.buttons)
        .find((candidate) => candidate.type === 'callback' && candidate.data === input.data)
      if (!button || button.type !== 'callback' || !input.data.startsWith(CALLBACK_PREFIX)) {
        throw new SystemPeerCallbackError('DATA_INVALID')
      }
      const action = input.data.slice(CALLBACK_PREFIX.length).split(':')[0]!
      const meta = button.metadata as CallbackMetadata | undefined
      try {
        const view = await (action === 'pack'
          ? (() => { const m = requiredMeta(meta, 'providerId', 'packId'); return stickerPackView(session, m.providerId, m.packId) })()
          : action === 'toggle'
            ? (() => { const m = requiredMeta(meta, 'providerId', 'packId', 'platformSessionId'); return toggleStickerView(session, m.providerId, m.packId, m.platformSessionId) })()
            : dispatch(session, peers, action, meta?.page ?? 0))
        if (!view) throw new SystemPeerCallbackError('DATA_INVALID')
        await sendView(session, peer, peers, view)
        return { message: CALLBACK_TOASTS[action] ?? '已打开', cacheTime: 0 }
      } catch (error) {
        const view = errorView(error)
        await sendView(session, peer, peers, view)
        return { alert: true, message: view.text, cacheTime: 0 }
      }
    },
  })
}

async function sendView(
  session: PlatformSession, { id: peerId, conversation }: SystemPeer, peers: SystemPeerService,
  view: BotView, id = `${peerId}:reply:${randomUUID()}`,
): Promise<void> {
  // SystemPeerService.reply omits inlineKeyboard; emit directly so every admin view keeps its buttons.
  await peers.emit(session, {
    type: 'message',
    conversation,
    message: {
      id, conversationId: peerId, senderId: peerId,
      sender: { id: peerId, firstName: conversation.title, username: PLATFORM_ADMIN_USERNAME, metadata: conversation.metadata },
      content: { parts: [{ type: 'text', text: view.text, entities: view.entities }], inlineKeyboard: view.keyboard },
      timestamp: unixNow(), outgoing: false, metadata: { platformAdmin: true, ...view.metadata },
    },
  })
}

const cb = (
  text: string, data: string, metadata: CallbackMetadata = {}, style?: 'primary' | 'danger' | 'success',
): Extract<IMInlineKeyboardButton, { type: 'callback' }> => ({
  type: 'callback', text, data: `${CALLBACK_PREFIX}${data}`, metadata, style,
})

const backKeyboard = (source: string): IMInlineKeyboard => ({
  rows: [{ buttons: [cb('⬅️ 返回菜单', `menu:${source}`)] }],
})

function pageKeyboardRows(action: string, page: number, pages: number): IMInlineKeyboard['rows'] {
  const nav: IMInlineKeyboardButton[] = [
    ...(page > 0 ? [cb('⬅️ 上一页', `${action}:prev`, { page: page - 1 })] : []),
    ...(page + 1 < pages ? [cb('下一页 ➡️', `${action}:next`, { page: page + 1 })] : []),
  ]
  return [...(nav.length ? [{ buttons: nav }] : []), { buttons: [cb('🏠 返回菜单', `menu:${action}`)] }]
}

function paginate<T>(items: T[], requestedPage: number, pageSize: number) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize))
  const page = Math.max(0, Math.min(pages - 1, requestedPage))
  return { items: items.slice(page * pageSize, (page + 1) * pageSize), page, pages }
}

function parsePage(value: string | undefined): number {
  const n = value ? Number(value) : 0
  return Number.isInteger(n) && n > 0 ? n - 1 : 0
}

function requiredMeta<T extends keyof CallbackMetadata>(
  metadata: CallbackMetadata | undefined, ...keys: T[]
): CallbackMetadata & Record<T, string> {
  if (!metadata || keys.some((key) => typeof metadata[key] !== 'string' || !metadata[key])) {
    throw new SystemPeerCallbackError('DATA_INVALID')
  }
  return metadata as CallbackMetadata & Record<T, string>
}

const formatAccount = (account: PlatformAccountView, showLoginCode: boolean): string => [
  `${account.status === 'ready' ? '✅' : account.status === 'error' ? '❌' : '⏳'} ${account.displayName || account.platformId}`,
  `平台：${account.platformId}（${account.platformKind}） · ${ACCOUNT_STATUS[account.status]}`,
  account.username && `账号：@${account.username}`,
  account.userId && `用户 ID：${account.userId}`,
  account.virtualPhone && `虚拟号码：${account.virtualPhone}`,
  showLoginCode && account.loginCode && `登录码：${account.loginCode}（${account.remainingSeconds ?? 0}s）`,
  account.error && `错误：${account.error}`,
].filter(Boolean).join('\n')

function formatIdentity(identity: BridgeManagementIdentity, showLoginCode: boolean): string {
  const remaining = identity.loginCodeValidUntil ? Math.max(0, Math.ceil((identity.loginCodeValidUntil - Date.now()) / 1_000)) : 0
  return [
    `${identity.active ? '✅' : '⏸️'} ${identity.platformId} / ${identity.userId}`,
    `身份 ID：${identity.platformSessionId}`,
    `虚拟号码：${identity.virtualPhone ?? '未分配'}`,
    `绑定：${identity.authBindingCount} · 客户端：${identity.clientAuthorizationCount}`,
    showLoginCode && identity.loginCode && `登录码：${identity.loginCode}（${remaining}s）`,
  ].filter(Boolean).join('\n')
}

const formatClient = (client: BridgeManagementClientAuthorization): string => [
  `${client.unconfirmed ? '⚠️' : '✅'} ${client.deviceModel || client.appName}`,
  `${client.appName} ${client.appVersion} · ${client.platform} ${client.systemVersion}`,
  `IP：${client.ip}${client.country ? ` · ${client.country}` : ''}${client.region ? ` / ${client.region}` : ''}`,
  `最近活动：${formatDate(client.dateActive * 1_000)}`,
  `Auth：${truncate(client.authKeyId, 16)}`,
].join('\n')

const formatBot = (bot: SystemBot): string => [
  `🤖 ${bot.title}`, `账号：@${bot.username}`, `来源：${bot.sourcePlugin}`, `https://t.me/${bot.username}`,
].join('\n')

const formatDuration = (seconds: number): string => [
  Math.floor(seconds / 86_400) && `${Math.floor(seconds / 86_400)}天`,
  Math.floor(seconds % 86_400 / 3_600) && `${Math.floor(seconds % 86_400 / 3_600)}小时`,
  `${Math.floor(seconds % 3_600 / 60)}分钟`,
].filter(Boolean).join(' ')

const formatDate = (timestamp: number): string => new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
const truncate = (value: string, length: number): string => value.length <= length ? value : `${value.slice(0, Math.max(1, length - 1))}…`
