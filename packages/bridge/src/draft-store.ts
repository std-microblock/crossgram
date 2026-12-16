import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import { __tlReaderMap, __tlWriterMap } from '@mtcute/core/utils.js'
import { TlBinaryReader, TlBinaryWriter } from '@mtcute/tl-runtime'
import { exactArrayBuffer } from './util/bytes.js'

export interface StoredDraft {
  conversationId: string
  topMsgId: number
  draft: tl.RawDraftMessage
}

export function defineDraftModels(ctx: Context): void {
  ctx.model.extend('mtproto_draft', {
    id: 'unsigned', platformSessionId: 'string', platformConversationId: 'text',
    topMsgId: 'unsigned', payload: 'binary', date: 'unsigned',
  }, {
    primary: 'id', autoInc: true,
    unique: [['platformSessionId', 'platformConversationId', 'topMsgId']],
    indexes: ['platformSessionId'],
  })
}

export class DraftStore {
  constructor(private readonly _db: Database) {}

  async get(platformSessionId: string, platformConversationId: string, topMsgId = 0): Promise<StoredDraft | undefined> {
    const [row] = await this._db.get('mtproto_draft', { platformSessionId, platformConversationId, topMsgId })
    return row ? decodeRow(row) : undefined
  }

  async list(platformSessionId: string): Promise<StoredDraft[]> {
    return (await this._db.select('mtproto_draft', { platformSessionId }).orderBy('date', 'desc').execute()).map(decodeRow)
  }

  async pinnedUploadIds(): Promise<Map<string, Set<string>>> {
    const pinned = new Map<string, Set<string>>()
    for (const row of await this._db.select('mtproto_draft').execute()) {
      const rich = decodeRow(row).draft.richMessage
      if (!rich || (!rich.photos.length && !rich.documents.length)) continue
      let ids = pinned.get(row.platformSessionId)
      if (!ids) pinned.set(row.platformSessionId, ids = new Set())
      for (const item of [...rich.photos, ...rich.documents]) ids.add(item.id.toString())
    }
    return pinned
  }

  async save(platformSessionId: string, platformConversationId: string, topMsgId: number, draft: tl.RawDraftMessage): Promise<void> {
    await this._db.upsert('mtproto_draft', [{
      platformSessionId, platformConversationId, topMsgId,
      payload: exactArrayBuffer(TlBinaryWriter.serializeObject(__tlWriterMap, draft)),
      date: draft.date,
    }], ['platformSessionId', 'platformConversationId', 'topMsgId'])
  }

  async remove(platformSessionId: string, platformConversationId: string, topMsgId = 0): Promise<void> {
    await this._db.remove('mtproto_draft', { platformSessionId, platformConversationId, topMsgId })
  }
}

function decodeRow(row: { platformConversationId: string, topMsgId: number, payload: ArrayBuffer }): StoredDraft {
  const draft = new TlBinaryReader(__tlReaderMap, new Uint8Array(row.payload)).object() as tl.TlObject
  if (draft._ !== 'draftMessage') throw new Error(`invalid persisted draft constructor: ${draft._}`)
  return { conversationId: row.platformConversationId, topMsgId: row.topMsgId, draft }
}
