# 工作台 — Codex 项目说明

本文件提供工作台项目的现行协作入口；通用规则以全局 AGENTS.md 为准。

Updated: 2026-10-11

## 项目方向

工作台是长期个人使用的内容创作与运营台，保留可见项目目录和持久化产物，通过稳定接口扩展能力。当前采用 Electron 桌面入口，目标覆盖 macOS 与 Windows；旧浏览器模式仍保留。

内容流程：`import -> normalize -> translate -> visual generate -> export`。本地路径为 `~/xhsbj/`。

## 产品边界

- 保持模块化内容工作流，不做不相关工具的一屏工具箱。
- V1 不建设完整内容发布平台，发布能力按已确认安排后置。
- 通过稳定接口复用上游能力，不做上游脚本的脆弱 GUI 壳。

## 获批界面布局

- 左侧为模块导航。
- 创作会话中间为独立项目／置顶会话列表，右侧为聊天输入和执行内容，预览按需展开。
- 内容做图保留参考与参数中栏，主区复用完整创作会话；文字工具取消中栏，参数按需选择，成品在会话中查看。

## 现行 UI 与交互规范

界面施工先读 `docs/ui-conversation-design.md`，按其中的当前方案和最新用户纠偏执行。视觉参考为 Obsidian《微信风格 UI 设计规范与有数小账交互原型》，工作台的布局、尺寸与业务行为以项目方案为准，旧样稿不覆盖最新决定。

- 颜色、字号、留白与圆角统一从 `web/src/design-tokens.css` 与 `web/src/ui-standard.css` 复用，浅色页面、白色内容与蓝紫强调色 `#5A7CFF`（令牌 `--ac`）保持一致；微信绿 `#07C160` 已不再作为强调色（2026-11-02 本人确认）。会话过程折叠、状态文字 `--conv-*` 令牌、页头面包屑与会话中栏样式见 `docs/ui-conversation-design.md` 的 2026-11-02 条目。
- 新设置页沿用现有设置卡片、字段对齐与主次按钮，只保留页面标题；选择字段使用 `WorkbenchSelect`，短操作使用 `WorkbenchModal`，会话菜单使用 `WorkbenchContextMenu`。
- 会话行右键打开临时菜单，右上角「更多」采用同一组件；选中、点击空白或按 Esc 后关闭。交互不确定时参照 Codex 已有行为，菜单只展示已接入的操作。
- 产品文案描述工作台自身能力和实际状态，私人客户端名称、施工说明与来源细节留在必要的开发记录中。
- 完成界面改动时核对实际窗口中的受影响区域，确认字号层级、对齐、菜单关闭与选择行为。构建结果只证明资源生成，不能代替页面验收。

## 项目坐标（AI 找本项目信息的固定入口）

Obsidian 里本项目名为 **xhsbj**（与本地路径名一致）。找本项目的方案/进度/风险 → 直接读这几个路径，不用扫全库：

| 类别 | 路径 |
|---|---|
| 项目主线 roadmap（本地） | `~/xhsbj/docs/roadmap.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/xhsbj/README.md` |
| Obsidian changelog / 进度 | `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/`（按日期命名，取目录列表最新一个） |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md` |

> 坐标卡只存**常青入口的固定路径**；具体内容会变，查最新进度需要实际读文件。每次开始新任务前建议先读一遍踩坑记录了解历史上下文。

## 当前架构与启动

- 桌面入口为 `apps/desktop/`（Electron），界面为 `web/`（React + TypeScript）。
- 本地 Node.js／Hono 服务位于 `server/`；业务逻辑与会话服务位于 `packages/core/`。
- 桌面内置官方 Codex，使用独立 `CODEX_HOME` 与 ChatGPT／Codex 原生认证；内容做图、文字工具和创作会话共用内置引擎，手动工作流通过 `nativeWorkflow` 接入。
- SQLite 索引与真实项目目录继续保留。旧浏览器入口仍在，所用本机 CLI 路径与桌面内置引擎分开。

```bash
# 源码桌面开发入口
npm run build:desktop
npm run dev:desktop

