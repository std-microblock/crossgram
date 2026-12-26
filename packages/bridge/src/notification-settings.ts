import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { tl } from '@mtcute/core'
import Long from 'long'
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
    const incoming = storeInputSettings(settings)
    const scope = settingScope(target)
    const id = JSON.stringify([platformSessionId, scope])
    const cache = await this._settings(platformSessionId)
    const hasValues = Object.keys(incoming).length > 0
    if (hasValues) {
      const base = cache.get(scope) ?? (target.type === 'peer' || target.type === 'topic' ? {} : this._defaults(target))
      const merged = normalizeStoredSounds({ ...base, ...incoming })
      const row = { id, platformSessionId, scope, settings: merged, updatedAt: new Date() }
      await this._db.upsert('mtproto_notification_settings', [row])
      cache.set(scope, merged)
      return makePeerNotifySettings(merged)
    }
    await this._db.remove('mtproto_notification_settings', { id })
    cache.delete(scope)
    return makePeerNotifySettings(this._defaults(target))
  }

  /** 仅更新 `muteUntil` 字段，保留 `sound` / `showPreviews` 等其它本地设置。 */
  async setMuteUntil(
    platformSessionId: string,
    target: NotificationTarget,
    muteUntil: number | undefined,
  ): Promise<{ changed: boolean, settings: tl.RawPeerNotifySettings }> {
    const scope = settingScope(target)
    const id = JSON.stringify([platformSessionId, scope])
    const cache = await this._settings(platformSessionId)
    const existing = cache.get(scope)
    const prevMute = existing?.muteUntil
    if (prevMute === muteUntil) {
      return { changed: false, settings: makePeerNotifySettings(existing ?? this._defaults(target)) }
    }
    const next = normalizeStoredSounds({ ...(existing ?? {}) })
    if (muteUntil === undefined) delete next.muteUntil
    else next.muteUntil = muteUntil
    if (Object.keys(next).length > 0) {
      const row = { id, platformSessionId, scope, settings: next, updatedAt: new Date() }
      await this._db.upsert('mtproto_notification_settings', [row])
      cache.set(scope, next)
    } else {
      await this._db.remove('mtproto_notification_settings', { id })
      cache.delete(scope)
    }
    return { changed: true, settings: makePeerNotifySettings(Object.keys(next).length > 0 ? next : this._defaults(target)) }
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

const SOUND_CONSTRUCTORS = new Set([
  'notificationSoundDefault',
  'notificationSoundNone',
  'notificationSoundLocal',
  'notificationSoundRingtone',
])

const encodeSound = (sound: tl.TypeNotificationSound): JsonValue =>
  updateToJson(sound as unknown as tl.RawUpdates) as unknown as JsonValue

function decodeSound(sound: JsonValue): tl.TypeNotificationSound {
  if (sound && typeof sound === 'object' && !Array.isArray(sound)) {
    const obj = sound as Record<string, unknown>
    if (typeof obj._ === 'string' && SOUND_CONSTRUCTORS.has(obj._)) {
      return updateFromJson(sound as unknown as Parameters<typeof updateFromJson>[0]) as unknown as tl.TypeNotificationSound
    }
    if (obj.type === 'none') return { _: 'notificationSoundNone' }
    if (obj.type === 'local') {
      return {
        _: 'notificationSoundLocal',
        title: typeof obj.title === 'string' ? obj.title : '',
        data: typeof obj.data === 'string' ? obj.data : '',
      }
    }
    if (obj.type === 'ringtone') {
      return {
        _: 'notificationSoundRingtone',
        id: Long.fromString(typeof obj.id === 'string' ? obj.id : '0'),
      }
    }
  }
  return { _: 'notificationSoundDefault' }
}

function normalizeStoredSounds(settings: StoredSettings): StoredSettings {
  let out = settings
  if (settings.sound !== undefined) {
    out = { ...out, sound: encodeSound(decodeSound(settings.sound)) }
  }
  if (settings.storiesSound !== undefined) {
    out = { ...out, storiesSound: encodeSound(decodeSound(settings.storiesSound)) }
  }
  return out
}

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
