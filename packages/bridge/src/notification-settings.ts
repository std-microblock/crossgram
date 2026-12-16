import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import type { JsonObject, JsonValue } from './platform.js'
import { updateFromJson, updateToJson } from './util/json.js'

export const MUTE_FOREVER = 0x7fffffff

export type NotificationTarget =
  | { type: 'users' | 'chats' | 'broadcasts' }
  | { type: 'peer', peerId: string }
  | { type: 'topic', peerId: string, topMsgId: number }

type StoredSettings = JsonObject & { sound?: JsonValue, storiesSound?: JsonValue }
type OverrideTarget = Extract<NotificationTarget, { type: 'peer' | 'topic' }>

const SCALAR_KEYS = ['showPreviews', 'silent', 'muteUntil', 'storiesMuted', 'storiesHideSender'] as const
const DEFAULT_SOUND: JsonValue = { _: 'notificationSoundDefault' }

export function defineNotificationSettingsModels(ctx: Context): void {
  ctx.model.extend('mtproto_notification_settings', {
    id: 'string', platformSessionId: 'string', scope: 'text', settings: 'json', updatedAt: 'timestamp',
  }, { primary: 'id', unique: [['platformSessionId', 'scope']], indexes: ['platformSessionId'] })
}

export class NotificationSettingsStore {
  private readonly _cache = new Map<string, Promise<Map<string, StoredSettings>>>()

  constructor(private readonly _db: Database, private readonly _autoMuteGroupChats = true) {}

  async get(platformSessionId: string, target: NotificationTarget): Promise<tl.RawPeerNotifySettings> {
    const stored = (await this._settings(platformSessionId)).get(settingScope(target))
    return makePeerNotifySettings(stored ?? this._defaults(target))
  }

  async update(
    platformSessionId: string,
    target: NotificationTarget,
    settings: tl.TypeInputPeerNotifySettings,
  ): Promise<tl.RawPeerNotifySettings> {
    const stored = storeInputSettings(settings)
    const scope = settingScope(target)
    const id = JSON.stringify([platformSessionId, scope])
    const cache = await this._settings(platformSessionId)
    const hasValues = Object.keys(stored).length > 0
    if (hasValues) {
      await this._db.upsert('mtproto_notification_settings', [{ id, platformSessionId, scope, settings: stored, updatedAt: new Date() }])
      cache.set(scope, stored)
    } else {
      await this._db.remove('mtproto_notification_settings', { id })
      cache.delete(scope)
    }
    return makePeerNotifySettings(hasValues ? stored : this._defaults(target))
  }

  async reset(platformSessionId: string): Promise<void> {
    await this._db.remove('mtproto_notification_settings', { platformSessionId })
    this._cache.set(platformSessionId, Promise.resolve(new Map()))
  }

  async listOverrides(platformSessionId: string): Promise<Array<{ target: OverrideTarget, settings: tl.RawPeerNotifySettings }>> {
    return [...await this._settings(platformSessionId)].flatMap(([scope, stored]) => {
      const target = parseOverrideScope(scope)
      return target ? [{ target, settings: makePeerNotifySettings(stored) }] : []
    })
  }

  private _settings(platformSessionId: string): Promise<Map<string, StoredSettings>> {
    let pending = this._cache.get(platformSessionId)
    if (!pending) {
      pending = this._db.get('mtproto_notification_settings', { platformSessionId })
        .then((rows) => new Map(rows.map((row) => [row.scope, row.settings as StoredSettings])))
      this._cache.set(platformSessionId, pending)
      pending.catch(() => { if (this._cache.get(platformSessionId) === pending) this._cache.delete(platformSessionId) })
    }
    return pending
  }

  private _defaults(target: NotificationTarget): StoredSettings {
    if (target.type === 'peer' || target.type === 'topic') return {}
    return {
      showPreviews: true, silent: false,
      muteUntil: target.type === 'chats' && this._autoMuteGroupChats ? MUTE_FOREVER : 0,
      sound: DEFAULT_SOUND, storiesMuted: false, storiesHideSender: false, storiesSound: DEFAULT_SOUND,
    }
  }
}

const settingScope = (target: NotificationTarget): string =>
  target.type === 'peer' ? `peer:${target.peerId}` : target.type === 'topic' ? `topic:${target.peerId}:${target.topMsgId}` : target.type

function parseOverrideScope(scope: string): OverrideTarget | undefined {
  if (scope.startsWith('peer:')) return { type: 'peer', peerId: scope.slice(5) }
  if (!scope.startsWith('topic:')) return
  const sep = scope.lastIndexOf(':')
  const topMsgId = Number(scope.slice(sep + 1))
  return sep > 6 && Number.isSafeInteger(topMsgId) ? { type: 'topic', peerId: scope.slice(6, sep), topMsgId } : undefined
}

const encodeSound = (sound: tl.TypeNotificationSound): JsonValue =>
  updateToJson(sound as unknown as tl.RawUpdates) as unknown as JsonValue
const decodeSound = (sound: JsonValue): tl.TypeNotificationSound =>
  updateFromJson(sound as unknown as Parameters<typeof updateFromJson>[0]) as unknown as tl.TypeNotificationSound

function storeInputSettings(settings: tl.TypeInputPeerNotifySettings): StoredSettings {
  const out: StoredSettings = {}
  for (const key of SCALAR_KEYS) if (settings[key] !== undefined) out[key] = settings[key]
  if (settings.sound !== undefined) out.sound = encodeSound(settings.sound)
  if (settings.storiesSound !== undefined) out.storiesSound = encodeSound(settings.storiesSound)
  return out
}

function makePeerNotifySettings(settings: StoredSettings): tl.RawPeerNotifySettings {
  const out: Record<string, unknown> = { _: 'peerNotifySettings' }
  for (const key of SCALAR_KEYS) if (settings[key] !== undefined) out[key] = settings[key]
  if (settings.sound) out.iosSound = out.androidSound = out.otherSound = decodeSound(settings.sound)
  if (settings.storiesSound) out.storiesIosSound = out.storiesAndroidSound = out.storiesOtherSound = decodeSound(settings.storiesSound)
  return out as unknown as tl.RawPeerNotifySettings
}
