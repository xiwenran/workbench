# Content Workbench 路线图

本文件管 Content Workbench（xhsbj）项目的跨阶段规划。V1→V2→V3→V4→V5 各版本演进全部在本文件维护，**不开多份 roadmap**。

**结构说明（2026-07-21 改造）**：本文件只保留「当前主线状态（按专项分组，每组五项固定结构）+ 待确认区 + 未排期 + 已关闭索引」；判断项目现在走到哪一步只看本文件，不需要通读全文。每个专项的详细背景、决策过程、踩坑记录下沉到 `docs/roadmap/`（已关闭）与 `docs/roadmap/pending/`（待确认）子文件。**子文件不写状态、不写进度、不写下一步**——文中残留的 ✅/🚧/⏸ 等状态记号只是下沉时的原文快照，判断当前状态只认本文件。改造参考试点：`~/teacher/docs/roadmap.md`。

---

## 当前主线状态

### [V5-P4] 界面信息架构重做（当前焦点）  [详情 →](roadmap/v5-p4-3-text-tools-group.md)（P4-3，其余子项详情见对应已关闭条目链接）
- 当前阶段: P4-1 新导航壳层、P4-2 内容做图组仍在重做中（2026-07-10 用户验收未通过后二次调整）；P4-6 信息架构简化已重做完成，待用户验收（commit 1e13c42）
- 一句话现状: P4-3/P4-4/P4-5/P4-8 已关闭；P4-1/P4-2 重做中 + P4-6 待验收；整体等用户三件自测收官
- 阻塞: 等用户三件自测——①P4-1/P4-2/P4-6 整体界面终验；②设置页「AI 服务→出图引擎→一键填 火山方舟出图」填 API Key 真跑一张图；③YouTube 字幕真实网络自测
- 最近验证: 2026-07-12 P4-8 Playwright 15 项断言全过 + core 80/80 + check/build 通过，/health 正常
- commit hash: `ea3291b`（P4-8，最新一次验证提交；P4-1/P4-2 初版见 `b5580b3`，已被用户驳回重做）

### [V5-P2-2] baoyu 出图中转站接入
- 当前阶段: 代码已实现（commit `bbcd430`），待用户配置中转站 key 后端到端自测
- 一句话现状: 中转站 key 注入逻辑就绪（`OPENAI_API_KEY`/`OPENAI_BASE_URL`），尚无真实生图验证
- 阻塞: 等用户提供第三方中转站 API key
- 最近验证: 无（仅代码走查与单测，未真机出图验证）
- commit hash: `bbcd430`

---

## 待确认区（等用户裁决：还在做 / 已关闭 / 废弃归档）

### V4 归档 — Studio Flow 全量视觉重构（搁置，形态切换至 V5）  [原文快照 →](roadmap/pending/v4-studio-flow-electron-legacy.md)
- 缺什么: 全部子项均为 ⏸ 待启动，从未开始施工，无 commit 记录；标题已自陈「搁置」但未见正式关闭动作
- 待裁决: 是否确认为历史设计方案归档（未实施，被 V5 形态切换直接取代）？
- 建议: 建议确认为历史归档，仅保留 Studio Flow 视觉设计方案作参考，无需继续追踪

---

## 未排期

- V5-P5：扩展（留口，暂不启动）⏸ ——①接入 baoyu 更多 skill（漫画/信息图/封面/幻灯片等已 vendored，按 catalog 接入网页）；②发布功能（复制 + 打开平台编辑器）迁移到网页；③可选：未来用 Tauri/打包成轻量应用（仅在确有分发需求时）

---

## 已关闭

