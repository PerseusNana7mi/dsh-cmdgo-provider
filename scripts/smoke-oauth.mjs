/**
 * OAuth 登录管理器回归（B2-2 / B2-3）：系统分配端口 + 可计数的虚拟监听器，
 * 模拟 Studio 回调。不访问外网、不使用真实账号。
 */
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { CommandCodeLoginManager } from '../lib/oauth.js'

const servers = new Set()
const live = () => [...servers].filter((server) => server.listening).length
const factory = () => {
  const server = createServer()
  servers.add(server)
  return server
}
const manager = (options = {}) => new CommandCodeLoginManager(() => {}, { portStart: 0, createServer: factory, ...options })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const stateOf = (authUrl) => new URL(authUrl).searchParams.get('state')

function post(callbackUrl, payload, { abortAfter } = {}) {
  return new Promise((resolve) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
    const req = request(callbackUrl.replace('localhost', '127.0.0.1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) + (abortAfter ? 100 : 0) },
    }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: text === '' ? {} : JSON.parse(text) }))
    })
    req.on('error', (error) => resolve({ status: 0, error: error.code }))
    if (abortAfter) {
      req.write(body)
      setTimeout(() => req.destroy(), abortAfter)
    } else {
      req.end(body)
    }
  })
}

// 并发登录共享一次绑定，只有一个监听器；取消后释放。
{
  const login = manager()
  const [a, b, c] = await Promise.all([login.start(), login.start(), login.start()])
  assert.equal(a.callbackUrl, b.callbackUrl)
  assert.equal(a.authUrl, c.authUrl)
  assert.equal(servers.size, 1, '并发 start 只绑定一个监听器')
  assert.equal(live(), 1)
  const waiting = [login.waitForCallback(), login.waitForCallback()]
  assert.equal(waiting[0], waiting[1], '并发等待共享同一结果')
  assert.equal(login.status.status, 'waiting')
  await login.stop('用户取消')
  assert.equal(live(), 0, '取消后释放监听器')
  await assert.rejects(waiting[0], /登录已取消/)
  assert.equal(login.status.status, 'error')
  assert.equal((await post(a.callbackUrl, { apiKey: 'k', state: stateOf(a.authUrl) })).status, 0, '端口已关闭')
}

// 绑定进行中被卸载：迟到的监听器自行关闭。
{
  const login = manager()
  const starting = login.start()
  const stopping = login.stop('plugin disposed')
  await assert.rejects(starting, /登录已取消/)
  await stopping
  await wait(10)
  assert.equal(live(), 0, '卸载发生在绑定期间也不残留监听器')
  assert.equal(login.isWaiting(), false)
}

// 超时释放监听器与计时器。
{
  const login = manager()
  await login.start({ timeoutMs: 30 })
  const result = login.waitForCallback()
  await assert.rejects(result, /超时/)
  assert.equal(live(), 0)
  assert.match(login.status.message, /超时/)
}

// 读取回调请求失败：结束本轮并释放监听器（旧实现只拒绝 Promise，监听器与计时器仍在）。
{
  const login = manager()
  const started = await login.start()
  const result = login.waitForCallback()
  await post(started.callbackUrl, '{"apiKey":"k","sta', { abortAfter: 20 })
  await assert.rejects(result, /读取回调请求失败/)
  await wait(10)
  assert.equal(live(), 0)
  assert.equal(login.isWaiting(), false)
  assert.equal(login.status.status, 'error')
}

// state 不匹配：结束本轮。
{
  const login = manager()
  const started = await login.start()
  const result = login.waitForCallback()
  const res = await post(started.callbackUrl, { apiKey: 'k', state: 'forged' })
  assert.equal(res.status, 400)
  await assert.rejects(result, /state token 不匹配/)
  assert.equal(live(), 0)
}

