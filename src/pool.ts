/**
 * Multi-account credential pool for the Command Code Go reverse proxy.
 *
 * Each OAuth login yields one API key; pooling several keys multiplies the
 * plan quota. Keys live in the standard credential store under per-account
 * refs (the primary ref stays reserved for the pre-pool single key), while a
 * small JSON manifest beside `.credentials.yaml` keeps pool metadata — ids,
 * labels, enabled flags, failure cooldowns — across restarts.
 *
 * Scheduling: round-robin over enabled accounts whose cooldown has expired;
 * a failed request puts its account on an exponential cool-down (capped) and
 * the adapter fails over to the next pick within the same request.
 *
 * @module cmdgo/pool
 */

import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { open, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

/** One pooled account. The API key itself never appears here — only its ref. */
export interface PoolAccount {
  /**
   * Immutable account identifier, independent of userName and keyName.
   */
  readonly id: string
  /**
   * Credential store reference holding this account's key. Assigned once and
   * persisted: existing refs are never re-derived, so accounts created by
   * older versions keep resolving from where their key actually lives.
   */
  readonly ref: CredentialRef
  userName?: string
  keyName?: string
  addedAt: number
  enabled: boolean
  /** Consecutive failed requests; reset on success. */
  failCount: number
  /** Epoch ms until which the scheduler skips this account. */
  cooldownUntil?: number
  lastError?: string
  lastUsedAt?: number
  needsReauth?: true
  removing?: true
}

/** Unpooled refs can be resolved too. Quarantined rows must never supply a key. */
export interface CredentialHolder {
  needsReauth?: true
  removing?: true
  ref: CredentialRef
}

interface Manifest {
  version: 1
  accounts: PoolAccount[]
}

/**
 * File operations behind the manifest writer. Tests inject an in-memory or
 * delay-controlled implementation to reproduce write ordering and failures;
 * production uses `node:fs/promises`.
 */
export interface PoolIO {
  read(path: string): Promise<string>
  write(path: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  remove(path: string): Promise<void>
}

const NODE_IO: PoolIO = {
  read: (path) => readFile(path, 'utf8'),
  write: (path, data) => writeFile(path, data, 'utf8'),
  rename: (from, to) => rename(from, to),
  mkdir: async (path) => { await mkdir(path, { recursive: true }) },
  remove: async (path) => { await rm(path, { force: true }) },
}

export interface AccountPoolOptions {
  /** Manifest path; defaults to `~/.dsh/cmdgo-accounts.json`. */
  file?: string
  /** File-operation seam; defaults to `node:fs/promises`. */
  io?: PoolIO
}

/** Which half of "login succeeded" failed while saving a freshly authorized key. */
export type PoolSaveStage = 'credential' | 'manifest'

export class PoolSaveError extends Error {
  constructor(
    readonly stage: PoolSaveStage,
    message: string,
    readonly account?: PoolAccount,
  ) {
    super(message)
    this.name = 'PoolSaveError'
  }
}

/** Outcome of removing one account; both durable steps can fail independently. */
export interface RemoveResult {
  /** Whether the row is gone from memory *and* the manifest on disk. */
  removed: boolean
  /** Whether the stored key was deleted (false for shared / read-only refs). */
  keyRemoved: boolean
  /** Historical rows shared this ref; the key is kept for the surviving row. */
  sharedRef: boolean
  /** Whether the manifest write succeeded (true when no write was needed). */
  persisted: boolean
  /** Why the row was kept (`removed: false`); the user can retry. */
  error?: string
  /** Partial success: row removed but the key was intentionally left in place. */
  warning?: string
}

export interface ClearResult {
  removed: number
  warnings: string[]
  failures: Array<{ id: string; message: string }>
}

/** First failure cools down for this long; doubles per consecutive failure. */
const COOLDOWN_BASE_MS = 30_000
/** Upper bound for the exponential cool-down. */
const COOLDOWN_MAX_MS = 15 * 60_000

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface CredentialsSeam {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
  describe(ref: CredentialRef): Promise<{ configured: boolean; source?: string; writable?: boolean }>
  set(ref: CredentialRef, value: string): Promise<void>
  unset(ref: CredentialRef): Promise<void>
}

interface AccountInfo { apiKey: string; userName?: string; keyName?: string }

function labels(info: AccountInfo) {
  return {
    ...(info.userName === undefined ? {} : { userName: info.userName }),
    ...(info.keyName === undefined ? {} : { keyName: info.keyName }),
  }
}

/** All writers for the same file share one FIFO, including background reports. */
const queues = new Map<string, Promise<void>>()

// Windows can briefly deny a rename while a reader (or file indexer) still
// holds the previous file. Keep the lock and retry the same prepared snapshot.
function busyFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))
}

