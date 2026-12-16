import { normalizeRemoteAddress, type MtprotoConnectionScope, type MtprotoTrafficSample } from '@mtproto-relay/mtproto'
import { LatencyHistogram, round } from './histogram.js'
import type {
  FileRouteDeviceSnapshot, IpSnapshot, MissingRpcSnapshot, RpcFailureCategory, RpcFailureSnapshot,
  RpcMethodCountSnapshot, RpcMethodSnapshot,
  RpcFailureReasonSnapshot, RpcFailureSample, RuntimeSnapshot, SlowRpcSample,
  StatisticsPoint, StatisticsSeries, StatisticsSnapshot,
} from './types.js'

interface MethodState {
  histogram: LatencyHistogram
  errors: number
  lastSeenAt: number
}

interface IpState {
  activeConnections: number
  totalConnections: number
  receivedBytes: number
  sentBytes: number
  intervalReceivedBytes: number
  intervalSentBytes: number
  lastReceivedBytesPerSecond: number
  lastSentBytesPerSecond: number
  rpcCount: number
  lastSeenAt: number
}

interface RpcFailureState {
  category: RpcFailureCategory
  errorCode: number
  count: number
  lastSeenAt: number
}

interface RpcFailureReasonState extends RpcFailureState {
  method: string
  errorMessage: string
}

interface FileRouteDeviceState {
  deviceModel: string
  systemVersion: string
  appVersion: string
  langPack: string
  apiId: number
  directFiles: number
  relayFiles: number
  lastSeenAt: number
}

interface RollupBucket {
  key: number
  points: StatisticsPoint[]
  readonly retention: number
}

export interface FileRouteDevice {
  key: string
  deviceModel: string
  systemVersion: string
  appVersion: string
  langPack: string
  apiId: number
}

export interface CollectorOptions {
  slowThresholdMs: number
  topMethods: number
  topIps: number
  secondRetention: number
}

const EMPTY_RUNTIME: RuntimeSnapshot = {
  cpuPercent: 0, rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, externalBytes: 0,
  arrayBuffersBytes: 0, heapLimitBytes: 0, heapAvailableBytes: 0, mallocedBytes: 0,
  peakMallocedBytes: 0, nativeContexts: 0, detachedContexts: 0,
  cgroupMemoryCurrentBytes: 0, cgroupMemoryPeakBytes: 0, cgroupMemoryHighBytes: 0,
  cgroupMemoryMaxBytes: 0, cgroupAnonBytes: 0, cgroupFileBytes: 0,
  cgroupKernelBytes: 0, cgroupShmemBytes: 0, cgroupSwapBytes: 0,
  eventLoopUtilization: 0, eventLoopDelayMeanMs: 0,
  eventLoopDelayP90Ms: 0, eventLoopDelayP99Ms: 0, gcCount: 0, gcDurationMs: 0,
  uptimeSeconds: 0,
}

const MAX_FAILURE_REASONS = 2_048
const MAX_RECENT_FAILURES = 100
const MAX_ERROR_MESSAGE_LENGTH = 500
const MAX_FILE_ROUTE_DEVICES = 2_048
const MAX_FILE_ROUTE_TRANSFERS = 16_384
const MAX_IPS = 2_048
const FILE_ROUTE_TRANSFER_TTL_MS = 10 * 60_000
const OVERFLOW_FAILURE_REASON = '[其他错误原因：统计维度已达上限]'

export class StatisticsCollector {
  readonly series: StatisticsSeries = { seconds: [], minutes: [], hours: [] }
  private startedAt = Date.now()
  private readonly rpc = new LatencyHistogram()
  private readonly packet = new LatencyHistogram()
  private readonly intervalRpc = new LatencyHistogram()
  private readonly intervalPacket = new LatencyHistogram()
  private readonly methods = new Map<string, MethodState>()
  private readonly failures = new Map<string, RpcFailureState>()
  private readonly failureReasons = new Map<string, RpcFailureReasonState>()
  private readonly missingRpcs = new Map<string, { count: number, lastSeenAt: number }>()
  private readonly ips = new Map<string, IpState>()
  private readonly connections = new Map<string, string>()
  private readonly slowest: SlowRpcSample[] = []
  private readonly recentFailures: RpcFailureSample[] = []
  private readonly fileRouteDevices = new Map<string, FileRouteDeviceState>()
  private readonly fileRouteTransfers = new Map<string, number>()
  private rpcErrors = 0
  private missingRpcCount = 0
  private intervalRpcErrors = 0
  private packetBytes = 0
  private receivedBytes = 0
  private sentBytes = 0
  private intervalReceivedBytes = 0
  private intervalSentBytes = 0
  private totalConnections = 0
  private directFiles = 0
  private relayFiles = 0
  private readonly minuteBucket: RollupBucket = { key: -1, points: [], retention: 1_440 }
  private readonly hourBucket: RollupBucket = { key: -1, points: [], retention: 168 }

