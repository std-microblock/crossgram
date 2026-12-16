import { useEffect, useRef, type RefObject } from 'react'
import type { CapturedMtprotoEvent } from '../src/types.js'
import { Icon } from 'cordis-webui-react/icons'
import {
  ActionError,
  ConfirmAction,
  Modal,
  formatBytes,
} from 'cordis-webui-react/components'
import {
  DEFAULT_BUFFER_SIZE,
  MAX_BUFFER_SIZE,
  MIN_BUFFER_SIZE,
} from './buffer-size.js'
import {
  currentLogDownloadUrl,
  recordingDownloadUrl,
  type SavedLogs,
} from './recordings.js'
import { formatClock } from './inspector.js'

export interface ActionStatus {
  busy: boolean
  error: string
}

export function useDismiss(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) closeRef.current()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current()
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', key)
    }
  }, [open, ref])
}

export function joinPath(directory: string, fileName: string): string {
  const separator = directory.includes('\\') ? '\\' : '/'
  return directory.replace(/[\\/]+$/, '') + separator + fileName
}

export function formatLogTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    formatClock(timestamp, false)
  )
}

export function BufferSizeModal(props: {
  draft: string
  ready: boolean
  status: ActionStatus
  onDraftChange: (value: string) => void
  onApply: () => void
  onClose: () => void
}) {
  return (
    <Modal
      title="Buffer size"
      onClose={() => {
        if (!props.status.busy) props.onClose()
      }}
    >
      <p className="muted">
        How many events the server keeps in memory. The oldest are dropped once
        the buffer is full; shrinking it drops them right away. This browser
        remembers the value and re-applies it when the page opens.
      </p>
      <label className="field">
        <span>Maximum retained events</span>
        <input
          type="number"
          aria-label="Maximum retained events"
          min={MIN_BUFFER_SIZE}
          max={MAX_BUFFER_SIZE}
          step={1}
          value={props.draft}
          disabled={props.status.busy}
          onChange={(event) => props.onDraftChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') props.onApply()
          }}
        />
        <small className="field-hint">
          {MIN_BUFFER_SIZE.toLocaleString()}–{MAX_BUFFER_SIZE.toLocaleString()}{' '}
          events. The configured default is{' '}
          {DEFAULT_BUFFER_SIZE.toLocaleString()}.
        </small>
      </label>
      <ActionError error={props.status.error} />
      <div className="toolbar">
        <button
          className="button filled"
          disabled={props.status.busy || !props.ready}
          onClick={props.onApply}
        >
          {props.status.busy ? 'Applying…' : 'Apply'}
        </button>
        <button
          className="button outlined"
          disabled={props.status.busy}
          onClick={props.onClose}
        >
          Cancel
        </button>
      </div>
    </Modal>
  )
}

export function SaveLogModal(props: {
  total: number
  logName: string
  recordingsApiPath: string
  directory?: string
  status: ActionStatus
  onLogNameChange: (value: string) => void
  onSubmit: () => void
  onClose: () => void
}) {
  return (
    <Modal
      title="Save log"
      onClose={() => {
        if (!props.status.busy) props.onClose()
      }}
    >
      <p className="muted">
        Writes all {props.total.toLocaleString()} buffered events to a JSON log
        on the server. Capture keeps running while the log is written.
      </p>
      <label className="field">
        <span>Log name (optional)</span>
        <input
          aria-label="Log name"
          value={props.logName}
          maxLength={120}
          placeholder="dialogs-bug"
          disabled={props.status.busy}
          onChange={(event) => props.onLogNameChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') props.onSubmit()
          }}
        />
        <small className="field-hint">
          Used in the file name; a timestamp keeps names unique.
        </small>
      </label>
      <dl className="capture-facts">
        <div>
          <dt>Events</dt>
          <dd>{props.total.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Server folder</dt>
          <dd>
            <code>{props.directory ?? 'Loading…'}</code>
          </dd>
        </div>
      </dl>
      <ActionError error={props.status.error} />
      <div className="toolbar">
        <button
          className="button filled"
          disabled={props.status.busy || !props.total}
          onClick={props.onSubmit}
        >
          {props.status.busy ? 'Saving…' : 'Save on server'}
        </button>
        <a
          className="button tonal"
          href={currentLogDownloadUrl(props.recordingsApiPath, props.logName)}
        >
          <Icon name="download" size={13} />
          Download
        </a>
        <button
          className="button outlined"
          disabled={props.status.busy}
          onClick={props.onClose}
        >
          Cancel
        </button>
      </div>
    </Modal>
  )
}

