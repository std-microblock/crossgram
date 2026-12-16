import { describe, expect, it } from 'vitest'
import type { MtprotoDebugEvent } from '@mtproto-relay/mtproto'
import { apply, Config, type MtprotoDebugData } from './index.js'

function createHarness(overrides: Parameters<typeof Config>[0] = {}) {
  const listeners = new Set<(event: MtprotoDebugEvent) => void>()
  const cleanups: Array<() => void> = []
  const routes: Array<{ method: string, path: string }> = []
  const timeouts: Array<{ callback: () => void, delay: number, cancelled: boolean }> = []
  let data!: MtprotoDebugData
  let files!: { routes?: string[], source?: string }
  let apiRoute!: { path: string, callback: (req: any, res: any) => Promise<void> }
  let hasSubscribers = false
  let mutations = 0

  const ctx = {
    mtproto: {},
    webui: {
      addEntry(entryFiles: typeof files, value: MtprotoDebugData) {
        files = entryFiles
        data = value
        return {
          get hasSubscribers() { return hasSubscribers },
          mutate(callback: (target: MtprotoDebugData) => void) {
            mutations++
            callback(data)
          },
        }
      },
    },
    server: {
      get(path: string, callback: (req: any, res: any) => Promise<void>) {
        routes.push({ method: 'get', path })
        if (path === '/api/mtproto-debug/events') apiRoute = { path, callback }
      },
      post(path: string) { routes.push({ method: 'post', path }) },
      delete(path: string) { routes.push({ method: 'delete', path }) },
    },
    timeout(callback: () => void, delay: number) {
      const entry = { callback, delay, cancelled: false }
      timeouts.push(entry)
      const cancel = () => { entry.cancelled = true }
      cleanups.push(cancel)
      return cancel
    },
    on(name: string, listener: (event: MtprotoDebugEvent) => void) {
      expect(name).toBe('mtproto/debug')
      listeners.add(listener)
      const dispose = () => { listeners.delete(listener) }
      cleanups.push(dispose)
      return dispose
    },
    effect(callback: () => () => void) {
      cleanups.push(callback())
    },
  }

  apply(ctx as never, { ...Config({}), ...overrides } as never)

  const emit = (name: string) => {
    const event: MtprotoDebugEvent = {
      direction: 'client->server', phase: 'message', connectionId: 'conn-1',
      timestamp: Date.now(), payload: { _: name },
    }
    for (const listener of listeners) listener(event)
  }

  const query = async (search = '') => {
    const response = {
      headers: new Headers(), status: 200, body: undefined as unknown,
      json(value: unknown) { this.body = value },
    }
    await apiRoute.callback({ query: new URLSearchParams(search) }, response)
    return response
  }

  return {
    get data() { return data },
    get files() { return files },
    get apiRoute() { return apiRoute },
    get mutations() { return mutations },
    set hasSubscribers(value: boolean) { hasSubscribers = value },
    listeners,
    routes,
    timeouts,
    emit,
    query,
    dispose: () => cleanups.splice(0).forEach(cleanup => cleanup()),
  }
}