  constructor(private readonly options: CollectorOptions) {}

  recordConnection(connection: MtprotoConnectionScope, state: 'open' | 'close', at = Date.now()): void {
    const [address, ip] = this.ip(normalizeRemoteAddress(connection.remoteAddress), at)
    if (state === 'open') {
      if (this.connections.has(connection.id)) return
      this.connections.set(connection.id, address)
      ip.activeConnections++
      ip.totalConnections++
      this.totalConnections++
    } else {
      const known = this.connections.get(connection.id)
      if (!known) return
      this.connections.delete(connection.id)
      const knownIp = this.ips.get(known)
      if (knownIp) knownIp.activeConnections = Math.max(0, knownIp.activeConnections - 1)
    }
    ip.lastSeenAt = at
  }

  recordTraffic(sample: MtprotoTrafficSample): void {
    const [, ip] = this.ip(normalizeRemoteAddress(sample.connection.remoteAddress), sample.timestamp)
    if (sample.direction === 'received') {
      this.receivedBytes += sample.bytes
      this.intervalReceivedBytes += sample.bytes
      ip.receivedBytes += sample.bytes
      ip.intervalReceivedBytes += sample.bytes
    } else {
      this.sentBytes += sample.bytes
      this.intervalSentBytes += sample.bytes
      ip.sentBytes += sample.bytes
      ip.intervalSentBytes += sample.bytes
    }
    ip.lastSeenAt = sample.timestamp
  }

  recordPacket(durationMs: number, bytes: number): void {
    this.packet.record(durationMs)
    this.intervalPacket.record(durationMs)
    this.packetBytes += Math.max(0, bytes)
  }

  recordFileRoute(input: {
    route: 'direct' | 'relay'
    fileKey: string
    transferOwner: string
    device: FileRouteDevice
    at?: number
  }): boolean {
    const at = input.at ?? Date.now()
    const transferKey = `${input.route}\u0000${input.transferOwner}\u0000${input.fileKey}`
    const previous = this.fileRouteTransfers.get(transferKey)
    if (previous !== undefined && at - previous < FILE_ROUTE_TRANSFER_TTL_MS) {
      this.fileRouteTransfers.delete(transferKey)
      this.fileRouteTransfers.set(transferKey, at)
      return false
    }
    this.fileRouteTransfers.set(transferKey, at)
    this.pruneFileRouteTransfers(at)

    const [, device] = getOrCreateCapped(
      this.fileRouteDevices,
      input.device.key,
      MAX_FILE_ROUTE_DEVICES,
      'other',
      () => ({
        deviceModel: input.device.deviceModel,
        systemVersion: input.device.systemVersion,
        appVersion: input.device.appVersion,
        langPack: input.device.langPack,
        apiId: input.device.apiId,
        directFiles: 0,
        relayFiles: 0,
        lastSeenAt: at,
      }),
      () => ({
        deviceModel: '其他设备',
        systemVersion: '—',
        appVersion: '—',
        langPack: 'other',
        apiId: 0,
        directFiles: 0,
        relayFiles: 0,
        lastSeenAt: at,
      }),
    )
    device.lastSeenAt = at
    if (input.route === 'direct') {
      this.directFiles++
      device.directFiles++
    } else {
      this.relayFiles++
      device.relayFiles++
    }
    return true
  }

