import { createHash, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  IMMediaInput, IMMediaSource, IMMediaUploadHashes, IMMediaUploadPreparation, IMMediaUploadSink,
} from './platform.js'
import { KeyedQueue, unixNow } from './util/async.js'

const FILE_10M_BYTES = 10 * 1024 * 1024
const MAX_OOO_PARTS = 32
const MAX_OOO_BYTES = 16 * 1024 * 1024

export const UPLOAD_ABANDONED_TTL_MS = 60 * 60 * 1_000

export interface UploadedFile {
  platformSessionId: string
  fileId: string
  source: IMMediaSource
  native?: boolean
  cleanup(): Promise<void>
}

export interface StagedMedia {
  media: IMMediaInput
  upload: UploadedFile
  timestamp: number
  updatedAt: number
}

export interface UploadSweepResult { staged: number, prepared: number, directories: number }
export type UploadKeepPredicate = (platformSessionId: string, fileId: string) => boolean

interface PreparedUpload {
  platformSessionId: string; fileId: string; media: IMMediaInput; sink: IMMediaUploadSink
  hashes: IMMediaUploadHashes; parts: Map<number, Buffer>; bufferedBytes: number; nextPart: number
  receivedBytes: number; md5: Hash; sha1: Hash; file10MMd5: Hash; file10MBytes: number
  updatedAt: number; failed?: unknown
}

export class UploadManager {
  private readonly _staged = new Map<string, StagedMedia>()
  private readonly _prepared = new Map<string, PreparedUpload>()
  private readonly _queue = new KeyedQueue()

  constructor(private readonly _root: string) {}

