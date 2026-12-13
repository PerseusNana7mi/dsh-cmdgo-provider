# AGENTS.md

`dsh-cmdgo-provider` 是 CommandCode Go 套餐的 DSH 供应商插件。Go 订阅不支持 OpenAI 兼容的 Provider API（返回 403 `upgrade_required`），所有推理请求走 CLI 私有网关 `POST /alpha/generate`。

---

## 命令与构建环境

```bash
bun run build       # bash scripts/build.sh：tsc 编译 src/ -> lib/（不含手写的 lib/client.js）
bun run typecheck   # tsc -p tsconfig.json --noEmit（门禁，必须 exit 0）
bun run smoke       # 串行执行 10 个 scripts/smoke-*.mjs（全部 exit 0 通过）
```

- 项目无测试框架，回归验证全部由 `scripts/smoke-*.mjs` 完成。
- `smoke` 直接加载 `lib/` 产物，**修改 `src/` 后必须先 `build` 再 `smoke`**。
- `scripts/build.sh` 需要 `DSH_CHECKOUT` 指向含 `node_modules/@deepseek-ai/*` 的 DSH 宿主根目录（自动探测 `/opt/node/lib/node_modules/@deepseek-ai/dsh` 和 `$HOME/.dsh/checkout`），并将 peer 依赖及 `typescript` / `@types/node` 链接（Windows Git Bash 下退化为复制）到包内 `node_modules/`：

```bash
DSH_CHECKOUT=/path/to/dsh-host bun run build
```

- `smoke-settings-projection.mjs` 使用真实的 `@deepseek-ai/dsh-settings`，通过 `DSH_HOST_MODULES=/path/to/dsh-host/node_modules` 临时链接并在结束后自动清理；未设置该变量时会打印跳过并 exit 0（属预期行为）。
- **禁止提交** `node_modules/@deepseek-ai/` 下的链接或副本；也不要手动将 `cordis` / `dsh-settings` 链接到版本不一致的宿主树，否则会引发双份类型报错或运行时 realm 错乱。
- 若 `bun run` 报 `Cannot find module '@deepseek-ai/...'`，优先检查 `DSH_CHECKOUT` 与本地 `node_modules/@deepseek-ai/*` 链接。

---

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `src/protocol.ts` | 网关请求信封构建、工具调用配对、NDJSON 事件流解析与错误映射 |
| `src/adapter.ts` | `CommandCodeGoAdapter`：流式传输、账号故障转移、请求形状自愈、空回合守卫 |
| `src/index.ts` | 插件装配：settings 两代契约、供应商注册、图像附件解析、`/api/cmdgo/*` 路由 |
| `src/models.ts` | 公开目录扫描、Go 档位两层筛选、官方目录 effort/费率/模态解析 |
| `src/prefs.ts` | 用户偏好（模型黑名单、HUD 开关、主题），串行落盘至 `~/.dsh/cmdgo-prefs.json` |
| `src/pool.ts` | 多账号池（轮询、冷却、旧凭据收编） |
| `src/usage.ts` / `meter.ts` / `request-stats.ts` | 额度读取、单次调用计量、会话级缓存命中台账 |
| `src/oauth.ts` | `cmd login` OAuth 回调提取（本机临时 HTTP 服务） |
| `lib/client.js` | 手写 `__ModuleLoader__` 浏览器端 bundle（设置页与额度 HUD），**不经 tsc** |
| `scripts/smoke-*.mjs` | 10 个独立冒烟脚本 |
| `docs/` | 用户与开发文档（排错条目位于 `docs/troubleshooting.md`） |

---

## 强制约束

以下规则对应已知故障模式或协议硬要求，改动时不得违反。

### 协议与流式处理（`src/protocol.ts` / `src/adapter.ts`）