  recordRpc(input: {
    method: string
    durationMs: number
    connectionId: string
    remoteAddress?: string
    error: boolean
    errorCode?: number
    errorMessage?: string
    requestSummary?: string
    at?: number
  }): void {
    const at = input.at ?? Date.now()
    const address = normalizeRemoteAddress(input.remoteAddress)
    this.rpc.record(input.durationMs)
    this.intervalRpc.record(input.durationMs)
    if (input.error) {
      this.rpcErrors++
      this.intervalRpcErrors++
      const errorCode = input.errorCode ?? 500
      const errorMessage = normalizeText(input.errorMessage) ?? '[无错误信息]'
      const category = classifyRpcFailure(errorCode, errorMessage)
      const key = `${category}:${errorCode}`
      const failure = this.failures.get(key) ?? {
        category, errorCode, count: 0, lastSeenAt: at,
      }
      failure.count++
      failure.lastSeenAt = at
      this.failures.set(key, failure)
      this.recordFailureReason(input.method, category, errorCode, errorMessage, at)
      this.recentFailures.unshift({
        at,
        method: input.method,
        errorCode,
        errorMessage,
        requestSummary: normalizeText(input.requestSummary),
        connectionId: input.connectionId,
        remoteAddress: address,
      })
      this.recentFailures.length = Math.min(this.recentFailures.length, MAX_RECENT_FAILURES)
      if (category === 'not-implemented') {
        const missing = this.missingRpcs.get(input.method) ?? { count: 0, lastSeenAt: at }
        missing.count++
        missing.lastSeenAt = at
        this.missingRpcs.set(input.method, missing)
        this.missingRpcCount++
      }
    }
    let method = this.methods.get(input.method)
    if (!method) {
      method = { histogram: new LatencyHistogram(), errors: 0, lastSeenAt: at }
      this.methods.set(input.method, method)
    }
    method.histogram.record(input.durationMs)
    method.errors += Number(input.error)
    method.lastSeenAt = at
    const [, ip] = this.ip(address, at)
    ip.rpcCount++
    ip.lastSeenAt = at
    const currentFloor = this.slowest.at(-1)?.durationMs ?? 0
    if (this.slowest.length < 20 || input.durationMs > currentFloor) {
      this.slowest.push({
        at, method: input.method, durationMs: round(input.durationMs),
        connectionId: input.connectionId, remoteAddress: address, error: input.error,
      })
      this.slowest.sort((left, right) => right.durationMs - left.durationMs)
      this.slowest.length = Math.min(this.slowest.length, 20)
    }
  }

  advance(runtime: RuntimeSnapshot, intervalSeconds: number, at = Date.now()): StatisticsPoint {
    const seconds = Math.max(0.001, intervalSeconds)
    const rpcInterval = this.intervalRpc.snapshot()
    const packetInterval = this.intervalPacket.snapshot()
    const point: StatisticsPoint = {
      at,
      rpcCount: rpcInterval.count,
      rpcErrors: this.intervalRpcErrors,
      rpcP90Ms: rpcInterval.p90Ms,
      rpcP99Ms: rpcInterval.p99Ms,
      packetCount: packetInterval.count,
      packetP90Ms: packetInterval.p90Ms,
      receivedBytes: Math.round(this.intervalReceivedBytes / seconds),
      sentBytes: Math.round(this.intervalSentBytes / seconds),
      activeConnections: this.connections.size,
      cpuPercent: runtime.cpuPercent,
      rssBytes: runtime.rssBytes,
      heapUsedBytes: runtime.heapUsedBytes,
      externalBytes: runtime.externalBytes,
      arrayBuffersBytes: runtime.arrayBuffersBytes,
      cgroupMemoryCurrentBytes: runtime.cgroupMemoryCurrentBytes,
      cgroupAnonBytes: runtime.cgroupAnonBytes,
      cgroupFileBytes: runtime.cgroupFileBytes,
      cgroupSwapBytes: runtime.cgroupSwapBytes,
      eventLoopDelayP99Ms: runtime.eventLoopDelayP99Ms,
      gcDurationMs: runtime.gcDurationMs,
    }
    appendBounded(this.series.seconds, point, this.options.secondRetention)
    const minute = rollBucket(this.minuteBucket, this.series.minutes, Math.floor(at / 60_000), point)
    if (minute) {
      rollBucket(this.hourBucket, this.series.hours, Math.floor(minute.at / 3_600_000), minute)
    }
    rollBucket(this.hourBucket, this.series.hours, Math.floor(at / 3_600_000))

    this.intervalRpc.reset()
    this.intervalPacket.reset()
    this.intervalRpcErrors = 0
    this.intervalReceivedBytes = 0
    this.intervalSentBytes = 0
    for (const ip of this.ips.values()) {
      ip.lastReceivedBytesPerSecond = Math.round(ip.intervalReceivedBytes / seconds)
      ip.lastSentBytesPerSecond = Math.round(ip.intervalSentBytes / seconds)
      ip.intervalReceivedBytes = 0
      ip.intervalSentBytes = 0
    }
    return point
  }

