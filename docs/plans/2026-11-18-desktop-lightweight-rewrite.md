# 工作台桌面与媒体轻量化重写

2026-11-18 立项。首批目标平台为 macOS Apple 芯片和 Windows 11 x64。目标是降低同等功能下的总下载量、安装体积和运行内存。完整候选包应带齐验收范围内的运行组件，使用系统自带组件的部分单列；另记首次使用新增的下载字节和时间。

## 已知基线

- Mac 日用版 `v1.1.0 (4321c26)` 的完整 ZIP 为 898,868,734 字节，约 857 MiB。拆包后，Electron 约 120 MiB，融景约 171 MiB，视频运行组件约 123 MiB，预览素材约 112 MiB，视频技能及素材约 79 MiB。内置 Codex 约 127 MiB。打开会话时两次短采样约 550–580 MiB，作为调查起点。
- 旧 Windows x64 轻量 ZIP 实测约 341 MiB。该版内置 Codex 和便携 Git 分别约 155 MiB，计在后续组件下载中。曾在 Windows 11 ARM64 虚拟机用 x64 兼容模式运行。这些数据用于确认组件构成；新旧 Windows 完整包须用相同能力范围重新对照。
- Mac 完整包 300–400 MiB 是工程目标。保留内置 Codex、运行权限和现有常用工作流的前提下，按原型结果核算替换代码及保留资源。Windows 先建完整包基线，再定目标。内存以同一系统的实测差值判断。

## 实施方案

1. **冻结对照版。** 记录 Git 提交、已安装版本与实际加载资源，保存两平台可重复的工作负载、验收素材及大小统计。主仓有并行修改，原型源码放在 `apps/desktop-rust/`，构建和回执放在 `.tmp/desktop-lightweight-rewrite-20261118/`。保持现有 Electron 入口可构建可运行。原型先复用现有前端和业务接口，避免为验证桌面壳而复制改写业务。
2. **替换桌面壳。** 用 Tauri 2 和 Rust 承接窗口、文件选择、拖放、剪贴板和进程生命周期。Mac 使用 WKWebView，Windows 使用 WebView2。现有桌面服务依赖 Electron 的 `process.parentPort`。原型需要为现有 Node 服务接一层进程通信，验证启动握手、退出、子进程回收及本机会话鉴权，再按测量结果迁移收益明确的常驻服务。随包保留的 Node 组件计入完整包测量。安装包应标注 WebView2 的系统依赖和缺失时的真实下载代价。
3. **保留 Codex 原生会话与审查。** 使用现有 Codex 版本、app-server 接口、权限及审批路径、会话数据格式与读写语义。桌面层接入现有服务，覆盖旧线程续接、发送及去重、附件、流式输出、追加与中断、审批、审查和完整结果回读。使用隔离数据目录及脱敏样本。宿主与渲染界面的改接沿用本机会话鉴权、可信来源和原生审批边界，凭据仍由宿主托管。
4. **替换最大的媒体依赖。** 复用现有融景模板、渲染参数和视频时间线。Mac 先验证 Core Image、PDFKit 和 AVFoundation；Windows 对常用视频导出验证 Media Foundation，图片与 PDF 采用能通过两端样本的实现。PowerPoint／Word 逐页导图沿用已经验证的系统应用路径，兼容范围按平台实测。复杂效果或格式若需保留最小 FFmpeg 组件，计入完整包。预览图、字体和参考视频独立减重，保留所需字形和导出规格。
5. **打可运行的候选包。** 按真实功能产物核对 Mac 和 Windows 的能力，覆盖 AI 对话、图片及图文合成、视频、商品、发布排期、采集、知识库、记录和技能中当前已接通的路径。使用已有离线夹具或明确授权的测试资源；涉及发布、上传或正式数据写入的环节用隔离模拟验证并标明。Windows 原先未支持的功能维持已有平台边界。保留回归手段、两端候选包摘要和验收回执。正式安装替换、生产数据迁移与公开分发另有实际授权后执行。

## 怎么验收

| 项目 | 验收方式 |
| --- | --- |
| 包体 | 同架构、同功能范围比较 ZIP 下载字节、解包字节和首次补下载。完整包、按需包和只含桌面壳的原型各报实测。已有系统组件与用户另装项写明。 |
| 内存 | 每个平台分别比较旧版和新版，至少重复三次。覆盖冷启动到稳定空闲、长会话滚动及图片预览、视频导出峰值和结束后回落。记录进程归属、系统口径和用时，避免把其他会话或无关进程计入。 |
| Codex 原生行为 | 读取同一组已有格式的隔离样本，核对文字、图片、恢复点、审批和审查结果。使用真实引擎跑一轮只读流程与一个隔离审批示例。无法实测的路径保留待验状态。 |
| 媒体产物 | 用现有认可的融景模板输出图片，核对尺寸、裁切、中文字体与布局。输出含连续画面、配音和字幕的视频，核对时长、音画同步及画质。以真实 PDF 和 Office 导图样例核页数与代表页。 |
| 跨平台 | Mac Apple 芯片和 Windows 11 x64 分别从干净配置启动，核对文件路径、中文输入法、剪贴板、权限、账号接入及样例产出。Windows 交叉构建、兼容虚拟机和原生 x64 运行分别记证据。 |

先交付双平台可运行原型及同口径对比，再用实测决定各媒体替换和常驻服务迁移的顺序。输出偏离原规格时，保持旧导出行为并记录体积代价。Windows 资源暂缺时，先完成可运行的 Mac 和 Windows 构建、测试及复现说明，保留 Windows 原生实测待办。

方案审查已确认三处需要实测的边界。Tauri 首先要接通现有服务的宿主通信。Office 导图和视频成品要按平台逐项核对原有规格。Windows 旧包的虚拟机回执只能作为基线线索，候选包的实机结果单独记录。

## 依据

- [Tauri 架构](https://v2.tauri.app/concept/architecture/) 和 [系统 WebView 支持](https://v2.tauri.app/reference/webview-versions/)
- [OpenAI Codex app-server](https://developers.openai.com/blog/codex-as-a-platform)
- [Apple Core Image](https://developer.apple.com/documentation/coreimage)、[PDFKit](https://developer.apple.com/documentation/pdfkit) 和 [AVFoundation](https://developer.apple.com/documentation/avfoundation/avassetwriter)
- [Windows Media Foundation](https://learn.microsoft.com/en-us/windows/win32/medfound/microsoft-media-foundation-sdk)
