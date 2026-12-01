# 工作台 Rust 重写开发入口

本目录包含独立的 Tauri 2 宿主、Rust 本地服务和 Rust/WASM 界面。功能对照以 `4321c26` 为基线，迁移与验收范围见 [回归清单](compatibility.md)。

## 构建与运行

开发环境使用稳定版 Rust、相应平台的 Tauri 构建依赖和 `wasm32-unknown-unknown` 目标。两项构建均以随附锁文件为准。

```sh
cargo build --locked --release --manifest-path apps/desktop-rust/Cargo.toml
cargo build --locked --release --target wasm32-unknown-unknown \
  --manifest-path apps/desktop-rust/renderer/Cargo.toml
```

将 `renderer/` 中 `index.html`、`loader.js`、`workbench.css` 与编译后的 `workbench_renderer.wasm` 放入同一运行目录，WASM 文件名保存为 `workbench.wasm`。用 `workbench-desktop --native <资源目录> <界面运行目录> <新建或本应用登记的隔离目录>` 启动。隔离目录的上级应存在。资源目录使用旧版随包布局 `vendor/codex/darwin-arm64` 或 `vendor/codex/win32-x64`，按仓库固定清单校验版本和文件摘要。

`--check-window` 接受和 `--native` 相同的参数，核对真实窗口回读工作区及 Codex 后关闭。使用已登记、带图片的旧会话样本时，可追加 `--with-attachment` 核对附件读取。`--check-codex <资源目录> <隔离目录> [会话 UUID]` 用于回读原生引擎及历史摘要。`--compose-screen <页面> <背景> <四角 JSON> <stretch|contain|cover> <新成品路径> [输出宽度]` 用于核对屏幕模板合成。

`--assemble-video <资源目录> <视频清单> <已渲染画面> <新成品目录> <输入摘要> [预览秒数]` 使用已校验的随包 FFmpeg 和 FFprobe 合成旁白、背景音乐、封面与字幕。输入素材引用来自清单目录。此入口验证媒体封装及导出合同，画面由前序渲染提供。

## 现场证据

- Mac arm64 通过 WKWebView 加载 Rust/WASM。隔离配置的原生 Codex `0.163.0` 已握手，未认证会话接口返回 401，跨来源请求返回 403。
- 经重启回读，旧版 `legacy` 日志样本保留一条文字与一个本地图片附件。样本由官方引擎在未登录配置中生成。Mac 窗口已通过原有附件接口读取图片，回验中传输的 PNG 字节与源文件一致。
- Codex `0.163.0` 配合本地 Responses 测试端点，确认 Rust 客户端收到原生命令审批、拒绝并回读原生审查结果。测试范围为协议与调用，界面和工作台专用权限流程继续迁移。
- 无实拍滤镜的屏幕合成样本为 1200 × 900 PNG。Rust 输出与原融景工作进程输出的三通道平均绝对像素差分别约为 0.097、0.104、0.106，颜色通道范围为 0–255。
- 已认可的手绘样本通过 Rust 后期合成。45 秒成片的分辨率为 1600 × 900，帧率为 30 fps。MP4、封面 PNG 和中文字幕 SRT 与旧版同输入输出逐字节一致。
- `7972c1b` 在原生 x64 的 Windows Server 2025 上通过 Rust／WASM 构建、项目接口、原生审批审查与 WebView2 窗口检查。本机虚拟机为 ARM，Windows 11 x64 实机验收仍待执行。 [私有检查回执](https://github.com/xiwenran/xhsbj/actions/runs/44153178287)

本阶段证据位于 `.tmp/desktop-lightweight-rewrite-20261118/`。业务功能、实际审批与审查、视频、两平台完整包和同负载测量沿 [实施方案](../../docs/plans/2026-11-18-desktop-lightweight-rewrite.md) 回归。
