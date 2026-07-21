原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

#### P3-1：清理 Electron 残留
- 目标：删除 `apps/desktop/src/main.ts` / `preload.ts` / `electron-builder.yml` / 旧启动脚本；保留可参考的渲染层已迁出
- 验收：项目无 electron 依赖残留（`grep electron` 仅历史归档），`npm run check` 通过
- 状态：✅ 已完成（commit 00b3a98；git rm apps/desktop 43 文件+electron-builder.yml+tsconfig.build.json，8 个桌面端依赖移除、lockfile 收敛 386 包；core 79/79、check、build:web 通过，grep 无运行时残留，/health 正常）
