import { describe, expect, it } from 'vitest'
import type { MtprotoConnectionScope } from '@mtproto-relay/mtproto'
import { StatisticsCollector } from './collector.js'
import type { RuntimeSnapshot } from './types.js'

describe('StatisticsCollector', () => {
  it('aggregates RPC tails, packets, traffic, slow spikes, source IPs, and time series', () => {
    const collector = createCollector()
    const connection = fakeConnection('conn-1', '::ffff:203.0.113.7')
    collector.recordConnection(connection, 'open', 1_000)
    collector.recordTraffic({ connection, direction: 'received', bytes: 4_096, timestamp: 1_100 })
    collector.recordTraffic({ connection, direction: 'sent', bytes: 2_048, timestamp: 1_200 })
    collector.recordPacket(3, 3_800)
    collector.recordRpc({
      method: 'messages.getHistory', durationMs: 12, connectionId: connection.id,
      remoteAddress: connection.remoteAddress, error: false, at: 1_300,
    })
    collector.recordRpc({
      method: 'messages.sendMessage', durationMs: 1_250, connectionId: connection.id,
      remoteAddress: connection.remoteAddress, error: true, at: 1_400,
    })

    const snapshot = collector.sample(runtime(), 2, 2_000)
    expect(snapshot).toMatchObject({
      activeConnections: 1,
      totalConnections: 1,
      rpc: { count: 2, errors: 1, errorRate: 0.5, maxMs: 1_250 },
      packets: { count: 1, bytes: 3_800 },
      traffic: {
        receivedBytes: 4_096, sentBytes: 2_048,
        receivedBytesPerSecond: 2_048, sentBytesPerSecond: 1_024,
      },
    })
    expect(snapshot.methods[0]).toMatchObject({ method: 'messages.sendMessage', errors: 1 })
    expect(snapshot.methodDistribution).toEqual(expect.arrayContaining([
      { method: 'messages.getHistory', count: 1 },
      { method: 'messages.sendMessage', count: 1 },
    ]))
    expect(snapshot.ips).toEqual([expect.objectContaining({
      address: '203.0.113.7', activeConnections: 1, rpcCount: 2,
      receivedBytesPerSecond: 2_048, sentBytesPerSecond: 1_024,
    })])
    expect(snapshot.slowest[0]).toMatchObject({ method: 'messages.sendMessage', durationMs: 1_250 })
    expect(collector.series.seconds).toHaveLength(1)
    expect(collector.series.seconds[0]).toMatchObject({ rpcCount: 2, rpcErrors: 1 })

    collector.recordConnection(connection, 'close', 2_100)
    expect(collector.snapshot(runtime()).activeConnections).toBe(0)
  })

  it('retains bounded second history and resets counters without losing live connections', () => {
    const collector = createCollector({ secondRetention: 2 })
    const connection = fakeConnection('conn-live', '127.0.0.1')
    collector.recordConnection(connection, 'open')
    collector.sample(runtime(), 1, 1_000)
    collector.sample(runtime(), 1, 2_000)
    collector.sample(runtime(), 1, 3_000)
    expect(collector.series.seconds.map(point => point.at)).toEqual([2_000, 3_000])

    collector.reset(4_000)
    expect(collector.snapshot(runtime())).toMatchObject({
      startedAt: 4_000, activeConnections: 1, totalConnections: 1,
      rpc: { count: 0 }, traffic: { receivedBytes: 0, sentBytes: 0 },
      failures: [],
      missingRpcs: { count: 0, uniqueMethods: 0, methods: [] },
      fileRoutes: { directFiles: 0, relayFiles: 0, totalFiles: 0, directRate: 0, devices: [] },
    })
    expect(collector.series.seconds).toEqual([])
  })

  it('deduplicates file route chunks and aggregates direct versus relay usage per device', () => {
    const collector = createCollector()
    const android = {
      key: 'android', deviceModel: 'Pixel 10', systemVersion: 'SDK 36',
      appVersion: '12.9.0', langPack: 'android', apiId: 6,
    }
    const desktop = {
      key: 'desktop', deviceModel: 'Workstation', systemVersion: 'Windows 11',
      appVersion: '6.1', langPack: 'tdesktop', apiId: 2040,
    }

    expect(collector.recordFileRoute({
      route: 'direct', fileKey: 'document:1', transferOwner: 'auth:android', device: android, at: 1_000,
    })).toBe(true)
    expect(collector.recordFileRoute({
      route: 'direct', fileKey: 'document:1', transferOwner: 'auth:android', device: android, at: 2_000,
    })).toBe(false)
    expect(collector.recordFileRoute({
      route: 'relay', fileKey: 'document:2', transferOwner: 'auth:android', device: android, at: 3_000,
    })).toBe(true)
    expect(collector.recordFileRoute({
      route: 'relay', fileKey: 'document:2', transferOwner: 'auth:android', device: android, at: 4_000,
    })).toBe(false)
    expect(collector.recordFileRoute({
      route: 'direct', fileKey: 'document:3', transferOwner: 'auth:desktop', device: desktop, at: 5_000,
    })).toBe(true)
    expect(collector.recordFileRoute({
      route: 'direct', fileKey: 'document:1', transferOwner: 'auth:android', device: android, at: 602_001,
    })).toBe(true)

    expect(collector.snapshot(runtime()).fileRoutes).toEqual({
      directFiles: 3,
      relayFiles: 1,
      totalFiles: 4,
      directRate: 0.75,
      devices: [
        expect.objectContaining({
          deviceModel: 'Pixel 10', directFiles: 2, relayFiles: 1,
          totalFiles: 3, directRate: 0.67, lastSeenAt: 602_001,
        }),
        expect.objectContaining({
          deviceModel: 'Workstation', directFiles: 1, relayFiles: 0,
          totalFiles: 1, directRate: 1, lastSeenAt: 5_000,
        }),
      ],
    })

    collector.reset(700_000)
    expect(collector.snapshot(runtime()).fileRoutes).toEqual({
      directFiles: 0, relayFiles: 0, totalFiles: 0, directRate: 0, devices: [],
    })
  })

  it('rolls completed wall-clock minutes and hours into long-term reports', () => {
    const collector = createCollector()
    collector.recordRpc({
      method: 'ping', durationMs: 8, connectionId: 'direct', error: false, at: 59_000,
    })
    collector.sample(runtime(), 1, 59_999)
    collector.sample(runtime(), 1, 60_001)
    expect(collector.series.minutes).toEqual([expect.objectContaining({ at: 59_999, rpcCount: 1 })])

    collector.sample(runtime(), 1, 3_599_999)
    collector.sample(runtime(), 1, 3_600_001)
    expect(collector.series.hours).toEqual([expect.objectContaining({ at: 3_599_999, rpcCount: 1 })])
  })

  it('classifies RPC failures and counts missing-method hits independently', () => {
    const collector = createCollector()
    collector.recordRpc({
      method: 'unknown.method', durationMs: 2, connectionId: 'conn', error: true,
      errorCode: 500, errorMessage: 'METHOD_NOT_IMPLEMENTED: unknown.method', at: 1_000,
    })
    collector.recordRpc({
      method: 'messages.getHistory', durationMs: 3, connectionId: 'conn', error: true,
      errorCode: 400, errorMessage: '  FILE_ID_INVALID\n',
      requestSummary: 'location=inputDocumentFileLocation, id=42', at: 2_000,
    })
    collector.recordRpc({
      method: 'messages.getHistory', durationMs: 4, connectionId: 'conn', error: false, at: 3_000,
    })

    const snapshot = collector.sample(runtime(), 1, 4_000)
    expect(snapshot.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'not-implemented', errorCode: 500, count: 1, rate: 0.33 }),
      expect.objectContaining({ category: 'bad-request', errorCode: 400, count: 1, rate: 0.33 }),
    ]))
    expect(snapshot.failureReasons).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: 'unknown.method', category: 'not-implemented', errorCode: 500,
        errorMessage: 'METHOD_NOT_IMPLEMENTED: unknown.method', count: 1,
        methodErrorRate: 1, rate: 0.33,
      }),
      expect.objectContaining({
        method: 'messages.getHistory', category: 'bad-request', errorCode: 400,
        errorMessage: 'FILE_ID_INVALID', count: 1, methodErrorRate: 1, rate: 0.33,
      }),
    ]))
    expect(snapshot.recentFailures).toEqual([
      expect.objectContaining({
        at: 2_000, method: 'messages.getHistory', errorMessage: 'FILE_ID_INVALID',
        requestSummary: 'location=inputDocumentFileLocation, id=42',
      }),
      expect.objectContaining({ at: 1_000, method: 'unknown.method' }),
    ])
    expect(snapshot.missingRpcs).toEqual({
      count: 1,
      uniqueMethods: 1,
      methods: [expect.objectContaining({ method: 'unknown.method', count: 1 })],
    })

    collector.reset(5_000)
    expect(collector.snapshot(runtime())).toMatchObject({
      failures: [],
      failureReasons: [],
      recentFailures: [],
      missingRpcs: { count: 0, uniqueMethods: 0, methods: [] },
    })
  })

  it('ignores requests at or below the current slowest floor once 20 entries are full', () => {
    const collector = createCollector({ slowThresholdMs: 1_000 })
    for (let index = 0; index < 20; index++) {
      collector.recordRpc({
        method: `slow.${index}`, durationMs: 5_000 + index, connectionId: 'c', error: false, at: index,
      })
    }
    collector.recordRpc({
      method: 'below-floor', durationMs: 2_500, connectionId: 'c', error: false, at: 21,
    })
    const slowest = collector.snapshot(runtime()).slowest
    expect(slowest).toHaveLength(20)
    expect(slowest.some(entry => entry.method === 'below-floor')).toBe(false)
    expect(slowest.at(-1)?.durationMs).toBe(5_000)
  })
})

