import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardThumbnailCache } from './card-thumbnail.js'

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

afterEach(() => vi.restoreAllMocks())

describe('card thumbnail projection', () => {
  it('downloads a registered public image once and serves byte ranges from cache', async () => {
    const cache = new CardThumbnailCache({ lookup: publicLookup })
    const photo = cache.makePhoto('https://images.example.com/card.webp', 4)
    if (photo?._ !== 'photo') throw new Error('expected photo')
    const bytes = Uint8Array.from([1, 2, 3, 4, 5])
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes, {
      headers: { 'content-type': 'image/webp', 'content-length': String(bytes.length) },
    }))
    const location = {
      _: 'inputPhotoFileLocation' as const, id: photo.id, accessHash: photo.accessHash,
      fileReference: photo.fileReference, thumbSize: 'x',
    }

    await expect(cache.getFile(location, 1, 3)).resolves.toEqual({
      mimeType: 'image/webp', bytes: Uint8Array.from([2, 3, 4]),
    })
    await expect(cache.getFile(location, 4, 10)).resolves.toEqual({
      mimeType: 'image/webp', bytes: Uint8Array.from([5]),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects local URLs, private DNS targets, private redirects, and non-image responses', async () => {
    const cache = new CardThumbnailCache({
      lookup: async (host) => [{ address: host === 'rebind.example.com' ? '10.0.0.1' : '93.184.216.34', family: 4 }],
    })
    expect(cache.makePhoto('http://127.0.0.1/private.png', 1)).toBeUndefined()
    expect(cache.makePhoto('http://[::1]/private.png', 1)).toBeUndefined()
    expect(cache.makePhoto('http://100.64.0.1/private.png', 1)).toBeUndefined()
    expect(cache.makePhoto('http://nas.home.arpa/private.png', 1)).toBeUndefined()

    const rebind = cache.makePhoto('https://rebind.example.com/pic.png', 1)!
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(cache.getFile({
      _: 'inputPhotoFileLocation', id: rebind.id, accessHash: rebind.accessHash,
      fileReference: rebind.fileReference, thumbSize: 'x',
    }, 0, 10)).rejects.toThrow(/public/)
    expect(fetchMock).not.toHaveBeenCalled()

    const cancel = vi.fn(async () => {})
    const redirectBody = new ReadableStream<Uint8Array>({ cancel })
    const redirected = cache.makePhoto('https://images.example.com/redir.png', 1)!
    fetchMock.mockResolvedValueOnce(new Response(redirectBody, {
      status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' },
    }))
    await expect(cache.getFile({
      _: 'inputPhotoFileLocation', id: redirected.id, accessHash: redirected.accessHash,
      fileReference: redirected.fileReference, thumbSize: 'x',
    }, 0, 10)).rejects.toThrow(/public/)
    expect(cancel).toHaveBeenCalledTimes(1)

    const photo = cache.makePhoto('https://files.example.com/not-image', 1)!
    fetchMock.mockResolvedValueOnce(new Response('nope', { headers: { 'content-type': 'text/plain' } }))
    await expect(cache.getFile({
      _: 'inputPhotoFileLocation', id: photo.id, accessHash: photo.accessHash,
      fileReference: photo.fileReference, thumbSize: 'x',
    }, 0, 10)).rejects.toThrow('not an image')
  })

  it('projects explicit dimensions and adds a 1280px display tier for tall images', () => {
    const cache = new CardThumbnailCache({ lookup: publicLookup })
    const medium = cache.makePhoto('https://images.example.com/tarot.png', 2, { width: 356, height: 600 })
    expect(medium?.sizes).toEqual([
      { _: 'photoSize', type: 'x', w: 356, h: 600, size: 0 },
    ])

    const tall = cache.makePhoto('https://images.example.com/homework.png', 2, { width: 922, height: 2875 })
    expect(tall?.sizes).toEqual([
      { _: 'photoSize', type: 'y', w: 410, h: 1280, size: 0 },
      { _: 'photoSize', type: 'w', w: 922, h: 2875, size: 0 },
    ])

    const invalid = cache.makePhoto('https://images.example.com/bad.png', 2, { width: 0, height: -5 })
    expect(invalid?.sizes).toEqual([
      { _: 'photoSize', type: 'x', w: 320, h: 180, size: 0 },
    ])
  })
})
