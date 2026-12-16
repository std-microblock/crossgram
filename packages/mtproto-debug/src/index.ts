import type { Context } from 'cordis'
import type { Request, Response } from '@cordisjs/plugin-server'
import type {} from '@cordisjs/plugin-timer'
import type {} from 'cordis-webui-react'
import type { MtprotoDebugEvent } from '@mtproto-relay/mtproto'
import z from 'schemastery'
import { serializeDebugEvent } from './serialize.js'
import { CaptureQueryError, parseCaptureQuery, queryCapture } from './capture-api.js'
import {
  DEFAULT_RECORDINGS_API_PATH, DEFAULT_RECORDINGS_PATH, RecordingError, RecordingStore,
  buildRecordingDocument, recordingAttachmentFileName, resolveConfiguredPath,
} from './recordings.js'
import { DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS, MIN_MAX_EVENTS, normalizeMaxEvents } from './limits.js'
import type { CapturedMtprotoEvent, MtprotoDebugData } from './types.js'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export const name = 'mtproto-debug'
export const inject = ['mtproto', 'server', 'timer', 'webui']

const FLUSH_BATCH_SIZE = 250
const FLUSH_DELAY_MS = 50

export interface Config {
  maxEvents: number
  initiallyPaused: boolean
  apiPath: string
  recordingsPath: string
  recordingsApiPath: string
  maxRecordings: number
}

export const Config = z.object({
  maxEvents: z.natural().min(MIN_MAX_EVENTS).max(MAX_MAX_EVENTS).default(DEFAULT_MAX_EVENTS),
  initiallyPaused: z.boolean().default(false),
  apiPath: z.string().default('/api/mtproto-debug/events'),
  recordingsPath: z.string().default(DEFAULT_RECORDINGS_PATH),
  recordingsApiPath: z.string().default(DEFAULT_RECORDINGS_API_PATH),
  maxRecordings: z.natural().min(1).max(1_000).default(50),
}).i18n({
  'en-US': enUS,
  'zh-CN': zhCN,
})

export function apply(ctx: Context, config: Config): void {
  let maxEvents = config.maxEvents
  const apiPath = normalizeApiPath(config.apiPath)
  const recordingsApiPath = normalizeApiPath(config.recordingsApiPath)
  const store = new RecordingStore(
    resolveConfiguredPath(ctx.baseUrl, config.recordingsPath),
    config.maxRecordings,
  )
  const events: CapturedMtprotoEvent[] = []
  let dropped = 0
  let nextId = 0
  let pending: CapturedMtprotoEvent[] = []
  let cancelFlushTimer: (() => void) | undefined
  let disposeListener: (() => void) | undefined

  const trimEvents = (): number => {
    const overflow = events.length - maxEvents
    if (overflow <= 0) return 0
    events.splice(0, overflow)
    return overflow
  }
  const cancelFlush = () => {
    cancelFlushTimer?.()
    cancelFlushTimer = undefined
  }
  const syncState = (update: (value: MtprotoDebugData) => void) => {
    if (entry.hasSubscribers) entry.mutate(update)
    else update(data)
  }
  const flush = () => {
    cancelFlush()
    if (!pending.length) return
    events.push(...pending)
    pending = []
    dropped += trimEvents()
    // Captures stay server-side. Only bump the Muon revision when a client is
    // subscribed; the page reacts to it and fetches one summary page over HTTP.
    if (entry.hasSubscribers) {
      entry.mutate((value) => {
        value.dropped = dropped
        value.revision += 1
      })
    } else {
      data.dropped = dropped
    }
  }
  const scheduleFlush = () => {
    if (cancelFlushTimer) return
    cancelFlushTimer = ctx.timeout(() => {
      cancelFlushTimer = undefined
      flush()
    }, FLUSH_DELAY_MS)
  }
  const onDebug = (event: MtprotoDebugEvent) => {
    pending.push(serializeDebugEvent(event, ++nextId))
    if (pending.length >= Math.min(FLUSH_BATCH_SIZE, maxEvents)) flush()
    else scheduleFlush()
  }
  const setCapturing = (enabled: boolean) => {
    if (enabled && !disposeListener) {
      disposeListener = ctx.on('mtproto/debug', onDebug)
    } else if (!enabled && disposeListener) {
      disposeListener()
      disposeListener = undefined
    }
  }
  const captureSource = () => {
    flush()
    return { capturing: data.capturing, dropped, maxEvents, events }
  }

  const data: MtprotoDebugData = {
    capturing: !config.initiallyPaused,
    apiPath,
    recordingsApiPath,
    dropped: 0,
    maxEvents,
    revision: 0,
    async start() {
      setCapturing(true)
      syncState(value => { value.capturing = true })
    },
    async pause() {
      setCapturing(false)
      flush()
      syncState(value => { value.capturing = false })
    },
    async clear() {
      cancelFlush()
      pending = []
      events.length = 0
      dropped = 0
      syncState((value) => {
        value.dropped = 0
        value.revision += 1
      })
    },
    async setMaxEvents(value: number) {
      const next = normalizeMaxEvents(value)
      // 先把攒在 pending 里的事件冲进缓冲，这样缩小时它们才参与淘汰。
      flush()
      maxEvents = next
      dropped += trimEvents()
      syncState((state) => {
        state.maxEvents = next
        state.dropped = dropped
        state.revision += 1
      })
    },
  }

  const entry = ctx.webui.addEntry({
    baseUrl: import.meta.url,
    manifest: '../dist/manifest.json',
    routes: ['/mtproto-debug'],
  }, data)

  ctx.server.get(apiPath, jsonRoute(req =>
    queryCapture(captureSource(), parseCaptureQuery(req.query))))

  // 录制接口是普通 HTTP 路由而不是 Muon RPC：下载要走附件响应，列表/保存/删除
  // 也能直接被脚本调用，且录制本体永远不会经过 WebSocket。
  ctx.server.get(recordingsApiPath, jsonRoute(async () => {
    flush()
    return { recordings: await store.list(), directory: store.directory }
  }))
  ctx.server.post(recordingsApiPath, jsonRoute(async (req, res) => {
    const body = await parseRecordingRequest(req)
    const recording = await store.save({ ...captureSource(), label: body.label })
    res.status = 201
    return { recording }
  }))
  // 下载当前内存缓冲但不落盘。必须注册在 `/:id` 之前，否则 `current` 会被当成录制 id。
  ctx.server.get(`${recordingsApiPath}/current`, jsonRoute((req, res) => {
    const createdAt = Date.now()
    const document = buildRecordingDocument({
      createdAt,
      label: req.query.get('label'),
      ...captureSource(),
    })
    setAttachment(res, recordingAttachmentFileName(document.label, createdAt))
    return document
  }))
  ctx.server.get(`${recordingsApiPath}/:id`, jsonRoute(async (req, res) => {
    const { id } = req.params as { id: string }
    const { fileName, text } = await store.readText(id)
    setAttachment(res, fileName)
    res.text(text)
  }))
  ctx.server.delete(`${recordingsApiPath}/:id`, jsonRoute(async (req) => {
    const { id } = req.params as { id: string }
    await store.remove(id)
    return { deleted: id }
  }))

  setCapturing(data.capturing)
  ctx.effect(() => () => {
    setCapturing(false)
    cancelFlush()
    pending = []
  }, 'mtproto-debug.capture')
}

