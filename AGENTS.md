# 业务工作台 — 项目开发说明

> 类型：`code` ｜ 路径：`~/workbench` ｜ Updated: 2026-12-30 ｜ 全局规范以当前端自动加载的 Echo 共享规则为准。

## 项目定位与模块架构

业务工作台按固定项目目录组织内容制作、发布排期与运营数据看板；正式桌面端由 Tauri 2 / Rust 加载 React 界面，同时提供零窗口本机回环守护 `workbench-desktop --headless-bridge` 与零 Tauri 编译依赖的云端发布服务 `workbench-publish-server`。

- 主界面固定收口为 3 个一级业务模块 + 1 个设置入口：
  - `笔记制作`（默认首页）：模板配置、图片与视频合成、批量导出、拼图、资料导出与去水印。
  - `发布管理`：飞书排期同步、素材扫描、任务预演、蚁小二自动发布（个人蚁小二已停续费过渡，日常多号矩阵发布主力迁至 `~/IP内容实操/tools/fp-browser/`）与单条核验补发。
  - `运营数据`：包含「店铺数据」「选题参考」2 个只读看板页签；「店铺数据」由 `xiaohongshu-shop-ops` Skill 聚合 `digest/latest.json`，「选题参考」支持 `topic-radar` Skill 同步或本地 JSON / CSV 快照导入。
  - `设置`：收口为 5 个纯业务分区——「常规与导航」（侧栏显示开关、工作台名称与保存位置）、「发布配置」（发布账号与渠道连接）、「外部连接」（飞书授权/发布表格与外部 Skill 协作说明）、「制作与排期」、「关于与更新」。
- 桌面开发使用独立候选配置目录，不直接覆盖正式安装配置；涉及文件写入、建档与发布时须回读原任务编号验真。

## 现行 UI 与文案规范

- 样式采用 3 层结构：`web/src/design-tokens.css`（唯一令牌源）→ `web/src/ui-primitives.css` 与 `web/src/motion.css` → 各模块专属 CSS；优先复用 `--t-*` 令牌与公共控件（`WorkbenchSelect`、`WorkbenchModal`、`WorkbenchContextMenu`），保持 `node scripts/check-ui-spec.mjs` 通过（`!important <= 80`，原生 `<select> == 0`）。
- 界面文案、CLI 帮助信息、6 份业务 `SKILL.md` 及安装脚本说明遵循 `tech-doc-style-chinese` 规范（使用直角引号「」，避免第二人称与感叹号，保持中英文与数字间空格）。

## 项目坐标

| 类别 | 路径 |
|---|---|
| 项目主线路线图（本地） | `~/workbench/docs/roadmap.md` |
| 功能与自验地图（本地） | `~/workbench/docs/feature-map.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/workbench/README.md` |
| Obsidian 进度记录 | `~/Obsidian/PersonalWiki/项目/workbench/changelog/` |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/workbench/踩坑记录.md` |

## 开发入口与「3+3」跨平台业务 Skill

- 核心目录：`apps/desktop-rust/src/`（`main.rs` / `native_window.rs` 桌面与 `--headless-bridge` 入口，`publish_server_main.rs` 无头服务入口，`backend/` 纯 `url::Url` 业务后端）、`web/src/`（React 4 模块主路由）、`packages/core/src/`（共享类型与纯计算）、`apps/desktop-rust/stage-candidate.mjs`（组装宿主与技能资源）。
- 常规校验命令：`npm run check && node scripts/check-ui-spec.mjs && npm test && npm run build:web && node --test scripts/check-agent-skills.test.mjs && cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml`。
- **3 个单包即复现 Python Skill（0 工作台二进制依赖）**：
  - `topic-radar`（`resources/agent-skills/topic-radar/SKILL.md`，`scripts/yizhuan_radar_sync.py`）
  - `xiaohongshu-product-upload`（`resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md`，`upload.py`）
  - `xiaohongshu-shop-ops`（`resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md`，`shop_ops.py`，默认比特端口 `54345`）
- **3 个无头 Rust 引擎绑定 Skill（`127.0.0.1` 回环桥 `{app_data}/bridge/{channel}.json` + `Bearer` 鉴权）**：
  - `workbench-notes`（`resources/agent-skills/workbench-notes/SKILL.md`，`scripts/workbench-notes.mjs`，由桌面端或 `workbench-desktop --headless-bridge` 承载）
  - `workbench-publish`（`resources/agent-skills/workbench-publish/SKILL.md`，`scripts/workbench-publish.mjs`，支持 `--headless-bridge` 或 `workbench-publish-server --bridge-only --app-data <dir>/app-data`）
  - `baidu-netdisk`（`resources/product-workspace/skills/baidu-netdisk/SKILL.md`，支持 `workbench-desktop` 或 `workbench-publish-server` 的 `--netdisk-upload` / `--mcp-baidu-netdisk` / `--doctor --data-dir`，优先读取环境变量 `BAIDU_NETDISK_ACCESS_TOKEN` 并自动兼容本机历史凭据）
