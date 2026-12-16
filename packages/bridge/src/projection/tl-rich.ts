import Long from 'long'
import type { tl } from '@mtcute/core'
import type { IMMediaRow } from '../models.js'
import {
  isArticleMessage,
  type IMConversation, type IMMediaInput, type IMProjectableMessage,
  type IMReactionDefinition, type IMTextEntity,
} from '../platform.js'
import { decodeHtmlEntities } from '../util/net.js'
import { makeTlPhoto, resolveCardThumbnail, type CardThumbnailFactory } from './tl-media.js'

/**
 * 将 Telegram 富文本消息（`inputRichMessage`、`inputRichMessageMarkdown`、`inputRichMessageHTML`）
 * 转换为按文章顺序排列的文本与媒体分段，并负责将平台图文/Markdown 消息投影为 Telegram `richMessage`。
 */

export interface RichMediaReference {
  kind: 'photo' | 'document'
  id: Long
  input?: tl.TypeInputPhoto | tl.TypeInputDocument
  caption?: RichTextContent
}

export interface ResolvedRichMedia {
  media: IMMediaInput
  /** 保存草稿等需要落库文章结构时保留的原始对象。 */
  rawPhoto?: tl.RawPhoto
  rawDocument?: tl.RawDocument
}

export type RichMediaResolver = (
  reference: RichMediaReference,
) => Promise<ResolvedRichMedia | undefined>

export interface RichMessageConversion {
  parts: RichMessagePart[]
  /** 落库保留的块列表；媒体块仅在解析出原始对象时保留，确保与 `photos`/`documents` 一致。 */
  blocks: tl.TypePageBlock[]
  photos: tl.RawPhoto[]
  documents: tl.RawDocument[]
  text: string
}

export type RichMessagePart =
  | { type: 'text', text: string, entities: tl.TypeMessageEntity[] }
  | { type: 'media', media: IMMediaInput }

export interface RichTextContent {
  text: string
  entities: tl.TypeMessageEntity[]
}

export interface TlArticleProjectionOptions {
  userId?: (platformUserId: string) => number
  customEmojiId?: (definition: IMReactionDefinition) => number | undefined
  conversationLink?: (conversation: IMConversation) => string | undefined
}

interface DeclaredMedia {
  kind: 'photo' | 'document'
  input?: tl.TypeInputPhoto | tl.TypeInputDocument
  /** Markdown/HTML 请求中正文引用的文件 key。 */
  key?: string
}

interface TextSpan {
  offset: number
  length: number
}

const emptyCaption = (): tl.RawPageCaption => ({
  _: 'pageCaption', text: { _: 'textEmpty' }, credit: { _: 'textEmpty' },
})

const makePlaceholderBlock = (kind: 'photo' | 'document', id: string): tl.TypePageBlock => (
  kind === 'photo'
    ? { _: 'pageBlockPhoto', photoId: Long.fromString(id), caption: emptyCaption() }
    : { _: 'pageBlockDocument', documentId: Long.fromString(id), caption: emptyCaption() }
)

function mediaBlockLongId(block: tl.TypePageBlock): Long | undefined {
  if (block._ === 'pageBlockPhoto') return block.photoId
  if (block._ === 'pageBlockVideo') return block.videoId
  if (block._ === 'pageBlockAudio') return block.audioId
  if (block._ === 'pageBlockDocument') return block.documentId
  return undefined
}

export function mediaBlockId(block: tl.TypePageBlock): string | undefined {
  return mediaBlockLongId(block)?.toString()
}

