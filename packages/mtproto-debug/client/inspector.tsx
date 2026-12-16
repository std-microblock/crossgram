import type { CapturedMtprotoEvent } from '../src/types.js'
import { getRpcResultMetrics, type EventGroup } from '../src/event-groups.js'
import { Icon } from 'cordis-webui-react/icons'
import { ActionError } from 'cordis-webui-react/components'
import { formatMs } from 'cordis-webui-react/utils'
import { JsonTree } from './json-tree.js'

export function formatClock(timestamp: number, withMillis = true): string {
  const date = new Date(timestamp)
  const pad = (value: number, length = 2) => String(value).padStart(length, '0')
  const base =
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes()) +
    ':' +
    pad(date.getSeconds())
  return withMillis ? base + '.' + pad(date.getMilliseconds(), 3) : base
}

export function CaptureInspector(props: {
  group: EventGroup
  detail: CapturedMtprotoEvent
  pane: 'event' | 'result'
  onSelectPane: (pane: 'event' | 'result') => void
  onClose: () => void
  onCopy: (label: string, value: string) => void
  onMenu: (rect: { left: number, bottom: number }) => void
  rawLink: (id: number) => string
}) {
  const { group, detail, pane } = props
  const metrics = getRpcResultMetrics(group.event, group.result)
  return (
    <section
      className="capture-inspector"
      aria-label="Captured event details"
    >
      <header className="capture-inspector-header">
        <a
          className="capture-inspector-name"
          href={props.rawLink(detail.id)}
          target="_blank"
          rel="noopener noreferrer"
          title="Open the raw event JSON"
        >
          {detail.name}
          <Icon name="external" size={11} />
        </a>
        <div className="capture-inspector-meta">
          <span>#{detail.id}</span>
          <span>{formatClock(detail.timestamp)}</span>
          <span className="capture-conn">
            {detail.connectionId || 'no connection'}
          </span>
          {metrics ? <span>{formatMs(metrics.durationMs)}</span> : null}
        </div>
        {group.result ? (
          <div
            className="segmented capture-panes"
            role="tablist"
            aria-label="Captured event sections"
          >
            <button
              role="tab"
              aria-selected={pane === 'event'}
              className={pane === 'event' ? 'selected' : undefined}
              onClick={() => props.onSelectPane('event')}
            >
              Request
            </button>
            <button
              role="tab"
              aria-selected={pane === 'result'}
              className={pane === 'result' ? 'selected' : undefined}
              onClick={() => props.onSelectPane('result')}
            >
              Result
            </button>
          </div>
        ) : null}
        <button
          className="icon-button"
          aria-label="Close details"
          onClick={props.onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="capture-inspector-body">
        <EventDetail
          event={detail}
          onCopy={props.onCopy}
          onMenu={props.onMenu}
          rawLink={props.rawLink}
        />
      </div>
    </section>
  )
}

function EventDetail(props: {
  event: CapturedMtprotoEvent
  onCopy: (label: string, value: string) => void
  onMenu: (rect: { left: number, bottom: number }) => void
  rawLink: (id: number) => string
}) {
  const fields = [
    ['Event', props.event.id],
    ['Message', props.event.messageId],
    ['Request', props.event.requestMessageId],
    ['Sequence', props.event.seqNo],
    ['Session', props.event.sessionId],
    ['Auth key', props.event.authKeyId],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '')
  return (
    <section className="event-detail">
      <div className="event-detail-toolbar">
        <button
          className="icon-button"
          aria-label="Copy payload"
          title="Copy payload JSON"
          disabled={props.event.payloadOmitted}
          onClick={() =>
            props.onCopy(
              'payload',
              JSON.stringify(props.event.payload ?? null, null, 2),
            )
          }
        >
          <Icon name="copy" size={13} />
        </button>
        <button
          className="icon-button"
          aria-label="Copy event JSON"
          title="Copy the whole event as JSON"
          onClick={() =>
            props.onCopy('event JSON', JSON.stringify(props.event, null, 2))
          }
        >
          <Icon name="code" size={13} />
        </button>
        <a
          className="icon-button"
          aria-label="Open raw event"
          title="Open the raw event JSON"
          href={props.rawLink(props.event.id)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon name="external" size={13} />
        </a>
        <span className="capture-toolbar-sep" aria-hidden="true" />
        <button
          className="icon-button"
          aria-label="Event actions"
          title="Filters, copy actions"
          aria-haspopup="menu"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            props.onMenu({ left: rect.left, bottom: rect.bottom + 4 })
          }}
        >
          <Icon name="ellipsis" size={14} />
        </button>
        <span
          className={
            'chip capture-direction-chip ' +
            (props.event.direction === 'client->server'
              ? 'outgoing'
              : 'incoming')
          }
        >
          {props.event.direction === 'client->server' ? 'request' : 'response'}
        </span>
        <span className="chip">{props.event.phase}</span>
      </div>
      {fields.length ? (
        <dl className="event-metadata">
          {fields.map(([key, value]) => (
            <div key={String(key)}>
              <dt>{key}</dt>
              <dd>
                <code>{String(value)}</code>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {props.event.error ? <ActionError error={props.event.error} /> : null}
      {props.event.payloadOmitted ? (
        <p className="muted event-detail-loading" role="status">
          <Icon name="refresh" size={15} /> Loading payload…
        </p>
      ) : (
        <JsonTree value={props.event.payload} />
      )}
    </section>
  )
}
