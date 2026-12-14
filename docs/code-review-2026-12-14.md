# 核心代码审查与修复计划

2026-12-14 · 插件 `0.9.4` · [审查基线 8d23bdb](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/tree/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a)（含上游 PR #13）

**进度**　P0 的 A1 至 A3、P1 的 B1 至 B5 已在工作区修复并通过分版本回归，尚未发版。仍需完成桌面端真实授权与对话验收。下文保留审查基线的复现结果和建议顺序。

三份报告按根因和验收范围归并为 **13 项工作**。3 项影响新版适配，5 项直接影响现有账号或请求，另外 5 项可以分批改进。未发现基础语法错误。已复现重复请求，尚无证据表明网关重复扣款。

[修复顺序](#修复顺序) · [新版适配](#p0-新版适配) · [现有用户风险](#p1-现有用户风险) · [可靠性与界面](#p2-可靠性与界面) · [争议项](#争议项与兼容策略) · [验收](#回归与发布验收)

## 修复顺序

| 批次 | 建议交付内容 | 完成条件 |
| --- | --- | --- |
| 1 · 保护数据 | [B1 凭据引用](#b1-不同账号共用同一个凭据引用)、[B2 保存与登录](#b2-账号持久化与登录结果不一致) | 新增、移除、并发保存不损伤其他账号，失败能被用户看到 |
| 2 · 控制请求 | [B3 账号调度](#b3-故障转移漏选健康账号)、[B4 错误分类](#b4-流内错误分类引发无效重试)、[B5 工具历史](#b5-工具结果顺序跨轮冲突与无效自愈) | 故障转移不重复选同一账号，无效请求不换号，自愈前后请求内容确实改变 |
| 3 · 适配新版 | [A1 模块接口](#a1-加载与类型检查)、[A2 路由](#a2-设置页与-hud-路由)、[A3 图片](#a3-图片输入与已卸载图片) | 先验证各接口，再扩大 peer 范围，并在真实桌面端验收 |
| 4 · 稳定体验 | [C1 计量](#c1-调用计量与缓存口径)、[C2 目录](#c2-模型目录与插件卸载)、[C3 配置](#c3-偏好热配置与状态接口)、[C4 前端状态](#c4-前端异步状态与操作反馈)、[C5 样式](#c5-主题样式与旧文案) | 对照下文逐项回归。大规模拆分代码另行安排 |

优先级表示影响范围，批次表示建议合并顺序。P0 可以和前两批并行开发。已有 0.2 用户也会遇到 P1 问题，不必等待宿主迁移才修复。

**证据标记**　「复现」指本地模拟得到可观察的结果，「核对」指源码、类型、发布包或日志能够确认，「待证」指仍依赖真实流量、宿主行为或产品决策。下文的验收条件均为修复目标。来源列出提出相应问题的报告，合并项内的子问题不一定由三方同时发现。

## P0 新版适配

| 已完成 | 回归结果 |
| --- | --- |
| A1 加载与类型 | 取消对已移除导出的依赖，按宿主能力构造网关错误，六个 peer 增加 `^0.3.0-rc.1`。在独立的 `0.2.0-rc.2` 和 `0.3.0-rc.1` 发布包环境中，构建、类型检查、11 个冒烟脚本均通过，真实设置投影和写入校验已执行 |
| A2 本地路由 | 保留 `/api/cmdgo` 前缀，0.3 通过 `auth: 'required'` 和 owner 校验保护，旧版使用原闸门。在上述两版真实 WebServer、连接服务与模拟会话下，验证状态查询、拒绝未登录及跨站访问、POST 格式、卸载和重装 |
| A3 图片 | 统一尺寸和字节预算。用 `0.1.5-rc.3`、`0.2.0-rc.2`、`0.3.0-rc.1` 的本地附件服务验证横图、竖图、小图编码和重复读取。假网关验证并行工具图顺序、已卸载图零读取、取消时不发送 |

此轮未替换桌面端已安装的插件，未使用真实 OAuth 或生成额度。B4 中明确的 `MODEL_NOT_IN_PLAN` 权限分类随 A1 修复，其余错误分类仍待处理。

### A1 加载与类型检查

**核对、复现 · Codex、Gemini、Claude**　[package.json:54–59](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/package.json#L54-L59) · [src/index.ts:25](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L25) · [src/adapter.ts:505–535](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L505-L535)

- 本机安装日志明确记录插件与 `0.3.0-rc.1` 不兼容。六个 DSH peer 的范围均不匹配，`dsh-app-boot` 在加载前跳过整个 bundle。
- 单独放行版本后，ESM 链接仍会失败。新版 `dsh-llm` 不再导出 `assertUsableApiKey`。`normalizeApiKey` 在新版 `dsh-credentials` 中，旧版同包没有它。
- 另有两处类型错误。新版 `LlmError` 构造器需要 `BuiltinLlmFailureCode`，当前分类函数返回 `string`。`PERMISSION` 是插件自定义码。这是编译约束，不能据此断言运行时构造器直接报错。

**修复与验收**　统一封装密钥校验和错误构造，保留去除首尾空白、拒绝空值和非法字符的行为。新版自定义错误可用 `LlmError.fromFailure`，旧版保留兼容路径。分别检查两套 peer 的类型和运行时导出，保证权限错误不会转成 `AUTH`。最后才调整版本范围。

### A2 设置页与 HUD 路由

**核对 · Codex、Gemini、Claude**　[src/index.ts:692–736](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L692-L736) · [src/index.ts:849–860](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L849-L860)

新版仍注入 `connection`，但移除了 `requestRejection`。当前只检查服务是否存在，在业务 `try` 之前调用旧方法，会使状态、登录、账号管理和偏好接口一起失效。没有实测最终 HTTP 状态码。

**修复与验收**　优先使用宿主受保护的路由机制。若用 `connection.fetch.register`，按路径和方法注册，并验证别名、查询参数、正文和卸载行为。保留浏览器来源检查、身份要求、JSON 校验和注入作用域清理。覆盖合法访问、未登录、跨站、非 JSON、重复装卸。具体鉴权差异见[争议项](#争议项与兼容策略)。

### A3 图片输入与已卸载图片

**核对、复现 · Codex、Gemini、Claude**　[src/index.ts:887–921](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L887-L921) · [src/protocol.ts:317–353](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L317-L353)

| 附件实现样本 | 本次核对的参数 | 现有代码表现 |
| --- | --- | --- |
| [0.1.5-rc.3](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-attachment-local@0.1.5-rc.3/lib/index.js) | `maxPixels`、`maxBytes` | 缺少 `maxPixels`，真实错误文本不会触发现有回退 |
| [0.1.7-rc.2](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-attachment-local@0.1.7-rc.2/lib/index.js)、[0.2.0-rc.2](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-attachment-local@0.2.0-rc.2/lib/index.js) | `width`、`height`、`maxBytes` | 当前首选格式匹配。另核对的 0.2.1-rc.5、0.2.2-rc.5 相同 |
| [0.3.0-rc.1](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-attachment-local@0.3.0-rc.1/lib/index.js) | `width`、`height`、`maxImageBytes`、`imageTargetBytes` | 现有请求缺少后两项，校验失败后降级为占位文字 |

另一个独立问题影响现有版本。给 `buildRequest` 传入 `offloaded: true` 的图片后，模拟读取器仍被调用一次，请求体包含图片数据。0.2 和 0.3 的图片契约都要求此时发送占位说明。支持视觉的路由需要自己处理该标记。

**修复与验收**　统一生成目标尺寸和字节预算，保证 `imageTargetBytes ≤ maxImageBytes`，适配器 `imageRequestTarget()` 与实际读图使用同一策略。分别验证普通图、并行工具返回图、已卸载图和损坏附件。已卸载图必须零读取、零图片字节，普通图必须确实出现在假网关收到的请求中。传递取消信号，限制附件缓存和告警集合的容量。


## P1 现有用户风险

以下是修复后的回归记录。各小节随后列出修复前的行为，供后续维护时对照。

| 项目 | 已验证的行为 |
| --- | --- |
| B1 | 新账号使用独立随机 ID 和引用，冲突旧行暂停调度，重新授权不复用有争议的引用。两版环境各做 20 轮并发测试，每轮 10 个进程写入同一份临时清单，保留 10 个同名账号、不同凭据和全部冷却记录 |
| B2 | 后台冷却、增删和启停使用同一写入队列。模拟清单读写失败、回滚失败、中断移除、并发收编、登录取消、超时与卸载。设置页保留部分失败提示 |
| B3 | 假网关验证冷启动、不可用凭据、停用账号、重复密钥、并发轮询、末次失败冷却。全部冷却时只探测最早恢复的一个账号 |
| B4 | 对照 HTTP 与流内错误，验证结构化错误码、嵌套权限错误、上下文超限、普通参数错误与限流。分别核对请求次数及冷却记录 |
| B5 | 按回合配对，保留跨轮重名的有效调用。检查并行结果顺序、孤儿图过滤、带标点的完整 ID、同账号修复及流出内容后禁止重放 |

DSH `0.2.0-rc.2` 和 `0.3.0-rc.1` 均通过构建、类型检查及全部 14 个脚本，包含真实设置投影。打包后验证了模拟授权、保存失败后重试、故障转移、重启、移除和清空。测试使用模拟凭据和本机回调，未访问真实生成网关。

Windows 多进程测试曾出现重命名返回 `EPERM`，导致一条冷却记录未保存。修复后在持有清单锁期间对同一个临时文件做有限重试，未重复执行账号变更。上表的 40 轮均为修复后的结果。

### B1 不同账号共用同一个凭据引用

**复现 · Codex、Claude**　[src/pool.ts:59–62](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L59-L62) · [src/pool.ts:93–95](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L93-L95) · [src/pool.ts:192–210](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L192-L210)

用虚拟凭据服务依次添加 `ab` 与 `a-b`，账号 ID 不同，但 `refFor()` 去掉连字符后都指向 `TEST_AB`。清单有两行，凭据库只有一项。第二次写入覆盖第一次的值，移除其中一行后，另一行也无法读取密钥。

**修复与验收**　分离显示名和不可变账号标识。写入前同时检查 ID 与凭据引用是否冲突，并防止并发分配同一引用。已有唯一引用继续使用。遇到历史共享引用，先阻止覆盖或连带删除，提示重新授权。不能从一个剩余密钥还原两个原始密钥。

### B2 账号持久化与登录结果不一致

**复现、核对 · 三方**　[src/pool.ts:120–174](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L120-L174) · [src/pool.ts:265–295](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L265-L295) · [src/oauth.ts:106–146](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/oauth.ts#L106-L146) · [src/index.ts:509–546](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L509-L546)

| 操作 | 核对结果 | 验收目标 |
| --- | --- | --- |
| 停用后立即启用，延后第一笔写入的重命名 | 内存为启用，磁盘为停用。临时文件加重命名没有保证写入顺序 | 按文件串行写入，队列执行时取最新快照。重启后保留最后一次操作 |
| 模拟凭据保存失败 | 浏览器已收到成功，登录状态也为成功，池内账号数为 0 | 区分授权完成、凭据已保存、清单已落盘，失败可重试 |
| 同时发起两次登录 | 模拟绑定两个监听器，卸载后仍有一个未关闭。读取回调报错时也只拒绝等待中的 Promise | 并发请求共享同一次启动。取消、超时、读错和卸载都释放监听器与定时器 |
| 并发收编旧凭据 | 正常读取时只得到一个 `default`。模拟 `describe` 成功、`resolve` 抛错时出现两条。与新账号入池交错时也会追加 `default` | 收编操作互斥，提交前复查池是否为空和引用是否已存在 |

写入失败时清理本次临时文件，避免误删其他写入者的文件。账号移除目前会忽略 `unset` 失败，应反馈部分失败并允许恢复。偏好文件已串行写入，但仍可能吞错，见 C3。

### B3 故障转移漏选健康账号

**复现 · 三方**　[src/index.ts:471–499](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L471-L499) · [src/index.ts:939–959](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L939-L959) · [src/adapter.ts:336–372](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L336-L372) · [src/pool.ts:222–254](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/pool.ts#L222-L254)

| 模拟条件 | 当前结果 | 应有结果 |
| --- | --- | --- |
| 清单读取延迟，只有池内凭据 | 首次报 `MISSING_CREDENTIAL`，读完后成功 | 首次选择和启停操作等待清单就绪 |
| A 缺密钥，B 正常 | 第一次失败，下一次才选 B | 本轮直接跳过 A，尝试 B |
| A、B、C 均启用，依次返回 HTTP 429 | 一次复现为 A → B → B，C 未尝试 | 每个候选在本轮最多尝试一次 |
| 仅 A 启用，另两个停用，返回 HTTP 429 | A → A → A | 仅尝试 A 一次并记录失败 |

重试预算用的是池内总数。异步失败回调尚未完成就重新选账号，候选集合变化也会影响轮询游标。最后一次失败则直接抛出，没有记入冷却。

**修复与验收**　按请求跟踪候选和已尝试账号，用稳定的账号标识记账，先更新失败状态再选择下一个账号。验证单账号、末次失败、并发请求及全部冷却。明确全部冷却时是否允许探测一次，任何策略都不应重复选择本轮失败的账号。

### B4 流内错误分类引发无效重试

**复现 · 三方**　[src/protocol.ts:627–665](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L627-L665) · [src/adapter.ts:502–536](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L502-L536) · [src/adapter.ts:613–626](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L613-L626)

在三个模拟账号上，HTTP 200 后首条 NDJSON 事件为 `error`。以下次数是适配器发出的请求数，未计入宿主外层重试。

| 错误文本 | 当前分类 | 次数 | 目标 |
| --- | --- | ---: | --- |
| `maximum context length exceeded` | `RATE_LIMIT` | 3 | `CONTEXT_WINDOW_EXCEEDED`，仅一次 |
| `MODEL_NOT_IN_PLAN` | `SERVER` | 3 | `PERMISSION`，仅一次 |
| `forbidden: MODEL_NOT_IN_PLAN` | `AUTH` | 3 | `PERMISSION`，仅一次 |
| `Invalid API key` | `INVALID_REQUEST` | 1 | 准确识别失效凭据，按策略选择其他可用账号 |

**修复与验收**　统一 HTTP 与流内分类，先看结构化错误码，再判断具体语义，最后匹配宽泛关键词。分别断言故障码、请求数、账号顺序和冷却状态。避免把普通参数过长一律当成上下文超限。不能由模拟请求次数推断实际扣款。

### B5 工具结果顺序、跨轮冲突与无效自愈

**复现 · Codex、Gemini**　[src/protocol.ts:213–265](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L213-L265) · [src/protocol.ts:378–423](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L378-L423) · [src/protocol.ts:458–505](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L458-L505) · [src/adapter.ts:342–368](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L342-L368)

1. 在 A、B 的结果之间加入重复或孤儿结果，会得到 `assistant → tool A → user "" → tool B`。自愈删除首对时也会留下空 `user`。应跳过过滤后变空的消息，等连续的工具结果全部发完，再发送关联图片。
2. 两轮都缺 ID 时可分别生成 `call-1`，全局去重只保留第一次的结果。若陈旧结果先于同 ID 调用出现，还可能保留错误结果。按调用所在轮配对，必要时对两侧一致重命名，保留不同回合的有效内容。
3. 原历史声明 A、B，只有 A 有结果。B 已在发送前删除，但网关点名 B 后，适配器仍按原历史触发一次自愈。实测两次请求体相同。另有句末句号被当作 ID 一部分的情况。

**修复与验收**　只对最终发出的调用执行修复，并确认重发内容发生了预期变化。真正需要修复时沿用同一账号。已流出任意 chunk 后禁止自动重发。测试要比较完整角色顺序、调用与结果内容、图片位置和实际请求次数，不能只检查 ID 集合。


## P2 可靠性与界面

### C1 调用计量与缓存口径

**复现、待证 · 三方**　[src/adapter.ts:512–564](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/adapter.ts#L512-L564) · [src/protocol.ts:593–615](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/protocol.ts#L593-L615) · [src/meter.ts:119–185](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/meter.ts#L119-L185) · [src/meter.ts:205–258](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/meter.ts#L205-L258)

- HTTP 200 后立即收到限流错误，测试中计量已经加一，最后一次失败计数却为零。把「网关接受」「完成一次有效回答」「有用量上报」分开记录。成功清除冷却的时机应与 B3、B4 一起修复。
- 磁盘余额基线为 10，待归因 1 次，重启首个快照为 9。复现结果为消耗 0、待归因仍为 1。首次计算要等待基线加载，写入要串行，卸载时应等待最后一次刷新完成。现有 `dispose()` 只取消延迟保存。
- 只有推理的空回合中，`onRequestUsage` 收到了用量，宿主流只收到推理片段，随后抛出 `EMPTY_RESPONSE`。保留已输出的推理，不发送成功终态。补测宿主重试与用量汇总，保证每笔上报只计算一次。

**待证**　总输入 100、读 60、写 10 且缺少 `noCacheTokens` 时，当前汇总为 40 + 60 + 10。若总输入已包含写入，结果会多 10。需用脱敏的网关样本核实字段语义。自愈前一次失败是否计费也没有证据。暂不按「每轮成功才计一次」改写估算公式。

### C2 模型目录与插件卸载

**复现、核对 · 三方**　[src/models.ts:502–510](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/models.ts#L502-L510) · [src/index.ts:1045–1072](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L1045-L1072) · [src/index.ts:1120–1209](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L1120-L1209)

公开列表未设置应用层超时。同步期间卸载插件，暂停的请求恢复后，模拟环境仍收到两次目录通知，且重新安排了 15 分钟定时器。另一次测试中，第二次套餐表下载失败，已知价格消失，模型从 Auto、Low 恢复为全部通用档位。

**验收**　首扫有超时与退避。卸载取消在途任务，完成或失败都不再发布或调度。首次可先发布基础目录，后续刷新保留上次有效的费率、档位和图片能力，成功后再替换。

### C3 偏好、热配置与状态接口

**复现、核对 · 三方**　[src/index.ts:335–411](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L335-L411) · [src/index.ts:431–435](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L431-L435) · [src/index.ts:592–650](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L592-L650) · [src/prefs.ts:136–172](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/prefs.ts#L136-L172)

| 问题 | 复核结果与处理建议 |
| --- | --- |
| 首次目录忽略隐藏偏好 | 延迟读取偏好，第一次列出隐藏模型，加载后不再广播。让 `listModels()` 等待首次加载，保持 `apply()` 同步注册 |
| 偏好写入失败仍报成功 | 模拟写失败，主题接口仍返回 `200 / ok: true`。让失败传到调用端，回滚相应字段或明确提示未保存，后续写入仍需可用 |
| 热配置只更新一部分 | `plainConfig()` 每次复制对象，按引用判断的缓存无法命中。`AccountPool` 又固定了启动时的主引用。按有效值刷新，修改 `apiKeyEnv` 后新账号使用新引用，已有账号保留原引用 |
| 状态接口连带失败 | 模拟主引用 `describe` 抛错，整个 `/status` 返回 500。单独报告凭据错误，保留其他可读状态。主凭据合成行要与可用数口径一致 |
| 额度刷新目标不准确 | 不存在的 ID 会回退到主凭据并返回 `refreshed: 1`。显式错误 ID 应报告未找到，区分尝试刷新与成功刷新。见 [src/index.ts:774–790](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/index.ts#L774-L790) |

### C4 前端异步状态与操作反馈

**核对 · 三方**　[lib/client.js:573–591](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L573-L591) · [lib/client.js:1005–1082](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L1005-L1082) · [lib/client.js:1125–1169](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L1125-L1169) · [lib/client.js:1638–1719](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L1638-L1719)

- 首次状态查询失败被吞掉，页面可能停在骨架屏。后续成功轮询又清除操作错误。区分加载、刷新、操作三种状态，保留服务端具体错误，避免把业务 404 一律显示成路由缺失。
- 会话切换和 HUD 开关共用快照却未立即刷新。轮询间隔为 15 秒，旧响应还可能晚到。按会话和请求序号丢弃过期响应。主题保存失败只回滚主题字段，不能覆盖新的账号和额度。
- 缓存字段存在但输入总量为零时，胶囊可能显示 `NaN%`。与面板共用有效性判断。费率缺失与明确为零也应分开，当前解析两者都得到 0，列表和悬停文案不一致。见 [src/models.ts:297–310](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/src/models.ts#L297-L310)。
- 单个移除有确认，清空整个账号池却没有。为清空增加二次确认和失败反馈。筛选后批量操作逐项保存，先展示进度与部分失败，再考虑合并写入及目录通知。不能扩大筛选范围。

### C5 主题、样式与旧文案

**核对 · Gemini、Claude，Codex 复算**　[lib/client.js:89–95](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L89-L95) · [lib/client.js:172–175](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L172-L175) · [lib/client.js:1026–1044](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L1026-L1044) · [lib/client.js:1247–1254](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/lib/client.js#L1247-L1254)

- 等待圆点的 CSS 要求 `dot-wait` 位于根节点，实际挂在标题区。深色滑块引用卡片色，未使用专用变量。按实际声明的透明度和纯色背景估算，副标题和元信息对比度约 3.77 和 3.35，低于仓库设定的 4.5。该计算未包含扫描线和真实渲染效果。
- 新版宿主通过 `ctx.on('theme/change', …)` 订阅。当前尝试 `themes.on` 并降级轮询，依赖整个快照会频繁重建监听。按主题偏好订阅，避免每次渲染重写样式表，去除重复的厂家标签规则。
- 胶囊实际在会话头部。更新「模型选择器左侧」及「需要宿主 0.8.0 / 0.9.0」等旧提示，明确版本指向插件后端。验证等待、冷却、停用和深色开关的真实 DOM 与计算样式。


## 争议项与兼容策略

**最低版本暂时保留。** 社区版源码已增加 0.3.x 范围。完整回归覆盖 0.2 和 0.3 各一个预发布版本，0.1.5 只验证了真实附件服务，旧设置接口通过模拟验证。

| 分歧 | 复核结论 |
| --- | --- |
| 0.1.x 都用旧图片参数吗 | 两个已核对的 0.1 预发布版就有不同接口。0.1.5-rc.3 实际报 `Image request maxPixels…`，插件正则只识别宽、高、`maxBytes`。0.1.7-rc.2 已用宽高参数。不能按次版本统一推断 |
| 0.2 与 0.3 能否共用图片参数 | 已核对的校验器只读取各自字段，混合对象通过字段校验有依据。完整编码、缓存键与实际图像投递仍需双版本验证 |
| 有 `fetch.register` 或 `peer` 就能跳过鉴权吗 | [0.2 的连接服务](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-client-connection@0.2.0-rc.2/lib/index.js)也有 Fetch 注册接口。[0.3 实现](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-client-connection@0.3.0-rc.1/lib/index.js)在共享通道的精确路由上还检查 owner 身份。单凭方法存在或收到任意 peer 都不足以判定访问权限。仅在缺少连接服务的既有场景保留本机回环防护 |
| 停止支持 0.1 后，旧工具结果能否直接删 | 暂留嵌套 `tool-result` 的输入兼容。新版类型不含该块，仍不能证明旧会话和导入历史都已转换。先用历史样本验证。独立 `role: 'tool'` 归一化仍必需 |
| 哪些旧分支可删 | 仅在正式提高最低版本后，才删除 `installSection`、旧图片策略回退和对应旧测试。可收窄 `tool` 相关类型断言，保留零运行成本的 ID 类型推导。同步更新依赖范围、配置说明与测试 |
| 哪些必须保留 | `configure`、条目 ID、volatile 解引用与更新监听、凭据服务缺席时的环境读取仍有用途。旧单密钥收编属于用户数据迁移。清空后环境变量仍存在时可能再次收编，应明确提示 |
| 还有哪些新版接口已失效 | 暂未发现供应商注册、设置投影、三个 UI 插槽或 `__ModuleLoader__` 消失。主题订阅问题单列在 C5。避免因个别接口变化重写整套装配 |

**可后置的整理**　核对客户端依赖声明、`cosmokit` peer 的实际用途和仓库元数据。额度接口与生成接口的请求头不同，公开目录也固定使用独立地址，目前无证据证明这些差异会造成故障。先补测试，再考虑拆分 `src/index.ts`、`src/protocol.ts` 与手写客户端。

## 回归与发布验收

### 先修正测试盲区

- [x] [scripts/smoke-repair.mjs:40–44](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/scripts/smoke-repair.mjs#L40-L44) 已拆分「已过滤则只发一次」和「已发送才修复」两例，对照首发与重试的调用、结果及图片。
- [x] [scripts/smoke-image-target.mjs:153–161](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/scripts/smoke-image-target.mjs#L153-L161) 已改用实际版本的校验字段和错误文本，检查已卸载图零读取和最终网关请求体。
- [x] [scripts/smoke-settings.mjs:255–271](https://github.com/PerseusNana7mi/dsh-cmdgo-provider/blob/8d23bdb2ef71e36cb8b9319f03e00e0a9294a62a/scripts/smoke-settings.mjs#L255-L271) 已用宿主相同的 semver 选项验证支持与拒绝样本。设置和图片脚本在调用 `apply()` 前已替换 `fetch`。
- [x] 新增账号池与 OAuth 测试，使用内存凭据、可控的读写完成顺序和虚拟监听器。覆盖 B1 至 B4 的失败路径。验证最后一次失败、禁用账号、重启恢复、并发登录和失败后再次保存。
- [ ] 对空回合分别断言插件用量回调、宿主事件序列和最终错误。补测跨会话乱序响应、主题回滚和实际生效的 CSS，不能只检查变量定义。

### 审查基线的验证范围

| 已做 | 证据边界 |
| --- | --- |
| Codex、Gemini、Claude 三份报告逐项对照 | 同一原因引出的 UI 症状、错误日志和缺失测试合并记录。优先采用实际请求体、模拟结果与版本实现 |
| 工作区 DSH `0.2.0-rc.2` 类型检查、JS 语法检查 | 通过。对照本机 `0.3.0-rc.1` 源码做内存类型检查，出现 1 处缺失导出和 2 处错误码类型不匹配。尚未用正式新版 peer 完整构建 |
| 基线只读测试 | 8 个脚本、265 项断言通过。会写临时文件或创建链接的计量和真实设置投影脚本未在该轮运行。合并 PR 时曾在独立 0.2 环境运行全部 10 个脚本 |
| 补充核验 | 使用假网关、虚拟凭据和内存文件系统。对照本地宿主源码及校验过完整性的公开 npm 发布包。未使用真实账号发起生成，未测量实际扣费，未完成新版桌面端端到端验证 |

### 建议的发布条件

1. **先验证失败，再修复**。按 B1 至 B5 补用例，保留可复现的输入和预期输出。不要把修复前的错误行为固化为通过条件。
2. **分别验证宿主**。按[开发指南](development.md#构建与测试)在每个支持版本的独立依赖环境中依次构建、检查类型、运行 smoke。检查真实设置投影是否实际执行，记录跳过原因。
3. **最后验证桌面端**。不借助版本豁免，验证冷启动、授权与失败提示、模型显隐、HUD、图片、并行工具调用和插件卸载。记录测试版本与结果后，再发布相应兼容声明。