/** 将富文本请求解析为可转发的消息内容；无有效内容时返回 `undefined`。 */
export async function convertRichMessage(
  input: tl.TypeInputRichMessage,
  resolve: RichMediaResolver,
): Promise<RichMessageConversion | undefined> {
  const declared = declaredRichMedia(input)
  const blocks = normalizeRichBlocks(input, declared)
  const parts: RichMessagePart[] = []
  const photos: tl.RawPhoto[] = []
  const documents: tl.RawDocument[] = []
  const keptBlocks: tl.TypePageBlock[] = []
  let pending: RichTextContent[] = []

  const flush = () => {
    if (!pending.length) return
    const merged = joinRichText(pending)
    pending = []
    if (merged.text.trim()) parts.push({ type: 'text', text: merged.text, entities: merged.entities })
  }

  for (const block of blocks) {
    const reference = mediaReference(block, declared)
    if (!reference) {
      const content = blockText(block)
      if (content?.text.trim()) pending.push(content)
      keptBlocks.push(block)
      continue
    }
    const resolved = await resolve(reference)
    if (!resolved) {
      // 草稿引用的上传文件可能已被清理；丢弃无法解析的媒体但保留图注文本。
      if (reference.caption?.text.trim()) pending.push(reference.caption)
      continue
    }
    flush()
    parts.push({ type: 'media', media: resolved.media })
    if (resolved.rawPhoto) {
      photos.push(resolved.rawPhoto)
      keptBlocks.push(copyMediaBlock(block, resolved.rawPhoto.id))
    } else if (resolved.rawDocument) {
      documents.push(resolved.rawDocument)
      keptBlocks.push(copyMediaBlock(block, resolved.rawDocument.id))
    } else {
      keptBlocks.push(block)
    }
    if (reference.caption?.text.trim()) pending.push(reference.caption)
  }
  flush()

  if (!parts.length) return
  return {
    parts,
    blocks: keptBlocks,
    photos,
    documents,
    text: parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n\n'),
  }
}

function declaredRichMedia(input: tl.TypeInputRichMessage): Map<string, DeclaredMedia> {
  const declared = new Map<string, DeclaredMedia>()
  if (input._ === 'inputRichMessage') {
    for (const photo of input.photos ?? []) {
      if (photo._ === 'inputPhoto') declared.set(photo.id.toString(), { kind: 'photo', input: photo })
    }
    for (const doc of input.documents ?? []) {
      if (doc._ === 'inputDocument') declared.set(doc.id.toString(), { kind: 'document', input: doc })
    }
    return declared
  }
  // Markdown/HTML 正文按字符串 key 引用文件，而 PageBlock 只能引用数字 ID；先分配负数占位 ID，解析后再替换。
  for (const [index, file] of (input.files ?? []).entries()) {
    declared.set(String(-(index + 1)), file._ === 'inputRichFilePhoto'
      ? { kind: 'photo', input: file.photo, key: file.id }
      : { kind: 'document', input: file.document, key: file.id })
  }
  return declared
}

function normalizeRichBlocks(
  input: tl.TypeInputRichMessage,
  declared: Map<string, DeclaredMedia>,
): tl.TypePageBlock[] {
  if (input._ === 'inputRichMessage') return input.blocks
  const placed = new Set<string>()
  const image = (target: string): tl.TypePageBlock | undefined => {
    const id = declaredImageId(declared, target)
    if (!id) return undefined
    placed.add(id)
    return makePlaceholderBlock(declared.get(id)!.kind, id)
  }
  const blocks = input._ === 'inputRichMessageMarkdown'
    ? markdownBlocks(input.markdown, image)
    : htmlBlocks(input.html, image)
  // 正文中未内联引用的附件统一追加在末尾，防止丢失。
  for (const [id, media] of declared) {
    if (!placed.has(id)) blocks.push(makePlaceholderBlock(media.kind, id))
  }
  return blocks
}

