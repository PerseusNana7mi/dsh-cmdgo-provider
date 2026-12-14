# 接口参考

[项目首页](../README.md) · [开发指南](development.md) · [凭据与权限排错](troubleshooting.md#凭据与权限)

插件有三个不同的通信入口。设置页和会话面板请求 DSH 的本地路由，浏览器授权结果发送到临时回调端口，模型请求由 DSH 宿主发往 Command Code。

## 本地路由

以下路径相对于 DSH 的服务地址。POST 请求使用 `Content-Type: application/json`，无需参数时发送 `{}`。账号操作使用 `accounts[].id`，请勿把密钥当作 ID 传入。

| 方法 | 路径 | 参数和结果 |
| --- | --- | --- |
| GET | `/api/cmdgo/status` | 获取状态快照。可选查询参数 `sessionId` 用于查找本会话的缓存行 |
| POST | `/api/cmdgo/login` | 启动授权，返回 `authUrl` 和 `callbackUrl`。等待期间重复调用返回同一地址 |
| POST | `/api/cmdgo/cancel` | 取消正在等待的登录，释放回调端口 |
| POST | `/api/cmdgo/account/toggle` | `{"id":"acct","enabled":false}` 停用指定账号，改为 `true` 启用 |
| POST | `/api/cmdgo/account/remove` | `{"id":"acct"}` 移除单个账号，并尝试删除对应的存储凭据 |
| POST | `/api/cmdgo/usage/refresh` | `{"id":"acct"}` 刷新单个账号，`{}` 刷新全部，返回目标数量 `refreshed` |
| POST | `/api/cmdgo/logout` | **清空整个账号池**，返回移除数量 `removed`。池为空时尝试清除主凭据 |

单个移除返回 `keyRemoved`。若保留共享或只读凭据，成功响应会包含 `warning`。清空部分失败时返回 HTTP 500，`removed` 表示成功移除的数量，`failures` 列出失败的账号 ID 和原因。请重新读取状态再重试。

成功响应包含 `ok: true`。失败响应通常包含 `ok: false` 和 `error`。例如，启停接口在账号不存在或状态未变化时都返回 `404`。刷新额度时若没有匹配的账号，0.9.4 会尝试刷新主凭据。`refreshed` 只表示尝试刷新了多少个目标，实际结果见后续快照。

### 模型和外观偏好

以下接口都使用 POST。成功响应将 `hiddenModels`、`hudEnabled` 和 `theme` 与 `ok` 一起放在顶层。读取状态时，这三个字段位于 `prefs` 内。

| 路径 | JSON 请求体示例 | 效果 |
| --- | --- | --- |
| `/api/cmdgo/model/toggle` | `{"id":"z-ai/glm-5.3-flash","hidden":true}` | 隐藏一个模型，改为 `false` 恢复。缺少 ID 返回 `400` |
| `/api/cmdgo/model/hide-all` | `{}` | 隐藏当前已同步的全部模型 |
| `/api/cmdgo/model/show-all` | `{}` | 清空所有隐藏记录 |
| `/api/cmdgo/hud/toggle` | `{"enabled":false}` | 隐藏会话头部的额度胶囊，改为 `true` 恢复 |
| `/api/cmdgo/theme/set` | `{"theme":"dark"}` | 设置 `light`、`dark` 或 `system`，其他值返回 `400` |

搜索和厂家筛选发生在客户端。只修改筛选结果时，前端逐个调用 `/model/toggle`，避免全量接口改变筛选范围之外的模型。

## 状态快照

`GET /api/cmdgo/status` 也可通过 `GET /api/cmdgo` 访问。它返回已缓存的额度，过期时安排后台刷新。首次查询可能还没有 `usage`。

| 字段 | 含义 |
| --- | --- |
| `provider`、`modelCount`、`catalogError` | 供应商 ID、已同步模型数量、最近一次目录同步错误 |
| `models`、`pricing` | 完整模型 ID 列表（含隐藏项）以及按 ID 索引的每百万 token 费率 |
| `prefs` | 隐藏的模型 ID 数组、额度胶囊开关和设置页主题 |
| `credentialRef`、`credentialConfigured`、`credentialSource` | 主凭据的引用、配置状态和来源。池内每个账号另有自己的凭据 |
| `login` | 登录状态。等待中包含登录与回调地址 |
| `accounts[]` | 账号 ID、标签、凭据引用、启停和冷却状态、失败信息与额度快照。`needsReauth` 表示历史凭据冲突，`removing` 表示待清理，两类记录均不参与调度 |
| `activeAccounts` | 已启用且冷却结束的池内账号数。是否配有密钥另看 `accounts[].configured` |
| `meter` | 计量样本、归因调用数、单次消耗和是否达到估算门槛 |
| `cache` | `last`、`total`、`sessions`，传入会话 ID 且命中时还会有 `current` |

主凭据可用但账号池仍为空时，`accounts` 可能含有 `synthetic: true` 的只读行。客户端不应对它提供启停或移除操作。计量和缓存字段的计算方式见[额度与缓存](usage.md)。

> [!CAUTION]
> 状态快照不含明文 API Key，但可能包含有效的登录地址、账号名和错误信息。不要公开完整响应。

## 访问控制

插件在 `webServer` 上注册受保护的 `/api/cmdgo` 前缀，卸载时撤销注册。

- DSH 0.3 的宿主先检查请求来源和会话，插件再确认身份为 `owner`。未登录返回 `401`，来源不可信或身份无权访问返回 `403`。宿主在进入插件前拒绝请求时可能返回纯文本。
- 旧版有 `connection.requestRejection` 时，插件调用该方法检查来源和浏览器会话。只有缺少连接服务时才使用 `browserTrustRejection()`，要求回环主机、无跨站标记，且提供的 `Origin` 与 `Host` 主机和端口一致。此检查不能代替会话鉴权。
- POST 要求 `application/json`，允许附加字符集。类型不符返回 `415`，请求体超过 64 KiB 返回 `413`，空正文、无效 JSON 或非对象返回 `400`。

## OAuth 回调

`src/oauth.ts` 临时监听 `127.0.0.1` 上 5959 至 5968 中首个可用端口。登录地址指向 `https://commandcode.ai/studio/auth/cli`，携带回调地址和随机 `state`。

授权页面向 `http://localhost:<端口>/callback` 提交 JSON。必需字段为 `apiKey` 和 `state`，可选字段为 `userId`、`userName` 和 `keyName`。同一轮登录只接受一次有效回调。凭据和账号清单保存后才返回成功，保存失败返回 500，保存超时返回 504。完成、取消或超时后关闭监听。

## 上游请求

| 用途 | 请求 | 数据 |
| --- | --- | --- |
| 模型生成 | `POST /alpha/generate` | CLI 请求体与 NDJSON 响应流 |
| 账号信息 | `GET /alpha/whoami` | 展示名与组织 ID |
| 额度 | `GET /alpha/billing/credits` | 月度余额、额外额度、5 小时和每周窗口 |
| 订阅 | `GET /alpha/billing/subscriptions` | 套餐 ID、状态和账单周期 |

这些请求使用配置的 `baseURL` 和账号凭据。模型生成请求还会包含对话历史、工具定义、相关图片，以及当前工作目录、日期、操作系统和架构等上下文。模型目录另从[公开列表和 CLI 目录](models.md#go-模型如何筛选)读取。
