import { describe, expect, it } from 'vitest'
import {
  ConfigSyncPolicyResolver, createSyncConfigSchema, DEFAULT_SYNC_CONFIG, isMutedAt, isPermanentMute,
  MUTE_FOREVER_SECONDS, normalizeSyncConfig, SYNC_FEATURES,
} from './sync-policy.js'
import { isPermanentSyncError, truncateFilterTitle } from './sync-engine.js'
import type { PlatformSession } from './platform.js'

const session = (platformId: string): PlatformSession => ({
  platformSessionId: `sid-${platformId}`,
  platformId,
  userId: 'self',
  credentials: {},
  metadata: {},
})

describe('sync-policy', () => {
  it('exposes explicit defaults for all 10 sync features in schema and normalization', () => {
    expect(SYNC_FEATURES).toHaveLength(10)
    expect(DEFAULT_SYNC_CONFIG).toEqual({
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

    const schema = createSyncConfigSchema({ block: false, drafts: true })
    expect(schema(undefined)).toEqual({
      ...DEFAULT_SYNC_CONFIG,
      block: false,
      drafts: true,
    })
    expect(schema({ mute: false, folders: true })).toEqual({
      ...DEFAULT_SYNC_CONFIG,
      block: false,
      drafts: true,
      mute: false,
      folders: true,
    })
    expect(normalizeSyncConfig({ archive: false }, { block: false })).toEqual({
      ...DEFAULT_SYNC_CONFIG,
      archive: false,
      block: false,
    })
  })

  it('resolves symmetric pull/push decisions per platformId', () => {
    const resolver = new ConfigSyncPolicyResolver((id) =>
      id === 'discord' ? normalizeSyncConfig({ block: false }) : DEFAULT_SYNC_CONFIG,
    )
    expect(resolver.resolve(session('qq'), 'block')).toEqual({ pull: true, push: true })
    expect(resolver.resolve(session('discord'), 'block')).toEqual({ pull: false, push: false })
    expect(resolver.resolve(session('qq'), 'folders')).toEqual({ pull: false, push: false })
  })

  it('distinguishes permanent vs timed mute timestamps', () => {
    const now = 1_700_000_000
    expect(isMutedAt(0, now)).toBe(false)
    expect(isMutedAt(now - 1, now)).toBe(false)
    expect(isMutedAt(now + 3600, now)).toBe(true)
    expect(isPermanentMute(now + 3600, now)).toBe(false)
    expect(isPermanentMute(now + 7 * 86_400, now)).toBe(false)
    expect(isPermanentMute(now + 400 * 86_400, now)).toBe(true)
    expect(isPermanentMute(MUTE_FOREVER_SECONDS, now)).toBe(true)
    expect(isPermanentMute(MUTE_FOREVER_SECONDS - 1000, now)).toBe(true)
  })

  it('classifies permanent vs transient sync errors and truncates folder titles by code points', () => {
    expect(isPermanentSyncError(Object.assign(new Error('nope'), { permanent: true }))).toBe(true)
    expect(isPermanentSyncError(Object.assign(new Error('bad'), { status: 403 }))).toBe(true)
    expect(isPermanentSyncError(Object.assign(new Error('missing'), { statusCode: 404 }))).toBe(true)
    expect(isPermanentSyncError(new Error('operation not supported'))).toBe(true)
    expect(isPermanentSyncError(Object.assign(new Error('rate limited'), { status: 429 }))).toBe(false)
    expect(isPermanentSyncError(Object.assign(new Error('server error'), { status: 503 }))).toBe(false)
    expect(isPermanentSyncError(new Error('request timeout'))).toBe(false)
    expect(isPermanentSyncError(new Error('ECONNRESET'))).toBe(false)

    expect(truncateFilterTitle('一二三四五六七八九十十一十二', 12)).toBe('一二三四五六七八九十十一')
    expect(truncateFilterTitle('😀😀😀😀😀', 3)).toBe('😀😀😀')
  })
})
