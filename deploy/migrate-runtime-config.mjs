import { chmodSync, chownSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const DEFAULT_STATE_DIR = '/var/lib/crossgram'

function getRequiredPlugins(stateDir) {
  const dir = stateDir.replace(/\/+$/, '') || '/'
  return [
    {
      name: '@mtproto-relay/merged-forward',
      block: `- id: merged-forward
  name: '@mtproto-relay/merged-forward'
`,
    },
    {
      name: '@mtproto-relay/platform-admin-bot',
      block: `- id: platform-admin-bot
  name: '@mtproto-relay/platform-admin-bot'
  config:
    allowedPlatformSessionIds: []
    crossAccountAccess: false
    showLoginCodes: true
    webuiUrl: ''
`,
    },
    {
      name: '@mtproto-relay/telegram-bot-api',
      block: `- id: telegram-bot-api
  name: '@mtproto-relay/telegram-bot-api'
  config:
    verifierSecret: \${TELEGRAM_BOT_TOKEN_VERIFIER_SECRET}
`,
    },
    {
      name: '@mtproto-relay/qq-flash-transfer-bot',
      block: `- id: qq-flash-transfer-bot
  name: '@mtproto-relay/qq-flash-transfer-bot'
`,
    },
    {
      name: '@mtproto-relay/debug-scripts',
      block: `- id: debug-scripts
  name: '@mtproto-relay/debug-scripts'
  config:
    root: ${dir}/debug-scripts
    results: ${dir}/debug-results
    ttl: 1800000
`,
    },
  ]
}

const LEGACY_WEBUI_ENGINE = '@cordisjs/plugin-webui'
const LEGACY_SOLID_ENGINE = 'cordis-webui-solidjs'
const WEBUI_ENGINE = 'cordis-webui-react'
const LEGACY_WEBUI_MONITOR = '@cordisjs/plugin-server-webui'
const LEGACY_SOLID_MONITOR = 'cordis-webui-solidjs/server'
const WEBUI_MONITOR = 'cordis-webui-react/server'
const LEGACY_UPDATE_STORE = '@mtproto-relay/update-store-database'
const UPDATE_STORE = '@mtproto-relay/update-store'

/**
 * Point the WebUI group at the React implementation. The engine keeps its entry id and any
 * configuration, and the server monitor (the successor of `plugin-server-webui`) is added
 * once right after it. The earlier Solid engine is renamed as well, so re-running the
 * migration on an already migrated config stays a no-op.
 */
export function migrateWebuiPlugin(source) {
  let next = renameEntry(source, LEGACY_WEBUI_ENGINE, WEBUI_ENGINE)
  next = renameEntry(next, LEGACY_SOLID_ENGINE, WEBUI_ENGINE)
  next = renameEntry(next, LEGACY_WEBUI_MONITOR, WEBUI_MONITOR)
  next = renameEntry(next, LEGACY_SOLID_MONITOR, WEBUI_MONITOR)
  if (!hasEntry(next, WEBUI_ENGINE) || hasEntry(next, WEBUI_MONITOR)) return next
  const lines = next.split('\n')
  const engineName = lines.findIndex((line) => entryName(line) === WEBUI_ENGINE)
  if (engineName < 0) return next
  const itemStart = findPluginItemStart(lines, engineName)
  if (itemStart < 0) return next
  const indent = /^\s*/.exec(lines[itemStart])?.[0] ?? ''
  let itemEnd = findPluginItemEnd(lines, itemStart, indent)
  while (itemEnd > itemStart && lines[itemEnd - 1]?.trim() === '') itemEnd--
  lines.splice(itemEnd, 0, `${indent}- id: webui-server-monitor`, `${indent}  name: '${WEBUI_MONITOR}'`)
  return lines.join('\n')
}

/**
 * Runtime configs written by hand or by older installers may use an unquoted
 * YAML scalar (`name: cordis-webui-solidjs`); accept both forms.
 */
function entryName(line) {
  const match = /^\s*(?:-\s*)?name:\s*(.+?)\s*$/.exec(line)
  if (!match) return undefined
  return match[1].replace(/^['"]|['"]$/g, '')
}

function renameEntry(source, from, to) {
  return source
    .split('\n')
    .map((line) => {
      if (entryName(line) !== from) return line
      const match = /^(\s*(?:-\s*)?name:\s*)([^\s#]+)/.exec(line)
      if (!match) return line
      return line.replace(match[2], `'${to}'`)
    })
    .join('\n')
}

function hasEntry(source, name) {
  return source.split('\n').some((line) => entryName(line) === name)
}

export function migrateRuntimeConfig(
  source,
  { stateDir = process.env.CROSSGRAM_STATE_DIR || DEFAULT_STATE_DIR } = {},
) {
  source = migrateDatabaseDriver(source)
  source = migrateWebuiPlugin(source)
  source = renameEntry(source, LEGACY_UPDATE_STORE, UPDATE_STORE)
  const missing = getRequiredPlugins(stateDir)
    .filter(({ name }) => !hasEntry(source, name))
    .map(({ block }) => block)
  return missing.length ? `${source}${source.endsWith('\n') ? '' : '\n'}${missing.join('')}` : source
}

const postgresPlugin = `- id: database-postgres
  name: '@cordisjs/plugin-database-postgres'
  config:
    host: 127.0.0.1
    port: 5432
    user: crossgram
    password:
      __jsExpr: process.env.CROSSGRAM_POSTGRES_PASSWORD
    database: crossgram
    max: 10
`

/** Replace an active SQLite driver item without rewriting the surrounding runtime config. */
export function migrateDatabaseDriver(source) {
  const lines = source.split('\n')
  const sqliteName = "name: '@cordisjs/plugin-database-sqlite'"
  const postgresName = "name: '@cordisjs/plugin-database-postgres'"
  const sqliteNameIndex = lines.findIndex((line) => line.trim() === sqliteName)
  if (sqliteNameIndex < 0) return source

  const itemStart = findPluginItemStart(lines, sqliteNameIndex)
  if (itemStart < 0) return source
  const indent = /^\s*/.exec(lines[itemStart])?.[0] ?? ''
  const itemEnd = findPluginItemEnd(lines, itemStart, indent)
  const replacement = postgresPlugin.trimEnd().split('\n').map((line) => `${indent}${line}`)

  const postgresNameIndex = lines.findIndex((line) => line.trim() === postgresName)
  if (postgresNameIndex >= 0) {
    const postgresStart = findPluginItemStart(lines, postgresNameIndex)
    const postgresIndent = postgresStart >= 0 ? /^\s*/.exec(lines[postgresStart])?.[0] ?? '' : ''
    if (postgresStart >= 0 && postgresIndent === indent) {
      const postgresEnd = findPluginItemEnd(lines, postgresStart, postgresIndent)
      const firstStart = Math.min(itemStart, postgresStart)
      const firstEnd = firstStart === itemStart ? itemEnd : postgresEnd
      const secondStart = Math.max(itemStart, postgresStart)
      const secondEnd = secondStart === itemStart ? itemEnd : postgresEnd
      lines.splice(secondStart, secondEnd - secondStart)
      lines.splice(firstStart, firstEnd - firstStart, ...replacement)
      return lines.join('\n')
    }
  }

  lines.splice(itemStart, itemEnd - itemStart, ...replacement)
  return lines.join('\n')
}

function findPluginItemStart(lines, nameIndex) {
  const nameIndent = /^\s*/.exec(lines[nameIndex])?.[0].length ?? 0
  for (let index = nameIndex - 1; index >= 0; index--) {
    const indent = /^\s*/.exec(lines[index])?.[0].length ?? 0
    if (indent === nameIndent - 2 && lines[index].trimStart().startsWith('- id:')) return index
    if (lines[index].trim() && indent < nameIndent - 2) return -1
  }
  return -1
}

function findPluginItemEnd(lines, start, indent) {
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    const currentIndent = /^\s*/.exec(line)?.[0] ?? ''
    if (currentIndent.length < indent.length) return index
    if (currentIndent === indent && line.trimStart().startsWith('- id:')) return index
  }
  return lines.length
}

export function migrateRuntimeConfigFile(path, options) {
  const isRoot = process.getuid?.() === 0
  const previous = isRoot ? statSync(path) : undefined
  const source = readFileSync(path, 'utf8')
  const migrated = migrateRuntimeConfig(source, options)
  if (migrated === source) return false

  const temporary = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(temporary, migrated, { encoding: 'utf8', mode: 0o600 })
    if (previous) {
      // Preserve original ownership across the atomic rename when running as root.
      chownSync(temporary, previous.uid, previous.gid)
    }
    renameSync(temporary, path)
    chmodSync(path, 0o600)
  } finally {
    rmSync(temporary, { force: true })
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2]
  if (!path) {
    console.error('Usage: node migrate-runtime-config.mjs <app.yml>')
    process.exitCode = 2
  } else if (migrateRuntimeConfigFile(path)) {
    console.log(`Migrated runtime config: ${path}`)
  }
}
