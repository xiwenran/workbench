原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

## V2 归档（2026-04-18 完成，tag v2.0.0）

**主题**：baoyu-skills 全量引入（15 个 skill，Catalog-driven 架构）

### 关键里程碑

| 阶段 | 内容 | 关键 commit |
|------|------|-------------|
| Phase 1 | 通用 Skill Runtime 基础设施（skill-cli-runner、SkillParamForm）| — |
| P0 | 5 个视觉 skill Catalog-driven 架构（baoyu-cover-image / infographic / xhs-images / comic / article-illustrator）E2E 全通 | `99c7aaa` |
| P1 | 4 个文本 skill vendor（baoyu-format-markdown / translate / markdown-to-html / slide-deck）| — |
| P2 | 3 个导入工具 skill vendor（url-to-markdown / youtube-transcript / compress-image）| — |
| P3 | 3 个平台发布 skill vendor（post-to-x / wechat / weibo）+ 自动填写发布接入 | `885c988` |
| 收尾 | 冷眼审查 9 条修复，63/63 测试全绿，tag v2.0.0 | `7005f26` |

### 架构要点

- PromptCatalog 架构：视觉 skill 从 vendored SKILL.md + references/ 读维度与选项，UI 动态渲染
- SkillParamSchema：CLI skill 参数 schema 系统，支持 SkillParamForm 动态渲染
- safeStorage：macOS Keychain 托管 API 密钥加密（`enc:` 前缀）
