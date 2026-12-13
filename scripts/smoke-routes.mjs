/** 真实插件装配，模拟宿主路由派发。所有偏好读写均在临时目录内。 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../lib/index.js'

globalThis.fetch = async () => new Response('offline', { status: 503 })
const home = await mkdtemp(join(tmpdir(), 'cmdgo-routes-'))
process.env.HOME = process.env.USERPROFILE = home
assert.equal(homedir(), home)

let route, mount, unmount, adapter
const services = new Map()
const disposers = []
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  get: name => services.get(name),
  on() {},
  effect(fn) { disposers.push(fn()) },
  inject(names, callback) {
    if (names.includes('webServer')) mount = () => callback({
      get: ctx.get,
      effect(fn) { unmount = fn() },
    })
  },
  llm: {
    registerConfigurableProviders() {},
    registerAdapter(_, instance) { adapter = instance; return { replace() {} } },
  },
}
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }

async function request(path, { method = 'GET', peer, headers, body = '{}' } = {}) {
  const req = Readable.from([Buffer.from(body)])
  req.method = method
  req.url = '/api/cmdgo' + path
  req.headers = { host: 'localhost:8080', 'content-type': 'application/json', ...headers }
  const res = {
    setHeader() {},
    end(text) { this.body = JSON.parse(text) },
  }
  await route.handler(req, res, peer)
  return res
}

try {
  apply(ctx, {})
  assert.equal(route, undefined)
  services.set('webServer', {
    register(installed) {
      assert.equal(route, undefined)
      route = installed
      return () => { route = undefined }
    },
  })
  mount()
  assert.equal(route.path, '/api/cmdgo')
  assert.equal(route.kind, 'prefix')
  assert.equal(route.auth, 'required')

  // 0.3 由 WebServer 先审核请求来源并认证，再传入 peer。不能把任意 peer 当作 owner。
  services.set('connection', { fetch: { register() {} } })
  assert.equal((await request('/status')).statusCode, 401)
  assert.equal((await request('/status', { peer: { principal: { kind: 'guest' } } })).statusCode, 403)
  assert.equal((await request('/status', { peer: { ...owner, signal: AbortSignal.abort() } })).statusCode, 401)
  adapter.config.onRequestUsage({ sessionId: 'a+b', at: 42, model: 'test', inputTokens: 3, outputTokens: 2 })
  for (const path of ['', '/', '/status', '/status/']) {
    const res = await request(path + '?sessionId=a%2Bb', { peer: owner })
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.cache.current.inputTokens, 3)
  }
  assert.equal((await request('/status', { peer: owner })).body.cache.current, undefined)
  assert.equal((await request('/unknown', { peer: owner })).statusCode, 404)
  console.log('  ok  0.3 受保护的状态路由、别名、会话参数和身份校验')

  const post = { method: 'POST', peer: owner }
  for (const type of ['text/plain', 'application/jsonp', 'text/application/json']) {
    const res = await request('/hud/toggle', { ...post, headers: { 'content-type': type } })
    assert.equal(res.statusCode, 415)
  }
  for (const body of ['null', '[]', '', '{']) {
    assert.equal((await request('/hud/toggle', { ...post, body })).statusCode, 400)
  }
  const big = '{}' + ' '.repeat(65536)
  assert.equal((await request('/hud/toggle', { ...post, body: big })).statusCode, 413)
  const toggle = await request('/hud/toggle', {
    ...post, headers: { 'content-type': 'Application/JSON; charset=UTF-8' }, body: '{"enabled":false}',
  })
  assert.equal(toggle.statusCode, 200)
  assert.equal(toggle.body.hudEnabled, false)
  assert.equal((await request('/status', { peer: owner })).body.prefs.hudEnabled, false)
  console.log('  ok  POST 要求 JSON 对象，正确传入 HUD 偏好')

  // 0.2 同样有 fetch.register，旧闸门仍需执行。
  services.set('connection', {
    fetch: { register() {} },
    requestRejection({ headers }) {
      if (headers.origin === 'https://elsewhere.invalid') return 403
      if (headers.cookie !== 'test') return 401
    },
  })
  assert.equal((await request('/status')).statusCode, 401)
  assert.equal((await request('/cancel', { method: 'POST', headers: { origin: 'https://elsewhere.invalid' } })).statusCode, 403)
  assert.equal((await request('/status', { headers: { cookie: 'test' } })).statusCode, 200)
  services.delete('connection')
  assert.equal((await request('/status')).statusCode, 200)
  for (const headers of [{ host: 'lan.invalid' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://elsewhere.invalid' }]) {
    assert.equal((await request('/status', { headers })).statusCode, 403)
  }
  for (let i = 0; i < 2; i++) {
    unmount()
    assert.equal(route, undefined)
    mount()
    assert.equal((await request('/status')).statusCode, 200)
  }
  console.log('  ok  旧版会话与来源校验、无连接服务的回环检查、重复装卸')

  let value = '  test-key\r\n'
  services.set('credentials', { resolve: async () => ({ value }) })
  assert.equal(await adapter.config.resolveApiKey(), 'test-key')
  for (value of ['', '   ', 'test key', 'test\r\nkey', 'test密钥', 'test\u007f']) {
    await assert.rejects(adapter.config.resolveApiKey(), error =>
      error.failure?.code === 'INVALID_CREDENTIAL' && !error.message.includes('test'))
  }
  console.log('  ok  密钥只去首尾空白，拒绝非法内容且报错不含密钥')
} finally {
  unmount?.()
  for (const dispose of disposers.reverse()) await dispose?.()
  await rm(home, { recursive: true, force: true })
}
