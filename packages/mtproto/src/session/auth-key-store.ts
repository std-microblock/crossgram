import {
  readFileSync, writeFileSync, writeSync, mkdirSync, existsSync, renameSync, openSync, fsyncSync, closeSync,
  ftruncateSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { hex } from '@fuman/utils'

export class AuthKeyStorePublishedError extends Error {
  constructor(readonly cause: unknown, readonly phase: 'post-rename' | 'windows-journal') {
    super('auth key snapshot may have been published before durability failed')
  }
}

export interface StoredAuthKey {
  /** 256 字节 MTProto auth key */
  key: Uint8Array
  /** 临时 PFS key 所绑定的永久 auth_key_id */
  permanentKeyId?: Uint8Array
  /** 临时 key 的过期 Unix 时间戳（秒） */
  expiresAt?: number
  /** 永久 key 最近一次协商的 API layer */
  apiLayer?: number
}

export interface AuthKeyStore {
  get(id: Uint8Array): Promise<StoredAuthKey | undefined> | StoredAuthKey | undefined
  save(id: Uint8Array, record: StoredAuthKey): Promise<void> | void
  /** 在吊销永久 key 前写入持久化 tombstone，防止并发连接或崩溃恢复时重新启用旧 key */
  beginRevocation(id: Uint8Array): Promise<void> | void
  /** 清理被吊销的 key 及其绑定的临时 key，完成后移除 tombstone */
  finishRevocation(id: Uint8Array): Promise<boolean> | boolean
  /** 完成进程重启前未走完的吊销流程 */
  recoverPendingRevocations(): Promise<void> | void
  delete(id: Uint8Array): Promise<boolean> | boolean
}

export class MemoryAuthKeyStore implements AuthKeyStore {
  constructor(
    /** @internal */ readonly keys = new Map<string, StoredAuthKey>(),
    /** @internal */ readonly revoked = new Set<string>(),
  ) {}

  /** @internal */ clone(): MemoryAuthKeyStore {
    return new MemoryAuthKeyStore(new Map(this.keys), new Set(this.revoked))
  }

  /** @internal */ purge(idHex: string): boolean {
    let deleted = this.keys.delete(idHex)
    for (const [key, record] of this.keys) {
      if (record.permanentKeyId && hex.encode(record.permanentKeyId) === idHex) {
        this.keys.delete(key)
        deleted = true
      }
    }
    return deleted
  }

  get(id: Uint8Array): StoredAuthKey | undefined {
    const idHex = hex.encode(id)
    const record = this.keys.get(idHex)
    if (this.revoked.has(idHex) || (record?.permanentKeyId && this.revoked.has(hex.encode(record.permanentKeyId)))) {
      return undefined
    }
    if (record?.expiresAt !== undefined && record.expiresAt <= Date.now() / 1000) {
      this.keys.delete(idHex)
      return undefined
    }
    return record
  }

  save(id: Uint8Array, record: StoredAuthKey): void {
    const idHex = hex.encode(id)
    const existing = this.keys.get(idHex)
    const permanentId = record.permanentKeyId
      ? hex.encode(record.permanentKeyId)
      : (existing?.permanentKeyId ? hex.encode(existing.permanentKeyId) : idHex)
    if (this.revoked.has(permanentId)) throw new Error('auth key is being revoked')
    this.keys.set(idHex, record)
  }

  beginRevocation(id: Uint8Array): void {
    this.revoked.add(hex.encode(id))
  }

  finishRevocation(id: Uint8Array): boolean {
    const idHex = hex.encode(id)
    const deleted = this.purge(idHex)
    this.revoked.delete(idHex)
    return deleted
  }

  recoverPendingRevocations(): void {
    for (const id of [...this.revoked]) this.finishRevocation(hex.decode(id))
  }

  delete(id: Uint8Array): boolean {
    this.beginRevocation(id)
    return this.finishRevocation(id)
  }
}

interface SerializedAuthKey {
  key: string
  permanentKeyId?: string
  expiresAt?: number
  apiLayer?: number
}

interface SerializedAuthKeyEnvelope {
  version: 1
  keys: Record<string, SerializedAuthKey>
  revoked: string[]
}

export interface FileAuthKeyStoreFileSystem {
  readFileSync: typeof readFileSync
  writeFileSync: typeof writeFileSync
  mkdirSync: typeof mkdirSync
  existsSync: typeof existsSync
  renameSync: typeof renameSync
  openSync: typeof openSync
  fsyncSync: typeof fsyncSync
  closeSync: typeof closeSync
  writeSync: typeof writeSync
  ftruncateSync: typeof ftruncateSync
}

const nativeFileSystem: FileAuthKeyStoreFileSystem = {
  readFileSync, writeFileSync, mkdirSync, existsSync, renameSync,
  openSync, fsyncSync, closeSync, writeSync, ftruncateSync,
}

function isEnvelope(value: unknown): value is SerializedAuthKeyEnvelope {
  if (!value || typeof value !== 'object') return false
  const record = value as { version?: unknown, keys?: unknown, revoked?: unknown }
  return record.version === 1
    && record.keys !== null
    && typeof record.keys === 'object'
    && !Array.isArray(record.keys)
    && Array.isArray(record.revoked)
}

/** 基于 JSON 文件的持久化存储，通过临时文件原子替换落盘后再更新内存状态 */
export class FileAuthKeyStore implements AuthKeyStore {
  private _store = new MemoryAuthKeyStore()
  private _pendingRevocations = new Set<string>()

  constructor(
    private readonly _path: string,
    private readonly _fs: FileAuthKeyStoreFileSystem = nativeFileSystem,
    private readonly _platform: NodeJS.Platform = process.platform,
  ) {
    if (_fs.existsSync(_path)) {
      const raw = JSON.parse(_fs.readFileSync(_path, 'utf-8')) as unknown
      if (!isEnvelope(raw)) throw new Error('invalid auth key store snapshot')
      for (const [id, value] of Object.entries(raw.keys)) {
        this._store.keys.set(id, {
          key: hex.decode(value.key),
          permanentKeyId: value.permanentKeyId ? hex.decode(value.permanentKeyId) : undefined,
          expiresAt: value.expiresAt,
          apiLayer: value.apiLayer,
        })
      }
      for (const id of raw.revoked) this._store.revoked.add(id)
    }
    if (this._platform === 'win32') this._loadWindowsJournal()
  }

  get(id: Uint8Array): StoredAuthKey | undefined {
    return this._store.get(id)
  }

  save(id: Uint8Array, record: StoredAuthKey): void {
    const next = this._store.clone()
    next.save(id, record)
    this._commit(next)
  }

  beginRevocation(id: Uint8Array): void {
    const idHex = hex.encode(id)
    if (this._platform === 'win32') {
      this._appendWindowsJournal('begin', idHex)
      this._store.beginRevocation(id)
      this._pendingRevocations.add(idHex)
      try {
        this._commit(this._store)
      } catch (error) {
        throw new AuthKeyStorePublishedError(error, 'windows-journal')
      }
      return
    }
    const next = this._store.clone()
    next.beginRevocation(id)
    this._commit(next)
  }

  finishRevocation(id: Uint8Array): boolean {
    const idHex = hex.encode(id)
    const purged = this._store.clone()
    const deleted = purged.purge(idHex)
    // 先在保留 tombstone 的前提下把删除后的 key 列表落盘，再清理 tombstone
    this._commit(purged)
    if (this._platform === 'win32') {
      this._appendWindowsJournal('done', idHex)
      this._pendingRevocations.delete(idHex)
      return deleted
    }
    const cleared = this._store.clone()
    cleared.revoked.delete(idHex)
    this._commit(cleared)
    return deleted
  }

  recoverPendingRevocations(): void {
    const pending = this._platform === 'win32' ? this._pendingRevocations : this._store.revoked
    for (const id of [...pending]) this.finishRevocation(hex.decode(id))
  }

  delete(id: Uint8Array): boolean {
    this.beginRevocation(id)
    return this.finishRevocation(id)
  }

  private _commit(next: MemoryAuthKeyStore): void {
    this._fs.mkdirSync(dirname(this._path), { recursive: true })
    const temporaryPath = `${this._path}.tmp`
    const keys: Record<string, SerializedAuthKey> = {}
    for (const [id, record] of next.keys) {
      keys[id] = {
        key: hex.encode(record.key),
        permanentKeyId: record.permanentKeyId ? hex.encode(record.permanentKeyId) : undefined,
        expiresAt: record.expiresAt,
        apiLayer: record.apiLayer,
      }
    }
    const snapshot: SerializedAuthKeyEnvelope = { version: 1, keys, revoked: [...next.revoked] }
    this._fs.writeFileSync(temporaryPath, JSON.stringify(snapshot))
    // Windows 下对只读句柄调用 FlushFileBuffers/fsync 会报 EPERM，需以 r+ 打开临时文件
    const syncFlags = this._platform === 'win32' ? 'r+' : 'r'
    this._withSyncedFd(temporaryPath, syncFlags)
    this._fs.renameSync(temporaryPath, this._path)
    this._store = next
    if (this._platform === 'win32') return
    try {
      this._withSyncedFd(dirname(this._path), syncFlags)
    } catch (error) {
      throw new AuthKeyStorePublishedError(error, 'post-rename')
    }
  }

  private _loadWindowsJournal(): void {
    const path = `${this._path}.revocations`
    this._fs.mkdirSync(dirname(path), { recursive: true })
    this._withSyncedFd(path, 'a')
    const bytes = this._fs.readFileSync(path) as Buffer
    const lastNewline = bytes.lastIndexOf(0x0a)
    if (lastNewline + 1 < bytes.length) {
      this._withSyncedFd(path, 'r+', (fd) => this._fs.ftruncateSync(fd, lastNewline + 1))
    }
    const complete = bytes.subarray(0, Math.max(0, lastNewline + 1)).toString('utf8')
    for (const line of complete.split('\n')) {
      if (!line) continue
      const match = /^v1 (begin|done) ([0-9a-f]{16})$/.exec(line)
      if (!match) throw new Error('invalid auth key revocation journal')
      const [, action, id] = match
      this._store.revoked.add(id!)
      if (action === 'begin') this._pendingRevocations.add(id!)
      else this._pendingRevocations.delete(id!)
    }
  }

  private _appendWindowsJournal(action: 'begin' | 'done', id: string): void {
    const event = Buffer.from(`v1 ${action} ${id}\n`)
    this._withSyncedFd(`${this._path}.revocations`, 'a', (fd) => {
      let offset = 0
      while (offset < event.length) {
        const written = this._fs.writeSync(fd, event, offset, event.length - offset)
        if (written <= 0) throw new Error('auth key revocation journal write made no progress')
        offset += written
      }
    })
  }

  private _withSyncedFd(path: string, flags: string, write?: (fd: number) => void): void {
    const fd = this._fs.openSync(path, flags)
    try {
      write?.(fd)
      this._fs.fsyncSync(fd)
    } finally {
      this._fs.closeSync(fd)
    }
  }
}
