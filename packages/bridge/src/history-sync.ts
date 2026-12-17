import { Service, type Context } from 'cordis'
import type { MessageStore } from './message-store.js'
import { messageNativeSequence } from './message-id.js'
import { PlatformDataService, type HistoryBackfillPage } from './platform-data.js'
import type { ActivePlatformSession, IMPlatformService } from './platform-service.js'
import type { IMConversationKind, IMHistoryQuery, JsonObject } from './platform.js'
import { isLocalOnlyConversation } from './request-inbox.js'

declare module 'cordis' {
  interface Context {
    historySync: HistorySyncService
  }
}

export interface StoredMessageAnchor {
  id: string
  timestamp: number
  sequence?: number
}

export interface HistorySyncConversation {
  conversationId: string
  kind: IMConversationKind
  title: string
  localOnly: boolean
  lastMessage?: StoredMessageAnchor
}

/** Background RPCs polled by idle clients that should not mark a session busy. */
const PASSIVE_RPC_PREFIXES = ['updates.', 'help.', 'langpack.', 'stories.']
const PASSIVE_RPC_METHODS = new Set([
  'account.updateStatus', 'ping', 'ping_delay_disconnect',
  'account.getNotifySettings', 'account.getNotifyExceptions',
  'account.getAutoDownloadSettings', 'account.getGlobalPrivacySettings',
  'messages.getDialogFilters', 'messages.getPeerDialogs', 'messages.getSavedDialogs',
  'messages.getMessagesReactions', 'messages.getTopReactions',
  'messages.getAvailableReactions', 'messages.getRecentReactions', 'messages.readReactions',
  'messages.getMessagesViews', 'contacts.getContacts', 'contacts.getBlocked',
  'crossgram.getFileUrl', 'upload.getFile', 'upload.getFileHashes',
])

export function isPassiveRpc(method: string | undefined): boolean {
  return !method || PASSIVE_RPC_METHODS.has(method) || PASSIVE_RPC_PREFIXES.some((prefix) => method.startsWith(prefix))
}

function toAnchor(message: { id: string, timestamp: number, nativeSequence?: string | number, metadata?: JsonObject }): StoredMessageAnchor {
  const sequence = messageNativeSequence(message)
  return { id: message.id, timestamp: message.timestamp, ...(sequence !== undefined ? { sequence } : {}) }
}

export class HistorySyncService extends Service {
  private readonly _activity = new Map<string, number>()

  constructor(
    ctx: Context,
    private readonly _store: MessageStore,
    private readonly _platforms: IMPlatformService,
    private readonly _now: () => number = Date.now,
  ) {
    super(ctx, 'historySync')
  }

  touch(platformSessionId: string, method?: string): void {
    if (!isPassiveRpc(method)) this._activity.set(platformSessionId, this._now())
  }

  lastActivityAt(platformSessionId: string): number | undefined { return this._activity.get(platformSessionId) }
  sessions(): ActivePlatformSession[] { return this._platforms.sessions }
  supportsHistory(b: ActivePlatformSession): boolean { return b.platform.capabilities.history && typeof b.platform.getHistory === 'function' }
  supportsSequenceHistory(b: ActivePlatformSession): boolean { return b.platform.capabilities.sequenceHistory === 'group' && this.supportsHistory(b) }

  async listConversations(platformSessionId: string): Promise<HistorySyncConversation[]> {
    const output: HistorySyncConversation[] = []
    const seen = new Set<string>()
    let afterConversationId: string | undefined
    for (;;) {
      const dialogs = await this._store.listDialogs(platformSessionId, { limit: 200, afterConversationId })
      if (!dialogs.length) break
      for (const { conversation, lastMessage } of dialogs) {
        if (seen.has(conversation.id)) continue
        seen.add(conversation.id)
        output.push({
          conversationId: conversation.id,
          kind: conversation.kind,
          title: conversation.title,
          localOnly: isLocalOnlyConversation(conversation),
          ...(lastMessage ? { lastMessage: toAnchor(lastMessage) } : {}),
        })
      }
      const last = dialogs.at(-1)!.conversation.id
      if (dialogs.length < 200 || last === afterConversationId) break
      afterConversationId = last
    }
    return output
  }

  readStoredSequences(
    platformSessionId: string,
    conversationId: string,
    options: { below?: number, limit: number },
  ): Promise<number[]> {
    return this._store.readNativeSequences(platformSessionId, conversationId, options)
  }

  async oldestStoredMessage(platformSessionId: string, conversationId: string): Promise<StoredMessageAnchor | undefined> {
    const [oldest] = await this._store.readHistory(platformSessionId, conversationId, { limit: 1, order: 'asc' })
    return oldest ? toAnchor(oldest) : undefined
  }

  backfill(
    binding: Pick<ActivePlatformSession, 'platform' | 'session'>,
    conversationId: string,
    query: IMHistoryQuery,
  ): Promise<HistoryBackfillPage> {
    return new PlatformDataService(binding.platform, binding.session, this._store).backfillHistory(conversationId, query)
  }

  findSession(platformSessionId: string): ActivePlatformSession | undefined {
    return this._platforms.sessions.find((binding) => binding.session.platformSessionId === platformSessionId)
  }
}
