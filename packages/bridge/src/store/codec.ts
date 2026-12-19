import type {
  IMConversationRow, IMMediaRow, IMMessageAliasRow, IMMessageReactionRow, IMMessageRow, IMUserRow,
} from '../models.js'
import type {
  IMConversation, IMConversationPermissions, IMConversationRole, IMMedia, IMMessage, IMMessageContent,
  IMReactionActor, IMReactionDefinition, IMUser, JsonObject, JsonValue,
} from '../platform.js'
import { exactArrayBuffer } from '../util/bytes.js'
import { sanitizePostgresJson } from '../util/json.js'

const LEGACY_REPLY_TO_KEY = '__mtprotoRelayReplyToId'
const LEGACY_SENDER_TITLE_KEY = '__mtprotoRelaySenderTitle'
const LEGACY_RECALLED_KEY = '__mtprotoRelayRecalled'
const LEGACY_MESSAGE_METADATA_KEYS = [LEGACY_REPLY_TO_KEY, LEGACY_SENDER_TITLE_KEY, LEGACY_RECALLED_KEY] as const
const LEGACY_CONVERSATION_SELF_ROLE_KEY = '__mtprotoRelaySelfRole'
const LEGACY_CONVERSATION_SELF_PERMISSIONS_KEY = '__mtprotoRelaySelfPermissions'
const LEGACY_CONVERSATION_METADATA_KEYS = [
  LEGACY_CONVERSATION_SELF_ROLE_KEY, LEGACY_CONVERSATION_SELF_PERMISSIONS_KEY,
] as const

const encodeBytes = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

const decodeBytes = (value: unknown): Uint8Array | undefined =>
  typeof value === 'string' ? new Uint8Array(Buffer.from(value, 'base64')) : undefined

export const rowHasServiceAction = (row: IMMessageRow): boolean =>
  (row.content as { serviceAction?: unknown } | null)?.serviceAction != null

export const rowIsRecalled = (row: Pick<IMMessageRow, 'recalled' | 'metadata'>): boolean =>
  row.recalled === true || row.metadata?.[LEGACY_RECALLED_KEY] === true

function legacyString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key]
  return typeof value === 'string' ? value : undefined
}

