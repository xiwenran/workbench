# Content Workbench 路线图

> **最后更新**：2026-07-12（P4 全部施工完成，待用户整体验收）
> **说明**：全项目单一路线图文件，按版本倒序排列（V5 当前 → V4 搁置 → V3 归档 → V2 归档 → V1 归档）

## 当前主线状态

- 当前在：V5 P4-7 验收反馈第二轮 🚧（2026-07-12 用户验收提出 7 项）——①默认落地页改内容做图（不再是设置页）；②封面图预设按「色调」映射 cover-image-styles/ 真实截图；③删除「一键填 Claude 官方/Google 官方」模板及对应下拉选项；④设置「当前项目」改名「项目管理」，项目列表在主区平铺展示（不收下拉）；⑤「连接 AI」+「连接出图服务」合并为「AI 服务」分区：文字引擎（默认本机订阅零配置）+出图引擎（必须填 API）两小节；⑥火山方舟预填改用户 Agent Plan 套餐端点（base https://ark.cn-beijing.volces.com/api/plan/v3，语言模型 ark-code-latest，出图 doubao-seedream-5.0-lite，禁用普通 /api/v3 防套餐外扣费）。此前状态：P4 九项施工全完成（详见下）——P4-3 ✅（6e469c1）、P4-4 ✅（727d5c2）、P4-5 ✅（de99a6b）、P2-3 三引擎 ✅（63bff66）、claude-cli 泄漏根治（fa8f5ba）、P3-1 ✅（00b3a98）；下一步：用户整体验收（P4-1/P4-2/P4-6 界面终验 + YouTube 字幕真实网络自测 + 出图/火山 key 自测），验收后 P4 收官进 P5 规划
- 已完成待验收：P4-1/P4-2/P4-6 界面（用户反馈「其他页面都很好」「UI 先这样」，暂缓终验，保持 🚧）；YouTube 字幕待用户真实网络自测
- 对应 commit：de99a6b
- 阻塞：无
- 最近验证：2026-07-12 core 80/80 + web 组件 6/6、check/build 通过，/health 与 bootstrap 实测正常，页面截图核对无异常

---

## V5（当前版本）— 形态切换：Electron → 本地网页 + claude-P 引擎 🚧

> **背景**：用户反馈 Electron 桌面形态维护成本过高（打包、签名、Gatekeeper、版本分发、跨版本 bug）。2026-06-22 多轮方向讨论后确认：放弃桌面 App 形态，改为「本地网页 + 轻量 Node 后端」。文字任务复用用户的 Claude 订阅（`claude -p` headless），出图照搬上游 baoyu-image-gen 多服务商方案（用户自备第三方中转站 key）。
>
> **核心决策**：
> 1. 形态：浏览器打开 `localhost`，本地起一个轻量 Node 服务（开着即可），无打包/签名/更新分发负担
> 2. 文字引擎：后端 spawn `claude -p`，复用 Claude 订阅额度（翻译/改写/写稿/生成代码图 prompt），0 额外费用
> 3. 出图：复用 baoyu-image-gen CLI（9 服务商，全支持 `*_BASE_URL` 中转站），用户配置中转站 key
> 4. 代码：**外壳完全重写**（Electron→网页+后端）；`packages/core` 零 Electron 依赖，**整体复用不重写**
> 5. 范围：先个人自用，架构留好后续扩展口（更多 skill、发布、可选打包）
>
> **设计方向**：继承 V4 Studio Flow 视觉语言（暖灰白 + 柔和紫 + 大圆角 + 轻玻璃感）
>
> **关键勘察结论**（2026-06-22 子代理勘察）：
> - `packages/core/src/` 全部模块零 Electron import，唯一耦合点是 `workbench-service.ts` 的 `decryptApiKey` 回调注入 → 改为后端本地解密
> - `apps/desktop/src/shared/contracts.ts` 的 `WorkbenchApi`（~35 方法）即新后端 HTTP 路由设计稿
> - `apps/desktop/src/renderer/lib/workbench-api.ts` 是唯一 Electron 桥接层，改为 `fetch('/api/*')` 后 React 组件逻辑基本不动
> - 出图入口 `vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts`，支持 `--prompt/--image/--json`，env 配 `OPENAI_API_KEY` + `OPENAI_BASE_URL`（中转站核心）
>
> **预期工时**：3–5 个完整工作日

---

### P0：后端骨架 + core 接入（地基，无前端）