  sample(runtime: RuntimeSnapshot, intervalSeconds: number, at = Date.now()): StatisticsSnapshot {
    return this.snapshot(runtime, this.advance(runtime, intervalSeconds, at))
  }

  snapshot(runtime: RuntimeSnapshot = EMPTY_RUNTIME, latest?: StatisticsPoint): StatisticsSnapshot {
    const rpc = this.rpc.snapshot()
    const packets = this.packet.snapshot()
    return {
      startedAt: this.startedAt,
      updatedAt: latest?.at ?? Date.now(),
      activeConnections: this.connections.size,
      totalConnections: this.totalConnections,
      rpc: { ...rpc, errors: this.rpcErrors, errorRate: ratio(this.rpcErrors, rpc.count) },
      packets: { ...packets, bytes: this.packetBytes },
      traffic: {
        receivedBytes: this.receivedBytes,
        sentBytes: this.sentBytes,
        receivedBytesPerSecond: latest?.receivedBytes ?? 0,
        sentBytesPerSecond: latest?.sentBytes ?? 0,
      },
      runtime: { ...runtime },
      methods: this.methodSnapshots(),
      methodDistribution: this.methodCountSnapshots(),
      failures: this.failureSnapshots(rpc.count),
      failureReasons: this.failureReasonSnapshots(rpc.count),
      recentFailures: [...this.recentFailures],
      missingRpcs: {
        count: this.missingRpcCount,
        uniqueMethods: this.missingRpcs.size,
        methods: this.missingRpcSnapshots(),
      },
      fileRoutes: {
        directFiles: this.directFiles,
        relayFiles: this.relayFiles,
        totalFiles: this.directFiles + this.relayFiles,
        directRate: ratio(this.directFiles, this.directFiles + this.relayFiles),
        devices: this.fileRouteDeviceSnapshots(),
      },
      ips: this.ipSnapshots(),
      slowest: [...this.slowest],
    }
  }

  reset(at = Date.now()): void {
    this.startedAt = at
    this.rpc.reset()
    this.packet.reset()
    this.intervalRpc.reset()
    this.intervalPacket.reset()
    this.methods.clear()
    this.failures.clear()
    this.failureReasons.clear()
    this.missingRpcs.clear()
    this.slowest.length = 0
    this.recentFailures.length = 0
    this.fileRouteDevices.clear()
    this.fileRouteTransfers.clear()
    this.rpcErrors = 0
    this.missingRpcCount = 0
    this.intervalRpcErrors = 0
    this.packetBytes = 0
    this.receivedBytes = 0
    this.sentBytes = 0
    this.intervalReceivedBytes = 0
    this.intervalSentBytes = 0
    this.totalConnections = this.connections.size
    this.directFiles = 0
    this.relayFiles = 0
    this.series.seconds.length = 0
    this.series.minutes.length = 0
    this.series.hours.length = 0
    this.minuteBucket.points = []
    this.minuteBucket.key = -1
    this.hourBucket.points = []
    this.hourBucket.key = -1
    for (const ip of this.ips.values()) {
      ip.totalConnections = ip.activeConnections
      ip.receivedBytes = 0
      ip.sentBytes = 0
      ip.intervalReceivedBytes = 0
      ip.intervalSentBytes = 0
      ip.lastReceivedBytesPerSecond = 0
      ip.lastSentBytesPerSecond = 0
      ip.rpcCount = 0
    }
  }

  private methodSnapshots(): RpcMethodSnapshot[] {
    return [...this.methods.entries()].map(([method, state]) => {
      const distribution = state.histogram.snapshot()
      return {
        method, ...distribution, errors: state.errors,
        errorRate: ratio(state.errors, distribution.count), lastSeenAt: state.lastSeenAt,
      }
    }).sort((left, right) => right.p90Ms - left.p90Ms || right.count - left.count)
      .slice(0, this.options.topMethods)
  }