1. **工具调用与结果严格双射**：序列化前通过 `ToolPairing` 剔除孤儿 `tool-call`、孤儿 `tool-result` 与重复 ID，被剔除结果中嵌套的图片同步丢弃。
2. **工具结果连续发送**：并行工具调用附带图片或文本时，必须先输出连续的 `tool` 消息，再输出延后的 `user` 消息（`buildRequest()` 中的 `deferred` 队列），避免打断配对触发网关报错。
3. **兼容独立 `role: 'tool'` 消息**：配对前将 DSH 0.2.x 的独立 `role: 'tool'` 消息归一化为内部 `user` + `tool-result` 形态，同时保留对旧版嵌套 `tool-result` 的兼容。
4. **半截回答禁止重放**：`stream()` 一旦产出任意 chunk（`yielded = true`），后续错误必须直接上抛，不得切号重试或自愈重发。
5. **自愈与故障转移隔离**：
   - 形状自愈仅针对本轮请求中实际声明过的 `tool-call` ID，且**复用同一账号**（不消耗故障转移次数，最多 4 次）。
   - `INVALID_REQUEST`、`PERMISSION`、`CONTEXT_WINDOW_EXCEEDED` **禁止**加入 `FAILOVER_CODES`（仅 `AUTH` / `RATE_LIMIT` / `SERVER` / `TRANSPORT` 允许切号）。
   - 网关流内的 `error` / `abort` 事件必须作为真实终止原因抛出，不得被掩盖为 `STREAM_CLOSED`。
6. **空回合守卫**：仅含 `reasoning-delta`、无非空正文也无 `tool-call` 的回合，在终态到达时必须抛出 `EMPTY_RESPONSE`；已流出的 reasoning 保留，用量照常上报。
7. **CLI 请求指纹与会话 ID**：
   - 请求头（`User-Agent: commandcode/<ver>`、`x-command-code-version`、`x-cli-environment: production`、`x-taste-learning: false`、`x-project-slug: dsh-cmdgo`）对齐官方 CLI `1.31.0`，`User-Agent` 版本与 `x-command-code-version` 保持一致。
   - `x-session-id` 必须为 `sess_<16 位小写十六进制>`，按 harness `sessionId` 稳定派生（无 `sessionId` 时退回进程级常量）。

### 宿主装配与安全（`src/index.ts` / `src/prefs.ts`）

8. **HTTP 路由信任闸门**：`/api/cmdgo/*` 优先调用 `connection.requestRejection()`，服务缺席时回退 `browserTrustRejection()`；所有 `POST` 路由强制校验 `Content-Type: application/json`。
9. **Effect 作用域绑定**：`ctx.inject()` 回调内的 `effect` 必须挂在回调参数的作用域 `ctx`（如 `sctx` / `settingsCtx`）上，不得挂在外层 `ctx`，否则卸载时不会清理路由或配置注册。
10. **偏好串行落盘**：`CmdgoPrefs.persist()` 的「临时文件 + `rename`」必须串行挂在 `this.writing` 链尾，在真正轮到写入时（`writeNow()`）才生成 payload；单次失败需在链上隔离，避免阻塞后续保存。

### 前端 Bundle（`lib/client.js`）

11. **Hook 调用顺序**：组件内所有 `React.use*` 必须位于第一个条件 `return` 之前（`smoke-client.mjs` 对 `QuotaHudPill` 做静态断言，因桩环境不校验 Hook 计数）。
12. **CSS 选择器与 DOM 一致**：样式选择器必须匹配实际渲染树（例如 `.cmdgo-filter select`，而非 `.cmdgo-search select`），修改后通过 `smoke-client.mjs` 的渲染树断言验证。
13. **主题配色约束**：浅色 `--cmdgo-*` 变量视为冻结；深色覆盖块（`.cmdgo[data-cmdgo-theme=dark]`）必须覆盖全部浅色变量、将 `color-scheme` 设为 `dark`，且所有文字/背景组合达到 WCAG AA（对比度 ≥ 4.5）并不低于 `min(浅色对比度, 7)`。
14. **批量与单行防重入**：批量开关期间（`modelBusy === '*'`）需禁用所有单行开关；`toggleModel` 需用 `inflightModels` ref 做同步去重，防止双击竞态。

