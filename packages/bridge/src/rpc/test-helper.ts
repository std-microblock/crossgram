import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import { MessageStore } from '../message-store.js'
import { defineModels } from '../models.js'
import { MUTE_FOREVER } from '../notification-settings.js'
import type { IMConversation } from '../platform.js'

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

export function groupMaskNotificationPolicy(
  conversation: IMConversation,
): { muteUntil: number, folderId: 0 | 1 } | undefined {
  if (conversation.kind !== 'group') return
  const mask = conversation.metadata?.qqGroupMsgMask
  if (mask === 1) return { muteUntil: 0, folderId: 0 }
  if (mask === 2) return { muteUntil: MUTE_FOREVER, folderId: 1 }
  if (mask === 4) return { muteUntil: MUTE_FOREVER, folderId: 0 }
}
