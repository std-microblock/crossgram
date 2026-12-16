import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type { MtprotoDebugData } from '../src/types.js'
import {
  completeEventGroup,
  getRpcResultMetrics,
  groupRpcEvents,
} from '../src/event-groups.js'
import { useRpc, type PageProps } from 'cordis-webui-react/client'
import { Icon } from 'cordis-webui-react/icons'
import {
  ActionError,
  LiveContent,
  Notice,
  useAction,
} from 'cordis-webui-react/components'
import { copyText, formatMs, sameOriginPath } from 'cordis-webui-react/utils'
import { useCapturePages, type CaptureFilters } from './capture.js'
import {
  DEFAULT_BUFFER_SIZE,
  parseBufferSize,
  readStoredBufferSize,
  storeBufferSize,
} from './buffer-size.js'
import {
  deleteRecording,
  listRecordings,
  saveRecording,
  type SavedLogs,
} from './recordings.js'
import { CaptureInspector, formatClock } from './inspector.js'
import {
  BufferSizeModal,
  EventContextMenu,
  SaveLogModal,
  SavedLogsModal,
  useDismiss,
} from './modals.js'

export { JsonTree } from './json-tree.js'
export { formatClock } from './inspector.js'
export { formatLogTime, joinPath } from './modals.js'

/** Distance from the bottom that still counts as "tailing the newest event". */
const TAIL_BOTTOM_SLACK_PX = 24
/** Distance from the top that starts loading the previous page of events. */
const OLDER_TRIGGER_PX = 80

type SaveMenu = { id: number, x: number, y: number }

