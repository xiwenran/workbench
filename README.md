# 业务工作台

业务工作台是一款面向内容运营与虚拟产品团队的桌面应用（支持 macOS 与 Windows），基于 Tauri 2 / Rust 宿主与 React / TypeScript 界面构建。应用以本地项目目录组织素材、成图、发布排期、商品上架与运营数据，并通过本机已安装的官方 AI 命令行工具提供对话与自动化辅助。

## 核心模块

主导航收口为 5 个业务模块与 1 个设置入口：

1. **AI 对话**：调度本机已安装的官方 CLI（`codex`、`agy`、`grok`），支持 `plan`（只读规划）与 `auto`（工作区自动执行）模式。当所选 CLI 尚未登录时，输入区上方会展示未登录提醒卡，支持「复制登录命令」「打开终端登录」与切回窗口自动复检；三端均未安装时，其余 4 个业务模块仍可独立使用。
2. **笔记制作**：提供模板配置、图片与视频合成、批量导出、拼图（含「教师课件双页封面」固定模板）、PPT / Word 资料导出与去水印功能。
3. **发布管理**：连接飞书多维表格与蚁小二渠道，支持目录扫描、排期预演、自动调度、单条核验与失败补发。
4. **商品与网盘**：面向小红书千帆店铺提供商品模板管理、批量商品上传与百度网盘受控上传、分享链接管理。
5. **运营数据**：包含 3 个页签：
   - **账号数据**：多账号概况、发布趋势、作品排名、选题分组对比与本地快照导入。
   - **店铺数据**：千帆订单导出与店铺经营指标看板。
   - **选题参考**：按主题分组浏览参考选题与互动数据；支持直接导入本地 JSON / CSV 快照，未配置外部采集器时自动保持只读可用。
6. **设置**：分为「AI 引擎」「项目管理」「发布与店铺」「外部连接」「制作与排期」「Agent 接入」「关于与更新」7 个分区。

## 跨平台业务 Skill 与本地 HTTP 桥

工作台内置 6 项跨平台业务 Skill，均支持 macOS 与 Windows，并随包附带 `bundled-node` 运行时，不要求用户额外配置 Node.js 环境变量：

| Skill 名称 | 路径 | 用途 |
|---|---|---|
| `workbench-notes` | `resources/agent-skills/workbench-notes/SKILL.md` | 驱动笔记制作任务（模板合成、拼图、Office 导图、翻页视频） |
| `workbench-publish` | `resources/agent-skills/workbench-publish/SKILL.md` | 扫描素材目录、预演排期、提交飞书导入与回读任务状态 |
| `topic-radar` | `resources/agent-skills/topic-radar/SKILL.md` | 同步或通过 `import` 子命令导入本地 JSON / CSV 选题参考快照 |
| `baidu-netdisk` | `resources/product-workspace/skills/baidu-netdisk/SKILL.md` | 通过工作台受控入口上传网盘文件与管理分享链接 |
| `xiaohongshu-product-upload` | `resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md` | 批量上传与更新千帆商品（支持无图模式与多店批处理） |
| `xiaohongshu-shop-ops` | `resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md` | 导出千帆店铺订单、经营数据与商品分类 |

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
