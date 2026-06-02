# CLAUDE.md

This file is the primary collaboration context for future Claude/Codex sessions working on `Content Workbench`.

Updated: 2026-04-10 (session 3)

## Product Direction

- Product is a `macOS-only` personal content workbench inspired by `baoyu-skills`.
- It is intentionally a `project workbench`, not a loose tool collection and not a simple GUI wrapper around the upstream repo.
- Core workflow remains:
  `import -> normalize -> translate -> visual generate -> export`

## Product Boundaries

The app should optimize for:

- long-term personal use
- visible project folders and durable artifacts
- modular workflow execution
- future extensibility through stable interfaces

The app should avoid becoming:

- a one-screen toolbox of unrelated utilities
- a full content publishing platform in V1
- a fragile GUI shell around upstream scripts

## Current Architecture

- Desktop stack: `Electron + React + TypeScript`
- Core business logic lives in `packages/core`
- Renderer should stay thin and orchestrate IPC calls
- Main process owns native file dialogs and OS interactions
- Project storage uses a hybrid model:
  - SQLite index in app data
  - real project folders on disk

## Current Implementation Status

- Working project creation, indexing, import, translation, visual prompt generation, and HTML export
- Visual generation supports:
  - direct `image provider` path
  - `baoyu imagine runner` path
- Runner abstraction supports a public `baoyu-image-gen`-style CLI contract
- Real upstream `baoyu-image-gen` and `baoyu-imagine` files were imported into `vendor/baoyu-skills`
- Vendored import now copies the full `scripts/` tree, including provider modules and `types.ts`
- A real local CLI smoke test succeeded with:
  `node --import tsx vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts --help`
- Desktop default runner preset now uses `node --import tsx` because this machine does not currently have a local `bun` binary
- The app now has an Imagine Runner smoke-test path from `packages/core` through Electron IPC to the settings UI
- Image providers now support:
  - `openai-images`
  - `google-images`
- Runner mode now maps image provider settings into upstream-compatible env vars:
  - `google-images` -> `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_BASE_URL`, `GOOGLE_IMAGE_MODEL`
  - `openai-images` -> `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_IMAGE_MODEL`
- Setup wizard now accepts `Node` as a sufficient runner runtime even when local `bun` is missing
- Settings UI now supports:
  - Imagine Runner smoke test
  - direct test image generation from saved image-provider configuration
- Renderer UI is now explicitly moving toward a strict `three-column workbench`:
  - left rail = brand, primary navigation, project library
  - center = current workflow step only
  - right rail = preview and status only
- The previous wide top hero/header direction should not be reintroduced
- The user explicitly wants a `non-technical` product experience:
  - hide terms like `Runner`, `Provider`, `Node`, `Bun`, `extensions` from the primary setup flow
  - prefer user-facing labels like `连接 AI` and `连接出图服务`
  - software should auto-detect local runtime dependencies where possible rather than asking the user to configure them
- Setup flow now includes:
  - clickable project-folder picker
  - one-click presets for common AI/image services
  - auto-generated friendly connection names when labels are left blank
- The setup UI should continue removing “make the user invent something” fields:
  - connection-name inputs should stay hidden or optional in the main flow
  - project-folder picking should be a visible button beside the path field
- Onboarding should not block the rest of the app on optional environment checks like Chrome
- The app now has a usable `demo flow`:
  - one-click demo project creation
  - one-click sample content seeding for an existing project
  - intended to let the user test visual generation/export without preparing source material first
- The app now also has a `one-click demo output` path:
  - create demo project
  - seed demo content
  - generate cover visual
  - export HTML
  - return the user directly to visible artifacts
- Content intake should keep reducing friction:
  - selecting a local Markdown file should support a direct “pick and import” flow
  - prefer verbs like `开始整理内容` over technical wording like `规范化`
- Visual results should be preview-first:
  - show the image before internal prompt/debug text
  - hide internal generation notes behind an optional disclosure instead of placing raw prompt text front and center
- The main workspace should keep giving a single clear next step:
  - users should not have to infer the workflow order themselves
  - prefer a visible `NEXT STEP` guidance card with one primary action like `去内容整理` or `去视觉生成`
- The core workflow should increasingly auto-advance:
  - after content is ingested, prefer sending the user directly to image generation when image setup is ready
  - after image generation, prefer sending the user directly to the results/export view
  - avoid making the user manually hop across tabs after every successful step
- The project page should function as a real starting surface:
  - one path for “create a real project”
  - one path for “just let me see a demo result now”
- The results area should function as a lightweight acceptance screen:
  - include a visible completion checklist for content / image / HTML
  - help the user understand when the app is ready for a real trial
