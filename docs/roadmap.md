# Content Workbench 路线图

本文件管 Content Workbench（xhsbj）项目的跨阶段规划。V1→V2→V3→V4→V5 各版本演进全部在本文件维护，**不开多份 roadmap**。

**结构说明（2026-07-21 改造）**：本文件只保留「当前主线状态（按专项分组，每组五项固定结构）+ 待确认区 + 未排期 + 已关闭索引」；判断项目现在走到哪一步只看本文件，不需要通读全文。每个专项的详细背景、决策过程、踩坑记录下沉到 `docs/roadmap/`（已关闭）与 `docs/roadmap/pending/`（待确认）子文件。**子文件不写状态、不写进度、不写下一步**——文中残留的 ✅/🚧/⏸ 等状态记号只是下沉时的原文快照，判断当前状态只认本文件。改造参考试点：`~/teacher/docs/roadmap.md`。

---

## 当前主线状态

### [V6-会话工作台] 图言与 Codex 原生会话集成 🚧
- 当前阶段: 主交付已完成，进入日常试用；原生 Codex 会话、历史内容、设置、模板管理和手动做图输入已在图言窗口实测，13 张模板预览已完成。本轮反馈修补已完成并进入日常试用：仅创作会话页采用「最左功能导航｜中间独立置顶／项目会话列表｜右侧聊天记录与输入区」，预览默认收起并按图标展开；其他做图页的中间参数区保持。列表按工作目录折叠，置顶与折叠保存到本机偏好 JSON，不是 Codex 原生置顶。右侧输入区提供目录／引用小菜单、输入「/」搜索技能、小箭头发送和 Enter 默认发送；自然语言仍由 Codex 原生判断技能。最左导航的路径输入／登记目录下拉与独立技能区已移除。`6f7ff00` 原生窗口已实测独立中栏、目录菜单、技能标签、发送与预览图标；此前安装版启动无 `ENOENT`，Echo 折叠在重启后保留。置顶持久化通过跨服务测试，未单独验证置顶重启。本轮 Codex 0.150.1 能力升级 🚧：长历史已接入原生 `turns/list` 分页，长单轮详情按需整读后在界面分块；公开执行事件时间线、人工确认／问答表单和 MCP 结构化读取已有代码，仍在施工测试。显式 `historyMode: paginated` 的真实线程已验证 `commandExecution` 开始／完成及 `aggregatedOutput` 唯一标记，原生 `turns/list` 与 `thread/read` 均保留命令和输出；后端新建线程已固定显式分页模式，相关定点检查 20 项通过。旧 `legacy` 会话漏存的工具记录不能凭空恢复，图言不另建第二份日志。真实 `imageGeneration` 已出现，图片源选择已修，同一原生 PNG 的 `readPage`／`readMedia` 读取为 703311 字节且 SHA 一致，安装版图片卡点击后蓝圆 PNG 已可见；命令 `stdout` 已在完成事件及历史 `aggregatedOutput` 中核对。多段 `printf` 最终仅保留 2／3 行，原生 `thread/turns/list` 与 `readPage` 同样缺首段，不能称逐段输出已完整验收。代码 `656492a` 已推送 `origin/main`，安装版为 `v1.1.0 (656492a)`；包与安装文件一致，严格签名检查通过。Echo 侧新增补丁因本轮四文件具体授权未重新确认而被自动审批拒绝，尚未应用，等待用户回复。带 `--experimental` 的 schema 核验后，`turns/list` 已真机成功（meta 58 毫秒、limit 1 full 23 毫秒、nextCursor 次页 3 毫秒）；`items/list` 虽列于 experimental schema，实际返回 `-32601 unsupported`，不能称为原生 item 分页。本轮无需升级全局 CLI。`656492a` 安装版已完成分页历史、图片卡与长会话的上述 GUI 场景验收；Echo 新增补丁及 Obsidian 写入仍待各自授权
- 一句话现状: 图言复用 Codex 原生日志、Skills 和本机任务，自己只保存项目关联；会话提供结果预览与操作确认，成品历史按工具筛选并支持继续编辑内容、确认成品。内容工具继续可用，导航中的独立 AI 出图与发布入口已隐藏。Echo 增加固定项目范围的会话列表、读取和技能清单三个只读 MCP 工具，微信桥未重启或部署；本轮未迁移数据库 schema
- 试用边界: 用户解锁后 `656492a` 安装版主界面正常显示；此前品牌加载标题的 GUI 阻塞已解除。原生图片卡点击后蓝圆 PNG 可见，长会话首屏与「读取更早记录」已通过 GUI 验证。多段 `printf` 的最终命令输出仅保留 2／3 行；直接读取原生 `thread/turns/list` 也缺同一行，`readPage` 与其一致，属于本机原生历史接口的已知限制，不能推断为前端渲染故障或称动态命令输出完整验收。原生操作审批与真实动态生图本轮未实测。模板静态大样张在旧原生包曾加载完成却整块不可见；移除预览淡入层后，`8c3f837` 安装版同一路径已显示大图和说明。此复现已修复，未证明所有 WebKit 显示问题的机理；历史记录中的真实图片预览也已显示。旧验收项目目录缺失曾使内容库显示 `ENOENT`；此前反馈修补安装版启动未再选中失效项目，组件也不请求其内容，数据库旧记录未清理。旧验收任务由 Codex 桌面进程占用写入端，图言只读正常，续聊受原生保护拒绝；两个客户端不能据此视为可同时写入。Echo 四个授权文件的改动已完成但未提交，微信桥未在生产环境重启或部署
- 最近验证: V6 主交付的 130 项自动测试与 2 项会话路由测试、`npm run check`、`npm run build:web`、首发顺序定点检查 8／8 和 App 严格签名检查通过。安装版 `v1.1.0 (5b1f98e)` 与仓库包的 6771 项文件哈希一致。2026 年 9 月 29 日从 Finder 前台打开 `/Applications/图言.app`，原生窗口显示用户发送的验收消息及 Codex 回复「安装版会话验证通过」，无错误提示。此前项目包线程 `01a0e893-adb5-7700-89cc-19931a32f5e8` 的首发与退出重开后同线程第二轮续聊均已实测；安装版不据此声称另跑过重启续聊。图言 GUI 还读取了 Echo 旧验收任务及正文，并实测 Skills、预览开合、内容选择、历史图片、继续编辑和模板隐藏／恢复。反馈修补的后端 16 项、内容 5 项及最终布局与输入区 6 项定点检查和类型检查通过；最终安装包的构建、清单与签名检查通过。`6f7ff00` 原生窗口截图确认三栏位置、目录菜单与输入区操作；`8c3f837` 原生截图确认预设大图及说明完整显示。列表默认取最近 30 条状态索引并按最近活动排序，仅 `scan=1` 手动补齐一页旧会话；同参数并发请求合并，不缓存正文。一次明确指定 `cli/vscode/appServer` sources 的快速首屏为 275 毫秒且包含已知验收线程，同连接默认扫描仍有 6.5 至 6.9 秒样本，不能视为所有入口已提速。用户解锁后，`656492a` 原生主界面正常显示；自有分页线程的命令卡展开可见 `printf` 标记，图片卡点击显示蓝圆 PNG。长会话「检查项目进度与方案复杂度」首屏完成，点击「读取更早记录」从 938 条增至 1893 条，界面保持 80 条窗口；另一轮 GUI 中命令由进行中变为已结束，助手随后完成。多段 `printf` 最终仅 2／3 行，原生 `thread/turns/list` 同样缺首段，`readPage` 与其一致。Echo 只读 MCP 工具通过 15 项 mock 检查，原审查 5 项已关闭
- commit hash: 当前安装版 `656492a`，代码已推送 `origin/main`；本轮 GUI 场景已验，原生命令多段输出仍有限制