function legacyNumber(metadata: JsonObject | undefined, key: string): number | undefined {
  const value = metadata?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stripMetadataKeys(metadata: JsonObject, keys: readonly string[]): JsonObject {
  if (!keys.some((key) => key in metadata)) return metadata
  const copy: JsonObject = { ...metadata }
  for (const key of keys) delete copy[key]
  return copy
}

function isConversationRole(value: unknown): value is IMConversationRole {
  return value === 'owner' || value === 'administrator' || value === 'member' || value === 'guest'
}

function storedConversationRole(metadata: JsonObject | undefined): IMConversationRole | undefined {
  const role = metadata?.[LEGACY_CONVERSATION_SELF_ROLE_KEY]
  return isConversationRole(role) ? role : undefined
}

function legacyConversationRole(metadata: JsonObject | undefined): IMConversationRole | undefined {
  const role = metadata?.qqSelfRole
  return isConversationRole(role) ? role : undefined
}

function storedConversationPermissions(metadata: JsonObject | undefined): IMConversationPermissions | undefined {
  const permissions = metadata?.[LEGACY_CONVERSATION_SELF_PERMISSIONS_KEY]
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return
  const candidate = permissions as Record<string, unknown>
  const required = [
    'manageConversation', 'manageMembers', 'deleteAnyMessage', 'editAnyMessage', 'pinMessages', 'inviteMembers',
  ] as const
  if (required.some((key) => typeof candidate[key] !== 'boolean')) return
  if (candidate.manageAdministrators !== undefined && typeof candidate.manageAdministrators !== 'boolean') return
  return permissions as unknown as IMConversationPermissions
}

function legacyQqConversationPermissions(role: IMConversationRole): IMConversationPermissions {
  const administrator = role === 'owner' || role === 'administrator'
  return {
    manageConversation: administrator,
    manageMembers: administrator,
    deleteAnyMessage: administrator,
    editAnyMessage: administrator,
    pinMessages: administrator,
    inviteMembers: administrator,
    manageAdministrators: role === 'owner',
  }
}

export function groupByMessageId<T extends { messageId: number }>(
  rows: readonly T[],
  compare: (left: T, right: T) => number,
): Map<number, T[]> {
  const grouped = new Map<number, T[]>()
  for (const row of rows) {
    const list = grouped.get(row.messageId)
    if (list) list.push(row)
    else grouped.set(row.messageId, [row])
  }
  for (const list of grouped.values()) list.sort(compare)
  return grouped
}

function mapContentBytes(content: IMMessageContent, transform: (value: unknown) => unknown): IMMessageContent {
  return {
    ...content,
    parts: content.parts.map((part) => {
      if (part.type === 'sticker' && part.sticker.outline !== undefined) {
        return { ...part, sticker: { ...part.sticker, outline: transform(part.sticker.outline) as Uint8Array | undefined } }
      }
      if (part.type === 'media' && part.media.strippedThumbnail !== undefined) {
        return { ...part, media: { ...part.media, strippedThumbnail: transform(part.media.strippedThumbnail) as Uint8Array | undefined } }
      }
      return part
    }),
  }
}

export function persistMessageContent(content: IMMessageContent): JsonValue {
  return sanitizePostgresJson(mapContentBytes(content, (v) => v ? encodeBytes(v as Uint8Array) : v) as unknown as JsonValue)
}

export function hydrateMessage(
  row: IMMessageRow,
  aliases: readonly IMMessageAliasRow[],
  reactions: readonly IMMessageReactionRow[],
  senderRow: IMUserRow,
  conversationId: string,
): IMMessage {
  const sender = toUser(senderRow)
  return {
    id: row.primaryPlatformMessageId,
    sourceIds: aliases.map((alias) => alias.platformMessageId),
    conversationId,
    senderId: sender.id,
    sender,
    senderTitle: row.senderTitle ?? legacyString(row.metadata, LEGACY_SENDER_TITLE_KEY),
    content: mapContentBytes(row.content as unknown as IMMessageContent, decodeBytes),
    timestamp: row.timestamp,
    outgoing: row.outgoing,
    recalled: rowIsRecalled(row) ? true : undefined,
    groupId: row.platformGroupId ?? undefined,
    replyToId: row.replyToId ?? legacyString(row.metadata, LEGACY_REPLY_TO_KEY),
    metadata: stripMetadataKeys(row.metadata, LEGACY_MESSAGE_METADATA_KEYS),
    reactionContext: reactions.length ? {
      available: reactions.map((r) => r.definition as unknown as IMReactionDefinition),
      reactions: reactions.filter((r) => r.count > 0 || r.selected).map((r) => ({
        key: r.nativeReactionKey, count: r.count, selected: r.selected,
        selectedOrder: r.selectedOrder || undefined,
        recentActors: r.recentActors as unknown as IMReactionActor[],
      })),
      maxSelected: row.reactionMaxSelected ?? legacyNumber(row.metadata, 'reactionMaxSelected') ?? 1,
    } : undefined,
  }
}

export function toConversation(row: IMConversationRow): IMConversation {
  const legacyRole = legacyConversationRole(row.metadata)
  return {
    id: row.platformConversationId,
    kind: row.kind,
    title: row.title,
    parentId: row.parentPlatformConversationId ?? undefined,
    spaceId: row.spacePlatformId ?? undefined,
    avatar: (row.avatar ?? undefined) as unknown as IMConversation['avatar'],
    selfRole: row.selfRole ?? storedConversationRole(row.metadata) ?? legacyRole,
    selfPermissions: row.selfPermissions
      ?? storedConversationPermissions(row.metadata)
      ?? (legacyRole ? legacyQqConversationPermissions(legacyRole) : undefined),
    metadata: stripMetadataKeys(row.metadata, LEGACY_CONVERSATION_METADATA_KEYS),
  }
}

export function conversationRowValues(
  platformSessionId: string,
  conversation: IMConversation,
  existing: IMConversationRow | undefined,
  unreadCount: number | undefined,
  now: Date,
) {
  const existingRole = existing?.selfRole ?? storedConversationRole(existing?.metadata) ?? legacyConversationRole(existing?.metadata)
  const existingPermissions = existing?.selfPermissions ?? storedConversationPermissions(existing?.metadata)
  return {
    platformSessionId,
    platformConversationId: conversation.id,
    kind: conversation.kind,
    title: sanitizePostgresJson(conversation.title),
    parentPlatformConversationId: conversation.parentId ?? null,
    spacePlatformId: conversation.spaceId ?? null,
    avatar: conversation.avatar !== undefined
      ? sanitizePostgresJson(conversation.avatar as unknown as JsonValue)
      : existing?.avatar ?? null,
    selfRole: conversation.selfRole ?? existingRole ?? null,
    selfPermissions: conversation.selfPermissions !== undefined
      ? sanitizePostgresJson(conversation.selfPermissions)
      : conversation.selfRole === undefined ? existingPermissions ?? null : null,
    metadata: sanitizePostgresJson(stripMetadataKeys(conversation.metadata ?? {}, LEGACY_CONVERSATION_METADATA_KEYS)),
    unreadCount: unreadCount ?? existing?.unreadCount ?? 0,
    unreadMark: existing?.unreadMark === true,
    updatedAt: now,
  }
}

export function toUser(row: IMUserRow): IMUser {
  return {
    id: row.platformUserId,
    firstName: row.firstName,
    lastName: row.lastName ?? undefined,
    username: row.username ?? undefined,
    avatar: (row.avatar ?? undefined) as unknown as IMUser['avatar'],
    metadata: row.metadata,
  }
}

export function isPlaceholderUser(user: IMUser<any>): boolean {
  return user.firstName === user.id && !user.lastName && !user.username && !user.avatar && !user.about
    && Object.keys(user.metadata ?? {}).length === 0
}

export function mergePlatformUser(existing: IMUser | undefined, incoming: IMUser): IMUser {
  const clean: IMUser = {
    ...sanitizePostgresJson({
      firstName: incoming.firstName, lastName: incoming.lastName,
      username: incoming.username, avatar: incoming.avatar, metadata: incoming.metadata,
    }),
    id: incoming.id,
  }
  return {
    ...clean,
    firstName: isPlaceholderUser({ ...clean, about: incoming.about }) && existing ? existing.firstName : clean.firstName,
    lastName: clean.lastName ?? existing?.lastName,
    username: clean.username ?? existing?.username,
    avatar: clean.avatar ?? existing?.avatar,
    metadata: { ...existing?.metadata, ...clean.metadata },
  }
}

export function messageSender(message: IMMessage): IMUser {
  return message.sender?.id === message.senderId ? message.sender : { id: message.senderId, firstName: message.senderId }
}

export function messageUserInputs(source: IMMessage): IMUser[] {
  const sender = messageSender(source)
  const refs = new Set<string>()
  for (const part of source.content.parts) {
    if (part.type !== 'text') continue
    for (const entity of part.entities ?? []) if (entity.type === 'mention') refs.add(entity.userId)
  }
  for (const reaction of source.reactionContext?.reactions ?? []) {
    for (const actor of reaction.recentActors ?? []) refs.add(actor.userId)
  }
  refs.delete(sender.id)
  return [sender, ...[...refs].map((id) => ({ id, firstName: id }))]
}

export function mediaRowValues(messageId: number, ordinal: number, partIndex: number, item: IMMedia): Omit<IMMediaRow, 'id'> {
  return {
    messageId, ordinal, partIndex, platformMediaId: item.id, kind: item.kind,
    name: item.name === undefined ? null : sanitizePostgresJson(item.name),
    mimeType: item.mimeType === undefined ? null : sanitizePostgresJson(item.mimeType),
    size: item.size ?? null, width: item.width ?? null, height: item.height ?? null, duration: item.duration ?? null,
    voice: item.voice === true,
    preview: item.preview
      ? sanitizePostgresJson({ ...item.preview, locator: item.preview.locator as JsonValue } as unknown as JsonValue) as IMMediaRow['preview']
      : null,
    strippedThumbnail: item.strippedThumbnail ? exactArrayBuffer(item.strippedThumbnail) : null,
    locator: sanitizePostgresJson((item.locator ?? null) as JsonValue),
  }
}

export const reactionComparable = (r: IMMessageReactionRow) => ({
  key: r.nativeReactionKey, count: r.count, selected: r.selected,
  selectedOrder: r.selectedOrder, recentActors: r.recentActors, definition: r.definition,
})
