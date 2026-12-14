/**
 * Command Code Go wire protocol: translate between the harness LLM vocabulary
 * and Command Code's private `/alpha/generate` gateway.
 *
 * The Go plan is the only Command Code plan without Provider-API access, so
 * the standard OpenAI-compatible endpoints answer 403 `upgrade_required` for
 * a Go subscription. The CLI gateway at `POST /alpha/generate` is the
 * transport every Go-plan request must use. This module serializes the
 * gateway request body and parses its line-delimited JSON stream back into
 * harness `StreamChunk`s.
 *
 * The request envelope shape mirrors the `cmd` CLI (`command-code` npm
 * package) and the opencode commandcode-go provider plugin:
 * - `config.environment` is a plain string (`<os>-<arch>`), not an object.
 * - Gateway compatibility rides on the `x-command-code-version` header.
 *
 * @module commandcode-go/protocol
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE, isContextWindowExceededError, } from '@deepseek-ai/dsh-llm';
import { platform, arch } from 'node:os';
/**
 * Gateway version pinned to a known-good Command Code CLI release. The gateway
 * checks the `x-command-code-version` header against the `User-Agent` version,
 * so both must track the same CLI release (here: the CLI installed in this
 * environment, v1.31.0 — request/response envelope verified unchanged).
 */
export const CC_VERSION = '1.31.0';
/** Last-resort output cap when a request carries no maxTokens (matches the adapter default). */
export const DEFAULT_MAX_TOKENS = 64_000;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** The flattened text of a message's content blocks. */
function flattenText(blocks) {
    return blocks
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('');
}
function toolResultOutput(result) {
    const value = flattenText(result.content);
    return result.isError
        ? { type: 'error-text', value: value || 'Execution denied' }
        : { type: 'text', value: value || '(no output)' };
}
/**
 * 序列化一条 assistant 消息。
 *
 * `pairing` 是按调用所在轮建立的双射视图（见 {@link ToolPairing}）：没有同轮对应结果的
 * 工具调用会被丢掉，同轮重复调用只发一次，跨轮同 id 两侧一致重命名，自愈点名的线缆 id
 * 两侧一起丢掉。
 */
