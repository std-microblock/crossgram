import { EventEmitter } from 'node:events'
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { Context } from 'cordis'
import { NodeCryptoProvider } from '@mtcute/node/utils.js'
import type { Socket } from 'node:net'
import {
  ServerConnection, TRANSPORT_SETTLE_TIMEOUT_MS, type TransportTrafficSample,
} from './server-connection.js'
import type { ServerPacketCodec } from './server-obfuscation.js'

const crypto = new NodeCryptoProvider()
const log = new Context().logger('test')

beforeAll(async () => {
  await crypto.initialize?.()
})

afterEach(() => {
  vi.useRealTimers()
})

function mockSocket(overrides: Partial<Record<
  'write' | 'end' | 'destroy' | 'pause' | 'resume' | 'writableLength' | 'remoteAddress' | 'remotePort', unknown
>> = {}): Socket {
  const socket = new EventEmitter() as unknown as Socket
  ;(socket as unknown as { write: unknown }).write = overrides.write ?? vi.fn(() => true)
  ;(socket as unknown as { end: unknown }).end = overrides.end ?? vi.fn()
  ;(socket as unknown as { destroy: unknown }).destroy = overrides.destroy ?? vi.fn()
  ;(socket as unknown as { pause: unknown }).pause = overrides.pause ?? vi.fn(() => socket)
  ;(socket as unknown as { resume: unknown }).resume = overrides.resume ?? vi.fn(() => socket)
  Object.defineProperty(socket, 'writableLength', {
    get: () => (overrides.writableLength as number) ?? 0,
  })
  Object.defineProperty(socket, 'remoteAddress', {
    get: () => (overrides.remoteAddress as string) ?? '127.0.0.1',
  })
  Object.defineProperty(socket, 'remotePort', {
    get: () => (overrides.remotePort as number) ?? 12345,
  })
  ;(socket as unknown as { off: unknown }).off = vi.fn()
  return socket
}

/** Build a connection whose transport was already detected (abridged). */
function makeConnection(socket: Socket, onTraffic?: (sample: TransportTrafficSample) => void): ServerConnection {
  const connection = new ServerConnection(socket, crypto, log, onTraffic)
  socket.emit('data', Buffer.from([0xef])) // abridged tag byte
  return connection
}

function setCodec(connection: ServerConnection, codec: ServerPacketCodec): void {
  ;(connection as unknown as { _codec: ServerPacketCodec })._codec = codec
}

function writeByte(data: Uint8Array, writable: import('@fuman/io').Bytes): void {
  const target = writable.writeSync(1)
  target[0] = data[0]!
  writable.disposeWriteSync(1)
}

