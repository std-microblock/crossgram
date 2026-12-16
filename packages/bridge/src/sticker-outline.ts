const COMPACT_PATH_CHARACTERS
  = 'AACAAAAHAAALMAAAQASTAVAAAZaacaaaahaaalmaaaqastava.az0123456789-,'

// Telegram Desktop 的 `Images::PathFromInlineBytes` 仅支持 M/L/H/V/C/S/Z 指令，遇到其余 SVG 指令会丢弃整个路径。
const CUBIC_CORNER_RATIO = 0.5522847498307936

interface Point {
  x: number
  y: number
}

export type TelegramStickerPathCommand =
  | { _: 'move', x: number, y: number }
  | { _: 'line', x: number, y: number }
  | { _: 'cubic', x1: number, y1: number, x2: number, y2: number, x: number, y: number }
  | { _: 'close', x: number, y: number }

/** 生成圆角矩形的紧凑 SVG 路径，用作未缓存贴纸加载时的微光占位轮廓。 */
export function telegramStickerPlaceholder(width: number, height: number): Uint8Array {
  const w = positiveDimension(width)
  const h = positiveDimension(height)
  const radius = Math.max(1, Math.round(Math.min(w, h) * 0.12))
  const control = Math.round(radius * CUBIC_CORNER_RATIO)
  return compactPath([
    `${radius},0`,
    `H${w - radius}`,
    `C${w - radius + control},0,${w},${radius - control},${w},${radius}`,
    `V${h - radius}`,
    `C${w},${h - radius + control},${w - radius + control},${h},${w - radius},${h}`,
    `H${radius}`,
    `C${radius - control},${h},0,${h - radius + control},0,${h - radius}`,
    `V${radius}`,
    `C0,${radius - control},${radius - control},0,${radius},0`,
  ].join(''))
}

/**
 * 按客户端解析规则解码紧凑贴纸路径字节（自动补 `M` 与末尾 `z`）。
 * 遇到未知指令、非法数值、未闭合子路径或无绘制线段时返回 `undefined`，由调用方回退到占位轮廓。
 */
export function decodeTelegramStickerPath(bytes: Uint8Array): TelegramStickerPathCommand[] | undefined {
  const source = `${expandCompactPath(bytes)}z\0`
  const commands: TelegramStickerPathCommand[] = []
  let position = 0
  let x = 0
  let y = 0
  let draws = false

  const current = () => source[position] ?? '\0'
  const skipCommas = () => { while (current() === ',') position++ }
  const number = (): number | undefined => {
    skipCommas()
    let sign = 1
    if (current() === '-') {
      sign = -1
      position++
    }
    let digits = 0
    let value = 0
    while (isDigit(current())) {
      value = value * 10 + Number(current())
      position++
      digits++
    }
    if (current() === '.') {
      position++
      let scale = 0.1
      while (isDigit(current())) {
        value += Number(current()) * scale
        scale *= 0.1
        position++
        digits++
      }
    }
    return digits ? sign * value : undefined
  }

  while (current() !== '\0') {
    skipCommas()
    if (current() === '\0') break

    // 连续的 move-to 仅保留最后一对坐标，与客户端解析器行为一致。
    while (current() === 'm' || current() === 'M') {
      const relative = current() === 'm'
      position++
      let next: Point | undefined
      do {
        const nextX = number()
        const nextY = number()
        if (nextX === undefined || nextY === undefined) return undefined
        next = relative ? { x: x + nextX, y: y + nextY } : { x: nextX, y: nextY }
        skipCommas()
      } while (current() !== '\0' && !isAlpha(current()))
      x = next!.x
      y = next!.y
      commands.push({ _: 'move', x, y })
    }
    const start: Point = { x, y }

    let closed = false
    let command = '-'
    let lastControl: Point | undefined
    while (!closed) {
      skipCommas()
      if (current() === '\0') return undefined
      if (isAlpha(current())) {
        command = current()
        position++
      }
      switch (command) {
        case 'l':
        case 'L': {
          const nextX = number()
          const nextY = number()
          if (nextX === undefined || nextY === undefined) return undefined
          x = command === 'l' ? x + nextX : nextX
          y = command === 'l' ? y + nextY : nextY
          commands.push({ _: 'line', x, y })
          draws = true
          lastControl = undefined
          break
        }
        case 'h':
        case 'H': {
          const nextX = number()
          if (nextX === undefined) return undefined
          x = command === 'h' ? x + nextX : nextX
          commands.push({ _: 'line', x, y })
          draws = true
          lastControl = undefined
          break
        }
        case 'v':
        case 'V': {
          const nextY = number()
          if (nextY === undefined) return undefined
          y = command === 'v' ? y + nextY : nextY
          commands.push({ _: 'line', x, y })
          draws = true
          lastControl = undefined
          break
        }
        case 'c':
        case 'C':
        case 's':
        case 'S': {
          const relative = command === 'c' || command === 's'
          const smooth = command === 's' || command === 'S'
          const values = smooth
            ? [number(), number(), number(), number()]
            : [number(), number(), number(), number(), number(), number()]
          if (values.some((value) => value === undefined)) return undefined
          const x1 = smooth ? (lastControl ? 2 * x - lastControl.x : x) : (relative ? x : 0) + values[0]!
          const y1 = smooth ? (lastControl ? 2 * y - lastControl.y : y) : (relative ? y : 0) + values[1]!
          const x2 = (relative ? x : 0) + values[smooth ? 0 : 2]!
          const y2 = (relative ? y : 0) + values[smooth ? 1 : 3]!
          const endX = (relative ? x : 0) + values[smooth ? 2 : 4]!
          const endY = (relative ? y : 0) + values[smooth ? 3 : 5]!
          commands.push({ _: 'cubic', x1, y1, x2, y2, x: endX, y: endY })
          x = endX
          y = endY
          draws = true
          lastControl = { x: x2, y: y2 }
          break
        }
        case 'm':
        case 'M':
        case 'z':
        case 'Z': {
          // 遇到新的 move-to 时回退一字节，交给外层循环按新子路径处理；仅 `z`/`Z` 闭合当前子路径。
          if (command === 'z' || command === 'Z') {
            commands.push({ _: 'close', x: start.x, y: start.y })
            x = start.x
            y = start.y
          } else {
            position--
          }
          closed = true
          break
        }
        default:
          return undefined
      }
    }
  }

  return draws ? commands : undefined
}

function expandCompactPath(bytes: Uint8Array): string {
  let path = 'M'
  for (const byte of bytes) {
    if (byte >= 128 + 64) {
      path += COMPACT_PATH_CHARACTERS.charAt(byte - 128 - 64)
    } else {
      if (byte >= 128) path += ','
      else if (byte >= 64) path += '-'
      path += String(byte & 63)
    }
  }
  return path
}

function compactPath(path: string): Uint8Array {
  const output = new Uint8Array(path.length)
  for (let index = 0; index < path.length; index++) {
    const compact = COMPACT_PATH_CHARACTERS.lastIndexOf(path[index]!)
    if (compact < 0) throw new Error(`Telegram sticker path contains an unsupported character: ${path[index]}`)
    output[index] = 192 + compact
  }
  return output
}

function isAlpha(char: string): boolean {
  const lower = char.toLowerCase()
  return lower >= 'a' && lower <= 'z'
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9'
}

function positiveDimension(value: number): number {
  return Math.max(1, Math.min(0x7fffffff, Math.round(Number.isFinite(value) ? value : 1)))
}
