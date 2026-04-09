# Content Workbench

`Content Workbench` 是一个面向个人长期使用的 `macOS` 内容工作台，灵感来自 [`baoyu-skills`](https://github.com/JimLiu/baoyu-skills)，但产品目标不是给上游仓库套一个 GUI，而是把内容生产流程沉淀成一个可持续使用的桌面应用。

当前产品形态是 `项目工作台`：

- 每篇内容是一个项目
- 主要流程围绕 `导入 -> 整理 -> 翻译 -> 视觉生成 -> 导出`
- 重点支持可见的项目文件夹、任务状态、视觉产物和后续扩展

## Current Scope

当前版本重点覆盖：

- 本地 Markdown / 粘贴文本 / URL 导入
- Markdown 规范化
- 翻译工作流
- HTML 导出
- 视觉 prompt 生成
- 封面图 / 信息图 / 小红书图文视觉流程
- 直接 image provider 生成
- `baoyu-imagine` runner 集成
- 本地 HTTP 扩展注册

当前明确不做：

- X / 公众号 / 微博自动发布
- PPT / 漫画 / 文章插图完整模块
- Windows 版本
- 扩展市场

## Architecture

仓库采用单仓结构：

- `apps/desktop`
  Electron 主进程、preload、React 渲染端
- `packages/core`
  项目模型、工作流、provider 抽象、runner 集成、任务编排
- `packages/extension-sdk`
  HTTP 扩展协议
- `vendor/baoyu-skills`
  vendored 的上游 `baoyu-image-gen` / `baoyu-imagine` 相关文件
- `docs/`
  规格、状态、实施计划

关键设计原则：

- `packages/core` 是业务真源，UI 只做编排和展示
- 项目存储使用混合模式
  SQLite 做索引，真实文件夹落盘
- 优先保留项目文件夹可见性，不做纯数据库黑盒
- 优先支持本地自用稳定性，再考虑跨平台和分发

## Visual Backend Strategy

视觉生成当前有两条路径：

1. 直接 image provider
2. `baoyu-imagine` runner

当前 runner 集成重点：

- 已 vendored 真实 upstream `baoyu-image-gen` 和 `baoyu-imagine` 脚本树
- 默认 runner preset 走 `node --import tsx`
- 设置页支持 `Imagine Runner` smoke test
- 设置页支持直接生成测试图

当前图像 provider 支持：

- `openai-images`
- `google-images`

其中 `google-images` 会映射到 upstream `baoyu-imagine` 需要的环境变量：

- `GOOGLE_API_KEY`
- `GEMINI_API_KEY`
- `GOOGLE_BASE_URL`
- `GOOGLE_IMAGE_MODEL`

## Development

安装依赖：

```bash
npm install
```

本地开发：

```bash
npm run dev
```

类型检查：

```bash
npm run check
```

测试：

```bash
npm test
```

构建：

```bash
npm run build
```

## Current Status

当前代码状态已经具备：

- 可编译的 Electron + React 桌面骨架
- 可运行的核心 workflow 层
- 真实 vendored `baoyu-imagine` CLI smoke test
- Google Gemini 图像 provider 接入
- 设置页测试出图入口

当前仍待继续验证的部分：

- 使用真实 provider 凭证进行 end-to-end 出图
- `baoyu-imagine` 在工作台 UI 中的完整真实生成链路
- Keychain secrets 管理
- 更深入的 UI 重构和产品化 polish

## Docs

如果你是后续接手开发的 AI 或工程师，优先阅读：

- [CLAUDE.md](/Users/xili/xhsbj/CLAUDE.md)
- [docs/status/current-progress.md](/Users/xili/xhsbj/docs/status/current-progress.md)
- [docs/specs/2026-04-02-content-workbench-state.md](/Users/xili/xhsbj/docs/specs/2026-04-02-content-workbench-state.md)
- [docs/plans/2026-04-02-baoyu-imagine-integration.md](/Users/xili/xhsbj/docs/plans/2026-04-02-baoyu-imagine-integration.md)

`CLAUDE.md` 是当前最适合持续协作的项目上下文入口。