  async savePart(sessionId: string, fileId: string, part: number, bytes: Uint8Array): Promise<void> {
    if (!Number.isSafeInteger(part) || part < 0) throw new RangeError('file part must be a non-negative integer')
    const key = stageKey(sessionId, fileId)
    const prepared = this._prepared.get(key)
    if (prepared) return this._savePreparedPart(key, prepared, part, bytes)
    if (this._staged.get(key)?.upload.native) return
    const directory = this._dir(sessionId, fileId)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, partName(part)), bytes)
  }

  async open(platformSessionId: string, fileId: string, parts: number): Promise<UploadedFile> {
    if (!Number.isSafeInteger(parts) || parts <= 0) throw new RangeError('file parts must be a positive integer')
    const directory = this._dir(platformSessionId, fileId)
    const available = new Set(await readdir(directory).catch(() => []))
    const expected = Array.from({ length: parts }, (_, i) => partName(i))
    const missing = expected.find((name) => !available.has(name))
    if (missing) throw new Error(`uploaded file part is missing: ${Number(missing)}`)
    const sizes = await Promise.all(expected.map((name) => stat(join(directory, name)).then((s) => s.size)))
    return {
      platformSessionId, fileId,
      source: {
        size: sizes.reduce((a, b) => a + b, 0),
        async *stream(options = {}) {
          for (const name of expected) {
            if (options.signal?.aborted) throw options.signal.reason ?? new Error('upload aborted')
            yield* createReadStream(join(directory, name), { signal: options.signal })
          }
        },
      },
      cleanup: () => rm(directory, { recursive: true, force: true }),
    }
  }

  async remove(sessionId: string, fileId: string): Promise<void> {
    const key = stageKey(sessionId, fileId)
    this._staged.delete(key)
    await this._abortPrepared(key, 'upload removed')
    await rm(this._dir(sessionId, fileId), { recursive: true, force: true })
  }

  stage(staged: StagedMedia): void {
    this._staged.set(stageKey(staged.upload.platformSessionId, staged.upload.fileId), staged)
  }

  stagePrepared(platformSessionId: string, fileId: string, media: IMMediaInput): StagedMedia {
    const upload: UploadedFile = { platformSessionId, fileId, source: media.source, native: true, cleanup: async () => {} }
    const staged: StagedMedia = { media, upload, timestamp: unixNow(), updatedAt: Date.now() }
    this.stage(staged)
    return staged
  }

  async prepare(
    platformSessionId: string,
    fileId: string,
    hashes: IMMediaUploadHashes,
    preparation: IMMediaUploadPreparation,
  ): Promise<'ready' | 'stream'> {
    const key = stageKey(platformSessionId, fileId)
    await this._abortPrepared(key, 'upload preparation replaced')
    this._staged.delete(key)
    await rm(this._dir(platformSessionId, fileId), { recursive: true, force: true })
    if (!preparation.sink) {
      this.stagePrepared(platformSessionId, fileId, preparation.media)
      return 'ready'
    }
    if (preparation.media.source.size !== undefined && preparation.media.source.size !== hashes.size) {
      await preparation.sink.abort(new Error('prepared upload source size mismatch'))
      throw new Error('prepared upload source size mismatch')
    }
    this._prepared.set(key, {
      platformSessionId, fileId, media: preparation.media, sink: preparation.sink, hashes,
      parts: new Map(), bufferedBytes: 0, nextPart: 0, receivedBytes: 0,
      md5: createHash('md5'), sha1: createHash('sha1'), file10MMd5: createHash('md5'), file10MBytes: 0,
      updatedAt: Date.now(),
    })
    return 'stream'
  }

  getStaged(sessionId: string, fileId: string): StagedMedia | undefined {
    return this._staged.get(stageKey(sessionId, fileId))
  }

  async complete(upload: UploadedFile): Promise<void> {
    const key = stageKey(upload.platformSessionId, upload.fileId)
    if (this._staged.get(key)?.upload === upload) this._staged.delete(key)
    await upload.cleanup()
  }

  async sweep(maxIdleMs: number, now = Date.now(), options: { keep?: UploadKeepPredicate } = {}): Promise<UploadSweepResult> {
    if (!Number.isFinite(maxIdleMs) || maxIdleMs < 0) throw new RangeError('maxIdleMs must be a non-negative finite number')
    const cutoff = now - maxIdleMs
    const keep = options.keep
    let staged = 0
    let prepared = 0
    let directories = 0
    for (const [key, entry] of [...this._staged]) {
      if (entry.updatedAt >= cutoff || keep?.(entry.upload.platformSessionId, entry.upload.fileId)) continue
      this._staged.delete(key)
      staged++
    }
    for (const [key, entry] of [...this._prepared]) {
      if (entry.updatedAt >= cutoff || keep?.(entry.platformSessionId, entry.fileId)) continue
      this._prepared.delete(key)
      try { await entry.sink.abort(new Error('upload abandoned')) } catch {}
      prepared++
    }
    const live = new Set([...this._staged.keys(), ...this._prepared.keys()].map((key) => {
      const sep = key.indexOf('\u0000')
      return this._dir(key.slice(0, sep), key.slice(sep + 1))
    }))
    for (const sessionDir of await readdir(this._root).catch(() => [] as string[])) {
      for (const fileDir of await readdir(join(this._root, sessionDir)).catch(() => [] as string[])) {
        const directory = join(this._root, sessionDir, fileDir)
        if (live.has(directory)) continue
        const info = await stat(directory).catch(() => undefined)
        if (!info || info.mtimeMs >= cutoff) continue
        await rm(directory, { recursive: true, force: true })
        directories++
      }
    }
    return { staged, prepared, directories }
  }

  private _savePreparedPart(key: string, prepared: PreparedUpload, part: number, bytes: Uint8Array): Promise<void> {
    prepared.updatedAt = Date.now()
    return this._queue.run(key, async () => {
      if (prepared.failed) throw prepared.failed
      try {
        if (part < prepared.nextPart) return
        const value = Buffer.from(bytes)
        const dup = prepared.parts.get(part)
        if (dup) {
          if (!dup.equals(value)) throw new Error(`uploaded file part changed during retry: ${part}`)
          return
        }
        if (part !== prepared.nextPart && (prepared.parts.size >= MAX_OOO_PARTS || prepared.bufferedBytes + value.length > MAX_OOO_BYTES)) {
          throw new Error('prepared upload out-of-order window exceeded')
        }
        prepared.parts.set(part, value)
        prepared.bufferedBytes += value.length
        await this._drainPrepared(key, prepared)
      } catch (error) {
        if (!prepared.failed) {
          prepared.failed = error
          if (this._prepared.get(key) === prepared) this._prepared.delete(key)
          await prepared.sink.abort(error)
        }
        throw error
      }
    })
  }

  private async _drainPrepared(key: string, p: PreparedUpload): Promise<void> {
    for (let chunk = p.parts.get(p.nextPart); chunk; chunk = p.parts.get(p.nextPart)) {
      if (p.receivedBytes + chunk.length > p.hashes.size) throw new Error(`upload exceeded declared size ${p.hashes.size}`)
      p.parts.delete(p.nextPart++)
      p.bufferedBytes -= chunk.length
      p.receivedBytes += chunk.length
      p.md5.update(chunk)
      p.sha1.update(chunk)
      if (p.file10MBytes < FILE_10M_BYTES) {
        const len = Math.min(FILE_10M_BYTES - p.file10MBytes, chunk.length)
        p.file10MMd5.update(chunk.subarray(0, len))
        p.file10MBytes += len
      }
      await p.sink.write(chunk)
      if (p.receivedBytes !== p.hashes.size) continue
      for (const name of ['md5', 'sha1', 'file10MMd5'] as const) {
        if (p[name].digest('hex') !== p.hashes[name].toLowerCase()) throw new Error(`prepared upload ${name} mismatch`)
      }
      await p.sink.complete()
      if (this._prepared.get(key) === p) this._prepared.delete(key)
      this.stagePrepared(p.platformSessionId, p.fileId, p.media)
      return
    }
  }

  private async _abortPrepared(key: string, reason: string): Promise<void> {
    const previous = this._prepared.get(key)
    if (!previous) return
    this._prepared.delete(key)
    await previous.sink.abort(new Error(reason))
  }

  private _dir(sessionId: string, fileId: string): string {
    return join(this._root, digest(sessionId), digest(fileId))
  }
}

const stageKey = (sessionId: string, fileId: string): string => `${sessionId}\u0000${fileId}`
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const partName = (part: number): string => String(part).padStart(10, '0')
