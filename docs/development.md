# 开发指南

[项目首页](../README.md) · [接口参考](api.md) · [排错](troubleshooting.md)

以下命令在[仓库源码](https://github.com/PerseusNana7mi/dsh-cmdgo-provider)根目录执行。安装使用插件请直接看[快速开始](../README.md#快速开始)。

## 构建与测试

准备 Node.js、Bun、Bash 和一份含有 `node_modules/@deepseek-ai/` 的兼容 DSH 宿主目录。构建需要 TypeScript 和 `@types/node`。版本范围测试还需要开发依赖 `semver`，按宿主的 `includePrerelease: true` 规则判断。

```bash
export DSH_CHECKOUT="/path/to/dsh-host"
export DSH_HOST_MODULES="$DSH_CHECKOUT/node_modules"

bun run build
bun run typecheck
bun run smoke
```

- `DSH_CHECKOUT` 指向宿主根目录。`scripts/build.sh` 会将缺少的 peer 依赖链接或复制到本地 `node_modules/`。不要提交这些依赖，也不要混用两套 Cordis 和 settings。
- `DSH_HOST_MODULES` 指向同一份宿主的 `node_modules/`，供真实设置投影测试使用。未设置或依赖无法解析时，该项会输出「跳过」。验证设置页时请确认它实际执行。
- **先构建，再跑 smoke**。测试直接读取 `lib/`。其中 `lib/client.js` 是手写的浏览器 bundle，TypeScript 不会生成或检查它。

### 按改动选择回归测试

`bun run smoke` 串行执行 14 个脚本。开发时可以先运行相关脚本，例如 `node scripts/smoke-repair.mjs`。修改行为时同步补断言，发布前再完整运行上面的三条命令。

| 修改位置 | 重点验证 | `scripts/` 下的脚本 |
| --- | --- | --- |
| `src/protocol.ts`、`src/adapter.ts` | 实际请求体、流式事件、自愈与空回答 | `smoke-protocol.mjs`、`smoke-repair.mjs`、`smoke-empty-turn.mjs` |
| `src/models.ts` | Go 套餐筛选与覆盖 | `smoke-go-plan.mjs` |
| `src/index.ts` | 设置、真实投影、HTTP 鉴权、凭据校验和卸载 | `smoke-settings.mjs`、`smoke-settings-projection.mjs`、`smoke-routes.mjs` |
| `src/images.ts`、`src/protocol.ts` | 图片预算、取消、已卸载图片和实际请求体 | `smoke-image-target.mjs` |
| `src/pool.ts`、`src/oauth.ts` | 凭据冲突、写入与回滚、回调和卸载 | `smoke-pool.mjs`、`smoke-oauth.mjs` |
| `src/adapter.ts`、`src/index.ts`、`src/pool.ts` | 真实插件装配、账号顺序、冷却和重试上限 | `smoke-failover.mjs` |
| `src/meter.ts`、`src/request-stats.ts` | 额度变化与缓存聚合 | `smoke-meter.mjs`、`smoke-request-stats.mjs` |
| `lib/client.js` | 设置页和 HUD 渲染 | `smoke-client.mjs` |

修改网关请求时，用假 `fetch` 捕获真正发出的请求体。`smoke-repair.mjs` 中的响应队列可以模拟先报错、后成功的情况，验证重试次数和账号选择。

## 发布 GitHub Release

普通推送到 `main` 不发版。先完成上面的回归检查，再把 `package.json` 的 `version` 改为新版本并推送到 `main`。版本号不带 `v`，例如 `0.9.5` 或 `0.9.5-rc.1`。

1. 打开 [Actions → Release](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/actions/workflows/release.yml)，点击 **Run workflow**，选择 `main`。
2. **预览**时保持复选框未选中。运行摘要展示中文更新日志，`release` 构件包含插件安装包、`SHA256SUMS` 和 `release-notes.md`，保留 14 天。预览不会创建标签。
3. **发布**时勾选发布选项再运行。工作流会为验证过的提交创建 `v<version>` 标签，发布到 [Releases](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/releases)，并上传 `.tgz` 和校验文件。带 `-rc.1` 等预发布标识的版本会标为 Pre-release，不设为 Latest。流程不会发布到 npm。

也可以直接推送一个与 `package.json` 一致的版本标签触发发布，两种方式选其一。请只推送本次的标签，避免把本地保留的上游旧标签推回 Fork。已有标签指向其他提交时，工作流会停止。

工作流分别在 DSH `0.2.0-rc.2` 和 `0.3.0-rc.1` 下构建、检查类型、执行完整回归，核对已提交的 `lib/`。两组均通过才发布。依赖版本组合见 [ci-install.sh](../scripts/ci-install.sh)。

### 更新日志从哪里来

[release-notes.mjs](../scripts/release-notes.mjs) 从已发布、已合并且版本低于本次的标签中选择最高版本作为起点。正式版只与之前的正式版比较，预发布版也会考虑之前的预发布版。首版从社区接手前的上游提交 `9cc55bf` 开始。

工作流按主线提交生成条目，合并的 PR 只列一次。建议用 `feat:`、`fix:`、`perf:`、`docs:` 加简短说明作为提交标题或 PR 标题。其余提交归入「其他变更」。

## 宿主装配

`cordis.patch.yml` 插入条目 `cmdgo-provider`。`src/index.ts` 注册供应商 `commandcode`，客户端通过 `package.json` 里的 `dsh.client` 装配。

### 设置与模型目录

DSH 0.1.5 和 0.1.6 使用 `installSection`。从 0.1.7 开始，插件使用 `configure({ auto: false })` 和带 `volatile` 标记的字段。`settingsNs` 跟随 loader 条目 ID，配置原地更新时通过 `loader/volatile-update` 刷新注册信息。

插件先注册适配器，再异步扫描模型。模型 ID、名称或思考档位变化时，`registration.replace([PROVIDER])` 会触发 `llm/adapters-updated`，使客户端丢弃旧目录。仅更新图片能力时无需重载列表。

### 账号池和登录

账号 ID 和凭据引用在创建时随机分配，既有账号沿用清单中保存的 ID 和引用。历史共用凭据的记录即使只剩一行，也保留冲突标记。重新登录会跳过冲突记录，避免把新授权绑定到错误的账号。

同一进程按清单路径排队。跨进程写入时独占 `cmdgo-accounts.json.lock`，重新读取清单后才修改，再通过独立临时文件和重命名提交。清单只在文件不存在时按空池处理。新增账号写清单失败会尝试撤销刚写入的密钥。移除时先持久化待清理标记，再删除对应密钥，最后清理记录。中断时可在设置页重试。

### 用户偏好

`src/prefs.ts` 中的 `CmdgoPrefs` 把模型可见性、HUD 开关和主题写入同一文件。写入按顺序执行，每次轮到写入时再生成快照，避免旧快照覆盖较新的操作。各字段和路径见[偏好接口](api.md#模型和外观偏好)。

只有 `listModels()` 过滤隐藏项。`resolveModel()` 和已有会话的请求仍可使用隐藏的模型。设置页通过 `/status` 获取完整目录，以便随时恢复显示。费率由 `src/models.ts` 解析，随状态快照提供给前端。

### 界面与路由

| 组件 | DSH 插槽 |
| --- | --- |
| 登录面板 | `settings.section` |
| 会话右上角的额度入口 | `conversation.session.header.utilities` |
| 展开的额度面板 | `shell.overlay` |

Web 路由的 effect 绑定在 `webServer` 注入回调的上下文中，确保插件卸载时撤销注册。详情见[本地路由](api.md#本地路由)。

### 图片附件

`src/images.ts` 为适配器的 `imageRequestTarget()` 和附件服务的 `readImageRequest()` 生成同一份目标参数。0.1.5 读取 `maxPixels` 和 `maxBytes`，0.1.7 与 0.2 读取宽高和 `maxBytes`，0.3 读取宽高、`maxImageBytes` 和 `imageTargetBytes`。每张图最多 640,000 像素，首选和最大编码大小均为 1 MiB。

已标记 `offloaded` 的图片只发送占位文字。其余图片随请求传递取消信号，成功后以 data URL 发送。读取失败时保留占位说明，按最近 128 个失败附件去重告警。取消请求会停止发送。

切换宿主版本时，先核对版本声明，再核对实际运行时导出和服务方法。工作区旧 peer 的类型检查通过，无法证明新版宿主能加载插件。当前已知限制见[版本兼容性](troubleshooting.md#版本兼容性)。

## 网关协议与会话

`src/protocol.ts` 的 `buildRequest()` 构造 CLI 请求体，`config.environment` 使用 `<平台>-<架构>` 字符串。`src/adapter.ts` 将请求发往 `POST /alpha/generate`，按行解析 NDJSON 响应。

0.9.4 的请求头以 CLI `1.31.0` 为基准。`User-Agent` 使用 `commandcode/<版本>`，版本与 `x-command-code-version` 一致。其余固定字段包括 `x-cli-environment: production`、`x-taste-learning: false` 和 `x-project-slug: dsh-cmdgo`。

从插件 0.9.0 开始，`x-session-id` 使用 `sess_` 加 DSH 会话 ID 的 SHA-256 前 16 位小写十六进制字符。同一会话续写与重试会复用标识，未提供会话 ID 时使用进程级随机值。稳定的标识有助于上游复用缓存，实际命中情况见[缓存台账](usage.md#缓存台账)和[上游问题 #6](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/6)。

## 工具调用与结果配对

1. **归一化历史**。将 DSH 0.2 及以后的独立 `role: 'tool'` 消息转换为内部 `user` 消息中的 `tool-result` 块。保留 `toolCallId`、错误状态和图片，兼容旧版嵌套结果。
2. **发送前配对**。每个 `tool-call` 必须恰好对应一个同 ID 的结果，反过来也一样。只在调用所属轮次配对。同轮重复项保留第一对，跨轮同名调用和结果一起重命名。被剔除的结果中若含图片，也一并剔除。
3. **连续发送工具结果**。并行工具都返回图片时，消息顺序应为 `assistant → tool → tool → user → user`。先发完连续的工具结果，再补发图片或附带文字，避免打断配对。
4. **接收时去重**。网关缺少调用 ID 时按块下标生成 `call-<index>`。同 ID、同载荷的重复投递直接忽略。同 ID、不同载荷的调用追加 `-2`、`-3` 等后缀，避免丢掉真实操作。

## 重试与故障转移

**一旦向宿主输出任意 chunk，适配器就不再自动重发该轮。** 在此之前，两类重试分别计数。

| 触发条件 | 行为 | 上限 |
| --- | --- | --- |
| 网关报告工具结果缺失，点名的 ID 在本次实际发送的请求体中且未处理过 | 从待重发的历史中移除该调用及其结果，沿用同一密钥，记录 `[cmdgo] 请求形状自愈` | 最多 4 次修复，不占用切换账号的次数 |
| `AUTH`、`RATE_LIMIT`、`SERVER`、`TRANSPORT` | 允许[重新选择账号](accounts.md#请求如何分配)，对失败账号记录冷却 | 含首次在内最多 4 个不同密钥，最后一次失败也记录冷却 |
| `INVALID_REQUEST`、`PERMISSION`、`CONTEXT_WINDOW_EXCEEDED` | 不切换账号。先修正请求、确认套餐或缩短上下文 | 无账号重试 |

### 流式终止

- `finish-step` 或 `finish` 任一到达即可结束，首个终态生效。有用量数据时先记入台账。
- 有效输出至少包含非空白的 `text-delta` 或一次 `tool-call`。只有 `reasoning-delta` 时保留已显示的推理内容，抛出 `EMPTY_RESPONSE`，不再发出成功的 `finish`。
- `error` 保留网关错误原因，`abort` 映射为 `ABORTED`。没有终态就断开时抛出 `STREAM_CLOSED`，并报告收到的事件数。

## 实现参考

上游开发过程中参考了 [MAXeaglet/commandcode-proxy](https://github.com/MAXeaglet/commandcode-proxy)、[peach0x33a/cmdcode2api](https://github.com/peach0x33a/cmdcode2api) 和 [jiesou/dsh-commandcode-go-provider](https://github.com/jiesou/dsh-commandcode-go-provider)。
