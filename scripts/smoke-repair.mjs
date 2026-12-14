/**
 * 适配器自愈路径的本地测试（issue #5）：用一个假 fetch 复刻网关的坏形状报错，
 * 验证「会话不该被永久卡死」这件事在运行时真的成立。
 *
 * 场景：历史里带着一个网关认为「缺结果」的工具调用（call_02），
 *   1. 第一次请求：网关回 error 事件 → 适配器应当
 *      - 把该 id 从重试请求里两侧一起丢掉，
 *      - 用**同一个账号**重发一次（不切账号 → 不烧别的账号额度），
 *      - 通过 onRepair 报告这件事；
 *   2. 第二次请求：正常流式返回 → 整轮成功；
 *   3. 网关点名的 id 我们根本没有（无法自愈）→ **不重试**，错误如实抛出；
 *   4. 已经流出内容后再出错 → 不重放（半截回答不能被静默重来）；
 *   5. 每次请求的 x-session-id 都是官方 `sess_<16 hex>` 形状、且按会话稳定。
 *
 * 用法：node scripts/smoke-repair.mjs
 */

import { CommandCodeGoAdapter, cliSessionIdFor } from '../lib/adapter.js'

const failures = []
const check = (label, ok, extra) => {
  if (ok) console.log('  ok  ' + label)
  else { failures.push(label); console.log('  FAIL ' + label + (extra === undefined ? '' : ' → ' + extra)) }
}

const encoder = new TextEncoder()
const ndjson = (lines) => {
  const body = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line + '\n'))
      controller.close()
    },
  })
  return { ok: true, status: 200, body, text: async () => '' }
}

const call = (id, args = '{"path":"a.png"}') => ({ type: 'tool-call', id, name: 'read_image', arguments: args })
const result = (id, text = 'ok') => ({ type: 'tool-result', toolCallId: id, toolName: 'unknown', isError: false, content: [{ type: 'text', text }] })
const standalone = (id, text = 'ok', extra = []) => ({ role: 'tool', toolCallId: id, isError: false, content: [...extra, { type: 'text', text }] })
const image = (attachmentId) => ({ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 10, width: 2, height: 2 } })

/** 两侧完整配对的历史：首次请求会把 call_01 和 call_02 真正发给网关，用于验证有效自愈。 */
const pairedMessages = [
  { role: 'assistant', content: [call('call_01', '{"path":"1.png"}'), call('call_02', '{"path":"2.png"}')] },
  standalone('call_01', 'res-1', [image('img-1')]),
  standalone('call_02', 'res-2', [image('img-2')]),
]

/** 历史里 call_02 原本就缺结果：首次序列化时已被前置过滤删除，不应触发二次相同请求。 */
const preFilteredMessages = [
  { role: 'assistant', content: [call('call_01'), call('call_02')] },
  { role: 'user', content: [result('call_01')] },
]

const connection = {
  apiKeyEnv: 'COMMANDCODE_API_KEY',
  baseURL: 'https://api.commandcode.ai',
  maxTokens: 64000,
  defaultContextWindow: 1000000,
  models: [],
  retryPolicy: {},
}

function makeAdapter(repairs, keys, hooks = {}) {
  let index = 0
  return new CommandCodeGoAdapter({
    options: () => connection,
    // 池化时每次调用都会轮询到下一个账号：自愈必须复用同一个 key，故障转移才换号。
    resolveApiKey: async () => {
      const pool = keys || ['sk-test']
      const key = pool[index % pool.length]
      index += 1
      return key
    },
    poolSize: () => (keys === undefined ? 1 : keys.length),
    resolveImage: hooks.resolveImage,
    onKeyFailure: hooks.onKeyFailure,
    onKeySuccess: hooks.onKeySuccess,
    onRepair: (info) => repairs.push(info),
    onRequestUsage: () => {},
  })
}

const realFetch = globalThis.fetch
let bodies = []
let headers = []
let queue = []
globalThis.fetch = async (_url, init) => {
  bodies.push(JSON.parse(String(init.body)))
  headers.push(init.headers)
  const next = queue.shift()
  if (next === undefined) throw new Error('unexpected extra request')
  return next
}

const collect = async (adapter, options) => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

const options = {
  provider: 'commandcode',
  model: 'deepseek-v4.1-flash',
  messages: pairedMessages,
  tools: [],
  sessionId: 'sess_local_test',
}

const preFilteredOptions = {
  ...options,
  messages: preFilteredMessages,
}

