import type { Database } from '@cordisjs/plugin-database'
import type { Context } from 'cordis'
import type { Entry } from 'cordis-webui-react'
import type { tl } from '@mtcute/core'
import {
  LOGIN_CODE_PERIOD_SECONDS, generateSrpVerifier, getLoginCodeState, isValidSrpVerifier, parseTelegramLoginToken,
  type LoginTokenStore,
} from './auth.js'
import type {
  BridgeDashboardData, CrossGramServerConfig, PlatformAccountStatus, PlatformAccountView,
  StickerDashboardAccount, StickerDashboardPack,
} from './dashboard-types.js'
import { BridgeManagementError, type BridgeManagementSource } from './management-service.js'
import { PlatformAccountProvisioner, type ProvisionedPlatformAccount } from './platform-account.js'
import type { IMPlatformService } from './platform-service.js'
import type { PlatformSubscriptionManager } from './platform-subscriptions.js'
import type { IMPlatform, PlatformSession } from './platform.js'
import {
  isAutomaticallyAssociated, providerBelongsToAccount,
  type IMStickerPackSummary, type IMStickerService, type StickerProviderContext,
} from './sticker-provider.js'
import type { StickerRpc } from './sticker-rpc.js'
import type { SystemPeerService } from './system-peer.js'
import { unixNow } from './util/async.js'
import { decodeUtf8Fatal, hexToBytes, readCappedBody } from './util/bytes.js'
import { formatError, paginate, userDisplayName } from './util/json.js'

export type * from './dashboard-types.js'

const MAX_AVATAR_BYTES = 8 * 1024 * 1024
const MAX_LOGIN_TOKEN_LENGTH = 256
const MAX_STICKER_PAGES = 100
const TOTP_PERIOD_MS = LOGIN_CODE_PERIOD_SECONDS * 1_000
const DASHBOARD_ROUTES = ['/platform-accounts', '/sticker-packs', '/bots']

export interface StickerDashboardSourceAccount {
  view: StickerDashboardAccount
  session: PlatformSession
}

export interface RegisterDashboardOptions {
  ctx: Context
  platforms: IMPlatformService
  stickers: IMStickerService
  systemPeers: SystemPeerService
  stickerRpcFor: (platform: IMPlatform, session: PlatformSession) => StickerRpc
  loginTokens: LoginTokenStore
  subscriptions: PlatformSubscriptionManager
  serverHost: string
  serverPort: number
  apiPrefix: string
}

export interface DashboardController {
  readonly managementSource: BridgeManagementSource
  provision(platformId: string): Promise<void>
  removePlatform(platformId: string): void
  publishAccounts(now?: number): void
  publishStickerPacks(now?: number): Promise<void>
}

export function makeCrossGramServerConfig(
  host: string,
  port: number,
  publicKeyPem: string,
): CrossGramServerConfig {
  return {
    name: 'CrossGram',
    enable_special_config: false,
    host,
    port,
    rsa_key: publicKeyPem.trim(),
    dcs: Array.from({ length: 5 }, (_, index) => ({ id: index + 1, ip: host, port })),
  }
}

export function makePlatformAccountView(
  platformId: string,
  platformKind: string,
  account: ProvisionedPlatformAccount,
  apiPrefix: string,
  now = Date.now(),
): PlatformAccountView {
  const code = getLoginCodeState(account.auth.totpSecret, now)
  const { profile } = account
  return {
    platformId,
    platformKind,
    status: 'ready',
    displayName: [profile.firstName, profile.lastName].filter(Boolean).join(' '),
    firstName: profile.firstName,
    lastName: profile.lastName,
    username: profile.username,
    userId: profile.id,
    avatarUrl: profile.avatar
      ? `${apiPrefix}/platforms/${encodeURIComponent(platformId)}/avatar?v=${encodeURIComponent(profile.avatar.id)}`
      : undefined,
    virtualPhone: `+${account.auth.virtualPhone}`,
    loginCode: code.code,
    validUntil: code.validUntil,
    remainingSeconds: code.remainingSeconds,
    hasPassword: isValidSrpVerifier(account.auth.passwordSrp),
  }
}

