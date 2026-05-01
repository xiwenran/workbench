# Content Workbench 路线图

> **最后更新**：2026-04-24（V4 启动 — Studio Flow 全量视觉重构）
> **说明**：全项目单一路线图文件，按版本倒序排列（V4 当前 → V3 归档 → V2 归档 → V1 归档）

---

## V4（当前版本）— Studio Flow 全量视觉重构 🚧

> **背景**：V3 落地后，用户反馈现有界面交互逻辑、模块大小、信息层级均不理想。2026-04-24 圆桌讨论 + 冷眼审查后，确认走「全量替换 Notion 风格为 Studio Flow」路线——不保留旧视觉体系，目标统一整站设计语言。
>
> **设计方向**：暖灰白背景 + 柔和紫强调 + 大圆角 + 轻玻璃感 + 生图态沉浸切换
>
> **边界**：不改 `packages/core` 业务逻辑；允许重写全局样式体系与 5 个主流程模块布局；skills/settings 本轮做视觉对齐不重构
>
> **全局架构**：左侧「创作轨道」+ 中间「主舞台」+ 右侧「上下文面板」三段式
>
> **分支策略**：`feat/studio-flow` 独立分支开发，合入前完整自测 + 截图确认
>
> **预期工时**：3–5 个完整工作日

---

### P0：projectStage 业务层地基（独立先行，0 视觉风险）

#### P0-1：projectStage 枚举 + 派生函数
- 目标：在 `contracts` 层定义项目阶段枚举，提供从现有字段派生阶段的函数，避免 renderer 分散反推
- 涉及文件：
  - `apps/desktop/src/shared/contracts.ts`（新增 `ProjectStage` 类型：`empty` / `imported` / `normalized` / `translated` / `visualized` / `published`）
  - `apps/desktop/src/shared/project-stage.ts`（新建，派生函数 `deriveProjectStage(project, previews)` + `getNextStepAction(stage)`）
  - `apps/desktop/src/renderer/App.tsx`（只做 import + 替换现有零散 `setActiveModule` 自动跳转逻辑）
- 验收：新函数单测覆盖 5 种阶段组合；App.tsx 编译通过；运行行为与现有 auto-navigation 一致
- 状态：⏸ 待启动

---

### P1：全局壳层 + Studio Flow design token（视觉母版）

#### P1-1：Studio Flow design token 体系
- 目标：新增 `--studio-*` token 族（背景/强调色/圆角/阴影/玻璃感），施工期与旧 token 并存，迁完即删旧变量
- 涉及文件：
  - `apps/desktop/src/renderer/styles.css`（顶部新增 Studio Flow token 块，保留旧 token 作为 fallback）
- 验收：新 token 可独立使用；旧界面不破
- 状态：⏸ 待启动

#### P1-2：App.tsx 三段式壳层
- 目标：顶层 grid 从 2 列改为「70px 创作轨道 | 1fr 主舞台 | 320px 上下文面板」三段式；新增 `ProjectWorkflowBar`（顶部状态带）
- 涉及文件：
  - `apps/desktop/src/renderer/App.tsx`（布局重构）
  - `apps/desktop/src/renderer/components/ProjectWorkflowBar.tsx`（新建）
  - `apps/desktop/src/renderer/components/ModuleRightPanel.tsx`（新建，右侧上下文面板容器）
  - `apps/desktop/src/renderer/styles.css`（壳层样式）
- 验收：5 个主模块在新壳层中不错位；skills/settings 临时降级展示（允许视觉不一致）
- 状态：⏸ 待启动

#### P1-3：共享组件建模
- 目标：抽出方案里约定的共享组件骨架
- 涉及文件：
  - `apps/desktop/src/renderer/components/ProjectContextCard.tsx`（项目上下文卡）
  - `apps/desktop/src/renderer/components/NextStepCard.tsx`（下一步卡）
  - `apps/desktop/src/renderer/components/ResultStatusChips.tsx`（阶段状态 chips）
  - `apps/desktop/src/renderer/components/ProjectSummaryCard.tsx`（项目摘要卡）
- 验收：组件独立可渲染；Storybook 级别 sanity check（或 App 内 dev 挂载）
- 状态：⏸ 待启动