async function retryFileOperation<T>(operation: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try { return await operation() } catch (error) {
      if (retry >= 5 || !busyFile(error)) throw error
      await delay(10 * 2 ** retry)
    }
  }
}

// The desktop and Web hosts may be different processes. Never steal a busy lock:
// a slow credential provider can legitimately keep it for the entire transaction.
async function lockManifest(file: string): Promise<() => Promise<void>> {
  await mkdir(dirname(file), { recursive: true })
  const path = file + '.lock'
  for (let retry = 0; ; retry++) {
    try {
      const handle = await retryFileOperation(() => open(path, 'wx', 0o600))
      return async () => {
        await handle.close()
        await retryFileOperation(() => rm(path))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (retry >= 100) throw new Error(`账号清单正被其他实例使用，请稍后重试（${path}）`)
      await delay(25)
    }
  }
}

function selectable(a: PoolAccount): boolean {
  return a.enabled && !a.needsReauth && !a.removing
}

function matching(a: PoolAccount, b: PoolAccount): boolean {
  return a.id === b.id && a.ref === b.ref && a.addedAt === b.addedAt
}

export class AccountPool {
  private accounts: PoolAccount[] = []
  private cursor = 0
  private readonly file: string
  private readonly io: PoolIO

  constructor(
    private readonly baseRef: CredentialRef,
    private readonly log: (message: string) => void,
    options: AccountPoolOptions = {},
  ) {
    this.file = options.file ?? join(homedir(), '.dsh', 'cmdgo-accounts.json')
    this.io = options.io ?? NODE_IO
  }

  /** Reload under the lock, never write from a snapshot cached by a different operation. */
  private run<T>(task: () => T | Promise<T>, write = true): Promise<T> {
    const previous = queues.get(this.file) ?? Promise.resolve()
    const work = previous.then(async () => {
      const release = write && this.io === NODE_IO ? await lockManifest(this.file) : undefined
      try {
        this.accounts = await this.read()
        return await task()
      } finally {
        if (release) await release().catch(error => this.log(`[cmdgo] 账号清单锁释放失败：${describeError(error)}`))
      }
    })
    const tail = work.then(() => {}, () => {})
    queues.set(this.file, tail)
    void tail.then(() => { if (queues.get(this.file) === tail) queues.delete(this.file) })
    return work
  }

  private async read(): Promise<PoolAccount[]> {
    let raw: string
    try {
      raw = await retryFileOperation(() => this.io.read(this.file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new PoolSaveError('manifest', `账号清单读取失败，已停止写入：${describeError(error)}`)
    }
    let data: Partial<Manifest> | null
    try { data = JSON.parse(raw) } catch { data = null }
    const ids = new Set<string>()
    if (data?.version !== 1 || !Array.isArray(data.accounts) || data.accounts.some(a => {
      if (!a || typeof a.id !== 'string' || !a.id || ids.has(a.id) || typeof a.ref !== 'string'
        || !a.ref || !Number.isFinite(a.addedAt) || typeof a.enabled !== 'boolean'
        || !Number.isSafeInteger(a.failCount) || a.failCount < 0) return true
      ids.add(a.id)
      return false
    })) throw new PoolSaveError('manifest', '账号清单格式异常，已停止写入，请检查或恢复备份')

    // Persist the conflict on surviving rows. Removing one of two aliases does
    // not prove who owns the only remaining key.
    const refs = new Map<string, PoolAccount>()
    for (const row of data.accounts) {
      const other = refs.get(row.ref)
      if (other) other.needsReauth = row.needsReauth = true
      refs.set(row.ref, row)
    }
    return data.accounts
  }

  /** Caller owns the file lock. Only publish the new snapshot after rename. */
  private async commit(rows: PoolAccount[]): Promise<void> {
    const tmp = `${this.file}.${randomBytes(8).toString('hex')}.tmp`
    try {
      await this.io.mkdir(dirname(this.file))
      await this.io.write(tmp, JSON.stringify({ version: 1, accounts: rows } satisfies Manifest, null, 2))
      await retryFileOperation(() => this.io.rename(tmp, this.file))
    } catch (error) {
      try { await this.io.remove(tmp) } catch { /* best effort */ }
      throw new PoolSaveError('manifest', `账号清单写入失败：${describeError(error)}`)
    }
    this.accounts = rows
  }

  async flush(): Promise<void> { await queues.get(this.file) }

  list(): Promise<PoolAccount[]> {
    return this.run(() => this.accounts.map(a => ({ ...a })), false)
  }

  get size(): number { return this.accounts.length }

  activeCount(now = Date.now()): number {
    return this.accounts.filter(a => selectable(a) && (a.cooldownUntil ?? 0) <= now).length
  }

  sharedRefIds(): Set<string> {
    return new Set(this.accounts.filter(a => a.needsReauth).map(a => a.id))
  }

  async adoptLegacy(credentials: CredentialsSeam | undefined): Promise<void> {
    if (!credentials) return
    try {
      await this.run(async () => {
        if (this.accounts.length || !(await credentials.describe(this.baseRef)).configured) return
        const value = await this.keyOf(credentials, { ref: this.baseRef })
        if (!value || !/^[\x21-\x7e]+$/.test(value.trim())) return
        await this.commit([{ id: 'default', ref: this.baseRef, addedAt: Date.now(), enabled: true, failCount: 0 }])
        this.log('[cmdgo] 已将既有凭据收编为账号池 #1（default）')
      })
    } catch (error) {
      this.log(`[cmdgo] 暂时无法收编旧凭据：${describeError(error)}`)
    }
  }

  add(credentials: CredentialsSeam, info: AccountInfo): Promise<PoolAccount> {
    return this.run(() => this.addNow(credentials, info))
  }

  save(credentials: CredentialsSeam, info: AccountInfo, signal?: AbortSignal): Promise<{ account: PoolAccount; created: boolean }> {
    return this.run(async () => {
      signal?.throwIfAborted()
      for (const row of this.accounts) {
        // Never deduplicate against an ambiguous historical key or a pending removal.
        if (row.needsReauth || row.removing) continue
        const key = await this.keyOf(credentials, row)
        signal?.throwIfAborted()
        if (key?.trim() !== info.apiKey.trim()) continue
        const account = { ...row, ...labels(info) }
        if (row.userName !== account.userName || row.keyName !== account.keyName) {
          await this.commit(this.accounts.map(a => a === row ? account : a))
        }
        return { account, created: false }
      }
      return { account: await this.addNow(credentials, info, signal), created: true }
    })
  }

  private async addNow(credentials: CredentialsSeam, info: AccountInfo, signal?: AbortSignal): Promise<PoolAccount> {
    const taken = new Set(this.accounts.map(a => a.ref))
    const ids = new Set(this.accounts.map(a => a.id))
    for (let i = 0; i < 12; i++) {
      // Do not recycle a removed account's ID/ref when a display name is reused.
      const nonce = randomBytes(10).toString('hex')
      const id = `acct-${nonce}`
      if (ids.has(id)) continue
      const ref = `${this.baseRef}_${nonce.toUpperCase()}` as CredentialRef
      if (ref === this.baseRef || taken.has(ref)) continue
      try {
        const slot = await credentials.describe(ref)
        signal?.throwIfAborted()
        if (slot.configured || slot.writable === false) continue
        await credentials.set(ref, info.apiKey)
      } catch (error) {
        throw new PoolSaveError('credential', `凭据写入失败：${describeError(error)}`)
      }
      const account = { id, ref, ...labels(info), addedAt: Date.now(), enabled: true, failCount: 0 }
      try {
        signal?.throwIfAborted()
        await this.commit([...this.accounts, account])
      } catch (error) {
        try {
          const current = await credentials.resolve(ref)
          if (current?.value === info.apiKey) await credentials.unset(ref)
        } catch {
          throw new PoolSaveError('manifest', `${describeError(error)}。新凭据未能回收，请检查引用 ${ref}`)
        }
        throw error
      }
      this.log(`[cmdgo] 账号入池：${id}，池大小 ${this.size}`)
      return account
    }
    throw new PoolSaveError('credential', '无法分配空闲的凭据引用')
  }

  /** Freeze the round-robin order for one request. Probe at most one cooling account. */
  candidates(now = Date.now()): Promise<{ pooled: boolean; accounts: PoolAccount[] }> {
    return this.run(() => {
      const enabled = this.accounts.filter(selectable)
      const ready = enabled.filter(a => (a.cooldownUntil ?? 0) <= now)
      if (!ready.length) {
        const soonest = enabled.sort((a, b) => a.cooldownUntil! - b.cooldownUntil!)[0]
        return { pooled: this.size > 0, accounts: soonest ? [soonest] : [] }
      }
      const start = this.cursor % ready.length
      this.cursor = (start + 1) % ready.length
      return { pooled: true, accounts: [...ready.slice(start), ...ready.slice(0, start)] }
    }, false)
  }

  async candidateKey(credentials: CredentialsSeam, candidate: PoolAccount): Promise<string | undefined> {
    // A different request may have disabled, removed or cooled the next row.
    const row = (await this.list()).find(item => matching(item, candidate))
    if (!row || !selectable(row) || ((row.cooldownUntil ?? 0) > Date.now()
      && row.cooldownUntil !== candidate.cooldownUntil)) return undefined
    return this.keyOf(credentials, row)
  }

  async keyOf(credentials: CredentialsSeam, account: CredentialHolder): Promise<string | undefined> {
    if (account.needsReauth || account.removing) return undefined
    try {
      const hit = await credentials.resolve(account.ref)
      return hit?.value || undefined
    } catch { return undefined }
  }

  /** Never apply a late report to a different account that reused a label. */
  private async report(account: PoolAccount, update: (a: PoolAccount) => PoolAccount): Promise<boolean> {
    try {
      return await this.run(async () => {
        const row = this.accounts.find(a => matching(a, account))
        if (!row) return false
        const next = update(row)
        if (next !== row) await this.commit(this.accounts.map(a => a === row ? next : a))
        return true
      })
    } catch (error) {
      this.log(`[cmdgo] 账号状态保存失败：${describeError(error)}`)
      return false
    }
  }

  reportFailure(account: PoolAccount, message: string, now = Date.now()): Promise<boolean> {
    return this.report(account, row => {
      const failCount = row.failCount + 1
      const ms = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (failCount - 1))
      return { ...row, failCount, cooldownUntil: now + ms, lastError: message.slice(0, 200) }
    })
  }

  reportSuccess(account: PoolAccount): Promise<boolean> {
    return this.report(account, row => {
      if (row.failCount === 0 && row.cooldownUntil === undefined && row.lastError === undefined) return row
      return { ...row, failCount: 0, cooldownUntil: undefined, lastError: undefined }
    })
  }

  toggle(id: string, enabled: boolean): Promise<boolean> {
    return this.run(async () => {
      const row = this.accounts.find(a => a.id === id)
      if (!row || row.enabled === enabled || row.needsReauth || row.removing) return false
      const next = { ...row, enabled, cooldownUntil: enabled ? row.cooldownUntil : undefined }
      await this.commit(this.accounts.map(a => a === row ? next : a))
      return true
    })
  }

  remove(credentials: CredentialsSeam | undefined, id: string): Promise<RemoveResult> {
    return this.run(() => this.removeNow(credentials, id))
  }

  clear(credentials: CredentialsSeam | undefined, primary?: CredentialRef): Promise<ClearResult> {
    return this.run(async () => {
      const ids = this.accounts.map(a => a.id)
      const failures: ClearResult['failures'] = []
      const warnings: string[] = []
      let removed = 0
      if (!ids.length && primary && credentials) {
        const state = await credentials.describe(primary)
        if (state.configured && state.writable === false) warnings.push('主凭据来自只读来源，请在来源处清除')
        else if (state.configured) await credentials.unset(primary)
      }
      for (const id of ids) {
        const result = await this.removeNow(credentials, id)
        if (result.removed) removed++
        if (result.error) failures.push({ id, message: result.error })
        if (result.warning && !result.sharedRef) warnings.push(`${id}：${result.warning}`)
      }
      return { removed, failures, warnings }
    })
  }

  /** Mark a removal durably before touching the key. An interrupted removal
   * stays visible but is never scheduled. Repeating unset on a missing ref is safe. */
  private async removeNow(credentials: CredentialsSeam | undefined, id: string): Promise<RemoveResult> {
    const row = this.accounts.find(a => a.id === id)
    const sharedRef = !!row && this.accounts.some(a => a !== row && a.ref === row.ref)
    const result: RemoveResult = { removed: false, keyRemoved: false, sharedRef, persisted: true }
    if (!row) return result

    const before = this.accounts
    const others = before.filter(a => a !== row)
    try {
      if (sharedRef) {
        result.warning = '共用引用已保留。请重新授权其余冲突账号'
      } else {
        if (!credentials) throw new Error('凭据服务不可用')
        const state = await credentials.describe(row.ref)
        if (state.writable === false && state.configured) {
          result.warning = '凭据来自只读来源，请在来源处清除'
        } else if (state.configured) {
          if (!row.removing) {
            await this.commit(before.map(a => a === row ? { ...row, removing: true } : a))
          }
          try {
            await credentials.unset(row.ref)
            result.keyRemoved = true
          } catch (error) {
            if (!row.removing) await this.commit(before)
            throw new Error(`凭据删除失败：${describeError(error)}`)
          }
        }
      }
      await this.commit(others)
      return { ...result, removed: true }
    } catch (error) {
      const status = result.keyRemoved ? '凭据已删除，清单待清理' : '账号记录已保留'
      return { ...result, persisted: !(error instanceof PoolSaveError), error: `${describeError(error)}。${status}，请重试移除` }
    }
  }
}
