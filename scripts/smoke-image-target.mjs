/** 附件投影、已卸载图片和最终网关请求体（issue #12）。 */
import { isDeepStrictEqual } from 'node:util'
import { apply, CommandCodeGoAdapter } from '../lib/index.js'

const requests = []
globalThis.fetch = async (url, init) => {
  if (!String(url).endsWith('/alpha/generate')) return new Response('offline', { status: 503 })
  requests.push(JSON.parse(init.body))
  return new Response('{"type":"text-delta","text":"ok"}\n{"type":"finish-step","finishReason":"stop"}\n')
}

const failures = []
const check = (label, ok, extra) => {
  if (ok) console.log('  ok  ' + label)
  else { failures.push(label); console.log('  FAIL ' + label + (extra === undefined ? '' : ' → ' + extra)) }
}

/** 宿主 request-projection 的参照实现（0.1.x / 0.2.x 逐位一致）。 */
function hostDimensions(width, height, maxPixels) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
  if (scale === 1) return { width, height }
  if (width >= height) {
    let w = Math.max(1, Math.floor(width * scale))
    let h = Math.max(1, Math.round((w * height) / width))
    while (w * h > maxPixels && w > 1) { w -= 1; h = Math.max(1, Math.round((w * height) / width)) }
    return { width: w, height: h }
  }
  let h = Math.max(1, Math.floor(height * scale))
  let w = Math.max(1, Math.round((h * width) / height))
  while (w * h > maxPixels && h > 1) { h -= 1; w = Math.max(1, Math.round((h * width) / height)) }
  return { width: w, height: h }
}

const POLICY = { maxPixels: 640_000, maxBytes: 1024 * 1024 }

/** 构造一个插件实例：桩掉 attachments 之外的宿主服务。 */
async function makePlugin(attachmentService) {
  const logs = []
  const services = new Map()
  if (attachmentService !== undefined) services.set('attachments', attachmentService)
  const ctx = {
    logger: {
      info: (...a) => logs.push(['info', a]),
      warn: (...a) => logs.push(['warn', a]),
      error: (...a) => logs.push(['error', a]),
      debug: () => {},
    },
    fiber: undefined,
    effect() {},
    get(name) { return services.get(name) },
    inject() {},
    on() {},
    llm: {
      registerConfigurableProviders() { return () => {} },
      registerAdapter(_providers, adapter) {
        ctx.__adapter = adapter
        return { replace() {} }
      },
    },
  }
  const errors = []
  try {
    await apply(ctx, {
      apiKeyEnv: 'COMMANDCODE_API_KEY',
      baseURL: 'https://api.commandcode.ai',
      maxTokens: 64000,
      defaultContextWindow: 1000000,
      retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['EMPTY_RESPONSE'], backoff: { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } },
    })
  } catch (error) {
    errors.push(error)
  }
  if (errors.length > 0) throw new Error('apply failed: ' + errors.map((e) => e.message).join(' | '))
  // resolveImage 是 adapter 的闭包；通过 llm.registerAdapter 拿到 adapter 再取。
  const adapter = ctx.__adapter
  return { logs, adapter }
}

/** 从 adapter 里挖出 resolveImage（构造参数对象上；`config` 是 private，运行时可读）。 */
const resolverOf = (adapter) => adapter?.config?.resolveImage

/** 一张 harness 图片块。 */
const imageBlock = (id, width, height) => ({
  type: 'image',
  attachment: { attachmentId: id, mediaType: 'image/png', bytes: 12345, width, height },
})

/* ---------- [1] 0.2.x 宿主：target 形状 + 宿主同一套几何 ---------- */
console.log('[1] dsh 0.2.x 宿主：target { width, height, maxBytes }')
const seen = []
const attachments020 = {
  async readImageRequest(ref, shape) {
    seen.push({ ref, shape })
    // 0.2.x 的 validateTarget：三个字段都必须是正整数。
    for (const key of ['width', 'height', 'maxBytes']) {
      const value = shape[key]
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`Image request ${key} must be a positive integer. (INVALID_ATTACHMENT_REF)`)
      }
    }
    return { data: new Uint8Array([1, 2, 3]), mediaType: 'image/webp', width: shape.width, height: shape.height }
  },
}
const p1 = await makePlugin(attachments020)
const resolve1 = resolverOf(p1.adapter)
check('插件装配不抛错（attachments 缺席也不抛）', typeof resolve1 === 'function')

seen.length = 0
const dataUrl1 = await resolve1(imageBlock('sha256:aaaaaaaaaaaaaaaa', 4000, 3000))
check('0.2.x 宿主上图片真的读到（不是占位）',
  typeof dataUrl1 === 'string' && dataUrl1.startsWith('data:image/webp;base64,'), String(dataUrl1).slice(0, 40))
check('readImageRequest 只被调了一次', seen.length === 1, 'calls=' + seen.length)
const target = seen[0]?.shape
check('第二参数是 target 形状（含 width/height/maxBytes）',
  target !== undefined && target.width !== undefined && target.height !== undefined && target.maxBytes !== undefined,
  JSON.stringify(target))
