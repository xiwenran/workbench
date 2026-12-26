# 业务工作台（workbench）路线图

本文件管业务工作台（workbench，原 xhsbj）项目的跨阶段规划。V1→V2→V3→V4→V5 各版本演进全部在本文件维护，**不开多份 roadmap**。

**结构说明（2026-07-21 改造）**：本文件只保留「当前主线状态（按专项分组，每组五项固定结构）+ 待确认区 + 未排期 + 已关闭索引」；判断项目现在走到哪一步只看本文件，不需要通读全文。每个专项的详细背景、决策过程、踩坑记录下沉到 `docs/roadmap/`（已关闭）与 `docs/roadmap/pending/`（待确认）子文件。**子文件不写状态、不写进度、不写下一步**——文中残留的 ✅/🚧/⏸ 等状态记号只是下沉时的原文快照，判断当前状态只认本文件。改造参考试点：`~/teacher/docs/roadmap.md`。

---

---

## 当前主线状态

### [workbench-streamline-cli-20261223] 核心五模块精简解耦、三端官方 CLI 原生权限与模型直通、跨平台回环桥与云端发布加固 ✅（已正式安装 `v1.1.0`）

- **当前阶段（2026-12-25 完成全量收口、界面规范打磨与双端/云端真机验证）**：① **个人资产外迁与三代死代码清场**：将 `ip-material-video`（含 144 动效库）迁回 `~/IP内容实操/skills/` 并切换全局软链；移除随包 `vendor/codex`、`vendor/computer-use`、第三方 API 模型表单、Echo 规则与 Hook 适配层、知识库、图片创作旧卡片、文字工具、动画画廊、GitHub 备份、停工 `collaboration`、旧 `bitbrowser` 发帖与 Electron 遗留目录，净减约 35.4 万行冗余代码，Mac 正式包体积瘦身至 377 MB；② **三端官方 CLI（`codex` / `agy` / `grok`）原生权限直通与模型/思考等级透传（`6342415b`、`57337a3b`）**：移除工作台自建二选一权限层，默认零覆盖参数沿用本机官方 CLI 配置文件（根治 `codex exec resume` 续聊 `--sandbox` 冲突）；主导航左下角切换引擎，输入框底部提供当前引擎官方原生权限码与去重规范化的模型/分段思考等级选择（切换引擎自动剔除不兼容 `effort` 与旧 `mode`）；过滤 Grok `stream-json` `thinking` 事件、保留宿主 `SSH_AUTH_SOCK / XDG_*` 环境，清除输入框空圆环（及 5s 404 轮询）、失效语音按钮、运行中 `/steer` 下拉与设置页旧会话导入空壳，补齐归档会话移入废纸篓删除；③ **桌面交互修复、侧栏目录移除与 `Agent 接入` 并行缓存秒开（`d911b9e0`、`57337a3b` 及本轮收口提交）**：修复下拉浮层闪退、分段控件白底白字与 `.conversation--embedded` 商品页窄列挤压；新增 `native_dialog.rs` 将 macOS 文件/目录选择全部切至窗口内嵌 `beginSheetModalForWindow` Sheet；补齐侧栏目录右键菜单线性图标与「从侧栏移除」操作，过滤废弃 `creation` 目录并将内置业务目录展示名归一为现行模块名；将三端 CLI 探测改为并行线程＋启动后台异步预热＋5 分钟快照缓存，统一「设置 → Agent 接入」为 `SettingsKit` 标准卡片与折叠代码块布局，实现页签切换零延迟秒开；④ **甲骨文云端发布双缺陷修复（`6a56fbcc`）**：修复 `feishu.rs` 顶层默认表与分表并存时漏扫小红书，以及 `schedule_scan.rs` / `attempt.rs` 单任务持锁期间误将无关记录判为 `Gate::Busy` 的问题。
- **提交与验证**：提交 `b7748dcb`、`0e411e29`、`18ebc6d4`、`bb8f91a1`、`6a56fbcc`、`d911b9e0`、`6342415b`、`57337a3b` 及本轮界面与性能规范收口提交；验证：`npm run check` 0 错误、`check-ui-spec.mjs` 通过（`!important=73/80`，`<select>=0/0`）、前端 308/308 单测与技能/打包 12/12 单测通过、桌面端 `cargo test` 与 `publish-server` 123/123 通过、Grok（`grok-4.7`）独立全仓盲审＋成品复审 0 阻断闭环、GitHub Actions `Main CI` 与 `Windows x64 正式版与增量包发布`（Run `51523618338`）全绿；本机 Mac 正式版原位升级并通过签名、`/health` 与 183 条排期 SHA-256 一致性核验；甲骨文云端 `oci-publish` 升至 `6a56fbcc`（PID `1779406`）恢复自动扫描排期发布。

### [workbench-ui-unify-20261218] 全站「白纸印刷·沉稳墨黑」UI 规范统一重构、下线创作记录与正式版升至 `v1.1.0 (dc8e44c6)` ✅

