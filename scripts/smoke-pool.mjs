/**
 * 账号池回归（B1 / B2-1 / B2-4 / 移除部分失败）：内存凭据 + 可控完成顺序的内存文件系统。
 * 不接触真实账号与真实 HOME；最后一段用真实插件装配验证路由层的失败反馈。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { AccountPool, PoolSaveError } from '../lib/pool.js'

const FILE = '/virtual/.dsh/cmdgo-accounts.json'
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 内存文件系统：每个 write / rename 可预先挂一个钩子（延迟或抛错），按调用顺序消费。 */
function memIO() {
  const files = new Map()
  const hooks = { write: [], rename: [] }
  return {
    files,
    hooks,
    async read(path) {
      if (!files.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return files.get(path)
    },
    async write(path, data) {
      const hook = hooks.write.shift()
      if (hook) await hook(path)
      files.set(path, data)
    },
    async rename(from, to) {
      const hook = hooks.rename.shift()
      if (hook) await hook(from, to)
      if (!files.has(from)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      files.set(to, files.get(from))
      files.delete(from)
    },
    async mkdir() {},
    async remove(path) { files.delete(path) },
  }
}

/** 内存凭据库，语义对齐 dsh-credentials：空值即缺失、unset 缺失为 no-op。 */
function memCreds() {
  const store = new Map()
  const creds = {
    store,
    calls: [],
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'mem' } : undefined },
    async describe(ref) { return { configured: store.has(ref), writable: true } },
    async set(ref, value) {
      creds.calls.push(['set', ref])
      if (value.length === 0) throw new Error('empty value')
      store.set(ref, value)
    },
    async unset(ref) { creds.calls.push(['unset', ref]); store.delete(ref) },
  }
  return creds
}

const makePool = (io, base = 'TEST') => new AccountPool(base, () => {}, { file: FILE, io })
const disk = (io) => JSON.parse(io.files.get(FILE)).accounts
const tmpFiles = (io) => [...io.files.keys()].filter((path) => path.endsWith('.tmp'))

// --- B1：不同账号不得共用凭据引用 ---
{
  const io = memIO()
  const creds = memCreds()
  const pool = makePool(io)
  const ab = await pool.add(creds, { apiKey: 'key-ab', userName: 'ab' })
  const dashed = await pool.add(creds, { apiKey: 'key-a-b', userName: 'a-b' })
  assert.notEqual(ab.id, dashed.id)
  assert.notEqual(ab.ref, dashed.ref, 'ab 与 a-b 必须落在不同引用')
  assert.match(dashed.ref, /^[A-Za-z_][A-Za-z0-9_]*$/, '引用须符合凭据引用语法')
  assert.equal(await pool.keyOf(creds, ab), 'key-ab')
  assert.equal(await pool.keyOf(creds, dashed), 'key-a-b')
  const removal = await pool.remove(creds, dashed.id)
  assert.equal(removal.removed, true)
  assert.equal(await pool.keyOf(creds, ab), 'key-ab', '删除一行不得连带删除另一行的 key')

  // 并发分配同名账号：引用两两不同，且都不是保留的主引用。
  const many = await Promise.all(['dup', 'dup', 'DUP', 'd-u-p', 'd_u_p'].map((name, i) =>
    pool.add(creds, { apiKey: `k-${i}`, userName: name })))
  const refs = new Set([ab.ref, ...many.map((a) => a.ref)])
  assert.equal(refs.size, many.length + 1)
  assert.ok(!refs.has('TEST'))
  const again = await pool.add(creds, { userName: 'a-b', apiKey: 'second-login' })
  assert.notEqual(again.id, dashed.id)
  assert.notEqual(again.ref, dashed.ref)
  assert.equal(await pool.reportFailure(dashed, 'stale'), false)
  for (const [i, account] of many.entries()) assert.equal(await pool.keyOf(creds, account), `k-${i}`)

  // 凭据库里已有值（手动配置或历史遗留）的引用也不能被新账号覆盖。
  const io2 = memIO()
  const creds2 = memCreds()
  creds2.store.set('TEST_SOLO', 'manual-key')
  const describe = creds2.describe
  let reserved
  creds2.describe = async ref => {
    if (!reserved) {
      reserved = ref
      creds2.store.set(ref, 'preexisting')
    }
    return describe(ref)
  }
  const solo = await makePool(io2).add(creds2, { apiKey: 'fresh', userName: 'solo' })
  assert.notEqual(solo.ref, reserved)
  assert.equal(creds2.store.get(reserved), 'preexisting')
  assert.notEqual(solo.ref, 'TEST_SOLO')
  assert.equal(creds2.store.get('TEST_SOLO'), 'manual-key')
}

