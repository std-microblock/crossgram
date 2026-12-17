import z from 'schemastery'
import type { IMConversationKind, PlatformSession } from './platform.js'

export const SYNC_FEATURES = [
  'readState',
  'unreadMentions',
  'unreadMark',
  'mute',
  'archive',
  'pin',
  'folders',
  'block',
  'favoriteStickers',
  'drafts',
] as const

export type SyncFeature = (typeof SYNC_FEATURES)[number]

export type SyncConfig = Record<SyncFeature, boolean>

export const DEFAULT_SYNC_CONFIG: Readonly<SyncConfig> = Object.freeze({
  readState: true,
  unreadMentions: true,
  unreadMark: true,
  mute: true,
  archive: true,
  pin: true,
  folders: false,
  block: true,
  favoriteStickers: true,
  drafts: false,
})

const SYNC_FEATURE_DESCRIPTIONS: Record<SyncFeature, string> = {
  readState: '双向同步已读位点与未读红点数',
  unreadMentions: '同步未读 @ 提及计数与清理状态',
  unreadMark: '双向同步手动标记未读状态',
  mute: '双向同步会话静音与免打扰状态',
  archive: '双向同步会话归档状态（如 QQ 群助手、Matrix 低优先级）',
  pin: '双向同步主列表会话置顶状态',
  folders: '双向同步平台分组/文件夹与 Telegram 文件夹',
  block: '双向同步拉黑/屏蔽列表（关闭后仅在 Telegram 本地隐藏）',
  favoriteStickers: '双向同步平台收藏表情（关闭后仅使用 Telegram 本地收藏）',
  drafts: '双向同步纯文本与回复草稿',
}

export interface SyncDecision {
  readonly pull: boolean
  readonly push: boolean
}

export interface SyncPolicyScope {
  readonly conversationId?: string
  readonly conversationKind?: IMConversationKind
  readonly folderId?: number
}

export interface SyncPolicyResolver {
  resolve(session: PlatformSession, feature: SyncFeature, scope?: SyncPolicyScope): SyncDecision
}

export function normalizeSyncConfig(
  input?: Partial<SyncConfig>,
  defaults: Partial<SyncConfig> = {},
): SyncConfig {
  const out = {} as SyncConfig
  for (const feature of SYNC_FEATURES) {
    out[feature] = input?.[feature] ?? defaults[feature] ?? DEFAULT_SYNC_CONFIG[feature]
  }
  return out
}

export function createSyncConfigSchema(defaults: Partial<SyncConfig> = {}) {
  const resolvedDefaults = normalizeSyncConfig(undefined, defaults)
  return z.object({
    readState: z.boolean().default(resolvedDefaults.readState).description(SYNC_FEATURE_DESCRIPTIONS.readState),
    unreadMentions: z.boolean().default(resolvedDefaults.unreadMentions).description(SYNC_FEATURE_DESCRIPTIONS.unreadMentions),
    unreadMark: z.boolean().default(resolvedDefaults.unreadMark).description(SYNC_FEATURE_DESCRIPTIONS.unreadMark),
    mute: z.boolean().default(resolvedDefaults.mute).description(SYNC_FEATURE_DESCRIPTIONS.mute),
    archive: z.boolean().default(resolvedDefaults.archive).description(SYNC_FEATURE_DESCRIPTIONS.archive),
    pin: z.boolean().default(resolvedDefaults.pin).description(SYNC_FEATURE_DESCRIPTIONS.pin),
    folders: z.boolean().default(resolvedDefaults.folders).description(SYNC_FEATURE_DESCRIPTIONS.folders),
    block: z.boolean().default(resolvedDefaults.block).description(SYNC_FEATURE_DESCRIPTIONS.block),
    favoriteStickers: z.boolean().default(resolvedDefaults.favoriteStickers).description(SYNC_FEATURE_DESCRIPTIONS.favoriteStickers),
    drafts: z.boolean().default(resolvedDefaults.drafts).description(SYNC_FEATURE_DESCRIPTIONS.drafts),
  }).description('与上游平台的状态双向同步开关').default(resolvedDefaults)
}

export class ConfigSyncPolicyResolver implements SyncPolicyResolver {
  constructor(private readonly _configFor: (platformId: string) => Readonly<SyncConfig>) {}

  resolve(session: PlatformSession, feature: SyncFeature, _scope?: SyncPolicyScope): SyncDecision {
    const enabled = this._configFor(session.platformId)[feature]
    return { pull: enabled, push: enabled }
  }
}

export const MUTE_FOREVER_SECONDS = 0x7fffffff
const PERMANENT_MUTE_MARGIN_SECONDS = 86_400
const PERMANENT_MUTE_HORIZON_SECONDS = 365 * 86_400

export function isPermanentMute(muteUntil: number, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return muteUntil >= MUTE_FOREVER_SECONDS - PERMANENT_MUTE_MARGIN_SECONDS
    || muteUntil - nowSeconds > PERMANENT_MUTE_HORIZON_SECONDS
}

export function isMutedAt(muteUntil: number | undefined, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return typeof muteUntil === 'number' && muteUntil > nowSeconds
}