---

### P2：5 个主流程模块重构

每个子阶段独立验收，可并行。状态带、右侧摘要、下一步主按钮、项目上下文卡四件套统一挂载。

#### P2-1：生成图片模块（Studio Flow 视觉母版）
- 目标：左侧内栏（图片类型 + 历史产物）+ 中间大图舞台 + 右侧参数区 + 底部生成记录；「开始生成图片」主按钮；「去发布」次按钮
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/VisualModule.tsx`
  - `apps/desktop/src/renderer/components/VisualArtifactsPanel.tsx`
  - `apps/desktop/src/renderer/styles.css`（新增 `.studio-visual-*` 样式族）
- 复用现有 state：`visualKind` / `visualHistory` / `visualImagePath` / `visualImagePaths` / `catalogDimensions` / `catalogAspectRatios` / `visualProviderId`
- 验收：五种 visualKind 正常渲染；历史产物切换正常；生成端到端 smoke 通过
- 状态：⏸ 待启动

#### P2-2：内容库模块
- 目标：搜索+分组+新建（左）| 项目卡片流（中）| 当前项目摘要（右）；下一步主按钮随项目阶段动态变化
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/LibraryModule.tsx`
- 复用现有 state：`groups` / `selectedProjectId` / `search` / `newProjectName`
- 状态：⏸ 待启动

#### P2-3：整理模块
- 目标：双栏正文工作台（整理后正文 | 翻译/优化结果）+ 右侧动作区（翻译/排版/自定义要求）；「开始翻译」主按钮；「去生成图片」次按钮
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/NormalizeModule.tsx`
- 复用现有 state：`normalizedPreview` / `translationPreview` / `enhancedPreview` / `translationProviderId` / `translationLanguage` / `translationMode`
- 状态：⏸ 待启动

#### P2-4：导入模块
- 目标：项目上下文卡 + 导入方式切换（文字/文件/链接/YouTube/X）+ 右侧说明区；主按钮随来源模式动态变化；完成后自动跳转整理
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/ImportModule.tsx`
- 复用现有 state：`sourceMode` / `sourceText` / `sourceUrl` / `pickedFilePath` / `onIngestSource` / `onIngestYoutube` / `onIngestX`
- 状态：⏸ 待启动

