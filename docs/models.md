# 模型、思考强度与图片

[项目首页](../README.md) · [账号与配置](accounts.md) · [模型排错](troubleshooting.md#找不到供应商)

在 **Models → Command Code Go** 里选择模型。刚启动时如果还看不到供应商，先打开 **设置 → CommandCode Go → 模型目录** 查看同步数量和错误提示。

## Go 模型如何筛选

插件先展示一批可用模型，再根据 Command Code CLI 的目录补充或移除模型。因此，刚启动时看到的列表可能会变化。

| 数据来源 | 用途 | 暂时取不到时 |
| --- | --- | --- |
| [公开模型列表](https://api.commandcode.ai/provider/v1/models) | 确定候选模型 ID、名称和上下文长度 | 保留上次成功的目录，首次加载失败时自动重试 |
| CLI 的 [models.md](https://cdn.jsdelivr.net/npm/command-code@latest/dist/bundled/command-code-knowledge/reference/models.md) | 用 `Min plan` 核对套餐，同时读取思考档位 | 保留按内置规则筛选的结果 |
| CLI 模型注册表 | 用 `inputModalities` 判断是否接收图片 | 使用内置快照，无法确认时按纯文本处理 |

插件先用品牌、供应商和少量例外规则过滤完整列表，再用 `Min plan` 修正结果。`Free`、`Go` 和 `Go and above` 都符合条件。`GOAT and above`、`Pro and above` 和 `Max` 属于其他档位。

表中没有某个 ID 或未标注档位时，插件沿用内置规则。如果覆盖后一个模型也不剩，插件会保留第一轮结果并记录警告。即使套餐表标记了 Go，**公开列表缺少该 ID 时，选择器也不会显示它**。

正常同步间隔为 15 分钟。首次加载失败会依次等待 3、10、30、60 秒重试，之后每 60 秒重试，直到首次成功。

## 如何选择思考强度

不确定时先选 **Auto**。它让供应商自行决定思考强度，模型仍可能产生推理 token。想控制消耗时，可以用同一个问题对比 **Low** 与 **Auto** 的输出和用量。

| 选择器显示 | 发给网关的 `reasoning_effort` |
| --- | --- |
| Auto | 省略该字段，兼容已保存的 `off` |
| Low / Medium / High | `low` / `medium` / `high` |
| X-High / Max | `xhigh` / `max` |

模型有明确档位时，插件只显示其中网关接受的选项和 Auto。模型未声明档位时提供上表的通用选项。`minimal` 曾触发 `400 invalid_reasoning_effort`，已从列表移除。

<details>
<summary>档位越高，推理 token 一定越多吗？查看历史对照实验</summary>

上游在插件 0.6.5 中用相同提示词记录了以下推理 token 数。测试时网关在 `start-step` 中回显了请求档位，但不同模型的用量变化很大。

| 模型 | Auto | Low | Max |
| --- | ---: | ---: | ---: |
| `z-ai/glm-5.3-flash` | 121 | 14 | 47 |
| `deepseek/deepseek-v4.1-flash` | 47 | 38 | 49 |
| `zai-org/GLM-5.3` | 0 | 0 | 0 |

这组数据只反映当时的测试，不能据此推算现在的价格或模型表现。

</details>

## 发送图片

选择支持图片输入的模型，附上一张内容明确的图片并提问。若模型只复述 `image omitted`，请先[区分两种图片占位提示](troubleshooting.md#模型读不到图片)。

- **识别图片能力时**，插件先查内置快照（来自 `command-code@1.53.0`）。遇到未知模型才尝试读取最新 CLI 注册表，最多每 6 小时尝试一次，包括上次读取失败的情况。
- **发送大图时**，插件向 DSH 请求缩放后的图片，目标上限为每张 640,000 像素、1 MiB。阅读细小文字时可以先裁剪关键区域。
- **工具返回图片时**，工具结果保留文字，相关图片放在紧随其后的用户消息里。若工具结果因缺少对应调用而被过滤，关联图片也会一并过滤。

上游曾用 6 张纯色图测试，`moonshotai/Kimi-K2.5` 和 `Qwen/Qwen3.8-Flash` 均识别正确。`deepseek/deepseek-v4.1-flash` 虽然声明支持图片，当时的 5 次测试均失败。模型可用性和实际效果请以当前账号的测试为准。