const resolveTestImage = async (block) => `data:image/png;base64,${block.attachment.attachmentId}`

const pairingOf = (body) => {
  const calls = []
  const results = []
  for (const message of body.params.messages) {
    if (message.role === 'assistant') {
      for (const part of message.content) if (part.type === 'tool-call') calls.push(part.toolCallId)
    } else if (message.role === 'tool') {
      for (const part of message.content) results.push(part.toolCallId)
    }
  }
  return { calls, results }
}

/* ---------- [1a] 已发送的调用被网关点名（含句末句号）→ 删两侧并同账号重发 ---------- */
console.log('[1a] 自愈：已发送的调用被点名（含句末句号）→ 丢掉两侧且请求体确实变化')

bodies = []
headers = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call_01."}}']),
  ndjson([
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"ok"}',
    '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":10,"outputTokens":2,"inputTokenDetails":{"noCacheTokens":4,"cacheReadTokens":6}}}',
  ]),
]
const repairs = []
const first = await collect(makeAdapter(repairs, ['sk-account-A', 'sk-account-B'], { resolveImage: resolveTestImage }), options)
const retried = bodies.length === 2
check('自愈后确实只发了两次请求', retried, 'requests=' + bodies.length)
check('首发确实带上了 call_01,call_02 两侧与完整顺序',
  bodies[0].params.messages.map(m => m.role).join(',') === 'assistant,tool,tool,user,user'
  && pairingOf(bodies[0]).calls.join(',') === 'call_01,call_02'
  && pairingOf(bodies[0]).results.join(',') === 'call_01,call_02',
  JSON.stringify(bodies[0].params.messages))
check('重试请求体与首发不同，且无空 user、保留 call_02 完整内容与图片',
  retried
  && JSON.stringify(bodies[1].params.messages) !== JSON.stringify(bodies[0].params.messages)
  && bodies[1].params.messages.map(m => m.role).join(',') === 'assistant,tool,user'
  && pairingOf(bodies[1]).calls.join(',') === 'call_02'
  && pairingOf(bodies[1]).results.join(',') === 'call_02'
  && bodies[1].params.messages[1].content[0].output.value === 'res-2'
  && bodies[1].params.messages[2].content[0].image === 'data:image/png;base64,img-2',
  JSON.stringify(bodies[1] && bodies[1].params.messages))
check('重试后整轮成功（拿到文本）', first.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'), JSON.stringify(first))
check('onRepair 报告去掉句末句号后的精确 id（call_01）', repairs.length === 1 && repairs[0].toolCallIds.join(',') === 'call_01', JSON.stringify(repairs))
check('onRepair 带上了网关原文', repairs.length === 1 && /Tool result is missing/.test(repairs[0].message), JSON.stringify(repairs[0] && repairs[0].message))

/* ---------- [1b] 发送前已过滤的孤儿被点名 → 不自愈、只发一次 ---------- */
console.log('[1b] 已被前置过滤删除的孤儿被点名：不触发无效重发')
bodies = []
headers = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call_02."}}']),
]
const orphanRepairs = []
let orphanThrown
try {
  await collect(makeAdapter(orphanRepairs, ['sk-account-A', 'sk-account-B']), preFilteredOptions)
} catch (error) {
  orphanThrown = error
}
check('发送前已删除 call_02：首发请求里只含 call_01',
  bodies.length === 1 && pairingOf(bodies[0]).calls.join(',') === 'call_01',
  JSON.stringify({ count: bodies.length, pairing: bodies[0] && pairingOf(bodies[0]) }))
check('不会发出第二次完全相同的请求（只发一次）', bodies.length === 1, 'requests=' + bodies.length)
check('未触发 onRepair，错误原样抛出为 INVALID_REQUEST',
  orphanRepairs.length === 0 && orphanThrown?.failure?.code === 'INVALID_REQUEST' && /call_02/.test(String(orphanThrown?.message)),
  JSON.stringify({ orphanRepairs, failure: orphanThrown?.failure }))