check('三个字段都是正整数',
  ['width', 'height', 'maxBytes'].every((k) => Number.isSafeInteger(target?.[k]) && target[k] > 0),
  JSON.stringify(target))
const want = hostDimensions(4000, 3000, POLICY.maxPixels)
check('几何与宿主 requestImageDimensions 逐位一致',
  target.width === want.width && target.height === want.height,
  `got ${target.width}x${target.height}, want ${want.width}x${want.height}`)
check('maxBytes 直通 policy 的字节预算', target.maxBytes === POLICY.maxBytes, String(target.maxBytes))
seen.length = 0
await resolve1(imageBlock('sha256:bbbbbbbbbbbbbbbb', 100, 80))
check('target 不放大（小于预算时保持原尺寸）',
  seen[0].shape.width === 100 && seen[0].shape.height === 80, JSON.stringify(seen[0].shape))
seen.length = 0
await resolve1(imageBlock('sha256:cccccccccccccccc', 500, 4000))
// 500x4000 走宿主算法的高度分支；同一预算下与参照实现逐位一致。
const wantVertical = hostDimensions(500, 4000, POLICY.maxPixels)
check('竖图走高度分支且与宿主几何一致',
  seen[0].shape.width === wantVertical.width && seen[0].shape.height === wantVertical.height,
  JSON.stringify(seen[0].shape) + ' vs ' + JSON.stringify(wantVertical))

console.log('[2] dsh 0.1.5-rc.3：直接读取 maxPixels/maxBytes')
const seenLegacy = []
const p2 = await makePlugin({
  async readImageRequest(ref, shape) {
    seenLegacy.push(shape)
    for (const key of ['maxPixels', 'maxBytes']) {
      if (!Number.isSafeInteger(shape[key]) || shape[key] <= 0) {
        throw new Error(`Image request ${key} must be a positive integer.`)
      }
    }
    return { data: new Uint8Array([4, 5]), mediaType: 'image/jpeg' }
  },
})
const resolve2 = resolverOf(p2.adapter)
const dataUrl2 = await resolve2(imageBlock('sha256:dddddddddddddddd', 4000, 3000))
check('0.1.5 首次读取成功且预算一致', dataUrl2 === 'data:image/jpeg;base64,BAU=' &&
  seenLegacy.length === 1 && seenLegacy[0].maxPixels === POLICY.maxPixels && seenLegacy[0].maxBytes === POLICY.maxBytes)

/* ---------- [3] 非形状错误：不回退，只读一次 ---------- */
console.log('[3] 非形状错误（附件真坏了）：不回退')
let brokenCalls = 0
let thrown3
const attachmentsBroken = {
  async readImageRequest(_ref, shape) {
    brokenCalls += 1
    if (shape.width !== undefined) throw new Error('attachment file is missing from the store')
    return { data: new Uint8Array([9]), mediaType: 'image/png' }
  },
}
const p3 = await makePlugin(attachmentsBroken)
const resolve3 = resolverOf(p3.adapter)
const url3 = await resolve3(imageBlock('sha256:eeeeeeeeeeeeeeee', 1000, 800)).then(
  (value) => value,
  (error) => {
    thrown3 = error
    return undefined
  },
)
check('存储层真错误在 0.2.x 形状上直接抛（不假装是形状问题）', brokenCalls === 1 && thrown3 !== undefined,
  'calls=' + brokenCalls + ' thrown=' + String(thrown3?.message))
check('失败时 resolver 不给 dataUrl（协议层将给占位文字）', url3 === undefined)

/* ---------- [4] 失败要留痕：warn 日志，每个 attachmentId 一次 ---------- */
console.log('[4] 失败不再静默：warn 日志（每个 attachmentId 一次）')
const imageWarnings = plugin => plugin.logs.filter(([level, args]) => level === 'warn' && args[0].includes('附件'))
const logs4 = imageWarnings(p3)
check('失败留下 warn 日志且带原始 message', logs4.length === 1 && /attachment file is missing/.test(String(logs4[0][1].join(' '))),
  JSON.stringify(logs4))
await resolve3(imageBlock('sha256:eeeeeeeeeeeeeeee', 1000, 800)).catch(() => {})
const logs4b = imageWarnings(p3)
check('同一 attachmentId 只告警一次（重试不刷屏）', logs4b.length === 1, 'warns=' + logs4b.length)

/* ---------- [5] 附件服务缺席：undefined（协议层占位） ---------- */
console.log('[5] attachments 服务缺席')
const p5 = await makePlugin(undefined)
const url5 = await resolverOf(p5.adapter)(imageBlock('sha256:ffffffffffffffff', 1000, 800))
check('缺席时返回 undefined（不是占位文字，占位由协议层给）', url5 === undefined)

