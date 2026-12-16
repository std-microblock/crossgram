import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import type { CapturedMtprotoEvent } from '../src/types.js'
import type { MtprotoCaptureSnapshot } from '../src/capture-api.js'
import { sameOriginPath } from 'cordis-webui-react/utils'
import { fetchJson } from './http.js'

export const CAPTURE_PAGE_SIZE = 100
/**
 * Coalescing window for server-pushed capture revisions. The server bumps the
 * Muon `revision` field after each flush; the page waits this long before
 * fetching so a burst collapses into one request. There is no periodic timer.
 */
export const CAPTURE_FOLLOW_DELAY_MS = 250

export interface CaptureFilters {
  grep?: string
  typeName?: string
  excludeName?: string
  direction?: string
  phase?: string
  connectionId?: string
  field?: string
  since?: string
}
export type CaptureMode = 'latest' | 'older' | 'follow'

export interface CaptureController {
  readonly events: CapturedMtprotoEvent[]
  readonly snapshot: MtprotoCaptureSnapshot | undefined
  readonly loading: boolean
  readonly error: string
  readonly live: boolean
  readonly details: ReadonlyMap<number, CapturedMtprotoEvent>
  /** Counterparts fetched from outside the visible window, keyed by the row they complete. */
  readonly pairs: ReadonlyMap<number, CapturedMtprotoEvent>
  /** Reload the window (or page it with `older`); `follow` appends. */
  load(mode?: CaptureMode): Promise<void>
  loadDetails(event: CapturedMtprotoEvent): Promise<void>
  /** Fetch the hidden request/response counterpart of an event, if there is one. */
  loadPair(event: CapturedMtprotoEvent): Promise<void>
  /** Only these ids keep their fetched payload across the next window change. */
  keepDetails(ids: number[]): void
  /** Follow server-pushed revisions, or stop following entirely. */
  setLive(value: boolean): void
}

type StateUpdater<T> = T | ((current: T) => T)

function useRefState<T>(
  initial: T | (() => T),
): [RefObject<T>, (next: StateUpdater<T>) => void] {
  const [value, setState] = useState(initial)
  const ref = useRef(value)
  const set = useCallback((next: StateUpdater<T>) => {
    const resolved =
      typeof next === 'function'
        ? (next as (current: T) => T)(ref.current)
        : next
    ref.current = resolved
    setState(resolved)
  }, [])
  return [ref, set]
}

function mergeEvents(
  base: readonly CapturedMtprotoEvent[],
  incoming: readonly CapturedMtprotoEvent[],
): CapturedMtprotoEvent[] {
  const merged = new Map(base.map((event) => [event.id, event]))
  for (const event of incoming) merged.set(event.id, event)
  return [...merged.values()].sort((a, b) => a.id - b.id)
}

function dedupeJob<K>(
  jobs: Map<K, Promise<void>>,
  key: K,
  run: () => Promise<void>,
): Promise<void> {
  const pending = jobs.get(key)
  if (pending) return pending
  const task = run().finally(() => {
    if (jobs.get(key) === task) jobs.delete(key)
  })
  jobs.set(key, task)
  return task
}

