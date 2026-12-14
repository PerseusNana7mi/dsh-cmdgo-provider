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
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { open, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
const NODE_IO = {
    read: (path) => readFile(path, 'utf8'),
    write: (path, data) => writeFile(path, data, 'utf8'),
    rename: (from, to) => rename(from, to),
    mkdir: async (path) => { await mkdir(path, { recursive: true }); },
    remove: async (path) => { await rm(path, { force: true }); },
};
export class PoolSaveError extends Error {
    stage;
    account;
    constructor(stage, message, account) {
        super(message);
        this.stage = stage;
        this.account = account;
        this.name = 'PoolSaveError';
    }
}
/** First failure cools down for this long; doubles per consecutive failure. */
const COOLDOWN_BASE_MS = 30_000;
/** Upper bound for the exponential cool-down. */
const COOLDOWN_MAX_MS = 15 * 60_000;
function describeError(error) {
    return error instanceof Error ? error.message : String(error);
}
function labels(info) {
    return {
        ...(info.userName === undefined ? {} : { userName: info.userName }),
        ...(info.keyName === undefined ? {} : { keyName: info.keyName }),
    };
}
/** All writers for the same file share one FIFO, including background reports. */
const queues = new Map();
// Windows can briefly deny a rename while a reader (or file indexer) still
// holds the previous file. Keep the lock and retry the same prepared snapshot.
function busyFile(error) {
    const code = error?.code;
    return code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
}
async function retryFileOperation(operation) {
    for (let retry = 0;; retry++) {
        try {
            return await operation();
        }
        catch (error) {
            if (retry >= 5 || !busyFile(error))
                throw error;
            await delay(10 * 2 ** retry);
        }
    }
}
// The desktop and Web hosts may be different processes. Never steal a busy lock:
// a slow credential provider can legitimately keep it for the entire transaction.
async function lockManifest(file) {
    await mkdir(dirname(file), { recursive: true });
    const path = file + '.lock';
    for (let retry = 0;; retry++) {
        try {
            const handle = await retryFileOperation(() => open(path, 'wx', 0o600));
            return async () => {
                await handle.close();
                await retryFileOperation(() => rm(path));
            };
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            if (retry >= 100)
                throw new Error(`账号清单正被其他实例使用，请稍后重试（${path}）`);
            await delay(25);
        }
    }
}
function selectable(a) {
    return a.enabled && !a.needsReauth && !a.removing;
}
function matching(a, b) {
    return a.id === b.id && a.ref === b.ref && a.addedAt === b.addedAt;
}
export class AccountPool {
    baseRef;
    log;
    accounts = [];
    cursor = 0;
    file;
    io;
    constructor(baseRef, log, options = {}) {
        this.baseRef = baseRef;
        this.log = log;
        this.file = options.file ?? join(homedir(), '.dsh', 'cmdgo-accounts.json');
        this.io = options.io ?? NODE_IO;
    }
    /** Reload under the lock, never write from a snapshot cached by a different operation. */
    run(task, write = true) {
        const previous = queues.get(this.file) ?? Promise.resolve();
        const work = previous.then(async () => {
            const release = write && this.io === NODE_IO ? await lockManifest(this.file) : undefined;
            try {
                this.accounts = await this.read();
                return await task();
            }
            finally {
                if (release)
                    await release().catch(error => this.log(`[cmdgo] 账号清单锁释放失败：${describeError(error)}`));
            }
        });
        const tail = work.then(() => { }, () => { });
        queues.set(this.file, tail);
        void tail.then(() => { if (queues.get(this.file) === tail)
            queues.delete(this.file); });
        return work;
    }
    async read() {
        let raw;
        try {
            raw = await retryFileOperation(() => this.io.read(this.file));
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return [];
            throw new PoolSaveError('manifest', `账号清单读取失败，已停止写入：${describeError(error)}`);
        }
        let data;
        try {
            data = JSON.parse(raw);
        }
        catch {
            data = null;
        }
        const ids = new Set();
        if (data?.version !== 1 || !Array.isArray(data.accounts) || data.accounts.some(a => {
            if (!a || typeof a.id !== 'string' || !a.id || ids.has(a.id) || typeof a.ref !== 'string'
                || !a.ref || !Number.isFinite(a.addedAt) || typeof a.enabled !== 'boolean'
                || !Number.isSafeInteger(a.failCount) || a.failCount < 0)
                return true;
            ids.add(a.id);
            return false;
        }))
            throw new PoolSaveError('manifest', '账号清单格式异常，已停止写入，请检查或恢复备份');
        // Persist the conflict on surviving rows. Removing one of two aliases does
        // not prove who owns the only remaining key.
        const refs = new Map();
        for (const row of data.accounts) {
            const other = refs.get(row.ref);
            if (other)
                other.needsReauth = row.needsReauth = true;
            refs.set(row.ref, row);
        }
        return data.accounts;
    }
    /** Caller owns the file lock. Only publish the new snapshot after rename. */
    async commit(rows) {
        const tmp = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
        try {
            await this.io.mkdir(dirname(this.file));
            await this.io.write(tmp, JSON.stringify({ version: 1, accounts: rows }, null, 2));
            await retryFileOperation(() => this.io.rename(tmp, this.file));
        }
        catch (error) {
            try {
                await this.io.remove(tmp);
            }
            catch { /* best effort */ }
            throw new PoolSaveError('manifest', `账号清单写入失败：${describeError(error)}`);
        }
        this.accounts = rows;
    }
    async flush() { await queues.get(this.file); }
    list() {
        return this.run(() => this.accounts.map(a => ({ ...a })), false);
    }
    get size() { return this.accounts.length; }
    activeCount(now = Date.now()) {
        return this.accounts.filter(a => selectable(a) && (a.cooldownUntil ?? 0) <= now).length;
    }
    sharedRefIds() {
        return new Set(this.accounts.filter(a => a.needsReauth).map(a => a.id));
    }
    async adoptLegacy(credentials) {
        if (!credentials)
            return;
        try {
            await this.run(async () => {
                if (this.accounts.length || !(await credentials.describe(this.baseRef)).configured)
                    return;
                const value = await this.keyOf(credentials, { ref: this.baseRef });
                if (!value || !/^[\x21-\x7e]+$/.test(value.trim()))
                    return;
                await this.commit([{ id: 'default', ref: this.baseRef, addedAt: Date.now(), enabled: true, failCount: 0 }]);
                this.log('[cmdgo] 已将既有凭据收编为账号池 #1（default）');
            });
        }
        catch (error) {
            this.log(`[cmdgo] 暂时无法收编旧凭据：${describeError(error)}`);
        }
    }
    add(credentials, info) {
        return this.run(() => this.addNow(credentials, info));
    }
    save(credentials, info, signal) {
        return this.run(async () => {
            signal?.throwIfAborted();
            for (const row of this.accounts) {
                // Never deduplicate against an ambiguous historical key or a pending removal.
                if (row.needsReauth || row.removing)
                    continue;
                const key = await this.keyOf(credentials, row);
                signal?.throwIfAborted();
                if (key?.trim() !== info.apiKey.trim())
                    continue;
                const account = { ...row, ...labels(info) };
                if (row.userName !== account.userName || row.keyName !== account.keyName) {
                    await this.commit(this.accounts.map(a => a === row ? account : a));
                }
                return { account, created: false };
            }
            return { account: await this.addNow(credentials, info, signal), created: true };
        });
    }
    async addNow(credentials, info, signal) {
        const taken = new Set(this.accounts.map(a => a.ref));
        const ids = new Set(this.accounts.map(a => a.id));
        for (let i = 0; i < 12; i++) {
            // Do not recycle a removed account's ID/ref when a display name is reused.
            const nonce = randomBytes(10).toString('hex');
            const id = `acct-${nonce}`;
            if (ids.has(id))
                continue;
            const ref = `${this.baseRef}_${nonce.toUpperCase()}`;
            if (ref === this.baseRef || taken.has(ref))
                continue;
            try {
                const slot = await credentials.describe(ref);
                signal?.throwIfAborted();
                if (slot.configured || slot.writable === false)
                    continue;
                await credentials.set(ref, info.apiKey);
            }
            catch (error) {
                throw new PoolSaveError('credential', `凭据写入失败：${describeError(error)}`);
            }
            const account = { id, ref, ...labels(info), addedAt: Date.now(), enabled: true, failCount: 0 };
            try {
                signal?.throwIfAborted();
                await this.commit([...this.accounts, account]);
            }
            catch (error) {
                try {
                    const current = await credentials.resolve(ref);
                    if (current?.value === info.apiKey)
                        await credentials.unset(ref);
                }
                catch {
                    throw new PoolSaveError('manifest', `${describeError(error)}。新凭据未能回收，请检查引用 ${ref}`);
                }
                throw error;
            }
            this.log(`[cmdgo] 账号入池：${id}，池大小 ${this.size}`);
            return account;
        }
        throw new PoolSaveError('credential', '无法分配空闲的凭据引用');
    }
    /** Freeze the round-robin order for one request. Probe at most one cooling account. */
    candidates(now = Date.now()) {
        return this.run(() => {
            const enabled = this.accounts.filter(selectable);
            const ready = enabled.filter(a => (a.cooldownUntil ?? 0) <= now);
            if (!ready.length) {
                const soonest = enabled.sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
                return { pooled: this.size > 0, accounts: soonest ? [soonest] : [] };
            }
            const start = this.cursor % ready.length;
            this.cursor = (start + 1) % ready.length;
            return { pooled: true, accounts: [...ready.slice(start), ...ready.slice(0, start)] };
        }, false);
    }
    async candidateKey(credentials, candidate) {
        // A different request may have disabled, removed or cooled the next row.
        const row = (await this.list()).find(item => matching(item, candidate));
        if (!row || !selectable(row) || ((row.cooldownUntil ?? 0) > Date.now()
            && row.cooldownUntil !== candidate.cooldownUntil))
            return undefined;
        return this.keyOf(credentials, row);
    }
    async keyOf(credentials, account) {
        if (account.needsReauth || account.removing)
            return undefined;
        try {
            const hit = await credentials.resolve(account.ref);
            return hit?.value || undefined;
        }
        catch {
            return undefined;
        }
    }
    /** Never apply a late report to a different account that reused a label. */
    async report(account, update) {
        try {
            return await this.run(async () => {
                const row = this.accounts.find(a => matching(a, account));
                if (!row)
                    return false;
                const next = update(row);
                if (next !== row)
                    await this.commit(this.accounts.map(a => a === row ? next : a));
                return true;
            });
        }
        catch (error) {
            this.log(`[cmdgo] 账号状态保存失败：${describeError(error)}`);
            return false;
        }
    }
    reportFailure(account, message, now = Date.now()) {
        return this.report(account, row => {
            const failCount = row.failCount + 1;
            const ms = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (failCount - 1));
            return { ...row, failCount, cooldownUntil: now + ms, lastError: message.slice(0, 200) };
        });
    }
    reportSuccess(account) {
        return this.report(account, row => {
            if (row.failCount === 0 && row.cooldownUntil === undefined && row.lastError === undefined)
                return row;
            return { ...row, failCount: 0, cooldownUntil: undefined, lastError: undefined };
        });
    }
    toggle(id, enabled) {
        return this.run(async () => {
            const row = this.accounts.find(a => a.id === id);
            if (!row || row.enabled === enabled || row.needsReauth || row.removing)
                return false;
            const next = { ...row, enabled, cooldownUntil: enabled ? row.cooldownUntil : undefined };
            await this.commit(this.accounts.map(a => a === row ? next : a));
            return true;
        });
    }
    remove(credentials, id) {
        return this.run(() => this.removeNow(credentials, id));
    }
    clear(credentials, primary) {
        return this.run(async () => {
            const ids = this.accounts.map(a => a.id);
            const failures = [];
            const warnings = [];
            let removed = 0;
            if (!ids.length && primary && credentials) {
                const state = await credentials.describe(primary);
                if (state.configured && state.writable === false)
                    warnings.push('主凭据来自只读来源，请在来源处清除');
                else if (state.configured)
                    await credentials.unset(primary);
            }
            for (const id of ids) {
                const result = await this.removeNow(credentials, id);
                if (result.removed)
                    removed++;
                if (result.error)
                    failures.push({ id, message: result.error });
                if (result.warning && !result.sharedRef)
                    warnings.push(`${id}：${result.warning}`);
            }
            return { removed, failures, warnings };
        });
    }
    /** Mark a removal durably before touching the key. An interrupted removal
     * stays visible but is never scheduled. Repeating unset on a missing ref is safe. */
    async removeNow(credentials, id) {
        const row = this.accounts.find(a => a.id === id);
        const sharedRef = !!row && this.accounts.some(a => a !== row && a.ref === row.ref);
        const result = { removed: false, keyRemoved: false, sharedRef, persisted: true };
        if (!row)
            return result;
        const before = this.accounts;
        const others = before.filter(a => a !== row);
        try {
            if (sharedRef) {
                result.warning = '共用引用已保留。请重新授权其余冲突账号';
            }
            else {
                if (!credentials)
                    throw new Error('凭据服务不可用');
                const state = await credentials.describe(row.ref);
                if (state.writable === false && state.configured) {
                    result.warning = '凭据来自只读来源，请在来源处清除';
                }
                else if (state.configured) {
                    if (!row.removing) {
                        await this.commit(before.map(a => a === row ? { ...row, removing: true } : a));
                    }
                    try {
                        await credentials.unset(row.ref);
                        result.keyRemoved = true;
                    }
                    catch (error) {
                        if (!row.removing)
                            await this.commit(before);
                        throw new Error(`凭据删除失败：${describeError(error)}`);
                    }
                }
            }
            await this.commit(others);
            return { ...result, removed: true };
        }
        catch (error) {
            const status = result.keyRemoved ? '凭据已删除，清单待清理' : '账号记录已保留';
            return { ...result, persisted: !(error instanceof PoolSaveError), error: `${describeError(error)}。${status}，请重试移除` };
        }
    }
}