function jsonRoute<Req extends Request>(handler: (req: Req, res: Response) => unknown | Promise<unknown>) {
  return async (req: Req, res: Response) => {
    res.headers.set('cache-control', 'no-store')
    try {
      const body = await handler(req, res)
      if (body !== undefined) res.json(body)
    } catch (error) {
      if (error instanceof CaptureQueryError) res.status = 400
      else if (error instanceof RecordingError) res.status = error.status
      else throw error
      res.json({ error: error.message })
    }
  }
}

function setAttachment(res: Response, fileName: string): void {
  res.headers.set('content-type', 'application/json; charset=utf-8')
  res.headers.set('content-disposition', `attachment; filename="${fileName}"`)
}

async function parseRecordingRequest(req: Request): Promise<{ label?: unknown }> {
  const text = await req.text()
  if (!text.trim()) return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new RecordingError(400, 'Invalid recording request body')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RecordingError(400, 'Invalid recording request body')
  }
  return body as { label?: unknown }
}

function normalizeApiPath(value: string): string {
  const path = value.trim()
  if (!path.startsWith('/')) throw new Error(`MTProto debug apiPath must start with '/': ${value}`)
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

export type { CapturedMtprotoEvent, MtprotoDebugData } from './types.js'
export { DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS, MIN_MAX_EVENTS, normalizeMaxEvents } from './limits.js'
export { serializeDebugEvent, toDebugJson } from './serialize.js'
export {
  CaptureQueryError, parseCaptureQuery, queryCapture,
  type CaptureSource, type MtprotoCaptureFilters, type MtprotoCaptureSnapshot,
} from './capture-api.js'
export {
  buildRecordingDocument, createRecordingId, DEFAULT_RECORDINGS_API_PATH, DEFAULT_RECORDINGS_PATH,
  isRecordingId, MAX_RECORDING_LABEL_LENGTH, MAX_RECORDING_SLUG_LENGTH, normalizeRecordingLabel,
  RECORDING_FORMAT, RECORDING_VERSION, recordingAttachmentFileName, recordingFileName,
  RecordingError, RecordingStore, resolveConfiguredPath, slugifyRecordingLabel,
  type BuildRecordingDocumentInput, type CaptureRecording, type RecordingSummary,
  type SaveRecordingInput,
} from './recordings.js'