export function useCapturePages(
  endpoint: string | undefined,
  filters: CaptureFilters,
  enabled: boolean,
  revision: number,
): CaptureController {
  const [eventsRef, setEvents] = useRefState<CapturedMtprotoEvent[]>([])
  const [snapshotRef, setSnapshot] = useRefState<
    MtprotoCaptureSnapshot | undefined
  >(undefined)
  const [loadingRef, setLoading] = useRefState(false)
  const [errorRef, setError] = useRefState('')
  const [liveRef, setLiveValue] = useRefState(true)
  const [detailsRef, setDetails] = useRefState(
    () => new Map<number, CapturedMtprotoEvent>(),
  )
  const [pairsRef, setPairs] = useRefState(
    () => new Map<number, CapturedMtprotoEvent>(),
  )
  // Always read the latest inputs from async callbacks and timers.
  const endpointRef = useRef(endpoint)
  const filtersRef = useRef(filters)
  const enabledRef = useRef(enabled)
  endpointRef.current = endpoint
  filtersRef.current = filters
  enabledRef.current = enabled
  const controllers = useRef(new Set<AbortController>())
  const detailJobs = useRef(new Map<number, Promise<void>>())
  const pairJobs = useRef(new Map<number, Promise<void>>())
  const active = useRef(true)
  const generation = useRef(0)
  const initial = useRef(true)
  const cursor = useRef<number | undefined>(undefined)
  const wantedDetails = useRef(new Set<number>())
  const followTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const followPending = useRef(false)
  const lastRevision = useRef(revision)
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const cancel = useCallback(() => {
    generation.current++
    for (const controller of controllers.current) controller.abort()
    controllers.current.clear()
    clearTimeout(followTimer.current)
    followPending.current = false
    setLoading(false)
  }, [setLoading])

  const request = useCallback(
    async (
      params: URLSearchParams,
      detail = false,
    ): Promise<MtprotoCaptureSnapshot> => {
      // Payload fetches outlive the visible window: paging or following must
      // not abort the detail an operator just opened.
      const controller = detail ? undefined : new AbortController()
      if (controller) controllers.current.add(controller)
      try {
        const url = new URL(sameOriginPath(endpointRef.current!))
        url.search = params.toString()
        const parsed = (await fetchJson(url.href, {
          failure: 'Capture request failed',
          maxBytes: detail ? 8 * 1024 * 1024 : 2 * 1024 * 1024,
          truncatedMessage: detail
            ? 'This payload exceeds the 8 MiB preview budget. Use the raw event link to inspect it separately.'
            : 'This summary page exceeds the 2 MiB preview budget.',
          signal: controller?.signal,
        })) as MtprotoCaptureSnapshot
        if (!parsed || !Array.isArray(parsed.events))
          throw new Error('Invalid capture response')
        return parsed
      } finally {
        if (controller) controllers.current.delete(controller)
      }
    },
    [],
  )

  const loadRef = useRef<(mode?: CaptureMode) => Promise<void>>(async () => {})
  /** One follow fetch per coalescing window, and only while following. */
  const scheduleFollow = useCallback(() => {
    if (
      !active.current ||
      !enabledRef.current ||
      !liveRef.current ||
      document.hidden
    )
      return
    if (loadingRef.current) {
      followPending.current = true
      return
    }
    clearTimeout(followTimer.current)
    followTimer.current = setTimeout(
      () => void loadRef.current('follow'),
      CAPTURE_FOLLOW_DELAY_MS,
    )
  }, [liveRef, loadingRef])

  const load = useCallback(
    async (mode: CaptureMode = 'latest') => {
      if (
        !active.current ||
        !enabledRef.current ||
        !endpointRef.current ||
        (mode === 'follow' && loadingRef.current)
      )
        return
      if (mode !== 'follow') {
        cancel()
        if (mode === 'latest') setLiveValue(true)
      }
      const current = generation.current
      setLoading(true)
      setError('')
      const params = new URLSearchParams({
        limit: String(CAPTURE_PAGE_SIZE),
        summary: 'true',
      })
      for (const [key, value] of Object.entries(filtersRef.current))
        if (value?.trim()) params.set(key, value.trim())
      const rows = eventsRef.current
      if (mode === 'older' && rows[0])
        params.set('beforeId', String(rows[0].id))
      if (mode === 'follow' && cursor.current !== undefined)
        params.set('afterId', String(cursor.current))
      try {
        const result = await request(params)
        if (!active.current || current !== generation.current) return
        if (mode === 'follow') {
          const retained = eventsRef.current.filter(
            (event) =>
              result.oldestId !== undefined && event.id >= result.oldestId,
          )
          setEvents(mergeEvents(retained, result.events))
        } else if (mode === 'older') {
          setEvents(mergeEvents(eventsRef.current, result.events))
        } else {
          setEvents(result.events)
        }
        if (mode !== 'older') {
          cursor.current = result.hasNewer
            ? result.events.at(-1)?.id
            : result.newestId
        }
        setSnapshot(
          mode === 'follow' &&
            eventsRef.current.length &&
            result.oldestId !== undefined
            ? { ...result, hasOlder: eventsRef.current[0].id > result.oldestId }
            : result,
        )
        const visible = new Set(eventsRef.current.map((event) => event.id))
        setDetails(
          (value) =>
            new Map(
              [...value].filter(
                ([id]) => visible.has(id) && wantedDetails.current.has(id),
              ),
            ),
        )
      } catch (cause) {
        if (active.current && current === generation.current)
          setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (active.current && current === generation.current) {
          setLoading(false)
          if (followPending.current) {
            followPending.current = false
            scheduleFollow()
          }
        }
      }
    },
    [
      cancel,
      eventsRef,
      loadingRef,
      request,
      scheduleFollow,
      setDetails,
      setError,
      setEvents,
      setLiveValue,
      setLoading,
      setSnapshot,
    ],
  )
  loadRef.current = load

  const keepDetails = useCallback(
    (ids: number[]) => {
      wantedDetails.current = new Set(ids.slice(0, 2))
      setDetails(
        (value) =>
          new Map([...value].filter(([id]) => wantedDetails.current.has(id))),
      )
    },
    [setDetails],
  )

  const loadDetails = useCallback(
    (event: CapturedMtprotoEvent): Promise<void> => {
      if (!event.payloadOmitted || detailsRef.current.has(event.id))
        return Promise.resolve()
      return dedupeJob(detailJobs.current, event.id, async () => {
        try {
          const result = await request(
            new URLSearchParams({ id: String(event.id), limit: '1' }),
            true,
          )
          if (!active.current || !wantedDetails.current.has(event.id)) return
          const detail = result.events.find((item) => item.id === event.id)
          if (!detail)
            throw new Error('This event has expired from the capture buffer.')
          setDetails((value) => new Map(value).set(event.id, detail))
        } catch (cause) {
          if (active.current && wantedDetails.current.has(event.id))
            setError(cause instanceof Error ? cause.message : String(cause))
        }
      })
    },
    [detailsRef, request, setDetails, setError],
  )

  const loadPair = useCallback(
    (event: CapturedMtprotoEvent): Promise<void> => {
      if (!event.messageId && !event.requestMessageId) return Promise.resolve()
      return dedupeJob(pairJobs.current, event.id, async () => {
        const params = new URLSearchParams({ limit: '4' })
        if (event.requestMessageId)
          params.set('messageId', event.requestMessageId)
        else params.set('requestMessageId', event.messageId!)
        if (event.connectionId) params.set('connectionId', event.connectionId)
        try {
          const result = await request(params, true)
          if (!active.current) return
          const partner = event.requestMessageId
            ? result.events.find(
                (item) =>
                  item.messageId === event.requestMessageId &&
                  !item.requestMessageId,
              )
            : result.events.find(
                (item) => item.requestMessageId === event.messageId,
              )
          if (!partner || partner.id === event.id) return
          setPairs((value) => new Map(value).set(event.id, partner))
        } catch {
          // A missing or oversized counterpart only costs the second pane.
        }
      })
    },
    [request, setPairs],
  )

  const filtersKey = JSON.stringify(filters)
  useEffect(() => {
    cancel()
    clearTimeout(debounce.current)
    if (!enabled || !endpoint) return
    setEvents([])
    setDetails(new Map())
    setPairs(new Map())
    wantedDetails.current.clear()
    cursor.current = undefined
    setSnapshot(undefined)
    setError('')
    debounce.current = setTimeout(
      () => void load('latest'),
      initial.current ? 0 : 200,
    )
    initial.current = false
  }, [
    cancel,
    enabled,
    endpoint,
    filtersKey,
    load,
    setDetails,
    setError,
    setEvents,
    setPairs,
    setSnapshot,
  ])

  useEffect(() => {
    active.current = true
    const visibility = () => {
      if (document.hidden) clearTimeout(followTimer.current)
      else if (liveRef.current) void loadRef.current('follow')
    }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      active.current = false
      cancel()
      clearTimeout(debounce.current)
      document.removeEventListener('visibilitychange', visibility)
      wantedDetails.current.clear()
    }
  }, [cancel, liveRef])

  useEffect(() => {
    if (revision === lastRevision.current) return
    lastRevision.current = revision
    scheduleFollow()
  }, [revision, scheduleFollow])

  const setLiveMode = useCallback(
    (value: boolean) => {
      setLiveValue(value)
      if (value) void load('latest')
      else clearTimeout(followTimer.current)
    },
    [load, setLiveValue],
  )

  return {
    get events() {
      return eventsRef.current
    },
    get snapshot() {
      return snapshotRef.current
    },
    get loading() {
      return loadingRef.current
    },
    get error() {
      return errorRef.current
    },
    get live() {
      return liveRef.current
    },
    get details() {
      return detailsRef.current
    },
    get pairs() {
      return pairsRef.current
    },
    load,
    loadDetails,
    loadPair,
    keepDetails,
    setLive: setLiveMode,
  }
}
