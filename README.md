# 图言

「图言」是一个面向个人长期使用的内容工作台，灵感来自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)。

**当前形态**：V7 第一批已交付 Electron + React 的 macOS 迁移与业务样板，macOS、Windows 构建已验证。现有内容工具和 Codex 原生会话继续复用；Windows 实机运行待验证。第二批内置引擎、个人原生登录与共享文字／图片任务接口已实现，macOS 个人登录、模型与额度展示、真实文字请求和原生出图已验证；macOS 安装版已更新至 `v1.1.0 (55faddd)`，重开后界面已确认版本正确，登录、模型、额度与文字历史正常。

核心流程：`导入 -> 整理 -> 翻译 -> 视觉生成 -> 导出`

## 快速开始

**桌面应用 `v1.1.0 (5b448aa)`**：

- macOS arm64：打开 [图言.app](dist/electron/1.1.0-5b448aa-1791002167652/图言-darwin-arm64/图言.app)；已通过严格 ad-hoc 签名检查，未经过 Apple 公证。本轮测试的是仓库正式包，未替换「应用程序」中的旧安装版。
- Windows x64：将 [测试 ZIP](dist/electron/1.1.0-5b448aa-1791002204251/图言-win32-x64.zip) 解压到本机，运行其中的 `Tuyan.exe`。包未签名、没有安装程序，Windows 实机尚未验收。

原有配置、数据库和项目目录继续使用原位置；上述第一批包的 AI 功能仍需本机对应 CLI 已登录，或配置 API 服务。第二批候选已接入内置 Codex 与图言独立登录，macOS 安装版已完成本人登录和真实文字／图片任务验证，第二批正式归档尚未交付。

普通工程目录在「设置 → 项目管理 → 已有工程目录」通过「添加已有文件夹」登记，随后在创作会话输入区的目录菜单选择。登记信息保存在图言自己的数据目录；「移出列表」只移除登记，目录中的文件保留。目录失效时显示原因并禁用选择，内容项目仍使用原有目录与产物结构。第三批普通目录切片已交付，安装版 `v1.1.0 (2e61890)` 已实测登记、选择、重开保留及原生 Skills 读取；普通目录真实回合尚未验证，来源历史导入、Skills 管理与 Echo 尚属后续切片。

