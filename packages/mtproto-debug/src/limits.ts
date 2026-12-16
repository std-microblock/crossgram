/** Shared capture buffer bounds reused by both server config/RPC and the WebUI input. */
export const MIN_MAX_EVENTS = 100
export const MAX_MAX_EVENTS = 20_000
export const DEFAULT_MAX_EVENTS = 2_000

export function normalizeMaxEvents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('Capture buffer size must be a whole number')
  }
  if (value < MIN_MAX_EVENTS || value > MAX_MAX_EVENTS) {
    throw new Error(`Capture buffer size must be between ${MIN_MAX_EVENTS} and ${MAX_MAX_EVENTS}`)
  }
  return value
}