- The results screen should also provide obvious follow-up actions:
  - rerun the demo flow
  - start a real project
  - avoid leaving the user at a dead-end “status only” panel
- Settings should also provide a short path into a real trial:
  - once project folder + image service are configured, prefer a direct `save and run demo result` action
  - reduce the need to bounce back to the project page before the first useful output
- The primary trial entry should be visually obvious:
  - do not bury the first “run the main flow” action among secondary buttons
  - prefer a dedicated `开始试用` card in settings when the app is close to ready
- Trial readiness messaging should stay consistent across pages:
  - settings, project/library, and main workspace should reflect the same `can I run a trial now?` logic
  - project and results pages should offer clear actions to rerun the demo flow or start a real project
- Keep removing technical wording from the primary UX:
  - prefer phrases like `通用 AI 接口`, `通用出图接口`, `网页结果`, `本地文稿文件`, `网页链接`
  - avoid making everyday users parse terms like HTML, Markdown, or OpenAI-compatible in the main flow
- Trial onboarding should feel like a short guided path:
  - prefer a reusable `试用进度` card that explains the three steps: 接好软件 -> 跑演示结果 -> 开始真实项目
  - this guidance can appear in both the main workspace and settings sidebar, but should stay consistent
- Results UX should help the user move forward after the demo:
  - include a dedicated “接下来可以做什么” panel in results
  - make the transition from demo flow to real project creation obvious
- Results should also provide a strong formal-trial handoff:
  - when demo output is complete, show a dedicated `正式测试` card
  - the primary CTA should move the user into a real project, not leave them in a status-only screen
- Main workspace should also surface a single unmistakable global readiness state:
  - users should see at a glance whether the app is still in setup, ready for a trial run, or ready for formal testing
  - this readiness banner should sit above step-specific panels, not be buried in a sidebar
- Left-rail navigation should keep using ordinary-user language:
  - prefer `生成图片` over `视觉生成`
  - prefer `查看结果` over `导出产物`
- Library view should react to readiness:
  - when the demo flow has already succeeded, show a prominent `现在开始真实项目` entry instead of forcing the user to infer that the app is ready
  - keep a separate lighter-weight path for `先看效果`
- Settings field labels should keep shifting toward everyday language:
  - prefer `连接密钥`, `服务地址`, `图片大小`, `图片版本`, `推荐内容版本`
  - avoid leading with API-heavy wording in the primary flow
- Right-rail preview should be actionable, not only descriptive:
  - settings preview should offer direct continuation actions like `去连接 AI`, `生成测试图`, or `保存并跑演示结果`
  - avoid panels that only repeat status without helping the user move forward
- Export and completion language should keep avoiding technical jargon:
  - prefer `网页结果` over `HTML`
  - prefer `整理好的正文内容` over file-path-based descriptions
  - prefer `生成图片` over `视觉生成` when copy is aimed at ordinary users
- **2026-04-10: V1 UI 架构完全重构完毕**
  - All trial/demo/onboarding UI removed completely
  - New layout: `70px module-rail | 1fr module-stage` (two columns, no right taskbar)
  - 6-module navigation: 内容库 / 导入 / 整理 / 视觉 / 发布 / 设置
  - Module components at `apps/desktop/src/renderer/components/modules/`
  - Full animation system: module switch fadeInUp, skill card hover scale, connection dot pulse, toast messages, button press scale
  - Auto-navigation: after import → normalize module; after visual → publish module; no project root → settings module
- **2026-04-10 (session 3): 所有 V2 技能全部落地，v1.0.0 正式发布**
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
  - 版本升级至 `1.0.0`
- Current verification status (2026-04-10 session 3):
  - `npm run check` passes
  - `npm run build` passes
  - `npm run package:mac` → `dist/release/内容工作台-1.0.0-arm64.dmg`（214MB, arm64）
- Assume Claude should continue coding directly rather than re-explaining the project architecture

## Important Constraints

- Do not regress the project-folder-first model
- Keep Chinese-first UX, but preserve English field names and filesystem naming
- Keep `packages/core` as the source of workflow truth
- Do not hardwire UI logic directly to upstream script details
- Keep `apply_patch` editing discipline and TDD habit for behavior changes
- Do not claim full upstream integration unless the vendored files and runtime contract are both verified

## Known Gaps

