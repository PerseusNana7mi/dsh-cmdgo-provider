/** Exercise real plugin selection, gateway dispatch, and durable cooldowns together. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const home = await mkdtemp(join(tmpdir(), 'cmdgo-failover-'))
process.env.HOME = process.env.USERPROFILE = home
assert.equal(homedir(), home)
const file = join(home, '.dsh', 'cmdgo-accounts.json')
const disk = async () => JSON.parse(await readFile(file, 'utf8')).accounts
const row = (id, patch) => ({ id, ref: 'TEST_' + id, enabled: true, addedAt: 1, failCount: 0, ...patch })
const all = (...ids) => ids.map(id => row(id))
const options = { provider: 'commandcode', model: 'test', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
const stream = (...events) => new Response(events.map(event => JSON.stringify(event)).join('\n') + '\n')
const ok = () => stream({ type: 'text-delta', text: 'ok' }, { type: 'finish-step', finishReason: 'stop' })
const limited = () => new Response('too many requests', { status: 429 })

async function fixture(rows, test, overrides = {}) {
  await writeFile(file, JSON.stringify({ version: 1, accounts: rows }))
  const keys = Object.fromEntries(rows.map(r => [r.ref, r.id]))
  Object.assign(keys, overrides)
  const calls = []
  const disposers = []
  let adapter, respond = limited
  const credentials = {
    async resolve(ref) {
      assert.notEqual(ref, 'COMMANDCODE_API_KEY', '冷启动不能在清单就绪前误选主凭据')
      return keys[ref] === undefined ? undefined : { value: keys[ref] }
    },
  }
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/alpha/generate')) return new Response('offline', { status: 503 })
    const key = init.headers.authorization.slice(7)
    calls.push(key)
    return respond(key, calls.length)
  }
  apply({
    get: name => name === 'credentials' ? credentials : undefined,
    inject() {}, on() {}, effect(fn) { disposers.push(fn()) },
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerConfigurableProviders() {},
      registerAdapter(_, a) { adapter = a; return { replace() {} } },
    },
  }, {})
  async function request(response) {
    if (response) respond = response
    const chunks = []
    try {
      for await (const chunk of adapter.stream(options)) chunks.push(chunk.type)
      return { chunks }
    } catch (error) {
      if (!error.failure) throw error
      return { chunks, code: error.failure.code }
    }
  }
  try { await test({ calls, request, keys }) }
  finally { for (const dispose of disposers.reverse()) await dispose?.() }
}

try {
  await mkdir(join(home, '.dsh'))
  await fixture(all('A', 'B', 'C'), async ({ request, calls }) => {
    const previousFailures = []
    const error = await request(async (_, n) => {
      if (n > 1) previousFailures.push((await disk())[n - 2].failCount)
      return limited()
    })
    assert.deepEqual(previousFailures, [1, 1], '切号前已记录前一个失败')
    assert.equal(error.code, 'RATE_LIMIT')
    assert.deepEqual(calls, ['A', 'B', 'C'])
    assert.ok((await disk()).every(r => r.failCount === 1 && r.cooldownUntil > Date.now()))
    await request(limited)
    assert.equal(calls.length, 4, '全部冷却时只探测一个账号')
  })
  await fixture([row('A'), row('B', { enabled: false }), row('C', { enabled: false })], async ({ request, calls }) => {
    assert.equal((await request()).code, 'RATE_LIMIT')
    assert.deepEqual(calls, ['A'])
    assert.deepEqual((await disk()).map(r => r.failCount), [1, 0, 0])
  })
  await fixture([row('A', { enabled: false })], async ({ request, calls }) => {
    assert.equal((await request()).code, 'MISSING_CREDENTIAL')
    assert.deepEqual(calls, [])
  })
  await fixture(all('A', 'B', 'C', 'D', 'E', 'F'), async ({ request, calls }) => {
    assert.equal((await request(ok)).code, undefined)
    assert.deepEqual(calls, ['F'])
  }, { TEST_A: undefined, TEST_B: ' ', TEST_C: 'bad key', TEST_D: '', TEST_E: '密钥' })
  await fixture(all('A', 'B', 'C', 'D', 'E', 'F'), async ({ request, calls }) => {
    assert.equal((await request()).code, 'RATE_LIMIT')
    assert.deepEqual(calls, ['A', 'C', 'D', 'E'], '重复密钥不占名额，最多四次真实尝试')
    assert.deepEqual((await disk()).map(r => r.failCount), [1, 0, 1, 1, 1, 0])
  }, { TEST_B: 'A' })
  await fixture(all('A', 'B'), async ({ request, calls, keys }) => {
    await request((_, n) => {
      if (n === 1) {
        keys.TEST_A = 'rotated'
        return stream({ type: 'error', error: { message: 'Invalid API key' } })
      }
      return ok()
    })
    assert.deepEqual(calls, ['A', 'B'])
    assert.deepEqual((await disk()).map(r => r.failCount), [1, 0], '按账号标识记账，不反查已变更的密钥')
  })
  await fixture(all('A', 'B', 'C'), async ({ request, calls }) => {
    const results = await Promise.all([request(ok), request(ok), request(ok)])
    assert.ok(results.every(r => !r.code))
    assert.deepEqual(calls.slice().sort(), ['A', 'B', 'C'])
  })
  await fixture([row('A', { failCount: 2, cooldownUntil: Date.now() - 1 }), row('B')], async ({ request, calls }) => {
    const r = await request(() => stream({ type: 'reasoning-delta', text: 'think' },
      { type: 'error', error: { code: 'rate_limit_exceeded' } }))
    assert.deepEqual(r, { chunks: ['reasoning-delta'], code: 'RATE_LIMIT' })
    assert.deepEqual(calls, ['A'])
    assert.equal((await disk())[0].failCount, 3, 'HTTP 200 后流内报错不能先重置冷却')
  })
  await fixture([row('A', { failCount: 1, cooldownUntil: Date.now() + 60000 })], async ({ request }) => {
    assert.equal((await request(ok)).code, undefined)
    assert.equal((await disk())[0].failCount, 0)
  })
  console.log('smoke-failover: ok')
} finally {
  await rm(home, { recursive: true, force: true })
}