### [V5-P4] 界面信息架构重做（功能已交付）  [详情 →](roadmap/v5-p4-3-text-tools-group.md)（P4-3，其余子项详情见对应已关闭条目链接）
- 当前阶段: P4 功能施工已关闭，进入日常试用；P4-1/P4-2/P4-6 界面体验待用户终验
- 一句话现状: P4-3/4/5/7/8/9 与出图假成功修复已交付；整体界面的主观验收仍未完成
- 阻塞: 无新增功能施工阻塞；界面体验待用户反馈
- 最近验证: 原记录载后端 fetch 代理修复前境外抓取 Connect Timeout，修复后 URL 导入真实落盘（`a6a265b`）。原记录写 2026-07-12，与提交时间不一致，实际验证日期待核；Codex 出图已有真实记录（`1242408`）
- commit hash: `df17cb1`（P4-1/P4-2 初版见 `b5580b3`，已被用户驳回重做）

### [V5-P5] 补齐方案剩余功能（功能已交付）
- 当前阶段: 四项全部关闭——Codex 出图 ✅`1242408`、内容导入入口 ✅`e9ca70f`、AI 出图分组 + PPT 幻灯片 ✅`cd8d75c`。方案功能已全部落地，导航无占位项
- 一句话现状: 方案对应功能已实现并有阶段验证记录，进入日常试用；用户体验仍待反馈
- 阻塞: 无功能施工阻塞；用户体验待反馈
- 最近验证: 原记录载 PPT 三页图 + 6023643 字节 pptx 落 visuals/（首页标题正文取自导入文章），AI 出图 1383390 字节画面与 prompt 一致，历史页两条记录带缩略图；npm test 112/112、check/build 通过。原记录写 2026-07-12，与相关提交时间不一致，实际验收日期待核
- commit hash: `cd8d75c`