function serializeAssistant(message, msgIndex, pairing) {
    const parts = [];
    const callIds = pairing?.calls.get(msgIndex);
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
        const block = message.content[blockIndex];
        if (block.type === 'text') {
            parts.push({ type: 'text', text: block.text });
        }
        else if (block.type === 'reasoning') {
            parts.push({ type: 'reasoning', text: block.text });
        }
        else if (block.type === 'tool-call') {
            const wireId = pairing === undefined ? block.id : callIds?.get(blockIndex);
            if (wireId === undefined)
                continue;
            parts.push({
                type: 'tool-call',
                toolCallId: wireId,
                toolName: block.name,
                input: safeParseJson(block.arguments),
            });
        }
    }
    // 整条消息只剩被丢掉的孤儿工具调用时，空 assistant 消息同样会被网关拒绝。
    if (parts.length === 0)
        return undefined;
    return { role: 'assistant', content: parts };
}
const NO_IDS = new Set();
function hasToolResultBlock(message) {
    return message.content.some(block => block.type === 'tool-result');
}
/** 收集历史中所有 assistant 声明过的原始工具调用 id，避免跨轮重命名撞车。 */
function collectAllOriginalCallIds(messages) {
    const ids = new Set();
    for (const message of messages) {
        if (message.role !== 'assistant')
            continue;
        for (const block of message.content) {
            if (block.type === 'tool-call')
                ids.add(block.id);
        }
    }
    return ids;
}
/** 按轮建立消息列表的双射视图与线缆 id 映射。 */
function pairingFor(messages, dropIds) {
    const drop = dropIds ?? NO_IDS;
    const allOriginalIds = collectAllOriginalCallIds(messages);
    const usedWireIds = new Set();
    const nextSuffix = new Map();
    const calls = new Map();
    const results = new Map();
    const allocateWireId = (originalId) => {
        if (!usedWireIds.has(originalId)) {
            usedWireIds.add(originalId);
            return originalId;
        }
        for (let suffix = nextSuffix.get(originalId) ?? 2;; suffix++) {
            const candidate = `${originalId}-${suffix}`;
            if (!usedWireIds.has(candidate) && !allOriginalIds.has(candidate)) {
                nextSuffix.set(originalId, suffix + 1);
                usedWireIds.add(candidate);
                return candidate;
            }
        }
    };
    for (let i = 0; i < messages.length;) {
        const message = messages[i];
        if (message.role !== 'assistant') {
            i += 1;
            continue;
        }
        const turnCalls = [];
        const seenTurnCalls = new Set();
        for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
            const block = message.content[blockIndex];
            if (block.type !== 'tool-call' || seenTurnCalls.has(block.id))
                continue;
            seenTurnCalls.add(block.id);
            turnCalls.push({ blockIndex, id: block.id });
        }
        const turnResults = new Map();
        let j = i + 1;
        while (j < messages.length) {
            const next = messages[j];
            if (next.role === 'system') {
                j += 1;
                continue;
            }
            if (next.role === 'assistant' || !hasToolResultBlock(next))
                break;
            for (let blockIndex = 0; blockIndex < next.content.length; blockIndex++) {
                const block = next.content[blockIndex];
                if (block.type !== 'tool-result' || turnResults.has(block.toolCallId))
                    continue;
                turnResults.set(block.toolCallId, { msgIndex: j, blockIndex });
            }
            j += 1;
        }
        for (const call of turnCalls) {
            const matched = turnResults.get(call.id);
            if (matched === undefined)
                continue;
            const wireId = allocateWireId(call.id);
            if (drop.has(wireId))
                continue;
            let callMap = calls.get(i);
            if (callMap === undefined) {
                callMap = new Map();
                calls.set(i, callMap);
            }
            callMap.set(call.blockIndex, wireId);
            let resultMap = results.get(matched.msgIndex);
            if (resultMap === undefined) {
                resultMap = new Map();
                results.set(matched.msgIndex, resultMap);
            }
            resultMap.set(matched.blockIndex, wireId);
        }
        i = j;
    }
    return { calls, results };
}
function safeParseJson(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return raw;
    }
}
/** Only top-level results can have been paired. Ignore deeper, unpaired result subtrees. */
function collectImages(blocks, kept) {
    const found = [];
    blocks.forEach((block, index) => {
        if (block.type === 'image')
            found.push(block);
        if (block.type === 'tool-result' && kept.has(index)) {
            for (const child of block.content)
                if (child.type === 'image')
                    found.push(child);
        }
    });
    return found;
}
/** Placeholder used when an image is present but cannot be read. */
function omittedImageText(block) {
    return `[image omitted: attachment ${String(block.attachment.attachmentId).slice(0, 23)} could not be read]`;
}
/** Turn harness image blocks into gateway parts (or explicit placeholders). */
async function imageParts(blocks, resolveImage, signal) {
    const parts = [];
    for (const block of blocks) {
        signal?.throwIfAborted();
        // offloaded 是本次出现的标记。同一附件在另一条消息中仍可能需要正常发送。
        if (block.offloaded) {
            parts.push({ type: 'text', text: `[image omitted to fit request image limits: attachment ${block.attachment.attachmentId}]` });
            continue;
        }
        let dataUrl;
        if (resolveImage !== undefined) {
            try {
                dataUrl = await resolveImage(block, signal);
            }
            catch {
                signal?.throwIfAborted();
                // 解析失败 → 该图以占位文字发送（半截成功不能翻成整轮失败）。
                // 真实原因由 resolver 侧负责落日志（它才有 ctx.logger；#12 的教训：
                // 这里把 throw 整个吞掉，视觉全灭时用户只能靠模型念占位文字定位）。
                dataUrl = undefined;
            }
        }
        parts.push(dataUrl === undefined
            ? { type: 'text', text: omittedImageText(block) }
            : { type: 'image', image: dataUrl });
    }
    return parts;
}
async function serializeUser(message, msgIndex, resolveImage, pairing, signal) {
    const out = { hadToolResult: false };
    const kept = [];
    const keptResultIndices = new Set();
    const resultIds = pairing?.results.get(msgIndex);
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
        const block = message.content[blockIndex];
        if (block.type !== 'tool-result')
            continue;
        out.hadToolResult = true;
        const wireId = pairing === undefined ? block.toolCallId : resultIds?.get(blockIndex);
        if (wireId === undefined)
            continue;
        keptResultIndices.add(blockIndex);
        kept.push({ wireId, result: block });
    }
    if (kept.length > 0) {
        out.tool = {
            role: 'tool',
            content: kept.map(({ wireId, result }) => ({
                type: 'tool-result',
                toolCallId: wireId,
                toolName: 'unknown',
                output: toolResultOutput(result),
            })),
        };
    }
    const text = flattenText(message.content);
    const images = await imageParts(collectImages(message.content, keptResultIndices), resolveImage, signal);
    if (text.length > 0 || images.length > 0) {
        const parts = [
            ...(text.length > 0 ? [{ type: 'text', text }] : []),
            ...images,
        ];
        const single = parts.length === 1 ? parts[0] : undefined;
        out.follow = {
            role: 'user',
            content: single !== undefined && single.type === 'text' ? single.text : parts,
        };
    }
    // 只有原本就是空 user 消息时才补占位；若因过滤孤儿/重复/自愈 tool-result 而变空，直接跳过。
    if (!out.hadToolResult && out.tool === undefined && out.follow === undefined) {
        out.follow = { role: 'user', content: '' };
    }
    return out;
}
/**
 * Build the gateway request envelope for one harness call.
 *
 * @param options - harness call options.
 * @param resolveImage - optional resolver turning harness image attachments
 * into gateway data URLs. Without it images degrade to an explicit placeholder
 * instead of being dropped.
 * @param repair - optional self-heal instruction (see {@link RequestRepair}).
 */