- `vendor/baoyu-skills` is still a focused vendored subset, not a full upstream mirror
- `baoyu-imagine` is present locally, but full end-to-end real image generation with live credentials is not yet verified against the actual UI flow
- API keys are encrypted via Electron `safeStorage` (enc: prefix); macOS Keychain entry not visible in Keychain Access directly (OS-managed)
- 发布到平台为"复制 + 打开浏览器"方案，非直接 API 发布（X API 需付费，微信/微博 OAuth 复杂）
- DMG 未签名（ad-hoc 签名），首次打开需要右键 → 打开以绕过 Gatekeeper
- 漫画 / 文章插图多图生成会连续调用图片 API N 次（最多 6 次），费用按 API 定价计算

## Current Reality Of Vendored Skills

- `vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts` is a real upstream file
- `vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts` is a real upstream file
- Both vendored skill status checks report `isStub = false`

## Recommended Next Steps

1. **端到端出图验证**：用真实 API Key 跑一次 VisualModule → 封面图全流程
2. **应用图标**：替换 `build-assets/icon.png` 为正式设计图标（1024×1024），重新运行 `npm run package:mac`
3. **Apple 开发者签名**：获取 Developer ID 证书后，electron-builder 会自动签名并公证，用户无需手动绕过 Gatekeeper
4. **PPT 逐字稿**：新会话中请求"给已导出的 PPT 补充 speaker notes"
5. **平台直发 API**：如需真正的 X/微信 API 发布，需用户提供开发者账号凭证

## Files Worth Reading First

- [README.md](/Users/xili/xhsbj/README.md)
- [apps/desktop/src/renderer/App.tsx](/Users/xili/xhsbj/apps/desktop/src/renderer/App.tsx)
- [packages/core/src/workbench-service.ts](/Users/xili/xhsbj/packages/core/src/workbench-service.ts)
- [packages/core/src/baoyu-imagine-runner.ts](/Users/xili/xhsbj/packages/core/src/baoyu-imagine-runner.ts)
- [packages/core/src/image-provider-factory.ts](/Users/xili/xhsbj/packages/core/src/image-provider-factory.ts)
- [packages/core/src/baoyu-skill-importer.ts](/Users/xili/xhsbj/packages/core/src/baoyu-skill-importer.ts)
- [packages/core/src/baoyu-skill-vendor.ts](/Users/xili/xhsbj/packages/core/src/baoyu-skill-vendor.ts)
- [docs/specs/2026-04-02-content-workbench-state.md](/Users/xili/xhsbj/docs/specs/2026-04-02-content-workbench-state.md)
- [docs/plans/2026-04-02-baoyu-imagine-integration.md](/Users/xili/xhsbj/docs/plans/2026-04-02-baoyu-imagine-integration.md)
- [docs/status/current-progress.md](/Users/xili/xhsbj/docs/status/current-progress.md)

## Notes For Future AI Sessions

- The user wants this to become a practical personal desktop workbench first, then potentially expand later
- The user explicitly values extensibility and future integration with other software
- The user asked that planning, state, and memory-like context be kept up to date for future AI collaboration
- If you continue implementation, prefer real execution and verification over architectural over-explaining

---

## 开工前必读

每次开始新任务前，先 Read 以下文件了解历史上下文：
- `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md`

---

## ⚡ Echo 会话检查清单（每次任务完成前必查）

完成任何实质性改动后，**在报告完成之前**，按顺序检查：

**① 高风险改动？→ 冷眼审查**
- 触发条件：发布逻辑 / 写入文件或数据库 / 防重复机制
- 操作：说"我将触发冷眼审查"，用 Agent 派独立子代理只看 diff + 需求

**② 方向性问题出现？→ 主动建议圆桌讨论**
- 触发条件：项目定位、产品路线、架构主线、商业方向、长期维护策略；用户表达"要不要 / 像 A 还是像 B / 感觉但不确定"；或主会话自己准备列出 ≥2 个互斥方向
- 操作：在回答之前先停下，说"这是方向性问题，建议三省讨论。可以输入「圆桌讨论：[问题]」触发多 Agent 分析。"
- 注意：主动建议圆桌不等于擅自执行圆桌。用户确认后才执行完整 roundtable。方向性选项和清单式独立项判断不清时，默认建议圆桌。

**③ 有实质改动？→ Obsidian 捕获**
- 触发条件：新功能完成 / 重构 / bug 根因找到 / 推送 GitHub / 有价值讨论
- 操作：先盘点本轮项目事实、经验、决策、方案和思维框架，再按 Obsidian A-I 路由判断写入位置。项目 changelog 只记录项目事实；跨项目经验和思维框架另行进入 `认知/经验性/` 或 `认知/哲科性/`。

**④ git push 前 → 脱敏扫描**
- 检查：`/Users/用户名/`绝对路径、token、邮箱、AppID
- 发现敏感内容：立即停下告知用户，修改后再推
