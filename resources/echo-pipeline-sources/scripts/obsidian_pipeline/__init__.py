"""obsidian_pipeline — Wave 3 统一 CLI 与工程工具。

本包只包装已验证的 Wave 1 / Wave 2 流程，不引入新的数据库或平台。

子模块：
  cli              — 统一入口，默认 dry-run
  channel_tools    — 渠道工具尽调数据与渠道失败模式
  markdown_templates — Obsidian Markdown 草稿生成
  dedupe           — 去重 dry-run（只报告，不写入）
  retrieve         — 只读检索底座（索引页 + frontmatter + ripgrep）
  topic_flow       — 选题库读取与状态流转（确认后只改 frontmatter status）
  topic_suggest    — 只读选题建议（note / compiled / published）
  topic_card_draft — 从选题库进入统一图文卡片草稿创作
  content_draft    — 统一图文卡片短文案（小红书 + 微信小绿书共用）
  course_outline   — 教程课程流（compiled / 项目经验 / SOP 只读编排）
  card_render      — guizang 配图流 preflight（默认 dry-run，失败软降级）
  usage_artifacts  — 配图 / 案例 / 教程 / 发布包产出物统一落盘
  publish_package  — 发布包生成流（统一短文案 + 配图状态 + manifest）
  publish_status_suggestion — published 层回写建议（不自动改正文）
  tool_audit       — 工具尽调表输出
  sqlite_assessment — SQLite 引入评估
  evidence_cases   — 证据案例流（raw / note / 项目 changelog 只读召回）

不做：
  - 不自动发布
  - 不自动写飞书
  - 不引入向量库 / RAG
  - 只读模块不实际写入 PersonalWiki
"""