export function SavedLogsModal(props: {
  total: number
  recordingsApiPath: string
  savedLogs?: SavedLogs
  status: ActionStatus
  onCopy: (label: string, value: string) => void
  onDelete: (id: string) => Promise<void>
  onRefresh: () => void
  onSaveCurrent: () => void
  onClose: () => void
}) {
  const { savedLogs } = props
  return (
    <Modal
      title="Saved logs"
      onClose={props.onClose}
      className="capture-logs-modal"
    >
      <p className="muted capture-logs-note">
        {savedLogs?.directory
          ? 'Stored on the server in '
          : 'Saved capture logs live on the server'}
        {savedLogs?.directory ? <code>{savedLogs.directory}</code> : null}
      </p>
      <ActionError error={props.status.error} />
      {props.status.busy && !savedLogs ? (
        <p className="muted">Loading saved logs…</p>
      ) : savedLogs?.recordings.length ? (
        <div className="recording-list">
          {savedLogs.recordings.map((recording) => {
            const name = recording.label ?? recording.fileName
            return (
              <div className="recording-row" key={recording.id}>
                <div className="recording-info">
                  <strong className="recording-label" title={recording.id}>
                    {name}
                  </strong>
                  <span className="recording-meta">
                    {recording.label ? (
                      <>
                        <code>{recording.fileName}</code>
                        <span aria-hidden="true"> · </span>
                      </>
                    ) : null}
                    {recording.eventCount.toLocaleString()} events
                    <span aria-hidden="true"> · </span>
                    {formatBytes(recording.bytes)}
                    <span aria-hidden="true"> · </span>
                    <time
                      dateTime={new Date(recording.createdAt).toISOString()}
                    >
                      {formatLogTime(recording.createdAt)}
                    </time>
                  </span>
                </div>
                <div className="recording-actions">
                  <button
                    className="icon-button"
                    aria-label={'Copy file path for ' + name}
                    title="Copy file path"
                    onClick={() =>
                      props.onCopy(
                        'file path',
                        joinPath(savedLogs.directory, recording.fileName),
                      )
                    }
                  >
                    <Icon name="copy" size={13} />
                  </button>
                  <a
                    className="button outlined recording-download"
                    href={recordingDownloadUrl(
                      props.recordingsApiPath,
                      recording.id,
                    )}
                    download={recording.fileName}
                    aria-label={'Download ' + name}
                  >
                    Download
                  </a>
                  <ConfirmAction
                    label="Delete"
                    title="Delete this log?"
                    description={
                      'This removes ' +
                      recording.fileName +
                      ' from the server. Saved logs cannot be recovered.'
                    }
                    action={() => props.onDelete(recording.id)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="capture-empty capture-empty-inline">
          <Icon name="save" size={18} className="capture-empty-icon" />
          <h3>No saved logs yet</h3>
          <p className="muted">
            Save the capture buffer to keep it after the in-memory window is
            cleared or the relay restarts.
          </p>
        </div>
      )}
      <div className="toolbar">
        <button
          className="button outlined"
          disabled={props.status.busy}
          onClick={props.onRefresh}
        >
          <Icon name="refresh" size={13} />
          Refresh
        </button>
        <button
          className="button filled"
          disabled={!props.total}
          onClick={props.onSaveCurrent}
        >
          Save current buffer
        </button>
      </div>
    </Modal>
  )
}

export function EventContextMenu(props: {
  menuRef: RefObject<HTMLDivElement | null>
  x: number
  y: number
  event: CapturedMtprotoEvent
  result?: CapturedMtprotoEvent
  filtered: boolean
  rawLink: string
  onCopy: (label: string, value: string) => void
  onFilterType: (mode: 'include' | 'exclude', name: string) => void
  onFilterConnection: (connectionId: string) => void
  onClearFilters: () => void
  onClose: () => void
}) {
  const { event, result, menuRef } = props
  return (
    <div
      ref={menuRef}
      className="capture-menu"
      role="menu"
      aria-label="Event actions"
      style={{
        left: Math.min(props.x, globalThis.innerWidth - 248),
        top: Math.min(props.y, globalThis.innerHeight - 340),
      }}
      onKeyDown={(keyEvent) => {
        if (keyEvent.key !== 'ArrowDown' && keyEvent.key !== 'ArrowUp') return
        const items = [
          ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
            '.capture-menu-item:not(:disabled)',
          ) ?? []),
        ]
        if (!items.length) return
        keyEvent.preventDefault()
        const index = items.indexOf(
          document.activeElement as HTMLButtonElement,
        )
        const next =
          keyEvent.key === 'ArrowDown'
            ? (index + 1) % items.length
            : (index - 1 + items.length) % items.length
        items[next]?.focus()
      }}
    >
      <button
        className="capture-menu-item"
        role="menuitem"
        onClick={() => props.onCopy('method name', event.name)}
      >
        Copy method name
      </button>
      <button
        className="capture-menu-item"
        role="menuitem"
        disabled={!event.connectionId}
        onClick={() => props.onCopy('connection ID', event.connectionId)}
      >
        Copy connection ID
      </button>
      <button
        className="capture-menu-item"
        role="menuitem"
        disabled={event.payloadOmitted}
        onClick={() =>
          props.onCopy('payload', JSON.stringify(event.payload ?? null, null, 2))
        }
      >
        Copy payload
      </button>
      <button
        className="capture-menu-item"
        role="menuitem"
        onClick={() =>
          props.onCopy('event JSON', JSON.stringify(event, null, 2))
        }
      >
        Copy event JSON
      </button>
      {result ? (
        <button
          className="capture-menu-item"
          role="menuitem"
          onClick={() =>
            props.onCopy(
              'result JSON',
              JSON.stringify(result.payload ?? null, null, 2),
            )
          }
        >
          Copy result JSON
        </button>
      ) : null}
      <div className="capture-menu-sep" role="separator" />
      <button
        className="capture-menu-item"
        role="menuitem"
        onClick={() => {
          props.onFilterType('include', event.name)
          props.onClose()
        }}
      >
        Only this method
      </button>
      <button
        className="capture-menu-item"
        role="menuitem"
        onClick={() => {
          props.onFilterType('exclude', event.name)
          props.onClose()
        }}
      >
        Exclude this method
      </button>
      <button
        className="capture-menu-item"
        role="menuitem"
        disabled={!event.connectionId}
        onClick={() => {
          props.onFilterConnection(event.connectionId)
          props.onClose()
        }}
      >
        Only this connection
      </button>
      {props.filtered ? (
        <button
          className="capture-menu-item"
          role="menuitem"
          onClick={() => {
            props.onClearFilters()
            props.onClose()
          }}
        >
          Clear all filters
        </button>
      ) : null}
      <div className="capture-menu-sep" role="separator" />
      <button
        className="capture-menu-item"
        role="menuitem"
        onClick={() => {
          window.open(props.rawLink, '_blank', 'noopener')
          props.onClose()
        }}
      >
        Open raw event
      </button>
    </div>
  )
}