/* ---------- [1c] 跨轮同 id 重命名后的线缆 id（call-1-2.）也能准确自愈 ---------- */
console.log('[1c] 跨轮重命名后的线缆 id 自愈')
bodies = []
headers = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call-1-2."}}']),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"healed"}', '{"type":"finish-step","finishReason":"stop"}']),
]
const crossTurnRepairs = []
await collect(makeAdapter(crossTurnRepairs, ['sk-account-A', 'sk-account-B']), {
  ...options,
  messages: [
    { role: 'assistant', content: [call('call-1', '{"file":"a"}')] },
    standalone('call-1', 'turn-1'),
    { role: 'assistant', content: [call('call-1', '{"file":"b"}')] },
    standalone('call-1', 'turn-2'),
  ],
})
check('跨轮重命名后首发含 call-1,call-1-2，重试仅丢弃 call-1-2 并保留第一轮',
  bodies.length === 2
  && headers[0].authorization === headers[1].authorization
  && pairingOf(bodies[0]).calls.join(',') === 'call-1,call-1-2'
  && pairingOf(bodies[1]).calls.join(',') === 'call-1'
  && pairingOf(bodies[1]).results.join(',') === 'call-1'
  && bodies[1].params.messages.map(m => m.role).join(',') === 'assistant,tool'
  && bodies[1].params.messages[1].content[0].output.value === 'turn-1'
  && crossTurnRepairs.length === 1 && crossTurnRepairs[0].toolCallIds.join(',') === 'call-1-2',
  JSON.stringify({ count: bodies.length, p0: bodies[0] && pairingOf(bodies[0]), p1: bodies[1] && pairingOf(bodies[1]), crossTurnRepairs }))

/* ---------- [2] x-session-id：官方形状 + 按会话稳定 ---------- */
console.log('[2] x-session-id')
const sid = headers[0]['x-session-id']
check('形状为 sess_<16 hex>', /^sess_[0-9a-f]{16}$/.test(sid), sid)
check('与 cliSessionIdFor(sessionId) 一致', sid === cliSessionIdFor('sess_local_test'), sid + ' vs ' + cliSessionIdFor('sess_local_test'))
check('两次请求（同会话）复用同一个 id', headers[1]['x-session-id'] === sid)

/* ---------- [2b] 自愈复用同一个账号；故障转移才换号 ---------- */
console.log('[2b] 自愈不换账号')
bodies = []
headers = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call_02"}}']),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"ok"}', '{"type":"finish-step","finishReason":"stop"}']),
]
const sameAcctFailures = []
await collect(makeAdapter([], ['sk-account-A', 'sk-account-B'], {
  resolveImage: resolveTestImage,
  onKeyFailure: (key) => sameAcctFailures.push(key),
}), options)
check('自愈重试用的是同一个账号的 key', headers.length === 2 && headers[0].authorization === headers[1].authorization,
  headers.map((h) => h.authorization).join(' | '))
check('自愈没有换到第二个账号且不记账号冷却',
  headers.length === 2 && headers[0].authorization === 'Bearer sk-account-A' && sameAcctFailures.length === 0,
  JSON.stringify({ auth: headers.map((h) => h.authorization), sameAcctFailures }))

bodies = []
headers = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"upstream overloaded"}}']),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"ok"}', '{"type":"finish-step","finishReason":"stop"}']),
]
await collect(makeAdapter([], ['sk-account-A', 'sk-account-B']), options)
check('真实故障转移确实换到下一个账号', headers.length === 2 && headers[0].authorization !== headers[1].authorization,
  headers.map((h) => h.authorization).join(' | '))

/* ---------- [3] 点名的 id 不存在 → 不自愈，错误如实抛出 ---------- */
console.log('[3] 无法自愈的坏形状：不重试、原样报错')
bodies = []
queue = [
  ndjson(['{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call_99"}}']),
]
let thrown
try {
  await collect(makeAdapter([]), options)
} catch (error) {
  thrown = error
}
check('只发了一次请求（没有无效重试）', bodies.length === 1, 'requests=' + bodies.length)
check('错误如实抛出且保留网关原文', thrown !== undefined && /Tool result is missing for tool call call_99/.test(thrown.message), thrown && thrown.message)
check('归类为 INVALID_REQUEST（不触发账号故障转移）', thrown !== undefined && thrown.failure && thrown.failure.code === 'INVALID_REQUEST', thrown && JSON.stringify(thrown.failure))

/* ---------- [4] 已经流出内容后出错 → 不重放 ---------- */
console.log('[4] 半截回答：不重放')
bodies = []
queue = [
  ndjson([
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"半截"}',
    '{"type":"error","error":{"type":"server_error","message":"Tool result is missing for tool call call_01"}}',
  ]),
]
let partial
const seen = []
try {
  for await (const chunk of makeAdapter([]).stream(options)) seen.push(chunk)
} catch (error) {
  partial = error
}
check('只发了一次请求', bodies.length === 1, 'requests=' + bodies.length)
check('已流出的内容没有被重放', seen.length > 0 && partial !== undefined, 'seen=' + seen.length)
check('错误仍然抛出', partial !== undefined && /Tool result is missing/.test(partial.message), partial && partial.message)

