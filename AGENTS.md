# 业务工作台 — Codex 项目说明

本文件提供业务工作台（`workbench`）项目的现行协作入口；通用规则以全局 AGENTS.md 为准。

Updated: 2026-12-12

## 项目方向

业务工作台以可见项目目录和持久化产物组织内容制作、素材合成、发布排期、创作会话与知识管理。本地源码根目录为 `~/workbench/`。正式桌面版由 Tauri 2／Rust 宿主加载 React 界面。

## 产品边界

- 业务按模块经现有工作区和接口接入，文案、素材、排期及真实发布回执分别留存。
- 桌面开发使用独立的开发或候选配置目录。正式应用操作依本轮授权执行。

## 获批界面布局

- 左侧为模块导航。
- 创作会话中间为独立项目／置顶会话列表，右侧为聊天输入和执行内容，预览按需展开。
- 内容做图保留参考与参数中栏，主区复用完整创作会话；文字工具取消中栏，参数按需选择，成品在会话中查看。

## 现行 UI 与交互规范

界面施工先读 `docs/ui-conversation-design.md`，按其中的当前方案和最新用户纠偏执行。视觉参考为 Obsidian《微信风格 UI 设计规范与有数小账交互原型》，工作台的布局、尺寸与业务行为以项目方案为准，旧样稿不覆盖最新决定。

- 样式架构收口为严格 3 层：`web/src/design-tokens.css`（第 1 层唯一令牌源，最先加载）→ `web/src/ui-primitives.css` 与 `web/src/motion.css`（第 2 层公共骨架、基础控件与极简动效）→ 各模块专属 CSS（第 3 层，仅管本模块布局）。全站仅保留唯一「白纸印刷 · 沉稳墨黑」无框柔影风格（取消多皮肤切换）：区域与卡片尽可能去线条，以三层中性纸面色差（`#F2F2F4` 左栏 → `#F8F8F9` 中栏 → `#F5F5F7` 数据画布 / `#FFFFFF` 纯白主区与无框卡片）叠加细腻柔影区分层级；墨黑强调色 `#1C1C1E`（`--t-accent`）、左栏 `156px`、全站顶栏 `52px`、标准中栏 `240px`、统一页面边距（上 `12px` / 左右 `24px` / 下 `24px`）、7 档字阶（`11/12/13/14/16/20/28px`）与 4 档圆角（`6/8/12/999px`）；选中态一律去浮雕（顶栏页签/分段/筛选参数用墨黑实心白字零阴影，主导航与单行 `36px` 设置中栏用微墨灰底零阴影）；数据指标卡坚持重要数字置顶（上方不放文字）与紧凑格式化标签；绿/橙/红仅作真实语义状态色，动效仅保留 110ms 按压微缩、140ms 模块轻淡入、160ms 弹层缩放与 180ms 分段滑块。数据、阅读与画廊类模块（运营数据、知识库、扩展技能动效页）的内嵌 AI 对话采用右侧可收起独立分栏（`ModuleAiDrawer`，默认收起，顶栏按钮或 `⌘J` 呼出），禁止在内容区底部悬浮遮挡；「创作记录」前端入口已下线（保留后端历史文件与兼容配置）。新写样式一律使用 `--t-*` 令牌并遵守 `scripts/check-ui-spec.mjs` 门禁，禁止新增硬编码色值、原生 `<select>` 或叠加历史全局覆写 CSS（`ui-standard.css`、`ui-apple.css`、`ui-controls.css` 已完成主要拆退）。
- 新设置页沿用现有设置卡片、字段对齐与主次按钮，只保留页面标题；选择字段使用 `WorkbenchSelect`，短操作使用 `WorkbenchModal`，会话菜单使用 `WorkbenchContextMenu`。
- 会话行右键打开临时菜单，右上角「更多」采用同一组件；选中、点击空白或按 Esc 后关闭。交互不确定时参照 Codex 已有行为，菜单只展示已接入的操作。
- 产品文案描述工作台自身能力和实际状态，私人客户端名称、施工说明与来源细节留在必要的开发记录中。
- 完成界面改动时核对实际窗口中的受影响区域，确认字号层级、对齐、菜单关闭与选择行为。构建结果只证明资源生成，不能代替页面验收。

