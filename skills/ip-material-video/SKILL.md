---
name: ip-material-video
description: "IP 视频统一底层入口：支持有旁白讲解与无旁白纯配乐视觉片双模式。采用唯一皮肤真源（assets/skins/skins.json 7 套皮肤 + 7 行苹果多色渐变预设）、模块化 A/B/C/D/E 五池双画幅积木（scripts/pools/）、独立动态标注与无框小人层（annotations.js + avatar_rig.js）、独立 3:4 纯色封面生成器（cover_gen.py）、build_video.py（doctor / prep / render / remux-audio / cover）、lint_flow.py 静态门禁、stills_sheet.py 运行态零碰撞预检与 freezedetect 死停门禁。"
---

# IP 视频（多皮肤＋苹果多色渐变唯一真源 ＋ 五池双画幅引擎）

本 Skill 是 IP 视频的**唯一主入口**，**有旁白/原声讲解与无旁白纯配乐视觉片双模式通用**。现役唯一真相源链路为：**`assets/skins/skins.json`（7 套皮肤＋7 行苹果原厂多色渐变，派生至 `scripts/skins.js`） ＋ `keynote_stage.js` 舞台内核与 `scripts/pools/` 五池双画幅积木 ＋ `annotations.js` 动态矢量标注层 ＋ `avatar_rig.js` 同舞台无框小人挂件 ＋ `cover_gen.py` 独立 3:4 纯色封面器 ＋ `build_video.py` 总控 ＋ `lint_flow.py` / `stills_sheet.py` / `freezedetect` 三重门禁 ＋ `render_fast.py` / `sfx_mixer.py`**。

## 风格包路由

| 风格 | 适用场景 | 必读风格包 | 核心视觉皮肤 |
| --- | --- | --- | --- |
| **多皮肤 × 苹果多色渐变 × 五池（唯一现役入口）** | 观点拆解、避坑实测、工具实操、暗黑撞色 Bento 与拟物微交互（3:4 & 16:9 双画幅） | [styles/multi-skin.md](references/styles/multi-skin.md) 与 [shot-cheatsheet.md](references/shot-cheatsheet.md) | 封面严格纯色 `solidAccent` 禁渐变无字幕无小人；正片从 7 套现役皮肤池显式选配，标题重点字与超大 KPI 选用 7 行苹果多色渐变预设（禁无脑默认蓝色） |

> 共用音画/OCR/小人/归档规范读 [references/production.md](references/production.md) ；144 动效选型与 CLI 抽用读 [references/motion-recipes.md](references/motion-recipes.md) 。**制片查拍型字段与参数只读唯一现役速查卡 [references/shot-cheatsheet.md](references/shot-cheatsheet.md) ，严禁在制片会话里逐文件读取 `scripts/pools/*.js` 源码浪费上下文。**

## 5 步标准主线

1. **前置体检 ＋ 策略卡与真实素材搜集**
   - **分级体检（缺件即停）**：开工前可先跑 `python3 <本Skill>/scripts/build_video.py doctor` 核对核心必选与按需可选模块状态（`render` 入口也会自动按本次启用项体检，绝不误卡无旁白/无小人出片）。
   - **读取策略卡与语感样本库（防切口、风控与 AI 腔跑偏）**：先用 `capture.py read-current` 读取全局通用包装与风控底线（`~/Obsidian/PersonalWiki/认知/哲科性/商业认知演进与个人业务分析框架.md` 的 `common-strategy` 区）以及对应项目现行策略交接卡（如 `~/Obsidian/PersonalWiki/方案/内容产品/AI内容IP定位-确定版.md` 的 `strategy-card` 区）；起草口播与画面文案前，同步读取 `~/Obsidian/PersonalWiki/规范/写作方法论.md`（真人语感样本库与语感指纹），并锁定**目标用户具体处境卡**（具体给谁看、此刻正卡在什么动作、最怕踩什么坑）。
   - **真实素材优先搜集**：按选题大纲先去官网、GitHub、文档页及本机已有成片搜集高清界面图、演示视频/GIF 与实测画面。
   - **双画幅与双声画模式**：默认 **`1080×1440`（3:4 竖屏）**，横屏教程切 **`1920×1080`（16:9 横屏）**；有旁白一律**默认直接使用西里本人克隆音色（MiniMax `speech-2.8-turbo`）**，无需每次询问原声还是克隆（全账号线与全题材通用，含商业变现线、教师类内容等；仅当用户主动提出录原声或新增/切换其他音色时才改；AI 克隆配音须整篇连贯且付费前先报价获批），按画幅默认走唯一真源 `assets/voice-presets.json` 两档音色与语速（**长视频 `16:9` 用 `--profile longform` B 档、短视频 `3:4` 用 `--profile short` C 档**，`build_video.py` 混音自动识别匹配），无旁白纯配乐片不强塞字幕。

