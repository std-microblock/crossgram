import { request } from 'node:https'
import {
  isPublicAddress, resolvePublicAddresses as resolveBridgePublicAddresses, type DnsLookup,
} from '@mtproto-relay/bridge'

export { isPublicAddress }

const REQUEST_TIMEOUT_MS = 30_000

export interface WebhookRequestOptions {
  hostname: string
  servername: string
  port: number
  path: string
  headers: Record<string, string | number>
}

export interface WebhookTransport {
  resolve?(hostname: string): Promise<string[]>
  request(options: WebhookRequestOptions, body: string): Promise<number>
}

const defaultWebhookRequest: WebhookTransport['request'] = (options, body) => new Promise((resolve, reject) => {
  const req = request({
    protocol: 'https:',
    ...options,
    method: 'POST',
    agent: false,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }, (response) => {
    response.resume()
    resolve(response.statusCode ?? 0)
  })
  req.once('error', (error) => reject(error.name === 'AbortError' ? new Error('webhook request timed out') : error))
  req.end(body)
})

export function resolvePublicAddresses(
  hostname: string,
  resolve?: (hostname: string) => Promise<string[]>,
): Promise<string[]> {
  const lookup: DnsLookup | undefined = resolve
    ? async (host) => (await resolve(host)).map((address) => ({ address }))
    : undefined
  return resolveBridgePublicAddresses(hostname, lookup)
}

/** 直连已校验的公网地址投递 webhook，忽略系统代理环境变量。 */
export async function postPublicWebhook(
  url: URL,
  body: string,
  secretToken?: string,
  transport?: WebhookTransport,
): Promise<void> {
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('webhook url must use HTTPS')
  const servername = url.hostname.replace(/^\[|\]$/gu, '')
  const addresses = await resolvePublicAddresses(servername, transport?.resolve)
  const send = transport?.request ?? defaultWebhookRequest
  // TCP 直连已校验的公网 IP，保留原域名用于 TLS SNI 与证书主机名校验。
  const statusCode = await send({
    hostname: addresses[0]!,
    servername,
    port: Number(url.port) || 443,
    path: `${url.pathname}${url.search}`,
    headers: {
      host: url.host,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      ...(secretToken ? { 'x-telegram-bot-api-secret-token': secretToken } : {}),
    },
  }, body)
  if (statusCode < 200 || statusCode >= 300) throw new Error(`webhook returned HTTP ${statusCode}`)
}