// --- B1：旧清单兼容。已有唯一引用照常使用；历史共享引用不覆盖、不连带删除、提示重新授权 ---
{
  const io = memIO()
  const creds = memCreds()
  io.files.set(FILE, JSON.stringify({
    version: 1,
    accounts: [
      { id: 'acct-a1b2', ref: 'TEST_ACCTA1B2', addedAt: 1, enabled: true, failCount: 0 },
      { id: 'ab', ref: 'TEST_AB', addedAt: 2, enabled: true, failCount: 0 },
      { id: 'a-b', ref: 'TEST_AB', addedAt: 3, enabled: true, failCount: 0 },
    ],
  }))
  creds.store.set('TEST_ACCTA1B2', 'old-unique')
  creds.store.set('TEST_AB', 'last-writer')
  const pool = makePool(io)
  const listed = await pool.list()
  assert.equal(await pool.keyOf(creds, listed[0]), 'old-unique', '旧格式唯一引用继续可用')
  assert.deepEqual([...pool.sharedRefIds()].sort(), ['a-b', 'ab'])

  // 新账号不得分配到任何已被占用的引用。
  const added = await pool.add(creds, { apiKey: 'new', userName: 'ab' })
  assert.ok(!['TEST_AB', 'TEST_ACCTA1B2', 'TEST'].includes(added.ref))
  assert.equal(creds.store.get('TEST_AB'), 'last-writer')

  // 删除共享引用中的一行：保留 key，并给出提示。
  const removal = await pool.remove(creds, 'a-b')
  assert.equal(removal.removed, true)
  assert.equal(removal.sharedRef, true)
  assert.equal(removal.keyRemoved, false)
  assert.match(removal.warning, /重新授权/)
  assert.equal(creds.store.get('TEST_AB'), 'last-writer')
  assert.ok(!creds.calls.some(([op, ref]) => op === 'unset' && ref === 'TEST_AB'))
  assert.deepEqual([...pool.sharedRefIds()], ['ab'], '剩余行仍不能证明凭据归属')
  const login = await pool.save(creds, { apiKey: 'last-writer', userName: 'a-b' })
  assert.equal(login.created, true)
  assert.notEqual(login.account.ref, 'TEST_AB')
  assert.equal(creds.store.get('TEST_AB'), 'last-writer')
  assert.equal((await pool.candidates()).accounts.some(row => row.ref === 'TEST_AB'), false)
  // 旧行的引用原样保留，不被重新推导。
  const reloaded = await makePool(io).list()
  assert.equal(reloaded.find((a) => a.id === 'acct-a1b2').ref, 'TEST_ACCTA1B2')
  assert.equal(reloaded.find((a) => a.id === 'ab').ref, 'TEST_AB')
}
// --- B2-1：清单串行落盘，最后一次操作生效，重启后保持 ---
{
  const io = memIO()
  const creds = memCreds()
  const pool = makePool(io)
  const acct = await pool.add(creds, { apiKey: 'k', userName: 'order' })

  // 停用→启用，第一次 rename 卡住、第二次先完成（旧实现：磁盘停在「停用」）。
  const gate = deferred()
  io.hooks.rename.push(() => gate.promise)
  const off = pool.toggle(acct.id, false)
  const on = pool.toggle(acct.id, true)
  await tick()
  gate.resolve()
  assert.deepEqual(await Promise.all([off, on]), [true, true])
  await pool.flush()
  assert.equal((await pool.list())[0].enabled, true)
  assert.equal(disk(io)[0].enabled, true, '磁盘必须是最后一次操作的结果')
  assert.equal((await makePool(io).list())[0].enabled, true, '重启后保持最后一次操作')

  // 不经互斥锁的写入（失败记账）与启停交错：payload 在轮到写时才生成。
  const held = deferred()
  io.hooks.rename.push(() => held.promise)
  void pool.reportFailure(acct, 'HTTP 429: last failure')
  await tick()
  const disabling = pool.toggle(acct.id, false)
  await tick()
  held.resolve()
  await disabling
  await pool.flush()
  const [saved] = (await makePool(io).list())
  assert.equal(saved.enabled, false, '停用的账号重启后仍停用')
  assert.equal(saved.failCount, 1)
  assert.equal(saved.lastError, 'HTTP 429: last failure', '最后一次失败原因随重启保留')
  assert.deepEqual(tmpFiles(io), [])
}