#### P0-1：Node 后端服务骨架
- 目标：新建 `server/` 包，轻量 HTTP 服务（Hono 或 Express + TS，`node --import tsx` 运行），含 `/health` 健康检查 + 静态文件托管能力
- 涉及文件：`server/src/index.ts`（新建）、`server/package.json`（新建）、根 `package.json`（workspaces 加 `server`）
- 验收：`npm run dev:server` 启动，`curl localhost:<port>/health` 返回 ok
- 状态：✅ 已完成（Hono + @hono/node-server，端口 3722，`npm run dev:server` 可启动）

#### P0-2：packages/core 接入 + WorkbenchApi → HTTP 路由
- 目标：后端 import `WorkbenchService`，把 `contracts.ts` 的 ~35 方法 1:1 暴露成 REST 路由；替换 `decryptApiKey` 为后端本地方案（Node crypto 加密存本地配置文件）
- 涉及文件：`server/src/routes/*.ts`（新建）、`server/src/secret-store.ts`（新建，API key 本地加密）
- 验收：每个路由能调通 core 对应方法；创建项目、读取 bootstrap state 端到端通过
- 状态：✅ 已完成（4 个路由文件：bootstrap/projects/skills/system；secret-store.ts AES-256-GCM；createProject 和 getBootstrapState 端到端验证通过）

#### P0-3：本地启动器
- 目标：一条命令（或双击脚本）启动后端 + 自动打开默认浏览器到 localhost
- 涉及文件：`server/src/index.ts`（启动后 open 浏览器）、根目录 `启动工作台.command`（新建，替代旧 Electron 启动脚本）
- 验收：执行后浏览器自动打开可用页面
- 状态：✅ 已完成（`启动工作台.command` 双击启动；`server/src/index.ts` 启动后 spawn `open` 打开浏览器）

---

### P1：网页前端骨架

#### P1-1：Vite + React 前端工程 ✅
- 目标：新建 `web/` 包（Vite + React + TS），继承 V4 Studio Flow 视觉 token
- 涉及文件：`web/`（新建工程）、`web/src/styles.css`（继承 `--studio-*` token）
- 验收：`npm run dev:web` 启动，空壳页面可访问
- 状态：✅ 已完成（commit bf3d736；Vite 5274 端口，/api proxy 到 3722）

#### P1-2：API 桥接层改造 + 6 模块迁移 ✅
- 目标：把现有 React 渲染层（6 模块组件）迁入 `web/`，`workbench-api.ts` 从 `window.contentWorkbench.xxx()` 改为 `fetch('/api/xxx')`；组件逻辑尽量不动
- 涉及文件：`web/src/components/modules/*`（迁移）、`web/src/lib/workbench-api.ts`（改 fetch）、`web/src/App.tsx`（迁移）
- 验收：6 模块在网页中渲染正常，与后端联通
- 状态：✅ 已完成（commit bf3d736；bootstrap + createProject 端到端验证通过）

#### P1-3：Electron 专有交互改浏览器方案 ✅
- 目标：文件选择（dialog→`<input type=file>` 或后端目录选择）、外链打开（shell→`window.open`/后端 open）、文件夹定位等改造
- 涉及文件：相关模块组件 + 后端辅助路由（system.ts 已有 reveal-path / open-external）
- 验收：导入文件、打开产物等交互在网页可用
- 状态：✅ 已完成（commit bf3d736；P0 system.ts 已有所有必要路由，前端改造：file→input[type=file]，external→window.open，reveal→POST /api/system/reveal-path）

---

### P2：引擎切换（claude-P + baoyu 出图）

#### P2-1：claude-P 文字引擎
- 目标：新增 `claude-cli` provider，后端 spawn `claude -p` 执行文字任务（翻译/改写/写稿）；作为 chat provider 的一个可选后端，复用 Claude 订阅
- 涉及文件：`packages/core/src/claude-cli-provider.ts`、`server/src/index.ts`（预注入 chatProviders）
- 验收：翻译/改写任务通过 `claude -p` 跑通，无需 chat API key
- 状态：✅ 已完成（2026-06-22；claude-cli 动态路径探测 + `--` 分隔符修复 + 预注入 chatProvider，全链路翻译验证通过）

