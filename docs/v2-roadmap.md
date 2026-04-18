# V2 Roadmap — baoyu-skills 全量引入（Phase 1 ✅ / P0 🔄 / P1-P3 ⏳）

> **三状态约定**：`- [x]` 未开始 / `- [/]` 进行中 / `- [x]` 已完成
> **文档定位**：V2 全阶段路线图单文件。当前聚焦 P0（视觉模块 PromptCatalog 架构）详情；P1-P3 见文末概览。
> **主计划文件**：`~/.claude/plans/radiant-foraging-finch.md`
> **最后更新**：2026-04-17 P0 核心开发完成（任务 0-7 + 冷眼审查 + bug 修复 ✅，任务 8 E2E 待用户亲跑）
> **阶段现状**：Phase 1 ✅；P0 核心代码与测试全部落地（62/62），剩真实 API E2E 验证；P1-P3 未启动

---

## Context（新会话开工必读）

### 为什么有这份 P0

2026-04-17 发现原 V2 计划的根本假设错了：以为上游 21 个 baoyu-skills 都是 CLI 工具，实际上**只有 baoyu-imagine 是真·CLI**，其余大部分是 Claude Skill 定义（SKILL.md + references/ 纯 prompt 知识库）。

用户选方案 A：为视觉类 skill 专门做一层 **PromptCatalog 架构**——从 vendored SKILL.md + references/ 读出维度与选项，UI 按 catalog 动态渲染 select 组，构造 prompt 后送入 baoyu-imagine 生成图片。这才是真正"完整引入"上游设计系统的做法。

### 已完成的基线（Phase 1，勿重复）

- `packages/core/src/skill-cli-runner.ts` — 通用 CLI 执行器（baoyu-imagine 专用路径已验证）
- `packages/core/src/skill-param-schema.ts` — CLI 参数 schema 类型
- `packages/core/src/skill-schemas/{index.ts, baoyu-imagine.ts}` — schema 注册表
- `apps/desktop/src/renderer/components/SkillParamForm.tsx` — 通用动态表单
- `workbench-service.runVendoredSkill` + IPC（main/preload/contracts）已打通
- `packages/core/src/provider-factory.ts` — SSE bug 已修（加 `stream: false`）
- `presets.ts` 的硬编码 `/Users/xili/xhsbj` 已清理
- `npm run check && npm run build && npm test` **42/42 全绿**

### 上游 skill 真实结构（P0 范围）

| Skill | 结构 | P0 做法 |
|---|---|---|
| baoyu-cover-image | 纯知识库（SKILL.md + references/） | **catalog-driven**：读 5 维度 × 11 色系 × 7 渲染 |
| baoyu-infographic | 纯知识库 | **catalog-driven** |
| baoyu-xhs-images | 纯知识库 | **catalog-driven** |
| baoyu-comic | 知识库 + `scripts/merge-to-pdf.ts`（后处理） | catalog + 可选 PDF 合并 |
| baoyu-article-illustrator | 知识库 + `scripts/build-batch.ts`（构造 baoyu-imagine 批处理文件） | catalog + build-batch + baoyu-imagine 批量 |

### 上游 repo 位置

- GitHub：`https://github.com/JimLiu/baoyu-skills`
- 本地临时 clone：`/tmp/baoyu-skills-upstream/`（已存在，可直接拷贝；如过期重 clone `git clone --depth 1` 即可）

### 新会话开工必读

1. `~/.claude/plans/radiant-foraging-finch.md` — V2 主计划
2. 本文件 `docs/v2-roadmap.md`
3. `CLAUDE.md` — 项目规则（含三模型分工、Echo 检查清单）
4. `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md`
5. `packages/core/src/skill-cli-runner.ts` + `skill-param-schema.ts`（Phase 1 产物）
6. `/tmp/baoyu-skills-upstream/skills/baoyu-cover-image/SKILL.md`（上游样例）
7. `apps/desktop/src/renderer/components/modules/VisualModule.tsx`（当前视觉模块）