export async function buildRequest(options, resolveImage, repair) {
    let system = options.system ?? '';
    const messages = [];
    // 先建立工具调用/结果的双射视图：孤儿调用、孤儿结果、重复 id 都在这里被丢掉
    // （见 ToolPairing 与 issue #5）。
    // DSH also supplies standalone tool messages. Normalize before pairing:
    // otherwise valid calls are dropped and their results become user text.
    // dsh-llm <= 0.1.x did not declare the standalone ToolResultMessage even
    // though dsh-llm 0.2.x hosts can provide it at runtime.
    const raw = options.messages;
    const history = raw.map(message => message.role === 'tool'
        ? {
            ...message,
            role: 'user',
            content: [{
                    type: 'tool-result',
                    toolCallId: message.toolCallId,
                    content: message.content,
                    isError: message.isError,
                }],
        }
        : message);
    const pairing = pairingFor(history, repair?.dropToolCallIds);
    // 工具结果里嵌的图片/文本会顺带生成一条 `user` 消息（见 serializeUser）。它必须
    // 等**整段工具结果**都发完再发：网关只在「assistant 的 tool-call 后面紧跟同 id 的
    // tool-result、中间不夹别的角色」时才认配对。夹一条 user 进去，后面那些调用就会
    // 被判成
    //   {"type":"error","error":{"type":"server_error",
    //    "message":"Tool result is missing for tool call …"}}
    // 适配器只好自愈：把那个调用**连同它的结果**一起丢掉再重发。模型于是看到自己上一轮
    // 的工具调用凭空消失，经常就此不再调用工具、只吐一段推理然后 stop —— harness 收到
    // 的 assistant 消息里既没有 text 也没有 tool-call，turn 就被记成 completed，界面像
    // 卡住了（实测 88 个 turn 里 8 个）。这里把顺序修正到发出前，从根上不触发那次自愈。
    const deferred = [];
    const flushDeferred = () => {
        if (deferred.length > 0)
            messages.push(...deferred.splice(0, deferred.length));
    };
    for (let msgIndex = 0; msgIndex < history.length; msgIndex++) {
        const message = history[msgIndex];
        if (message.role === 'system') {
            system += (system ? '\n\n' : '') + flattenText(message.content);
            continue;
        }
        if (message.role === 'assistant') {
            flushDeferred();
            const serialized = serializeAssistant(message, msgIndex, pairing);
            if (serialized !== undefined)
                messages.push(serialized);
            continue;
        }
        const { tool, follow, hadToolResult } = await serializeUser(message, msgIndex, resolveImage, pairing, options.signal);
        if (hadToolResult) {
            if (tool !== undefined)
                messages.push(tool);
            if (follow !== undefined)
                deferred.push(follow);
        }
        else {
            flushDeferred();
            if (follow !== undefined)
                messages.push(follow);
        }
    }
    flushDeferred();
    const tools = (options.tools ?? [])
        .map((tool) => ({
        type: 'function',
        name: tool.name,
        ...tool.description === undefined ? {} : { description: tool.description },
        input_schema: tool.parameters,
    }));
    const params = {
        model: options.model,
        messages,
        tools,
        system,
        max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        stream: true,
    };
    if (options.temperature !== undefined)
        params.temperature = options.temperature;
    if (options.reasoningEffort !== undefined && options.reasoningEffort !== 'off') {
        params.reasoning_effort = options.reasoningEffort;
    }
    return {
        config: {
            workingDir: process.cwd(),
            date: new Date().toISOString().split('T')[0],
            environment: `${platform()}-${arch()}`,
            structure: [],
            isGitRepo: false,
            currentBranch: '',
            mainBranch: '',
            gitStatus: '',
            recentCommits: [],
        },
        memory: '',
        taste: '',
        skills: null,
        permissionMode: 'standard',
        params,
    };
}
/**
 * 为一条 `tool-call` 事件定一个**流内唯一**的 id。
 *
 * 网关不保证 id 存在，更不保证唯一，而 harness 的组装器是**按 block index**
 * 组装的（`dsh-llm` 的 BlockAssembler）：同一个 id 出现两次就会长出两个同 id 的
 * 调用块、两个同 id 的结果，网关随后判
 * `Tool result is missing for tool call …`（issue #5 的现场）。所以：
 *
 * - 缺 id → 按 block index 合成（与 harness 自己的 `call-<index>` 兜底同形）；
 * - 同 id 且载荷完全相同 → 判定为网关重复投递，返回 undefined（调用方丢弃该事件），
 *   这样不会让工具被执行两次；
 * - 同 id 但载荷不同 → 追加 `-2`/`-3` 后缀区分，保住这次真实调用。
 */
