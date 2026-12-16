import { readResponse } from 'cordis-webui-react/utils'

export const REQUEST_TIMEOUT_MS = 10_000

export interface FetchJsonOptions {
  failure: string
  maxBytes: number
  truncatedMessage?: string
  timeoutMs?: number
  signal?: AbortSignal
  init?: Omit<RequestInit, 'signal'>
}

export async function fetchJson(
  url: string,
  options: FetchJsonOptions,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout
  let response: Response
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options.init,
      signal,
    })
  } catch (cause) {
    if (timeout.aborted && !options.signal?.aborted) {
      throw new Error(options.failure + ': request timed out')
    }
    throw cause
  }
  const result = await readResponse(response, options.maxBytes)
  if (result.truncated) {
    throw new Error(
      options.truncatedMessage ?? options.failure + ': response is too large',
    )
  }
  if (!response.ok) {
    throw new Error(
      formatHttpError(result.text, response.status, options.failure),
    )
  }
  try {
    return JSON.parse(result.text)
  } catch {
    throw new Error(options.failure + ': invalid JSON response')
  }
}

function formatHttpError(
  text: string,
  status: number,
  failure: string,
): string {
  try {
    const value = JSON.parse(text) as { error?: unknown }
    if (typeof value.error === 'string' && value.error) return value.error
  } catch {
    // Fall through to the status line below.
  }
  const detail = text.trim().slice(0, 200)
  return failure + ': HTTP ' + status + (detail ? ' (' + detail + ')' : '')
}
