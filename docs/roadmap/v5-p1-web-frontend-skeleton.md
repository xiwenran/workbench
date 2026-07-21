原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

### P1：网页前端骨架

#### P1-1：Vite + React 前端工程 ✅
- 目标：新建 `web/` 包（Vite + React + TS），继承 V4 Studio Flow 视觉 token
- 涉及文件：`web/`（新建工程）、`web/src/styles.css`（继承 `--studio-*` token）
- 验收：`npm run dev:web` 启动，空壳页面可访问
- 状态：✅ 已完成（commit bf3d736；Vite 5274 端口，/api proxy 到 3722）

#### P1-2：API 桥接层改造 + 6 模块迁移 ✅
- 目标：把现有 React 渲染层（6 模块组件）迁入 `web/`，`workbench-api.ts` 从 `window.contentWorkbench.xxx()` 改为 `fetch('/api/xxx')`；组件逻辑尽量不动
- 涉及文件：`web/src/components/modules/*`（迁移）、`web/src/lib/workbench-api.ts`（改 fetch）、`web/src/App.tsx`（迁移）
- 验收：6 模块在网页中渲染正常，与后端联通
- 状态：✅ 已完成（commit bf3d736；bootstrap + createProject 端到端验证通过）

#### P1-3：Electron 专有交互改浏览器方案 ✅
- 目标：文件选择（dialog→`<input type=file>` 或后端目录选择）、外链打开（shell→`window.open`/后端 open）、文件夹定位等改造
- 涉及文件：相关模块组件 + 后端辅助路由（system.ts 已有 reveal-path / open-external）
- 验收：导入文件、打开产物等交互在网页可用
- 状态：✅ 已完成（commit bf3d736；P0 system.ts 已有所有必要路由，前端改造：file→input[type=file]，external→window.open，reveal→POST /api/system/reveal-path）
