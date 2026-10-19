# 工作台 Electron 宿主

`src/` 只负责窗口、可信来源校验、窄 IPC 与本地服务进程生命周期；业务和网页继续复用 `server/`、`packages/core/`、`web/`。`tests/` 放宿主边界与生命周期检查，`dist/` 是构建输出。

`npm run build:desktop` 编译主进程、沙箱 preload 和独立服务，并复制网页及业务需要的 vendor 资源。`npm run dev:desktop` 启动此构建。`npm run package:desktop:mac` / `npm run package:desktop:win` 输出平台目录包及 ZIP；Windows 包需在 Windows 实机另行验收，不含安装器。旧 Swift 壳与其打包脚本保持独立。

服务以随机 loopback 端口启动，在 utilityProcess 中运行。ready 消息给出真实 origin 与会话 nonce；窗口在 ready 后加载。退出发送 stop，等待退出，超时仅结束本应用创建的服务进程。
