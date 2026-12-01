# 工作台 Rust 重写开发入口

本目录包含独立的 Tauri 2 宿主、Rust 本地服务和 Rust/WASM 界面。功能对照以 `4321c26` 为基线，迁移与验收范围见 [回归清单](compatibility.md)。

## 构建与运行

开发环境使用稳定版 Rust、相应平台的 Tauri 构建依赖和 `wasm32-unknown-unknown` 目标。两项构建均以随附锁文件为准。

```sh
cargo build --locked --release --manifest-path apps/desktop-rust/Cargo.toml
cargo build --locked --release --target wasm32-unknown-unknown \
  --manifest-path apps/desktop-rust/renderer/Cargo.toml
```

将 `renderer/` 中 `index.html`、`loader.js`、`workbench.css` 与编译后的 `workbench_renderer.wasm` 放入同一运行目录，WASM 文件名保存为 `workbench.wasm`。用 `workbench-desktop --prepare-visual-previews web/public/workflow-previews <界面运行目录>/workflow-previews` 准备图片创作参考图。用 `workbench-desktop --native <资源目录> <界面运行目录> <新建或本应用登记的隔离目录>` 启动。隔离目录的上级应存在。资源目录使用旧版随包布局 `vendor/codex/darwin-arm64` 或 `vendor/codex/win32-x64`，按仓库固定清单校验版本和文件摘要。

候选应用不带参数启动时，从 macOS 的 `Contents/Resources` 或 Windows 可执行文件旁的 `resources` 加载随包资源。两边的 Rust/WASM 界面均放在该目录的 `renderer/` 中。候选配置保存在各系统用户资料目录下的 `com.xili.contentworkbench.tauri-candidate`。

用 `node apps/desktop-rust/prepare-candidate-runtime.mjs <darwin-arm64|win32-x64> <候选资源目录>` 准备固定的官方 Codex 0.169.1。在对应目标平台运行 `node apps/desktop-rust/stage-candidate.mjs <darwin-arm64|win32-x64> <Rust 可执行文件> <WASM> <引擎资源目录> <新候选目录> [媒体资源目录]` 组装开发候选。Mac 生成临时签名的 `.app`，Windows 生成便携目录。媒体可从已校验的同平台资源目录复用。组装时生成相同尺寸的模板参考图，有体积收益且符合无损转换条件时采用 WebP。回执记录样张数量、样张字节数、总文件大小和源码状态。`--check-bundle <隔离配置目录>` 通过同一随包布局检查窗口启动。

Mac 正式包使用 `--production`，并从媒体资源目录复用固定版本的 Echo 审批运行环境。包内保留既有会话记录的解释器路径，启动时逐文件核对原版本。

从旧版升级且已有 Codex 0.169.1 会话检查包时，先退出工作台，再运行 `node --import tsx scripts/prepare-echo-workdir-adapters.mjs <工作台数据目录> <原随包 Python>`。安装过程会为已登记的执行包生成新的兼容版本，保留原会话绑定与默认规则选择。

Windows x64 的手动构建工作流使用原生 x64 runner 编译工作台和 WASM，组装便携目录，并从包内启动一次 WebView2。产物和运行回执保存为 `workbench-windows-x64-candidate`。需要额外复查源码及原生协议时，打开 `full_regression`。

Mac 媒体资源目录若提供已登记的 YouTube 下载组件，组装时校验固定清单，只随包放入便携 Python、`yt-dlp` 和许可证。`candidate.json` 中的 `youtubeRuntime` 记录组件文件和字节数。新任务的运行入口仍在迁移。

`--check-window` 接受和 `--native` 相同的参数，核对真实窗口回读工作区及 Codex 后关闭。使用已登记、带图片的旧会话样本时，可追加 `--with-attachment` 核对附件读取。`--check-codex <资源目录> <隔离目录> [会话 UUID|--models]` 用于回读原生引擎、历史摘要或模型目录。`--compose-screen <页面> <背景> <四角 JSON> <stretch|contain|cover> <新成品路径> [输出宽度]` 用于核对屏幕模板合成。

`--assemble-video <资源目录> <视频清单> <已渲染画面> <新成品目录> <输入摘要> [预览秒数]` 使用已校验的随包 FFmpeg 和 FFprobe 合成旁白、背景音乐、封面与字幕。输入素材引用来自清单目录。此入口验证媒体封装及导出合同，画面由前序渲染提供。

## 现场证据

- Mac arm64 通过 WKWebView 加载 Rust/WASM。隔离配置的原生 Codex `0.163.0` 已握手，未认证会话接口返回 401，跨来源请求返回 403。
- 经重启回读，旧版 `legacy` 日志样本保留一条文字与一个本地图片附件。样本由官方引擎在未登录配置中生成。Mac 窗口已通过原有附件接口读取图片，回验中传输的 PNG 字节与源文件一致。
- Codex `0.163.0` 配合本地 Responses 测试端点，确认 Rust 客户端收到原生命令审批、拒绝并回读原生审查结果。测试范围为协议与调用，界面和工作台专用权限流程继续迁移。
- 无实拍滤镜的屏幕合成样本为 1200 × 900 PNG。Rust 输出与原融景工作进程输出的三通道平均绝对像素差分别约为 0.097、0.104、0.106，颜色通道范围为 0–255。
- 已认可的手绘样本通过 Rust 后期合成。45 秒成片的分辨率为 1600 × 900，帧率为 30 fps。MP4、封面 PNG 和中文字幕 SRT 与旧版同输入输出逐字节一致。
- `7972c1b` 在原生 x64 的 Windows Server 2025 上通过 Rust／WASM 构建、项目接口、原生审批审查与 WebView2 窗口检查。本机虚拟机为 ARM，Windows 11 x64 实机验收仍待执行。 [私有检查回执](https://github.com/xiwenran/xhsbj/actions/runs/44153178287)

本阶段证据位于 `.tmp/desktop-lightweight-rewrite-20261118/`。业务功能、实际审批与审查、视频、两平台完整包和同负载测量沿 [实施方案](../../docs/plans/2026-11-18-desktop-lightweight-rewrite.md) 回归。
