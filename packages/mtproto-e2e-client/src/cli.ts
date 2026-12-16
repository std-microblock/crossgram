#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { parseArgs as parseNodeArgs } from 'node:util'
import { credentialsExist, resolveE2eProfile } from './profile.js'
import { openE2eClient } from './client.js'
import { runE2eProbe } from './probe.js'
import type { OpenE2eClientOptions } from './types.js'

const CLI_OPTIONS = {
  profile: { type: 'string' },
  root: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  'rsa-key': { type: 'string' },
  ssh: { type: 'string' },
  platform: { type: 'string' },
  'approval-origin': { type: 'string' },
  'remote-rsa-key': { type: 'string' },
  fresh: { type: 'boolean' },
  'auth-timeout-ms': { type: 'string' },
  'log-level': { type: 'string' },
  'timeout-ms': { type: 'string' },
  'call-timeout-ms': { type: 'string' },
  'max-result-bytes': { type: 'string' },
} as const

interface ParsedArgs {
  command: string
  positional: string[]
  options: { [K in keyof typeof CLI_OPTIONS]?: (typeof CLI_OPTIONS)[K]['type'] extends 'boolean' ? boolean : string }
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = 'auth', ...args] = argv
  const { values, positionals } = parseNodeArgs({ args, options: CLI_OPTIONS, allowPositionals: true, allowNegative: true })
  return { command, positional: positionals, options: values }
}

export function clientOptions(parsed: ParsedArgs, env = process.env): OpenE2eClientOptions {
  const value = parsed.options
  return {
    profile: value.profile ?? env.CROSSGRAM_E2E_PROFILE,
    root: value.root ?? env.CROSSGRAM_E2E_ROOT,
    host: value.host ?? env.CROSSGRAM_E2E_HOST,
    port: integerOption(value.port ?? env.CROSSGRAM_E2E_PORT, 'port', 1, 65_535),
    rsaKeyPath: value['rsa-key'] ?? env.CROSSGRAM_E2E_RSA_KEY,
    sshHost: value.ssh ?? env.CROSSGRAM_E2E_SSH,
    platformId: value.platform ?? env.CROSSGRAM_E2E_PLATFORM,
    approvalOrigin: value['approval-origin'] ?? env.CROSSGRAM_E2E_APPROVAL_ORIGIN,
    remoteRsaKeyPath: value['remote-rsa-key'] ?? env.CROSSGRAM_E2E_REMOTE_RSA_KEY,
    fresh: value.fresh ?? false,
    timeoutMs: integerOption(value['auth-timeout-ms'], 'auth-timeout-ms', 1),
    logLevel: integerOption(value['log-level'], 'log-level', 0),
    onEvent: print,
  }
}

export async function runCli(argv: readonly string[], env = process.env): Promise<void> {
  const parsed = parseArgs(argv)
  const options = clientOptions(parsed, env)
  if (parsed.command === 'doctor') {
    const profile = await resolveE2eProfile(options)
    print({
      event: 'doctor', profile: profile.name, host: profile.config.host, port: profile.config.port,
      approval: profile.config.approval?.kind, platformId: profile.config.approval?.platformId,
      credentials: profile.paths.credentials, credentialsExist: await credentialsExist(profile.paths),
    })
    return
  }
  if (parsed.command === 'auth') {
    const opened = await openE2eClient(options)
    try {
      print({
        event: 'ready', profile: opened.profile.name, userId: opened.user.id,
        credentials: opened.profile.paths.credentials,
      })
    } finally {
      await opened.close()
    }
    return
  }
  if (parsed.command === 'run') {
    const filename = parsed.positional[0]
    if (!filename) throw new Error('Usage: mtproto:e2e run <probe.ts> [options]')
    await runE2eProbe(filename, {
      ...options,
      probeTimeoutMs: integerOption(parsed.options['timeout-ms'], 'timeout-ms', 1),
      callTimeoutMs: integerOption(parsed.options['call-timeout-ms'], 'call-timeout-ms', 1),
      maxResultBytes: integerOption(parsed.options['max-result-bytes'], 'max-result-bytes', 1),
      onResult: value => print({ event: 'result', value }),
    })
    return
  }
  throw new Error(`Unknown command: ${parsed.command}`)
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function integerOption(
  value: string | undefined,
  name: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (value === undefined) return undefined
  const result = Number(value)
  if (!Number.isInteger(result) || result < minimum || result > maximum) {
    throw new Error(`--${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
