# 业务工作台

业务工作台是一款面向内容运营与虚拟产品团队的桌面应用（支持 macOS 与 Windows），基于 Tauri 2 / Rust 宿主与 React / TypeScript 界面构建。应用以固定项目目录组织内容制作、发布排期与运营数据看板，同时提供零窗口本机回环守护 `workbench-desktop --headless-bridge` 与零 Tauri 编译依赖的云端发布服务 `workbench-publish-server`。

## 核心模块

主导航收口为 3 个业务模块与 1 个设置入口：

1. **笔记制作**（默认首页）：提供模板配置、图片与视频合成、批量导出、拼图（含「教师课件双页封面」固定模板）、PPT / Word 资料导出与去水印功能。
2. **发布管理**：连接飞书多维表格与发布渠道，支持目录扫描、排期预演、自动调度、单条核验与失败补发。
3. **运营数据**：包含 2 个只读看板页签：
   - **店铺数据**：由 `xiaohongshu-shop-ops` Skill 拉取千帆订单与数据中心并聚合 `digest/latest.json`，工作台只读展示并支持切换目录。
   - **选题参考**：由 `topic-radar` Skill 同步，或在右上角直接导入本地 JSON / CSV 快照浏览，未配置外部采集器时自动保持只读可用。
4. **设置**：分为「常规与导航」（侧栏显示开关、工作台名称与保存位置）、「发布配置」（发布账号与渠道连接）、「外部连接」（飞书授权/发布表格与外部 Skill 协作说明）、「制作与排期」、「关于与更新」5 个分区。

## 跨平台业务 Skill 与本地 HTTP 桥

工作台配套 6 项跨平台业务 Skill（3 项纯 Python 独立包 + 3 项无头 Rust 引擎绑定包），均支持 macOS 与 Windows：

| Skill 名称 | 路径 | 用途 |
|---|---|---|
| `workbench-notes` | `resources/agent-skills/workbench-notes/SKILL.md` | 驱动笔记制作任务（模板合成、拼图、Office 导图、翻页视频） |
| `workbench-publish` | `resources/agent-skills/workbench-publish/SKILL.md` | 扫描素材目录、预演排期、提交飞书导入与回读任务状态 |
| `topic-radar` | `resources/agent-skills/topic-radar/SKILL.md` | 同步或通过 `import` 子命令导入本地 JSON / CSV 选题参考快照 |
| `baidu-netdisk` | `resources/product-workspace/skills/baidu-netdisk/SKILL.md` | 网盘分片上传与官方 MCP 桥接（优先读环境变量 `BAIDU_NETDISK_ACCESS_TOKEN`，并兼容本机历史凭据） |
| `xiaohongshu-product-upload` | `resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md` | 独立批量上传与更新千帆商品（支持无图模式与多店批处理） |
| `xiaohongshu-shop-ops` | `resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md` | 独立导出千帆店铺订单、经营数据与商品分类，并聚合看板摘要 |

本地桥 CLI（`scripts/workbench-notes.mjs`、`scripts/workbench-publish.mjs`）统一通过本机回环地址 `http://127.0.0.1:<port>/api/local-cli/invoke` 通信，从 `{app_data}/bridge/{channel}.json` 读取随机端口与 `Bearer` 令牌，跨 macOS 与 Windows 保持一致协议。

## 本地开发与验证

前置环境：Node.js 22+、Rust 稳定版工具链（1.85+）、Python 3.11+。

```bash
# 安装依赖
npm install

# 启动前端开发服务器
npm run dev:web

# 类型检查（packages/core 与 web）
npm run check

# UI 规范检查（令牌层、!important 上限、零原生 <select>）
node scripts/check-ui-spec.mjs

# 运行全部核心与前端单元测试
npm test

# 核验 6 项业务 Skill、Windows 安装脚本与增量更新打包逻辑
node --test scripts/check-agent-skills.test.mjs \
  apps/desktop-rust/build-windows-installer.test.mjs \
  apps/desktop-rust/build-incremental-update.test.mjs

# 构建前端生产包
npm run build:web

# 编译检查 Rust 桌面宿主
cargo check --locked --manifest-path apps/desktop-rust/Cargo.toml
```

## 打包与安装

- **macOS 候选组装与本机安装**：通过 `apps/desktop-rust/stage-candidate.mjs` 组装候选资源目录，运行 `python3 scripts/install-mac-desktop.py` 完成应用安装、旧版废弃资源清理与 6 项 Skill 同步。
- **Windows 安装包与增量更新**：通过 `apps/desktop-rust/build-windows-installer.mjs` 与 `apps/desktop-rust/installer/windows/workbench.nsi` 生成 NSIS 安装包；通过 `apps/desktop-rust/build-incremental-update.mjs` 生成增量更新包。

详细交付记录与当前验收状态见 [路线图](docs/roadmap.md) 。
