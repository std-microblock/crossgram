import { useMemo, useState } from 'react'

type JsonKind =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'other'

function kindOf(value: unknown): JsonKind {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  switch (typeof value) {
    case 'object':
      return 'object'
    case 'string':
      return 'string'
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    default:
      return 'other'
  }
}

function previewOf(value: unknown): string {
  const kind = kindOf(value)
  if (kind === 'array') return 'Array(' + (value as unknown[]).length + ')'
  if (kind === 'object') return '{…}'
  if (kind === 'string') {
    const text = value as string
    return text.length > 200
      ? JSON.stringify(text.slice(0, 200) + '…')
      : JSON.stringify(text)
  }
  return String(value)
}

function JsonNode(props: {
  name?: string
  value: unknown
  depth: number
  defaultExpanded?: boolean
}) {
  const [expanded, setExpanded] = useState(props.defaultExpanded ?? false)
  const [showFull, setShowFull] = useState(false)
  const [limit, setLimit] = useState(100)
  const kind = kindOf(props.value)
  const expandable = kind === 'object' || kind === 'array'
  const entries = useMemo(() => {
    if (kind === 'array')
      return (props.value as unknown[]).map(
        (item, index) => [String(index), item] as const,
      )
    if (kind === 'object')
      return Object.entries(props.value as Record<string, unknown>)
    return []
  }, [kind, props.value])
  const indent = { paddingLeft: 12 + props.depth * 14 }
  if (!expandable) {
    const text = props.value as string
    const longText = kind === 'string' && text.length > 200
    const shown =
      longText && !showFull
        ? JSON.stringify(text.slice(0, 200) + '…')
        : kind === 'string'
          ? JSON.stringify(
              text.length > 2000 ? text.slice(0, 2000) + '…' : text,
            )
          : previewOf(props.value)
    return (
      <div className="json-row" style={indent}>
        <span className="json-caret" />
        {props.name !== undefined ? (
          <>
            <span className="json-key">{props.name}</span>
            <span className="json-punct">:&nbsp;</span>
          </>
        ) : null}
        <span className={'json-value json-' + kind}>{shown}</span>
        {longText ? (
          <button
            className="json-string-toggle"
            onClick={(event) => {
              event.stopPropagation()
              setShowFull(!showFull)
            }}
          >
            {showFull ? 'collapse' : 'show all'}
          </button>
        ) : null}
      </div>
    )
  }
  return (
    <>
      <div
        className="json-row json-toggle expandable"
        style={indent}
        role="treeitem"
        aria-expanded={expanded}
        tabIndex={0}
        onClick={() => setExpanded(!expanded)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setExpanded(!expanded)
          }
        }}
      >
        <span className="json-caret">{expanded ? '▾' : '▸'}</span>
        {props.name !== undefined ? (
          <>
            <span className="json-key">{props.name}</span>
            <span className="json-punct">:&nbsp;</span>
          </>
        ) : null}
        <span className="json-punct">
          {expanded ? (kind === 'array' ? '[' : '{') : previewOf(props.value)}
        </span>
      </div>
      {expanded ? (
        <>
          {entries.slice(0, limit).map(([key, value]) => (
            <JsonNode
              key={key}
              name={key}
              value={value}
              depth={props.depth + 1}
            />
          ))}
          {entries.length > limit ? (
            <div className="json-row" style={indent}>
              <span className="json-caret" />
              <button
                className="json-string-toggle json-more"
                onClick={(event) => {
                  event.stopPropagation()
                  setLimit(limit + 100)
                }}
              >
                Show 100 more ({entries.length - limit} remaining)
              </button>
            </div>
          ) : null}
          <div className="json-row" style={indent}>
            <span className="json-caret" />
            <span className="json-punct">{kind === 'array' ? ']' : '}'}</span>
          </div>
        </>
      ) : null}
    </>
  )
}

export function JsonTree({ value }: { value: unknown }) {
  return (
    <div className="json-tree" role="tree" aria-label="Payload">
      <JsonNode value={value} depth={0} defaultExpanded />
    </div>
  )
}
