# Content Workbench 路线图

> **最后更新**：2026-04-19（V3 全部完成，含截图缺口修复）
> **说明**：全项目单一路线图文件，按版本倒序排列（V3 当前 → V2 归档 → V1 归档）

---

## V3（当前版本）— UI 改进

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