// DSH 0.3 收窄了 LlmError 构造器。自定义码、HTTP 状态和原文都应原样保留。
console.log('[5] 网关错误在新旧宿主上保留同一份 failure')
for (const [status, code] of [[403, 'PERMISSION'], [418, 'HTTP_418']]) {
  bodies = []
  const message = status === 403 ? 'MODEL_NOT_IN_PLAN' : 'teapot'
  queue = [new Response(JSON.stringify({ error: { message } }), { status })]
  const error = await collect(makeAdapter([], ['a', 'b']), options).catch(error => error)
  check(`${code} 保留错误码和 HTTP 状态`,
    error.failure?.code === code && error.failure.status === status && error.message.includes(message))
  check(`${code} 不切号`, bodies.length === 1)
}
for (const detail of [
  { message: 'MODEL_NOT_IN_PLAN' },
  { message: 'forbidden: MODEL_NOT_IN_PLAN' },
  { code: 'MODEL_NOT_IN_PLAN', message: 'forbidden' },
  { code: 'PERMISSION', message: 'forbidden' },
]) {
  bodies = []
  queue = [ndjson([JSON.stringify({ type: 'error', error: detail })])]
  const error = await collect(makeAdapter([], ['a', 'b']), options).catch(error => error)
  check('流内套餐权限错误保留 PERMISSION 且只请求一次',
    error.failure?.code === 'PERMISSION' && bodies.length === 1, JSON.stringify(detail))
}

/* ---------- [6] B4：流内与 HTTP 错误分类、切号次数、账号顺序与冷却 ---------- */
console.log('[6] B4 三账号流内与 HTTP 错误分类回归')
const threeKeys = ['sk-a', 'sk-b', 'sk-c']
const authKeys = () => headers.map((h) => String(h.authorization).replace(/^Bearer /, ''))

// 6a. 不应切号的流内错误：每个在三账号下都只请求 1 次且 0 冷却
for (const [label, event, expectedCode] of [
  ['maximum context length exceeded', { type: 'error', error: { type: 'server_error', message: 'maximum context length exceeded' } }, 'CONTEXT_WINDOW_EXCEEDED'],
  ['MODEL_NOT_IN_PLAN', { type: 'error', error: { type: 'server_error', message: 'MODEL_NOT_IN_PLAN' } }, 'PERMISSION'],
  ['forbidden: MODEL_NOT_IN_PLAN', { type: 'error', error: { type: 'auth_error', message: 'forbidden: MODEL_NOT_IN_PLAN' } }, 'PERMISSION'],
  ['普通参数过长不误判上下文超限', { type: 'error', error: { type: 'server_error', message: "parameter 'name' is too long" } }, 'INVALID_REQUEST'],
  ['结构化 context_length_exceeded 优先', { type: 'error', error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'limit exceeded' } }, 'CONTEXT_WINDOW_EXCEEDED'],
]) {
  bodies = []
  headers = []
  queue = [ndjson([JSON.stringify(event)])]
  const cooled = []
  const error = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions).catch(e => e)
  check(`流内 ${label} → ${expectedCode}，仅 1 次请求（sk-a），0 冷却`,
    error?.failure?.code === expectedCode
    && bodies.length === 1
    && authKeys().join(',') === 'sk-a'
    && cooled.length === 0,
    JSON.stringify({ code: error?.failure?.code, reqs: bodies.length, keys: authKeys(), cooled }))
}

// 6b. 流内 Invalid API key → AUTH，冷却坏账号并切到下一个健康账号成功
bodies = []
headers = []
queue = [
  ndjson([JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'Invalid API key' } })]),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"recovered"}', '{"type":"finish-step","finishReason":"stop"}']),
]
{
  const cooled = []
  const chunks = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions)
  check('流内 Invalid API key 归类 AUTH：冷却 sk-a 并按序切到 sk-b 成功',
    bodies.length === 2
    && authKeys().join(',') === 'sk-a,sk-b'
    && cooled.join(',') === 'sk-a'
    && chunks.some(c => c.type === 'text-delta' && c.text === 'recovered'),
    JSON.stringify({ reqs: bodies.length, keys: authKeys(), cooled }))
}