// --- 写入失败：只清理本次临时文件、内存回滚、失败可见、之后可再次保存 ---
{
  const io = memIO()
  const creds = memCreds()
  const pool = makePool(io)
  const acct = await pool.add(creds, { apiKey: 'k', userName: 'wfail' })
  io.files.set(`${FILE}.foreign.tmp`, 'another writer')
  io.hooks.rename.push(() => { throw new Error('EPERM: rename blocked') })
  await assert.rejects(pool.toggle(acct.id, false), (error) =>
    error instanceof PoolSaveError && error.stage === 'manifest' && /EPERM/.test(error.message))
  assert.equal((await pool.list())[0].enabled, true, '写盘失败时内存回滚，与磁盘一致')
  assert.equal(disk(io)[0].enabled, true)
  assert.deepEqual(tmpFiles(io), [`${FILE}.foreign.tmp`], '只删除本次写入的临时文件')
  assert.equal(await pool.toggle(acct.id, false), true, '失败后再次保存成功')
  assert.equal(disk(io)[0].enabled, false)

  // 不等待的写入失败不得变成未处理拒绝。
  io.hooks.write.push(() => { throw new Error('ENOSPC') })
  assert.equal(await pool.reportFailure(acct, 'x'), false)
}

// --- B2-2（池侧）：凭据 / 清单两阶段失败分别可见，回滚干净，可重试 ---
{
  const io = memIO()
  const creds = memCreds()
  const pool = makePool(io)
  const realSet = creds.set
  creds.set = async () => { throw new Error('keychain locked') }
  await assert.rejects(pool.add(creds, { apiKey: 'k1', userName: 'stage' }),
    (error) => error instanceof PoolSaveError && error.stage === 'credential' && /keychain locked/.test(error.message))
  assert.equal(pool.size, 0)
  creds.set = realSet

  io.hooks.write.push(() => { throw new Error('EROFS') })
  await assert.rejects(pool.save(creds, { apiKey: 'k1', userName: 'stage' }),
    (error) => error instanceof PoolSaveError && error.stage === 'manifest' && /EROFS/.test(error.message))
  assert.equal(pool.size, 0, '清单写失败时不留内存行')
  assert.equal(creds.store.size, 0, '清单写失败时回收刚写入的新引用')

  const retried = await pool.save(creds, { apiKey: 'k1', userName: 'stage' })
  assert.equal(retried.created, true)
  assert.equal((await makePool(io).list()).length, 1, '重试后重启可见')
  // 同一把 key 重复登录（含并发）只刷新标签。
  const again = await Promise.all([
    pool.save(creds, { apiKey: 'k1', userName: 'stage', keyName: 'renamed' }),
    pool.save(creds, { apiKey: 'k1', userName: 'stage' }),
  ])
  assert.deepEqual(again.map((r) => r.created), [false, false])
  assert.equal(pool.size, 1)
  assert.equal((await pool.list())[0].keyName, 'renamed')
}