function createCollector(overrides: Partial<ConstructorParameters<typeof StatisticsCollector>[0]> = {}) {
  return new StatisticsCollector({
    slowThresholdMs: 1_000, topMethods: 20, topIps: 20, secondRetention: 60, ...overrides,
  })
}

function fakeConnection(id: string, remoteAddress: string): MtprotoConnectionScope {
  return { id, remoteAddress, remotePort: 443, connection: {} as never, session: {} as never }
}

function runtime(): RuntimeSnapshot {
  return {
    cpuPercent: 12.5, rssBytes: 100, heapUsedBytes: 50, heapTotalBytes: 80,
    externalBytes: 5, arrayBuffersBytes: 2, heapLimitBytes: 200, heapAvailableBytes: 120,
    mallocedBytes: 4, peakMallocedBytes: 8, nativeContexts: 2, detachedContexts: 0,
    cgroupMemoryCurrentBytes: 140, cgroupMemoryPeakBytes: 160, cgroupMemoryHighBytes: 180,
    cgroupMemoryMaxBytes: 220, cgroupAnonBytes: 100, cgroupFileBytes: 20,
    cgroupKernelBytes: 15, cgroupShmemBytes: 5, cgroupSwapBytes: 0,
    eventLoopUtilization: 7,
    eventLoopDelayMeanMs: 1, eventLoopDelayP90Ms: 2, eventLoopDelayP99Ms: 4,
    gcCount: 1, gcDurationMs: 3, uptimeSeconds: 10,
  }
}