---

## P0 任务清单

### 0. 资料准备与落档

- [x] **clone 上游源码到 `/tmp/baoyu-skills-upstream`**（已完成）
- [x] **确认 5 个视觉 skill 的文件结构**（已完成：3 纯知识库 + 2 混合）
- [x] **抽样阅读并记录上游 SKILL.md 的 frontmatter 结构**（至少 cover-image、xhs-images、infographic、comic、article-illustrator 各一份，记录字段全集）

### 1. Vendor 5 个视觉 skill 源文件

- [x] **拷贝 `baoyu-cover-image` 全目录** → `vendor/baoyu-skills/skills/baoyu-cover-image/`（含 SKILL.md、references/；跳过 node_modules、.git）
- [x] **拷贝 `baoyu-infographic` 全目录** → `vendor/baoyu-skills/skills/baoyu-infographic/`
- [x] **拷贝 `baoyu-xhs-images` 全目录** → `vendor/baoyu-skills/skills/baoyu-xhs-images/`
- [x] **拷贝 `baoyu-comic` 全目录** → `vendor/baoyu-skills/skills/baoyu-comic/`（含 scripts/merge-to-pdf.ts）
- [x] **拷贝 `baoyu-article-illustrator` 全目录** → `vendor/baoyu-skills/skills/baoyu-article-illustrator/`（含 prompts/、scripts/build-batch.ts）
- [x] **更新 `packages/core/src/baoyu-skill-vendor.ts`**（如需登记新 vendored skill 供 bootstrap 返回状态）

### 2. SkillCatalog 读取层

- [x] **新建 `packages/core/src/skill-catalog-types.ts`**
  - `SkillDimension`：维度定义（key、label、options、required、default）
  - `SkillCatalog`：skill 元数据 + dimensions + prompt 模板位置 + reference 文件索引
  - `SkillCatalogOption`：单个 option（value、label、描述、预览图相对路径）