2. **动工前锁死「视觉母题 3 选 1 ＋ 四锚点开工卡」（防均值模板撞车）**
   - 写 `plan.json` 前，先填写 [templates/production-brief.md](templates/production-brief.md) 顶部的 **12 行视觉母题与四锚点开工卡**：
     1. **本片唯一视觉母题（3 选 1，源自历史 `onetake-motion` `810207b9` 复原并结合方案拍板 ≤3 选）**：句内活组件贯穿 / 真图大比例聚焦推拉 / 单组件因果连跳（不限前 15 秒，全片按素材性质自由分流）；
     2. **账号线与同舞台小人策略**：传入 `--brief ../brief.md --avatar auto` 时，**「个人 IP / 西里Talk」默认自动开启同舞台小人**（约 55%–65% 陪伴出场，满屏精细演示拍暂隐），**「商业变现线」默认关闭**保持账号隔离；
     3. **选用基准样板锚点**：从 `templates/presets/` 选 1 份最贴题的真样板 JSON（`preset-pitfall-compare.json` / `preset-tool-demo.json` / `preset-opinion-ip.json`）起步，拒绝空手脑补；
     4. **本片绝对禁区**：3:4 竖屏严禁把 16:9 横图缩成 `media-zoom + contain` 居中邮票，必须改用 `crop-callout` 局部聚焦裁切或 `cover` 满宽展示。
   - **双轨分镜前置对齐**：写分镜前先按 [references/production.md](references/production.md) §3.5 区分「页眉提炼轨（默认极速落稳）」与「口播同步轨（强绑 `lineTriggers`）」，并为镜内关键零件标注 `triggerWord` 传 `--words` 编排。

3. **按三级视觉素材落位 ＋ 12 种无框拍型与 144 动效轮换**
   - **① 真实一手素材（首选）**：官网图/录屏、产品页、脱敏真机界面；横图走 `crop-callout`（支持 `focusRect` 单焦区或 `focusSteps: [{at, focusRect, calloutLabel}]` 多焦区平滑接力），竖图/方图走 `media-zoom`（单拍 `> 4.5s` 自动持续微推）或 `multi-media`；需划蓝选字或圈注时用 macOS 原生 Vision OCR 提取坐标。
   - **② 模块化 A/B/C/D/E 五池 44 积木 ＋ 动态标注层 ＋ SVG 隐喻道具**：从 `scripts/pools/` 五池自由混搭（绝不绑定）：A 池 8 个新开头（如 `prop-pain-card` / `spotlight-focus` / `hero-stage` / `phone-float-hero`）、B 池 6 个发布会级章节重置（如 `keynote-pause` / `chapter-num-left`）、C 池 18 个正文（含 `bento-showcase` / `cyber-dashboard` / `steps-split` / `metrics-matrix` / `annotate-doc` / `pitfall-compare` 及既有 11 拍型）、D 池 6 个干脆收尾（如 `checklist-close` / `verdict-stamp`）、E 池 6 个拟物微交互插件（`social-proof-counter` / `terminal-command` / `code-debug-card` / `notebook-shield` / `phone-switches` / `curve-thermostat`）。支持可选 `cardElevation: "paper"` 纸艺柔影、`subtitleStyle: "soft"` 轻字幕、`morph-carry` 上推让位；`kind: "custom"` 可直调 `templates/custom-snippets/` 3 个皮肤自适应 SVG 隐喻道具（`snippet-retro-crash` / `snippet-badge-peel` / `snippet-stack-compare`）或 144 动效库；`build_video.py render --montage` 可选拼装 6–8 秒开场高能快剪预告（默认关闭）。非苹果大众皮肤可自由叠加 `annotations`（手绘圈选/荧光笔/箭头/印章）与 `mascotBubble` 小人情绪气泡。
   - **③ 独立 3:4 视频封面**：统一走 `python3 <本Skill>/scripts/build_video.py cover --spec cover.json --out ./video/cover-3x4.png`，代码级锁定「纯色大字禁渐变、零底部字幕条、零手绘小人、零眉标、两行严格上短下长」。
   - **④ 6 种双层自然切页 ＋ 防抢跑**：`ribbon-slide`、`iris-open`、`mask-wipe`、`morph-carry`、`camera-pan`、`zoom-through`（限 1 次）相邻禁重；镜内微动效基于切页完成 65% 后的 `stageT` 阶梯展开。