/* ---------- [6] 端到端：坏附件在请求里变成占位文字（带警告） ---------- */
console.log('[6] 端到端：协议层占位文字仍在，日志有原因')
const { buildRequest } = await import('../lib/protocol.js')
const body = await buildRequest(
  {
    provider: 'commandcode',
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: [imageBlock('sha256:eeeeeeeeeeeeeeee', 1000, 800)] }],
  },
  resolverOf(p3.adapter),
)
const userParts = body.params.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [m.content]))
check('请求里没有裸 image part（坏图不进请求）', !userParts.some((part) => part?.type === 'image'),
  JSON.stringify(userParts).slice(0, 120))
check('请求里有占位文字（与 #12 现象一致，但现在日志能定位）',
  userParts.some((part) => typeof part === 'string' && part.includes('[image omitted: attachment sha256:eeeeeeeeeeeeeeee')),
  JSON.stringify(userParts).slice(0, 160))

console.log('[7] dsh 0.3：估算、实际编码和假网关收包')
const seen03 = []
const p7 = await makePlugin({
  async readImageRequest(ref, target, signal) {
    seen03.push({ ref, target, signal })
    for (const key of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
      if (!Number.isSafeInteger(target[key]) || target[key] <= 0) {
        throw new Error(`Image request ${key} must be a positive integer.`)
      }
    }
    if (target.imageTargetBytes > target.maxImageBytes) throw new Error('imageTargetBytes exceeds maxImageBytes')
    return { data: Uint8Array.of(seen03.length), mediaType: 'image/png' }
  },
})
const send = async (plugin, messages, signal) => {
  const adapter = new CommandCodeGoAdapter({
    options: plugin.adapter.config.options,
    resolveApiKey: async () => 'test',
    resolveImage: resolverOf(plugin.adapter),
  })
  for await (const _ of adapter.stream({ provider: 'commandcode', model: 'test', messages, signal })) {}
  return requests.at(-1).params.messages
}
const main = imageBlock('main', 4000, 3000)
const old = { ...imageBlock('offloaded', 3000, 500), offloaded: true }
const call = id => ({ type: 'tool-call', id, name: 'read_image', arguments: '{}' })
const wire = await send(p7, [
  { role: 'user', content: [main, old] },
  { role: 'assistant', content: [call('a'), call('b')] },
  { role: 'tool', toolCallId: 'a', content: [imageBlock('a', 80, 120)] },
  { role: 'tool', toolCallId: 'b', content: [imageBlock('b', 1600, 1200), old] },
])
check('普通图和工具图各读一次，均收到取消信号', seen03.map(r => r.ref.attachmentId).join() === 'main,a,b' &&
  seen03.every(r => r.signal instanceof AbortSignal))
check('实际预算和适配器估算逐项相同', seen03.every(({ ref, target }) =>
  target.maxImageBytes === POLICY.maxBytes && target.imageTargetBytes <= target.maxImageBytes &&
  isDeepStrictEqual(target, p7.adapter.imageRequestTarget('commandcode', 'test', ref))))
check('连续工具结果之后才发送图片', wire.map(m => m.role).join() === 'user,assistant,tool,tool,user,user')
const parts = wire.flatMap(m => m.content)
check('网关收到三张图片，内容和顺序正确', isDeepStrictEqual(
  parts.filter(p => p.type === 'image').map(p => p.image),
  ['data:image/png;base64,AQ==', 'data:image/png;base64,Ag==', 'data:image/png;base64,Aw==']))
check('用户和工具中的已卸载图片都有占位说明', parts.filter(p => p.text?.includes('offloaded')).length === 2)
seen03.length = 0
const onlyOld = await send(p7, [{ role: 'user', content: [old] }])
check('仅有已卸载图时零读取、零图片字节', seen03.length === 0 &&
  typeof onlyOld[0].content === 'string' && onlyOld[0].content.includes('offloaded') && !JSON.stringify(onlyOld).includes('base64'))

console.log('[8] 读图时取消，不降级、不发送、不刷告警')
const controller = new AbortController()
let readSignal
const p8 = await makePlugin({
  async readImageRequest(_ref, _target, signal) {
    readSignal = signal
    controller.abort()
    signal.throwIfAborted()
  },
})
const beforeAbort = requests.length
const aborted = await send(p8, [{ role: 'user', content: [main] }], controller.signal).catch(error => error)
check('调用方取消传到附件服务，宿主收到 ABORTED', readSignal?.aborted && aborted.failure?.code === 'ABORTED')
check('取消时不请求网关且不告警', requests.length === beforeAbort && imageWarnings(p8).length === 0)

console.log('[9] 读图错误去重记录有容量上限')
for (let i = 0; i < 128; i++) await resolve3(imageBlock('bad-' + i, 2, 2)).catch(() => {})
const warnings = imageWarnings(p3).length
await resolve3(imageBlock('sha256:eeeeeeeeeeeeeeee', 1000, 800)).catch(() => {})
check('最早的记录被淘汰后，重读失败可再次提示', imageWarnings(p3).length === warnings + 1)

if (failures.length > 0) {
  console.error('\n附件形状测试失败 ' + failures.length + ' 项：\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('\n附件形状测试全部通过。')