function declaredImageId(declared: Map<string, DeclaredMedia>, target: string): string | undefined {
  const tail = /(?:^|[/?#&]|id=)([^/?#&]+)$/u.exec(target)?.[1]
  for (const [id, media] of declared) {
    const key = media.key ?? id
    if (key === target || (tail !== undefined && key === tail)) return id
  }
  return undefined
}

function mediaReference(
  block: tl.TypePageBlock,
  declared: Map<string, DeclaredMedia>,
): RichMediaReference | undefined {
  const id = mediaBlockLongId(block)
  if (!id) return undefined
  const entry = declared.get(id.toString())
  const caption = 'caption' in block && block.caption?._ === 'pageCaption'
    ? richTextContent(block.caption.text)
    : undefined
  return {
    kind: block._ === 'pageBlockPhoto' ? 'photo' : 'document',
    id,
    ...(entry?.input ? { input: entry.input } : {}),
    caption,
  }
}

function copyMediaBlock(block: tl.TypePageBlock, id: Long): tl.TypePageBlock {
  if (block._ === 'pageBlockPhoto') return { ...block, photoId: id }
  if (block._ === 'pageBlockVideo') return { ...block, videoId: id }
  if (block._ === 'pageBlockAudio') return { ...block, audioId: id }
  if (block._ === 'pageBlockDocument') return { ...block, documentId: id }
  return { _: 'pageBlockDocument', documentId: id, caption: emptyCaption() }
}

function joinRichText(paragraphs: readonly RichTextContent[]): RichTextContent {
  let text = ''
  const entities: tl.TypeMessageEntity[] = []
  for (const paragraph of paragraphs) {
    const offset = text.length ? text.length + 2 : 0
    if (text.length) text += '\n\n'
    text += paragraph.text
    for (const entity of paragraph.entities) {
      entities.push({ ...entity, offset: entity.offset + offset } as tl.TypeMessageEntity)
    }
  }
  return { text, entities }
}

function blockText(block: tl.TypePageBlock): RichTextContent | undefined {
  switch (block._) {
    case 'pageBlockTitle':
    case 'pageBlockHeader':
    case 'pageBlockSubheader':
    case 'pageBlockKicker':
    case 'pageBlockHeading1':
    case 'pageBlockHeading2':
    case 'pageBlockHeading3':
    case 'pageBlockHeading4':
    case 'pageBlockHeading5':
    case 'pageBlockHeading6': {
      const content = richTextContent(block.text)
      return content ? boldRichText(content) : undefined
    }
    case 'pageBlockSubtitle':
    case 'pageBlockParagraph':
    case 'pageBlockThinking':
    case 'pageBlockFooter':
    case 'pageBlockPreformatted':
      return richTextContent(block.text)
    case 'pageBlockAuthorDate':
      return richTextContent(block.author)
    case 'pageBlockTable':
      return {
        text: block.rows.map((row) => row.cells
          .map((cell) => cell.text ? richTextContent(cell.text)?.text ?? '' : '')
          .join(' | ')).join('\n'),
        entities: [],
      }
    case 'pageBlockMath':
      return { text: block.source, entities: [] }
    case 'pageBlockBlockquote':
    case 'pageBlockPullquote':
      return joinRichText([richTextContent(block.text), richTextContent(block.caption)].filter(
        (item): item is RichTextContent => Boolean(item?.text.trim()),
      ))
    case 'pageBlockBlockquoteBlocks':
    case 'pageBlockDetails': {
      const head = block._ === 'pageBlockDetails' ? richTextContent(block.title) : undefined
      return joinRichText([
        ...(head ? [head] : []),
        ...block.blocks.map(blockText).filter((item): item is RichTextContent => Boolean(item)),
      ])
    }
    case 'pageBlockList':
      return { text: block.items.map(listItemText).join('\n'), entities: [] }
    case 'pageBlockOrderedList':
      return {
        text: block.items.map((item, index) => `${
          item._ === 'pageListOrderedItemText' && item.num ? `${item.num}.` : `${index + 1}.`
        } ${listItemText(item)}`).join('\n'),
        entities: [],
      }
    case 'pageBlockRelatedArticles':
      return { text: block.articles.map((article) => article.url).filter(Boolean).join('\n'), entities: [] }
    case 'pageBlockCover':
      return blockText(block.cover)
    case 'pageBlockCollage':
    case 'pageBlockSlideshow': {
      const caption = richTextContent(block.caption?.text)
      return joinRichText([
        ...block.items.map(blockText).filter((item): item is RichTextContent => Boolean(item)),
        ...(caption?.text.trim() ? [caption] : []),
      ])
    }
    case 'pageBlockEmbedPost':
      return joinRichText([
        { text: block.author, entities: [] },
        ...block.blocks.map(blockText).filter((item): item is RichTextContent => Boolean(item)),
      ])
    case 'pageBlockEmbed': {
      const caption = richTextContent(block.caption?.text)
      if (caption?.text.trim()) return caption
      return block.url ? { text: block.url, entities: [] } : undefined
    }
    default:
      return undefined
  }
}

function listItemText(item: tl.TypePageListItem | tl.TypePageListOrderedItem): string {
  if (item._ === 'pageListItemText' || item._ === 'pageListOrderedItemText') {
    return richTextContent(item.text)?.text ?? ''
  }
  return item.blocks.map((block) => blockText(block)?.text ?? '').filter(Boolean).join(' ')
}

function boldRichText(content: RichTextContent): RichTextContent {
  if (!content.text.length) return content
  if (content.entities.some((entity) => entity.offset === 0 && entity.length === content.text.length)) return content
  return {
    text: content.text,
    entities: [...content.entities, { _: 'messageEntityBold', offset: 0, length: content.text.length }],
  }
}

const SIMPLE_RICH_ENTITY: Record<
  string,
  'messageEntityBold' | 'messageEntityItalic' | 'messageEntityUnderline' | 'messageEntityStrike' | 'messageEntityCode'
> = {
  textBold: 'messageEntityBold',
  textItalic: 'messageEntityItalic',
  textUnderline: 'messageEntityUnderline',
  textStrike: 'messageEntityStrike',
  textFixed: 'messageEntityCode',
}

export function richTextContent(input: tl.TypeRichText | undefined): RichTextContent | undefined {
  if (!input) return undefined
  const state: { text: string, entities: tl.TypeMessageEntity[] } = { text: '', entities: [] }
  walkRichText(input, state)
  return state
}

function walkRichText(
  input: tl.TypeRichText,
  state: { text: string, entities: tl.TypeMessageEntity[] },
): void {
  const node = input as unknown as Record<string, unknown> & { _: string }
  if (node._ === 'textEmpty') return
  if (node._ === 'textPlain') {
    state.text += String(node.text ?? '')
    return
  }
  const offset = state.text.length
  const wrap = (make: (length: number) => tl.TypeMessageEntity | undefined) => {
    const index = state.entities.length
    if (node.text && typeof node.text === 'object') walkRichText(node.text as tl.TypeRichText, state)
    const length = state.text.length - offset
    const entity = length > 0 ? make(length) : undefined
    if (entity) state.entities.splice(index, 0, entity)
  }
  const simple = SIMPLE_RICH_ENTITY[node._]
  if (simple) return wrap((length) => ({ _: simple, offset, length }))
  if (node._ === 'textUrl') {
    const url = String(node.url ?? '')
    return wrap((length) => url ? { _: 'messageEntityTextUrl', offset, length, url } : undefined)
  }
  if (node._ === 'textMentionName') {
    const userId = Number(node.userId)
    return wrap((length) => Number.isFinite(userId) ? { _: 'messageEntityMentionName', offset, length, userId } : undefined)
  }
  if (node._ === 'textCustomEmoji') {
    const alt = String(node.alt ?? '')
    state.text += alt
    const documentId = node.documentId as Long | undefined
    if (documentId && alt.length) {
      state.entities.push({ _: 'messageEntityCustomEmoji', offset, length: alt.length, documentId })
    }
    return
  }
  if (node._ === 'textConcat') {
    for (const child of (node.texts as tl.TypeRichText[] | undefined) ?? []) walkRichText(child, state)
    return
  }
  if (node._ === 'textMath') {
    const source = String(node.source ?? '')
    if (source) state.text += `$${source}$`
    return
  }
  // 其余构造器仅提取纯文本。
  if (typeof node.text === 'string') state.text += node.text
  else if (node.text && typeof node.text === 'object') walkRichText(node.text as tl.TypeRichText, state)
  else if (node.source !== undefined) state.text += String(node.source)
}

function validSpans<E extends TextSpan>(text: string, entities?: readonly E[]): E[] {
  return (entities ?? []).filter((entity) => Number.isInteger(entity.offset)
    && Number.isInteger(entity.length) && entity.offset >= 0 && entity.length > 0
    && entity.offset + entity.length <= text.length)
}

function buildRichText<E extends TextSpan>(
  text: string,
  entities: readonly E[] | undefined,
  wrap: (segment: tl.TypeRichText, entity: E, plain: string) => tl.TypeRichText,
  start = 0,
  end = text.length,
): tl.TypeRichText {
  const valid = validSpans(text, entities).filter((entity) => entity.offset < end && entity.offset + entity.length > start)
  if (!valid.length) return { _: 'textPlain', text: text.slice(start, end) }
  const boundaries = [...new Set([
    start, end,
    ...valid.flatMap((entity) => [Math.max(start, entity.offset), Math.min(end, entity.offset + entity.length)]),
  ])].sort((left, right) => left - right)
  const segments: tl.TypeRichText[] = []
  for (let index = 0; index + 1 < boundaries.length; index++) {
    const segStart = boundaries[index]!
    const segEnd = boundaries[index + 1]!
    if (segStart === segEnd) continue
    const plain = text.slice(segStart, segEnd)
    let segment: tl.TypeRichText = { _: 'textPlain', text: plain }
    for (const entity of valid
      .filter((item) => item.offset <= segStart && item.offset + item.length >= segEnd)
      .sort((left, right) => right.offset - left.offset || left.length - right.length)) {
      segment = wrap(segment, entity, plain)
    }
    segments.push(segment)
  }
  if (!segments.length) return { _: 'textPlain', text: '' }
  return segments.length === 1 ? segments[0]! : { _: 'textConcat', texts: segments }
}

const TL_WRAP_MAP: Partial<Record<tl.TypeMessageEntity['_'], 'textBold' | 'textItalic' | 'textUnderline' | 'textStrike' | 'textFixed'>> = {
  messageEntityBold: 'textBold',
  messageEntityItalic: 'textItalic',
  messageEntityUnderline: 'textUnderline',
  messageEntityStrike: 'textStrike',
  messageEntityCode: 'textFixed',
  messageEntityPre: 'textFixed',
}

function wrapTlEntity(text: tl.TypeRichText, entity: tl.TypeMessageEntity, plain: string): tl.TypeRichText {
  const mapped = TL_WRAP_MAP[entity._]
  if (mapped) return { _: mapped, text }
  if (entity._ === 'messageEntityTextUrl') return { _: 'textUrl', text, url: entity.url, webpageId: Long.ZERO }
  if (entity._ === 'messageEntityUrl') return { _: 'textUrl', text, url: plain, webpageId: Long.ZERO }
  if (entity._ === 'messageEntityMentionName') return { _: 'textMentionName', text, userId: entity.userId }
  if (entity._ === 'messageEntityCustomEmoji') {
    return { _: 'textCustomEmoji', documentId: entity.documentId, alt: plain }
  }
  return text
}

const IM_WRAP_MAP: Partial<Record<IMTextEntity['type'], 'textBold' | 'textItalic' | 'textUnderline' | 'textStrike' | 'textFixed'>> = {
  bold: 'textBold',
  italic: 'textItalic',
  underline: 'textUnderline',
  strikethrough: 'textStrike',
  code: 'textFixed',
  pre: 'textFixed',
}

export function makeTlRichText(
  text: string,
  entities: readonly IMTextEntity[] | undefined,
  start = 0,
  end = text.length,
  options: TlArticleProjectionOptions = {},
): tl.TypeRichText {
  const inline = entities?.filter((entity) => entity.type !== 'blockquote')
  return buildRichText(text, inline, (segment, entity, plain) => {
    const mapped = IM_WRAP_MAP[entity.type]
    if (mapped) return { _: mapped, text: segment }
    if (entity.type === 'text-link') return { _: 'textUrl', text: segment, url: entity.url, webpageId: Long.ZERO }
    if (entity.type === 'mention' && options.userId) {
      return { _: 'textMentionName', text: segment, userId: options.userId(entity.userId) }
    }
    if (entity.type === 'custom-emoji' && entity.definition.presentation.type === 'custom') {
      const id = options.customEmojiId?.(entity.definition)
      if (id !== undefined) return { _: 'textCustomEmoji', documentId: Long.fromNumber(id), alt: plain }
    }
    if (entity.type === 'conversation-link') {
      const url = options.conversationLink?.(entity.conversation)
      if (url) return { _: 'textUrl', text: segment, url, webpageId: Long.ZERO }
    }
    return segment
  }, start, end)
}

export function richTextToTl(content: RichTextContent): tl.TypeRichText {
  return buildRichText(content.text, content.entities, wrapTlEntity)
}

/** 将平台 Markdown 正文投影为 Telegram `richMessage`（无内容或转换失败时返回 `undefined` 以回退到普通文本）。 */
export function makeTlMarkdownArticle(
  source: IMProjectableMessage,
  dcId = 1,
  makeThumbnail?: CardThumbnailFactory,
  onError?: (error: unknown) => void,
): tl.RawRichMessage | undefined {
  const markdown = source.content.richMarkdown
  if (!markdown) return undefined
  return markdownRichMessage(markdown, {
    resolveImage: makeThumbnail
      ? (target, _alt, dimensions) => resolveCardThumbnail(makeThumbnail, target, dcId, dimensions)
      : undefined,
    onError,
  })
}

export function makeTlArticleMedia(
  source: IMProjectableMessage,
  mediaRows: readonly IMMediaRow[],
  dcId = 1,
  options: TlArticleProjectionOptions = {},
): tl.RawRichMessage | undefined {
  if (!isArticleMessage(source)) return
  const photos: tl.RawPhoto[] = []
  const blocks: tl.TypePageBlock[] = []
  for (const [partIndex, part] of source.content.parts.entries()) {
    if (part.type === 'text' && part.text.trim()) {
      const quotes = validSpans(part.text, part.entities).filter((entity) => entity.type === 'blockquote')
      const boundaries = [...new Set([
        0, part.text.length, ...quotes.flatMap((entity) => [entity.offset, entity.offset + entity.length]),
      ])].sort((left, right) => left - right)
      for (let index = 0; index + 1 < boundaries.length; index++) {
        const start = boundaries[index]!
        const end = boundaries[index + 1]!
        if (start === end) continue
        const text = makeTlRichText(part.text, part.entities, start, end, options)
        blocks.push(quotes.some((entity) => entity.offset <= start && entity.offset + entity.length >= end)
          ? { _: 'pageBlockBlockquote', text, caption: { _: 'textEmpty' } }
          : { _: 'pageBlockParagraph', text })
      }
    } else if (part.type === 'media') {
      const media = mediaRows.find((row) => row.partIndex === partIndex && row.platformMediaId === part.media.id)
      if (!media) return
      const photo = makeTlPhoto(media, source.timestamp, dcId)
      photos.push(photo)
      blocks.push({ _: 'pageBlockPhoto', photoId: photo.id, caption: emptyCaption() })
    }
  }
  return { _: 'richMessage', blocks, photos, documents: [] }
}

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu
const MARKDOWN_IMAGE_DIMENSIONS = /(?:^|\s)#(\d+)px\s+#(\d+)px\s*$/u
const MARKDOWN_LINK = /\[([^\]]+)\]\(([^)\s]+)\)/u
const MAX_MARKDOWN_IMAGE_SIDE = 16_384

