原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

#### P2-1：claude-P 文字引擎
- 目标：新增 `claude-cli` provider，后端 spawn `claude -p` 执行文字任务（翻译/改写/写稿）；作为 chat provider 的一个可选后端，复用 Claude 订阅
- 涉及文件：`packages/core/src/claude-cli-provider.ts`、`server/src/index.ts`（预注入 chatProviders）
- 验收：翻译/改写任务通过 `claude -p` 跑通，无需 chat API key
- 状态：✅ 已完成（2026-06-22；claude-cli 动态路径探测 + `--` 分隔符修复 + 预注入 chatProvider，全链路翻译验证通过）