// 6c. 流内 Invalid API key 全部失败：依次尝试 sk-a -> sk-b -> sk-c，最终抛出 AUTH
bodies = []
headers = []
queue = [
  ndjson([JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'Invalid API key' } })]),
  ndjson([JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'Invalid API key' } })]),
  ndjson([JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'Invalid API key' } })]),
]
{
  const cooled = []
  const error = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions).catch(e => e)
  check('流内 Invalid API key 全灭：依次尝试 3 个账号并抛 AUTH',
    error?.failure?.code === 'AUTH'
    && bodies.length === 3
    && authKeys().join(',') === 'sk-a,sk-b,sk-c'
    && cooled.join(',') === 'sk-a,sk-b,sk-c',
    JSON.stringify({ code: error?.failure?.code, keys: authKeys(), cooled }))
}

// 6d. 流内 TPM 限流 → RATE_LIMIT，切号成功（不误判为上下文超限）
bodies = []
headers = []
queue = [
  ndjson([JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'rate limit exceeded: too many tokens per minute' } })]),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"ok-tpm"}', '{"type":"finish-step","finishReason":"stop"}']),
]
{
  const cooled = []
  const chunks = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions)
  check('流内 TPM 限流归类 RATE_LIMIT：冷却 sk-a 并切到 sk-b',
    bodies.length === 2
    && authKeys().join(',') === 'sk-a,sk-b'
    && cooled.join(',') === 'sk-a'
    && chunks.some(c => c.type === 'text-delta' && c.text === 'ok-tpm'),
    JSON.stringify({ reqs: bodies.length, keys: authKeys(), cooled }))
}

// 6e. HTTP 错误与流内口径一致
for (const [label, status, body, expectedCode] of [
  ['HTTP 400 context_length_exceeded', 400, { error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }, 'CONTEXT_WINDOW_EXCEEDED'],
  ['HTTP 400 普通参数过长', 400, { error: { message: "parameter 'query' is too long" } }, 'INVALID_REQUEST'],
  ['HTTP 403 forbidden: MODEL_NOT_IN_PLAN', 403, { error: { message: 'forbidden: MODEL_NOT_IN_PLAN' } }, 'PERMISSION'],
  ['HTTP 500 包装上下文超限', 500, { error: { type: 'server_error', message: 'maximum context length exceeded' } }, 'CONTEXT_WINDOW_EXCEEDED'],
]) {
  bodies = []
  headers = []
  queue = [new Response(JSON.stringify(body), { status })]
  const cooled = []
  const error = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions).catch(e => e)
  check(`${label} → ${expectedCode}，仅 1 次请求，0 冷却`,
    error?.failure?.code === expectedCode && bodies.length === 1 && cooled.length === 0,
    JSON.stringify({ code: error?.failure?.code, reqs: bodies.length, cooled }))
}

bodies = []
headers = []
queue = [
  new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }),
  ndjson(['{"type":"text-start"}', '{"type":"text-delta","text":"ok-401"}', '{"type":"finish-step","finishReason":"stop"}']),
]
{
  const cooled = []
  const chunks = await collect(makeAdapter([], threeKeys, { onKeyFailure: (key) => cooled.push(key) }), preFilteredOptions)
  check('HTTP 401 Invalid API key → AUTH：冷却 sk-a 并切到 sk-b',
    bodies.length === 2
    && authKeys().join(',') === 'sk-a,sk-b'
    && cooled.join(',') === 'sk-a'
    && chunks.some(c => c.type === 'text-delta' && c.text === 'ok-401'),
    JSON.stringify({ reqs: bodies.length, keys: authKeys(), cooled }))
}

