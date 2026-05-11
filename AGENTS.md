# 小红书笔记 — Codex 项目说明

## 项目概述

Content Workbench：macOS 桌面端个人内容工作台，覆盖导入→整理→翻译→视觉生成→导出全流程。

## 重要约束

- 技术栈：Electron + React + TypeScript，单仓结构
- 业务逻辑在 `packages/core`，Renderer 保持薄（只做编排和展示）
- API key 使用 Electron safeStorage 加密存储
- 项目存储：SQLite 索引 + 真实文件夹落盘（保留可见性）
- 视觉后端双路径：直接 image provider + baoyu-imagine runner
- 当前只做 macOS，不做 Windows 版本

---

## ⚡ Echo 会话检查清单（每次任务完成前必查）

完成任何实质性改动后，**在报告完成之前**，按顺序检查：

**① 高风险改动？→ 冷眼审查**
- 触发条件：发布逻辑 / 写入文件或数据库 / 防重复机制
- 操作：说"我将触发冷眼审查"，派 worker 读取 echo-reviewer.md 做审查，或使用 App Review

**② 方向性问题出现？→ 主动建议圆桌讨论**
- 触发条件：项目定位、产品路线、架构主线；用户表达"要不要 / 像 A 还是像 B / 感觉但不确定"；或主会话自己准备列出 ≥2 个互斥方向
- 操作：在回答之前先停下，说"这是方向性问题，建议三省讨论。可以输入「圆桌讨论：[问题]」触发多 Agent 分析。"
- 注意：主动建议圆桌不等于擅自执行圆桌。用户确认后才执行完整 roundtable。

**③ 有实质改动？→ Obsidian 捕获**
- 触发条件：新功能完成 / 重构 / bug 根因找到 / 推送 GitHub
- 操作：展示 changelog 草稿，等用户确认后写入 `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/`

**④ git push 前 → 脱敏扫描**
- 检查：`/Users/用户名/`绝对路径、token、邮箱、AppID
- 发现敏感内容：立即停下告知用户，修改后再推
