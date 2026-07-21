原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

## V4 归档（搁置 — 形态切换至 V5）— Studio Flow 全量视觉重构 ⏸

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
