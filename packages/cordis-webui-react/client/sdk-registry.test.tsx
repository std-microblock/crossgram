import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import { Connection } from './channel.js'
import { PageOutlet } from './registry.js'
import { ConnectionContext, useRpc } from './sdk.js'

class FakeSocket {
  readyState = 1
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  send() {}
  close() {
    this.readyState = 3
    this.onclose?.()
  }
  receive(type: string, body?: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, body }) })
  }
}

function makeConnection(
  entries: Record<
    string,
    {
      module: string
      files: string[]
      routes: string[]
      methods: string[]
    }
  >,
) {
  let socket!: FakeSocket
  const connection = new Connection(
    { endpoint: '/api', uiPath: '', title: 'Test' },
    () => {
      socket = new FakeSocket()
      return socket as unknown as WebSocket
    },
    'https://example.test/',
  )
  connection.start()
  socket.receive('entry:init', {
    version: PROTOCOL_VERSION,
    reset: true,
    entries,
  })
  return { connection, socket }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (globalThis as Record<string, unknown>).__crossgramRetryReady
  delete (globalThis as Record<string, unknown>).__crossgramRetryMounts
})

describe('useRpc and PageOutlet recovery', () => {
  it('recreates the RPC proxy and method wrappers when id or connection changes', async () => {
    const first = makeConnection({
      a: { module: 'a', files: [], routes: [], methods: ['ping'] },
      b: { module: 'b', files: [], routes: [], methods: ['ping'] },
    })
    const second = makeConnection({
      b: { module: 'b', files: [], routes: [], methods: ['ping'] },
    })
    const firstRpc = vi.spyOn(first.connection, 'rpc').mockResolvedValue('ok')
    const secondRpc = vi.spyOn(second.connection, 'rpc').mockResolvedValue('ok')

    const seen: Array<{ ping: () => Promise<unknown> }> = []
    function Probe({ id }: { id: string }) {
      const { data } = useRpc<{ ping: () => Promise<unknown> }>(id)
      seen.push(data)
      return null
    }

    const { rerender } = render(
      <ConnectionContext.Provider value={first.connection}>
        <Probe id="a" />
      </ConnectionContext.Provider>,
    )
    const pingA = seen[0].ping
    await pingA()
    expect(firstRpc).toHaveBeenLastCalledWith('a', 'ping', [])

    rerender(
      <ConnectionContext.Provider value={first.connection}>
        <Probe id="b" />
      </ConnectionContext.Provider>,
    )
    expect(seen.at(-1)).not.toBe(seen[0])
    expect(seen.at(-1)!.ping).not.toBe(pingA)
    await seen.at(-1)!.ping()
    expect(firstRpc).toHaveBeenLastCalledWith('b', 'ping', [])

    const proxyBeforeConn = seen.at(-1)!
    rerender(
      <ConnectionContext.Provider value={second.connection}>
        <Probe id="b" />
      </ConnectionContext.Provider>,
    )
    expect(seen.at(-1)).not.toBe(proxyBeforeConn)
    await seen.at(-1)!.ping()
    expect(secondRpc).toHaveBeenLastCalledWith('b', 'ping', [])

    first.connection.stop()
    second.connection.stop()
  })

  it('clears a failed lazy extension entry and remounts the page on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const state = globalThis as Record<string, unknown>
    state.__crossgramRetryReady = false
    state.__crossgramRetryMounts = 0
    const source = `export default {
      get pages() {
        if (!globalThis.__crossgramRetryReady) return []
        return [{
          path: '/retry-ext',
          title: 'Retry',
          icon: 'extension',
          component: () => {
            globalThis.__crossgramRetryMounts++
            return 'Recovered'
          },
        }]
      },
    }`
    const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}#retry.js`
    const { connection } = makeConnection({
      ext: {
        module: 'retry-ext',
        files: [url],
        routes: ['/retry-ext'],
        methods: [],
      },
    })
    render(
      <ConnectionContext.Provider value={connection}>
        <PageOutlet path="/retry-ext" />
      </ConnectionContext.Provider>,
    )
    await screen.findByText('This page could not load')

    state.__crossgramRetryReady = true
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Recovered')
    expect(state.__crossgramRetryMounts).toBeGreaterThanOrEqual(1)
    connection.stop()
  })
})
