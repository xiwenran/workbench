---
name: ip-material-video
description: "IP 视频统一底层入口：支持有旁白讲解与无旁白纯配乐视觉片双模式，按风格包切换苹果发布会风（默认主力）或手绘笔记风。唯一真相源为 keynote_stage.js（12 种无框拍型＋同舞台 PNGTuber 小人＋双层 6 种自然切页）、build_video.py（doctor 分级体检 / prep / render / remux-audio）、lint_flow.py 静态门禁与 stills_sheet.py 运行态零碰撞预检，配 144 动效库按需直插与独立盲审验收；纯图文笔记不走本流程。"
---

# IP 视频（统一底层 ＋ 可插拔风格包）

本 Skill 是 IP 视频的**唯一主入口**，**有旁白/原声讲解与无旁白纯配乐视觉片双模式通用**。现役唯一真相源链路为：**`build_video.py` 总控 ＋ `keynote_stage.js` 12 种无框拍型与 6 种双层自然切页 ＋ `avatar_rig.js` 同舞台小人挂件 ＋ `lint_flow.py` 静态质检 ＋ `stills_sheet.py` 运行态零碰撞预检 ＋ `render_fast.py` 极速内存管道渲染 ＋ `sfx_mixer.py` 轻柔混音**。**每次只读选中的 1 份风格包，默认直接走苹果发布会风。**

## 风格包路由

| 风格 | 适用场景 | 必读风格包 | 核心视觉皮肤 |
| --- | --- | --- | --- |
| **苹果发布会风（默认主力）** | 观点拆解、产品功能演示、工作流实操、数据横评与无旁白高定短片 | [styles/apple.md](references/styles/apple.md) | 真实高清素材 ＋ 极净黑白高反差无框排印 ＋ 12 种拍型 ＋ 6 种双层自然切页 ＋ 同舞台小人 |
| **手绘笔记风** | 暖纸底手写批注 ＋ 真实素材讲解 | [handdraw-notebook.md](../ip-handdraw-video/references/handdraw-notebook.md) | 暖纸底手绘插画 ＋ 握笔手画圈 ＋ 暖纸清爽短字幕 |
| **后续新风格** | 在 `references/styles/` 新建 1 份文档即可接入 | 对应新风格文件 | 定义视觉语言、指示器与字幕皮肤 |

> 共用音画/OCR/小人/归档规范读 [references/production.md](references/production.md) ；144 动效选型与 CLI 抽用读 [references/motion-recipes.md](references/motion-recipes.md) 。

## 5 步标准主线

1. **前置体检 ＋ 策略卡与真实素材搜集**
   - **分级体检（缺件即停）**：开工前可先跑 `python3 <本Skill>/scripts/build_video.py doctor` 核对核心必选与按需可选模块状态（`render` 入口也会自动按本次启用项体检，绝不误卡无旁白/无小人出片）。
   - **读取策略卡与语感样本库（防切口、风控与 AI 腔跑偏）**：先用 `capture.py read-current` 读取全局通用包装与风控底线（`~/Obsidian/PersonalWiki/认知/哲科性/商业认知演进与个人业务分析框架.md` 的 `common-strategy` 区）以及对应项目现行策略交接卡（如 `~/Obsidian/PersonalWiki/方案/内容产品/AI内容IP定位-确定版.md` 的 `strategy-card` 区）；起草口播与画面文案前，同步读取 `~/Obsidian/PersonalWiki/规范/写作方法论.md`（真人语感样本库与语感指纹），并锁定**目标用户具体处境卡**（具体给谁看、此刻正卡在什么动作、最怕踩什么坑）。
   - **真实素材优先搜集**：按选题大纲先去官网、GitHub、文档页及本机已有成片搜集高清界面图、演示视频/GIF 与实测画面。
   - **双画幅与双声画模式**：默认 **`1080×1440`（3:4 竖屏）**，横屏教程切 **`1920×1080`（16:9 横屏）**；有旁白一律**默认统一使用西里本人连贯原声或本人克隆音色**（全账号线与全题材通用，含商业变现线、教师类内容等，不按人设切其他音色，除非用户当次明确指定；AI 克隆配音须整篇连贯且付费前先报价获批），无旁白纯配乐片不强塞字幕。

2. **动工前锁死「视觉母题 3 选 1 ＋ 四锚点开工卡」（防均值模板撞车）**
   - 写 `plan.json` 前，先填写 [templates/production-brief.md](templates/production-brief.md) 顶部的 **12 行视觉母题与四锚点开工卡**：
     1. **本片唯一视觉母题（3 选 1，源自历史 `onetake-motion` `810207b9` 复原并结合方案拍板 ≤3 选）**：句内活组件贯穿 / 真图大比例聚焦推拉 / 单组件因果连跳（不限前 15 秒，全片按素材性质自由分流）；
     2. **账号线与同舞台小人策略**：传入 `--brief ../brief.md --avatar auto` 时，**「个人 IP / 西里Talk」默认自动开启同舞台小人**（约 55%–65% 陪伴出场，满屏精细演示拍暂隐），**「商业变现线」默认关闭**保持账号隔离；
     3. **选用基准样板锚点**：从 `templates/presets/` 选 1 份最贴题的真样板 JSON（`preset-pitfall-compare.json` / `preset-tool-demo.json` / `preset-opinion-ip.json`）起步，拒绝空手脑补；
     4. **本片绝对禁区**：3:4 竖屏严禁把 16:9 横图缩成 `media-zoom + contain` 居中邮票，必须改用 `crop-callout` 局部聚焦裁切或 `cover` 满宽展示。

