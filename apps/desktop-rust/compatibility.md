# 工作台 Rust 重写回归清单

功能和数据基线为 `4321c26`。旧版安装资源和同版 Mac ZIP 已核对 `server.mjs`、`main.mjs` 与 React 入口的 SHA-256。后续每项验收应记录执行平台、实际入口、样本、返回结果和成品路径。用户数据通过临时配置和脱敏样本回归。

运行 `node apps/desktop-rust/inventory.mjs 4321c26` 可从该提交导出 HTTP 路由、Electron 原生回调和侧栏项。输出包含源文件与行号。动态路径保留其源码表达式，按相邻注册表展开。下表记录功能及预期结果，供逐项回归。

| 功能 | 旧版入口 | 状态与数据 | 回归证据 |
| --- | --- | --- | --- |
| 桌面和常用操作 | `apps/desktop/src/main.ts`、`preload.ts` | Mac / Windows 窗口、菜单、退出、单实例、拖放、文件和目录选择、文本与图片剪贴板、打开链接、定位文件、截图和录音权限 | 干净配置启动，检查窗口、中文输入、交互与子进程退出。捕获和协作提示按真实权限边界回归。 |
| 浏览器和本地接口 | `server/src/index.ts`、`local-session.ts`、`web/src/lib/browser-session.ts` | 环回地址、授权码、请求鉴权、事件流、带 Range 的媒体响应、旧 URL 和状态码 | 同源请求及未授权、跨源拒绝。核对 CLI 与浏览器访问。 |
| 设置、项目和业务目录 | `server/src/routes/bootstrap.ts`、`projects.ts`、`workspace-environment.ts` | `state/settings.json`、`state/content-workbench.sqlite`、`project.json`、分组、业务目录和初始化回执 | 旧数据可读，新增记录可由旧版回读。索引移除、废纸篓、断链目录、改根目录和并发保存分别测试。 |
| AI 账号和会话 | `codex-account.ts`、`conversations.ts`、`conversation-service.ts` | 官方 Codex、独立 home、模型与强度、会话及页码、置顶、重命名和归档、回合恢复、相同请求去重、文字和附件、连续流式输出、追加与中断 | 真实引擎回读旧样本并续接。核对图片字节、回合和历史顺序、事件及断开恢复。测试移交、子任务结果、旧会话备份和重开。 |
| 审批和原生审查 | `conversations.ts`、`codex-conversation-client.ts` | 命令、文件、权限、用户输入、MCP 表单，绑定当前线程、请求及连接。原生审查模式、目标和结果回读 | 真实引擎触发隔离请求，核对拒绝、权限范围、过期连接和回读。取消及失败记录保留。 |
| 图片创作、文字工具和创作记录 | `NativeWorkflowModule.tsx`、`HistoryModule.tsx`、`text-tools.ts`、`projects.ts` | 图片工作流、导入整理、翻译、海报与文字工具、来源与过往成品、导出文件 | 旧记录恢复后重新生成。检查真实成品格式、数量和路径。 |
| 图文合成及资料导出 | `RongjingModule.tsx`、`rongjing.ts`、`projects.ts` | 现有模板、背景、四角定位、拼图、批处理、预览与历史、音乐、备份恢复、AI 背景及 Office 导图 | 同一现有模板核对中文、分辨率、裁切和透明度。PDF、PPT、Word 核对页数。Windows 的 Office 能力按旧版平台支持回归。 |
| 视频制作 | `VideoModule.tsx`、`videos.ts`、`scripts/video/`、`tools/material-video/` | 分镜、参考图、时间线、手绘与素材、配音、字幕、预览、审核、导出、任务恢复和取消 | 同一份时间线走预览及导出，核对画幅、帧率、连续画面、中文、配音字幕时序与中断后的产物。 |
| 发布排期和反馈 | `ZhifaModule.tsx`、`publishing-workspace.ts`、`publishing-assistance.ts`、`operations-feedback.ts`、`zhifa-integration.ts` | 账号、草稿、素材导入、预览、定时任务、失败重试、定期反馈、飞书回执及 CLI | 以模拟端点验证重启、排期判定、并发防重、重试和官方接口格式。 |
| 抖音草稿 | `MobileDouyinModule.tsx`、`mobile-douyin.ts` | 手机连接、素材、草稿确认、回读及任务状态 | 隔离视频或图片样本走平台原有操作，核对草稿、数量和恢复。 |
| 商品管理 | `XiaohongshuProductModule.tsx`、`xiaohongshu-products.ts` | 产品与账号、商品图、草稿及分项修改、网盘发货记录、失败退出 | 按只读或隔离模拟验收权限、字段映射、版本及回执。 |
| 内容雷达和网页操作 | `SocialResearchModule.tsx`、`social-research.ts`、`browser-automation.ts` | 虚拟手机及游客流程、易撰和外部采集能力、公开链接解析、保存素材、独立浏览器及手动授权 | 样本链接核对元数据、文稿、文件和环境归属。会话浏览器设置遵守原权限。 |
| 知识库 | `KnowledgeModule.tsx`、`knowledge.ts`、`knowledge-maintenance.ts` | Obsidian、飞书、关系图、巡检、雷达、记录、收件与写入预览、版本及写入授权 | 用隔离目录验证前后读取、写入确认、旧格式及冲突。模拟飞书请求核对原契约。 |
| 技能、Echo 和扩展 | `SkillsModule.tsx`、`skills.ts`、`echo.ts`、`runtime-components.ts` | 原生技能来源、启停、扩展、入口依赖、受控规则和运行组件身份 | 真正触发一条技能及受控检查，核对资源所属和旧登记。 |
| 飞书、公众号、微信分享、GitHub | `lark.ts`、`wechat.ts`、`wechat-chat-import.ts`、`github.ts`、`apps/wechat-share/` | 已接入的文档、账号、草稿、项目绑定与内容备份、系统分享扩展 | 使用测试资源回读数据及权限。系统分享扩展按旧版平台支持逐项核对。 |

旧包运行、Rust 迁移与终态验证分别记录。Mac arm64 与 Windows x64 在各自系统上做三轮同负载采样。Windows ARM 上的 x64 兼容结果另列，原生 x64 状态以实际运行记录为准。