#### P2-2：baoyu 出图接入 + 中转站配置
- 目标：复用 `baoyu-imagine-runner.ts` 调 `baoyu-image-gen` CLI；settings 页配置中转站 base URL + key（注入 `OPENAI_API_KEY` / `OPENAI_BASE_URL`）
- 验收：用中转站 key 端到端生成一张图成功
- 状态：⏸ 待用户配置中转站 key 后自测

#### P2-3：引擎扩展——火山引擎 + Codex 订阅管道（2026-07-11 用户定向）
- 目标：文字引擎新增两个 provider：①火山引擎方舟 API Key 直调模型（2026-07-11 用户确认此形态；OpenAI 兼容接口，设置页填 Key+模型名，文字与出图 Seedream 均可走）；②codex-cli provider（spawn 本机 Codex CLI headless，复用 Codex 订阅，零额外费用，形态对齐现有 claude-cli provider）。设置页可选默认引擎；现有 claude-cli 保留，默认行为不变
- 状态：✅ 已完成（commit 63bff66；codex-cli 真机端到端翻译验证输出「你好」，core 80/80、check、build 通过；火山方舟模板请求构造有单测，真实调用待用户填 key）
- 断点情报（复工直接用）：已核实现有 `openai-compatible` provider 类型支持自定义 base URL+key+model，火山方舟走「复用该类型+设置页加一键预填模板」路径（ark 端点 `https://ark.cn-beijing.volces.com/api/v3`，默认模型 `doubao-seed-1-6-250615`），不新造 provider 类型；codex-cli provider 参照 `packages/core/src/claude-cli-provider.ts` 形态，无头命令候选 `codex exec`，必须真机实测输出格式后再写解析、注意 cwd 隔离防 AGENTS.md 污染

---

### P3：收尾

#### P3-1：清理 Electron 残留
- 目标：删除 `apps/desktop/src/main.ts` / `preload.ts` / `electron-builder.yml` / 旧启动脚本；保留可参考的渲染层已迁出
- 验收：项目无 electron 依赖残留（`grep electron` 仅历史归档），`npm run check` 通过
- 状态：✅ 已完成（commit 00b3a98；git rm apps/desktop 43 文件+electron-builder.yml+tsconfig.build.json，8 个桌面端依赖移除、lockfile 收敛 386 包；core 79/79、check、build:web 通过，grep 无运行时残留，/health 正常）

#### P3-2：文档更新
- 目标：更新 `CLAUDE.md`（形态/架构/启动方式）、`README.md`、`docs/status/current-progress.md`
- 状态：✅ 已完成（2026-06-22）

#### P3-3：一键启动 + 端到端验证
- 目标：`npm start` / `启动工作台.command` 一键启动；文字任务全链路验证
- 验收：创建项目 → 导入 → 翻译 → 导出全流程通过
- 状态：✅ 已完成（2026-06-22；scripts/start-app.mjs，全链路文字任务验证通过；出图待用户 key）

---

### P4：界面信息架构重做（当前焦点 🚧）— 流水线 → 按 baoyu 分类的模块化工具箱

> **背景**：2026-06-22 网页版启动后，用户反馈继承自 V4 的「导入→整理→翻译→视觉→发布」固定流水线不符合使用习惯，文案也偏技术（vdev / 运行组件 / 代码仓库地址）。决策改为「按 baoyu 原分类分组的模块化工具箱」，保留项目文件夹模型。
>
> **核心决策**：
> 1. 放弃固定流水线，改为按功能分组的模块，想用哪个点哪个
> 2. 分组按 baoyu 原分类：内容做图 / AI 出图 / 文字工具 / 发布 + 设置
> 3. 保留「项目」模型：先选/建项目，工具挂项目下，产物归项目文件夹（符合 project-folder-first 硬约束）
> 4. 文案全部用户视角化，去掉技术黑话
>
> **分组与功能映射**：
> - 🎨 内容做图：小红书卡片(xhs-images) / 信息图(infographic) / 封面图(cover-image) / 知识漫画(comic) / 文章配图(article-illustrator) / PPT幻灯片(slide-deck)
> - 🤖 AI 出图：图像生成(image-gen/imagine，走中转站)
> - ✍️ 文字工具：翻译(translate,claude-cli) / 整理排版(format-markdown) / 转网页(markdown-to-html) / 网页转Markdown(url-to-markdown) / YouTube字幕(youtube-transcript) / 图片压缩(compress-image)
> - 📢 发布：小红书/公众号/微博/X (post-to-*)
> - ⚙️ 设置：AI连接 / 出图key / 保存位置

