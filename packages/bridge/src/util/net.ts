import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type DnsLookup = (
  hostname: string,
  options: { all: true, verbatim: true },
) => Promise<Array<{ address: string, family?: number }>>

const NON_PUBLIC_V4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 0xff000000], // unspecified
  [0x0a000000, 0xff000000], // RFC 1918
  [0x64400000, 0xffc00000], // CGNAT
  [0x7f000000, 0xff000000], // loopback
  [0xa9fe0000, 0xffff0000], // link-local
  [0xac100000, 0xfff00000], // RFC 1918
  [0xc0000000, 0xffffff00], // IETF protocol assignments
  [0xc0000200, 0xffffff00], // TEST-NET-1
  [0xc01fc400, 0xffffff00], // AS112
  [0xc034c100, 0xffffff00], // AMT
  [0xc0586300, 0xffffff00], // deprecated 6to4 relay
  [0xc0a80000, 0xffff0000], // RFC 1918
  [0xc0af3000, 0xffffff00], // AS112
  [0xc6120000, 0xfffe0000], // benchmarking
  [0xc6336400, 0xffffff00], // TEST-NET-2
  [0xcb007100, 0xffffff00], // TEST-NET-3
  [0xe0000000, 0xf0000000], // multicast
  [0xf0000000, 0xf0000000], // reserved / broadcast
]

const NON_PUBLIC_V6: ReadonlyArray<readonly [bigint, bigint]> = ([
  [0n, 96], // unspecified, loopback, IPv4-compatible
  [0xffffn << 32n, 96], // IPv4-mapped
  [0x64ff9bn << 96n, 96], // NAT64 well-known
  [0x64ff9b0001n << 80n, 48], // NAT64 local-use
  [0x100000000000001n << 64n, 64], // IPv6 dummy prefix
  [0x100n << 112n, 64], // discard-only
  [0x2001n << 112n, 23], // IETF protocol assignments
  [0x20010db8n << 96n, 32], // documentation
  [0x2002n << 112n, 16], // 6to4
  [0x3fffn << 112n, 20], // documentation
  [0x5f00n << 112n, 16], // segment routing
  [0xfc00n << 112n, 7], // unique local
  [0xfe80n << 112n, 10], // link-local
  [0xff00n << 112n, 8], // multicast
] as const).map(([base, bits]) => {
  const shift = BigInt(128 - bits)
  return [base >> shift, shift]
})

const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa']
const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

export function normalizeHttpUrl(value: string, label: string): string {
  const url = new URL(value.trim())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://: ${url.protocol}`)
  }
  return url.toString()
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '')
}

function isPrivateHostname(host: string): boolean {
  return !host || host === 'localhost' || PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function ipv4Octets(address: string): [number, number, number, number] {
  const parts = address.split('.').map(Number)
  return parts as [number, number, number, number]
}

function ipv6Words(address: string): number[] | undefined {
  const halves = address.toLowerCase().split('::')
  if (halves.length > 2) return
  const expand = (side: string): number[] | undefined => {
    if (!side) return []
    const out: number[] = []
    for (const part of side.split(':')) {
      if (part.includes('.')) {
        const octets = part.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!)
      } else if (/^[0-9a-f]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16))
      } else {
        return
      }
    }
    return out
  }
  const left = expand(halves[0]!)
  const right = expand(halves[1] ?? '')
  if (!left || !right) return
  const missing = 8 - left.length - right.length
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

export function isPublicAddress(ip: string): boolean {
  const value = ip.toLowerCase().replace(/^\[|\]$/gu, '')
  const family = isIP(value)
  if (family === 4) {
    const [a, b, c, d] = ipv4Octets(value)
    const num = (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0
    return !NON_PUBLIC_V4.some(([base, mask]) => ((num & mask) >>> 0) === base)
  }
  if (family === 6) {
    const words = ipv6Words(value)
    if (!words) return false
    const num = words.reduce((acc, word) => (acc << 16n) + BigInt(word), 0n)
    return !NON_PUBLIC_V6.some(([prefix, shift]) => (num >> shift) === prefix)
  }
  return false
}

export function isPrivateAddress(ip: string): boolean {
  return !isPublicAddress(ip)
}

function isDirectIceIpv4(a: number, b: number): boolean {
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function isDirectIceHost(host: string | undefined): boolean {
  if (!host) return false
  if (host.toLowerCase() === 'localhost') return true
  const family = isIP(host)
  if (family === 4) {
    const [a, b] = ipv4Octets(host)
    return isDirectIceIpv4(a, b)
  }
  if (family !== 6) return false
  const words = ipv6Words(host)
  if (!words) return false
  const zeroLead5 = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0
  if (zeroLead5 && words[5] === 0 && words[6] === 0 && words[7] === 1) return true
  if ((words[0]! & 0xfe00) === 0xfc00) return true
  return zeroLead5 && words[5] === 0xffff && isDirectIceIpv4(words[6]! >> 8, words[6]! & 0xff)
}

export async function resolvePublicAddresses(hostname: string, lookupFn: DnsLookup = lookup): Promise<string[]> {
  const host = normalizeHost(hostname)
  if (isPrivateHostname(host)) throw new Error('host must resolve exclusively to public addresses')
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new Error('host must resolve exclusively to public addresses')
    return [host]
  }
  const records = await lookupFn(host, { all: true, verbatim: true }).catch(() => [])
  const addresses = records.map((record) => record.address)
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new Error('host must resolve exclusively to public addresses')
  }
  return addresses
}

export async function assertPublicUrl(url: string | URL, lookupFn?: DnsLookup): Promise<URL> {
  const parsed = typeof url === 'string' ? new URL(url) : url
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must use http:// or https://')
  }
  await resolvePublicAddresses(parsed.hostname, lookupFn)
  return parsed
}

export interface FetchPublicOptions {
  timeoutMs?: number
  maxRedirects?: number
  headers?: HeadersInit
  fetch?: typeof globalThis.fetch
  lookup?: DnsLookup
  signal?: AbortSignal
  allowPrivateHosts?: boolean
}

export async function fetchPublic(
  url: string | URL,
  options: FetchPublicOptions = {},
): Promise<{ response: Response, url: URL }> {
  let current = typeof url === 'string' ? new URL(url) : new URL(url.href)
  const maxRedirects = options.maxRedirects ?? 3
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeout = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined
  const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.allowPrivateHosts) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') {
        throw new Error('URL must use http:// or https://')
      }
    } else {
      await assertPublicUrl(current, options.lookup)
    }
    const response = await fetchImpl(current, { redirect: 'manual', headers: options.headers, signal })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new Error('redirect response missing location')
      if (hop === maxRedirects) throw new Error('too many redirects')
      current = new URL(location, current)
      continue
    }
    return { response, url: current }
  }
  throw new Error('too many redirects')
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/gu, (whole, entity: string) => {
    const named = HTML_ENTITIES[entity.toLowerCase()]
    if (named !== undefined) return named
    const code = entity[1] === 'x' || entity[1] === 'X'
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10)
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}