export function makeUnavailableAccountView(
  platformId: string,
  platformKind: string,
  status: Exclude<PlatformAccountStatus, 'ready'>,
  error?: unknown,
): PlatformAccountView {
  return {
    platformId,
    platformKind,
    status,
    error: error instanceof Error ? error.message : error ? String(error) : undefined,
  }
}

export async function collectStickerDashboard(
  database: Database,
  stickers: Pick<IMStickerService, 'entries'>,
  accounts: StickerDashboardSourceAccount[],
): Promise<{ accounts: StickerDashboardAccount[], packs: StickerDashboardPack[] }> {
  const rows = await database.get('mtproto_sticker_set_install', {})
  const rowByKey = new Map(rows.map((row) => [
    assignmentKey(row.platformSessionId, row.providerId, row.providerPackId), row,
  ]))
  const packs: StickerDashboardPack[] = []

  for (const [providerId, provider] of stickers.entries) {
    const source = accounts.find(({ view }) => providerBelongsToAccount(provider, view.platformId, view.platformKind))
    if (!source) continue
    const context: StickerProviderContext = { session: source.session, platformKind: source.view.platformKind }
    const listed: IMStickerPackSummary[] = []
    let pages = 0
    await paginate(
      (cursor) => provider.listPacks(context, { cursor, limit: 200 }),
      (page) => {
        if (++pages > MAX_STICKER_PAGES) throw new Error(`sticker pack pagination exceeded ${MAX_STICKER_PAGES} pages`)
        listed.push(...page.packs)
      },
    )
    for (const pack of listed) {
      packs.push({
        providerId,
        packId: pack.packId,
        title: pack.title,
        count: pack.count,
        version: pack.version,
        sourcePlatformId: source.view.platformId,
        sourcePlatformSessionId: source.view.platformSessionId,
        assignments: accounts.map(({ view }) => {
          const automatic = isAutomaticallyAssociated(provider, pack, view.platformId)
          const row = rowByKey.get(assignmentKey(view.platformSessionId, providerId, pack.packId))
          return {
            platformSessionId: view.platformSessionId,
            automatic,
            assigned: automatic || (Boolean(row) && !row!.uninstalled),
          }
        }),
      })
    }
  }

  packs.sort((left, right) => left.title.localeCompare(right.title, 'zh-CN')
    || left.providerId.localeCompare(right.providerId)
    || left.packId.localeCompare(right.packId))
  return { accounts: accounts.map(({ view }) => view), packs }
}

