# Content Workbench — Codex 项目说明

> **适用环境**：Codex Mac 桌面端 / CLI

Updated: 2026-04-10 (session 3)

## Product Direction

- macOS-only 个人内容工作台，灵感来自 baoyu-skills
- 定位是 project workbench，不是松散工具合集，也不是上游仓库的简单 GUI 包装
- 核心流程：`import -> normalize -> translate -> visual generate -> export`

**本地路径**：`~/xhsbj/`（GitHub 仓库名（需人工补录），本地文件中未见 github.com 链接确认）
**主要流程入口**：`import -> normalize -> translate -> visual generate -> export`（见上方核心流程）

---

## 项目坐标（AI 找本项目信息的固定入口）

Obsidian 里本项目名为 **xhsbj**（与本地路径名一致）。找本项目的方案/进度/风险 → 直接读这几个路径，不用扫全库：

| 类别 | 路径 |
|---|---|
| 项目主线 roadmap（本地） | `~/xhsbj/docs/roadmap.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/xhsbj/README.md` |
| Obsidian changelog / 进度 | `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/`（按日期命名，取目录列表最新一个） |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md` |

> 坐标卡只存**常青入口的固定路径**；具体内容会变，查最新进度需要实际读文件。每次开始新任务前建议先读一遍踩坑记录了解历史上下文。

## Product Boundaries

**应该做的**：
- 长期个人使用
- 可见的项目文件夹和持久化产物
- 模块化工作流执行
- 通过稳定接口实现未来可扩展性

**不应该变成的**：
- 不相关工具的一屏工具箱
- V1 阶段的完整内容发布平台
- 上游脚本的脆弱 GUI 壳

## Current Architecture

- 桌面技术栈：Electron + React + TypeScript
- 核心业务逻辑在 `packages/core`
- Renderer 保持薄，只做 IPC 编排
- Main process 负责原生文件对话框和 OS 交互
- 项目存储混合模型：SQLite 索引 + 真实项目文件夹落盘

## Current Implementation Status

- 已完成：项目创建、索引、导入、翻译、视觉 prompt 生成、HTML 导出
- 视觉生成支持两条路径：
  - 直接 image provider 路径
  - baoyu imagine runner 路径
- Runner 抽象支持 baoyu-image-gen 风格 CLI 契约
- 真实上游 baoyu-image-gen 和 baoyu-imagine 文件已导入 `vendor/baoyu-skills`
- vendored import 现在复制完整 `scripts/` 树，包括 provider modules 和 `types.ts`
- 本地 CLI smoke test 成功：`node --import tsx vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts --help`
- 桌面默认 runner preset 使用 `node --import tsx`（本机无 bun）
- Imagine Runner smoke-test 路径已通：`packages/core` → Electron IPC → settings UI
- Image providers 支持 `openai-images` 和 `google-images`
- Runner mode 将 image provider 设置映射为上游兼容环境变量：
  - `google-images` → `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_BASE_URL`, `GOOGLE_IMAGE_MODEL`
  - `openai-images` → `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_IMAGE_MODEL`
- Setup wizard 接受 Node 作为充足的 runner runtime（即使无 bun）
- Settings UI 支持 Imagine Runner smoke test 和直接 test image generation

### V1 UI 架构（2026-04-10 完全重构）

- 所有 trial/demo/onboarding UI 已移除
- 新布局：`70px module-rail | 1fr module-stage`（两列，无右侧 taskbar）
- 6 模块导航：内容库 / 导入 / 整理 / 视觉 / 发布 / 设置
- 模块组件位于 `apps/desktop/src/renderer/components/modules/`
- 完整动画系统：module switch fadeInUp, skill card hover scale, connection dot pulse, toast messages, button press scale
- 自动导航：导入后 → 整理模块；视觉后 → 发布模块；无项目根 → 设置模块

### v1.0.0 正式发布（2026-04-10 session 3）

所有 V2 技能落地：
- safeStorage API 密钥加密（macOS Keychain 托管）
- YouTube 字幕导入（纯 JS，无需外部工具）
- PPT 导出（pptxgenjs，16:9 宽屏布局）
- X 帖子导入（oEmbed API，免认证）
- 文章插图（按章节多图生成，最多 6 张，grid 展示）
- 漫画（分格风格多图生成）
- 图片压缩（macOS sips，压缩至 1200px）
- AI 润色（润色 / 提炼 / 扩展三种模式，复用 AI 服务）
- 发布到 X / 微信公众号 / 微博（一键复制内容 + 打开平台编辑器）
- 打包为 macOS DMG（`dist/release/内容工作台-1.0.0-arm64.dmg`，214MB）

### 验证状态

- `npm run check` passes
- `npm run build` passes
- `npm run package:mac` → `dist/release/内容工作台-1.0.0-arm64.dmg`（214MB, arm64）

## Important Constraints

- 不要回退 project-folder-first 模型
- 保持中文优先 UX，但保留英文字段名和文件系统命名
- `packages/core` 是工作流真相源
- 不要把 UI 逻辑直接硬连到上游脚本细节
- 保持 `apply_patch` 编辑纪律和 TDD 习惯
- 不要声称完整上游集成，除非 vendored 文件和运行时契约都已验证
- 优先直接执行和验证，不要过度解释架构

## UX 设计原则（已确立）

- 三列工作台布局：left rail = 品牌/导航/项目库 | center = 当前工作流步骤 | right rail = 预览和状态
- 不要重新引入之前的宽顶部 hero/header 方向
- 非技术化产品体验：隐藏 Runner/Provider/Node/Bun/extensions 等术语
- 用户友好标签：「连接 AI」「连接出图服务」
- 自动检测本地运行时依赖，而不是要求用户配置
- 导航使用日常语言：「生成图片」非「视觉生成」；「查看结果」非「导出产物」
- 去除技术术语：「通用 AI 接口」「通用出图接口」「网页结果」「本地文稿文件」
- 工作流自动推进：完成一步后直接引导到下一步

## Known Gaps

- `vendor/baoyu-skills` 是聚焦的 vendored 子集，不是完整上游镜像
- baoyu-imagine 本地存在，但完整的端到端真实图片生成（用真实 credentials 通过 UI）尚未验证
- API keys 通过 Electron safeStorage 加密（enc: 前缀）；macOS Keychain 条目不可在 Keychain Access 中直接查看
- 平台发布为「复制 + 打开浏览器」方案，非直接 API 发布（X API 需付费，微信/微博 OAuth 复杂）
- DMG 未签名（ad-hoc），首次打开需右键 → 打开以绕过 Gatekeeper
- 漫画/文章插图多图生成会连续调用图片 API N 次（最多 6 次），费用按 API 定价计算

## Vendored Skills 状态

- `vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts` — 真实上游文件
- `vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts` — 真实上游文件
- 两个 vendored skill 状态检查均报告 `isStub = false`

## Recommended Next Steps

1. **端到端出图验证**：用真实 API Key 跑一次 VisualModule → 封面图全流程
2. **应用图标**：替换 `build-assets/icon.png` 为正式设计图标（1024×1024），重新运行 `npm run package:mac`
3. **Apple 开发者签名**：获取 Developer ID 证书后，electron-builder 自动签名并公证
4. **PPT 逐字稿**：新会话中请求「给已导出的 PPT 补充 speaker notes」
5. **平台直发 API**：如需真正的 X/微信 API 发布，需用户提供开发者账号凭证

## Files Worth Reading First

- `README.md`
- `apps/desktop/src/renderer/App.tsx`
- `packages/core/src/workbench-service.ts`
- `packages/core/src/baoyu-imagine-runner.ts`
- `packages/core/src/image-provider-factory.ts`
- `packages/core/src/baoyu-skill-importer.ts`
- `packages/core/src/baoyu-skill-vendor.ts`
- `docs/specs/2026-04-02-content-workbench-state.md`
- `docs/plans/2026-04-02-baoyu-imagine-integration.md`
- `docs/status/current-progress.md`

## Notes For Future Sessions

- 用户希望这先成为实用的个人桌面工作台，后续再考虑扩展
- 用户明确重视可扩展性和未来与其他软件的集成
- 规划、状态和记忆型上下文需保持更新，便于未来 AI 协作
- 继续实现时，优先真实执行和验证，不要过度解释架构

---

## 项目专属护栏（全局规则外的补充）

- 暂无。
- 通用护栏（冷眼审查 / 圆桌 / Obsidian 捕获 / 脱敏 / 规则同步）均以全局 AGENTS.md 为准，本文件不再重抄，源头改则处处改。