  private failureSnapshots(total: number): RpcFailureSnapshot[] {
    return [...this.failures.values()].map((failure) => ({
      ...failure,
      rate: ratio(failure.count, total),
    })).sort((left, right) => right.count - left.count || right.lastSeenAt - left.lastSeenAt)
  }

  private failureReasonSnapshots(total: number): RpcFailureReasonSnapshot[] {
    return [...this.failureReasons.values()].map((failure) => ({
      ...failure,
      rate: ratio(failure.count, total),
      methodErrorRate: ratio(failure.count, this.methods.get(failure.method)?.errors ?? 0),
    })).sort((left, right) => right.count - left.count || right.lastSeenAt - left.lastSeenAt)
      .slice(0, this.options.topMethods * 2)
  }

  private methodCountSnapshots(): RpcMethodCountSnapshot[] {
    return [...this.methods.entries()].map(([method, state]) => ({
      method, count: state.histogram.count,
    })).sort((left, right) => right.count - left.count || left.method.localeCompare(right.method))
      .slice(0, this.options.topMethods)
  }

  private missingRpcSnapshots(): MissingRpcSnapshot[] {
    return [...this.missingRpcs.entries()].map(([method, state]) => ({
      method, count: state.count, lastSeenAt: state.lastSeenAt,
    })).sort((left, right) => right.count - left.count || right.lastSeenAt - left.lastSeenAt)
      .slice(0, this.options.topMethods)
  }

  private fileRouteDeviceSnapshots(): FileRouteDeviceSnapshot[] {
    return [...this.fileRouteDevices.values()].map((device) => ({
      ...device,
      totalFiles: device.directFiles + device.relayFiles,
      directRate: ratio(device.directFiles, device.directFiles + device.relayFiles),
    })).sort((left, right) =>
      right.totalFiles - left.totalFiles
      || right.lastSeenAt - left.lastSeenAt)
      .slice(0, 500)
  }

  private ipSnapshots(): IpSnapshot[] {
    return [...this.ips.entries()].map(([address, state]) => ({
      address,
      activeConnections: state.activeConnections,
      totalConnections: state.totalConnections,
      receivedBytes: state.receivedBytes,
      sentBytes: state.sentBytes,
      receivedBytesPerSecond: state.lastReceivedBytesPerSecond,
      sentBytesPerSecond: state.lastSentBytesPerSecond,
      rpcCount: state.rpcCount,
      lastSeenAt: state.lastSeenAt,
    })).sort((left, right) =>
      right.activeConnections - left.activeConnections
      || right.receivedBytes + right.sentBytes - left.receivedBytes - left.sentBytes)
      .slice(0, this.options.topIps)
  }

  private ip(address: string, at: number): [string, IpState] {
    return getOrCreateCapped(this.ips, address, MAX_IPS, 'other', () => ({
      activeConnections: 0, totalConnections: 0, receivedBytes: 0, sentBytes: 0,
      intervalReceivedBytes: 0, intervalSentBytes: 0,
      lastReceivedBytesPerSecond: 0, lastSentBytesPerSecond: 0,
      rpcCount: 0, lastSeenAt: at,
    }))
  }

  private pruneFileRouteTransfers(at: number): void {
    for (const [key, lastSeenAt] of this.fileRouteTransfers) {
      if (
        at - lastSeenAt < FILE_ROUTE_TRANSFER_TTL_MS
        && this.fileRouteTransfers.size <= MAX_FILE_ROUTE_TRANSFERS
      ) break
      this.fileRouteTransfers.delete(key)
    }
  }

  private recordFailureReason(
    method: string,
    category: RpcFailureCategory,
    errorCode: number,
    errorMessage: string,
    at: number,
  ): void {
    const [, state] = getOrCreateCapped(
      this.failureReasons,
      `${method}\u0000${errorCode}\u0000${errorMessage}`,
      MAX_FAILURE_REASONS,
      `*\u0000${errorCode}\u0000${OVERFLOW_FAILURE_REASON}`,
      () => ({ method, category, errorCode, errorMessage, count: 0, lastSeenAt: at }),
      () => ({ method: '*', category, errorCode, errorMessage: OVERFLOW_FAILURE_REASON, count: 0, lastSeenAt: at }),
    )
    state.count++
    state.lastSeenAt = at
  }
}