export interface MarkdownImageDimensions {
  width: number
  height: number
}

export interface MarkdownRichMessageOptions {
  resolveImage?: (
    target: string,
    alt: string,
    dimensions?: MarkdownImageDimensions,
  ) => tl.RawPhoto | undefined
  onError?: (error: unknown) => void
}

function parseMarkdownImageDimensions(alt: string): MarkdownImageDimensions | undefined {
  const match = MARKDOWN_IMAGE_DIMENSIONS.exec(alt)
  if (!match) return undefined
  const width = Number.parseInt(match[1]!, 10)
  const height = Number.parseInt(match[2]!, 10)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width <= 0 || height <= 0
    || width > MAX_MARKDOWN_IMAGE_SIDE || height > MAX_MARKDOWN_IMAGE_SIDE) return undefined
  return { width, height }
}

function markdownTableRow(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return undefined
  const cells = trimmed.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((cell) => cell.trim())
  return cells.length > 1 ? cells : undefined
}

/** 解析从 `start` 行开始的 Markdown 表格（表头 + `--- | ---` 对齐分隔行 + 数据行）。 */
function markdownTable(
  lines: readonly string[],
  start: number,
): { block: tl.RawPageBlockTable, end: number } | undefined {
  const header = markdownTableRow(lines[start] ?? '')
  const delimiter = markdownTableRow(lines[start + 1] ?? '')
  if (!header || !delimiter || header.length !== delimiter.length) return undefined
  if (!delimiter.every((cell) => /^:?-+:?$/.test(cell))) return undefined
  const rows: string[][] = [header]
  let end = start + 2
  while (end < lines.length) {
    const row = markdownTableRow(lines[end] ?? '')
    if (!row) break
    rows.push(row)
    end += 1
  }
  return {
    block: {
      _: 'pageBlockTable',
      bordered: true,
      striped: true,
      title: { _: 'textEmpty' },
      rows: rows.map((row, rowIndex) => ({
        _: 'pageTableRow' as const,
        cells: delimiter.map((alignment, column) => ({
          _: 'pageTableCell' as const,
          header: rowIndex === 0 || undefined,
          alignCenter: (alignment.startsWith(':') && alignment.endsWith(':')) || undefined,
          alignRight: (!alignment.startsWith(':') && alignment.endsWith(':')) || undefined,
          text: richTextToTl(parseInlineMarkdown(row[column] ?? '')),
        })),
      })),
    },
    end,
  }
}

