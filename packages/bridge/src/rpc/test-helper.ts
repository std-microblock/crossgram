import { Context } from 'cordis'
import Database, { type Database as DatabaseService } from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import { BlockedPeerStore } from '../blocked-peers.js'
import { DialogFolderStore } from '../dialog-folders.js'
import { DraftStore } from '../draft-store.js'
import { MessageStore } from '../message-store.js'
import { defineModels } from '../models.js'
import { NotificationSettingsStore } from '../notification-settings.js'
import type { IMConversation, IMConversationState, IMDialog, IMPlatform, PlatformSyncCapabilities } from '../platform.js'
import { SyncEngine, type SyncEngineOptions } from '../sync-engine.js'
import { ConfigSyncPolicyResolver, normalizeSyncConfig, type SyncConfig } from '../sync-policy.js'

export interface TestDialogStore {
  ctx: Context
  database: Context['database']
  store: MessageStore
  dispose(): Promise<void>
}

export async function createTestDialogStore(): Promise<TestDialogStore> {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise((resolve) => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  return {
    ctx,
    database: ctx.database,
    store: new MessageStore(ctx.database),
    async dispose() {
      for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
    },
  }
}

export const QQ_TEST_SYNC_CAPABILITIES: PlatformSyncCapabilities = {
  mute: { read: true, write: true, events: true, group: true },
  archive: { read: true, write: true, events: true, group: true, couplesArchiveWithMute: true },
}

export function qqGroupStateFromConversation(conversation: IMConversation): IMConversationState | undefined {
  if (conversation.kind !== 'group') return
  const mask = conversation.metadata?.qqGroupMsgMask
  if (mask === 1) return { mute: { muted: false }, archived: false }
  if (mask === 2) return { mute: { muted: true }, archived: true }
  if (mask === 3) return { mute: { muted: true }, archived: true, remoteShield: true }
  if (mask === 4) return { mute: { muted: true }, archived: false }
}

export function withQqMaskStates<T extends IMDialog>(dialogs: readonly T[]): T[] {
  return dialogs.map((dialog) => {
    const state = dialog.state ?? qqGroupStateFromConversation(dialog.conversation)
    return state ? { ...dialog, state } : dialog
  })
}

export function createTestSyncEngine(options: {
  database: DatabaseService
  platform: IMPlatform<any>
  store: MessageStore
  notificationSettings?: NotificationSettingsStore
  dialogFolders?: DialogFolderStore
  blockedPeers?: BlockedPeerStore
  drafts?: DraftStore
  syncConfig?: Partial<SyncConfig>
  updates?: SyncEngineOptions['updates']
  now?: () => number
  schedule?: SyncEngineOptions['schedule']
}) {
  const notificationSettings = options.notificationSettings ?? new NotificationSettingsStore(options.database, true)
  const dialogFolders = options.dialogFolders ?? new DialogFolderStore(options.database)
  const blockedPeers = options.blockedPeers ?? new BlockedPeerStore(options.database)
  const drafts = options.drafts ?? new DraftStore(options.database)
  const config = normalizeSyncConfig(options.syncConfig)
  const sync = new SyncEngine({
    database: options.database,
    platforms: { get: () => options.platform, require: () => options.platform },
    store: options.store,
    policy: new ConfigSyncPolicyResolver(() => config),
    notificationSettings,
    dialogFolders,
    blockedPeers,
    drafts,
    updates: options.updates,
    now: options.now,
    schedule: options.schedule,
  })
  return { sync, notificationSettings, dialogFolders, blockedPeers, drafts, config }
}