- **当前阶段（2026-12-18 收口并安装）**：建立严格 3 层无框柔影样式唯一真源（`design-tokens.css` → `ui-primitives.css` + `motion.css` → 模块 CSS），清零双皮肤与全部 11 处原生 `<select>`，将 `!important` 由 422 压降至 `74/80`（新增 `scripts/check-ui-spec.mjs` 棘轮门禁）；非对话页统一改为顶栏 `⌘J` 可收起右侧 `ModuleAiDrawer`；下线前端「创作记录」保留后端数据；重构运营数据三页签主从等高布局、作品明细收进弹窗、移除分组比较、补齐店铺数据无报表态 5 列 KPI，并修复图文合成分段控件白底白字缺陷；同期完成模板删除死锁修复、重资产模块瘦身与 Gemini 官方模型分档对齐（`9eaf740b`、`f84c2150`、`227e37bd`）。
- **提交与验证**：提交 `d073c9ca`、`5e49f667`、`3d31fef4`、`dc8939d0`、`acb61f63`、`584d3a19`、`e11b0ea8`、`dc8e44c6` 已推 `origin/main`；验证：`tsc --noEmit`、`node scripts/check-ui-spec.mjs`、`npm run build:web` 及 19/19 前端看板单测通过；本机 Mac 正式版原位升至 `v1.1.0 (dc8e44c6)`（PID `20625`，183 条排期 SHA-256 前后一致），并触发 GitHub Actions `50225584661` 自动构建公开正式版（详录 `项目/workbench/changelog/2026-12-18.md`）。

### [ip-material-video-v2-20261218] `ip-material-video` 引擎多皮肤、双轨音画同步、声学静音槽校准与暖声无 BGM 音效升级 ✅

- **当前阶段（2026-12-16～18）**：升级 7 套严格 3 色皮肤与 A–E 五池积木（彻底移除历史 `apple-light`/`apple-dark` 皮肤与兼容包）；落地 `motion_choreography.js` 双轨音画同步编排、`build_video.py` 声学静音槽自动校准与 `charMap` 逐词块对齐；固化长视频 B 档与短视频 C 档音色润色唯一真源，并升级皮肤派生多材质音效引擎与默认无 BGM 混音。
- **提交与验证**：提交 `fc8b97f9`、`6956f93a`、`770941c9`、`79224439`、`9d783e10`、`e4315656`、`a36262e1`、`682e29dd`、`5d85cf6b`；验证：`sync_skins.py --check` 7 套一致、全套 45/45 项单测与 `narration.test.mjs` 通过、老皮肤全仓 `grep` 0 残留（详录 `项目/workbench/changelog/2026-12-17.md §8`、`2026-12-18.md §2`）。

## 待确认区（等用户裁决：还在做 / 已关闭 / 废弃归档）

（空——2026-07-21 用户裁决 V4 转历史归档，见已关闭区。）

---

## 未排期

- [workbench-incremental-release-update-20261209] 工作台稳定版增量更新机制 🚧（202（详见 `docs/roadmap/archive-2026-12.md`）
- [research-network-isolation-20261029] 游客研究环境的独立网络出口与隐私隔离待办（2026-10（详见 `docs/roadmap/archive-2026-12.md`）
- 非阻塞使用验收：云电脑实际安装、凭据配置及真实上传发布，Windows 实机，以及原有低频／真实账号业务。按 2026-10-19（详见 `docs/roadmap/archive-2026-12.md`）
- 尚未实施的后续功能：知识库阅读、普通搜索、多库切换、主动发现和完整 GitHub 备份。保留原方案，后续另定范围与排期，不计本轮已批（详见 `docs/roadmap/archive-2026-12.md`）
- 语音连接与完整验收 ⏸ ——低频，用户明确暂缓（2026-10-10）。保留 `37ceea6` 的 v3 修补；麦克风允许后无明确（详见 `docs/roadmap/archive-2026-12.md`）
- 对外分发形态 ⏸ ——发布渠道与公证安排另定，Tauri 重写已纳入当前主线。（详见 `docs/roadmap/archive-2026-12.md`）

---

## 已关闭索引

- [media-order-and-cloud-publish-20261217] 封面排序唯一真源、MP4 封装兼容、文档纸张禁模拟实拍与甲骨文云端调度器加固 → docs/roadmap/archive-2026-12.md
- [topic-radar-dashboard-20261216] 运营数据「选题监控」聚合看板、发布主机防撞车、Google Gemini API 与外部 Agent 6 项技… → docs/roadmap/archive-2026-12.md
- [content-radar-merge-20261118] 内容雷达合并与 JPG 导入 → docs/roadmap/archive-2026-12.md
- [publish-account-failure-20261107] 发布账号校验失败回写 → docs/roadmap/archive-2026-12.md
- [permission-bundle-20261107] 权限修复随包更新与安装 → docs/roadmap/archive-2026-12.md
- [publish-recovery-20261105] 立即补发内恢复异常发布 → docs/roadmap/archive-2026-12.md
- [unified-release-20261105] 工作台统一安装 → docs/roadmap/archive-2026-12.md
- [conversation-final-card-20261104] 同轮过程与最终回复合并展示 → docs/roadmap/archive-2026-12.md
- [conversation-recovery-20261104] 工作台重启后恢复未完成会话 · 隔离验收通过 → docs/roadmap/archive-2026-12.md
- [sku-read-20261103] 商品只读快照与授权续做回归 → docs/roadmap/archive-2026-12.md
- 归档全量记录（其余 29 条历史已完成项与全部历史已关闭专项详情） → docs/roadmap/archive-2026-12.md
- 2026-10 至 2026-11 五模块精简重构前 24 条历史旧专项全文归档见 `docs/roadmap/archive-2026-10-11-pre-streamline.md`。