// 保存失败：浏览器与登录状态都显示失败，监听器释放；再次登录保存成功。
{
  let fail = true
  const saved = []
  const login = manager({
    async save(info) {
      if (fail) throw new Error('凭据写入失败：keychain locked')
      saved.push(info.apiKey)
    },
  })
  const first = await login.start()
  const firstResult = login.waitForCallback()
  const browser = await post(first.callbackUrl, { apiKey: 'key-1', state: stateOf(first.authUrl), userName: 'u' })
  assert.equal(browser.status, 500)
  assert.equal(browser.body.success, false)
  assert.match(browser.body.error, /keychain locked/)
  await assert.rejects(firstResult, /保存失败/)
  assert.equal(login.status.status, 'error', '保存失败不得显示授权成功')
  assert.match(login.status.message, /重新登录/)
  assert.equal(live(), 0)

  fail = false
  const second = await login.start()
  assert.notEqual(stateOf(second.authUrl), stateOf(first.authUrl))
  const secondResult = login.waitForCallback()
  const ok = await post(second.callbackUrl, { apiKey: 'key-1', state: stateOf(second.authUrl), userName: 'u', keyName: 'cli' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.success, true)
  assert.equal((await secondResult).apiKey, 'key-1')
  assert.deepEqual(saved, ['key-1'])
  assert.equal(login.status.status, 'success')
  assert.equal(login.status.keyName, 'cli')
  assert.equal(live(), 0)
}

// 取消时关闭等待中的浏览器请求，迟到的保存结果不能再报告成功。
{
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const login = manager({ save: async (_info, signal) => { entered.resolve(signal); await gate.promise } })
  const started = await login.start()
  const result = login.waitForCallback()
  const state = stateOf(started.authUrl)
  const pending = post(started.callbackUrl, { apiKey: 'slow', state })
  const signal = await entered.promise
  assert.equal((await post(started.callbackUrl, { apiKey: 'other', state })).status, 409, 'state 只能使用一次')
  assert.equal(login.status.status, 'waiting')
  await login.stop('plugin disposed')
  assert.equal(signal.aborted, true)
  assert.equal(login.isWaiting(), false)
  assert.equal((await pending).status, 409)
  await assert.rejects(result, /取消/)
  assert.equal(live(), 0)
  gate.resolve()
  await wait(5)
  assert.equal(login.status.status, 'error')
}

// A queued restart must not bind a listener after disposal. Older saves cannot
// overwrite an already-completed newer login.
for (const late of [false, true]) {
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const login = manager({ save: async info => {
    if (info.userName === 'old') { entered.resolve(); await gate.promise }
  } })
  const first = await login.start()
  const done = login.waitForCallback()
  const browser = post(first.callbackUrl, { apiKey: 'a', userName: 'old', state: stateOf(first.authUrl) })
  await entered.promise
  const queued = late ? undefined : assert.rejects(login.start(), /取消/)
  await login.stop('plugin disposed')
  assert.equal(live(), 0)
  if (late) {
    const second = await login.start()
    const result = login.waitForCallback()
    await post(second.callbackUrl, { apiKey: 'b', userName: 'new', state: stateOf(second.authUrl) })
    await result
  }
  gate.resolve()
  assert.equal((await browser).status, 409)
  await assert.rejects(done, /取消/)
  if (queued) await queued
  if (late) assert.equal(login.status.userName, 'new')
  assert.equal(live(), 0)
}

{
  const gate = Promise.withResolvers()
  const login = manager({ save: () => gate.promise })
  const started = await login.start({ timeoutMs: 250 })
  const result = login.waitForCallback()
  const browser = post(started.callbackUrl, { apiKey: 'a', state: stateOf(started.authUrl) })
  await assert.rejects(result, /保存凭据超时/)
  assert.equal((await browser).status, 504)
  assert.equal(live(), 0)
  gate.resolve()
  await wait(5)
  assert.equal(login.status.status, 'error')
}

{
  const login = manager()
  const start = await login.start()
  for (const payload of ['null', '[]', 'true', '{']) {
    assert.equal((await post(start.callbackUrl, payload)).status, 400)
  }
  assert.equal((await post(start.callbackUrl, ' '.repeat(65537))).status, 413)
  const req = request(start.callbackUrl.replace('localhost', '127.0.0.1'), {
    method: 'POST', headers: { 'content-length': 80 },
  })
  const entered = Promise.withResolvers()
  const socketClosed = Promise.withResolvers()
  req.on('error', () => {})
  req.once('close', socketClosed.resolve)
  ;[...servers].at(-1).once('request', entered.resolve)
  req.write('{')
  await entered.promise
  const done = login.waitForCallback()
  await login.stop('用户取消')
  await assert.rejects(done, /取消/)
  await socketClosed.promise
  assert.equal(login.status.status, 'error')
}

assert.equal(live(), 0)
console.log('smoke-oauth: ok')