// --- 移除：unset 失败保留账号可重试；清单失败回滚；只读来源移除行并提示 ---
{
  const io = memIO()
  const creds = memCreds()
  const pool = makePool(io)
  const acct = await pool.add(creds, { apiKey: 'k', userName: 'rm' })
  const realUnset = creds.unset
  creds.unset = async () => { throw new Error('disk full') }
  const failed = await pool.remove(creds, acct.id)
  assert.equal(failed.removed, false)
  assert.match(failed.error, /disk full/)
  assert.equal(pool.size, 1, 'unset 失败时账号保留，可重试')
  assert.equal(creds.store.get(acct.ref), 'k')
  creds.unset = realUnset

  io.hooks.rename.push(() => { throw new Error('EBUSY') })
  const halfway = await pool.remove(creds, acct.id)
  assert.equal(halfway.removed, false)
  assert.equal(halfway.persisted, false)
  assert.equal(halfway.keyRemoved, false, '标记移除失败时不能先删密钥')
  assert.ok(creds.store.has(acct.ref))
  io.hooks.rename.push(async () => {}, () => { throw new Error('EBUSY') })
  const pending = await pool.remove(creds, acct.id)
  assert.equal(pending.keyRemoved, true)
  assert.equal(pending.removed, false)
  assert.match(pending.error, /凭据已删除/)
  assert.equal((await makePool(io).candidates()).accounts.length, 0)
  assert.equal(pool.size, 1, '清单写失败时内存保留，与磁盘一致')
  const retried = await pool.remove(creds, acct.id)
  assert.equal(retried.removed, true)
  assert.equal(disk(io).length, 0)

  const env = await pool.add(creds, { apiKey: 'env', userName: 'env' })
  creds.unset = async () => { throw new Error('shadowed by environment') }
  const realDescribe = creds.describe
  creds.describe = async (ref) => ({ ...(await realDescribe(ref)), writable: false })
  const shadowed = await pool.remove(creds, env.id)
  assert.equal(shadowed.removed, true)
  assert.equal(shadowed.keyRemoved, false)
  assert.match(shadowed.warning, /只读来源/)
  creds.unset = realUnset
  creds.describe = realDescribe

  // clear 汇总部分失败
  const a = await pool.add(creds, { apiKey: 'a', userName: 'a' })
  const b = await pool.add(creds, { apiKey: 'b', userName: 'b' })
  creds.unset = async (ref) => { if (ref === b.ref) throw new Error('locked'); return realUnset(ref) }
  const cleared = await pool.clear(creds)
  assert.equal(cleared.removed, 1)
  assert.deepEqual(cleared.failures.map((f) => f.id), [b.id])
  assert.deepEqual((await pool.list()).map((x) => x.id), [b.id])
  assert.equal(creds.store.has(a.ref), false)
}

