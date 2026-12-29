# 业务工作台 — 项目开发说明

本文件提供业务工作台（`workbench`）项目的现行协作入口；通用协作规范以全局规则为准。

Updated: 2026-12-23

## 项目定位

业务工作台以可见项目目录和持久化产物组织内容制作、发布排期、商品上架、运营数据与 AI 对话。本地源码根目录为 `~/workbench/`，正式桌面端由 Tauri 2 / Rust 宿主加载 React 界面。

## 产品边界与模块架构

- 主界面固定收口为 5 个一级业务模块 + 1 个设置入口：
  - `AI 对话`：调用本机已安装的官方 CLI（`codex`、`agy`、`grok`），提供未登录强提醒引导、一键打开终端登录与切回窗口自动复检；支持 `plan`（只读规划）与 `auto`（工作区自动执行）两种执行模式。
  - `笔记制作`：模板配置、图片与视频合成、批量导出、拼图、资料导出与去水印。
  - `发布管理`：飞书排期同步、素材扫描、任务预演、蚁小二自动发布与单条核验补发。
  - `商品与网盘`：千帆商品上传、模板管理、百度网盘批量上传与分享链接管理。
  - `运营数据`：包含「账号数据」「店铺数据」「选题参考」3 个页签；「选题参考」支持本地 JSON / CSV 快照导入，未配置外部采集器时自动降级为只读展示。
  - `设置`：收口为 7 个分区——「AI 引擎」「项目管理」「发布与店铺」「外部连接」「制作与排期」「Agent 接入」「关于与更新」。
- 业务模块按固定业务目录读写数据，切换对话工作目录不影响其他业务模块的数据归属。
- 桌面开发使用独立的开发或候选配置目录，不直接覆盖正式安装配置。

## 现行 UI 与交互规范

界面架构参考 `docs/ui-conversation-design.md` 与最新确认决策执行：

- 样式架构采用 3 层：`web/src/design-tokens.css`（唯一令牌源）→ `web/src/ui-primitives.css` 与 `web/src/motion.css`（公共骨架与基础控件）→ 各模块专属 CSS（仅负责本模块布局）。
- 新增样式优先复用 `--t-*` 令牌与公共组件（`WorkbenchSelect`、`WorkbenchModal`、`WorkbenchContextMenu`、`ModuleAiDrawer`），并保持 `node scripts/check-ui-spec.mjs` 检查通过（`!important <= 80`，原生 `<select> == 0`）。
- 界面可见文案、CLI 帮助信息、6 份业务 `SKILL.md` 及安装脚本说明统一遵循 `tech-doc-style-chinese` 规范（使用直角引号「」，不使用第二人称与感叹号，保持中英文与数字间空格）。

## 项目坐标

Obsidian 知识库中本项目名为 **workbench**（中文显示名「业务工作台」），常用常青入口如下：

| 类别 | 路径 |
|---|---|
| 项目主线路线图（本地） | `~/workbench/docs/roadmap.md` |
| 功能与自验地图（本地） | `~/workbench/docs/feature-map.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/workbench/README.md` |
| Obsidian 进度记录 | `~/Obsidian/PersonalWiki/项目/workbench/changelog/`（按日期命名，取最新文件） |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/workbench/踩坑记录.md` |

## 当前架构与开发入口

| 位置 | 职责 |
|---|---|
| `apps/desktop-rust/src/main.rs`、`native_window.rs` | 桌面入口、原生窗口及独立配置目录启动。 |
| `apps/desktop-rust/src/backend/` | Rust 业务服务，包含三端官方 CLI 调度、本地 HTTP 桥、笔记制作、发布排期、商品与运营数据。 |
| `web/src/main.tsx`、`web/src/App.tsx` | React / TypeScript 页面入口、Tauri 桥接和 5 模块主路由。 |
| `packages/core/src/` | 纯前端计算模块与共享类型定义（零 Node 后端依赖）。 |
| `apps/desktop-rust/stage-candidate.mjs` | 将 Rust 宿主、React 构建产物、`bundled-node` 与 6 项业务 Skill 组装为独立候选目录。 |

在仓库根目录执行以下命令进行前端开发、类型检查、测试与构建：

```bash
npm run dev:web
```

```bash
npm run check
node scripts/check-ui-spec.mjs
npm test
npm run build:web
cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml
```

开发调试原生窗口：

```bash
cargo run --locked --manifest-path apps/desktop-rust/Cargo.toml -- \
  --native "$resources_dir" "$PWD/web/dist" "$dev_profile"
```

`resources_dir` 指向由 `stage-candidate.mjs` 生成、包含 `bundled-node` 与 `agent-skills` / `product-workspace/skills` 的资源目录；`dev_profile` 为开发专用配置目录（父目录须提前存在）。正式 macOS 应用随包界面入口位于 `Contents/Resources/renderer/index.html`。

## 6 项跨平台业务 Skill 与本地桥 CLI

所有内置 Skill 同时兼容 macOS 与 Windows，通过本地 `127.0.0.1` HTTP 桥（凭证文件 `{app_data}/bridge/{channel}.json`，`Authorization: Bearer <token>`）与工作台宿主通信：

- `workbench-notes`（`resources/agent-skills/workbench-notes/SKILL.md`，CLI：`scripts/workbench-notes.mjs`）
- `workbench-publish`（`resources/agent-skills/workbench-publish/SKILL.md`，CLI：`scripts/workbench-publish.mjs`）
- `topic-radar`（`resources/agent-skills/topic-radar/SKILL.md`，脚本：`resources/agent-skills/topic-radar/scripts/yizhuan_radar_sync.py`，支持本地 JSON / CSV 快照导入）
- `baidu-netdisk`（`resources/product-workspace/skills/baidu-netdisk/SKILL.md`，受控入口：`workbench-desktop --netdisk-upload` / `--mcp-baidu-netdisk`）
- `xiaohongshu-product-upload`（`resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md`，脚本：`upload.py`，支持无图 `--no-spec-images`、多店 `batch` 与 Windows 文件锁）
- `xiaohongshu-shop-ops`（`resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md`，脚本：`shop_ops.py`，默认比特端口 `54345`）

运行 `node --test scripts/check-agent-skills.test.mjs` 可一次性核验全部 6 份 `SKILL.md` 的文档命令、脚本白名单与文案规范。

## 约束清单

- 保持 project-folder-first 目录模型与中文界面优先，同时保留英文字段名和文件系统命名。
- React 通过既有桥接接口调用 Rust 服务，共用类型与纯计算模块统一维护在 `packages/core/src/`。
- AI 对话统一调度本机官方 CLI（`codex` / `agy` / `grok`），不在安装包内随包分发非官方 AI 客户端或自定义 LLM API 配置。
- 涉及文件写入、建档与发布时须回读原任务编号，以实际证据为准。