### [V5-P2-2] baoyu 出图中转站接入
- 当前阶段: 可选出图路径，代码已实现（commit `bbcd430`），真实生图尚未验证
- 一句话现状: 中转站 key 注入逻辑就绪（`OPENAI_API_KEY`/`OPENAI_BASE_URL`）；不阻塞已验证的 Codex 出图路径
- 阻塞: 验证该可选路径需配置第三方中转站 API key
- 最近验证: 无（仅代码走查与单测，未真机出图验证）
- commit hash: `bbcd430`

### [V5-试用交付] 独立窗口应用与界面返修 ✅
- 当前阶段: 原生窗口与三项界面返修已验证，固定 `内容工作台.app` 已完成构建和签名校验
- 一句话现状: `dist/release/内容工作台.app` 使用固定名称，后续版本替换同名应用；Bundle ID 保持 `com.xili.contentworkbench`，版本与 commit hash 写在 Info.plist 内部。Swift AppKit + WKWebView 承载现有工作台，内置 Node.js 与前后端资源；每次运行创建自己的 Node 子进程并选用本地可用端口，退出仅停止自己的子进程。本轮做图页可选项目已导入内容或本次粘贴，提供预览与导入入口；生成结果从已有产物恢复；新历史记录可回到对应工具并恢复当次内容与参数。旧记录缺少原设置时提示重新选择，不推断恢复；本次粘贴不覆盖项目原文
- 阻塞: 无新增功能施工阻塞；用户界面体验待反馈。AI 功能仍需本机 CLI 登录或 API 服务配置
- 最近验证: 主任务通过本机 GUI 实测原生 NSWindow 显示完整工作台、导航切换到内容导入、NSOpenPanel 弹出并取消、关闭重开后完整渲染。各次原生窗口创建的 Node 服务（端口 58592、61816）随窗口关闭后不再监听，旧 3722 服务未受影响。第二次同命令打包退出 0，staging 签名及镜像校验有效后覆盖同一 `.app` 与 `.dmg`；DMG 为 121968753 字节（约 122 MB）。本轮 Codex 路径修复改为逐候选验证 `--version` 并在调用时解析，针对性单测 2/2 与类型检查通过；正常本机权限下真实生成 PNG（2259108 字节），图片已打开确认。同名 `dist/release/内容工作台-arm64.dmg` 已更新至 123156340 字节，签名和 `hdiutil verify` 通过。当前原生 App 的「运营工作台」任务已完成，PNG 为 2303048 字节且读取返回 200；返修后 GUI 显示原图 `complete=true`、1086×1448，内容来源两个下拉及摘要/导入按钮可见，本次粘贴可切换编辑，历史继续编辑回对应工具并保留原图，旧记录缺设置会明确提示。针对性测试 40/40、最终类型检查与 `build:web` 通过；新版固定 `dist/release/内容工作台.app` 的 app-only 构建退出 0，`codesign verify` 通过，本轮无新 DMG。本轮未触发真实再生成或修改用户项目。安装包未经过 Apple 开发者公证
- commit hash: 两轮内部版本均为 `v1.1.0 (0bc563d)`，Bundle ID 均为 `com.xili.contentworkbench`；固定产物文件名不带 hash，源码变更见本项 Git 记录

### [V5-试用交付·图言品牌] 应用更名与图标 ✅（安装版启动验收失败）
- 当前阶段: 更名与图标接入已交付，`/Applications/图言.app` 已安装；安装版连续两次启动的验收未通过，待定位
- 一句话现状: 窗口、菜单、启动页、网页标题和侧栏统一显示「图言」；同源 AI 原图用于网页 favicon、页内品牌图与 macOS 应用图标。新包固定为 `dist/release/图言.app`，旧 `内容工作台.app` 保留；Bundle ID、内部可执行名与原有数据目录不变
- 阻塞: 安装版第二次启动持续白屏，原生窗口启动验收未通过；原因未定位，不能将后端 HTTP 200 视为应用成功
- 最近验证: 最终原图 1254×1254 RGBA，网页包内 PNG 与原图 SHA-256 一致（`31a545fa3144c1de34c611e55535de2f7e23dc8af58ef05535223bbf05742c16`）；`.icns` 可解码为 1024×1024。`npm run check`、`npm run build:web`、app-only 打包退出 0，Info.plist 的显示名、图标项、Bundle ID、可执行名与 `codesign --verify --deep --strict` 已核对。项目包曾在重开后经 CUA 截图确认窗口、菜单、侧栏「图言」与 AI Logo。安装到「应用程序」后，第一次启动完整显示界面（端口 50872），「运营工作台」可读取 8269 字内容；关闭完整退出后第二次启动（端口 51921）先显示启动提示与图言 splash，随后持续白屏，AX 缓存仍为 splash。该端口 `/api/bootstrap` HTTP 200、耗时约 0.03 秒。定点系统日志显示 18:15:13 原生进程连接 51921 端口曾被拒绝（`NSURLErrorDomain -1004`），其后 WebContent 进程仍有内存占用记录；近 10 分钟未查到 WebContent/GPU 终止或崩溃的直接证据，连接被拒绝是否导致白屏尚未证实。旧应用备份保留，未单独目视 Dock 图标，未制作新 DMG
- commit hash: 本轮源码改动见 Git 记录；打包时基于 `f9c0670`，应用内部版本标签为 `v1.1.0 (f9c0670)`

