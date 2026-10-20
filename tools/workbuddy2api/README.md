# 工作台内置 WorkBuddy 适配器

本目录属于工作台的运行实现，按 MIT 许可参考 Zhengyuuuui/workbuddy2api 的登录与接口转换协议，固定来源见 source.json。protocol.ts 由工作台构建工具直接编入桌面服务，无独立 Python 进程，也不运行上游的账号池、自动签到或桌面登录信息提取工具。

使用入口为「设置 → AI 服务 → WorkBuddy」。选择账号地区、浏览器登录、选择模型，再新建聊天。连接保留 OpenAI Chat Completions、Responses 和 Anthropic Messages 的本机接口，工作台会话使用 Responses。接口绑定随机本机端口，校验请求主机、浏览器来源和进程内随机密钥，不作为公开 API 分发。

登录凭据走 Electron 系统安全存储。模型目录、模型偏好和账号指纹对应的会话归属记录保存在工作台独立数据目录，普通界面不返回凭据。已有会话继续保留，切换 WorkBuddy 账号后拒绝把其他账号的旧会话发给新账号。

模型列表取自账号返回，列表存在不代表模型调用权限已通过。当前以文字与工具调用为主，思考强度由原服务决定，不声明图片生成、语音、联网搜索或全部附件兼容。Anthropic 流式接口目前在收到完整上游回复后发送事件，Responses 文本事件实时转发。输入包含不支持的工具或附件时明确返回错误。

非官方协议可能失效，账号可能被限流或限制使用。不得把本机模拟验证表述成真实账号可用性验证。

验证命令：

```bash
npm run check
npm run check:desktop
node --import tsx --test packages/core/src/workbuddy-service.test.ts packages/core/src/provider-conversation-client.test.ts
RUN_WORKBUDDY_NATIVE_SMOKE=1 node --import tsx --test packages/core/src/workbuddy-native.test.ts
```

最后一项仅适用于已准备固定引擎的 macOS arm64 环境，使用模拟上游与独立临时目录，实际执行一条固定的无写入命令，验证工具往返与工具环境的密钥隔离，不使用真实账号。