# 保留的旧浏览器入口
npm start
```

源码开发需要 Node.js 与项目依赖；桌面内置引擎资源由 `prepare:codex:mac`／`prepare:codex:win` 准备。正式桌面使用应用内登录，不要求本机 Claude CLI 已登录。

## 当前实现与验收边界

当前主线为 V7 个人工作台，具体阶段和证据以 `docs/roadmap.md` 在役事项为准。

- macOS、Windows 构建已有验证；macOS 原生登录、文字与图片任务已有实测，Windows 实机测试按已确认安排后置。
- 内容做图、文字工具与成品历史保留。创作会话已有原生分页、流式回复与执行详情折叠。
- Skills 已有原生清单、来源信息与用户登记；完整管理、来源去重、启停与实际依赖检查仍在施工。
- Echo 已有固定版本规则包与新会话通用核加载；现有工作流程与必要操作检查的迁移仍在施工。
- 知识库已有只读接入切片；知识管理业务入口、基础流程与授权写入仍在施工。
- GitHub 当前提供只读仓库读取与项目映射，关联不代表已上传或备份。完整备份、融景与知发后置。

上述阶段证据不代表全部能力已可用；本轮界面纠偏的实施与验收由对应施工任务记录。

## 现行读取入口

- `README.md`：当前介绍与使用方式。
- `docs/roadmap.md`：在役事项、阻塞与验证依据。
- `docs/status/current-progress.md`：已有阶段记录。
- `apps/desktop/src/main.ts`：桌面启动与本地服务托管。
- `server/src/local-service.ts`：内置引擎与业务服务接线。
- `packages/core/src/codex-runtime.ts`：官方引擎资源与独立运行目录。
- `packages/core/src/workbench-service.ts`：内容工作流。
- `packages/core/src/conversation-service.ts`：原生会话与技能调用。
- `web/src/App.tsx`：界面入口。

## Important Constraints

- 不要回退 project-folder-first 模型
- 保持中文优先 UX，但保留英文字段名和文件系统命名
- `packages/core` 是工作流真相源
- 内容做图与文字处理使用工作台内置工作流；第三方运行资源仅保留明确授权的独立依赖。
- 不要把 UI 逻辑直接硬连到上游脚本细节
- 保持 `apply_patch` 编辑纪律和 TDD 习惯
- 不要声称完整上游集成，除非 vendored 文件和运行时契约都已验证
- 优先直接执行和验证，不要过度解释架构

## UX 设计原则

- 不要重新引入之前的宽顶部 hero/header 方向
- 非技术化产品体验：隐藏 Runner/Provider/Node/Bun/extensions 等术语
- 用户友好标签：「连接 AI」「连接出图服务」
- 自动检测本地运行时依赖，而不是要求用户配置
- 导航使用日常语言：「生成图片」非「视觉生成」；「查看结果」非「导出产物」
- 去除技术术语：「通用 AI 接口」「通用出图接口」「网页结果」「本地文稿文件」
- 工作流自动推进：完成一步后直接引导到下一步

## 历史阶段记录

以下保留当时的实现与验证记录，不作为当前架构、启动要求或完成状态；现行事项见 `docs/roadmap.md`。

### V1 UI 架构（2026-04-10 完全重构）

- 所有 trial/demo/onboarding UI 已移除
- 新布局：`70px module-rail | 1fr module-stage`（两列，无右侧 taskbar）
- 6 模块导航：内容库 / 导入 / 整理 / 视觉 / 发布 / 设置
- 模块组件位于 `apps/desktop/src/renderer/components/modules/`
- 完整动画系统：module switch fadeInUp, skill card hover scale, connection dot pulse, toast messages, button press scale
- 自动导航：导入后 → 整理模块；视觉后 → 发布模块；无项目根 → 设置模块

### v1.0.0 正式发布（2026-04-10 session 3）

所有 V2 技能落地：
- safeStorage API 密钥加密（macOS Keychain 托管）
- YouTube 字幕导入（纯 JS，无需外部工具）
- PPT 导出（pptxgenjs，16:9 宽屏布局）
- X 帖子导入（oEmbed API，免认证）
- 文章插图（按章节多图生成，最多 6 张，grid 展示）
- 漫画（分格风格多图生成）
- 图片压缩（macOS sips，压缩至 1200px）
- AI 润色（润色 / 提炼 / 扩展三种模式，复用 AI 服务）
- 发布到 X / 微信公众号 / 微博（一键复制内容 + 打开平台编辑器）
- 打包为 macOS DMG（`dist/release/内容工作台-1.0.0-arm64.dmg`，214MB）

### 验证状态

- `npm run check` passes
- `npm run build` passes
- `npm run package:mac` → `dist/release/内容工作台-1.0.0-arm64.dmg`（214MB, arm64）

---

## 全局协作规则

方向性问题的分析与推荐、Codex 任务派发和完成前自检，均以 `~/.codex/AGENTS.md` 中的「沟通原则」「Codex 子代理派发」「收尾自检」为准。

---

## 项目专属护栏（全局规则外的补充）

- 暂无。
