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

界面架构参考 `docs/ui-conversation-design.md` 与最新用户确认决策执行：

- 样式架构采用 3 层：`web/src/design-tokens.css`（唯一令牌源）→ `web/src/ui-primitives.css` 与 `web/src/motion.css`（公共骨架与基础控件）→ 各模块专属 CSS（仅管本模块布局）。新增样式优先复用 `--t-*` 令牌与公共组件（`WorkbenchSelect`、`WorkbenchModal`、`WorkbenchContextMenu`、`ModuleAiDrawer`），并保持 `scripts/check-ui-spec.mjs` 检查通过，不在项目级常驻规则写死具体视觉细节。
- 产品文案聚焦工作台自身能力和实际状态；界面改动完成后核对实际窗口受影响区域的显示与交互。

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

## 项目专属护栏（全局规则外的补充）

- 暂无。
- 通用护栏（冷眼审查 / 圆桌 / Obsidian 捕获 / 脱敏 / 规则同步）均以全局 AGENTS.md 为准，本文件不再重抄，源头改则处处改。
