import { Context } from 'cordis'
import Timer from '@cordisjs/plugin-timer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MtprotoConnectionScope, MtprotoTrafficSample } from '@mtproto-relay/mtproto'
import MtprotoStatistics from './index.js'
import type { MtprotoStatisticsData } from './types.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('MTProto statistics Muon entry e2e', () => {
  it('observes Cordis protocol hooks, skips entry mutations without subscribers, and publishes when subscribed', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    let files!: { routes?: string[], source?: string }
    let data!: MtprotoStatisticsData
    let mutations = 0
    let hasSubscribers = false
    const disposeMtproto = ctx.provide('mtproto', {} as never)
    const disposeWebui = ctx.provide('webui', {
      addEntry(entryFiles: typeof files, value: MtprotoStatisticsData) {
        files = entryFiles
        data = value
        return {
          get hasSubscribers() {
            return hasSubscribers
          },
          mutate(callback: (target: MtprotoStatisticsData) => void) {
            mutations++
            callback(data)
          },
        }
      },
    } as never)
    const timer = ctx.plugin(Timer)
    await timer
    const plugin = ctx.plugin(MtprotoStatistics, { sampleIntervalMs: 1_000, historySeconds: 60 })
    try {
      await plugin
      expect(files.routes).toEqual(['/mtproto-statistics'])
      expect('source' in files).toBe(false)
      const statisticsService = ctx.get('mtprotoStatistics')!
      expect(statisticsService).toBeInstanceOf(MtprotoStatistics)

      const connection = fakeConnection()
      const rpcContext = {
        mtprotoConnection: connection,
        authKeyId: new Uint8Array([1, 2, 3, 4]),
        clientInfo: connection.clientInfo,
      }
      const rpc = (request: unknown, response: unknown) =>
        (ctx.waterfall as Function)(rpcContext, 'mtproto/rpc', request, async () => response)

      ;(ctx.emit as Function)('mtproto/connection', connection, 'open')
      ;(ctx.emit as Function)('mtproto/traffic', {
        connection, direction: 'received', bytes: 4_096, timestamp: Date.now(),
      } satisfies MtprotoTrafficSample)
      ;(ctx.emit as Function)('mtproto/traffic', {
        connection, direction: 'sent', bytes: 2_048, timestamp: Date.now(),
      } satisfies MtprotoTrafficSample)
      await (ctx.waterfall as Function)(
        { mtprotoConnection: connection },
        'mtproto/packet',
        { connection, sequence: 1, data: new Uint8Array(128) },
        async () => undefined,
      )
      await rpc({ _: 'messages.getHistory' }, { _: 'messages.messages' })
      const fileLocation = {
        _: 'inputDocumentFileLocation', id: '100', accessHash: '100',
        fileReference: new TextEncoder().encode('bridge-media:100'), thumbSize: '',
      }
      await rpc(
        { _: 'crossgram.getFileUrl', location: fileLocation },
        { _: 'dataJSON', data: '{"url":"https://cdn.example/file"}' },
      )
      await rpc(
        { _: 'upload.getFile', location: fileLocation, offset: 0, limit: 131_072 },
        { _: 'upload.file', bytes: new Uint8Array(131_072) },
      )
      await rpc(
        { _: 'upload.getFile', location: fileLocation, offset: 131_072, limit: 131_072 },
        { _: 'upload.file', bytes: new Uint8Array(64) },
      )
      await rpc(
        {
          _: 'upload.getFile', offset: 0, limit: 131_072,
          location: { _: 'inputDocumentFileLocation', id: '42', thumbSize: 'm' },
        },
        {
          _: 'mt_rpc_error', errorCode: 400,
          errorMessage: 'FILE_ID_INVALID',
        },
      )
      await rpc(
        {
          _: 'messages.faveSticker', unfave: false,
          id: { _: 'inputDocument', id: '77' },
        },
        {
          _: 'mt_rpc_error', errorCode: 500,
          errorMessage: 'INTERNAL_SERVER_ERROR: addFavEmoji: already exists (1)',
        },
      )
      await rpc(
        { _: 'unknown.method' },
        {
          _: 'mt_rpc_error', errorCode: 500,
          errorMessage: 'METHOD_NOT_IMPLEMENTED: unknown.method',
        },
      )

      // Without subscribers, ticks still advance buckets without calling entry.mutate.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mutations).toBe(0)
      expect(statisticsService.read().snapshot.rpc).toMatchObject({ count: 7, errors: 3 })
      expect(statisticsService.read().series.seconds).toHaveLength(1)

      // Once a subscriber attaches, the next tick pushes the latest snapshot and series.
      hasSubscribers = true
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mutations).toBe(1)
      expect(data.snapshot).toMatchObject({
        activeConnections: 1,
        rpc: { count: 7, errors: 3 },
        packets: { count: 1, bytes: 128 },
        traffic: { receivedBytes: 4_096, sentBytes: 2_048 },
      })
      expect(data.snapshot.methods.find(method => method.method === 'messages.getHistory')).toBeTruthy()
      expect(data.snapshot.methodDistribution).toEqual(expect.arrayContaining([
        { method: 'messages.getHistory', count: 1 },
        { method: 'unknown.method', count: 1 },
      ]))
      expect(data.snapshot.failures).toEqual([
        expect.objectContaining({ count: 1 }),
        expect.objectContaining({ count: 1 }),
        expect.objectContaining({ count: 1 }),
      ])
      expect(data.snapshot.failureReasons).toEqual(expect.arrayContaining([
        expect.objectContaining({
          method: 'upload.getFile', errorCode: 400, errorMessage: 'FILE_ID_INVALID',
        }),
        expect.objectContaining({
          method: 'messages.faveSticker', errorCode: 500,
          errorMessage: 'INTERNAL_SERVER_ERROR: addFavEmoji: already exists (1)',
        }),
      ]))
      expect(data.snapshot.recentFailures).toEqual(expect.arrayContaining([
        expect.objectContaining({
          method: 'upload.getFile',
          requestSummary: 'location=inputDocumentFileLocation, id=42, thumb=m, offset=0, limit=131072',
        }),
        expect.objectContaining({
          method: 'messages.faveSticker',
          requestSummary: 'document=inputDocument, id=77, unfave=false',
        }),
      ]))
      expect(data.snapshot.missingRpcs).toMatchObject({
        count: 1, uniqueMethods: 1,
        methods: [expect.objectContaining({ method: 'unknown.method', count: 1 })],
      })
      expect(data.snapshot.fileRoutes).toEqual({
        directFiles: 1,
        relayFiles: 1,
        totalFiles: 2,
        directRate: 0.5,
        devices: [expect.objectContaining({
          deviceModel: 'Crossgram Android', systemVersion: 'SDK 36', appVersion: '12.9.0',
          langPack: 'android', apiId: 6, directFiles: 1, relayFiles: 1,
          totalFiles: 2, directRate: 0.5,
        })],
      })
      expect(data.snapshot.ips[0]).toMatchObject({ address: '198.51.100.8', activeConnections: 1 })
      expect(data.series.seconds).toHaveLength(2)

      const report = statisticsService.read()
      expect(report.snapshot.rpc).toMatchObject({ count: 7, errors: 3 })
      expect(report.series.seconds).toHaveLength(2)
      expect('reset' in report).toBe(false)
      report.snapshot.rpc.count = 999
      report.series.seconds.length = 0
      expect(statisticsService.read().snapshot.rpc.count).toBe(7)
      expect(statisticsService.read().series.seconds).toHaveLength(2)
      expect(statisticsService.read({ seconds: 1 }).series.seconds).toHaveLength(1)
      expect(statisticsService.read({ seconds: 0 }).series.seconds).toEqual([])
      expect(() => statisticsService.read({ minutes: -1 })).toThrow(
        /non-negative integer/,
      )

      await data.reset()
      expect(data.snapshot.rpc.count).toBe(0)
      expect(data.snapshot.activeConnections).toBe(1)
      expect(data.snapshot.failures).toEqual([])
      expect(data.snapshot.failureReasons).toEqual([])
      expect(data.snapshot.recentFailures).toEqual([])
      expect(data.snapshot.missingRpcs).toEqual({ count: 0, uniqueMethods: 0, methods: [] })
      expect(data.snapshot.fileRoutes).toEqual({
        directFiles: 0, relayFiles: 0, totalFiles: 0, directRate: 0, devices: [],
      })
      expect(data.series.seconds).toEqual([])
      expect(statisticsService.read().snapshot.rpc.count).toBe(0)
    } finally {
      await plugin.dispose()
      await timer.dispose()
      disposeWebui()
      disposeMtproto()
    }
  })

  it('runs headless without webui and still serves mtprotoStatistics.read()', async () => {
    const ctx = new Context()
    const disposeMtproto = ctx.provide('mtproto', {} as never)
    const timer = ctx.plugin(Timer)
    await timer
    const plugin = ctx.plugin(MtprotoStatistics)
    try {
      await plugin
      const service = ctx.get('mtprotoStatistics')!
      expect(service).toBeInstanceOf(MtprotoStatistics)
      expect(service.read().snapshot.rpc.count).toBe(0)
    } finally {
      await plugin.dispose()
      await timer.dispose()
      disposeMtproto()
    }
  })
})

function fakeConnection(): MtprotoConnectionScope {
  return {
    id: 'conn-e2e', remoteAddress: '198.51.100.8', remotePort: 443,
    clientInfo: {
      apiId: 6, deviceModel: 'Crossgram Android', systemVersion: 'SDK 36',
      appVersion: '12.9.0', systemLangCode: 'zh-CN', langPack: 'android', langCode: 'zh-CN',
    },
    connection: {} as never, session: {} as never,
  }
}