function resolveToolCallId(state, declared, fingerprint) {
    const seen = state.toolCallIds ?? (state.toolCallIds = new Map());
    const base = declared.length > 0 ? declared : `call-${state.blockIndex}`;
    let candidate = base;
    for (let suffix = 2;; suffix++) {
        const known = seen.get(candidate);
        if (known === undefined) {
            seen.set(candidate, fingerprint);
            return candidate;
        }
        if (known === fingerprint)
            return undefined;
        candidate = `${base}-${suffix}`;
    }
}
/**
 * 从 finish / usage 事件里取用量摘要。
 *
 * 字段解读沿用旧的 eventToChunks 逻辑：`inputTokens` 是**未命中缓存**的输入
 * （网关的 `noCacheTokens`，缺失时才用总量减缓存读）；缓存读/写按网关实际报的
 * 字段透传，缺失就省略（不编 0）。
 */
export function usageSummary(event) {
    const usage = isRecord(event.usage)
        ? event.usage
        : isRecord(event.totalUsage) ? event.totalUsage : undefined;
    if (usage === undefined)
        return undefined;
    const inputDetails = isRecord(usage.inputTokenDetails) ? usage.inputTokenDetails : undefined;
    const outputDetails = isRecord(usage.outputTokenDetails) ? usage.outputTokenDetails : undefined;
    const cacheRead = inputDetails?.cacheReadTokens;
    const cacheWrite = inputDetails?.cacheWriteTokens
        ?? inputDetails?.cacheCreationTokens
        ?? inputDetails?.cacheCreationInputTokens;
    const totalInput = usage.inputTokens;
    const noCache = inputDetails?.noCacheTokens;
    const inputTokens = noCache ?? (totalInput !== undefined && cacheRead !== undefined
        ? Math.max(0, totalInput - cacheRead)
        : totalInput) ?? 0;
    return {
        inputTokens,
        outputTokens: usage.outputTokens ?? outputDetails?.textTokens ?? 0,
        ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
        ...cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {},
        ...outputDetails?.reasoningTokens !== undefined ? { reasoningTokens: outputDetails.reasoningTokens } : {},
    };
}
/**
 * Extract the human message from a gateway stream error part.
 *
 * The gateway does NOT use the AI SDK's plain `errorText` shape here — the
 * observed form is `{"type":"error","error":{"type":"server_error","message":"…"}}`.
 * Both, plus a bare `message`, are handled so the real cause is never lost.
 *
 * @returns the message, or undefined when the part carries none.
 */