3. **按三级视觉素材落位 ＋ 12 种无框拍型与 144 动效轮换**
   - **① 真实一手素材（首选）**：官网图/录屏、产品页、脱敏真机界面；横图走 `crop-callout`（支持 `focusRect` 单焦区或 `focusSteps: [{at, focusRect, calloutLabel}]` 多焦区平滑接力），竖图/方图走 `media-zoom`（单拍 `> 4.5s` 自动持续微推）或 `multi-media`；需划蓝选字或圈注时用 macOS 原生 Vision OCR 提取坐标。
   - **② 高定动态 UI 与信息结构（次选）**：在 `keynote_stage.js` 12 种无框拍型（`inline-switch` / `media-zoom` / `multi-media` / `split-compare` / `metric-tick` / `ui-press` / `flow-relay` / `media-hero` / `crop-callout` / `left-anchor` / `spotlight-list` / `before-after`）间轮换；其中 `left-anchor` / `flow-relay` / `spotlight-list` 支持为每条填镜内秒数 `at` 精准卡口播推进，单拍 `> 6.5s` 必须配多段推进；复杂交互用 `node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" search / get / kit` 抽用 144 动效库源码挂入 `kind: "custom"`。
   - **③ 6 种双层自然切页 ＋ 防抢跑**：`ribbon-slide`、`iris-open`、`mask-wipe`、`morph-carry`、`camera-pan`、`zoom-through`（限 1 次）相邻禁重；镜内微动效基于切页完成 65% 后的 `stageT` 阶梯展开。

4. **两步总控出样 ＋ 双闸门校验 ＋ 独立盲审（先 1 后 N）**
   - **Step A · 配音词级对齐（有旁白时）**：
     `python3 <本Skill>/scripts/build_video.py prep --audio narration.mp3 --out-dir ./video`
   - **Step B · 全片联系表预检 ＋ 短样真机验货（同一份 `plan.json`）**：
     - 联系表先过双闸门：`python3 <本Skill>/scripts/build_video.py render --plan plan.json --out-dir ./video --audio narration.wav --brief ../brief.md --avatar auto --sheet-only`
     - `lint_flow.py`（静态闸门）自动拦住：相邻撞切页、相邻撞拍型、单拍型超上限、`> 6.5s` 且无多段推进的纯静态拍、3:4 横图邮票（位图 Pillow ＋ SVG `viewBox` 分流解析）、单屏超 3 组、字幕重合 ≥60%；
     - `stills_sheet.py`（运行态闸门）基于 `window.__inspect(t)` 自动验真并签发：采样帧数、核验内容块数、小人现身帧数、0 越界 / 0 压字幕 / 0 压小人；
     - **打破「自己查自己」独立盲审**：联系表生成后，交付前可调起干净只读 `research` 子代理（或独立审查会话），**仅喂「选题目标 ＋ 联系表 `sheet-*.png` ＋ 6 项硬伤清单」**（不传创作辩护理由），专挑撞型、蚂蚁字、压小人、字幕重复。
     - **先 1 后 N 短样与精渲**：同日多选题生产先磨透第 1 条（出覆盖开头小人与关键连续镜段的 15–28s `--draft` 短样，确认后再扩全片去掉 `--draft` 跑最后 1 次 1080p30 精渲）；换配乐走 `build_video.py remux-audio` 1 秒无损换轨。

5. **交付归档 ＋ 收尾复利沉淀**
   - 逐镜抽帧核验无压字、无穿帮后，交付 MP4、`subtitles.srt`、对应画幅封面图、`发布文案.txt` 及同题贴图组，并默认同步归档到 `~/Downloads/{YYYY-MM-DD}-{选题名}/`。
   - **收尾复利沉淀**：本篇若新写了高质感、可复用的 `custom` 交互镜头或稳妥结构，交付后询问用户是否归档进 `templates/custom-snippets/`，把单次打磨滚成长期复利。

## 底线闸门

- **纯净无框 ＋ 3 原则防失控**：零顶部细条、零 `01 / xxx` 眉标角标、零实线外框、全片圆角胶囊最多 1 镜；单屏核心重点 ≤ 3 组、相邻两拍禁同内置拍型、3:4 竖屏禁横图居中缩邮票。
- **双闸门职责清晰**：`lint_flow.py` 只签发静态结构与素材比例回执；越界、压字幕、压小人零碰撞只认 `stills_sheet.py` 运行态实测回执。
- **防字糊与禁 Base64**：可读细节 DOM 严禁 3D 倾斜与底叠 `<canvas>`，非激活拍严格 `display: none`；图片一律用本地路径，严禁 Base64 内联。
- **结尾干脆收束（去 AI 互动套路）**：讲完核心落点直接收束，口播、尾镜画面与发布文案**默认禁止硬塞「评论区说说 XXX / 评论区告诉我」类互动尾句**（仅用户明确要求时写）。
- **声音与来源诚实**：有旁白默认统一使用西里本人连贯原声或本人克隆音色（全账号与全题材不另切人设音色，除非用户明确指定），统一走 `sfx_mixer.py` 混音；密钥与私人音色编号不入工程；真实截图、录屏与 AI 图分别标注，如实汇报已验与未验范围。