**从源码启动**：需先安装 [Node.js](https://nodejs.org/)；使用 Claude 文字任务时，还需已登录 [Claude Code](https://claude.ai/code)（`claude` 命令可用）。

```bash
# 安装依赖（首次）
npm install

# 构建并打开 Electron 开发窗口
npm run build:desktop
npm run dev:desktop
```

`npm start` 和根目录的「启动工作台.command」保留为旧浏览器入口；`scripts/pack-mac-app.sh` 保留为旧 Swift 应用打包入口。新桌面应用使用下方 Electron 构建命令。

## Architecture

仓库单仓结构：

- `apps/desktop/` — Electron 主进程与隔离的窗口桥，负责窗口、原生目录选择和服务生命周期
- `server/` — Hono HTTP 后端；桌面模式在 `utilityProcess` 中运行，使用本机动态端口和鉴权，浏览器模式仍使用端口 3722
- `web/` — Vite + React 前端，build 产物在 `web/dist`
- `packages/core/` — 所有业务逻辑（项目管理、翻译、视觉生成、导出），零 Electron 依赖
- `vendor/baoyu-skills/` — vendored 上游 baoyu-image-gen / baoyu-imagine 脚本
- `docs/` — roadmap、规格、实施计划

关键设计原则：

- `packages/core` 是业务真源，server 路由只做薄转发
- 项目存储：SQLite 索引（`~/.config/content-workbench/`）+ 真实文件夹（`~/Documents/内容工作台/`）

## Development

```bash
npm install          # 安装依赖

# 开发模式（前后端分离）
npm run dev:server   # 后端，端口 3722
npm run dev:web      # 前端 dev server，端口 5274，/api 代理到 3722

# 构建前端
npm run build:web

# 类型检查
npm run check

# 测试
npm test

# 桌面类型检查与定点测试
npm run check:desktop
npm run test:desktop

# 构建并启动桌面开发窗口
npm run build:desktop
npm run dev:desktop

# macOS 目录包与 ZIP（架构默认随构建主机）
npm run package:desktop:mac

# Windows x64 目录包与 ZIP
npm run package:desktop:win
```

## Current Status

V7 第一批 Electron 迁移的代码已落地：本地服务由 `utilityProcess` 承载，窗口隔离 Node.js，桥接仅允许顶层页面调用，鉴权 Cookie 仅发送到精确服务地址，弹窗默认拒绝。退出时先停止接收任务，再取消本进程持有的任务、等待回调，最后关闭 SQLite；原数据保持原位置。

本批宿主检查 8 项、窗口桥检查 7 项、生命周期检查 18 项、环境探测检查 3 项及对应类型检查与 `npm run check` 通过，独立安全与生命周期复核无新增阻断。真实 Electron 44.5.1 / Node.js 24.21 环境已验证 SQLite、服务初始化、网页与健康检查返回 200，服务停止后监听关闭且数据保留。代码 `5b448aa` 已推送；双平台正式目录包与 ZIP 已生成，归档的 UTF-8、CRC、实际解压后的源码资源、文件模式与符号链接一致性检查通过。Mac 品牌、图标、原 Bundle ID 与严格 ad-hoc 签名检查通过；Windows x64 PE、图言图标与品牌元数据检查通过。

与最终功能同源的开发候选已实测旧项目、原生会话命令输出、蓝圆图片显示及目录选择取消后保存位置不变。Markdown 转 HTML 成功并在预览中显示标题「Electron迁移验收」与正文，文件保存在原验收项目的 `text-tools/html/page-1791002380160.html`。卡片做图已读取原正文并显示预设与参数，未再次调用真实出图模型。开发候选从原生菜单退出后，服务监听及该包进程均消失；随后正式 `5b448aa` 包启动，设置页显示 `v1.1.0 (5b448aa)`，Node.js 就绪状态与原项目根、项目列表读取正常。

这些结果覆盖本批 macOS 迁移、业务样板与正式包，不代表所有功能和平台完全通过。Windows 实机未验；额外严格后端类型检查仍受 `system.ts` 两处既有不存在方法引用阻断，可选 vendored Markdown／排版工具仍有旧依赖缺口。融景、知发接入后置，GitHub 仅纳入基础服务设计。

第二批仍在施工 🚧：内置 Codex 0.160.0、图言专属 `CODEX_HOME`、账户界面和共享文字／图片任务接口已实现，源码 `8babc1f` 与个人 ad-hoc 签名启动修复 `aaf8a95` 已推送。macOS 安装版已完成个人 ChatGPT 登录，显示动态 GPT-6.1-Sol／low 和多桶额度；原生会话返回「连接测试通过」，封面图真实生成并完成界面预览。图片能力投影与 SSE 通知的 18 项定点测试通过，服务与前端已真实重编并更新 `/Applications/图言.app` 至 `v1.1.0 (55faddd)`；候选与安装版 1150 项资源一致，官方引擎资源及严格签名验证通过，重开后界面已确认版本正确，登录、模型、额度与文字历史正常。能力状态在重启后回到「未验证」。Windows 实机仍未验，第二批正式归档尚未交付，候选目录旁的旧 ZIP 不可作为本批交付；macOS 为个人 ad-hoc 签名、关闭 hardened runtime、未公证。

### V6 旧阶段交付与已知限制

V5 的 P4 界面改造和 P5 功能已交付。V6 会话工作台已交付，进入日常试用：创作会话复用 Codex 本机任务与日志；成品历史可按工具筛选、继续编辑内容并确认成品；内容工具保留，独立 AI 出图与发布入口从导航中隐藏；设置中可管理模板，13 张模板预览已完成。手动做图输入支持逐项选择已有文本或确认成品，制作要求紧邻输入框，并显示本机 Codex 状态。Echo 的三个固定范围只读 MCP 工具已完成，微信桥尚未重启或部署。

V6 的 130 项自动测试与 2 项会话路由测试通过，`npm run check`、`npm run build:web`、首发顺序定点检查 8／8 和 App 严格签名检查通过。先前安装版 `v1.1.0 (5b1f98e)` 与仓库包的 6771 项文件哈希一致；此前反馈修补安装版为 `v1.1.0 (8c3f837)`，构建清单与签名检查通过。2026 年 9 月 29 日，`5b1f98e` 安装版从 Finder 前台打开后，原生窗口显示新会话的用户消息与 Codex 回复「安装版会话验证通过」；当前 `8c3f837` 安装版未重复调用模型。此前项目包中同一线程的重启续聊也已实测。旧 Echo 任务由 Codex 桌面进程占用写入端，图言可读，续聊受原生保护拒绝。原生操作审批与真实动态生图本轮未实测。

日常试用反馈的修补已安装并完成界面检查。仅创作会话页采用「功能导航｜独立中栏置顶／项目会话列表｜右侧聊天与输入区」布局，预览默认收起并由图标展开；其他做图页保留中间参数区。右侧输入区提供目录／引用小菜单、输入「/」搜索技能，以及小箭头和 Enter 发送。技能可选为输入标签，选择或移除本身不会调用模型。列表按工作目录折叠并支持本机置顶；失效目录不会再被默认选中。预设大图曾在原生窗口加载完成却不可见，移除其淡入层后的安装版已显示大图与说明。列表默认读取最近 30 条状态索引，另有手动补齐旧会话入口。完成依据见 [路线图](docs/roadmap.md)。

原生会话能力扩展仍在施工：长历史按原生轮次分页，长单轮详情按需整读后在界面分块；新建线程显式使用 `historyMode: paginated`，旧 `legacy` 会话缺失的工具记录无法恢复，图言不另造日志。`656492a` 已推送并安装，包与安装文件一致，严格签名检查通过。用户解锁后原生主界面正常显示；自有分页会话的命令卡展开可见 `printf` 标记，图片卡点击后显示蓝圆 PNG，长会话「检查项目进度与方案复杂度」首屏加载完成，点击「读取更早记录」从 938 条增至 1893 条，界面保持 80 条窗口。另一轮 GUI 测试显示命令从进行中到已结束，随后助手完成。多段 `printf` 最终只保留 2／3 行；直接读取原生 `thread/turns/list` 也缺同一行，`readPage` 与其一致，这是本机原生历史接口的已知限制，不能当作图言前端修复完成。Echo 侧新增补丁仍待本轮四文件授权，尚未应用。

可选 vendored Markdown／排版工具的依赖缺口仍保留。第三方出图中转站是可选路径，真实生图尚未验证；旧 Codex 出图路径已有真实出图记录。

## Docs

接手开发优先阅读：

- [CLAUDE.md](CLAUDE.md) — AI 协作上下文入口
- [docs/roadmap.md](docs/roadmap.md) — 当前进度与完成依据
- [docs/status/current-progress.md](docs/status/current-progress.md) — 简要进度入口
