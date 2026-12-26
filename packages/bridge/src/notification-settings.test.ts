import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import Database from '@cordisjs/plugin-database'
import SQLiteDriver from '@cordisjs/plugin-database-sqlite'
import Long from 'long'
import { defineModels } from './models.js'
import { MUTE_FOREVER, NotificationSettingsStore } from './notification-settings.js'

const disposals: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(disposals.splice(0).map(dispose => dispose()))
})

async function createStore(autoMuteGroupChats = true) {
  const ctx = new Context()
  const fibers = [ctx.plugin(Database), ctx.plugin(SQLiteDriver, { path: ':memory:' })]
  await Promise.all(fibers)
  await new Promise(resolve => setTimeout(resolve, 25))
  defineModels(ctx)
  await ctx.database.prepared()
  disposals.push(async () => {
    for (const fiber of fibers.reverse()) await Promise.resolve((fiber as any).dispose?.())
  })
  return { ctx, store: new NotificationSettingsStore(ctx.database, autoMuteGroupChats) }
}

describe('NotificationSettingsStore', () => {
  it('mutes group chats by default without muting users or broadcast channels', async () => {
    const { store } = await createStore()

    await expect(store.get('session', { type: 'chats' })).resolves.toMatchObject({
      _: 'peerNotifySettings', muteUntil: MUTE_FOREVER, showPreviews: true,
    })
    await expect(store.get('session', { type: 'users' })).resolves.toMatchObject({
      _: 'peerNotifySettings', muteUntil: 0,
    })
    await expect(store.get('session', { type: 'broadcasts' })).resolves.toMatchObject({
      _: 'peerNotifySettings', muteUntil: 0,
    })
    await expect(store.get('session', { type: 'peer', peerId: 'group-1' })).resolves.toEqual({
      _: 'peerNotifySettings',
    })
  })

  it('persists complete per-chat overrides and removes them when reset to inherited defaults', async () => {
    const { ctx, store } = await createStore()
    const target = { type: 'peer' as const, peerId: 'group-1' }

    await store.update('session', target, {
      _: 'inputPeerNotifySettings', muteUntil: 0, showPreviews: false, silent: true,
      sound: { _: 'notificationSoundRingtone', id: Long.fromNumber(42) },
      storiesMuted: true,
      storiesSound: { _: 'notificationSoundLocal', title: 'Quiet', data: 'quiet.caf' },
    })

    const resumed = new NotificationSettingsStore(ctx.database, true)
    await expect(resumed.get('session', target)).resolves.toEqual({
      _: 'peerNotifySettings', muteUntil: 0, showPreviews: false, silent: true,
      iosSound: { _: 'notificationSoundRingtone', id: Long.fromNumber(42) },
      androidSound: { _: 'notificationSoundRingtone', id: Long.fromNumber(42) },
      otherSound: { _: 'notificationSoundRingtone', id: Long.fromNumber(42) },
      storiesMuted: true,
      storiesIosSound: { _: 'notificationSoundLocal', title: 'Quiet', data: 'quiet.caf' },
      storiesAndroidSound: { _: 'notificationSoundLocal', title: 'Quiet', data: 'quiet.caf' },
      storiesOtherSound: { _: 'notificationSoundLocal', title: 'Quiet', data: 'quiet.caf' },
    })

    await resumed.update('session', target, { _: 'inputPeerNotifySettings' })
    await expect(resumed.get('session', target)).resolves.toEqual({ _: 'peerNotifySettings' })
  })

  it('allows a user override for group defaults and restores configured defaults on reset', async () => {
    const { store } = await createStore()

    await store.update('session', { type: 'chats' }, {
      _: 'inputPeerNotifySettings', muteUntil: 0,
    })
    await expect(store.get('session', { type: 'chats' })).resolves.toMatchObject({ muteUntil: 0 })

    await store.update('session', { type: 'peer', peerId: 'group-1' }, {
      _: 'inputPeerNotifySettings', muteUntil: 0,
    })
    await store.reset('session')

    await expect(store.get('session', { type: 'chats' })).resolves.toMatchObject({
      muteUntil: MUTE_FOREVER,
    })
    await expect(store.get('session', { type: 'peer', peerId: 'group-1' })).resolves.toEqual({
      _: 'peerNotifySettings',
    })
  })

  it('can disable automatic group muting through bridge configuration', async () => {
    const { store } = await createStore(false)
    await expect(store.get('session', { type: 'chats' })).resolves.toMatchObject({ muteUntil: 0 })
  })

  it('decodes legacy persisted sound formats and normalizes them on subsequent writes', async () => {
    const { ctx, store } = await createStore()
    await ctx.database.upsert('mtproto_notification_settings', [
      {
        id: JSON.stringify(['session', 'peer:default-peer']),
        platformSessionId: 'session',
        scope: 'peer:default-peer',
        settings: { sound: { type: 'default' }, storiesSound: { type: 'none' }, muteUntil: MUTE_FOREVER },
        updatedAt: new Date(),
      },
      {
        id: JSON.stringify(['session', 'peer:local-peer']),
        platformSessionId: 'session',
        scope: 'peer:local-peer',
        settings: { sound: { type: 'local', title: 'Default', data: 'Default' }, muteUntil: MUTE_FOREVER },
        updatedAt: new Date(),
      },
      {
        id: JSON.stringify(['session', 'peer:ringtone-peer']),
        platformSessionId: 'session',
        scope: 'peer:ringtone-peer',
        settings: { sound: { type: 'ringtone', id: '987654321' }, muteUntil: 0 },
        updatedAt: new Date(),
      },
      {
        id: JSON.stringify(['session', 'peer:malformed-peer']),
        platformSessionId: 'session',
        scope: 'peer:malformed-peer',
        settings: { sound: { unknown: true }, muteUntil: 0 },
        updatedAt: new Date(),
      },
    ])

    await expect(store.get('session', { type: 'peer', peerId: 'default-peer' })).resolves.toEqual({
      _: 'peerNotifySettings',
      muteUntil: MUTE_FOREVER,
      iosSound: { _: 'notificationSoundDefault' },
      androidSound: { _: 'notificationSoundDefault' },
      otherSound: { _: 'notificationSoundDefault' },
      storiesIosSound: { _: 'notificationSoundNone' },
      storiesAndroidSound: { _: 'notificationSoundNone' },
      storiesOtherSound: { _: 'notificationSoundNone' },
    })

    await expect(store.get('session', { type: 'peer', peerId: 'local-peer' })).resolves.toEqual({
      _: 'peerNotifySettings',
      muteUntil: MUTE_FOREVER,
      iosSound: { _: 'notificationSoundLocal', title: 'Default', data: 'Default' },
      androidSound: { _: 'notificationSoundLocal', title: 'Default', data: 'Default' },
      otherSound: { _: 'notificationSoundLocal', title: 'Default', data: 'Default' },
    })

    await expect(store.get('session', { type: 'peer', peerId: 'ringtone-peer' })).resolves.toEqual({
      _: 'peerNotifySettings',
      muteUntil: 0,
      iosSound: { _: 'notificationSoundRingtone', id: Long.fromString('987654321') },
      androidSound: { _: 'notificationSoundRingtone', id: Long.fromString('987654321') },
      otherSound: { _: 'notificationSoundRingtone', id: Long.fromString('987654321') },
    })

    await expect(store.get('session', { type: 'peer', peerId: 'malformed-peer' })).resolves.toEqual({
      _: 'peerNotifySettings',
      muteUntil: 0,
      iosSound: { _: 'notificationSoundDefault' },
      androidSound: { _: 'notificationSoundDefault' },
      otherSound: { _: 'notificationSoundDefault' },
    })

    await store.setMuteUntil('session', { type: 'peer', peerId: 'local-peer' }, 0)
    const [persisted] = await ctx.database.get('mtproto_notification_settings', {
      platformSessionId: 'session',
      scope: 'peer:local-peer',
    })
    expect(persisted?.settings).toEqual({
      muteUntil: 0,
      sound: { _: 'notificationSoundLocal', title: 'Default', data: 'Default' },
    })
  })
})