---

## 跨版本兼容（DSH 0.1.x / 0.2.x）

工作区 dev peer 指向旧版 `dsh-llm`，typecheck 通过不代表运行时兼容新版宿主。当前 `peerDependencies` 面向 DSH 0.1.x 与 0.2.x（尚不支持 0.3.x）。

| 兼容点 | 差异与处理方式 |
| --- | --- |
| **Settings 两代契约** | 0.1.5/0.1.6 使用 `settings.installSection`（自报 `NS`）；0.1.7+ 删除该方法，改为 `settings.configure({ auto: false }, ctx.fiber)` + volatile 表单投影，命名空间为 loader `entry.options.id`（`settingsNamespace()`）。运行时按方法存在性分派；`inject` 回调内的异常会被 cordis 静默吞掉，跳过或缺失分支必须输出 `warn`/`error` 日志。 |
| **Volatile 与 Cosmokit** | `.volatile()` 仅存在于 `@deepseek-ai/schemastery` 3.18.3+，按实例方法存在性探测。volatile 字段运行时为 `{ get() }` 持有器，用 `Symbol.for('cosmokit.volatile.write')` 解引用，**禁止静态 import `@deepseek-ai/cosmokit`**。 |
| **`loader/volatile-update`** | 0.1.7+ 的 volatile 配置原地更新、引用不变，按字符串监听 `loader/volatile-update` 以刷新缓存和重试策略注册。 |
| **图像附件请求形状** | `attachments.readImageRequest` 在 0.2.x 要求 `{ width, height, maxBytes }`（几何需与宿主 `requestImageDimensions()` 一致），在 0.1.x 要求 `{ maxPixels, maxBytes }`。先试新形状，仅在 `Image request (width\|height\|maxBytes)` 报错时回退旧形状，按 `attachmentId` 缓存；读取失败按 `attachmentId` 记一次 `warn` 日志，由协议层降级为占位文字。 |
| **旧 Peer 类型边界** | 旧 `dsh-llm` 类型不含 `role: 'tool'`，跨版本处显式 cast；`CallId`（≤ 0.1.1）在 0.1.2 改名为 `ToolCallId`，禁止静态导入，从 `StreamChunk` 推导 `ToolCallChunkId`。 |
| **Peer 范围写法** | 保持 `>=0.1.0-rc.6 <0.2.0 \|\| ^0.2.0-rc.1`。semver 中预发布版小于同号稳定版（下限需带 `-rc`），上限 `<0.2.0` 会在 0.2.0 正式版拒装；`dsh-app-boot` 检查 `@deepseek-ai/dsh*` 时启用 `includePrerelease: true`。 |

---

## 测试与维护建议

### 按改动选择回归脚本

改动行为时应同步补充对应脚本的断言，提交或发布前跑全套 `build && typecheck && smoke`。

| 修改文件 | 重点脚本 |
| --- | --- |
| `src/protocol.ts`、`src/adapter.ts` | `smoke-protocol.mjs`、`smoke-repair.mjs`、`smoke-empty-turn.mjs` |
| `src/models.ts` | `smoke-go-plan.mjs` |
| `src/index.ts` | `smoke-settings.mjs`、`smoke-settings-projection.mjs`、`smoke-image-target.mjs` |
| `src/meter.ts`、`src/request-stats.ts` | `smoke-meter.mjs`、`smoke-request-stats.mjs` |
| `lib/client.js` | `smoke-client.mjs` |

### 实践约定

- 涉及网关请求体或重试逻辑的测试，优先参照 `smoke-repair.mjs` 用假 `fetch` + 响应队列捕获实际发出的请求体，而非仅测内部辅助函数。
- 发布前确认 `bun run build && bun run typecheck && bun run smoke` 全部通过；版本号仅修改 `package.json`。
- 修复用户可感知的故障时，同步补充 `docs/troubleshooting.md` 对应条目；commit message 建议标明 issue 号与根因机制。
