# QQ Bot 渠道 · QQ Bot channel for Agnes Harness

QQ Bot 通过腾讯官方 WebSocket 接收私聊。AGH 验证授权账号的第一条文本消息后建立专属临时会话。渠道只把会话的最终答案作为 QQ 私聊回复。

## 安装

需要支持 Extension API 5.27.0 的 AGH、Node.js 24.10 或更高版本，以及能够使用 QQ 机器人授权和 WebSocket 消息接收的手机 QQ 账号。请先在 AGH 的插件市场或 Git 来源安装并启用本插件。

扫码组件由腾讯发布，需单独安装到运行 AGH daemon 的机器。下面以终端启动的本地 daemon 为例。让 daemon 进程继承该 `NODE_PATH`，然后启动该 daemon。

```sh
qq_connector_dir="$HOME/.local/share/agh-qqbot-vendor"
npm install --prefix "$qq_connector_dir" --ignore-scripts --save-exact @tencent-connect/qqbot-connector@1.2.0
NODE_PATH="$qq_connector_dir/node_modules" agh daemon start
```

已有本地 daemon 时，在你希望应用新环境变量的时机重启对应实例。如果由桌面应用或服务管理器启动，将同一个 `NODE_PATH` 配置到该实例的启动环境。插件通过 Node 的模块查找解析该依赖。

在 **插件 → 渠道 → QQ 机器人** 进入绑定。用手机 QQ 扫码并授权，AGH 收到扫码授权后会显示网关连接进度。等到页面提示发私聊，再用同一 QQ 给机器人发一条普通文本。绑定创建后可从渠道卡片或侧栏进入会话。如果开放平台要求沙箱或开发者测试范围，先在平台确认当前账号已获资格。授权结果未提供可核验的 QQ 用户标识时，AGH 会结束这次绑定。

## 消息规则

QQ Bot v0.1.3 支持单个已验证账号的 C2C 私聊文本。QQ 针对每条输入的被动回复窗口为 60 分钟，最多四条。本插件正常每轮发送一条最终回复，超长答复截断后可进 AGH 查阅全文。重新授权前尚未发送的旧回复留在 AGH 会话。AGH 页面发起的任务、运行状态、审批和工具信息只在 AGH 中显示。群聊和富媒体暂未实现。

- [腾讯 QQ 机器人官方开发文档](https://bot.q.qq.com/wiki/)
- [QQ WebSocket 接入](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)
- [QQ 消息规则](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)
- [腾讯 QQ Bot 扫码组件](https://www.npmjs.com/package/@tencent-connect/qqbot-connector)

## 开发

```sh
npm ci --ignore-scripts
AGH_SOURCE=/absolute/path/to/built/agnes-harness npm run prepareSdk
npm run typecheck
npm test
npm run build
```

插件使用公开的 AGH 渠道 SDK 和 Node.js 内置 WebSocket，不包含腾讯扫码组件。测试采用模拟腾讯客户端和测试账号数据，无需 QQ 凭据。
