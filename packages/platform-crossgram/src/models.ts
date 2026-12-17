import type { Context } from 'cordis'

export interface QQNTEventCheckpointRow {
  platformSessionId: string
  lastEventId: string
  updatedAt: Date
}

export interface QQMediaInlinePreviewRow {
  key: string
  bytes: ArrayBuffer
  width: number | null
  height: number | null
  duration: number | null
  updatedAt: Date
}

declare module '@cordisjs/plugin-database' {
  interface Tables {
    mtproto_qqnt_event_checkpoint: QQNTEventCheckpointRow
    mtproto_qqnt_inline_preview: QQMediaInlinePreviewRow
  }
}

export function defineQQNTEventCheckpointModel(ctx: Context): void {
  ctx.model.extend('mtproto_qqnt_event_checkpoint', {
    platformSessionId: 'string', lastEventId: 'string', updatedAt: 'timestamp',
  }, { primary: 'platformSessionId', indexes: ['updatedAt'] })
}

export function defineQQMediaPreviewModel(ctx: Context): void {
  ctx.model.extend('mtproto_qqnt_inline_preview', {
    key: 'string', bytes: 'binary',
    width: { type: 'unsigned', nullable: true },
    height: { type: 'unsigned', nullable: true },
    duration: { type: 'unsigned', nullable: true },
    updatedAt: 'timestamp',
  }, { primary: 'key', indexes: ['updatedAt'] })
}