export function registerDashboard(options: RegisterDashboardOptions): DashboardController {
  const {
    ctx, platforms, stickers, systemPeers, stickerRpcFor, loginTokens, subscriptions,
    serverHost, serverPort, apiPrefix,
  } = options
  const logger = ctx.logger('bridge')
  const provisioner = new PlatformAccountProvisioner(ctx.database)
  const provisionedAccounts = new Map<string, ProvisionedPlatformAccount>()
  const accountErrors = new Map<string, unknown>()
  let publishedStickerPacks: StickerDashboardPack[] = []
  let entry: Entry<BridgeDashboardData> | undefined

  const mutate = (fn: (value: BridgeDashboardData) => void): void => {
    if (entry) entry.mutate(fn)
    else fn(dashboard)
  }

  const currentAccounts = (now = Date.now()): PlatformAccountView[] => platforms.ids.sort().map((platformId) => {
    const platform = platforms.require(platformId)
    const kind = platform.platformKind ?? platformId
    const account = provisionedAccounts.get(platformId)
    if (account) return makePlatformAccountView(platformId, kind, account, apiPrefix, now)
    if (!platform.getAccount) return makeUnavailableAccountView(platformId, kind, 'unsupported')
    const error = accountErrors.get(platformId)
    return makeUnavailableAccountView(platformId, kind, error ? 'error' : 'loading', error)
  })

  const publishAccounts = (now = Date.now()): void => {
    mutate((value) => {
      value.updatedAt = now
      value.accounts = currentAccounts(now)
    })
  }

  const stickerSourceAccounts = (): StickerDashboardSourceAccount[] => [...provisionedAccounts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([platformId, account]) => {
      const platform = platforms.require(platformId)
      return {
        session: account.session,
        view: {
          platformId,
          platformSessionId: account.session.platformSessionId,
          platformKind: platform.platformKind ?? platformId,
          displayName: userDisplayName(account.profile),
          username: account.profile.username,
          userId: account.profile.id,
        },
      }
    })

  /** 告知目标账号已连上的客户端表情包归属变更，避免必须重新登录才刷新列表。 */
  const announceStickerPackAssigned = async (
    platformSessionId: string,
    providerId: string,
    packId: string,
    assigned: boolean,
  ): Promise<void> => {
    const binding = platforms.findSession(platformSessionId)
    if (!binding) return
    const bindings = await ctx.database.get('mtproto_auth_binding', { platformSessionId })
    if (!bindings.length) return
    const updates: tl.TypeUpdate[] = []
    if (assigned) {
      try {
        const stickerset = await stickerRpcFor(
          platforms.require(binding.session.platformId),
          binding.session,
        ).makeStickerSetUpdate(providerId, packId)
        if (stickerset) updates.push({ _: 'updateNewStickerSet', stickerset })
      } catch (error) {
        logger.warn('failed to project sticker set %s/%s: %s', providerId, packId, formatError(error))
      }
    }
    updates.push({ _: 'updateStickerSets' })
    const date = unixNow()
    for (const row of bindings) {
      const authKeyId = hexToBytes(row.authKeyId)
      for (const update of updates) {
        ctx.mtproto.sendUpdateToAuthKey(authKeyId, { _: 'updateShort', update, date })
      }
    }
  }

  const publishStickerPacks = async (now = Date.now()): Promise<void> => {
    const snapshot = await collectStickerDashboard(ctx.database, stickers, stickerSourceAccounts())
    publishedStickerPacks = snapshot.packs
    mutate((value) => {
      value.stickerUpdatedAt = now
      value.stickerAccounts = snapshot.accounts
      value.stickerPacks = snapshot.packs
    })
  }

  const publishBots = async (now = Date.now()): Promise<void> => {
    const bots = await systemPeers.listBots()
    mutate((value) => {
      value.botUpdatedAt = now
      value.bots = bots
    })
  }

  const assignStickerPack = async (
    platformSessionId: string,
    providerId: string,
    packId: string,
    assigned: boolean,
  ): Promise<void> => {
    const pack = publishedStickerPacks.find((item) => item.providerId === providerId && item.packId === packId)
    if (!pack) throw new BridgeManagementError('STICKER_PACK_NOT_FOUND', '表情包不存在，请刷新后重试。')
    const assignment = pack.assignments.find((item) => item.platformSessionId === platformSessionId)
    if (!assignment) throw new BridgeManagementError('STICKER_ACCOUNT_NOT_FOUND', '目标账号不存在，请刷新后重试。')
    if (!assigned && assignment.automatic) {
      throw new BridgeManagementError('STICKER_ASSIGNMENT_AUTOMATIC', '账号固有表情包不能取消关联。')
    }
    await stickers.setPackAssigned(platformSessionId, providerId, packId, assigned)
    await publishStickerPacks()
    await announceStickerPackAssigned(platformSessionId, providerId, packId, assigned)
  }

  const approveLoginToken = (platformId: string, token: string): void => {
    if (typeof platformId !== 'string' || typeof token !== 'string' || token.length > MAX_LOGIN_TOKEN_LENGTH) {
      throw new BridgeManagementError('AUTH_TOKEN_INVALID')
    }
    const parsed = parseTelegramLoginToken(token)
    if (!parsed) throw new BridgeManagementError('AUTH_TOKEN_INVALID')
    const account = provisionedAccounts.get(platformId)
    if (!account) throw new BridgeManagementError('PLATFORM_ACCOUNT_UNAVAILABLE')
    const authKeyId = loginTokens.approve(parsed, {
      platformId: account.session.platformId,
      platformSessionId: account.session.platformSessionId,
    })
    if (!authKeyId) throw new BridgeManagementError('AUTH_TOKEN_INVALID')
    ctx.mtproto.sendLoginTokenUpdateToAuthKey(authKeyId, parsed)
  }

  const provision = async (platformId: string): Promise<void> => {
    const platform = platforms.get(platformId)
    if (!platform?.getAccount) return
    try {
      const provisioned = await provisioner.provision(platformId, platform)
      if (!provisioned) return
      provisionedAccounts.set(platformId, provisioned)
      accountErrors.delete(platformId)
      publishAccounts()
      await subscriptions.ensure(provisioned.session)
      platforms.activateSession(platformId, platform, provisioned.session)
    } catch (error) {
      platforms.deactivateSession(platformId, platform)
      provisionedAccounts.delete(platformId)
      accountErrors.set(platformId, error)
      publishAccounts()
      throw error
    }
  }

  const removePlatform = (platformId: string): void => {
    provisionedAccounts.delete(platformId)
    accountErrors.delete(platformId)
    publishAccounts()
    void publishStickerPacks().catch((error) =>
      logger.warn('failed to refresh sticker dashboard: %s', formatError(error)))
  }

  const dashboard: BridgeDashboardData = {
    accounts: [],
    serverConfig: makeCrossGramServerConfig(serverHost, serverPort, ctx.mtproto.rsaKey.publicKeyPem),
    updatedAt: Date.now(),
    stickerAccounts: [],
    stickerPacks: [],
    stickerUpdatedAt: Date.now(),
    bots: [],
    botUpdatedAt: Date.now(),
    async refresh() {
      await ctx.database.prepared()
      await Promise.allSettled(platforms.ids.map((platformId) => provision(platformId)))
      publishAccounts()
      await publishStickerPacks()
      await publishBots()
    },
    async refreshStickerPacks() {
      await ctx.database.prepared()
      await publishStickerPacks()
    },
    async refreshBots() {
      await publishBots()
    },
    setStickerPackAssigned: assignStickerPack,
    async setLoginPassword(platformId, password) {
      const [auth] = await ctx.database.get('mtproto_auth_session', { platformId })
      if (!auth) throw new Error('目标账号不存在，请刷新后重试。')
      if (password !== null && password.trim().length < 1) throw new Error('密码不能为空。')
      await ctx.database.set('mtproto_auth_session', { id: auth.id }, {
        passwordSrp: password === null ? null : await generateSrpVerifier(password),
      })
      await dashboard.refresh()
    },
    async approveLoginToken(platformId, token) {
      approveLoginToken(platformId, token)
    },
  }

  ctx.on('im-sticker/change', () => {
    void publishStickerPacks().catch((error) => logger.warn('sticker dashboard refresh failed: %s', formatError(error)))
  })
  ctx.on('system-peer/change', () => {
    void publishBots().catch((error) => logger.warn('bot dashboard refresh failed: %s', formatError(error)))
  })

  ctx.inject(['webui'], (wctx) => {
    const now = Date.now()
    dashboard.updatedAt = now
    dashboard.accounts = currentAccounts(now)
    const mounted = wctx.webui.addEntry({
      baseUrl: import.meta.url,
      source: '../client/index.ts',
      manifest: '../dist/manifest.json',
      routes: DASHBOARD_ROUTES,
    }, dashboard)
    entry = mounted
    let cancelTimer: (() => void) | undefined
    const scheduleNextCode = () => {
      cancelTimer?.()
      const delay = Math.max(1, TOTP_PERIOD_MS - (Date.now() % TOTP_PERIOD_MS))
      cancelTimer = wctx.timeout(() => {
        cancelTimer = undefined
        if (mounted.hasSubscribers) publishAccounts()
        scheduleNextCode()
      }, delay)
    }
    scheduleNextCode()
    wctx.on('webui/connection', () => {
      if (provisionedAccounts.size) publishAccounts()
    })
    void publishBots().catch((error) => logger.warn('bot dashboard refresh failed: %s', formatError(error)))
    wctx.effect(() => () => {
      cancelTimer?.()
      if (entry === mounted) entry = undefined
    }, 'mtproto-bridge.dashboard')
  })

  ctx.inject(['server'], (sctx) => {
    sctx.server.get(`${apiPrefix}/platforms/:platform/avatar`, async (req, res) => {
      const platformId = (req.params as { platform: string }).platform
      const account = provisionedAccounts.get(platformId)
      const platform = platforms.get(platformId)
      const avatar = account?.profile.avatar
      if (!account || !platform?.downloadMedia || !avatar) {
        res.status = 404
        res.json({ error: 'platform avatar not available' })
        return
      }
      if (avatar.size && avatar.size > MAX_AVATAR_BYTES) {
        res.status = 413
        res.json({ error: 'platform avatar is too large' })
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of platform.downloadMedia(account.session, avatar, { limit: MAX_AVATAR_BYTES })) {
        size += chunk.length
        if (size > MAX_AVATAR_BYTES) {
          res.status = 413
          res.json({ error: 'platform avatar is too large' })
          return
        }
        chunks.push(Buffer.from(chunk))
      }
      res.headers.set('content-type', avatar.mimeType ?? 'application/octet-stream')
      res.headers.set('cache-control', 'private, max-age=30')
      res.body = Buffer.concat(chunks)
    })
    sctx.server.post(`${apiPrefix}/login-tokens/:platform/approve`, async (req, res) => {
      let token: unknown
      try {
        const raw = await readCappedBody(req as unknown as Response, MAX_LOGIN_TOKEN_LENGTH)
        token = (JSON.parse(decodeUtf8Fatal(raw)) as { token?: unknown } | null)?.token
      } catch (error) {
        const tooLarge = error instanceof Error && error.message.includes('size limit')
        res.status = tooLarge ? 413 : 400
        res.json({ error: tooLarge ? 'REQUEST_TOO_LARGE' : 'INVALID_REQUEST' })
        return
      }
      try {
        if (typeof token !== 'string') throw new BridgeManagementError('AUTH_TOKEN_INVALID')
        approveLoginToken((req.params as { platform: string }).platform, token)
        res.json({ ok: true })
      } catch (error) {
        if (error instanceof BridgeManagementError) {
          res.status = error.code === 'PLATFORM_ACCOUNT_UNAVAILABLE' ? 404 : 400
          res.json({ error: error.code })
          return
        }
        throw error
      }
    })
  })

  return {
    provision,
    removePlatform,
    publishAccounts,
    publishStickerPacks,
    managementSource: {
      serverConfig: () => dashboard.serverConfig,
      accounts: currentAccounts,
      registeredPlatformIds: () => platforms.ids,
      activeSessions: () => platforms.sessions.map((binding) => binding.session),
      refresh: () => dashboard.refresh(),
      approveLoginToken,
      stickers: () => ({
        accounts: dashboard.stickerAccounts,
        packs: dashboard.stickerPacks,
        updatedAt: dashboard.stickerUpdatedAt,
      }),
      refreshStickers: () => dashboard.refreshStickerPacks(),
      setStickerPackAssigned: assignStickerPack,
    },
  }
}

function assignmentKey(platformSessionId: string, providerId: string, packId: string): string {
  return JSON.stringify([platformSessionId, providerId, packId])
}