describe('ServerConnection stall tracking', () => {
  it('reports real socket bytes at the transport boundary', () => {
    const samples: TransportTrafficSample[] = []
    const connection = makeConnection(mockSocket(), sample => samples.push(sample))
    connection.send(Buffer.from('hello'))

    expect(samples[0]).toMatchObject({ direction: 'received', bytes: 1 })
    expect(samples[1]).toMatchObject({ direction: 'sent' })
    expect(samples[1]!.bytes).toBeGreaterThan(5)
    expect(samples.every(sample => Number.isFinite(sample.timestamp))).toBe(true)
  })

  it('reports healthy while the socket accepts writes without backpressure', () => {
    const write = vi.fn(() => true)
    const connection = makeConnection(mockSocket({ write }))
    connection.send(Buffer.from('hello'))
    expect(write).toHaveBeenCalledOnce()
    expect(connection.stalledForMs).toBe(0)
  })

  it('starts counting once socket.write reports backpressure and clears on drain', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const write = vi.fn(() => false)
    const socket = mockSocket({ write })
    const connection = makeConnection(socket)

    connection.send(Buffer.from('frame'))
    expect(write).toHaveBeenCalledOnce()
    expect(connection.stalledForMs).toBeGreaterThanOrEqual(0)

    vi.setSystemTime(1_000_000 + 5_000)
    expect(connection.stalledForMs).toBe(5_000)

    // The peer drains the socket: the stall counter must reset to zero.
    socket.emit('drain')
    expect(connection.stalledForMs).toBe(0)
  })

  it('exposes buffered bytes and a peer label for diagnostics', () => {
    const connection = makeConnection(mockSocket({ writableLength: 4096 }))
    expect(connection.bufferedBytes).toBe(4096)
    expect(connection.label).toBe('127.0.0.1:12345')
  })

  it('pauses and resumes socket reads idempotently for bounded session queues', () => {
    const pause = vi.fn()
    const resume = vi.fn()
    const connection = makeConnection(mockSocket({ pause, resume }))

    connection.pauseReading()
    connection.pauseReading()
    expect(pause).toHaveBeenCalledOnce()

    connection.resumeReading()
    connection.resumeReading()
    expect(resume).toHaveBeenCalledOnce()
  })

  it('stops counting after close and detaches the drain listener', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const socket = mockSocket({ write: () => false })
    const connection = makeConnection(socket)
    connection.send(Buffer.from('frame'))
    expect(connection.closed).toBe(false)

    connection.close()
    expect(connection.closed).toBe(true)
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect((socket as unknown as { off: ReturnType<typeof vi.fn> }).off).toHaveBeenCalledWith('drain', expect.any(Function))
    expect(connection.stalledForMs).toBe(0)
  })

  it('delivers owned frames that survive receive-buffer reuse', async () => {
    const socket = mockSocket()
    const connection = makeConnection(socket)
    const frames: Uint8Array[] = []
    connection.listen(frame => frames.push(frame))

    socket.emit('data', Buffer.from([1, 1, 2, 3, 4]))
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    socket.emit('data', Buffer.from([1, 9, 8, 7, 6]))
    await vi.waitFor(() => expect(frames).toHaveLength(2))

    expect(frames[0]).toEqual(Uint8Array.of(1, 2, 3, 4))
    expect(frames[1]).toEqual(Uint8Array.of(9, 8, 7, 6))
  })

  it('decodes borrowed codec views into owned frames across coalesced chunks', () => {
    const socket = mockSocket()
    const connection = makeConnection(socket)
    const frames: Uint8Array[] = []
    setCodec(connection, {
      reset() {},
      encode() {},
      decode(reader) {
        return reader.available >= 2 ? reader.readSync(2) : null
      },
    })
    connection.listen(frame => frames.push(frame))

    socket.emit('data', Buffer.from([1, 2, 3, 4]))
    socket.emit('data', Buffer.from([9, 8]))

    expect(frames).toEqual([Uint8Array.of(1, 2), Uint8Array.of(3, 4), Uint8Array.of(9, 8)])
  })

  it('encodes stateful frames synchronously in strict socket write order', () => {
    const writes: Uint8Array[] = []
    const write = vi.fn((data: Uint8Array) => {
      writes.push(new Uint8Array(data))
      return true
    })
    const connection = makeConnection(mockSocket({ write }))
    let counter = 0
    setCodec(connection, {
      reset() {},
      decode: () => null,
      encode(data, writable) {
        writable.writeSync(1)[0] = data[0]! + (++counter)
      },
    })

    connection.send(Uint8Array.of(10))
    connection.send(Uint8Array.of(20))

    expect(writes).toEqual([Uint8Array.of(11), Uint8Array.of(22)])
  })
})

