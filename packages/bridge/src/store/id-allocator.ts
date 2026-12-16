import type { Database } from '@cordisjs/plugin-database'
import {
  clampedTimestampMessageIdBucket, initialTimestampMessageIdEpoch, messageIdBucketStart,
  messageNativeSequence, TELEGRAM_MESSAGE_ID_MAX, TIMESTAMP_MESSAGE_ID_SLOTS,
} from '../message-id.js'
import type { IMConversationRow, IMMediaRow, IMMessageRow, TlMessagePartRow } from '../models.js'
import type { IMMessage, PlatformSession } from '../platform.js'
import type { MessageProjectionPlan } from '../projection/pipeline.js'
import { defaultProjectionPlan } from '../projection/tl-message.js'

export interface ProjectionAllocationCache {
  epochs: Map<string, number>
}

interface IdBounds {
  lowerExclusive?: number
  upperExclusive?: number
}

export async function allocateIds(database: Database, scope: string, count: number): Promise<number[]> {
  const [counter] = await database.get('mtproto_id_counter', { scope })
  const first = counter?.nextId ?? 1
  if (first + count - 1 > TELEGRAM_MESSAGE_ID_MAX) throw new RangeError(`message ID scope exhausted: ${scope}`)
  await database.upsert('mtproto_id_counter', [{ scope, nextId: first + count }])
  return Array.from({ length: count }, (_, i) => first + i)
}

export async function ensureProjection(
  database: Database,
  session: PlatformSession,
  conversation: IMConversationRow,
  message: IMMessageRow,
  source: IMMessage,
  media: readonly IMMediaRow[],
  allocation: 'live' | 'history',
  cache: ProjectionAllocationCache,
  isNewMessage = false,
): Promise<{ projection: TlMessagePartRow[], addedTlMessageIds: number[], removedTlMessageIds: number[] }> {
  const platformSessionId = session.platformSessionId
  const plan = defaultProjectionPlan(source)
  const count = plan.parts.length
  const scope = conversation.kind !== 'direct'
    ? `channel:${platformSessionId}:${conversation.parentPlatformConversationId ?? conversation.platformConversationId}`
    : `account:${platformSessionId}`
  const nativeSequence = messageNativeSequence({
    nativeSequence: (source as { nativeSequence?: string | number }).nativeSequence,
    metadata: message.metadata,
  })
  const nativeOrderKey = source.nativeOrderKey
  const addedTlMessageIds: number[] = []
  const removedTlMessageIds: number[] = []

  let existing = isNewMessage
    ? []
    : await database.select('mtproto_tl_message_part', { messageId: message.id }).orderBy('ordinal').execute()
  const groupedBefore = existing.find((p) => p.groupedId)?.groupedId ?? null

  if (existing.some((p) => p.scope !== scope)) {
    removedTlMessageIds.push(...existing.map((p) => p.tlMessageId))
    await database.remove('mtproto_tl_message_part', { messageId: message.id })
    existing = []
  } else if (existing.length > count) {
    const removed = existing.slice(count)
    removedTlMessageIds.push(...removed.map((p) => p.tlMessageId))
    await database.remove('mtproto_tl_message_part', { id: { $in: removed.map((p) => p.id) } })
    existing = existing.slice(0, count)
  }

  // 已下发给客户端的 tlMessageId 不可改变，仅原地补全排序字段。
  existing = await Promise.all(existing.map(async (part) => {
    const patch: Partial<TlMessagePartRow> = {}
    if (nativeSequence !== undefined && part.nativeSequence !== nativeSequence) patch.nativeSequence = nativeSequence
    if (nativeOrderKey !== undefined && part.nativeOrderKey !== nativeOrderKey) patch.nativeOrderKey = nativeOrderKey
    if (!Object.keys(patch).length) return part
    await database.set('mtproto_tl_message_part', { id: part.id }, patch)
    return { ...part, ...patch }
  }))

  let groupedId = existing.find((p) => p.groupedId)?.groupedId ?? groupedBefore
  if ((!plan.grouped || count <= 1) && groupedId) {
    groupedId = null
    if (existing.length) await database.set('mtproto_tl_message_part', { messageId: message.id }, { groupedId })
  } else if (plan.grouped && count > 1 && !groupedId) {
    groupedId = String((await allocateIds(database, `group:${platformSessionId}`, 1))[0])
    if (existing.length) await database.set('mtproto_tl_message_part', { messageId: message.id }, { groupedId })
  }

  if (existing.length < count) {
    const bounds = nativeSequence !== undefined
      ? await orderBounds(database, { conversationId: conversation.id }, 'nativeSequence', nativeSequence)
      : nativeOrderKey !== undefined
        ? await orderBounds(database, { scope }, 'nativeOrderKey', nativeOrderKey)
        : {}
    const preferredId = nativeOrderKey === undefined
      ? clampedTimestampMessageIdBucket(await messageIdEpoch(database, scope, message.timestamp, cache.epochs), message.timestamp)
      : orderedPreferredId(bounds)
    const ids = await allocateSlottedMessageIds(
      database, scope, count - existing.length, preferredId, allocation,
      nativeSequence !== undefined || nativeOrderKey !== undefined,
      existing.map((p) => p.tlMessageId), bounds,
    )
    addedTlMessageIds.push(...ids)
    const rows = ids.map((tlMessageId, i) => {
      const ordinal = existing.length + i
      return {
        platformSessionId, conversationId: conversation.id, messageId: message.id,
        mediaId: projectionMediaId(plan, media, ordinal), scope, tlMessageId,
        nativeSequence: nativeSequence ?? null, nativeOrderKey: nativeOrderKey ?? null, groupedId, ordinal,
      }
    })
    if (!existing.length && rows.length === 1) {
      return { projection: [await database.create('mtproto_tl_message_part', rows[0]!)], addedTlMessageIds, removedTlMessageIds }
    }
    await database.upsert('mtproto_tl_message_part', rows, ['messageId', 'ordinal'])
    existing = await database.select('mtproto_tl_message_part', { messageId: message.id }).orderBy('ordinal').execute()
  }

  const projection = await Promise.all(existing.map(async (part) => {
    const mediaId = projectionMediaId(plan, media, part.ordinal)
    if (part.mediaId === mediaId && part.groupedId === groupedId) return part
    await database.set('mtproto_tl_message_part', { id: part.id }, { mediaId, groupedId })
    return { ...part, mediaId, groupedId }
  }))
  return { projection, addedTlMessageIds, removedTlMessageIds }
}