// --- B2-4：旧凭据收编互斥，提交前复查 ---
{
  const legacy = () => {
    const creds = memCreds()
    creds.store.set('TEST', 'legacy-key')
    return creds
  }
  // 正常并发：只收编一次。
  {
    const io = memIO()
    const pool = makePool(io)
    const creds = legacy()
    await Promise.all([pool.adoptLegacy(creds), pool.adoptLegacy(creds), pool.adoptLegacy(creds)])
    assert.deepEqual((await pool.list()).map((a) => a.id), ['default'])
    assert.equal(disk(io).length, 1)
  }
  // describe 成功但 resolve 抛错：不收编读不到 key 的行。
  {
    const pool = makePool(memIO())
    const creds = legacy()
    creds.resolve = async () => { throw new Error('store locked') }
    await Promise.all([pool.adoptLegacy(creds), pool.adoptLegacy(creds)])
    assert.equal(pool.size, 0)
  }
  // 新登录先发起、收编在其间触发：池已非空，不再追加 default。
  {
    const pool = makePool(memIO())
    const creds = legacy()
    const realSet = creds.set
    const gate = deferred()
    creds.set = async (ref, value) => { await gate.promise; return realSet(ref, value) }
    const adding = pool.add(creds, { apiKey: 'new-key', userName: 'fresh' })
    const adopting = pool.adoptLegacy(creds)
    await tick()
    gate.resolve()
    await Promise.all([adding, adopting])
    assert.deepEqual((await pool.list()).map(a => a.userName), ['fresh'])
  }
  // 收编的清单写失败：撤销，之后定时收编可再成功。
  {
    const io = memIO()
    const pool = makePool(io)
    const creds = legacy()
    io.hooks.write.push(() => { throw new Error('EACCES') })
    await pool.adoptLegacy(creds)
    assert.equal(pool.size, 0)
    await pool.adoptLegacy(creds)
    assert.equal(disk(io).length, 1)
  }
}
// --- 路由层：真实插件装配，失败必须回到界面（临时 HOME + 内存凭据） ---
{
  globalThis.fetch = async () => new Response('offline', { status: 503 })
  const home = await mkdtemp(join(tmpdir(), 'cmdgo-pool-'))
  const savedHome = [process.env.HOME, process.env.USERPROFILE]
  process.env.HOME = process.env.USERPROFILE = home
  assert.equal(homedir(), home)
  const { apply } = await import('../lib/index.js')
  const creds = memCreds()
  creds.store.set('COMMANDCODE_API_KEY_SHARED', 'last-writer')
  creds.store.set('COMMANDCODE_API_KEY_SOLO', 'solo-key')
  await mkdir(join(home, '.dsh'), { recursive: true })
  await writeFile(join(home, '.dsh', 'cmdgo-accounts.json'), JSON.stringify({
    version: 1,
    accounts: [
      { id: 'x', ref: 'COMMANDCODE_API_KEY_SHARED', addedAt: 1, enabled: true, failCount: 0 },
      { id: 'x-', ref: 'COMMANDCODE_API_KEY_SHARED', addedAt: 2, enabled: true, failCount: 0 },
      { id: 'solo', ref: 'COMMANDCODE_API_KEY_SOLO', addedAt: 3, enabled: true, failCount: 0 },
    ],
  }))
  let route
  const disposers = []
  const services = new Map([['credentials', creds]])
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => services.get(name),
    on() {},
    effect(fn) { disposers.push(fn()) },
    inject(names, callback) {
      if (names.includes('webServer')) {
        services.set('webServer', { register(installed) { route = installed; return () => { route = undefined } } })
        callback({ get: ctx.get, effect(fn) { disposers.push(fn()) } })
      }
    },
    llm: { registerConfigurableProviders() {}, registerAdapter() { return { replace() {} } } },
  }
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const call = async (path, body) => {
    const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))])
    req.method = body === undefined ? 'GET' : 'POST'
    req.url = '/api/cmdgo' + path
    req.headers = { host: 'localhost:8080', 'content-type': 'application/json' }
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await route.handler(req, res, owner)
    return res
  }
  try {
    apply(ctx, {})
    const status = (await call('/status')).body
    const rows = Object.fromEntries(status.accounts.map((a) => [a.id, a]))
    assert.match(rows.x.lastError, /重新登录授权/, '共享引用的行要提示重新授权')
    assert.match(rows['x-'].lastError, /重新登录授权/)
    assert.equal(rows.solo.lastError, undefined)

    const shared = await call('/account/remove', { id: 'x-' })
    assert.equal(shared.statusCode, 200)
    assert.equal(shared.body.keyRemoved, false)
    assert.match(shared.body.warning, /重新授权/)
    assert.equal(creds.store.get('COMMANDCODE_API_KEY_SHARED'), 'last-writer')

    const realUnset = creds.unset
    creds.unset = async (ref) => {
      if (ref === 'COMMANDCODE_API_KEY_SOLO') throw new Error('disk full')
      return realUnset(ref)
    }
    const failed = await call('/account/remove', { id: 'solo' })
    assert.equal(failed.statusCode, 500)
    assert.match(failed.body.error, /disk full/)
    assert.ok((await call('/status')).body.accounts.some((a) => a.id === 'solo'), '失败后账号仍在，可重试')
    const logout = await call('/logout', {})
    assert.equal(logout.statusCode, 500, '退出登录部分失败要可见')
    assert.equal(logout.body.removed, 1)
    assert.deepEqual(logout.body.failures.map((f) => f.id), ['solo'])
    creds.unset = realUnset
    const retried = await call('/account/remove', { id: 'solo' })
    assert.equal(retried.statusCode, 200)
    assert.equal(retried.body.keyRemoved, true)
    assert.equal(creds.store.has('COMMANDCODE_API_KEY_SOLO'), false)
    assert.equal((await call('/account/remove', { id: 'solo' })).statusCode, 404)
  } finally {
    for (const dispose of disposers) if (typeof dispose === 'function') await dispose()
    ;[process.env.HOME, process.env.USERPROFILE] = savedHome
    if (savedHome[0] === undefined) delete process.env.HOME
    if (savedHome[1] === undefined) delete process.env.USERPROFILE
    await rm(home, { recursive: true, force: true })
  }
}