---

## 待确认区（等用户裁决：还在做 / 已关闭 / 废弃归档）

（空——2026-07-21 用户裁决 V4 转历史归档，见已关闭区。）

---

## 未排期

- Tauri/对外分发形态 ⏸ ——仅在确有对外分发需求时评估；本轮本机安装包见当前主线状态
（原 V5-P5「扩展」的前两项已于 2026-07-12 启动，移入当前主线状态；发布功能迁移已在 P4-4 完成）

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
- V5-P4-10 收尾三项（跨端派 Codex 施工） ✅ `df17cb1` — 验证: Claude 端独立复核（不采信对端回复）——自跑 `npm test` 93/93、`npm run check`/`build:web` 通过、僵尸项目「文件夹已不存在」标记与删除按钮隐藏真机截图确认、新增文字产物读取接口用 realpath+双重扩展名校验（比派单要求更严）；改动 16 文件全在白名单内、未动 roadmap。详情见该 commit
- V5-P4-9 积压缺口补齐 ✅ `0d4768c` — 验证: 历史页同时列出 visuals 与 text-tools 两类产物并可删除（端到端实测），core 82/82（新增 2 条覆盖合并列表与嵌套路径拒绝）、check/build 通过；验证档位低（无删除/写库核心状态改动）
- V5-P4-7 验收反馈第二轮（六项） ✅ `e36eb39` — 验证: 浏览器实测六项全过（默认落地内容做图/封面图色调映射真图/删官方模板/项目管理平铺/AI 服务合并/火山改 Agent Plan 端点防套餐外扣费），core 80/80、check/build 通过 [详情 →](roadmap/v5-p4-7-acceptance-feedback-round2.md)
- V5-P4-8 设置页交互细化 ✅ `ea3291b` — 验证: Playwright 真实页面 15 项断言全过，core 80/80、check/build 通过，顺带根治全局 input 宽度拉宽 checkbox 的 CSS 坑（注：本单为纯 UI 低风险改动，写断言脚本属超配，后续同类只需截图核对） [详情 →](roadmap/v5-p4-8-settings-page-refinement.md)
- V5 后端 fetch 走系统代理 ✅ `a6a265b` — 验证: 根因是 Node fetch 不读 HTTPS_PROXY + 本机 DNS 把 youtube.com 解析到 Meta 段，境外抓取（YouTube 字幕/网页转 MD/URL 与 X 导入）必定超时；启动入口注入 NODE_USE_ENV_PROXY=1 后 URL 导入真实成功落盘。附带查明 YouTube 字幕受平台反爬限制（timedtext 返回 200 空 body），提示改为引导 yt-dlp
- V5 出图「假成功」根治 ✅ `66c9596` — 验证: curl 真机对照——修复前 HTTP 200+空产物+错误藏在响应里，修复后 HTTP 500+真实错误冒泡到前端；同款漏洞的 runVendoredSkill 一并补 [详情 →](roadmap/v5-fake-success-fix.md)
- V4 归档（Studio Flow 全量视觉重构，未实施） 已归档（验证豁免：全部子项从未施工、无 commit；用户 2026-07-21 裁决历史归档，视觉设计方案保留作参考，未来有需要可重新评估启动） [详情 →](roadmap/v4-studio-flow-electron-legacy.md)
- V3 归档（UI 改进） ✅ `0a7c6bc`+`311db91` — 验证: P0-A/P0-B/P1/P2 全量完成（`0a7c6bc`），附加项（五大技能 quickPresets 补全、截图目录缺口修复、封面图「不指定」选项）收口至 `311db91` [详情 →](roadmap/v3-ui-improvements.md)
- V2 归档（baoyu-skills 全量引入） ✅ `7005f26` — 验证: 冷眼审查 9 条修复完成，63/63 测试全绿，tag v2.0.0 [详情 →](roadmap/v2-baoyu-skills-full-adoption.md)
- V1 归档（Content Workbench 完整实现） ✅ `40f1440` — 验证: 6 模块导航/项目创建/导入/整理/翻译/视觉生成/HTML导出完整实现，打包 内容工作台-1.0.0-arm64.dmg（214MB，ad-hoc 签名） [详情 →](roadmap/v1-content-workbench.md)