/** 将 Markdown 正文转换为 Telegram `richMessage`（解析失败时上报 `onError` 并返回 `undefined` 以回退到普通文本）。 */
export function markdownRichMessage(
  markdown: string,
  options?: MarkdownRichMessageOptions,
): tl.RawRichMessage | undefined {
  try {
    const photos: tl.RawPhoto[] = []
    const seenPhotos = new Set<string>()
    const resolveImage = options?.resolveImage
    const blocks = markdownBlocks(markdown, resolveImage
      ? (target, alt) => {
          const photo = resolveImage(target, alt, parseMarkdownImageDimensions(alt))
          if (!photo) return undefined
          const key = photo.id.toString()
          if (!seenPhotos.has(key)) {
            seenPhotos.add(key)
            photos.push(photo)
          }
          return { _: 'pageBlockPhoto', photoId: photo.id, caption: emptyCaption() }
        }
      : undefined)
    return blocks.length ? { _: 'richMessage', blocks, photos, documents: [] } : undefined
  } catch (error) {
    options?.onError?.(error)
    return undefined
  }
}

/** 将 Markdown 正文解析为 PageBlock 列表；`image` 回调可将内联图片引用替换为对应的媒体块。 */
export function markdownBlocks(
  markdown: string,
  image?: (target: string, alt: string) => tl.TypePageBlock | undefined,
): tl.TypePageBlock[] {
  const blocks: tl.TypePageBlock[] = []
  let paragraph = ''
  let code: { language: string, lines: string[] } | undefined
  let quote: string[] = []
  const inline = (text: string) => richTextToTl(parseInlineMarkdown(text))
  const flushParagraph = () => {
    const text = paragraph.trim()
    paragraph = ''
    if (text) blocks.push({ _: 'pageBlockParagraph', text: inline(text) })
  }
  const flushQuote = () => {
    if (!quote.length) return
    const text = quote.join('\n').trim()
    quote = []
    if (text) blocks.push({ _: 'pageBlockBlockquote', text: inline(text), caption: { _: 'textEmpty' } })
  }
  const flushCode = () => {
    if (!code) return
    blocks.push({ _: 'pageBlockPreformatted', language: code.language, text: { _: 'textPlain', text: code.lines.join('\n') } })
    code = undefined
  }
  const appendLine = (line: string) => {
    const pieces = line.split(MARKDOWN_IMAGE)
    for (let index = 0; index < pieces.length; index += 3) {
      paragraph += pieces[index] ?? ''
      const alt = pieces[index + 1]
      if (alt === undefined) break
      const target = pieces[index + 2]!
      const block = image?.(target, alt)
      if (!block) {
        paragraph += alt || target
        continue
      }
      flushParagraph()
      blocks.push(block)
    }
  }

  const lines = markdown.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (code) {
      if (line.trimStart().startsWith('```')) flushCode()
      else code.lines.push(line)
      continue
    }
    const fence = /^\s*```(\S*)\s*$/u.exec(line)
    if (fence) {
      flushParagraph()
      flushQuote()
      code = { language: fence[1] ?? '', lines: [] }
      continue
    }
    if (!line.trim()) {
      flushParagraph()
      flushQuote()
      continue
    }
    const table = markdownTable(lines, index)
    if (table) {
      flushParagraph()
      flushQuote()
      blocks.push(table.block)
      index = table.end - 1
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
    if (heading) {
      flushParagraph()
      flushQuote()
      blocks.push({ _: `pageBlockHeading${heading[1]!.length}` as 'pageBlockHeading1', text: inline(heading[2]!.trim()) })
      continue
    }
    const quoted = /^\s*>\s?(.*)$/u.exec(line)
    if (quoted) {
      flushParagraph()
      quote.push(quoted[1]!)
      continue
    }
    const bullet = /^\s*[-*+]\s+(.*)$/u.exec(line)
    const ordered = /^\s*(\d+)[.)]\s+(.*)$/u.exec(line)
    if (bullet || ordered) {
      flushParagraph()
      flushQuote()
      const item = inline((bullet?.[1] ?? ordered?.[2] ?? '').trim())
      const list = blocks.at(-1)
      if (list?._ === 'pageBlockList' && bullet) list.items.push({ _: 'pageListItemText', text: item })
      else if (list?._ === 'pageBlockOrderedList' && ordered) list.items.push({ _: 'pageListOrderedItemText', text: item, num: ordered[1]! })
      else if (bullet) blocks.push({ _: 'pageBlockList', items: [{ _: 'pageListItemText', text: item }] })
      else blocks.push({ _: 'pageBlockOrderedList', items: [{ _: 'pageListOrderedItemText', text: item, num: ordered![1]! }] })
      continue
    }
    if (paragraph) paragraph += '\n'
    appendLine(line)
  }
  flushCode()
  flushParagraph()
  flushQuote()
  return blocks
}

const INLINE_MARKDOWN: Array<{ pattern: RegExp, type: tl.TypeMessageEntity['_'] }> = [
  { pattern: /\*\*([^*]+)\*\*/u, type: 'messageEntityBold' },
  { pattern: /~~([^~]+)~~/u, type: 'messageEntityStrike' },
  { pattern: /__([^_]+)__/u, type: 'messageEntityItalic' },
  { pattern: /`([^`]+)`/u, type: 'messageEntityCode' },
]

export function parseInlineMarkdown(text: string): RichTextContent {
  let content: RichTextContent = { text, entities: [] }
  for (const rule of INLINE_MARKDOWN) {
    for (let match = rule.pattern.exec(content.text); match; match = rule.pattern.exec(content.text)) {
      content = wrapInlineRange(content, match.index, match[0].length, match[1]!, rule.type)
    }
  }
  for (let link = MARKDOWN_LINK.exec(content.text); link; link = MARKDOWN_LINK.exec(content.text)) {
    content = wrapInlineRange(content, link.index, link[0].length, link[1]!, 'messageEntityTextUrl', link[2]!)
  }
  return content
}

function wrapInlineRange(
  content: RichTextContent,
  offset: number,
  fullLength: number,
  inner: string,
  type: tl.TypeMessageEntity['_'],
  url?: string,
): RichTextContent {
  const text = `${content.text.slice(0, offset)}${inner}${content.text.slice(offset + fullLength)}`
  const delta = inner.length - fullLength
  const entities = content.entities.flatMap((entity) => {
    if (entity.offset + entity.length <= offset) return [entity]
    if (entity.offset >= offset + fullLength) {
      return [{ ...entity, offset: entity.offset + delta } as tl.TypeMessageEntity]
    }
    // 跨越标记边界的实体无法安全重算偏移，直接丢弃。
    return []
  })
  const added = (url
    ? { _: type, offset, length: inner.length, url }
    : { _: type, offset, length: inner.length }) as tl.TypeMessageEntity
  return { text, entities: [...entities, added] }
}

/** 将 HTML 正文解析为 PageBlock 列表（仅保留段落、标题、列表、代码块等块级结构）。 */
export function htmlBlocks(
  html: string,
  image?: (target: string) => tl.TypePageBlock | undefined,
): tl.TypePageBlock[] {
  const blocks: tl.TypePageBlock[] = []
  let paragraph = ''
  let code: string[] | undefined
  let heading: number | undefined
  const flush = () => {
    const text = paragraph.replace(/\s+/gu, ' ').trim()
    paragraph = ''
    if (text) {
      blocks.push(heading
        ? { _: `pageBlockHeading${heading}` as 'pageBlockHeading1', text: { _: 'textPlain', text } }
        : { _: 'pageBlockParagraph', text: { _: 'textPlain', text } })
    }
    heading = undefined
  }
  const flushCode = () => {
    if (!code) return
    blocks.push({ _: 'pageBlockPreformatted', language: '', text: { _: 'textPlain', text: code.join('').replace(/^\s+|\s+$/gu, '') } })
    code = undefined
  }

  for (const token of html.split(/(<[^>]*>)/u)) {
    if (!token.startsWith('<')) {
      const text = decodeHtmlEntities(token)
      if (code) code.push(text)
      else paragraph += text
      continue
    }
    const tag = /^<(\/?)\s*([a-zA-Z0-9]+)/u.exec(token)
    if (!tag) continue
    const closing = tag[1] === '/'
    const name = tag[2]!.toLowerCase()
    if (name === 'pre') {
      if (closing) flushCode()
      else { flush(); code = [] }
      continue
    }
    if (code) {
      if (name === 'br') code.push('\n')
      continue
    }
    if (name === 'img') {
      const target = /\bsrc\s*=\s*["']?([^"'\s>]+)/iu.exec(token)?.[1]
      const block = target ? image?.(target) : undefined
      if (block) { flush(); blocks.push(block) }
      continue
    }
    const headingLevel = /^h([1-6])$/u.exec(name)
    if (headingLevel) {
      flush()
      if (!closing) heading = Number(headingLevel[1])
      continue
    }
    if (name === 'br' || name === 'p' || name === 'div' || name === 'li' || name === 'blockquote') flush()
  }
  flushCode()
  flush()
  return blocks
}