describe('ServerConnection sendAndWait', () => {
  it('stays pending until the socket write callback completes', async () => {
    let finishWrite!: (error?: Error | null) => void
    const write = vi.fn((_data: Uint8Array, callback: (error?: Error | null) => void) => {
      finishWrite = callback
      return true
    })
    const connection = makeConnection(mockSocket({ write }))
    setCodec(connection, { reset() {}, decode: () => null, encode: writeByte })
    const settled = vi.fn()
    const completion = connection.sendAndWait(Uint8Array.of(7))
    completion.then(settled)

    await Promise.resolve()
    expect(write).toHaveBeenCalledOnce()
    expect(settled).not.toHaveBeenCalled()

    finishWrite()
    await expect(completion).resolves.toBe('written')
    expect(settled).toHaveBeenCalledExactlyOnceWith('written')
  })

  it('settles immediately as closed after the connection closes', async () => {
    const write = vi.fn(() => true)
    const connection = makeConnection(mockSocket({ write }))
    connection.close()

    await expect(connection.sendAndWait(Uint8Array.of(8))).resolves.toBe('closed')
    expect(write).not.toHaveBeenCalled()
  })

  it('settles a submitted write from its callback after the connection closes', async () => {
    let finishWrite!: (error?: Error | null) => void
    const write = vi.fn((_data: Uint8Array, callback: (error?: Error | null) => void) => {
      finishWrite = callback
      return true
    })
    const connection = makeConnection(mockSocket({ write }))
    const settled = vi.fn()
    const completion = connection.sendAndWait(Uint8Array.of(9))
    completion.then(settled)

    expect(write).toHaveBeenCalledOnce()
    connection.close()
    expect(settled).not.toHaveBeenCalled()
    finishWrite(new Error('socket closed'))
    await expect(completion).resolves.toBe('write-failed')

    expect(settled).toHaveBeenCalledExactlyOnceWith('write-failed')
  })

  it('reports a thrown encode without leaving its completion pending', async () => {
    const connection = makeConnection(mockSocket())
    setCodec(connection, {
      reset: () => {}, decode: () => null,
      encode: () => { throw new Error('codec failed') },
    })

    await expect(connection.sendAndWait(Uint8Array.of(10))).resolves.toBe('encode-failed')
    expect(connection.closed).toBe(true)
  })

  it('reports a thrown socket write as write-failed', async () => {
    const connection = makeConnection(mockSocket({
      write: () => { throw new Error('write failed') },
    }))

    await expect(connection.sendAndWait(Uint8Array.of(11))).resolves.toBe('write-failed')
    expect(connection.closed).toBe(true)
  })

  it('reports a socket write callback error as write-failed', async () => {
    const connection = makeConnection(mockSocket({
      write: (_data: Uint8Array, callback: (error?: Error | null) => void) => {
        callback(new Error('flush failed'))
        return true
      },
    }))

    await expect(connection.sendAndWait(Uint8Array.of(12))).resolves.toBe('write-failed')
  })

  it('reports an undetected transport as abandoned', async () => {
    const connection = new ServerConnection(mockSocket(), crypto, log)

    await expect(connection.sendAndWait(Uint8Array.of(13))).resolves.toBe('abandoned')
  })

  it('closes and resolves timeout when a submitted write callback never fires', async () => {
    vi.useFakeTimers()
    const write = vi.fn(() => true)
    const connection = makeConnection(mockSocket({ write }))
    setCodec(connection, { reset: () => {}, decode: () => null, encode: writeByte })

    const first = connection.sendAndWait(Uint8Array.of(14))
    await vi.advanceTimersByTimeAsync(TRANSPORT_SETTLE_TIMEOUT_MS)

    await expect(first).resolves.toBe('timeout')
    expect(connection.closed).toBe(true)
  })

  it('lets a submitted sendAndWait settle from its callback after sendAndClose', async () => {
    let finishFirst!: (error?: Error | null) => void
    const end = vi.fn()
    const write = vi.fn((_data: Uint8Array, callback: (error?: Error | null) => void) => {
      finishFirst = callback
      return true
    })
    const connection = makeConnection(mockSocket({ write, end }))
    setCodec(connection, {
      reset: () => {}, decode: () => null,
      encode: writeByte,
    })

    const first = connection.sendAndWait(Uint8Array.of(15))
    connection.sendAndClose(Uint8Array.of(16))
    expect(end).not.toHaveBeenCalled()
    let settled = false
    void first.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    finishFirst()
    await expect(first).resolves.toBe('written')
    expect(end).toHaveBeenCalledOnce()
  })

  it('waits for a submitted response write failure before a later sendAndClose closes the socket', async () => {
    let finishWrite!: (error?: Error | null) => void
    const write = vi.fn((_data: Uint8Array, callback: (error?: Error | null) => void) => {
      finishWrite = callback
      return true
    })
    const end = vi.fn()
    const connection = makeConnection(mockSocket({ write, end }))
    setCodec(connection, {
      reset: () => {}, decode: () => null,
      encode: writeByte,
    })
    const settled = vi.fn()
    const first = connection.sendAndWait(Uint8Array.of(17))
    first.then(settled)

    connection.sendAndClose(Uint8Array.of(18))
    expect(settled).not.toHaveBeenCalled()
    expect(end).not.toHaveBeenCalled()

    finishWrite(new Error('flush failed'))
    await expect(first).resolves.toBe('write-failed')
    expect(settled).toHaveBeenCalledExactlyOnceWith('write-failed')
    expect(end).toHaveBeenCalledOnce()
  })

  it('preserves FIFO socket writes when a pending sendAndWait callback has not settled', async () => {
    const writes: number[] = []
    let finishFirst!: (error?: Error | null) => void
    const write = vi.fn((data: Uint8Array, callback?: (error?: Error | null) => void) => {
      writes.push(data[0]!)
      if (writes.length === 1) finishFirst = callback!
      else callback?.()
      return true
    })
    const connection = makeConnection(mockSocket({ write }))
    setCodec(connection, {
      reset: () => {}, decode: () => null,
      encode: writeByte,
    })

    const first = connection.sendAndWait(Uint8Array.of(15))
    const second = connection.sendAndWait(Uint8Array.of(16))
    expect(writes).toEqual([15, 16])
    await expect(second).resolves.toBe('written')
    finishFirst()
    await expect(first).resolves.toBe('written')
    expect(writes).toEqual([15, 16])
  })
})
