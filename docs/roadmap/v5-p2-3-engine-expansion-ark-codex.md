原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

#### P2-3：引擎扩展——火山引擎 + Codex 订阅管道（2026-07-11 用户定向）
- 目标：文字引擎新增两个 provider：①火山引擎方舟 API Key 直调模型（2026-07-11 用户确认此形态；OpenAI 兼容接口，设置页填 Key+模型名，文字与出图 Seedream 均可走）；②codex-cli provider（spawn 本机 Codex CLI headless，复用 Codex 订阅，零额外费用，形态对齐现有 claude-cli provider）。设置页可选默认引擎；现有 claude-cli 保留，默认行为不变
- 状态：✅ 已完成（commit 63bff66；codex-cli 真机端到端翻译验证输出「你好」，core 80/80、check、build 通过；火山方舟模板请求构造有单测，真实调用待用户填 key）
- 断点情报（复工直接用）：已核实现有 `openai-compatible` provider 类型支持自定义 base URL+key+model，火山方舟走「复用该类型+设置页加一键预填模板」路径（ark 端点 `https://ark.cn-beijing.volces.com/api/v3`，默认模型 `doubao-seed-1-6-250615`），不新造 provider 类型；codex-cli provider 参照 `packages/core/src/claude-cli-provider.ts` 形态，无头命令候选 `codex exec`，必须真机实测输出格式后再写解析、注意 cwd 隔离防 AGENTS.md 污染