// The same cause must not change with an HTTP wrapper or generic top-level message.
for (const [detail, status, want] of [
  [{ message: 'context window limit reached' }, 429, 'CONTEXT_WINDOW_EXCEEDED'],
  [{ message: 'context length limit reached' }, 500, 'CONTEXT_WINDOW_EXCEEDED'],
  [{ message: 'token limit reached' }, 400, 'CONTEXT_WINDOW_EXCEEDED'],
  [{ message: 'Parameter input is too long' }, 400, 'INVALID_REQUEST'],
  [{ code: 'invalid_argument', message: 'additional properties are forbidden' }, 500, 'INVALID_REQUEST'],
  [{ code: 'invalid_argument', message: "Invalid value for parameter 'quota'" }, 403, 'INVALID_REQUEST'],
  [{ message: 'MODEL_NOT_IN_PLAN' }, 403, 'PERMISSION'],
  [{ code: 'MODEL_NOT_IN_PLAN', message: 'forbidden' }, 429, 'PERMISSION'],
  [{ code: 'invalid_api_key', message: 'Bad request' }, 400, 'AUTH'],
]) {
  for (const stream of [true, false]) {
    const wrapped = { message: 'Forbidden', error: detail }
    bodies = []
    headers = []
    const count = want === 'AUTH' ? 3 : 1
    queue = Array.from({ length: count }, () => stream
      ? ndjson([JSON.stringify({ type: 'error', ...wrapped })])
      : new Response(JSON.stringify(wrapped), { status }))
    const cooled = []
    const error = await collect(makeAdapter([], threeKeys, { onKeyFailure: key => cooled.push(key) }), options).catch(e => e)
    check(`${stream ? 'stream' : status} ${detail.message} → ${want}`,
      error.failure?.code === want && bodies.length === count && cooled.length === (count > 1 ? count : 0),
      JSON.stringify({ code: error.failure?.code, count: bodies.length, cooled }))
  }
}

// Quoted IDs are exact, punctuation is only a fallback for unquoted tokens.
for (const [name, sent, remove] of [
  ['"x."', ['x', 'x.'], 'x.'], ['"x:"', ['x', 'x:'], 'x:'],
  ['x..', ['x', 'x.'], 'x.'],
  ['"x."', ['x', 'y'], undefined], ['x|suffix.', ['x', 'y'], undefined],
  ['x.y.', ['x', 'x.y'], 'x.y'], ['"x|suffix"', ['x', 'x|suffix'], 'x|suffix'],
]) {
  const message = 'Tool result is missing for tool call ' + name
  const detail = { ...options, messages: [{ role: 'assistant', content: sent.map(id => call(id)) }, ...sent.map(id => standalone(id))] }
  for (const payload of [message, JSON.stringify({ message }), JSON.stringify({ error: { message } })]) {
    bodies = []
    headers = []
    queue = [new Response(payload, { status: 400 }),
      ndjson(['{"type":"text-delta","text":"ok"}', '{"type":"finish-step","finishReason":"stop"}'])]
    const events = []
    const result = await collect(makeAdapter(events, threeKeys), detail).catch(e => e)
    const expected = sent.filter(id => id !== remove).join()
    check('自愈仅移除明确点名的 ID ' + name, remove === undefined
      ? result.failure?.code === 'INVALID_REQUEST' && bodies.length === 1 && !events.length
      : events.length === 1 && events[0].toolCallIds[0] === remove && bodies.length === 2 &&
        pairingOf(bodies[1]).calls.join() === expected && pairingOf(bodies[1]).results.join() === expected &&
        authKeys().join() === 'sk-a,sk-a')
  }
}

// A permission error mentioning a tool must not trigger a repair.
bodies = []
queue = [ndjson([JSON.stringify({ type: 'error', error: {
  code: 'MODEL_NOT_IN_PLAN', message: 'Tool result is missing for tool call call_01.',
} })])]
const blockedRepairs = []
const blocked = await collect(makeAdapter(blockedRepairs, threeKeys), options).catch(e => e)
check('明确的权限错误不自愈、不切号', blocked.failure?.code === 'PERMISSION' &&
  !blockedRepairs.length && bodies.length === 1)

// Repair budget is separate from failover budget. Each retry drops a different sent pair.
bodies = []
headers = []
const budgetIds = ['x1', 'x2', 'x3', 'x4', 'x5']
queue = budgetIds.map(id => ndjson([JSON.stringify({ type: 'error', error: {
  message: 'Tool result is missing for tool call ' + id,
} })]))
const budgetEvents = []
const exhausted = await collect(makeAdapter(budgetEvents, threeKeys), {
  ...options, messages: [{ role: 'assistant', content: budgetIds.map(id => call(id)) },
    ...budgetIds.map(id => standalone(id))],
}).catch(e => e)
check('最多自愈四次，均使用同一个账号，耗尽后如实报错',
  exhausted.failure?.code === 'INVALID_REQUEST' && budgetEvents.length === 4 &&
  bodies.length === 5 && authKeys().every(key => key === 'sk-a') &&
  bodies.every((body, index) => {
    const { calls, results } = pairingOf(body)
    return calls.join() === budgetIds.slice(index).join() && results.join() === calls.join()
  }))

globalThis.fetch = realFetch

if (failures.length > 0) {
  console.error('\n自愈测试失败 ' + failures.length + ' 项：\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('\n自愈测试全部通过。')