4. **两步总控出样 ＋ 双闸门校验 ＋ 独立盲审（先 1 后 N）**
   - **Step A · 配音词级对齐（有旁白时）**：
     `python3 <本Skill>/scripts/build_video.py prep --audio narration.mp3 --out-dir ./video`
   - **Step B · 全片联系表预检 ＋ 短样真机验货（同一份 `plan.json`）**：
     - 联系表先过双闸门：`python3 <本Skill>/scripts/build_video.py render --plan plan.json --out-dir ./video --audio narration.wav --brief ../brief.md --avatar auto --sheet-only`
     - `lint_flow.py`（静态闸门）自动拦住：未知拍型（硬阻断，禁退化 `seal`）、相邻撞切页、相邻撞拍型、单拍型超上限、超长无多段推进静态拍（普通 `> 3.8s`、停顿拍 `> 2.5s`）、3:4 横图邮票、单屏超 3 组、字幕重合 ≥60%、跨片撞皮肤/撞开头；
     - `stills_sheet.py`（运行态闸门）基于 `window.__inspect(t)` 自动验真并签发：采样帧数、核验内容块数、小人现身帧数、0 越界 / 0 压字幕 / 0 压小人（含标注层与小人气泡）；短样/正片出片后由 `build_video.py` 自动跑 `ffmpeg freezedetect` 死停门禁（草稿 `n=0.002:d=1.8`、精渲 `n=0.001:d=1.8`）；
     - **打破「自己查自己」独立盲审与二审闭环**：联系表生成后，交付前调起干净只读 `research` 子代理（或独立审查会话），**仅喂「选题目标 ＋ 联系表 `sheet-*.png` ＋ 6 项硬伤清单」**（不传创作辩护理由），专挑撞型、蚂蚁字、压小人、字幕重复与表单单调感；**凡有阻断级返修，修完必须用 `send_message` 将终版联系表发回原盲审子代理二审通过后才可精渲**。
     - **两段式切会话与先 1 后 N**：选题、母本与高清素材搜集验收在会话 1 落盘即止；进入配音、编排与渲染时另开 0K 新会话。同日多选题先磨透第 1 条（出 15–28s `--draft` 短样验收后再全片精渲）；换配乐走 `build_video.py remux-audio` 1 秒无损换轨。

5. **交付归档 ＋ 收尾复利沉淀**
   - 逐镜抽帧核验无压字、无穿帮后，交付 MP4、`subtitles.srt`、对应画幅封面图、`发布文案.txt` 及同题贴图组，并默认同步归档到 `~/Downloads/{YYYY-MM-DD}-{选题名}/`。
   - **收尾复利沉淀**：本篇若新写了高质感、可复用的 `custom` 交互镜头或稳妥结构，交付后询问用户是否归档进 `templates/custom-snippets/`，把单次打磨滚成长期复利。

## 底线闸门

- **关键视觉节点绝对禁降级（命中即停汇报）**：凡影响画面视觉效果、动效活性与素材真实性的关键节点，**严禁静默降级或绕过**——模板/特效/多色渐变/SVG 道具/标注层报错时禁止退回普通白底卡或 `seal`；`freezedetect` 检出死停禁止调松阈值放行；缺高清图、横图裁糊或配图数量/内容不符口播时禁止拿错图凑数；严禁偷懒默认选蓝皮肤；严禁以「校验 0 报错」掩盖表单感或小人违和。仅放行零像素损耗的底层工程容错（如多并发渲染卡死自动切 `--workers 1`、同音色整篇配音网络重试，且交付报告须注明）。
- **纯净无框 ＋ 3 原则防失控**：零顶部细条、零 `01 / xxx` 眉标角标、零实线外框、全片圆角胶囊最多 1 镜；单屏核心重点 ≤ 3 组、相邻两拍禁同内置拍型、3:4 竖屏禁横图居中缩邮票。
- **三重门禁职责清晰**：`lint_flow.py` 签发静态结构、拍型合法性与素材比例回执；越界、压字幕、压小人与标注层碰撞认 `stills_sheet.py` 运行态实测回执；画面死停认 `ffmpeg freezedetect` 实测回执。
- **防字糊与禁 Base64**：可读细节 DOM 严禁 3D 倾斜与底叠 `<canvas>`，非激活拍严格 `display: none`；图片一律用本地路径，严禁 Base64 内联。
- **结尾干脆收束（去 AI 互动套路）**：讲完核心落点直接收束，口播、尾镜画面与发布文案**默认禁止硬塞「评论区说说 XXX / 评论区告诉我」类互动尾句**（仅用户明确要求时写）。
- **声音与来源诚实**：有旁白默认直接使用西里本人克隆音色（MiniMax `speech-2.8-turbo`），无需每次询问原声还是克隆（全账号与全题材通用，仅当用户主动提出录原声或新增/切换其他音色时才改），统一走 `sfx_mixer.py` 混音（**默认纯配音＋皮肤派生音效无 BGM**，仅显式传 `--bgm` 时混入配乐；特殊拟音走 `sfx_forge.py` 现场生成并在拍内写 `custom:<名>`，缺件硬阻断）；密钥与私人音色编号不入工程；真实截图、录屏与 AI 图分别标注，如实汇报已验与未验范围。
