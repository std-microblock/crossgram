import { Context } from 'cordis'
import { mapConcurrent, TelegramResourceService } from '@mtproto-relay/bridge'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import * as telegramResourcesPlugin from './index.js'
import { type AssetRef, TelegramResources } from './store.js'

describe('TelegramResources', () => {
  it('loads lazily without synchronous I/O and builds the complete reaction catalog', async () => {
    const missing = new TelegramResources(new URL('../nonexistent-assets/', import.meta.url))
    await expect(missing.getAvailableReactions()).rejects.toThrow()

    const resources = new TelegramResources()
    const catalog = await resources.getAvailableReactions()
    const laugh = catalog.reactions.find((reaction) => reaction.reaction === '😂')

    expect(catalog.reactions.length).toBeGreaterThan(0)
    expect(laugh).toBeDefined()
    expect(laugh?.aroundAnimation).toBeUndefined()
    expect(laugh?.centerIcon).toBeUndefined()
  })

  it('memoizes revived Document objects across calls and exposes sticker sets', async () => {
    const resources = new TelegramResources()
    const first = await resources.getAvailableReactions()
    const second = await resources.getAvailableReactions()
    expect(first.reactions[0].staticIcon).toBe(second.reactions[0].staticIcon)

    const set = await resources.getStickerSet('emoji')
    expect(set.set.shortName).toBe('tg_emoji')
    expect(set.set.id.gt(0)).toBe(true)
    expect(set.documents.length).toBeGreaterThan(0)
    expect((await resources.getStickerSet('emoji')).documents[0]).toBe(set.documents[0])
  })

  it('returns the exact zero-copy Uint8Array bytes referenced by reaction documents', async () => {
    const resources = new TelegramResources()
    const [reaction] = (await resources.getAvailableReactions()).reactions
    expect(reaction.staticIcon._).toBe('document')
    if (reaction.staticIcon._ !== 'document') throw new Error('expected reaction document')
    const file = await resources.getFile(reaction.staticIcon.id)

    expect(file?.bytes).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(file?.bytes)).toBe(false)
    expect(file?.mimeType).toBe(reaction.staticIcon.mimeType)
    expect(file?.bytes.byteLength).toBe(reaction.staticIcon.size)
    expect([...file!.bytes.subarray(0, 4)]).toEqual([0x52, 0x49, 0x46, 0x46])
    expect(await resources.getFile('999999999999999999')).toBeUndefined()
  })

  it('advertises the exact served size for every reaction asset', async () => {
    const resources = new TelegramResources()
    const documents = (await resources.getAvailableReactions()).reactions.flatMap((reaction) => [
      reaction.staticIcon,
      reaction.appearAnimation,
      reaction.selectAnimation,
      reaction.activateAnimation,
      reaction.effectAnimation,
      reaction.aroundAnimation,
      reaction.centerIcon,
    ]).filter((document) => document?._ === 'document')

    expect(documents.length).toBeGreaterThan(0)
    await mapConcurrent(documents, 64, async (document) => {
      if (!document || document._ !== 'document') return
      const file = await resources.getFile(document.id)
      expect(file, `missing bytes for ${document.id.toString()}`).toBeDefined()
      expect(document.size, `stale size for ${document.id.toString()}`).toBe(file!.bytes.byteLength)
    })
  })

  it('builds effects with optional document IDs omitted', async () => {
    const resources = new TelegramResources()
    const effects = await resources.getAvailableEffects()

    expect(effects.effects.length).toBeGreaterThan(0)
    expect(effects.effects.some((effect) => effect.staticIconId === undefined)).toBe(true)
    expect(effects.effects.some((effect) => effect.effectAnimationId === undefined)).toBe(true)
    expect((await resources.getAvailableEffects()).documents[0]).toBe(effects.documents[0])
  })

  it('serves every bundled document as the exact bytes Telegram published', async () => {
    // A TGS is gzip. Committing one as text strips the CR of each CRLF pair
    // inside the compressed stream: the file shrinks by a few bytes and
    // clients show the animation as an empty frame or drop it after playing.
    const assets = new URL('../assets/', import.meta.url)
    const index = JSON.parse(await readFile(new URL('index.json', assets), 'utf-8')) as {
      [group: string]: unknown
    }
    const resources = new TelegramResources()
    const refs = new Map<string, AssetRef>()
    for (const group of ['reactions', 'emoji', 'emoji_animations', 'emoji_generic', 'effects']) {
      for (const item of index[group] as { assets: AssetRef[] | Record<string, AssetRef> }[]) {
        for (const ref of Array.isArray(item.assets) ? item.assets : Object.values(item.assets)) {
          refs.set(ref.doc.id, ref)
        }
      }
    }
    const failures: string[] = []
    await mapConcurrent([...refs.values()], 64, async ({ file, doc }) => {
      const bytes = (await resources.getFile(doc.id))?.bytes
      if (!bytes) { failures.push(`${file}: missing`); return }
      if (bytes.byteLength !== doc.size) failures.push(`${file}: ${bytes.byteLength} != ${doc.size}`)
      if (doc.mimeType === 'application/x-tgsticker') {
        try {
          JSON.parse(gunzipSync(bytes).toString('utf-8'))
        } catch (error) {
          failures.push(`${file}: ${(error as Error).message}`)
        }
      }
    })
    expect(refs.size).toBeGreaterThan(1000)
    expect(failures).toEqual([])
  })

  it('registers on TelegramResourceService and unregisters on dispose', async () => {
    const ctx = new Context()
    const service = new TelegramResourceService(ctx)
    const fiber = ctx.plugin(telegramResourcesPlugin)
    await fiber
    expect(service.get('telegram-official')).toBeInstanceOf(TelegramResources)
    expect((await service.availableReactions()).reactions.length).toBeGreaterThan(0)
    await fiber.dispose()
    expect(service.get('telegram-official')).toBeUndefined()
  })

  it('keeps bundled binary assets out of git text normalisation', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url))
    const sample = 'packages/telegram-resources/assets/reactions/whale-effect.tgs'
    const attributes = execFileSync('git', ['check-attr', 'text', '--', sample], { cwd: root, encoding: 'utf-8' })
    expect(attributes.trim()).toBe(`${sample}: text: unset`)
  })
})