#### P4-1：新导航壳层 + 项目上下文
- 目标：左侧导航换成 4 大分组 + 设置；保留「当前项目」选择与创建；去掉流水线状态带
- 涉及文件：`web/src/App.tsx`、`web/src/components/` 导航相关、`web/src/styles.css`
- 验收：新导航可切换分组；项目可选择/创建；视觉延续 Studio Flow
- 状态：🚧 重做中（2026-07-10 用户验收未通过：「删除项目」被降级成仅移出列表，需实现真删除——项目文件夹移到废纸篓+确认弹窗）

#### P4-2：内容做图组
- 目标：把现有 VisualModule 的 5 种 visualKind（xhs/信息图/封面/漫画/文章配图）+ PPT 拆成该分组下的独立工具页，每页「填参数→生成→看结果」，产物存当前项目；复用现有 catalog-driven 参数表单
- 涉及文件：`web/src/components/modules/` 视觉相关
- 验收：每个做图工具独立可用，产物归项目文件夹
- 状态：🚧 重做中（2026-07-10 用户验收未通过：布局需按用户原始描述重排——最右侧整列上半预设选择+预览、下半个性设置，中间主区为生成结果画布+底部生成条；并做整体视觉美化）

#### P4-3：文字工具组
- 目标：翻译/整理/转HTML/网页转md/YouTube字幕/压缩 各成独立工具页；布局对齐内容做图（中列参数+右侧结果，产物归当前项目）；整理排版走 AI 引擎方案（claude-cli/codex-cli/火山三选，不补 vendored unified 依赖）
- 状态：✅ 已完成（commit 6e469c1；翻译/整理排版/转HTML/网页转MD/图片压缩五项真机验证通过，产物落项目 text-tools/）
  - 🔸 子项待验：YouTube 字幕代码就绪但沙盒网络拉不到字幕，待用户真实网络自测一次
  - 已知关联缺口（另行处理）：①claude-cli 引擎约半数概率泄漏全局规则文本进输出（修复单已派）；②历史记录页只扫 visuals/，text-tools/ 产物暂不显示（待产品决策）

#### P4-4：发布组 + 设置页用户视角化
- 目标：轻发布工具页（小红书/公众号/微博/X：内容整理复制 + 一键打开平台编辑器，不做平台 API 自动发布）；设置页文案全部改人话
- 状态：✅ 已完成（commit 727d5c2；四平台页浏览器实测通过（字数提示/复制/打开编辑器调用参数核对），设置页 20 余处文案人话化截图核对无遗留）
- 已知缺口（后续排期）：①发布页「从项目产物带入正文」需新增列项目文件接口，本期为纯输入框；②helpers.ts 的「通用出图接口/通用 AI 接口」两处标签文案未人话化（不在本单文件范围）

#### P4-5：清理旧流水线模块 + 端到端验证
- 目标：移除旧流水线式模块代码；新形态全链路验证
- 状态：✅ 已完成（commit de99a6b；六个旧流水线模块+两个孤儿组件删除、App.tsx -324 行、styles.css -2109 行；core 80/80、web 组件 6/6、check/build 通过，/health 与 bootstrap 实测正常。施工由子代理执行至收尾因额度中断，主会话最小闭环兜底核验提交）

#### P4-6：信息架构简化（2026-07-11 用户六点反馈）
- 目标：①左导航与「选择类型」合并为一列（分组下直接列工具项）；②预设选择+个性设置整列移到画布左侧；③「出图服务」下拉撤出主界面收进设置页；④项目选择收进设置页（主界面只留顶栏只读徽章，围绕单一当前项目工作）；⑤历史产物+生成记录合并为统一历史页（回收站式管理，检索留给后续 agent 接入）
- 涉及文件：`web/src/App.tsx`、`web/src/components/modules/ContentCreationModule.tsx`、`SettingsModule.tsx`、`ProjectSelector.tsx`、`web/src/styles.css`
- 验收：用户亲眼看过新形态
- 状态：🚧 重做完成，待用户验收（commit 1e13c42）

---

### P5：扩展（留口，暂不启动）⏸

- 接入 baoyu 更多 skill（漫画/信息图/封面/幻灯片等已 vendored，按 catalog 接入网页）
- 发布功能（复制 + 打开平台编辑器）迁移到网页
- 可选：未来用 Tauri/打包成轻量应用（仅在确有分发需求时）

---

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