function getOrCreateCapped<V>(
  map: Map<string, V>,
  key: string,
  limit: number,
  overflowKey: string,
  create: () => V,
  createOverflow: () => V = create,
): [string, V] {
  let resolvedKey = key
  let value = map.get(resolvedKey)
  const overflowed = !value && map.size >= limit
  if (overflowed) {
    resolvedKey = overflowKey
    value = map.get(resolvedKey)
  }
  if (!value) {
    value = overflowed ? createOverflow() : create()
    map.set(resolvedKey, value)
  }
  return [resolvedKey, value]
}

function rollBucket(
  bucket: RollupBucket,
  target: StatisticsPoint[],
  key: number,
  point?: StatisticsPoint,
): StatisticsPoint | undefined {
  let flushed: StatisticsPoint | undefined
  if (bucket.key !== -1 && key !== bucket.key && bucket.points.length) {
    flushed = aggregatePoints(bucket.points)
    appendBounded(target, flushed, bucket.retention)
    bucket.points = []
  }
  bucket.key = key
  if (point) bucket.points.push(point)
  return flushed
}

function appendBounded<T>(items: T[], value: T, maximum: number): void {
  items.push(value)
  if (items.length > maximum) items.splice(0, items.length - maximum)
}

function ratio(value: number, total: number): number {
  return total ? round(value / total) : 0
}

function aggregatePoints(points: StatisticsPoint[]): StatisticsPoint {
  let rpcCount = 0, rpcErrors = 0, rpcP90Ms = 0, rpcP99Ms = 0
  let packetCount = 0, packetP90Ms = 0, receivedBytes = 0, sentBytes = 0
  let cpuPercent = 0, eventLoopDelayP99Ms = 0, gcDurationMs = 0
  for (const point of points) {
    rpcCount += point.rpcCount
    rpcErrors += point.rpcErrors
    if (point.rpcP90Ms > rpcP90Ms) rpcP90Ms = point.rpcP90Ms
    if (point.rpcP99Ms > rpcP99Ms) rpcP99Ms = point.rpcP99Ms
    packetCount += point.packetCount
    if (point.packetP90Ms > packetP90Ms) packetP90Ms = point.packetP90Ms
    receivedBytes += point.receivedBytes
    sentBytes += point.sentBytes
    cpuPercent += point.cpuPercent
    if (point.eventLoopDelayP99Ms > eventLoopDelayP99Ms) eventLoopDelayP99Ms = point.eventLoopDelayP99Ms
    gcDurationMs += point.gcDurationMs
  }
  const last = points.at(-1)!
  const count = points.length
  return {
    at: last.at,
    rpcCount,
    rpcErrors,
    rpcP90Ms,
    rpcP99Ms,
    packetCount,
    packetP90Ms,
    receivedBytes: round(receivedBytes / count),
    sentBytes: round(sentBytes / count),
    activeConnections: last.activeConnections,
    cpuPercent: round(cpuPercent / count),
    rssBytes: last.rssBytes,
    heapUsedBytes: last.heapUsedBytes,
    externalBytes: last.externalBytes,
    arrayBuffersBytes: last.arrayBuffersBytes,
    cgroupMemoryCurrentBytes: last.cgroupMemoryCurrentBytes,
    cgroupAnonBytes: last.cgroupAnonBytes,
    cgroupFileBytes: last.cgroupFileBytes,
    cgroupSwapBytes: last.cgroupSwapBytes,
    eventLoopDelayP99Ms,
    gcDurationMs,
  }
}

function classifyRpcFailure(errorCode: number, errorMessage?: string): RpcFailureCategory {
  if (errorMessage?.startsWith('METHOD_NOT_IMPLEMENTED:')) return 'not-implemented'
  if (errorCode === 401 || errorMessage?.includes('AUTH_KEY_UNREGISTERED')) return 'unauthorized'
  if (errorCode === 429 || errorMessage?.includes('FLOOD_WAIT')) return 'rate-limit'
  if (errorCode === 400) return 'bad-request'
  if (errorCode >= 500) return 'internal'
  return 'other'
}

function normalizeText(value?: string): string | undefined {
  const normalized = value?.replace(/\s+/g, ' ').trim()
  if (!normalized) return
  return normalized.length <= MAX_ERROR_MESSAGE_LENGTH
    ? normalized
    : `${normalized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`
}
