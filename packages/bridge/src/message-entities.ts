import type { tl } from '@mtcute/core'
import { LinkifyIt } from 'linkify-it'
import tlds from 'tlds' with { type: 'json' }

const LINKIFIER = new LinkifyIt({ fuzzyLink: true, fuzzyEmail: false, tlds })
  .add('mailto:', null)
  .add('//', null)
  .add('tg:', {
    validate: (text, offset, linkifier) => linkifier.testSchemaAt(text, 'http:', offset),
  })
const HAS_PROTOCOL = /^(?:https?|ftp|tg):\/\//iu
const AMBIGUOUS_FILE_EXTENSIONS = new Set([
  'apk', 'avi', 'doc', 'docx', 'exe', 'gif', 'gz', 'jpeg', 'jpg', 'm4a', 'm4v',
  'mkv', 'mov', 'mp3', 'mp4', 'pdf', 'png', 'ppt', 'pptx', 'rar', 'tar', 'txt',
  'webm', 'webp', 'xls', 'xlsx', 'zip',
])

interface EntityRange {
  offset: number
  length: number
}

interface ValidLinkMatch extends EntityRange {
  url: string
}

/**
 * 为纯文本中的链接补充 Telegram `messageEntityUrl`。
 * 偏移与长度均按 UTF-16 码元计算，与 JS 字符串索引及 Telegram 实体字段一致。
 */
export function withAutoLinkEntities(
  text: string,
  entities?: readonly tl.TypeMessageEntity[],
): tl.TypeMessageEntity[] | undefined {
  const output = entities ? [...entities] : []
  for (const { offset, length } of matchValidLinks(text, output)) {
    output.push({ _: 'messageEntityUrl', offset, length })
  }
  output.sort((left, right) => left.offset - right.offset || right.length - left.length)
  return output.length ? output : undefined
}

/**
 * Every link the linkifier recognises in plain text, in reading order and with
 * a scheme (`example.com` becomes `http://example.com`). Shares the exact same
 * boundary trimming and filename rejection rules as {@link withAutoLinkEntities}.
 */
export function findTextUrls(text: string, entities?: readonly EntityRange[]): string[] {
  return matchValidLinks(text, entities).map((match) => match.url)
}

function matchValidLinks(text: string, entities?: readonly EntityRange[]): ValidLinkMatch[] {
  const occupied: EntityRange[] = entities ? entities.filter(validRange) : []
  const matches: ValidLinkMatch[] = []
  for (const match of LINKIFIER.match(text) ?? []) {
    const offset = match.index
    const candidate = trimAtEntityBoundary(match.raw, offset, occupied)
    const url = candidate ? validLinkUrl(candidate) : undefined
    if (!url) continue
    const range = { offset, length: candidate.length }
    if (occupied.some((entity) => overlaps(range, entity))) continue
    occupied.push(range)
    matches.push({ ...range, url })
  }
  return matches
}

function trimAtEntityBoundary(candidate: string, offset: number, entities: readonly EntityRange[]): string {
  let end = candidate.length
  for (const entity of entities) {
    const relativeOffset = entity.offset - offset
    if (relativeOffset > 0 && relativeOffset < end) end = relativeOffset
  }
  return candidate.slice(0, end)
}

function validLinkUrl(candidate: string): string | undefined {
  try {
    const hasProtocol = HAS_PROTOCOL.test(candidate)
    if (!hasProtocol && isLikelyFileName(candidate)) return
    const url = hasProtocol ? candidate : `http://${candidate}`
    const value = new URL(url)
    if (!value.hostname) return
    if (value.port && Number(value.port) > 65_535) return
    return url
  } catch {
    return
  }
}

function isLikelyFileName(candidate: string): boolean {
  if (/^www\./iu.test(candidate) || /[/?#]/u.test(candidate) || /:\d{1,5}$/u.test(candidate)) {
    return false
  }
  return AMBIGUOUS_FILE_EXTENSIONS.has(candidate.slice(candidate.lastIndexOf('.') + 1).toLowerCase())
}

function validRange(range: EntityRange): boolean {
  return Number.isInteger(range.offset) && Number.isInteger(range.length)
    && range.offset >= 0 && range.length > 0
}

function overlaps(left: EntityRange, right: EntityRange): boolean {
  return left.offset < right.offset + right.length && right.offset < left.offset + left.length
}
