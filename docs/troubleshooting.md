# 排错

[项目首页](../README.md) · [账号与配置](accounts.md) · [模型与图片](models.md) · [额度与缓存](usage.md)

先确认 **DSH 版本** 和 **插件版本**，再看 **设置 → CommandCode Go** 是否出现。若设置页能打开，先看账号池和模型目录，可以快速判断问题出在哪一步。

| 现象 | 先检查 |
| --- | --- |
| 更新 DSH 后整个插件消失 | [版本兼容性](#版本兼容性) |
| 只有 Models 里找不到，或显示 0 个模型 | [找不到供应商](#找不到供应商) |
| 浏览器已授权，DSH 一直等待 | [登录回调超时](#登录回调超时) |
| 请求缺少凭据，或返回 401、403、415 | [凭据与权限](#凭据与权限) |
| 模型只复述图片占位文字 | [模型读不到图片](#模型读不到图片) |
| 工具执行到一半结束，或每轮都报缺少结果 | [工具调用中断](#工具调用中断) |
| 只看到思考过程、没有回答，或流被截断 | [空回答与断流](#空回答与断流) |
| 右上角没有 CC、额度过旧或没有估算次数 | [额度没有更新](#额度没有更新) |

## 版本兼容性

**DSH 0.3.0-rc.1 与插件 0.9.4 不兼容。** 这个组合会在加载前被宿主跳过。即使放行版本检查，插件仍依赖新版已移除的 `assertUsableApiKey`，路由鉴权和图片参数也有变化。保留现有凭据，等待适配版本。重复登录或手动放行版本检查无法解决这些问题。

0.9.4 的 DSH 依赖声明覆盖 0.1.x（从 `0.1.0-rc.6` 起）和 0.2.x（从 `0.2.0-rc.1` 起）。具体范围见 [package.json](../package.json)。如果使用这些版本，按以下顺序检查。

1. **确认安装位置并重启**。安装命令写入指定的 profile。桌面端通常使用 `~/.dsh/profiles/desktop/`，Web 端常用 `~/.dsh/profiles/web/`。检查实际运行的 profile 是否包含 `dsh-cmdgo-provider`。
2. **检查是否停用**。如果曾卸载再重装，查看该 profile 的 `cordis.patch.yml` 中是否有针对 `cmdgo-provider` 的 `disabled: true`。优先在插件管理器中重新启用。
3. **只有设置页消失时**，查看日志中是否有 `[cmdgo] Config 没有任何 volatile 字段`。DSH 0.1.7 起的设置投影需要宿主提供 `@deepseek-ai/schemastery` 3.18.3 或更高版本。插件从 0.9.2 起兼容两代设置接口，详见[上游问题 #8](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/8)。

## 找不到供应商

先看 **设置 → CommandCode Go → 模型目录**。

- **数量为 0**。DSH 会隐藏空的供应商分组。查看「目录同步失败」后的原因，确认运行 DSH 的机器能访问[公开模型列表](https://api.commandcode.ai/provider/v1/models)。首次同步会自动重试，最长间隔 60 秒。
- **数量大于 0，Models 里仍没有**。刷新 Models 页。旧版可能缓存了启动时的空目录，插件 0.6.4 起会在模型列表变化后通知客户端重新加载，详见[上游问题 #4](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/4)。
- **只缺一个模型**。按完整 ID 核对[公开列表与套餐表](models.md#go-模型如何筛选)。如果日志出现 `effort catalog scan failed`，检查宿主是否能访问 `cdn.jsdelivr.net`。只有套餐表标记为 Go，但公开列表里查不到的模型，插件也无法列出。参见[上游问题 #7](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/7)。

## 登录回调超时

1. 确认打开的是本次生成的 **登录页**。回调地址 `http://localhost:<端口>/callback` 供授权页面提交结果，直接打开它可能返回 `405`。
2. 插件在运行 DSH 的机器上依次尝试 `127.0.0.1` 的 5959 至 5968 端口。若显示端口均被占用，释放其中一个后重新发起登录。
3. 如果浏览器和 DSH 在不同机器上，浏览器的 `localhost` 指向浏览器所在机器。可改用宿主机上的浏览器，或将本次选中的回调端口通过 SSH 转发到宿主机的同一端口。
4. 超过 10 分钟后重新发起登录。若页面显示成功但账号未入池，检查日志中的 `credentials 服务不可用` 或 `凭据写入失败`。

## 凭据与权限

| 报错位置与提示 | 处理方式 |
| --- | --- |
| 生成请求报 `MISSING_CREDENTIAL` | 检查账号是否已启用、凭据是否存在。使用手动密钥时核对主凭据名，默认是 `COMMANDCODE_API_KEY` |
| 生成请求报 `INVALID_CREDENTIAL` | 检查密钥是否为空、含非法字符或多余的说明文字，必要时重新授权 |
| 上游返回 `403 upgrade_required` | 在 Models 中选择 **Command Code Go**，检查是否误用了 OpenAI 兼容端点 |
| 上游返回 `MODEL_NOT_IN_PLAN` | 换用当前套餐允许的模型。插件不会为此切换账号 |
| 本地 `/api/cmdgo/*` 返回 `401` 或 `403` | 重新从 DSH 提供的入口打开页面。远程访问时检查受信任主机配置，勿关闭鉴权 |
| 本地 POST 返回 `415` | 使用 `Content-Type: application/json`，详见[接口参考](api.md#本地路由) |

## 模型读不到图片

两种占位提示对应不同环节，先看原文。

| 提示 | 下一步 |
| --- | --- |
| `[image omitted because this model accepts text only; …]` | DSH 在发送前已按纯文本处理。换用[支持图片的模型](models.md#发送图片)，检查模型能力是否同步 |
| `[image omitted: attachment … could not be read]` | 查看 `[cmdgo] 附件` 警告，检查原附件是否可读、宿主是否提供附件服务。每个附件读取失败只告警一次 |

DSH 0.2.x 修改了图片尺寸参数。若所有图片都失败，尤其是出现 `Image request width must be a positive integer`，请确认插件已升级至 0.9.4。参见[上游问题 #12](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/12)。

## 工具调用中断

**每轮都报 `Tool result is missing for tool call …`**。检查日志中的 `[cmdgo] 请求形状自愈`。插件从 0.9.0 起会过滤不完整的工具历史，并在还没有输出时用同一账号尝试修复。若仍失败，记录触发问题的工具、是否发生历史压缩，以及修复前后的错误。参见[上游问题 #5](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/5)。

**模型说「读取下一行」就显示完成**。这轮已经有正文，不会触发空回答重试。DSH 0.2.x 使用独立的 `tool` 消息，插件 0.9.3 起才会正确配对。先确认插件版本，再检查后续是否真的有工具调用。参见[上游问题 #10](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/10)。

## 空回答与断流

| 提示 | 怎样判断 |
| --- | --- |
| `EMPTY_RESPONSE` | 网关正常结束，但没有非空正文或工具调用。0.9.2 起插件保留已显示的思考过程，交给 DSH 按重试策略处理。参见[上游问题 #9](https://github.com/Ajwyunsx/dsh-cmdgo-provider/issues/9) |
| `STREAM_CLOSED` 或 `stream ended without finish-step` | 记录错误中的事件数，检查网络或代理是否中断连接。0.6.3 以前的插件也可能用这个提示掩盖网关原始错误 |
| `TIMEOUT` | 流连续 5 分钟未推进，检查连接和上游响应 |
| `ABORTED` | 检查是否手动取消或网关中止了请求 |

如果已经收到部分内容，先确认工具是否执行过，再决定是否重新提交。插件不会自动重放已输出的回答。

## 额度没有更新

- **没有 CC**。先看设置页的账号池是否为空。添加账号后等待下一次轮询，通常在 15 秒内更新。
- **上次刷新失败**。面板保留了旧值。检查账号是否缺少凭据，再点该账号的 **刷新额度**。
- **样本不足**。至少要有 2 个有效样本和 3 次计入样本的调用。连续点击刷新无法增加调用数。参见[理论调用次数](usage.md#理论调用次数)。
- **需要宿主 0.8.0 / 0.9.0**。这两处旧提示指插件后端的计量和缓存功能版本。重启 DSH 并确认前后端来自同一版本的插件。

## 反馈问题

请附上 DSH 和插件版本、操作系统、模型 ID、最短复现步骤及脱敏后的错误码或 `[cmdgo]` 日志。不要公开 API Key、Cookie、完整登录地址、会话 ID、凭据文件或私人对话内容。
