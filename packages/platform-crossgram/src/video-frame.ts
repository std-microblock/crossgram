import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { concatBytes, isHttpUrl, type IMMediaSource } from '@mtproto-relay/bridge'

export interface RemoteVideoFrame {
  bytes: Uint8Array
  duration?: number
}

export type RemoteVideoFrameExtractor = (url: string, signal?: AbortSignal) => Promise<RemoteVideoFrame>

export interface GeneratedVideoThumbnail {
  bytes: Uint8Array
  width: number
  height: number
}

export type VideoThumbnailGenerator = (
  source: IMMediaSource,
  signal?: AbortSignal,
) => Promise<GeneratedVideoThumbnail | undefined>

const VIDEO_THUMBNAIL_WIDTH = 320
const VIDEO_THUMBNAIL_HEIGHT = 180
const MAX_FRAME_BYTES = 32 * 1024 * 1024
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024

/** 通过 HTTP Range 从视频 URL 抽取首帧 JPEG（保留旋转后分辨率）及容器时长。 */
export async function extractRemoteVideoFrame(
  url: string,
  signal?: AbortSignal,
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
): Promise<RemoteVideoFrame> {
  if (!isHttpUrl(url)) throw new Error('remote video frame source must be an HTTP(S) URL')
  const { bytes, stderr } = await runFfmpeg(ffmpegPath, [
    '-hide_banner', '-nostdin', '-loglevel', 'info',
    '-protocol_whitelist', 'http,https,tcp,tls',
    '-rw_timeout', '15000000',
    '-i', url,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-frames:v', '1', '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { maxBytes: MAX_FRAME_BYTES, maxStderrChars: 32_768, timeoutMs: 30_000, label: 'video frame', sizeLabel: 'extracted video frame is too large', signal })
  return { bytes, duration: parseFfmpegDuration(stderr) }
}

/** 从本地上传视频流抽取首帧并 letterbox 为 320×180 JPEG。 */
export async function extractVideoThumbnail(
  source: IMMediaSource,
  signal?: AbortSignal,
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
): Promise<GeneratedVideoThumbnail> {
  const { bytes } = await runFfmpeg(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-vf', `scale=${VIDEO_THUMBNAIL_WIDTH}:${VIDEO_THUMBNAIL_HEIGHT}:force_original_aspect_ratio=decrease,pad=${VIDEO_THUMBNAIL_WIDTH}:${VIDEO_THUMBNAIL_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
    '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { maxBytes: MAX_THUMBNAIL_BYTES, maxStderrChars: 16_384, timeoutMs: 15_000, label: 'video thumbnail', sizeLabel: 'generated video thumbnail is too large', input: source, signal })
  return { bytes, width: VIDEO_THUMBNAIL_WIDTH, height: VIDEO_THUMBNAIL_HEIGHT }
}

export function parseFfmpegDuration(stderr: string): number | undefined {
  const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr)
  if (!match) return
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

async function runFfmpeg(
  ffmpegPath: string,
  args: string[],
  opts: {
    maxBytes: number
    maxStderrChars: number
    timeoutMs: number
    label: string
    sizeLabel: string
    input?: IMMediaSource
    signal?: AbortSignal
  },
): Promise<{ bytes: Uint8Array, stderr: string }> {
  const { signal, label } = opts
  if (signal?.aborted) throw signal.reason ?? new Error(`${label} extraction aborted`)
  const child = spawn(ffmpegPath, args, {
    stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => {
    if (stderr.length < opts.maxStderrChars) stderr += chunk.slice(0, opts.maxStderrChars - stderr.length)
  })
  const cancelled = Promise.withResolvers<never>()
  const cancel = (reason: unknown) => {
    child.kill()
    cancelled.reject(reason)
  }
  const timeout = setTimeout(() => cancel(new Error(`${label} extraction timed out`)), opts.timeoutMs)
  timeout.unref()
  const onAbort = () => cancel(signal?.reason ?? new Error(`${label} extraction aborted`))
  signal?.addEventListener('abort', onAbort, { once: true })

  const output = collectCapped(child.stdout!, opts.maxBytes, opts.sizeLabel)
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const completed = Promise.all([output, exit])
  completed.catch(() => {})
  let feed: Promise<void> | undefined
  if (opts.input && child.stdin) {
    child.stdin.on('error', () => {})
    feed = feedInput(child.stdin, opts.input, signal)
    feed.catch(() => {})
  }
  try {
    const [bytes, code] = await Promise.race([completed, cancelled.promise])
    if (feed) await Promise.race([feed, cancelled.promise])
    if (code !== 0 || !bytes.length) {
      const detail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ')
      throw new Error(`ffmpeg ${label} extraction failed (${code ?? 'spawn'}): ${detail}`)
    }
    return { bytes, stderr }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

async function collectCapped(source: AsyncIterable<Uint8Array>, maxBytes: number, errorMessage: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of source) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error(errorMessage)
    chunks.push(chunk.slice())
  }
  return concatBytes(chunks, size)
}

async function feedInput(target: Writable, source: IMMediaSource, signal?: AbortSignal): Promise<void> {
  try {
    for await (const chunk of source.stream({ signal })) {
      if (signal?.aborted || !target.writable) break
      if (!target.write(chunk)) await once(target, 'drain', { signal })
    }
    if (target.writable) target.end()
  } catch (error) {
    target.destroy()
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED' && code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  }
}
