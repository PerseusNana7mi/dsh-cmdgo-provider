# CommandCode Go for DSH

`dsh-cmdgo-provider` 将 Command Code 的 **Go 订阅**接入 DeepSeek Harness（DSH）。在设置页登录后，就能在 **Models** 里选模型、发送图片、调用工具，并在会话右上角查看额度和缓存命中率。

Go 订阅通过 Command Code 的 CLI 网关生成回答。直接把它配置为 OpenAI 兼容供应商，可能会收到 `403 upgrade_required`。

> [!WARNING]
> **插件 0.9.4 尚不支持 DSH 0.3.0-rc.1。** 当前版本面向 DSH 0.1.x 和 0.2.x。已升级的用户请先看[版本兼容性](docs/troubleshooting.md#版本兼容性)，无需重新登录或清空账号池。

## 快速开始

已安装上游版？请先看[切换到社区维护版](docs/accounts.md#切换到社区维护版)。首次安装请在目标 DSH 配置（profile）下运行以下命令。

```sh
dsh plugin add github:PerseusNana7mi/dsh-cmdgo-provider
```

1. **重启 DSH**，打开 **设置 → CommandCode Go**。
2. 点击 **发起登录 → 打开登录页**，在浏览器中完成授权。回到设置页，确认账号已出现在 **账号池** 中。
3. 等待 **模型目录** 显示已同步的模型数量。在 **Models → Command Code Go** 下选择模型，即可开始对话。

## 使用指南

| 我想做什么 | 从这里开始 |
| --- | --- |
| 添加第二个账号、暂停轮询、设置凭据 | [账号与配置](docs/accounts.md) |
| 找到 Go 可用模型、调整思考强度、发送图片 | [模型与图片](docs/models.md) |
| 看懂右上角的 CC、估算还能调用几次、查看缓存 | [额度与缓存](docs/usage.md) |

## 排错

[安装后找不到供应商](docs/troubleshooting.md#找不到供应商) · [登录后仍在等待](docs/troubleshooting.md#登录回调超时) · [模型读不到图片](docs/troubleshooting.md#模型读不到图片) · [工具调用中断](docs/troubleshooting.md#工具调用中断) · [全部问题](docs/troubleshooting.md)

## 开发与维护

- [接口参考](docs/api.md) 介绍本地 HTTP 路由、鉴权、OAuth 回调和上游数据流。
- [开发指南](docs/development.md) 介绍构建与测试、工具调用配对、流式错误处理和宿主兼容。

本仓库是 [Ajwyunsx/dsh-cmdgo-provider](https://github.com/Ajwyunsx/dsh-cmdgo-provider) 的社区维护分支，基于上游 0.9.4 继续开发。感谢原作者和所有贡献者。

本项目采用 [MIT 许可证](LICENSE)。这是面向个人使用的非官方插件，请遵守 Command Code 的服务条款。