export default function CapturePage(props: PageProps) {
  const rpc = useRpc<MtprotoDebugData>(props.entryId)
  const action = useAction()
  const settings = useAction()
  const save = useAction()
  const logs = useAction()
  const [filters, setFilters] = useState<CaptureFilters>({})
  const [expanded, setExpanded] = useState<number | undefined>(undefined)
  const [pane, setPane] = useState<'event' | 'result'>('event')
  const [showFilters, setShowFilters] = useState(false)
  const [flash, setFlash] = useState('')
  const [menu, setMenu] = useState<SaveMenu>()
  const [moreOpen, setMoreOpen] = useState(false)
  const [clearArmed, setClearArmed] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [logsOpen, setLogsOpen] = useState(false)
  const [bufferOpen, setBufferOpen] = useState(false)
  const [bufferDraft, setBufferDraft] = useState(String(DEFAULT_BUFFER_SIZE))
  const [logName, setLogName] = useState('')
  const [savedLogs, setSavedLogs] = useState<SavedLogs>()
  const [follow, setFollow] = useState(true)
  const [newCount, setNewCount] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const clearRef = useRef<HTMLButtonElement>(null)
  const capture = useCapturePages(
    rpc.data.apiPath,
    filters,
    rpc.ready,
    rpc.data.revision,
  )
  const groups = useMemo(
    () =>
      new Map(
        groupRpcEvents(capture.events).map((group) => [group.event.id, group]),
      ),
    [capture.events],
  )
  // The list tails the buffer: oldest event on top, newest at the bottom.
  const ids = useMemo(() => [...groups.keys()], [groups])
  const newestId = ids.at(-1)
  const followRef = useRef(follow)
  const newestSeen = useRef<number | undefined>(undefined)
  followRef.current = follow

  useEffect(() => {
    if (expanded !== undefined && !groups.has(expanded)) {
      setExpanded(undefined)
      capture.keepDetails([])
    }
  }, [expanded, groups])

  const setFilter = (key: keyof CaptureFilters, value: string) =>
    setFilters((previous) => ({ ...previous, [key]: value }))
  const filterType = (mode: 'include' | 'exclude', name: string) =>
    setFilters((value) => ({
      ...value,
      typeName: mode === 'include' ? name : '',
      excludeName: mode === 'exclude' ? name : '',
    }))
  const select = (id: number | undefined) => {
    setPane('event')
    if (id === undefined) {
      setExpanded(undefined)
      capture.keepDetails([])
      return
    }
    const group = groups.get(id)
    if (!group) return
    setExpanded(id)
    setPane(group.event.requestMessageId ? 'result' : 'event')
    capture.keepDetails([id, ...(group.result ? [group.result.id] : [])])
    void capture.loadDetails(group.event)
    if (group.result) void capture.loadDetails(group.result)
    else void capture.loadPair(group.event)
  }

  useEffect(() => {
    // Re-apply the per-browser buffer size after reload without replacing the
    // page with an error banner if a lower bound rejects a stale value.
    if (!rpc.ready) return
    const stored = readStoredBufferSize()
    if (stored === undefined || stored === rpc.data.maxEvents) return
    void rpc.data.setMaxEvents(stored).catch((error: unknown) => {
      console.warn('Could not re-apply stored capture buffer size:', error)
    })
  }, [rpc.ready])

  const openBufferSize = () => {
    setBufferDraft(String(rpc.data.maxEvents))
    setBufferOpen(true)
  }
  const applyBufferSize = () => {
    void settings.run(async () => {
      const next = parseBufferSize(bufferDraft)
      await rpc.data.setMaxEvents(next)
      storeBufferSize(next)
      setBufferOpen(false)
    })
  }
  const rawLink = (id: number) => {
    const url = new URL(sameOriginPath(rpc.data.apiPath))
    url.searchParams.set('id', String(id))
    url.searchParams.set('limit', '1')
    return url.href
  }

  const filtersKey = JSON.stringify(filters)
  useEffect(() => {
    setExpanded(undefined)
    capture.keepDetails([])
    setFollow(true)
    setNewCount(0)
    requestAnimationFrame(() => {
      if (list.current) list.current.scrollTop = list.current.scrollHeight
    })
  }, [filtersKey])

  const tailToLatest = useCallback(() => {
    setFollow(true)
    setNewCount(0)
    requestAnimationFrame(() => {
      const element = list.current
      if (element) element.scrollTop = element.scrollHeight
    })
  }, [])

  const onScroll = () => {
    const element = list.current
    if (!element) return
    const atBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight <=
      TAIL_BOTTOM_SLACK_PX
    if (atBottom !== followRef.current) {
      followRef.current = atBottom
      setFollow(atBottom)
      if (atBottom) {
        setNewCount(0)
        newestSeen.current = newestId
      } else {
        newestSeen.current ??= newestId
      }
    }
    if (
      element.scrollTop <= OLDER_TRIGGER_PX &&
      capture.snapshot?.hasOlder &&
      !capture.loading
    ) {
      void capture.load('older')
    }
  }

  useEffect(() => {
    const element = list.current
    if (!element || newestId === undefined) return
    if (followRef.current) {
      element.scrollTop = element.scrollHeight
      newestSeen.current = newestId
    } else if (newestSeen.current !== undefined) {
      setNewCount(ids.filter((id) => id > newestSeen.current!).length)
    }
  }, [newestId])

  useEffect(() => {
    const element = list.current
    if (!element || capture.loading || !capture.snapshot?.hasOlder) return
    if (element.scrollHeight <= element.clientHeight + 1)
      void capture.load('older')
  }, [capture.events.length, capture.loading, capture.snapshot?.hasOlder])

  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(''), 2200)
    return () => clearTimeout(timer)
  }, [flash])

  const closeMenu = () => setMenu(undefined)
  useDismiss(menuRef, !!menu, closeMenu)
  useDismiss(moreRef, moreOpen, () => setMoreOpen(false))
  useDismiss(clearRef, clearArmed, () => setClearArmed(false))

  useEffect(() => {
    if (!menu) return
    // Ignore scrolls emitted during the initial layout right after opening.
    const opened = performance.now()
    const scrolled = () => {
      if (performance.now() - opened > 150) setMenu(undefined)
    }
    const target = list.current
    window.addEventListener('resize', closeMenu)
    target?.addEventListener('scroll', scrolled)
    requestAnimationFrame(() =>
      menuRef.current
        ?.querySelector<HTMLButtonElement>('.capture-menu-item:not(:disabled)')
        ?.focus(),
    )
    return () => {
      window.removeEventListener('resize', closeMenu)
      target?.removeEventListener('scroll', scrolled)
    }
  }, [menu])

  useEffect(() => {
    if (!clearArmed) return
    const timer = setTimeout(() => setClearArmed(false), 5000)
    return () => clearTimeout(timer)
  }, [clearArmed])

  const copy = async (label: string, value: string) => {
    try {
      await copyText(value)
      setFlash('Copied ' + label)
    } catch {
      setFlash('Copy failed')
    }
    setMenu(undefined)
  }
  const refreshLogs = async () => {
    const loaded = await logs.run(() =>
      listRecordings(rpc.data.recordingsApiPath),
    )
    if (loaded) setSavedLogs(loaded)
  }
  useEffect(() => {
    if (!rpc.ready) return
    void refreshLogs()
  }, [rpc.ready])

  const openSave = (name?: string) => {
    save.clear()
    setLogName(name ?? '')
    setSaveOpen(true)
    if (!savedLogs) void refreshLogs()
  }
  const openMenuFor = (id: number, x: number, y: number) => {
    if (expanded !== id) select(id)
    setMoreOpen(false)
    setMenu({ id, x, y })
  }
  const submitLog = () =>
    void save.run(async () => {
      const recording = await saveRecording(
        rpc.data.recordingsApiPath,
        logName,
      )
      setSaveOpen(false)
      setLogName('')
      setFlash('Saved log ' + (recording.label ?? recording.fileName))
      setLogsOpen(true)
      await refreshLogs()
    })
  const openLogs = () => {
    logs.clear()
    setLogsOpen(true)
    void refreshLogs()
  }
  const clearBuffer = () => {
    if (!clearArmed) {
      setClearArmed(true)
      return
    }
    setClearArmed(false)
    void action.run(async () => {
      await rpc.data.clear()
      select(undefined)
      setNewCount(0)
      await capture.load('latest')
    })
  }

  const total = capture.snapshot?.total ?? 0
  const shown = capture.events.length
  const maxEvents = rpc.data.maxEvents ?? 0
  const dropped = rpc.data.dropped ?? 0
  const recordingCount = savedLogs?.recordings.length ?? 0
  const chips: { key: keyof CaptureFilters, label: string }[] = []
  if (filters.typeName)
    chips.push({ key: 'typeName', label: 'Only: ' + filters.typeName })
  if (filters.excludeName)
    chips.push({ key: 'excludeName', label: 'Exclude: ' + filters.excludeName })
  if (filters.connectionId)
    chips.push({
      key: 'connectionId',
      label: 'Connection: ' + filters.connectionId,
    })
  if (filters.since)
    chips.push({ key: 'since', label: 'Since: ' + filters.since })
  if (filters.field)
    chips.push({ key: 'field', label: 'Field: ' + filters.field })

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      if (expanded !== undefined) {
        event.preventDefault()
        select(undefined)
      }
      return
    }
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || !ids.length)
      return
    event.preventDefault()
    const current = expanded === undefined ? -1 : ids.indexOf(expanded)
    const next =
      event.key === 'ArrowDown'
        ? Math.min(ids.length - 1, current + 1)
        : Math.max(0, current - 1)
    if (ids[next] !== undefined && ids[next] !== expanded) {
      select(ids[next])
      requestAnimationFrame(() =>
        list.current
          ?.querySelector('tr[aria-selected="true"]')
          ?.scrollIntoView({ block: 'nearest' }),
      )
    }
  }

  const menuGroup = menu ? groups.get(menu.id) : undefined
  const menuEvent = menu
    ? (capture.details.get(menu.id) ?? menuGroup?.event)
    : undefined
  const menuResult =
    menuGroup?.result &&
    (capture.details.get(menuGroup.result.id) ?? menuGroup.result)
  const selected = expanded === undefined ? undefined : groups.get(expanded)
  const selectedGroup = selected
    ? completeEventGroup(selected, capture.pairs.get(selected.event.id))
    : undefined
  const result = selectedGroup?.result
  const detail =
    pane === 'result' && result
      ? (capture.details.get(result.id) ?? result)
      : selectedGroup
        ? (capture.details.get(selectedGroup.event.id) ?? selectedGroup.event)
        : undefined
  const filtered =
    !!chips.length || !!filters.direction || !!filters.phase || !!filters.grep

  return (
    <>
      <ActionError error={action.error} />
      <LiveContent ready={rpc.ready}>
        <div className="workbench capture-workbench">
          <header className="workbench-header capture-header">
            <div className="capture-heading">
              <h1>MTProto capture</h1>
              <span
                className={
                  'capture-state ' + (rpc.data.capturing ? 'live' : 'paused')
                }
              >
                <span className="capture-state-dot" aria-hidden="true" />
                {rpc.data.capturing ? 'Capturing' : 'Capture paused'}
              </span>
            </div>
            <span className="workbench-sub capture-metrics">
              {total.toLocaleString()} retained
              <span className="capture-dot" aria-hidden="true">
                ·
              </span>
              <button
                className="capture-max"
                disabled={!rpc.ready}
                aria-label="Change capture buffer size"
                title="Events kept in memory before the oldest are dropped"
                onClick={openBufferSize}
              >
                {maxEvents.toLocaleString()} max
              </button>
              <span className="capture-dot" aria-hidden="true">
                ·
              </span>
              {dropped.toLocaleString()} dropped
            </span>
            <div className="workbench-actions capture-actions">
              <button
                className="button filled"
                disabled={action.busy || !rpc.ready}
                aria-label={
                  rpc.data.capturing ? 'Pause capture' : 'Resume capture'
                }
                title={
                  rpc.data.capturing
                    ? 'Stop recording new events into the buffer'
                    : 'Start recording events into the buffer'
                }
                onClick={() =>
                  void action.run(async () => {
                    await (rpc.data.capturing
                      ? rpc.data.pause()
                      : rpc.data.start())
                    await capture.load('latest')
                    tailToLatest()
                  })
                }
              >
                <Icon name={rpc.data.capturing ? 'pause' : 'play'} size={12} />
                <span className="capture-label">
                  {rpc.data.capturing ? 'Pause capture' : 'Resume capture'}
                </span>
              </button>
              <button
                className="button tonal"
                disabled={!rpc.ready || !total}
                aria-label="Save log"
                title={
                  total
                    ? 'Save the buffered events as a log on the server'
                    : 'Nothing to save yet'
                }
                onClick={() => openSave()}
              >
                <Icon name="save" size={13} />
                <span className="capture-label">Save log</span>
              </button>
              <button
                className="button outlined"
                disabled={!rpc.ready}
                aria-label="Saved logs"
                title="Browse logs saved on the server"
                onClick={openLogs}
              >
                <Icon name="logs" size={13} />
                <span className="capture-label">Saved logs</span>
                {recordingCount ? (
                  <span className="capture-count" aria-hidden="true">
                    {recordingCount}
                  </span>
                ) : null}
              </button>
              <button
                ref={clearRef}
                className={
                  'button ' +
                  (clearArmed ? 'danger capture-clear-armed' : 'outlined')
                }
                disabled={!rpc.ready || !total || action.busy}
                aria-label={clearArmed ? 'Confirm clear buffer' : 'Clear buffer'}
                title={
                  total
                    ? clearArmed
                      ? 'Click again to drop all ' +
                        total.toLocaleString() +
                        ' buffered events'
                      : 'Drop all ' +
                        total.toLocaleString() +
                        ' buffered events'
                    : 'Nothing to clear yet'
                }
                onClick={clearBuffer}
              >
                <Icon name="trash" size={13} />
                <span className="capture-label">
                  {clearArmed ? 'Confirm clear' : 'Clear'}
                </span>
              </button>
              <div className="capture-more" ref={moreRef}>
                <button
                  className="icon-button"
                  aria-label="More capture actions"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen(!moreOpen)}
                >
                  <Icon name="ellipsis" size={15} />
                </button>
                {moreOpen ? (
                  <div className="capture-menu capture-menu-right" role="menu">
                    <button
                      className="capture-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false)
                        void capture.load('latest')
                      }}
                    >
                      Reload newest events
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </header>
          <div className="workbench-toolbar capture-toolbar">
            <label className="field capture-search">
              <Icon name="search" size={13} className="capture-search-icon" />
              <input
                type="search"
                aria-label="Filter captured events"
                value={filters.grep ?? ''}
                placeholder="Filter by method, payload, connection…"
                onChange={(event) =>
                  setFilter('grep', event.currentTarget.value)
                }
              />
            </label>
            <select
              className="capture-select"
              aria-label="Direction"
              value={filters.direction ?? ''}
              onChange={(event) =>
                setFilter('direction', event.currentTarget.value)
              }
            >
              <option value="">All directions</option>
              <option value="client->server">Client → server</option>
              <option value="server->client">Server → client</option>
            </select>
            <select
              className="capture-select"
              aria-label="Phase"
              value={filters.phase ?? ''}
              onChange={(event) =>
                setFilter('phase', event.currentTarget.value)
              }
            >
              <option value="">All phases</option>
              <option value="handshake">Handshake</option>
              <option value="message">Message</option>
              <option value="connection">Connection</option>
            </select>
            <button
              className={'button ' + (showFilters ? 'tonal' : 'outlined')}
              aria-expanded={showFilters}
              aria-label="Filters"
              onClick={() => setShowFilters(!showFilters)}
            >
              <Icon name="filter" size={13} />
              <span className="capture-label">
                Filters{chips.length ? ' · ' + chips.length : ''}
              </span>
            </button>
          </div>
          {showFilters ? (
            <div className="workbench-toolbar capture-filter-panel">
              <label className="field">
                <input
                  aria-label="Connection ID"
                  placeholder="Connection ID"
                  value={filters.connectionId ?? ''}
                  onChange={(event) =>
                    setFilter('connectionId', event.currentTarget.value)
                  }
                />
              </label>
              <label className="field">
                <input
                  aria-label="Since"
                  placeholder="Since (5m, 1h, timestamp)"
                  value={filters.since ?? ''}
                  onChange={(event) =>
                    setFilter('since', event.currentTarget.value)
                  }
                />
              </label>
              <label className="field">
                <input
                  aria-label="Payload field"
                  placeholder="Field (payload.userId=123)"
                  value={filters.field ?? ''}
                  onChange={(event) =>
                    setFilter('field', event.currentTarget.value)
                  }
                />
              </label>
              <span className="muted capture-filter-hint">
                Filters apply live. Right-click an event to filter by its method
                or connection.
              </span>
            </div>
          ) : null}
          {chips.length ? (
            <div className="workbench-toolbar capture-chip-row">
              {chips.map((chip) => (
                <button
                  key={chip.key}
                  className="chip filter-chip"
                  title={'Remove filter: ' + chip.label}
                  aria-label={'Remove filter: ' + chip.label}
                  onClick={() => setFilter(chip.key, '')}
                >
                  {chip.label}
                  <Icon name="close" size={11} />
                </button>
              ))}
              <button
                className="button outlined capture-chip-clear"
                onClick={() => setFilters({})}
              >
                Clear filters
              </button>
            </div>
          ) : null}
          <div className="workbench-body capture-body">
            <div
              ref={list}
              className="workbench-scroll capture-list"
              role="list"
              aria-label="Captured MTProto events"
              tabIndex={0}
              onScroll={onScroll}
              onKeyDown={onListKeyDown}
            >
              <table className="workbench-table capture-table">
                <thead>
                  <tr>
                    <th className="capture-col-time">Time</th>
                    <th>Method</th>
                    <th className="capture-col-conn">Connection</th>
                    <th className="cell-right capture-col-duration">
                      Duration
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {ids.map((id) => {
                    const group = groups.get(id)!
                    const event = capture.details.get(id) ?? group.event
                    const groupResult = group.result
                      ? (capture.details.get(group.result.id) ?? group.result)
                      : undefined
                    const metrics = getRpcResultMetrics(event, groupResult)
                    return (
                      <tr
                        key={id}
                        className={
                          'capture-row' +
                          (metrics?.state === 'error' ? ' rpc-error' : '')
                        }
                        aria-selected={expanded === id}
                        onClick={(click) => {
                          if ((click.target as HTMLElement).closest('button'))
                            return
                          select(expanded === id ? undefined : id)
                        }}
                        onContextMenu={(contextEvent) => {
                          contextEvent.preventDefault()
                          openMenuFor(
                            id,
                            contextEvent.clientX,
                            contextEvent.clientY,
                          )
                        }}
                      >
                        <td className="capture-time">
                          <time
                            dateTime={new Date(event.timestamp).toISOString()}
                          >
                            {formatClock(event.timestamp)}
                          </time>
                        </td>
                        <td className="cell-grow capture-name">
                          <button
                            className="capture-row-header"
                            aria-expanded={expanded === id}
                            onClick={() =>
                              select(expanded === id ? undefined : id)
                            }
                          >
                            <span
                              className={
                                'capture-direction ' +
                                (event.direction === 'client->server'
                                  ? 'outgoing'
                                  : 'incoming')
                              }
                              aria-hidden="true"
                              title={
                                event.direction === 'client->server'
                                  ? 'Client → server'
                                  : 'Server → client'
                              }
                            >
                              <Icon
                                name={
                                  event.direction === 'client->server'
                                    ? 'arrowUpRight'
                                    : 'arrowDownLeft'
                                }
                                size={12}
                              />
                            </span>
                            <strong>{event.name}</strong>
                            {event.phase === 'message' ? null : (
                              <span className="chip capture-phase">
                                {event.phase}
                              </span>
                            )}
                            {metrics?.state === 'error' ? (
                              <span className="chip capture-badge-error">
                                error
                              </span>
                            ) : null}
                            {metrics?.state === 'slow' ? (
                              <span className="chip capture-badge-slow">
                                slow
                              </span>
                            ) : null}
                          </button>
                        </td>
                        <td className="capture-col-conn capture-conn">
                          {event.connectionId}
                        </td>
                        <td className="cell-right capture-duration">
                          {metrics ? (
                            <span
                              className={
                                metrics.state === 'error'
                                  ? 'capture-error'
                                  : metrics.state === 'slow'
                                    ? 'capture-slow'
                                    : undefined
                              }
                            >
                              {formatMs(metrics.durationMs)}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {!ids.length && !capture.loading ? (
                <div className="capture-empty">
                  <Icon
                    name={total ? 'search' : 'terminal'}
                    size={20}
                    className="capture-empty-icon"
                  />
                  <h3>{total ? 'No events match' : 'Nothing captured yet'}</h3>
                  <p className="muted">
                    {total
                      ? 'No event in the retained buffer matches the current filters.'
                      : rpc.data.capturing
                        ? 'Events show up here as soon as a client talks to the relay.'
                        : 'Capture is paused, so nothing new is being recorded.'}
                  </p>
                  {total && filtered ? (
                    <button
                      className="button outlined"
                      onClick={() => setFilters({})}
                    >
                      Clear filters
                    </button>
                  ) : null}
                  {!total && !rpc.data.capturing ? (
                    <button
                      className="button filled"
                      onClick={() =>
                        void action.run(async () => {
                          await rpc.data.start()
                          await capture.load('latest')
                        })
                      }
                    >
                      Resume capture
                    </button>
                  ) : null}
                </div>
              ) : null}
              {capture.loading && ids.length ? (
                <p className="capture-list-note muted" role="status">
                  Loading events…
                </p>
              ) : null}
              {!capture.snapshot?.hasOlder && ids.length ? (
                <p className="capture-list-note muted">
                  Start of retained capture
                </p>
              ) : null}
              {!follow ? (
                <button
                  className="capture-jump"
                  onClick={tailToLatest}
                  aria-label={
                    newCount
                      ? newCount + ' new events, jump to latest'
                      : 'Jump to latest events'
                  }
                >
                  <Icon name="arrowDownLeft" size={13} />
                  {newCount
                    ? newCount + (newCount === 1 ? ' new event' : ' new events')
                    : 'Jump to latest'}
                </button>
              ) : null}
            </div>
            {selectedGroup && detail ? (
              <CaptureInspector
                group={selectedGroup}
                detail={detail}
                pane={pane}
                onSelectPane={(next) => {
                  setPane(next)
                  if (next === 'result' && selectedGroup.result)
                    void capture.loadDetails(selectedGroup.result)
                }}
                onClose={() => select(undefined)}
                onCopy={(label, value) => void copy(label, value)}
                onMenu={(rect) => openMenuFor(detail.id, rect.left, rect.bottom)}
                rawLink={rawLink}
              />
            ) : null}
          </div>
          <div className="workbench-footer capture-footer">
            <span className="capture-footer-left">
              {shown.toLocaleString()} of {total.toLocaleString()} events
              {filtered ? ' (filtered)' : ''}
            </span>
            <span className="capture-footer-tail">
              {capture.loading
                ? 'Loading…'
                : follow
                  ? 'Tailing newest events'
                  : 'Scrolled back · new events are kept'}
            </span>
          </div>
          {bufferOpen ? (
            <BufferSizeModal
              draft={bufferDraft}
              ready={rpc.ready}
              status={settings}
              onDraftChange={setBufferDraft}
              onApply={applyBufferSize}
              onClose={() => setBufferOpen(false)}
            />
          ) : null}
          {saveOpen ? (
            <SaveLogModal
              total={total}
              logName={logName}
              recordingsApiPath={rpc.data.recordingsApiPath}
              directory={savedLogs?.directory}
              status={save}
              onLogNameChange={setLogName}
              onSubmit={submitLog}
              onClose={() => setSaveOpen(false)}
            />
          ) : null}
          {logsOpen ? (
            <SavedLogsModal
              total={total}
              recordingsApiPath={rpc.data.recordingsApiPath}
              savedLogs={savedLogs}
              status={logs}
              onCopy={(label, value) => void copy(label, value)}
              onDelete={async (id) => {
                await deleteRecording(rpc.data.recordingsApiPath, id)
                await refreshLogs()
              }}
              onRefresh={() => void refreshLogs()}
              onSaveCurrent={() => {
                setLogsOpen(false)
                openSave()
              }}
              onClose={() => setLogsOpen(false)}
            />
          ) : null}
        </div>
        {capture.error ? (
          <div className="capture-error-toast">
            <Notice tone="error">{capture.error}</Notice>
          </div>
        ) : null}
        {menu && menuGroup && menuEvent ? (
          <EventContextMenu
            menuRef={menuRef}
            x={menu.x}
            y={menu.y}
            event={menuEvent}
            result={menuResult}
            filtered={filtered}
            rawLink={rawLink(menu.id)}
            onCopy={(label, value) => void copy(label, value)}
            onFilterType={filterType}
            onFilterConnection={(id) => setFilter('connectionId', id)}
            onClearFilters={() => setFilters({})}
            onClose={closeMenu}
          />
        ) : null}
        {flash ? (
          <div className="capture-flash" role="status">
            {flash}
          </div>
        ) : null}
      </LiveContent>
    </>
  )
}
