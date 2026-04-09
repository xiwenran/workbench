# Current Progress

Updated: 2026-04-03

## Summary

`Content Workbench` 已经从“纯设置页原型”推进到了“接近可正式测试的 V1 工作台”。

当前最重要的事实：

- Electron + React + TypeScript 桌面骨架已经稳定可编译
- 三栏工作台布局已经落地
- 普通用户优先的设置与试跑流程已经基本成型
- 演示链路已经能从项目准备一路走到图片与网页结果
- 产品现在更像“可试用软件”，而不是“工程师配置面板”

## What Is Already Done

### Core product and architecture

- `macOS-only` 方向已经确定
- 单仓结构已经落地：
  - `apps/desktop`
  - `packages/core`
  - `packages/extension-sdk`
  - `vendor/baoyu-skills`
- `packages/core` 已经承担核心工作流和业务真源

### Workflow coverage

- 可创建项目
- 可导入内容：
  - 粘贴文本
  - 本地文稿文件
  - 网页链接
- 可整理正文
- 可做翻译
- 可生成图片
- 可导出网页结果
- 可创建演示项目
- 可一键跑出演示结果

### Upstream / image backend integration

- 已 vendored `baoyu-image-gen` / `baoyu-imagine`
- runner contract 已接通
- `node --import tsx` 本地 smoke test 已通过
- 图像 provider 已支持：
  - `openai-images`
  - `google-images`
- `google-images` 到 upstream env vars 的映射已落地

### UX / productization progress

- 三栏布局已固定：
  - 左栏：品牌 / 导航 / 项目库
  - 中栏：当前工作步骤
  - 右栏：预览 / 状态 / 当前结果
- 不再使用大顶部 hero 布局
- 主设置流已改成普通用户导向：
  - `软件准备`
  - `连接 AI`
  - `连接出图服务`
- 已隐藏大部分技术词：
  - `Runner`
  - `Provider`
  - `Node`
  - `Bun`
  - `Extensions`
- 已加入一键模板：
  - Google Gemini
  - Claude
  - OpenAI
  - 通用 AI / 通用出图服务
- 连接名称自动生成，不强迫用户自定义
- 项目保存位置已支持原生文件夹选择

### Trial / onboarding UX

- 已加入统一的试用状态逻辑
- 已加入 `试用进度` 卡
- 已加入 `接下来可以做什么` 卡
- 已加入全局 readiness banner：
  - `待准备`
  - `已可试跑`
  - `已可正式测试`
- 已加入结果页 `正式测试` handoff 卡
- 项目页已能根据 readiness 提示：
  - `现在开始真实项目`
  - `先看效果`

## Current Reality

如果 Claude 现在接手，应该把项目理解为：

- 不是从零开始
- 不是只有基础设置页
- 不是“先讲方案再说”的阶段
- 而是已经进入“把最后一段试用链路收成正式可测试版本”的阶段

## What Still Needs Work

### Product / UI polish

- 继续压缩设置页到试跑的路径
- 继续减少残余“开发中工具”气质
- 继续提升结果页的成品感
- 继续把剩余技术表达改成人话

### Real verification

- 需要用真实 provider 凭证做一次 end-to-end 出图验证
- 需要确认 workbench UI 中真实图片生成链路完全可用
- 需要更完整的 GUI 级联机验证

### Platform / infra gaps

- 还没有 Keychain secrets
- 还没有宣布 “现在可以正式测试”

## Recommended Immediate Next Steps

Claude 接手后，建议按这个顺序继续：

1. 继续做最后一轮 UI / product polish
   - 目标：推进到明确可对用户说 `现在可以认真测试了`
2. 用真实图像凭证跑一次 end-to-end 出图
3. 如果真实图像链路成功，再进入“正式测试说明”阶段

## Important User Preferences

- 用户是非技术视角
- 不想频繁被要求手动测试半成品
- 更喜欢“大块连续开发”而不是小修小补后立刻汇报
- 普通用户优先，尽量不暴露技术概念
- 更像正常桌面软件，而不是开发者工具

## Files To Read First

- [CLAUDE.md](/Users/xili/xhsbj/CLAUDE.md)
- [README.md](/Users/xili/xhsbj/README.md)
- [apps/desktop/src/renderer/App.tsx](/Users/xili/xhsbj/apps/desktop/src/renderer/App.tsx)
- [apps/desktop/src/renderer/styles.css](/Users/xili/xhsbj/apps/desktop/src/renderer/styles.css)
- [packages/core/src/workbench-service.ts](/Users/xili/xhsbj/packages/core/src/workbench-service.ts)
- [docs/specs/2026-04-02-content-workbench-state.md](/Users/xili/xhsbj/docs/specs/2026-04-02-content-workbench-state.md)
- [docs/plans/2026-04-02-baoyu-imagine-integration.md](/Users/xili/xhsbj/docs/plans/2026-04-02-baoyu-imagine-integration.md)