- [x] **新建 `packages/core/src/skill-catalog-reader.ts`**
  - `readSkillCatalog(vendorRoot, skillName): Promise<SkillCatalog>` —— 从 SKILL.md frontmatter + references/ 里抽维度
  - 解析 SKILL.md 的 YAML frontmatter（用 `yaml` 或手写轻量 parser，不引入新依赖则手写）
  - 解析 references/dimensions/*.md（约定的 markdown 格式）
  - references/palettes/*.md 等展开为 options
- [x] **新建 `packages/core/src/skill-catalog-registry.ts`**
  - 懒加载 5 个视觉 skill 的 catalog 并缓存
  - 暴露 `getCatalog(skillName)` / `listCatalogs(category)`
- [x] **补单元测试 `skill-catalog-reader.test.ts`**
  - mock 一份最小化 SKILL.md + references/，断言 dimensions/options 解析正确

### 3. PromptBuilder 层

- [x] **新建 `packages/core/src/visual-prompt-builder.ts`**
  - `buildVisualPrompt(input: { catalog, dimensions, articleContext }): { prompt: string; negativePrompt?: string; aspectRatio: string }`
  - 按 catalog 的 prompt 模板（SKILL.md 里的 base prompt + dimension 片段组合）填空
  - 输出纯字符串，不绑定任何 provider
- [x] **补单元测试 `visual-prompt-builder.test.ts`**
  - 覆盖每个 skill 的典型维度组合 → 期望 prompt 含关键片段

### 4. Catalog → baoyu-imagine 管道

- [x] **新建 `packages/core/src/visual-skill-runner.ts`**
  - `runCatalogVisual(input: { skillName, dimensions, projectId, providerId }): Promise<{ imagePath?: string; imagePaths?: string[] }>`
  - 流程：读 catalog → buildVisualPrompt → 写 prompt 文件到项目 visuals/prompt-*.md → 调 SkillCliRunner 跑 baoyu-imagine → 返回产物路径
  - 多图场景（xhs-images、comic、article-illustrator）：按章节 or 按卡片循环出图
  - 失败时抛出包含 skillName 的 Error（SkillRunner 需要 stepIndex 兼容）
- [x] **在 `workbench-service.ts` 增加 `runCatalogVisualSkill` 方法**（复用 runVendoredSkill 的 provider 注入逻辑）
- [x] **IPC 打通**：contracts.ts / preload.ts / main.ts 暴露 `runCatalogVisualSkill`
- [x] **补单元测试**：workbench-service.test.ts 增加 catalog 视觉 skill 的 E2E（mock exec）

### 5. SkillStep 扩展（串联支持）

- [x] **`skill-types.ts` 增加 `CatalogVisualStep`**
  - `{ type: "catalog-visual"; skillName: string; dimensions: Record<string, string>; providerId?: string }`
  - 加入 SkillStep union
- [x] **`skill-runner.ts` executeStep 增加 `case "catalog-visual"` 分支**，调 service.runCatalogVisualSkill
- [x] **`SkillServiceAdapter` 接口加对应方法**
- [x] **stepLabel 处理 catalog-visual**（显示 skill displayName + 主要 dimension）

### 6. VisualModule UI 改造

- [x] **新建 `apps/desktop/src/renderer/components/VisualCatalogForm.tsx`**
  - props：`{ catalog: SkillCatalog; values: Record<string, string>; onChange }`
  - 按 catalog.dimensions 渲染 select 组；每个 option 可带预览图缩略图
  - 复用 SkillParamForm 的样式规范
- [x] **修改 `apps/desktop/src/renderer/components/modules/VisualModule.tsx`**
  - 左侧边栏 5 种图片类型（保留现状）
  - 右侧配置区：上方"快速预设"（3-5 个一键维度组合，从 catalog 读） + 下方 `<VisualCatalogForm>`
  - 「生成图片」按钮 → `window.workbenchApi.runCatalogVisualSkill({...})`
  - 产物预览复用现有单图/多图分支
- [x] **移除旧的 `VisualPresetPicker` 硬编码 4 个 preset 的使用**（文件可保留，未来 V2.1 清理）
- [x] **App.tsx 新增 state：`catalogDimensions: Record<string, string>`**
  - 持久化到 Settings（若 kind 切换则重置）

### 7. "快速预设"捷径（用户体验）

- [x] **catalog 里增加 `quickPresets: { id, label, dimensions }[]` 字段**
  - 每个视觉 skill 3-5 个推荐组合（如封面图："杂志 warm+flat-vector+title-subtitle / 极简 mono+flat-vector+title-only / 科技 cool+digital+title-only"）
  - 从上游 references/style-presets.md 派生
- [x] **UI 呈现为卡片行**，点击自动填充下方 catalog form

### 8. 回归与端到端验证

- [x] **`npm run check` 通过**
- [x] **`npm run build` 通过**
- [x] **`npm test` 全绿**（新增测试 ≥ 6 条：catalog-reader ×1、prompt-builder ×5）
- [x] **E2E：封面图**——✅ 用户本机验证通过（2026-04-17）
- [x] **E2E：信息图**——✅
- [x] **E2E：小红书图文**——✅
- [x] **E2E：文章插图**——✅
- [x] **E2E：漫画**——✅
- [x] **旧路径不回归**：`generateVisual` / `exportHtml` / 旧 VisualPresetPicker / `handleGenerateVisual` 均保留（冷眼审查确认）

### 9. 收尾

- [x] **更新 `docs/v2-roadmap.md`**（本文件）
- [x] **写 Obsidian changelog** `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/2026-04-17.md`
- [x] **更新 `~/.claude/plans/radiant-foraging-finch.md`** Phase 2 章节标记已完成
- [x] **触发冷眼审查**（Level 2）——抓到 2 阻断 + 2 疑点，已全部修复，62/62 全绿
- [x] **告知用户 P0 完成** ✅ E2E 全部通过，2026-04-17 P0 正式完成

---

## 关键文件路径速查

### 新建
- `packages/core/src/skill-catalog-types.ts`
- `packages/core/src/skill-catalog-reader.ts`
- `packages/core/src/skill-catalog-registry.ts`
- `packages/core/src/skill-catalog-reader.test.ts`
- `packages/core/src/visual-prompt-builder.ts`
- `packages/core/src/visual-prompt-builder.test.ts`
- `packages/core/src/visual-skill-runner.ts`
- `apps/desktop/src/renderer/components/VisualCatalogForm.tsx`
- `vendor/baoyu-skills/skills/baoyu-cover-image/**`
- `vendor/baoyu-skills/skills/baoyu-infographic/**`
- `vendor/baoyu-skills/skills/baoyu-xhs-images/**`
- `vendor/baoyu-skills/skills/baoyu-comic/**`
- `vendor/baoyu-skills/skills/baoyu-article-illustrator/**`

### 修改
- `packages/core/src/skill-types.ts`（SkillStep + CatalogVisualStep）
- `packages/core/src/skill-runner.ts`（executeStep dispatch）
- `packages/core/src/workbench-service.ts`（新增 runCatalogVisualSkill）
- `packages/core/src/baoyu-skill-vendor.ts`（登记新 vendored skill 状态）
- `packages/core/src/workbench-service.test.ts`（catalog E2E）
- `apps/desktop/src/shared/contracts.ts`（IPC 合约）
- `apps/desktop/src/preload.ts`
- `apps/desktop/src/main.ts`
- `apps/desktop/src/renderer/App.tsx`（catalogDimensions state）
- `apps/desktop/src/renderer/components/modules/VisualModule.tsx`

### 不碰
- `packages/core/src/baoyu-imagine-runner.ts`（保持 Phase 1 稳态）
- `packages/core/src/skill-cli-runner.ts`（同上）
- `packages/core/src/skill-param-schema.ts`（CLI schema，未来 P1-P4 的 CLI skill 用）
- `apps/desktop/src/renderer/components/SkillParamForm.tsx`（CLI form，未来 P1-P4 用）

---

## 派单策略（按 CLAUDE.md 三模型规则）

- **任务 0、1**（资料准备 + vendor）：🅰️ **自主模式** 派 Codex。单派一次性完成。
- **任务 2、3、4、5**（catalog reader + prompt builder + runner + skill-types 扩展）：🅱️ **施工模式**。这是架构层，Opus 主会话先把 catalog 结构敲定，再派 Codex。建议本 P0 的核心施工就一次性派出（含 2-5）。
- **任务 6、7**（UI）：🅰️ **自主模式**。catalog 层定好后，UI 相对机械。
- **任务 8**（E2E 验证）：Opus 主会话主导，真实 API 调用不适合自动化。
- **任务 9**（收尾）：Opus 主会话。

**预计总工期**：10-14 天（含 catalog 解析稳定性调优）。

---

## 风险登记

| 风险 | 概率 | 应对 |
|---|---|---|
| 上游 SKILL.md frontmatter 格式不稳定 | 中 | catalog-reader 写成容错型，未识别字段忽略而非崩 |
| references/ 结构各 skill 不同 | 高 | 每 skill 可能需要单独的 parse hint；不强求统一 parser |
| baoyu-imagine 对 prompt 长度有限制 | 中 | prompt-builder 加截断 + 记录原始长度 |
| 多图场景 API 费用爆涨 | 中 | UI 上明显提示"将调用 N 次出图服务"，N > 3 加二次确认 |
| catalog 改动后 UI 自动重渲染导致用户丢失未保存选择 | 低 | state 做 kind-level 隔离，切换 kind 时才重置 |
| 上游更新 catalog 破坏 vendored 版本 | 低 | vendor 是快照，只有主动 re-vendor 才变；记录 vendor 时的 upstream commit hash |

---

## 完成标志（P0）

1. `docs/v2-roadmap.md` P0 章节所有任务 `- [x]` 打勾
2. `npm run check && npm run build && npm test` 全绿
3. 5 种图片类型各跑通一次真实生成
4. `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/` 新增 entry
5. Git 提交前做脱敏扫描（按 CLAUDE.md 规则）

---

---

# V2 全局阶段规划（P0-P3 概览）

> 本节把 `~/.claude/plans/radiant-foraging-finch.md` 主计划里的阶段规划物理化到这里，方便后续会话单文件接手。
> P0 的完整三态清单见本文件上半部。P1-P3 进入对应阶段时，在本文件内把该阶段的概览**就地展开为完整三态清单**（当前 P0 的结构模板），并把已完成阶段的清单折叠为小结，保持单文件自洽。

## 阶段映射

| 阶段 | 对应主计划 | 范围 | 模式 | 工期 |
|---|---|---|---|---|
| ✅ Phase 1 | Phase 1 | 通用 Skill Runtime 基础设施（已完成） | 🅱️ 施工 | 5 天（实际 1 天） |
| ✅ P0 | 原 Phase 2 改版 | 5 视觉 skill（PromptCatalog 架构，方案 A）— E2E 全通过 2026-04-17 | 🅱️+🅰️ 混合 | 10-14 天（实际 1 天） |
| ✅ P1 | Phase 3 | 4 文本 skill（translate/format-markdown/markdown-to-html/slide-deck）— 完成 2026-04-18 | 🅰️ 自主 | 6 天（实际 1 天） |
| ✅ P2 | Phase 4 | 3 导入/工具 skill（url-to-markdown/youtube-transcript/compress-image）— 完成 2026-04-18 | 🅰️ 自主 | 4 天（实际 <1 天） |
| ✅ P3 | Phase 5 | 3 平台发布 skill（post-to-x/wechat/weibo）— 完成 2026-04-18 | 🅱️ 施工 | 10 天（实际 <1 天） |

总预估：**30-45 天**（P0 因方案 A 从 8 天拉到 10-14 天）

---

## ✅ P1 — 文本处理（原 Phase 3）完成 2026-04-18

**Vendor 4 个 CLI skill**（全部完成）：
- [x] `baoyu-format-markdown` — `enhanceContent` 改走 CLI runner，fallback 旧 LLM 路径
- [x] `baoyu-translate` — vendor + chunker schema 注册（翻译主逻辑仍 LLM，scripts 是辅助工具）
- [x] `baoyu-markdown-to-html` — `exportHtml` 改走 CLI runner（主题/颜色/字体参数），fallback 旧内置转换
- [x] `baoyu-slide-deck` — vendor + merge-to-pptx schema 注册（主 slide 生成 LLM 驱动，scripts 是后处理合并）

实际产出：4 个 vendor 目录 + 4 个 SkillParamSchema + 2 个核心方法替换 + 所有旧路径保留作 fallback。测试 63/63 全绿。

---

## ✅ P2 — 导入与工具（原 Phase 4）完成 2026-04-18

**Vendor 3 个 CLI skill**（全部完成）：
- [x] `baoyu-url-to-markdown` — vendor + schema（Chrome CDP baoyu-fetch CLI，含 headless/wait-for/download-media 参数）
- [x] `baoyu-youtube-transcript` — vendor + schema（languages/format/timestamps/chapters 参数）
- [x] `baoyu-compress-image` — vendor + schema（format/quality/keep/recursive 参数）

架构复用：与 P1 同，SkillParamSchema + SkillCliRunner。测试 63/63 全绿。

---

## ✅ P3 — 平台自动发布（原 Phase 5）完成 2026-04-18

**Vendor 3 个 CLI skill**（全部完成）：
- [x] `baoyu-post-to-x` — vendor + schema（x-browser.ts：文本+图片 CDP 自动填写，--submit 默认关）
- [x] `baoyu-post-to-wechat` — vendor + schema（wechat-browser.ts：--markdown 文件 CDP 发布）
- [x] `baoyu-post-to-weibo` — vendor + schema（weibo-post.ts：文本+图片/视频 CDP 填写）

实际产出：3 个 vendor 目录 + 3 个 SkillParamSchema + VendoredSkillName/SKILL_SCHEMAS 更新。
V1"复制 + 打开浏览器"方案保持不动，CLI 路径注册为可用 skill 供后续接入。测试 63/63 全绿。

---

## 执行分工（派单策略）

按 `CLAUDE.md` 三模型规则：

- **P0 / 架构关键（🅱️ 施工）**：Opus 主导设计，Codex 执行代码落地
- **P1 / P2（🅰️ 自主）**：每 skill 独立可分工，派 Codex 自主模式一个一个引入
- **P3（🅱️ 施工）**：高风险，Opus 诊断 + 冷眼审查 + Codex 施工

### 单 skill vendoring 标准流程（P1-P2 通用）

1. Opus 先读一份上游 `skills/{name}/SKILL.md` 和 `scripts/main.ts` 了解参数全集
2. 派 Codex 自主：`目标：把 {name} 完整 vendor 到工作台并串联 UI  --write`
3. Codex 产物：vendor 文件 + schema + UI 接线 + 一次真实调用验证
4. Opus 回归审查（`npm run check && npm run build && npm test`）

### P0 的特殊流程（PromptCatalog）

P0 不适用上述"单 skill"流程，因为视觉 skill 是 catalog-driven 而非 CLI-driven。P0 的具体派单策略见本文件上半部"派单策略"章节（catalog reader + prompt builder 集中施工，UI 拆单）。

---

## 全局验证标准

### 每阶段结束

1. `npm run check` + `npm run build` 通过
2. 该阶段涉及的每个 skill 跑一次真实 E2E（真实项目 + 真实 provider）
3. 产物落到预期目录、IPC 进度事件按预期推送
4. UI 表单按 schema / catalog 正确渲染所有参数

### V2 终检（P3 完成后）

1. 15 个 skill 在 Skills Module 列表可见并可独立运行
2. 6 个工作台模块全部切换到 vendored skill
3. DMG 重新打包验证体积增量可接受（预期 214MB → 400-500MB）
4. 写入 Obsidian changelog 记录 V2 发布
5. Tag `v2.0.0` 并 push 到 GitHub

---

## 全局风险与应对

| 风险 | 应对 |
|---|---|
| 上游 skill 依赖未在工作台安装 | 每 vendor 一个先跑 `npm install` 合并 deps；native dep 评估跨平台 |
| DMG 体积膨胀 | vendor 目录加 `.npmignore`，package 过滤 node_modules dev deps |
| P3 Chrome CDP 失效 | 默认关闭、保留 V1 复制方案、加失效降级提示 |
| 参数 schema 与上游 CLI 不匹配 | 每个 schema 写完先跑 `--help` 核对参数名 |
| 现有用户产物路径变化 | 新旧路径共存一版，V2.1 再清理 |
| **P0 特有**：SKILL.md frontmatter 格式不稳 | catalog-reader 容错型，未识别字段忽略 |
| **P0 特有**：references/ 各 skill 不同 | 每 skill 可能需要单独 parse hint，不强求统一 parser |
| **P0 特有**：多图场景费用爆涨 | UI 明显提示"将调用 N 次出图服务"，N > 3 二次确认 |

---

## 跨阶段约定

- **物理化规则**：每进入新阶段前，在本文件 `docs/v2-roadmap.md` 内把该阶段从"概览"展开为"完整三态任务清单"（参考当前 P0 章节的结构：Context / 任务清单 0-9 / 关键文件路径 / 派单策略 / 风险 / 完成标志），再开始派单。上一阶段的清单可折叠为简要小结保留在文件内。
- **不跨阶段合并**：P0 没做完不派 P1 的 Codex。阶段间做一次 Opus 回归审查 + Obsidian changelog。
- **主计划同步**：每个阶段收尾要更新 `~/.claude/plans/radiant-foraging-finch.md` 对应章节的完成状态、以及本文件开头"阶段现状"字段。
