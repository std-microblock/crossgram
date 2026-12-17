import { Context } from 'cordis'
import Timer from '@cordisjs/plugin-timer'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import DebugScripts, { type DebugScriptStatus } from './index.js'

const temporary: string[] = []

afterEach(() => {
  for (const path of temporary.splice(0))
    rmSync(path, { recursive: true, force: true })
})

async function waitFor<T>(
  read: () => T | undefined,
  predicate: (value: T) => boolean,
  timeout = 5000,
): Promise<T> {
  const started = Date.now()
  let last: T | undefined
  while (Date.now() - started < timeout) {
    const value = read()
    last = value
    if (value !== undefined && predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `Timed out waiting for debug script state: ${JSON.stringify(last)}`,
  )
}

function readStatus(
  results: string,
  name = 'probe.ts',
): DebugScriptStatus | undefined {
  const path = join(results, `${name}.json`)
  if (!existsSync(path)) return
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readIndex(results: string): unknown[] {
  return JSON.parse(readFileSync(join(results, 'index.json'), 'utf8'))
}

function resultVersion(status: DebugScriptStatus): number | undefined {
  return (status.results.at(-1)?.value as { version?: number } | undefined)
    ?.version
}

describe('debug scripts runtime', () => {
  it('loads, hot reloads, rolls back failed code, and unloads a TypeScript plugin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'debug-scripts-e2e-'))
    temporary.push(root)
    const scripts = join(root, 'scripts')
    const results = join(root, 'results')
    const disposed = join(root, 'disposed.txt')
    const ctx = new Context()
    const timer = ctx.plugin(Timer)
    await timer
    const database = ctx.plugin((serviceCtx) =>
      serviceCtx.provide('database', { ready: true }),
    )
    await database
    mkdirSync(join(scripts, '.hidden-dir'), { recursive: true })
    writeFileSync(join(scripts, '.hidden.ts'), 'export function apply() { throw new Error("ignored") }')
    writeFileSync(join(scripts, '.hidden-dir', 'skip.ts'), 'export function apply() {}')
    const runner = ctx.plugin(DebugScripts, {
      root: scripts,
      results,
      debounce: 25,
      ttl: 10_000,
    })
    await runner
    expect(ctx.get('debugScripts')).toBeInstanceOf(DebugScripts)

    const probe = join(scripts, 'probe.ts')
    const source = (version: number) => `
      import { appendFileSync } from 'node:fs'
      export async function apply(ctx) {
        await ctx.debugScript.publish({
          version: ${version},
          generation: ctx.debugScript.generation,
          databaseReady: ctx.database.ready,
        })
        ctx.effect(() => () => appendFileSync(${JSON.stringify(disposed)}, ${JSON.stringify(String(version))}))
      }
    `
    writeFileSync(probe, source(1))
    let status = await waitFor(
      () => readStatus(results),
      (value) => value.state === 'active' && resultVersion(value) === 1,
    )
    expect(status.activeGeneration).toBe(1)
    expect(
      (status.results.at(-1)?.value as { databaseReady?: boolean })
        .databaseReady,
    ).toBe(true)

    writeFileSync(probe, source(2))
    status = await waitFor(
      () => readStatus(results),
      (value) => value.activeGeneration === 2 && resultVersion(value) === 2,
    )
    expect(readFileSync(disposed, 'utf8')).toBe('1')

    writeFileSync(probe, 'export function apply( {')
    status = await waitFor(
      () => readStatus(results),
      (value) => value.generation === 3 && !!value.error,
    )
    expect(status.state).toBe('active')
    expect(status.activeGeneration).toBe(2)
    expect(readFileSync(disposed, 'utf8')).toBe('1')

    rmSync(probe)
    status = await waitFor(
      () => readStatus(results),
      (value) => value.state === 'unloaded',
    )
    expect(status.activeGeneration).toBe(2)
    expect(readFileSync(disposed, 'utf8')).toBe('12')
    expect(readIndex(results)).toEqual([])

    expect(existsSync(join(results, '.hidden.ts.json'))).toBe(false)
    expect(existsSync(join(results, '.hidden-dir', 'skip.ts.json'))).toBe(false)
    await runner.dispose()
    await database.dispose()
    await timer.dispose()
  })

  it('expires probes and disposes their Cordis effects at the configured TTL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'debug-scripts-ttl-e2e-'))
    temporary.push(root)
    const scripts = join(root, 'scripts')
    const results = join(root, 'results')
    const disposed = join(root, 'expired.txt')
    mkdirSync(scripts, { recursive: true })
    writeFileSync(
      join(scripts, 'ttl.ts'),
      `
      import { writeFileSync } from 'node:fs'
      export function apply(ctx) {
        ctx.debugScript.publish('ready')
        ctx.effect(() => () => writeFileSync(${JSON.stringify(disposed)}, 'disposed'))
      }
    `,
    )
    const ctx = new Context()
    const timer = ctx.plugin(Timer)
    await timer
    const runner = ctx.plugin(DebugScripts, {
      root: scripts,
      results,
      debounce: 20,
      ttl: 80,
    })
    await runner
    const status = await waitFor(
      () => readStatus(results, 'ttl.ts'),
      (value) => value.state === 'expired',
    )
    expect(status.results.at(-1)?.value).toBe('ready')
    expect(readFileSync(disposed, 'utf8')).toBe('disposed')
    expect(readIndex(results)).toEqual([])

    await runner.dispose()
    await timer.dispose()
  })

  it('runs the bundled MTProto statistics probe against the injected read-only service', async () => {
    const root = mkdtempSync(join(tmpdir(), 'debug-scripts-statistics-e2e-'))
    temporary.push(root)
    const scripts = join(root, 'scripts')
    const results = join(root, 'results')
    const ctx = new Context()
    const timer = ctx.plugin(Timer)
    await timer
    let readOptions: unknown
    const statistics = ctx.plugin((serviceCtx) =>
      serviceCtx.provide('mtprotoStatistics', {
        read(options: unknown) {
          readOptions = options
          return {
            snapshot: {
              methods: [
                {
                  method: 'messages.getHistory',
                  count: 20,
                  averageMs: 35,
                  p90Ms: 80,
                  p99Ms: 120,
                  errors: 1,
                  errorRate: 0.05,
                },
              ],
            },
            series: { seconds: [], minutes: [], hours: [] },
          }
        },
      }),
    )
    await statistics
    const runner = ctx.plugin(DebugScripts, {
      root: scripts,
      results,
      debounce: 25,
      ttl: 10_000,
    })
    await runner

    mkdirSync(scripts, { recursive: true })
    copyFileSync(
      resolve(
        import.meta.dirname,
        '../../../.agents/skills/inspect-relay/probes/mtproto-statistics.ts',
      ),
      join(scripts, 'mtproto-statistics.ts'),
    )
    const status = await waitFor(
      () => readStatus(results, 'mtproto-statistics.ts'),
      (value) => value.state === 'active' && value.results.length > 0,
    )
    expect(status.results.at(-1)?.value).toMatchObject({
      snapshot: {
        methods: [
          {
            method: 'messages.getHistory',
            count: 20,
            p99Ms: 120,
            errorRate: 0.05,
          },
        ],
      },
    })
    expect(readOptions).toEqual({ seconds: 300, minutes: 180, hours: 48 })

    await runner.dispose()
    await statistics.dispose()
    await timer.dispose()
  })
})