export function streamErrorText(event) {
    // Gateways often wrap the real cause in a generic "Forbidden" or "Bad request".
    const parts = new Set();
    let current = event;
    for (let depth = 0; depth < 3 && isRecord(current); depth++) {
        for (const text of [current.errorText, current.message, current.detail, current.error]) {
            if (typeof text === 'string' && text.trim())
                parts.add(text.trim());
        }
        current = current.error;
    }
    return parts.size ? [...parts].join(' / ') : undefined;
}
const PERMISSION_CODES = new Set(['model_not_in_plan', 'permission', 'permission_denied']);
const CONTEXT_OVERFLOW_CODES = new Set([
    'context_length_exceeded',
    'context_window_exceeded',
    'model_context_window_exceeded',
    'prompt_too_long',
    'token_limit_exceeded',
]);
const AUTH_CODES = new Set([
    'auth',
    'invalid_credential',
    'invalid_api_key',
    'authentication_error',
    'unauthorized',
    'auth_error',
    'invalid_token',
    'expired_token',
    'token_expired',
    'invalid_auth',
    'missing_api_key',
]);
const RATE_LIMIT_CODES = new Set([
    'rate_limit_error',
    'rate_limit_exceeded',
    'rate_limit',
    'too_many_requests',
    'quota_exceeded',
    'usage_limit_exceeded',
    'insufficient_quota',
]);
const INVALID_REQUEST_CODES = new Set([
    'invalid_request_error',
    'invalid_request',
    'bad_request',
    'validation_error',
    'invalid_reasoning_effort',
    'invalid_argument',
    'unsupported_parameter',
    'missing_required_parameter',
]);
const RATE_LIMIT_TEXT = /\brate[\s_-]?limit|\btoo\s+many\s+requests\b|\b(?:tokens?|requests?)\s+per\s+(?:minute|second|hour|day)\b|\b(?:rpm|tpm)\b/i;
const QUOTA_LIMIT_TEXT = /\b(?:quota|usage[\s_-]?limit|credits?|budget)s?\b.{0,32}\b(?:exceeded|exhausted|reached|depleted)\b|\b(?:insufficient|out\s+of)\s+(?:quota|credits?|balance|budget)\b|\busage[\s_-]?limit\b/i;
const CONTEXT_OVERFLOW_TEXT = /\b(?:prompt|input|messages?|conversation)\s+(?:is\s+|are\s+)?too\s+long\b|\btoo\s+many\s+tokens\b|\b(?:context(?:\s+(?:length|window|size))?|token)\s+limit\s+(?:exceeded|reached)\b|\bexceeds?\s+(?:the\s+)?(?:token limit|context (?:window|length|size))\b|\bcontext window of \d+ tokens\b.*\brequest\b/i;
const AUTH_TEXT = /\b(?:invalid|expired|revoked|missing)\s+(?:api[\s_-]?key|access[\s_-]?token|bearer(?:\s+token)?|auth(?:entication)?(?:\s+token)?|credentials?)\b|\b(?:api[\s_-]?key|access[\s_-]?token|auth(?:entication)?\s+token|token|credentials?)\s+(?:is\s+|has\s+)?(?:invalid|expired|revoked)\b|\b(?:unauthori[sz]ed|authentication\s+(?:failed|error|required)|not\s+authenticated|forbidden)\b/i;
/** 从错误事件或 JSON 响应体中提取结构化错误码与类型。 */
function extractStructuredErrorCodes(record) {
    const raw = [record.code, record.type === 'error' ? undefined : record.type];
    const nested = isRecord(record.error) ? record.error : undefined;
    if (nested !== undefined) {
        raw.push(nested.code, nested.type);
        const deeper = isRecord(nested.error) ? nested.error : undefined;
        if (deeper !== undefined)
            raw.push(deeper.code, deeper.type);
    }
    const codes = [];
    for (const item of raw) {
        if (typeof item === 'string' && item.length > 0)
            codes.push(item);
    }
    return codes;
}
/** Specific codes and causes outrank transport status and generic wrapper words. */
function classifyErrorSemantics(codes, message, status) {
    const lower = codes.map(code => code.toLowerCase());
    const has = (set) => lower.some(code => set.has(code));
    if (has(PERMISSION_CODES) || /\bmodel_not_in_plan\b|\bpermission denied\b/i.test(message))
        return 'PERMISSION';
    if (has(CONTEXT_OVERFLOW_CODES))
        return CONTEXT_WINDOW_EXCEEDED_CODE;
    if (has(AUTH_CODES))
        return 'AUTH';
    if (has(RATE_LIMIT_CODES))
        return 'RATE_LIMIT';
    if (lower.some(code => INVALID_REQUEST_CODES.has(code) && code !== 'invalid_request_error'))
        return 'INVALID_REQUEST';
    if (/tool result is missing/i.test(message))
        return 'INVALID_REQUEST';
    if (/\b(?:parameter|field|argument)\s+[^\n]{1,60}\btoo\s+(?:long|large)\b/i.test(message))
        return 'INVALID_REQUEST';
    if (isContextWindowExceededError([...codes, message].join(' ')))
        return CONTEXT_WINDOW_EXCEEDED_CODE;
    if (/\b(?:tokens?|requests?)\s+per\s+(minute|second|hour|day)\b|\b(?:rpm|tpm)\b/i.test(message))
        return 'RATE_LIMIT';
    if (CONTEXT_OVERFLOW_TEXT.test(message))
        return CONTEXT_WINDOW_EXCEEDED_CODE;
    if (/\b(?:invalid|unsupported|missing|malformed)\s+(?:parameter|argument|field|value|input|request)\b|\badditional properties\b/i.test(message)) {
        return 'INVALID_REQUEST';
    }
    if (AUTH_TEXT.test(message) && !/\bforbidden\b/i.test(message))
        return 'AUTH';
    if (has(INVALID_REQUEST_CODES))
        return 'INVALID_REQUEST';
    if (RATE_LIMIT_TEXT.test(message) || QUOTA_LIMIT_TEXT.test(message))
        return 'RATE_LIMIT';
    if (status === 401 || status === 403)
        return 'AUTH';
    if (status === 429)
        return 'RATE_LIMIT';
    if (status === 400)
        return 'INVALID_REQUEST';
    if (status !== undefined)
        return status >= 500 ? 'SERVER' : 'HTTP_' + status;
    if (/\b(?:invalid|malformed|unsupported|required|must\s+be|too\s+(?:long|large))\b/i.test(message)) {
        return 'INVALID_REQUEST';
    }
    if (AUTH_TEXT.test(message))
        return 'AUTH';
    return 'SERVER';
}
export function streamErrorCode(event, message) {
    return classifyErrorSemantics(extractStructuredErrorCodes(event), streamErrorText(event) ?? message);
}
/** Decode HTTP errors once, so repair and classification see the same cause. */
export function httpFailure(status, body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    }
    catch { /* plain text */ }
    const codes = isRecord(parsed) ? extractStructuredErrorCodes(parsed) : [];
    const message = isRecord(parsed) ? streamErrorText(parsed)
        : typeof parsed === 'string' ? parsed : body.trim();
    const code = classifyErrorSemantics(codes, message ?? '', status);
    // Keep HTML/proxy pages out of the account manifest.
    return { code, message: message && !message.startsWith('<') ? message.slice(0, 2048) : undefined };
}
export function httpErrorCode(status, body) {
    return httpFailure(status, body).code;
}
/**
 * 该事件是否算「整轮产出了可用内容」：正文，或工具调用。
 *
 * `reasoning-delta` **不算**——它是思考过程。一轮只有 reasoning、既没有正文也
 * 没有工具调用时，宿主拿到的回合没有任何可用内容（见 issue #9）。
 *
 * 与 harness 自身的 `chunkHasVisibleText` 有意不同：那边把 reasoning 也算可见
 * （有些宿主把思考当内容展示），这里判的是**本网关能否交付一个可用回合**，
 * 口径必须更严——静默成功会让 agent loop 停在一个空回合上，且不会重试。
 */