## 项目坐标（AI 找本项目信息的固定入口）

Obsidian 里本项目名为 **workbench**（与本地路径名一致，中文显示名「业务工作台」）。找本项目的方案/进度/风险 → 直接读这几个路径，不用扫全库：

| 类别 | 路径 |
|---|---|
| 项目主线 roadmap（本地） | `~/workbench/docs/roadmap.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/workbench/README.md` |
| Obsidian changelog / 进度 | `~/Obsidian/PersonalWiki/项目/workbench/changelog/`（按日期命名，取目录列表最新一个） |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/workbench/踩坑记录.md` |

> 坐标卡只存**常青入口的固定路径**；具体内容会变，查最新进度需要实际读文件。具体历史记录按任务需要定点查阅。

## 当前架构与开发入口

| 位置 | 职责 |
|---|---|
| `apps/desktop-rust/src/main.rs`、`native_window.rs` | 桌面入口、原生窗口及独立配置目录启动。 |
| `apps/desktop-rust/src/backend/` | Rust 业务服务，包括素材制作、知识库、会话与发布。 |
| `web/src/main.tsx`、`web/src/App.tsx` | React／TypeScript 页面入口、Tauri 桥和模块路由。 |
| `apps/desktop-rust/stage-candidate.mjs` | 将宿主和 React 构建目录组装成独立候选；随包资源与本机个人配置分别维护。 |

在仓库根目录执行以下命令。React 开发服务器用于界面迭代；需要原生能力时，构建界面后从独立配置目录启动 Rust 宿主。

```bash
npm run dev:web
```

```bash
npm run build:web
cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml
cargo run --locked --manifest-path apps/desktop-rust/Cargo.toml -- \
  --native "$resources_dir" "$PWD/web/dist" "$dev_profile"
```

`resources_dir` 指向与仓库固定清单匹配、内含 `vendor/codex` 的资源目录。`dev_profile` 是开发专用配置路径，父目录须已存在。正式 macOS 应用随包的界面入口位于 `Contents/Resources/renderer/index.html`。原 Electron 入口位于 `apps/desktop/`，早期 Rust/WASM 界面在 `apps/desktop-rust/renderer/`。排查版本时先辨认实际加载的宿主和界面。

## 当前实现与验收

当期功能与未验范围见 `docs/roadmap.md` 的「当前主线状态」。发布 CLI 使用 `scripts/workbench-publish.mjs`，制作 CLI 使用 `scripts/workbench-notes.mjs`；千帆商品上传 CLI 使用 `resources/product-workspace/skills/xiaohongshu-product-upload/scripts/upload.py`（支持无图 `--no-spec-images` 与多店 `batch`，细则见同目录 `SKILL.md`）；千帆店铺运营与数据导出 CLI 使用 `resources/product-workspace/skills/xiaohongshu-shop-ops/scripts/shop_ops.py`（支持订单导出、千帆数据三模块拉取及店铺商品分类分组，细则见同目录 `SKILL.md`）；全盘百度网盘命令行受控入口使用正式版 `workbench-desktop --netdisk-upload <应用数据目录> <本地文件> <网盘目标目录> [预期账号ID]` 与 `--mcp-baidu-netdisk <应用数据目录>`（细则见 `resources/product-workspace/skills/baidu-netdisk/SKILL.md`）。连接、构建或预览分别报告本次实测范围，涉及建档和发布时回读原任务编号。

## Important Constraints

- 不要回退 project-folder-first 模型
- 保持中文优先 UX，但保留英文字段名和文件系统命名
- React 通过既有桥接接口调用 Rust 服务，仍共用的类型和资源以 `packages/core` 中实际引用的定义为准。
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

## 项目专属护栏（全局规则外的补充）

- 暂无。
- 通用护栏（冷眼审查 / 圆桌 / Obsidian 捕获 / 脱敏 / 规则同步）均以全局 AGENTS.md 为准，本文件不再重抄，源头改则处处改。
