# 业务工作台（workbench）功能与自验地图

> 遵循 Echo `engineering-patterns.md` 模式 15：仅记用户视角场景、界面/CLI 触发入口、稳定模块锚点（禁写行号防过期）与 Agent 本地最小自验命令。

| 用户视角场景 / 症状 | 触发入口 / 路由信号 | 核心源码与模块锚点 | Agent 本地最小自验命令 |
| --- | --- | --- | --- |
| `笔记制作`（PPT/Word 导图、实拍背景合成、拼图、双页封面、翻页视频或去水印）报错 | 左侧导航 `笔记制作` / `scripts/workbench-notes.mjs` | `apps/desktop-rust/src/backend/rongjing.rs`、`document_export.rs`、`scripts/workbench-notes.mjs` | `node --test scripts/check-agent-skills.test.mjs && npm run check` |
| `发布管理`（飞书排期同步、素材扫描、预演校验、蚁小二建档与原任务回读）异常 | 左侧导航 `发布管理` / `scripts/workbench-publish.mjs` | `apps/desktop-rust/src/backend/publishing.rs`、`publishing_cli.rs`、`publish_server.rs`、`scripts/workbench-publish.mjs` | `node --test scripts/check-agent-skills.test.mjs && npm test` |
| `商品上传与百度网盘`（独立 Skill 管线与无头网盘分片上传 / MCP 桥接）异常 | `xiaohongshu-product-upload` / `baidu-netdisk` Skill 与 `--netdisk-upload` / `--mcp-baidu-netdisk` | `apps/desktop-rust/src/backend/products/settings.rs`、`upload/cli.rs`、`resources/product-workspace/skills/` | `node --test scripts/check-agent-skills.test.mjs && cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml` |
| `运营数据`（「店铺数据 / 选题参考」双页签只读看板或 JSON/CSV 快照导入）显示异常 | 左侧导航 `运营数据` | `web/src/components/modules/SocialResearchModule.tsx`、`ShopOpsDashboardPanel.tsx`、`apps/desktop-rust/src/backend/research_radar.rs` | `npm run check && npm test` |
| `设置` 5 大分区（常规与导航、发布配置、外部连接、制作与排期、关于与更新）保存或连接状态异常 | 左侧导航 `设置` | `web/src/components/modules/SettingsModule.tsx`、`web/src/settings.css`、`apps/desktop-rust/src/backend/lark_status.rs`、`updates.rs` | `npm run check && cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml` |
| 无头回环桥（`--headless-bridge` / `--bridge-only`）或云端发布与网盘直连子命令异常 | `workbench-desktop --headless-bridge` / `workbench-publish-server --doctor` | `apps/desktop-rust/src/native_window.rs`、`publish_server_main.rs`、`scripts/workbench-bridge-client.mjs` | `cargo test --locked --manifest-path apps/desktop-rust/Cargo.toml --no-default-features --bin workbench-publish-server` |
| 界面出现原生 `<select>`、样式滥用 `!important`（超水位 80）或偏离设计令牌 | 全局样式与公共控件渲染 | `web/src/design-tokens.css`、`ui-primitives.css`、`ui-controls.css`、`scripts/check-ui-spec.mjs` | `node scripts/check-ui-spec.mjs && npm run build:web` |
| Tauri / Rust 原生窗口打包组装或 6 项内置 Skill 随包资源缺失 | 桌面候选包组装与安装 | `apps/desktop-rust/src/main.rs`、`native_window.rs`、`apps/desktop-rust/stage-candidate.mjs`、`scripts/install-mac-desktop.py` | `cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml` |