- V5-P0 后端骨架 + core 接入 ✅ `7f0a599` — 验证: /health 正常，4 个路由文件（bootstrap/projects/skills/system）+ secret-store.ts AES-256-GCM，createProject 和 getBootstrapState 端到端验证通过，本地启动器双击可用 [详情 →](roadmap/v5-p0-backend-skeleton.md)
- V5-P1 网页前端骨架 ✅ `bf3d736` — 验证: 6 模块迁移完成并与后端联通，bootstrap + createProject 端到端验证通过，Electron 专有交互（文件选择/外链/reveal-path）改浏览器方案验证通过 [详情 →](roadmap/v5-p1-web-frontend-skeleton.md)
- V5-P2-1 claude-P 文字引擎 ✅ `bbcd430` — 验证: claude-cli 动态路径探测 + `--` 分隔符修复 + 预注入 chatProvider，翻译/改写任务全链路验证通过 [详情 →](roadmap/v5-p2-1-claude-p-text-engine.md)
- V5-P2-3 引擎扩展（火山引擎 + Codex 订阅管道） ✅ `63bff66` — 验证: codex-cli 真机端到端翻译验证输出「你好」，core 80/80、check、build 通过；火山方舟模板请求构造有单测（真实调用待用户填 key，已归入 V5-P4 当前主线自测清单） [详情 →](roadmap/v5-p2-3-engine-expansion-ark-codex.md)
- V5-P3-1 清理 Electron 残留 ✅ `00b3a98` — 验证: git rm apps/desktop 43 文件 + electron-builder.yml + tsconfig.build.json，8 个桌面端依赖移除，core 79/79、check、build:web 通过，grep 无运行时残留，/health 正常 [详情 →](roadmap/v5-p3-1-electron-cleanup.md)
- V5-P3-2/3 文档更新 + 一键启动收尾 ✅ `d1f9ce8` — 验证: CLAUDE.md/README.md/docs/status/current-progress.md 同步更新；scripts/start-app.mjs 一键启动，创建项目→导入→翻译→导出全链路文字任务验证通过（出图另计入 V5-P2-2） [详情 →](roadmap/v5-p3-docs-and-launch.md)
- V5-P4-3 文字工具组 ✅ `6e469c1` — 验证: 翻译/整理排版/转HTML/网页转MD/图片压缩五项真机验证通过，产物落项目 text-tools/；非阻断遗留：YouTube 字幕待用户真实网络自测（已归入 V5-P4 当前主线自测清单）、claude-cli 偶发泄漏全局规则文本（修复单已派） [详情 →](roadmap/v5-p4-3-text-tools-group.md)
- V5-P4-4 发布组 + 设置页用户视角化 ✅ `727d5c2` — 验证: 四平台页浏览器实测通过（字数提示/复制/打开编辑器调用参数核对），设置页 20 余处文案人话化截图核对无遗留；非阻断遗留：产物带入正文接口、两处标签文案未人话化（不在本单文件范围，另行排期） [详情 →](roadmap/v5-p4-4-publish-group-settings.md)
- V5-P4-5 清理旧流水线模块 + 端到端验证 ✅ `de99a6b` — 验证: 六个旧流水线模块 + 两个孤儿组件删除，App.tsx -324 行、styles.css -2109 行，core 80/80、web 组件 6/6、check/build 通过，/health 与 bootstrap 实测正常 [详情 →](roadmap/v5-p4-5-cleanup-legacy-pipeline.md)
- V5-P4-8 设置页交互细化 ✅ `ea3291b` — 验证: Playwright 真实页面 15 项断言全过，core 80/80、check/build 通过，顺带根治全局 input 宽度拉宽 checkbox 的 CSS 坑 [详情 →](roadmap/v5-p4-8-settings-page-refinement.md)
- V3 归档（UI 改进） ✅ `0a7c6bc`+`311db91` — 验证: P0-A/P0-B/P1/P2 全量完成（`0a7c6bc`），附加项（五大技能 quickPresets 补全、截图目录缺口修复、封面图「不指定」选项）收口至 `311db91` [详情 →](roadmap/v3-ui-improvements.md)
- V2 归档（baoyu-skills 全量引入） ✅ `7005f26` — 验证: 冷眼审查 9 条修复完成，63/63 测试全绿，tag v2.0.0 [详情 →](roadmap/v2-baoyu-skills-full-adoption.md)
- V1 归档（Content Workbench 完整实现） ✅ `40f1440` — 验证: 6 模块导航/项目创建/导入/整理/翻译/视觉生成/HTML导出完整实现，打包 内容工作台-1.0.0-arm64.dmg（214MB，ad-hoc 签名） [详情 →](roadmap/v1-content-workbench.md)