describe('MTProto debug Cordis entry', () => {
  it('captures, bounds, pauses, resumes, and clears the live event stream', async () => {
    const h = createHarness({ maxEvents: 2 })
    expect(h.files.routes).toEqual(['/mtproto-debug'])
    expect('source' in h.files).toBe(false)
    expect(h.apiRoute.path).toBe('/api/mtproto-debug/events')
    expect(h.data.recordingsApiPath).toBe('/api/mtproto-debug/recordings')
    expect(h.routes).toEqual([
      { method: 'get', path: '/api/mtproto-debug/events' },
      { method: 'get', path: '/api/mtproto-debug/recordings' },
      { method: 'post', path: '/api/mtproto-debug/recordings' },
      { method: 'get', path: '/api/mtproto-debug/recordings/current' },
      { method: 'get', path: '/api/mtproto-debug/recordings/:id' },
      { method: 'delete', path: '/api/mtproto-debug/recordings/:id' },
    ])
    const paths = h.routes.map(route => route.path)
    expect(paths.indexOf('/api/mtproto-debug/recordings/current'))
      .toBeLessThan(paths.indexOf('/api/mtproto-debug/recordings/:id'))
    expect(h.data.capturing).toBe(true)
    expect(h.listeners.size).toBe(1)

    h.emit('first.call')
    h.emit('second.call')
    h.emit('third.call')
    const matched = await h.query('name=third&limit=1')
    expect(matched.headers.get('cache-control')).toBe('no-store')
    expect(matched.body).toMatchObject({ total: 2, matched: 1, events: [{ name: 'third.call' }] })
    const invalid = await h.query('direction=sideways')
    expect(invalid.status).toBe(400)
    expect(invalid.body).toEqual({ error: 'Invalid direction: sideways' })

    const captured = async () => ((await h.query()).body as { events: Array<{ name: string }> }).events
    expect(h.data).not.toHaveProperty('chunks')
    expect(h.data).not.toHaveProperty('events')

    // Without subscribers, flush never triggers entry.mutate.
    expect(h.mutations).toBe(0)

    await h.data.pause()
    expect(h.listeners.size).toBe(0)
    expect((await captured()).map(event => event.name)).toEqual(['second.call', 'third.call'])
    expect(h.data.dropped).toBe(1)

    h.emit('paused.call')
    expect((await captured()).map(event => event.name)).toEqual(['second.call', 'third.call'])
    expect(h.data.capturing).toBe(false)

    h.hasSubscribers = true
    await h.data.start()
    expect(h.listeners.size).toBe(1)
    h.emit('resumed.call')
    await h.data.pause()
    expect(h.listeners.size).toBe(0)
    expect((await captured()).map(event => event.name)).toEqual(['third.call', 'resumed.call'])
    expect(h.data.dropped).toBe(2)
    expect(h.mutations).toBeGreaterThan(0)

    await h.data.clear()
    expect(await captured()).toEqual([])
    expect(h.data.dropped).toBe(0)

    h.dispose()
    expect(h.listeners.size).toBe(0)
  })

  it('does not schedule a flush timer right after a batch flush empties pending', () => {
    const h = createHarness({ maxEvents: 1 })
    h.hasSubscribers = true
    h.emit('only.call')
    expect(h.timeouts).toHaveLength(0)
    expect(h.data.revision).toBe(1)
    h.dispose()
  })

  it('applies a new buffer size from the page and trims the retained window', async () => {
    const h = createHarness({ maxEvents: 400 })
    for (let index = 0; index < 500; index++) h.emit('call.' + index)

    await h.data.setMaxEvents(100)
    expect(h.data.maxEvents).toBe(100)
    expect(h.data.dropped).toBe(400)

    const retained = async () => (await h.query()).body as { total: number, events: Array<{ name: string }> }
    expect((await retained()).total).toBe(100)

    h.emit('after.shrink')
    expect((await retained()).total).toBe(100)
    expect(h.data.dropped).toBe(401)

    await expect(h.data.setMaxEvents(50)).rejects.toThrow(/between 100 and 20000/)
    await expect(h.data.setMaxEvents(1.5)).rejects.toThrow(/whole number/)
    await expect(h.data.setMaxEvents('200' as unknown as number)).rejects.toThrow(/whole number/)
    expect(h.data.maxEvents).toBe(100)

    h.dispose()
  })

  it('can start in a paused state without attaching a debug listener', () => {
    const h = createHarness({ initiallyPaused: true })
    expect(h.data.capturing).toBe(false)
    expect(h.listeners.size).toBe(0)
    h.emit('ignored.call')
    expect(h.data).not.toHaveProperty('chunks')
    expect(h.data).not.toHaveProperty('events')
    h.dispose()
  })
})