async function allocateSlottedMessageIds(
  database: Database, scope: string, count: number, preferredId: number,
  allocation: 'live' | 'history', centerSlots: boolean, existingIds: readonly number[], bounds: IdBounds,
): Promise<number[]> {
  const preferredBucket = messageIdBucketStart(preferredId)
  const preferForward = allocation === 'live' || count > 1 || existingIds.length > 0
  const taken = new Set(existingIds)
  const ids: number[] = []

  const collect = async (active: IdBounds): Promise<void> => {
    const firstBucket = Math.max(TIMESTAMP_MESSAGE_ID_SLOTS, messageIdBucketStart((active.lowerExclusive ?? 0) + 1))
    const lastBucket = Math.min(messageIdBucketStart(TELEGRAM_MESSAGE_ID_MAX), messageIdBucketStart((active.upperExclusive ?? TELEGRAM_MESSAGE_ID_MAX + 1) - 1))
    if (firstBucket > lastBucket) return
    const maxDist = Math.max(Math.abs(preferredBucket - firstBucket), Math.abs(lastBucket - preferredBucket)) / TIMESTAMP_MESSAGE_ID_SLOTS
    const occupied = new Set<number>()
    let loadedDist = -1
    const loadBand = async (bLo: number, bHi: number): Promise<void> => {
      const lo = Math.max(Math.max(bLo, firstBucket), (active.lowerExclusive ?? 0) + 1)
      const hi = Math.min(Math.min(bHi, lastBucket) + TIMESTAMP_MESSAGE_ID_SLOTS - 1, (active.upperExclusive ?? TELEGRAM_MESSAGE_ID_MAX + 1) - 1)
      if (lo > hi) return
      for (const p of await database.get('mtproto_tl_message_part', { scope, tlMessageId: { $gte: lo, $lte: hi } }, ['tlMessageId'])) occupied.add(p.tlMessageId)
    }
    for (let d = 0; ids.length < count && d <= maxDist; d++) {
      if (d > loadedDist) {
        const nextDist = loadedDist < 0 ? 0 : Math.min(maxDist, Math.max(d, (loadedDist + 1) * 4))
        if (loadedDist < 0) await loadBand(preferredBucket, preferredBucket)
        else {
          await loadBand(preferredBucket + (loadedDist + 1) * TIMESTAMP_MESSAGE_ID_SLOTS, preferredBucket + nextDist * TIMESTAMP_MESSAGE_ID_SLOTS)
          await loadBand(preferredBucket - nextDist * TIMESTAMP_MESSAGE_ID_SLOTS, preferredBucket - (loadedDist + 1) * TIMESTAMP_MESSAGE_ID_SLOTS)
        }
        loadedDist = nextDist
      }
      const off = d * TIMESTAMP_MESSAGE_ID_SLOTS
      const buckets = d === 0 ? [preferredBucket] : preferForward ? [preferredBucket + off, preferredBucket - off] : [preferredBucket - off, preferredBucket + off]
      for (const bucket of buckets) {
        if (ids.length >= count || bucket < firstBucket || bucket > lastBucket) continue
        const lo = Math.max(bucket, (active.lowerExclusive ?? bucket - 1) + 1)
        const hi = Math.min(bucket + TIMESTAMP_MESSAGE_ID_SLOTS - 1, (active.upperExclusive ?? bucket + TIMESTAMP_MESSAGE_ID_SLOTS) - 1)
        const available: number[] = []
        for (let c = lo; c <= hi; c++) if (!taken.has(c) && !occupied.has(c)) available.push(c)
        for (const c of centerSlots ? middleOut(available, preferForward) : available) {
          if (ids.length >= count) break
          taken.add(c)
          ids.push(c)
        }
      }
    }
  }

  await collect(bounds)
  if (ids.length < count && (bounds.lowerExclusive !== undefined || bounds.upperExclusive !== undefined)) await collect({})
  if (ids.length < count) throw new RangeError(`message ID scope exhausted: ${scope}`)
  return ids.sort((a, b) => a - b)
}