#### P2-5：发布模块
- 目标：动作卡片区（网页结果/复制正文/发布到 X/公众号/微博）+ 下方预览 + 右侧发布就绪摘要；「导出网页结果」主按钮；「返回内容库」次按钮
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/PublishModule.tsx`
- 复用现有 state：`htmlExportPath` / `visualImagePath` / `translationPreview` / `normalizedPreview` / `exportLanguage` / `onExportHtml` / `onPublishTo`
- 状态：⏸ 待启动

---

### P3：收尾

#### P3-1：清理旧 token
- 目标：所有模块迁移到 `--studio-*` 后，删除旧 Notion 风格 token（`--accent` 蓝、`--ink` / `--paper` 等）
- 验收：styles.css 无死代码；grep 无孤立旧变量引用
- 状态：⏸ 待启动

#### P3-2：skills / settings 视觉对齐
- 目标：这两个模块本轮不重构结构，但视觉需跟上新 token，不能在壳层中显得突兀
- 涉及文件：
  - `apps/desktop/src/renderer/components/modules/SkillsModule.tsx`（仅样式对齐）
  - `apps/desktop/src/renderer/components/modules/SettingsModule.tsx`（仅样式对齐）
- 状态：⏸ 待启动

#### P3-3：重新打包 DMG
- 目标：`npm run package:mac` 打 v1.1.0 DMG
- 验收：DMG 可双击打开，5 主模块端到端 smoke 通过
- 状态：⏸ 待启动

---

## V3 归档（2026-04-19 完成）— UI 改进

> **背景**：V2（v2.0.0）完成后，用户提出 7 条产品反馈，经圆桌讨论后确定以下改进范围。
> **不做**：GitHub 发布集成（个人工具场景价值不足）

---

### P0-A：清理类（无风险，优先完成）

#### P0-A-1：PPT 彻底删除
- 状态：✅ 已完成
- 改动：PublishModule.tsx 移除 PPT 导出卡片 + App.tsx 移除 handleExportPptx

#### P0-A-2：VisualQuickPresets 中文摘要修复
- 状态：✅ 已完成
- 改动：`summarizeDimensions()` 查 catalog label，「知识卡 · 暖调」而非「notion · warm」

#### P0-A-3：PublishModule 顶栏对齐修复
- 状态：✅ 已完成
- 改动：顶栏统一 56px 高度，flex 对齐

---

### P0-B：新功能（独立验收）

#### P0-B-1：整理 + 视觉模块「自定义要求」输入框
- 状态：✅ 已完成
- 改动：`extraRequirements` 字段贯穿 NormalizeModule → App.tsx → workbench-service → translation-workflow / visual-skill-runner
- 语义：一次性，本次生成有效，不回写全局配置

---

### P1：内容库手动分组

#### P1-1：手动分类体系
- 目标：用户可新建分类（如「小红书」「公众号」），把项目移入分类，内容库按分类分组显示
- 涉及文件：
  - `packages/core/src/project-store.ts`（新增 `project_groups` 表，`projects` 加 `group_id`）
  - `packages/core/src/types.ts`（`ProjectGroup` 类型，`ProjectRecord.groupId`）
  - `packages/core/src/workbench-service.ts`（5 个分组 CRUD 方法）
  - `apps/desktop/src/main.ts`（5 个 IPC handler）
  - `apps/desktop/src/shared/contracts.ts`（`ProjectGroup` 类型 + `WorkbenchApi` 扩展 + `BootstrapState.groups`）
  - `apps/desktop/src/renderer/App.tsx`（groups state + handler 函数）
  - `apps/desktop/src/renderer/components/modules/LibraryModule.tsx`（分组 UI）
- 验收：可新建/重命名/删除分类，项目可移入分类，列表按分类分组显示，未分类单独一组
- 状态：✅ 已完成

---

### P2：生成产物预览面板

#### P2-1：左侧图片画廊
- 目标：视觉模块最左侧加一列产物面板，展示当前项目所有已生成图片缩略图，点击切换预览
- 涉及文件：
  - `VisualModule.tsx`（布局扩展为三列）
  - `VisualArtifactsPanel.tsx`（新建）
  - `App.tsx`（visualHistory state）
  - CSS
- 验收：每次生成后图片出现在左侧面板；点击缩略图在右侧显示大图
- 状态：✅ 已完成

---

### 已完成（V3 范围内附加项）

- ✅ `skill-catalog-registry.ts` 全量中文化（维度标签 + 所有 catalog 选项标签）
- ✅ 视觉选项选择器（`VisualOptionPicker.tsx`）：`<select>` → 截图缩略图网格，含 125 张 webp 截图（xhs-images 风格/布局、信息图风格/布局、漫画布局、文章配图风格）
- ✅ `VisualArtifactsPanel.tsx`：视觉模块左侧历史产物面板，会话内缩略图导航
- ✅ 全量补充五大技能 quickPresets：xhs-images 3→26、信息图 3→14、漫画 3→8、文章配图 3→8、封面图 3→12（与上游一致）
- ✅ 截图目录缺口修复：封面图新增 `style` 快捷维度（20 选项，screenshotDir: cover-image-styles）；漫画 `preset` 维度补充 screenshotDir: comic-styles（ohmsha/wuxia/shoujo 有截图，其余静默降级）
- ✅ 封面图风格快捷「不指定」首选项：用户可随时点击取消已选风格，恢复无约束状态

---

---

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

---

---

## V1 归档（2026-04-10 完成，tag v1.0.0）

**主题**：Content Workbench V1 完整实现

| 项目 | 详情 |
|------|------|
| 关键 commit | `40f1440`（V1 完整内容工作台） |
| 核心功能 | 6 模块导航 / 项目创建 / 导入（文本/Markdown/URL/YouTube/X）/ 整理 / 翻译 / 视觉生成 / HTML 导出 |
| 平台发布 | 复制 + 打开浏览器方案（X / 微信公众号 / 微博） |
| 图片支持 | openai-images / google-images + baoyu-imagine runner |
| 打包 | 内容工作台-1.0.0-arm64.dmg（214MB，ad-hoc 签名） |