// A transient file lock must not lose the final cooldown or reapply a mutation.
{
  const io = memIO(), pool = makePool(io), creds = memCreds()
  const account = await pool.add(creds, { apiKey: 'x' })
  const attempts = []
  const code = process.platform === 'win32' ? 'EPERM' : 'EBUSY'
  io.hooks.rename.push(path => {
    attempts.push(path)
    throw Object.assign(new Error('busy'), { code })
  }, path => { attempts.push(path) })
  assert.equal(await pool.reportFailure(account, 'limited'), true)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
  assert.equal(disk(io)[0].failCount, 1)
  assert.deepEqual(tmpFiles(io), [])
}

// Two instances read the same initial state and then race for the same name.
{
  const io = memIO(), creds = memCreds()
  const a = makePool(io), b = makePool(io)
  await Promise.all([a.list(), b.list()])
  await Promise.all([a, b].map((pool, i) => pool.save(creds, { userName: 'same', apiKey: 'k' + i })))
  assert.equal(creds.store.size, 2)
  assert.equal(disk(io).length, 2)
  const old = io.files.get(FILE)
  const read = io.read
  io.read = async () => { throw new Error('EBUSY') }
  await assert.rejects(a.save(creds, { apiKey: 'new' }), /EBUSY/)
  assert.equal(io.files.get(FILE), old)
  io.read = read
  io.files.set(FILE, '{')
  await assert.rejects(b.save(creds, { apiKey: 'new' }), /格式异常/)
  assert.equal(io.files.get(FILE), '{')
  io.files.set(FILE, old)
  io.hooks.write.push(() => { throw new Error('failed') })
  await assert.rejects(a.save(creds, { apiKey: 'k0', userName: 'renamed' }), /failed/)
  assert.equal((await a.list())[0].userName, 'same')
}

// No queued report can persist a tentative mutation that subsequently fails.
for (const operation of ['add', 'toggle', 'remove']) {
  const io = memIO(), creds = memCreds(), pool = makePool(io)
  const a = await pool.add(creds, { userName: 'a', apiKey: 'a' })
  const b = await pool.add(creds, { userName: 'b', apiKey: 'b' })
  const entered = deferred(), gate = deferred()
  io.hooks.rename.push(async () => { entered.resolve(); await gate.promise }, async () => {},
    () => { throw new Error('rename failed') })
  const first = pool.reportFailure(a, 'first')
  await entered.promise
  const second = pool.reportFailure(a, 'second')
  const mutation = operation === 'add' ? pool.save(creds, { userName: 'c', apiKey: 'c' })
    : operation === 'toggle' ? pool.toggle(b.id, false) : pool.remove(creds, b.id)
  await tick()
  assert.equal(pool.size, 2)
  gate.resolve()
  await Promise.all([first, second])
  if (operation === 'remove') assert.equal((await mutation).removed, false)
  else await assert.rejects(mutation, /rename failed/)
  const rows = await makePool(io).list()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].failCount, 2)
  assert.equal(rows[1].enabled, true)
  assert.equal(creds.store.get(b.ref), 'b')
  assert.equal(creds.store.size, 2)
}

{
  const io = memIO(), creds = memCreds()
  io.hooks.rename.push(() => { throw new Error('disk full') })
  creds.unset = async () => { throw new Error('locked') }
  await assert.rejects(makePool(io).save(creds, { apiKey: 'x', userName: 'lost' }), /未能回收.*TEST_[A-F0-9]+/)
}
// Cancellation may arrive after the provider has begun writing the credential.
{
  const io = memIO(), pool = makePool(io), creds = memCreds()
  const controller = new AbortController(), gate = deferred(), entered = deferred()
  const set = creds.set
  creds.set = async (...args) => { entered.resolve(); await gate.promise; await set(...args) }
  const pending = pool.save(creds, { apiKey: 'test' }, controller.signal)
  await entered.promise
  controller.abort()
  gate.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(creds.store.size, 0)
  assert.equal((await pool.list()).length, 0)
}
console.log('smoke-pool: ok')