async function messageIdEpoch(database: Database, scope: string, timestamp: number, cache: Map<string, number>): Promise<number> {
  const cached = cache.get(scope)
  if (cached !== undefined) return cached
  const [existing] = await database.get('mtproto_message_id_epoch', { scope })
  const epoch = existing?.epoch ?? initialTimestampMessageIdEpoch(timestamp)
  if (!existing) await database.create('mtproto_message_id_epoch', { scope, epoch })
  cache.set(scope, epoch)
  return epoch
}

async function orderBounds(
  database: Database,
  filter: { conversationId: number } | { scope: string },
  column: 'nativeSequence' | 'nativeOrderKey',
  value: number | string,
): Promise<IdBounds> {
  const [prevVal, nextVal] = await Promise.all([
    database.select('mtproto_tl_message_part', { ...filter, [column]: { $lt: value } }).orderBy(column, 'desc').limit(1).execute().then((r) => r[0]?.[column]),
    database.select('mtproto_tl_message_part', { ...filter, [column]: { $gt: value } }).orderBy(column).limit(1).execute().then((r) => r[0]?.[column]),
  ])
  const load = (v: typeof prevVal) => v != null && v !== ''
    ? database.get('mtproto_tl_message_part', { ...filter, [column]: v }, ['tlMessageId'])
    : Promise.resolve([])
  const [prevParts, nextParts] = await Promise.all([load(prevVal), load(nextVal)])
  return {
    lowerExclusive: prevParts.length ? Math.max(...prevParts.map((p) => p.tlMessageId)) : undefined,
    upperExclusive: nextParts.length ? Math.min(...nextParts.map((p) => p.tlMessageId)) : undefined,
  }
}

function projectionMediaId(plan: MessageProjectionPlan, media: readonly IMMediaRow[], ordinal: number): number | null {
  const partIndex = plan.parts[ordinal]?.mediaPartIndex
  return partIndex === undefined ? null : media.find((item) => item.partIndex === partIndex)?.id ?? null
}

function orderedPreferredId(bounds: IdBounds): number {
  const preferred = bounds.lowerExclusive !== undefined && bounds.upperExclusive !== undefined
    ? Math.floor((bounds.lowerExclusive + bounds.upperExclusive) / 2)
    : bounds.lowerExclusive !== undefined ? bounds.lowerExclusive + 1
      : bounds.upperExclusive !== undefined ? bounds.upperExclusive - 1
        : 0x40000000
  return Math.max(TIMESTAMP_MESSAGE_ID_SLOTS, Math.min(TELEGRAM_MESSAGE_ID_MAX, preferred))
}

function middleOut(values: readonly number[], preferForward: boolean): number[] {
  if (values.length < 2) return [...values]
  const mid = Math.floor((values.length - 1) / 2)
  const out = [values[mid]!]
  for (let d = 1; out.length < values.length; d++) {
    for (const i of preferForward ? [mid + d, mid - d] : [mid - d, mid + d]) {
      if (i >= 0 && i < values.length) out.push(values[i]!)
    }
  }
  return out
}
