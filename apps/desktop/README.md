# 工作台 Electron 宿主

`src/` 只负责窗口、可信来源校验、窄 IPC 与本地服务进程生命周期；业务和网页继续复用 `server/`、`packages/core/`、`web/`。`tests/` 放宿主边界与生命周期检查，`dist/` 是构建输出。

`npm run build:desktop` 编译主进程、沙箱 preload 和独立服务，并复制网页及业务需要的 vendor 资源。`npm run dev:desktop` 启动此构建。`npm run package:desktop:mac` / `npm run package:desktop:win` 输出平台目录包及 ZIP；Windows 包需在 Windows 实机另行验收，不含安装器。旧 Swift 壳与其打包脚本保持独立。

服务以随机 loopback 端口启动，在 utilityProcess 中运行。ready 消息给出真实 origin 与会话 nonce；窗口在 ready 后加载。退出发送 stop，等待退出，超时仅结束本应用创建的服务进程。

性能诊断日志保存在当前通道数据目录的 `diagnostics/performance/`。启动前两分钟每十秒采样，之后每分钟采样；同口径、同进程集合的内存明显增长时短暂提高频率，并设置冷却。普通日志每五分钟集中写入，异常保存限频；内存缓冲最多 512 KiB，跨启动日志合计最多 20 MiB、保留七天。只有取得宿主单实例锁的进程写日志，其他实例继续运行；退出最多等待一秒保存缓冲，崩溃或强制结束可能丢失最近未写入的记录。

日志只保存固定的进程指标、版本和任务状态，不保存正文、登录信息、文件路径、命令参数或错误原文。覆盖 Electron 进程与明确登记的内置引擎；未登记的工具子进程不在统计内。Electron 工作集和系统 RSS 分开记录，均不能当作 macOS 活动监视器的完整物理占用。指标语义参见 [Electron MemoryInfo](https://www.electronjs.org/docs/latest/api/structures/memory-info) 和 [ProcessMetric](https://www.electronjs.org/docs/latest/api/structures/process-metric)。