export function gatewayEventHasVisibleOutput(event) {
    if (event.type === 'tool-call')
        return true;
    return event.type === 'text-delta'
        && typeof event.text === 'string'
        && event.text.trim() !== '';
}
/**
 * Translate one gateway stream event into one or more harness StreamChunks.
 * @returns an empty array when the event has no harness representation.
 */
export function eventToChunks(event, state) {
    const chunks = [];
    switch (event.type) {
        case 'text-start': {
            chunks.push({ type: 'block-start', index: state.blockIndex, blockType: 'text' });
            break;
        }
        case 'text-delta': {
            const text = typeof event.text === 'string' ? event.text : '';
            if (text.length > 0) {
                chunks.push({ type: 'text-delta', index: state.blockIndex, text });
            }
            break;
        }
        case 'reasoning-start': {
            chunks.push({ type: 'block-start', index: state.blockIndex, blockType: 'reasoning' });
            break;
        }
        case 'reasoning-delta': {
            const text = typeof event.text === 'string' ? event.text : '';
            if (text.length > 0) {
                chunks.push({ type: 'reasoning-delta', index: state.blockIndex, text });
            }
            break;
        }
        case 'tool-call': {
            const input = event.input ?? event.args ?? event.arguments;
            const declared = typeof event.toolCallId === 'string' ? event.toolCallId
                : typeof event.id === 'string' ? event.id
                    : '';
            const name = typeof event.toolName === 'string' ? event.toolName : '';
            const argumentsDelta = JSON.stringify(input ?? {});
            const id = resolveToolCallId(state, declared, `${name}\u0000${argumentsDelta}`);
            // undefined = 同一个调用的重复投递，丢掉（见 resolveToolCallId）。
            if (id === undefined)
                break;
            chunks.push({
                type: 'tool-call-delta',
                index: state.blockIndex,
                id: id,
                ...name.length > 0 ? { name } : {},
                argumentsDelta,
            });
            break;
        }
        // finish-step 是每个 step 的终态；finish 是整条流的终态。正常情况两者都到，
        // 但网关在某些路由/错误路径下只发 finish，因此两者都当终态处理，且只认第一个
        // ——否则一条完整的回答会因为缺 finish-step 被判成截断而整轮失败。
        case 'finish-step':
        case 'finish': {
            if (state.finished === true)
                break;
            state.finished = true;
            const usage = usageSummary(event);
            if (usage !== undefined)
                chunks.push({ type: 'usage', usage });
            const reason = event.finishReason ?? event.rawFinishReason ?? 'stop';
            chunks.push({ type: 'finish', reason: mapFinishReason(reason) });
            break;
        }
        // error / abort 由适配器转成 LlmError（要带上真实原因），这里不产出 chunk。
        case 'error':
        case 'abort': {
            break;
        }
    }
    return chunks;
}
/** Map the gateway finish-reason vocabulary to the harness FinishReason. */
function mapFinishReason(raw) {
    const reason = typeof raw === 'string' ? raw : 'stop';
    switch (reason) {
        case 'stop':
        case 'end_turn':
            return { kind: 'stop' };
        case 'tool_calls':
        case 'tool-calls':
            return { kind: 'tool-calls' };
        case 'length':
        case 'max_tokens':
        case 'max-output-tokens':
            return { kind: 'max-tokens' };
        default:
            return {
                kind: 'error',
                failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() },
            };
    }
}
function parseEventLine(line) {
    if (line.length === 0 || line.startsWith(':'))
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    return isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined;
}
/**
 * Parse a line-delimited JSON byte stream from `/alpha/generate` into events.
 * Lines are bare JSON objects (the gateway sends no `data:` SSE prefix).
 */
export async function* parseEventStream(stream) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += done ? '' : decoder.decode(value, { stream: !done });
            let newline;
            while ((newline = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                const event = parseEventLine(line);
                if (event !== undefined)
                    yield event;
            }
            if (done) {
                const tail = buffer.trim();
                const event = parseEventLine(tail);
                if (event !== undefined)
                    yield event;
                return;
            }
        }
    }
    finally {
        reader.releaseLock();
    }
}
/** Compatibility helper for callers that only need the message. */
export function gatewayErrorMessage(body) {
    return httpFailure(400, body).message;
}
