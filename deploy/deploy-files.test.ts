import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  migrateDatabaseDriver,
  migrateRuntimeConfig,
  migrateRuntimeConfigFile,
  migrateWebuiPlugin,
} from './migrate-runtime-config.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

describe('Crossgram Linux deployment', () => {
  it('keeps installer and updater valid POSIX shell', () => {
    for (const file of ['install.sh', 'update.sh', 'provision-postgres.sh']) {
      expect(() => execFileSync('sh', ['-n', join(root, 'deploy', file)]), file).not.toThrow()
    }
    const stages = execFileSync('git', [
      'ls-files', '--stage', 'deploy/install.sh', 'deploy/update.sh', 'deploy/provision-postgres.sh',
      'deploy/generate-client-config.mjs',
    ], { cwd: root, encoding: 'utf8' }).trim().split('\n')
    expect(stages).toHaveLength(4)
    expect(stages.every((stage) => stage.startsWith('100755 '))).toBe(true)
  })

  it('selects the React WebUI in both checked-in application configs', () => {
    for (const file of ['app.yml', 'deploy/app.production.yml']) {
      const source = readFileSync(join(root, file), 'utf8')
      expect(source, file).toContain("name: 'cordis-webui-react'")
      expect(source, file).toContain("name: 'cordis-webui-react/server'")
      expect(source, file).not.toContain("'@cordisjs/plugin-webui'")
      expect(source, file).not.toContain('@cordisjs/plugin-server-webui')
    }
  })

  it('runs as an unprivileged hardened systemd service with persistent state', () => {
    const unit = readFileSync(join(root, 'deploy', 'crossgram.service'), 'utf8')
    expect(unit).toContain('User=crossgram')
    expect(unit).toContain('NODE_OPTIONS=--import tsx --import @cordisjs/unyaml')
    expect(unit).toContain('EnvironmentFile=-/etc/qqnt-bridge.env')
    expect(unit).toContain('cordis run /opt/crossgram/.runtime/app.yml')
    expect(unit).not.toContain('--no-daemon')
    expect(unit).toContain('NoNewPrivileges=true')
    expect(unit).toContain('ProtectSystem=full')
    expect(unit).toContain('ReadWritePaths=/var/lib/crossgram /opt/crossgram/.runtime')

    const config = readFileSync(join(root, 'deploy', 'app.production.yml'), 'utf8')
    expect(config).toContain('host: 0.0.0.0')
    expect(config).toContain('serverHost: __CROSSGRAM_PUBLIC_HOST__')
    expect(config).toContain('__CROSSGRAM_STATE_DIR__/data/rsa-key.json')
    expect(config).toContain("name: '@mtproto-relay/merged-forward'")
    expect(config).toContain("name: '@mtproto-relay/platform-admin-bot'")
    expect(config).toContain("name: '@mtproto-relay/telegram-bot-api'")
    expect(config).toContain("name: '@mtproto-relay/qq-flash-transfer-bot'")
    expect(config).toContain("name: '@mtproto-relay/debug-scripts'")
    expect(config).toContain('root: __CROSSGRAM_STATE_DIR__/debug-scripts')
    expect(config).toContain('results: __CROSSGRAM_STATE_DIR__/debug-results')
    expect(config).toContain('verifierSecret: ${TELEGRAM_BOT_TOKEN_VERIFIER_SECRET}')
    expect(config).toContain("name: '@mtproto-relay/mtproto-statistics'")
    expect(config).toContain("name: '@mtproto-relay/history-backfill'")
    expect(config).toContain("name: '@mtproto-relay/update-store'")
    expect(config).not.toContain('@mtproto-relay/update-store-database')
    expect(config).not.toContain('mediaCachePath')
    expect(config).toContain("name: 'cordis-webui-react'")
    expect(config).toContain("name: 'cordis-webui-react/server'")
    expect(config).not.toContain("'@cordisjs/plugin-webui'")
    expect(config).not.toContain('@cordisjs/plugin-server-webui')
    expect(config).toContain("name: '@cordisjs/plugin-loader-webui'")
    expect(config).toContain("name: '@cordisjs/plugin-database-postgres'")
    expect(config).toContain('password:\n          __jsExpr: process.env.CROSSGRAM_POSTGRES_PASSWORD')
    expect(config).not.toContain("name: '@cordisjs/plugin-database-sqlite'")
    expect(config).toContain('retention: 10000')
    expect(config).toContain('historySeconds: 900')
    expect(config).not.toMatch(/^\s*token:/m)
    const installer = readFileSync(join(root, 'deploy', 'install.sh'), 'utf8')
    expect(installer).toContain('runtime_config=$install_dir/.runtime/app.yml')
    expect(installer).toContain('if [ ! -e "$runtime_config" ]; then')
    expect(installer).toContain('install -d -m 0700 -o "$service_user" -g "$service_user" "$install_dir/.runtime"')
    expect(installer).toContain('"$state_dir/debug-scripts" "$state_dir/debug-results"')
    expect(installer).toContain('ln -sfn ../package.json "$install_dir/.runtime/package.json"')
    expect(installer).toContain('install -m 0600 -o "$service_user" -g "$service_user"')
    expect(installer).toContain('chown "$service_user:$service_user" "$runtime_config"')
    expect(installer).toContain('chmod 0600 "$runtime_config"')
    expect(installer).not.toContain('> "$runtime_config"')
    for (const placeholder of new Set(config.match(/__CROSSGRAM_[A-Z_]+__/g) ?? [])) {
      expect(installer, `install.sh must substitute ${placeholder}`).toContain(placeholder)
    }
    const provisioner = readFileSync(join(root, 'deploy', 'provision-postgres.sh'), 'utf8')
    expect(provisioner).toContain('CROSSGRAM_POSTGRES_PASSWORD')
    expect(provisioner).toContain('CREATE DATABASE')
    expect(provisioner).not.toContain('cordis.db')
  })

  it('fast-forwards, installs immutably, builds, and restarts during an update', () => {
    const temp = mkdtempSync(join(tmpdir(), 'crossgram-update-'))
    const checkout = join(temp, 'checkout')
    const calls = join(temp, 'calls')
    try {
      mkdirSync(join(checkout, '.git'), { recursive: true })
      const fake = (name: string, body: string) => {
        const path = join(temp, name)
        writeFileSync(path, `#!/bin/sh\n${body}\n`)
        chmodSync(path, 0o755)
        return path
      }
      const runAs = fake('run-as', 'exec "$@"')
      const git = fake('git', 'printf \'git %s\\n\' "$*" >> "$CROSSGRAM_TEST_CALLS"; case "$*" in *rev-parse*) printf \'abc123\\n\';; esac')
      const corepack = fake('corepack', 'printf \'corepack %s scripts=%s\\n\' "$*" "${YARN_ENABLE_SCRIPTS:-}" >> "$CROSSGRAM_TEST_CALLS"')
      const node = fake('node', 'printf \'node %s\\n\' "$*" >> "$CROSSGRAM_TEST_CALLS"')
      const systemctl = fake('systemctl', 'printf \'systemctl %s\\n\' "$*" >> "$CROSSGRAM_TEST_CALLS"')

      execFileSync('sh', [join(root, 'deploy', 'update.sh')], {
        env: {
          ...process.env,
          CROSSGRAM_INSTALL_DIR: checkout,
          CROSSGRAM_RUN_AS: runAs,
          CROSSGRAM_GIT: git,
          CROSSGRAM_COREPACK: corepack,
          CROSSGRAM_NODE: node,
          CROSSGRAM_SYSTEMCTL: systemctl,
          CROSSGRAM_TEST_CALLS: calls,
          CROSSGRAM_ALLOW_NON_ROOT_TEST: '1',
        },
      })

      expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
        'git fetch --prune origin main',
        'git merge --ff-only origin/main',
        'corepack yarn install --immutable scripts=true',
        'corepack yarn build scripts=',
        `node ${checkout}/deploy/migrate-runtime-config.mjs ${checkout}/.runtime/app.yml`,
        'systemctl restart crossgram.service',
        'git rev-parse --short HEAD',
      ])
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('adds required bridge and bot plugins to an existing runtime config exactly once', () => {
    const oldConfig = `- id: bridge
  name: '@mtproto-relay/bridge'
- id: database
  name: '@cordisjs/plugin-group'
  config:
    - id: database-core
      name: '@cordisjs/plugin-database'
    - id: database-sqlite
      name: '@cordisjs/plugin-database-sqlite'
      config:
        path: /var/lib/crossgram/data/cordis.db
        journalMode: wal
        busyTimeout: 5000
- id: qqnt
  name: '@mtproto-relay/platform-qqnt'
`
    const migrated = migrateRuntimeConfig(oldConfig)
    expect(migrated).toContain("- id: merged-forward\n  name: '@mtproto-relay/merged-forward'")
    expect(migrated).toContain("- id: platform-admin-bot\n  name: '@mtproto-relay/platform-admin-bot'")
    expect(migrated).toContain("- id: telegram-bot-api\n  name: '@mtproto-relay/telegram-bot-api'")
    expect(migrated).toContain("- id: qq-flash-transfer-bot\n  name: '@mtproto-relay/qq-flash-transfer-bot'")
    expect(migrated).toContain("- id: debug-scripts\n  name: '@mtproto-relay/debug-scripts'")
    expect(migrated).toContain('root: /var/lib/crossgram/debug-scripts')
    expect(migrated).toContain("    - id: database-postgres\n      name: '@cordisjs/plugin-database-postgres'")
    expect(migrated).toContain(
      '        password:\n          __jsExpr: process.env.CROSSGRAM_POSTGRES_PASSWORD',
    )
    expect(migrated).not.toContain("name: '@cordisjs/plugin-database-sqlite'")
    // migrateRuntimeConfig also appends the required bot plugins, covered above.

    const temp = mkdtempSync(join(tmpdir(), 'crossgram-config-migration-'))
    const config = join(temp, 'app.yml')
    try {
      writeFileSync(config, oldConfig)
      const owner = statSync(config)
      expect(migrateRuntimeConfigFile(config)).toBe(true)
      expect(migrateRuntimeConfigFile(config)).toBe(false)
      expect(readFileSync(config, 'utf8')).toBe(migrated)
      const migratedStat = statSync(config)
      expect(migratedStat.uid).toBe(owner.uid)
      expect(migratedStat.gid).toBe(owner.gid)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('replaces disabled PostgreSQL placeholders and active SQLite with one configured driver', () => {
    const source = `- id: database
  name: '@cordisjs/plugin-group'
  config:
    - id: sqlite
      name: '@cordisjs/plugin-database-sqlite'
      config:
        path: ./data/cordis.db
    - id: postgres-old
      name: '@cordisjs/plugin-database-postgres'
      disabled: true
    - id: mongo
      name: '@cordisjs/plugin-database-mongo'
      disabled: true
`
    const migrated = migrateDatabaseDriver(source)
    expect(migrated.match(/name: '@cordisjs\/plugin-database-postgres'/g)).toHaveLength(1)
    expect(migrated).not.toContain("name: '@cordisjs/plugin-database-sqlite'")
    expect(migrated).toContain("    - id: database-postgres")
    expect(migrated).toContain("    - id: mongo")
    expect(migrateDatabaseDriver(migrated)).toBe(migrated)
  })

  it('generates the shared Android and Desktop import JSON from the persisted RSA key', () => {
    const temp = mkdtempSync(join(tmpdir(), 'crossgram-client-config-'))
    const key = join(temp, 'rsa-key.json')
    try {
      const { publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      writeFileSync(key, JSON.stringify({ publicKeyPem: publicKey }))
      const output = execFileSync(process.execPath, [
        join(root, 'deploy', 'generate-client-config.mjs'),
        '--host', '203.0.113.10', '--port', '4430', '--name', 'CrossGram Test', '--key', key,
      ], { encoding: 'utf8' })
      const config = JSON.parse(output)

      expect(config).toMatchObject({
        name: 'CrossGram Test', enable_special_config: false,
        host: '203.0.113.10', port: 4430,
      })
      expect(config.rsa_key).toMatch(/^-----BEGIN RSA PUBLIC KEY-----/)
      expect(config.dcs).toEqual([1, 2, 3, 4, 5].map((id) => ({
        id, ip: '203.0.113.10', port: 4430,
      })))
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})
  it('migrates the WebUI group to the React engine exactly once', () => {
    const source = `- id: bridge
  name: '@mtproto-relay/bridge'
- id: webui
  name: '@cordisjs/plugin-group'
  label: WebUI
  config:
    - id: webui-core
      name: '@cordisjs/plugin-webui'
    - id: loader-webui
      name: '@cordisjs/plugin-loader-webui'
    - id: old-server
      name: '@cordisjs/plugin-server-webui'
      config:
        requestLimit: 100
`
    const migrated = migrateWebuiPlugin(source)
    expect(migrated).toContain("      name: 'cordis-webui-react'")
    expect(migrated).toContain("      name: 'cordis-webui-react/server'")
    expect(migrated).not.toContain('@cordisjs/plugin-webui')
    expect(migrated).not.toContain('@cordisjs/plugin-server-webui')
    // The renamed entry keeps its id and the monitor keeps its configuration.
    expect(migrated).toContain('    - id: webui-core')
    expect(migrated).toContain('      config:\n        requestLimit: 100')
    // Deeper indentation is preserved for a config nested one level further down.
    const nested = `- id: group\n  name: '@cordisjs/plugin-group'\n  config:\n    - id: webui\n      name: '@cordisjs/plugin-webui'\n`
    expect(migrateWebuiPlugin(nested)).toBe(
      `- id: group\n  name: '@cordisjs/plugin-group'\n  config:\n    - id: webui\n      name: 'cordis-webui-react'\n    - id: webui-server-monitor\n      name: 'cordis-webui-react/server'\n`,
    )
    // Idempotent, and a config without any WebUI entry is left alone.
    expect(migrateWebuiPlugin(migrated)).toBe(migrated)
    expect(migrateWebuiPlugin("- id: bridge\n  name: '@mtproto-relay/bridge'\n")).toBe("- id: bridge\n  name: '@mtproto-relay/bridge'\n")
    // Hand-written runtime configs may use unquoted scalars, and the engine's
    // own config must stay with the engine instead of moving to the monitor.
    const unquoted = `- id: webui\n  name: cordis-webui-solidjs\n  config:\n    sessionExpiry: 604800000\n`
    const renamed = migrateWebuiPlugin(unquoted)
    expect(renamed).toBe(
      `- id: webui\n  name: 'cordis-webui-react'\n  config:\n    sessionExpiry: 604800000\n- id: webui-server-monitor\n  name: 'cordis-webui-react/server'\n`,
    )
  })

  it('migrates update-store-database to update-store and respects stateDir', () => {
    const source = `- id: update-store\n  name: '@mtproto-relay/update-store-database'\n  config:\n    retention: 10000\n`
    const migrated = migrateRuntimeConfig(source, { stateDir: '/srv/crossgram/' })
    expect(migrated).toContain("- id: update-store\n  name: '@mtproto-relay/update-store'\n  config:\n    retention: 10000")
    expect(migrated).not.toContain('update-store-database')
    expect(migrated).toContain('root: /srv/crossgram/debug-scripts')
    expect(migrated).toContain('results: /srv/crossgram/debug-results')
    expect(migrateRuntimeConfig(migrated, { stateDir: '/srv/crossgram' })).toBe(migrated)
  })

