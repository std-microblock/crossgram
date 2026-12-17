import type { IMMessage, IMTextEntity } from '@mtproto-relay/bridge'
import type { QQMediaLocator, WireMessage } from './protocol.js'

const QQ_TEMPLATE_LINK = /\[\]\([^)\s]*\)/gu
const QQ_BLOCKQUOTE_LINE = /^[ \t]{0,3}>[ \t]?/
const QQ_BULLET_LINE = /^([ \t]*)[-*+][ \t]+/
const QQ_FENCE_LINE = /^[ \t]{0,3}(?:```|~~~)/
const QQ_RENDITION_MARKERS = /^[ \t]*(?:>[ \t]*)?(?:[-*+]|\d{1,3}[.)]|•)[ \t]+|^[ \t]{0,3}>[ \t]?|\|/gm
const QQ_INLINE_TOKEN = /\\([\\`*_{}[\]()#+\-.!>~|])|```([^\n`]*)\n([\s\S]*?)```|`([^`\n]+)`|!\[([^\]\n]*)\]\(([^)\s]*)\)|\[([^\]\n]*)\]\(([^)\s]*)\)|<(https?:\/\/[^\s>]+)>|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|~~([^~\n]+)~~|^#{1,6}[ \t]+([^\n]+)$/gm

type TextPart = Extract<IMMessage<QQMediaLocator>['content']['parts'][number], { type: 'text' }>
type Block = { kind: 'text', quoted: boolean, text: string } | { kind: 'table', quoted: boolean, rows: string[][] }

export interface ParsedQQMarkdown {
  part: TextPart
  key: string
  keyWithoutImages: string
}

export function qqRichMarkdown(input: WireMessage): string | undefined {
  const markdown = input.parts
    .flatMap((part) => part.type === 'markdown' ? [part.content] : [])
    .join('\n')
    .replace(QQ_TEMPLATE_LINK, '')
    .trim()
  return markdown || undefined
}

export function renditionKey(value: string): string {
  return value.replace(QQ_RENDITION_MARKERS, '').replace(/\s+/g, '')
}

export function parseQQMarkdown(content: string): TextPart {
  return parseQQMarkdownWithKeys(content).part
}

/** 单遍解析 QQ 机器人 Markdown，同时生成含图与去图的回退去重键。 */
export function parseQQMarkdownWithKeys(content: string): ParsedQQMarkdown {
  const chunks: string[] = []
  const noImageChunks: string[] = []
  const entities: IMTextEntity[] = []
  let length = 0
  const append = (value: string, noImage = value) => {
    const start = length
    chunks.push(value)
    noImageChunks.push(noImage)
    length += value.length
    return start
  }
  for (const [index, block] of splitQQMarkdown(content).entries()) {
    if (index) append('\n')
    if (block.kind === 'table') {
      const rendered = renderQQTable(block.rows)
      const start = append(rendered.text, rendered.textWithoutImages)
      if (!rendered.text) continue
      if (block.quoted) entities.push({ type: 'blockquote', offset: start, length: rendered.text.length })
      entities.push({ type: 'pre', offset: start, length: rendered.text.length })
      continue
    }
    const inline = parseQQInline(block.text)
    const start = append(inline.text, inline.textWithoutImages)
    if (block.quoted) entities.push({ type: 'blockquote', offset: start, length: inline.text.length })
    for (const entity of inline.entities) entities.push({ ...entity, offset: entity.offset + start })
  }
  const joined = chunks.join('')
  const rendered = joined.trim()
  const lead = joined.length - joined.trimStart().length
  const trimmed = entities.flatMap((entity) => {
    const start = Math.max(0, entity.offset - lead)
    const end = Math.min(rendered.length, entity.offset + entity.length - lead)
    return end > start ? [{ ...entity, offset: start, length: end - start }] : []
  })
  return {
    part: { type: 'text', text: rendered, entities: trimmed.length ? trimmed : undefined },
    key: renditionKey(rendered),
    keyWithoutImages: renditionKey(noImageChunks.join('').trim()),
  }
}

function parseQQInline(source: string): { text: string, textWithoutImages: string, entities: IMTextEntity[] } {
  const chunks: string[] = []
  const noImageChunks: string[] = []
  const entities: IMTextEntity[] = []
  let length = 0
  const push = (value: string, includeWithoutImages = true) => {
    const start = length
    chunks.push(value)
    if (includeWithoutImages) noImageChunks.push(value)
    length += value.length
    return start
  }
  const pushLink = (label: string, target: string, fallback?: string, isImage = false) => {
    const text = label || fallback || ''
    if (!text) return
    const offset = push(text, !isImage)
    if (/^https?:\/\//i.test(target)) entities.push({ type: 'text-link', offset, length: text.length, url: target })
  }
  let cursor = 0
  for (const match of source.matchAll(QQ_INLINE_TOKEN)) {
    push(source.slice(cursor, match.index))
    if (match[1] !== undefined) {
      push(match[1])
    } else if (match[3] !== undefined) {
      const offset = push(match[3])
      entities.push({ type: 'pre', offset, length: match[3].length, language: match[2] || undefined })
    } else if (match[4] !== undefined) {
      const offset = push(match[4])
      entities.push({ type: 'code', offset, length: match[4].length })
    } else if (match[5] !== undefined) {
      const target = match[6]!
      pushLink(match[5].replace(/(?:\s*#\d+px)+\s*$/u, ''), target, /^https?:\/\//i.test(target) ? target : undefined, true)
    } else if (match[7] !== undefined) {
      pushLink(match[7], match[8]!)
    } else if (match[9] !== undefined) {
      pushLink(match[9], match[9])
    } else if (match[10] !== undefined) {
      const offset = push(match[10])
      entities.push({ type: 'bold', offset, length: match[10].length }, { type: 'italic', offset, length: match[10].length })
    } else if (match[11] !== undefined || match[12] !== undefined) {
      const value = match[11] ?? match[12]!
      const offset = push(value)
      entities.push({ type: 'bold', offset, length: value.length })
      if (match[12] !== undefined) entities.push({ type: 'underline', offset, length: value.length })
    } else if (match[13] !== undefined || match[14] !== undefined) {
      const value = match[13] ?? match[14]!
      const offset = push(value)
      entities.push({ type: 'italic', offset, length: value.length })
    } else if (match[15] !== undefined) {
      const offset = push(match[15])
      entities.push({ type: 'strikethrough', offset, length: match[15].length })
    } else if (match[16] !== undefined) {
      const value = match[16].trim()
      const offset = push(value)
      if (value) entities.push({ type: 'bold', offset, length: value.length })
    }
    cursor = match.index + match[0].length
  }
  push(source.slice(cursor))
  return { text: chunks.join(''), textWithoutImages: noImageChunks.join(''), entities }
}

function qqBodyLine(line: string): { quoted: boolean, text: string } {
  const marker = QQ_BLOCKQUOTE_LINE.exec(line)
  return { quoted: Boolean(marker), text: marker ? line.slice(marker[0].length) : line }
}

function qqTableRow(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return
  const cells = trimmed.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((cell) => cell.trim())
  return cells.length > 1 ? cells : undefined
}

function matchQQTable(lines: readonly string[], start: number, quoted: boolean): { rows: string[][], end: number } | undefined {
  const row = (index: number) => {
    const line = qqBodyLine(lines[index] ?? '')
    return line.quoted === quoted ? qqTableRow(line.text) : undefined
  }
  const header = row(start)
  const delimiter = row(start + 1)
  if (!header || !delimiter || header.length !== delimiter.length || !delimiter.every((c) => /^:?-+:?$/.test(c))) return
  const rows = [header]
  let end = start + 2
  for (; end < lines.length; end++) {
    const next = row(end)
    if (!next) break
    rows.push(next)
  }
  return { rows, end }
}

function qqDisplayWidth(value: string): number {
  let width = 0
  for (const char of value) {
    const code = char.codePointAt(0)!
    width += code >= 0x1100 && (
      code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff)
    ) ? 2 : 1
  }
  return width
}

function renderQQTable(rows: readonly string[][]): { text: string, textWithoutImages: string } {
  const columns = Math.max(...rows.map((row) => row.length))
  const parsed = rows.map((row) => Array.from({ length: columns }, (_, col) => parseQQInline(row[col] ?? '')))
  const format = (pick: (cell: { text: string, textWithoutImages: string }) => string) => {
    const cells = parsed.map((row) => row.map(pick))
    const widths = cells[0]!.map((_, col) => Math.max(...cells.map((row) => qqDisplayWidth(row[col]!))))
    return cells.map((row) => row.map((cell, col) =>
      col + 1 === columns ? cell : cell + ' '.repeat(Math.max(0, widths[col]! - qqDisplayWidth(cell))),
    ).join(' | ')).join('\n')
  }
  return { text: format((c) => c.text), textWithoutImages: format((c) => c.textWithoutImages) }
}

function splitQQMarkdown(content: string): Block[] {
  const blocks: Block[] = []
  const lines = content.split('\n')
  const push = (quoted: boolean, text: string) => {
    const previous = blocks.at(-1)
    if (previous?.kind === 'text' && previous.quoted === quoted) previous.text += `\n${text}`
    else blocks.push({ kind: 'text', quoted, text })
  }
  let fence = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (QQ_FENCE_LINE.test(line)) fence = !fence
    const body = fence ? { quoted: false, text: line } : qqBodyLine(line)
    if (!fence) {
      const table = matchQQTable(lines, index, body.quoted)
      if (table) {
        blocks.push({ kind: 'table', quoted: body.quoted, rows: table.rows })
        index = table.end - 1
        continue
      }
    }
    const bullet = QQ_BULLET_LINE.exec(body.text)
    push(body.quoted, bullet ? `${bullet[1]}• ${body.text.slice(bullet[0].length)}` : body.text)
  }
  return blocks
}
