---
name: ip-material-video
description: "IP 视频统一底层入口：支持有旁白讲解与无旁白纯配乐视觉片双模式。采用唯一皮肤与视觉契约真源（assets/skins/skins.json 10 套极净纯色无框皮肤 + craftTokens 反网页味门禁）、母舞台内置 mg_runtime.js 四大动态图形原语（遮罩揭示/同位接力/惯性滚数/空间分裂与无框聚光）、独立 8 版式 3:4 纯色封面生成器（cover_gen.py）、build_video.py（doctor / prep / locate / render / remux-audio / cover / archive）、lint_flow.py HTML/JSON 静态门禁、stills_sheet.py 与 freezedetect 死停门禁。"
---

# IP 视频（母舞台护栏 × 双轨 HTML `frame(t)` 解放 × 声音锚定引擎）

本 Skill 是 IP 视频的**第 3 层编译与确定性渲染引擎**（通常由 `Neon (High)` 0K 子会话单向承接第 2 层 `Carbon` 导演已校对真实时间轴的 `brief.md`），**顺畅讲解、操作因果流与纯视觉踩点三模式通用**。现役架构为：**母舞台护栏 `keynote_stage.js`（统一现代品牌字体/色板令牌 `--sk-*`、底栏字幕、`avatar_rig.js` 透明说话手绘小人挂件与 `stills_sheet.py` 防碰撞机检） ＋ 黄金双轨镜头（① 真机光学摄影轨：`video-clip` / `crop-callout` 接入 `continuous_stage.js` 对数平滑相机、`build_video.py locate` 原生 Swift Vision OCR 与 `space: "media"` 贴图跟随红圈/高亮注释；② Agent 自由创意 HTML/SVG 画布轨：`kind: "custom", pageFile: "./shots/sXX.html"` 一等主力不限数量，原生支持 `ctx.wordAt("关键词")` 毫秒级声画绑定） ＋ `build_video.py prep --script` 本机 `mlx_whisper` 原文物理时间轴强制校对（绕开配音平台假时间戳，搭配 `lint_flow.py --words` 硬拦字中切镜） ＋ `sfx_mixer.py` Foley 动作绑定与说话期 `-6dB` 自动退让混音**。

## 风格包路由

| 风格 | 适用场景 | 必读风格包 | 核心视觉皮肤 |
| --- | --- | --- | --- |
| **极净纯色无框家族 × 双轨（真机光学轨 ＋ `ctx.mg` 动态图形画布轨，唯一现役入口）** | 硬核排障、工具实操、暗场极客演示与清爽苹果浅场（3:4 & 16:9 双画幅） | [styles/multi-skin.md](references/styles/multi-skin.md) 与 [shot-cheatsheet.md](references/shot-cheatsheet.md) | 开工先读 `video-projects/style-ledger.json` 与 `assets/skins/skins.json`（`craftTokens` 唯一真源：零渐变、零胶囊、零实线框、零碎备注） |

> 共用音画/OCR/小人/归档规范读 [references/production.md](references/production.md) ；144 动效选型与 CLI 抽用读 [references/motion-recipes.md](references/motion-recipes.md) 。**制片查拍型字段与参数只读唯一现役速查卡 [references/shot-cheatsheet.md](references/shot-cheatsheet.md) ，严禁在制片会话里逐文件读取 `scripts/pools/*.js` 源码浪费上下文。**

## 5 步标准主线

1. **前置体检 ＋ 策略卡与真实素材搜集**
   - **分级体检（缺件即停）**：开工前可先跑 `python3 <本Skill>/scripts/build_video.py doctor` 核对核心必选与按需可选模块状态（`render` 入口也会自动按本次启用项体检，绝不误卡无旁白/无小人出片）。
   - **读取策略卡与语感样本库（防切口、风控与 AI 腔跑偏）**：先用 `capture.py read-current` 读取全局通用包装与风控底线（`~/Obsidian/PersonalWiki/认知/哲科性/商业认知演进与个人业务分析框架.md` 的 `common-strategy` 区）以及对应项目现行策略交接卡（如 `~/Obsidian/PersonalWiki/方案/内容产品/AI内容IP定位-确定版.md` 的 `strategy-card` 区）；涉及画面文案或画外音时，同步读取 `~/Obsidian/PersonalWiki/规范/写作方法论.md`（真人语感样本库与语感指纹），并锁定**目标用户具体处境卡**（具体给谁看、此刻正卡在什么动作、最怕踩什么坑）。
   - **上下文硬隔离与跨期冷却账本（防照抄锚定）**：写 `cover.json`、`plan.json` 与 `shots/*.html` 前，**只准读取 `~/IP内容实操/video-projects/style-ledger.json`（核对上一期已冷却的 `archetype`、`skin`、`coverDomain`、`narrativeArc` 与装饰拍）和 [references/shot-cheatsheet.md](references/shot-cheatsheet.md)，严禁 `read_file` / `cat` 任何其他期视频工程（含 `_archive/`）下的 `brief.md`、`plan.json`、`cover.json`、`shots/*.html`**（仅用户显式点名复盘某期时例外）。
   - **真实素材优先搜集**：按选题大纲先去官网、GitHub、文档页及本机已有成片搜集高清界面图、演示视频/GIF 与实测画面（`assets/` 含 `.mp4` 原片时正片必排 `video-clip`，`action_flow/kinetic_visual` 真媒拍硬下限 `≥50%`，`narrative_voice` `≥35%`）。
   - **双画幅与三档声音模式（无画外音开箱即出，绝不默认强套朗读）**：默认 **`1080×1440`（3:4 竖屏）**，横屏教程切 **`1920×1080`（16:9 横屏）**；**无画外音模式**（纯视觉踩点 / 零人声操作流）开箱直出**纯材质动作拟音轨**（无需强找 BGM，可选传 `--bgm` 叠加配乐，不塞底栏字幕、自动关小人）；**仅当 `brief.md` 明确选用画外音时**按账号线路由（显式覆盖始终生效）：**长期个人 IP 线（西里Talk）**使用西里本人克隆音色（MiniMax `speech-2.8-turbo`，支持 `<#0.9#>` 停顿气口标签；单条视频首次整篇配音受脚本 `<10000` 字符上限约束、含超 1000 字长视频已获常驻豁免，免中途口头报价确认——仍须依次执行 `narration.mjs status` 确认 `ready: true`、再 `quote` 取哈希与金额、再带 `--quote-hash` / `--approved-max-rmb` 跑 `generate`，并保留底层安全确认条由用户点一次放行；批量多条配音无论并行/串行及同一条改稿第 2 次起收费重配仍须先报价获批），按画幅走唯一真源 `assets/voice-presets.json` 暖声档（`16:9` 用 `longform` B 档、`3:4` 用 `short` C 档）；**商业变现线（西里同学 / 教师课件类）**使用曼波讲故事音色（`~/Echo/scripts/colab/manbo_tts.py`，强制按句切短 `≤ 65 字/段` 或 `--auto-split` 防长段飘音，下载后核对相对基频诊断告警），混音固定走 `manbo` 透亮原味档（通过 `plan.voiceProfile: "manbo"`、`brief.md` frontmatter `voice_profile: manbo` 或 `--voice-profile manbo` 显式路由，禁止给曼波套男声暖声 EQ）。

2. **承接定稿导演分镜单 `brief.md`（不跳过分镜盲写 JSON、不硬套固定样板）**
   - 写 `plan.json` 前，优先读取第 2 层 `ip-video-storyboard` 定稿的 `video-projects/{选题}-{画幅}-{YYYYMMDD}/brief.md`（若用户直接跳入本 Skill 且尚无 `brief.md`，先按 [templates/production-brief.md](templates/production-brief.md) 锁定驱动模式与逐镜导演分镜表，不在分镜未定时盲写 JSON）：
     1. **自由开放分镜（解绑死样板）**：`templates/presets/` 下的 JSON **仅作底层语法与字段格式参考，严禁要求模型必选其一当镜头结构模板套用**；让内容与电影景别决定画面；
     2. **账号线与同舞台小人策略**：传入 `--brief ../brief.md --avatar auto` 时，**有旁白的「个人 IP / 西里Talk」默认自动开启同舞台小人**（约 55%–65% 陪伴出场，满屏精细演示拍与 `video-clip` 暂隐），**无旁白纯视觉模式与「商业变现线」均自动关闭小人**（防无音轨闭嘴死站与账号串味）；
     3. **本片绝对禁区与忠于分镜路由**：3:4 竖屏严禁把 16:9 横图缩成 `media-zoom + contain` 居中邮票，必须改用 `crop-callout`（`focusSteps` 多焦区连续推拉）或 `cover` 满宽展示；长镜内相邻动作及距拍尾静止间隔 `≤ 3.5s`；**严格按 `brief.md` 已锁定的拍型与 `video-clip(fit)` 落盘，禁止为躲时长静默把 `fit: "cover"` 降为 `"contain"` 或私换指定拍型**（确因实测音轨跨度需拆镜或换拍型时须显式核验并在汇报说明）；画面标题/subline 须为互补短锚点，禁止照抄画外音原句后靠 `hide_sub` 静音正片字幕。
   - **双轨分镜前置对齐（仅含画外音时）**：写分镜前先按 [references/production.md](references/production.md) §3.5 区分「页眉提炼轨（默认极速落稳）」与「人声同步轨（强绑 `lineTriggers`）」，并为镜内关键零件标注 `triggerWord` 传 `--words` 编排。

3. **按三级视觉素材落位 ＋ 五池 48 个拍型、自由 `pageFile` 画布与 `video-clip` 原片混排**
   - **① 真实一手素材与原生视频切片（首选）**：官网图/录屏、产品页、脱敏真机界面或 `demo-showcase` 教程剧场；横图走 `crop-callout`（支持 `focusRect` 单焦区或 `focusSteps: [{at, focusRect, calloutLabel}]` 多焦区平滑接力），竖图/方图走 `media-zoom` 或 `multi-media`；真实 `.mp4` 录屏或官网原片片段直走 **`kind: "video-clip"`**（支持 `"video": "../assets/demo.mp4#t=1.5,5.5"` 与 `"speed": 1.0`，零手工切文件、同舞台支持双层切页与手绘标注）；需划蓝选字或圈注时用 macOS 原生 Vision OCR 提取坐标。
   - **② 模块化 A/B/C/D/E 五池内置积木（共 48 个，以 `lint_flow.py` `BUILTIN_KINDS` 为唯一真源）＋ 独立单镜自由画布 `custom(pageFile)` ＋ 动态标注层**：从 `scripts/pools/` 五池按镜头意图选配：A 池 9 个开头、B 池 7 个发布会级无框章节重置、C 池 19 个正文（含 `video-clip` / `bento-showcase` / `cyber-dashboard` / `steps-split` / `metrics-matrix` / `annotate-doc` / `pitfall-compare` 等）、D 池 6 个干脆收尾、E 池 6 个拟物微交互插件及兼容 `seal`。现成拍型装不下的创意镜头，直接写 **`"kind": "custom", "pageFile": "./shots/s03.html"`**（按确定性 `frame(t, inner, beat, ctx)` 铁律编写独立 HTML/SVG/Canvas 单镜页，或调用 `templates/custom-snippets/` 3 个 SVG 隐喻道具与 144 动效库）；`build_video.py render --montage` 可选拼装 6–8 秒开场高能快剪预告（默认关闭）。非极简黑白皮肤可自由叠加 `annotations`（手绘圈选/荧光笔/箭头/印章，`mono-minimal` 需显式 `forceAnnotations: true`）与 `mascotBubble` 小人情绪气泡。
   - **③ 独立 3:4 视频封面**：统一走 `python3 <本Skill>/scripts/build_video.py cover --spec cover.json --out ./video/cover-3x4.png`，代码级锁定「纯色大字禁渐变、零底部字幕条、零手绘小人、零眉标、两行严格上短下长」；除 `poster-bleed` 底部压字海报外，大字统一稳在上半视觉安全区，两行连读必须是完整自然的中文短句（禁 `+`/`/` 硬拼词与中英文重复堆砌）。
   - **④ 6 种双层自然切页 ＋ 防抢跑**：`ribbon-slide`、`iris-open`、`mask-wipe`、`morph-carry`、`camera-pan`、`zoom-through`（限 1 次）相邻禁重；镜内微动效基于切页完成 65% 后的 `stageT` 阶梯展开。

4. **两步总控出样 ＋ 双闸门校验 ＋ 独立盲审（先 1 后 N）**
   - **Step A · 本机 `mlx_whisper` 原文强制物理校对（有旁白必跑，拦截配音平台假时间戳）**：
     `python3 <本Skill>/scripts/build_video.py prep --audio narration/narration.wav --script script.txt --out-dir ./video`
     （产出带 `alignmentSource: "local-mlx-whisper"` 签名的 `video/words.json`、`sentences.txt` 与 `cut_windows.json`；`render` 会强制拦截未经本机校对的平台原始词表，并自动透传 `--words` 给 `lint_flow.py` 硬拦任何切在字词中间的镜头；截图关键文字坐标统一调 `python3 <本Skill>/scripts/build_video.py locate --image <图> --query "目标词"` 提取即插即用 `focusRect` 与 `space: "media"` 注释框。）
   - **Step B · 全片联系表预检 ＋ 短样真机验货 ＋ 强制停等用户批准（同一份 `plan.json`）**：
     - 联系表先过双闸门：`python3 <本Skill>/scripts/build_video.py render --plan plan.json --out-dir ./video --audio narration.wav --brief ../brief.md --avatar auto --sheet-only`
     - `lint_flow.py`（静态闸门）自动拦住：未知拍型（硬阻断，禁退化 `seal`）、相邻撞切页、相邻撞拍型、相邻两拍近义文案复读（bigram 重合 ≥ 40%，章节引入拍后接正文放宽至 55%）、相邻两拍撞同一张图片、单拍型超上限、超长无多段推进静态拍（普通 `> 4.5s`、停顿拍 `> 2.5s`）、3:4 横图邮票、单屏超 3 组、字幕重合 ≥60%、跨片撞皮肤/撞开头；并对单图复用 > 2 次或真图占比 < 35% 发出警告；
     - `stills_sheet.py`（运行态闸门）基于 `window.__inspect(t)` 自动验真并签发：采样帧数、核验内容块数、小人现身帧数、0 越界 / 0 压字幕 / 0 压小人（含标注层与小人气泡；支持 `--range 2.0-5.5 --audio mix.wav` 或 `build_video.py render --sheet-range 2.0-5.5` 导出区间密集动作帧＋底部声波卡点对齐条）；短样/正片出片后由 `build_video.py` 自动跑 `ffmpeg freezedetect` 死停门禁（草稿 `n=0.002:d=5.0`、精渲 `n=0.001:d=5.0`，高于 4.5s 静态拍上限，专抓异常渲染卡死或超长无推进死镜）；
     - **打破「自己查自己」独立盲审与改拍必全页复检闭环**：联系表生成后，交付前调起干净只读 `research` 子代理（或独立审查会话），**喂入「选题目标 ＋ 联系表 `sheet-*.png` ＋ 分镜标题与素材摘要表 ＋ 6 项硬伤清单」**（不传创作辩护理由），专挑撞型、跨页语义复读、素材撞车、蚂蚁字、压小人、字幕重复、表单单调感，以及**标题/页眉拼词电报体与相邻镜头逻辑断层**；**凡有阻断级返修，修完必须用 `send_message` 将终版联系表发回原盲审子代理二审通过后再进入短样/精渲；盲审通过后若因审样反馈重排了拍数或更换了拍型，必须重新逐页（`p1..pN` 严禁跳页）全量读取核验最新联系表，必要时送盲审复核**。
     - **代码级审样闸门（唯一默认人工审样点，不可跳过）**：盲审通过后，出短样（常规全片 `>22s` 用 `--sample 20 --draft`，全片 `≤22s` 的快闪片动态取短于全片的秒数如 `floor(full_dur * 0.7)` 防触发全片门禁）并将「封面 ＋ 联系表 ＋ 短样 MP4」推送右侧预览栏，**必须停下来等待用户明确回复确认**；`build_video.py render` 全片精渲已加代码硬拦，**必须存在已生成样片并显式传入 `--approved-by-user` 才能解锁全片精渲**。
     - **两段式 0K 自动接力与目录边界**：选题、母本、原始高清素材（`imagegen/{YYYY-MM-DD}-{选题名}/assets/`）与 `brief.md` 在会话 1 落盘；工作台内默认由 `ip-video-storyboard` 通过 `handoff_cli.py subsession` 自动拉起 0K 干净子会话单向承接本 Skill（非工作台环境手工另开 0K 新会话），视频工程统一落在 `video-projects/{选题名}-{画幅}-{YYYYMMDD}/`。换配乐走 `build_video.py remux-audio` 1 秒无损换轨。

5. **交付冷热归档 ＋ 收尾复利沉淀**
   - 逐镜抽帧（含 `video/sheet-hd-quad.png` 2×2 高清四帧板）核验无压字、无穿帮并经用户 `--approved-by-user` 出完 `video/final.mp4` 后，将纯净发布文案统一写入 `video/发布文案.txt`（多平台需区分字数时拆为 `video/发布文案-视频号.txt`、`video/发布文案-小红书.txt` 等），执行 `python3 <本Skill>/scripts/build_video.py archive --project-dir <当前工程目录>`：自动校验发布文案零元标签并按同选题 `slug` 精确收敛导出至 **`~/Downloads/IP内容/{YYYY-MM-DD}-{选题slug}/视频/`**（SHA-256 核验）、排他锁更新 `style-ledger.json`、用 `/usr/bin/trash` 清掉派生中间层（在冷区保留唯一人声主干音与轻量复利底稿）并整目录移入 `video-projects/_archive/` 冷区。
   - **收尾复利沉淀**：本篇若新写了高质感、可复用的 `custom` 交互镜头或稳妥结构，交付后询问用户是否归档进 `templates/custom-snippets/`，把单次打磨滚成长期复利。

## 底线闸门

- **关键视觉节点绝对禁降级（命中即停汇报）**：凡影响画面视觉效果、动效活性与素材真实性的关键节点，**严禁静默降级或绕过**——模板/特效/动态图形原语/SVG 道具/标注层报错时禁止退回普通白底卡或 `seal`；`freezedetect`（5.0s 防卡死死停线）检出异常死停禁止调松阈值或靠全局画布硬放大蒙混放行；禁止未经用户审样确认偷加 `--approved-by-user` 跳过短样；缺高清图、横图裁糊或配图数量/内容不符分镜设定时禁止拿错图凑数；严禁偷懒默认选蓝皮肤；严禁以「校验 0 报错」掩盖表单感或小人违和。仅放行零像素损耗的底层工程容错（如多并发渲染卡死自动切 `--workers 1`、同音色配音网络重试，且交付报告须注明）。
- **极净纯色无框契约（由 `skins.json -> craftTokens` 唯一真源驱动代码硬拦）**：零 CSS 渐变（禁底雾与多色字渐变，全片只用干净纯色 `solidAccent`）、零药丸小胶囊、零实线外框与流程图实线连线、零 `01 / xxx` 眉标、零第三行解释性碎备注（自定义画布单屏 ≤ 38 词/字）；3:4 竖屏禁横图居中缩邮票。
- **三重门禁职责清晰**：`lint_flow.py` 签发静态结构、拍型合法性与素材比例回执；越界、压字幕、压小人与标注层碰撞认 `stills_sheet.py` 运行态实测回执；画面死停认 `ffmpeg freezedetect` 实测回执。
- **防字糊与禁 Base64**：可读细节 DOM 严禁 3D 倾斜与底叠 `<canvas>`，非激活拍严格 `display: none`；图片一律用本地路径，严禁 Base64 内联。
- **纯净发布文案 ＋ 通顺衔接铁律（代码硬拦截）**：`video/发布文案*.txt` 只保留打开即可全选粘贴的最终纯内容（有标题时第 1 行直接写定稿标题 → 空一行 → 正文 → 空一行 → `#话题`），**严禁出现** `候选标题`、`标题备选`、`备选 A/B`、`标题：`、`正文：`、`标签：`、`【XX平台发布文案】`、`===`/`---` 分隔线等任何元标签（`build_video.py archive` 代码硬拦，多平台差异文案拆文件不混拼；定稿交付回复同样只给唯一最终版）。标题、封面两行字、视频页眉、口播稿与发布正文必须出声念顺——禁 `+`/`&`/`/` 拼词电报体与短标题中英文重复堆砌，段间与相邻镜头须自然承接因果；讲完核心落点直接收束，**默认禁止硬塞「评论区说说 XXX / 评论区告诉我」类互动尾句**（仅用户明确要求时写）。
- **声音与来源诚实**：无画外音模式默认直出皮肤派生与动作拟音 SFX（可选传 `--bgm` 混配乐）；仅当启用画外音时按账号线路由（个人 IP 线用西里克隆音色 MiniMax `speech-2.8-turbo` + `short/longform` 暖声档；商业变现线用曼波讲故事 `manbo_tts.py` 短段 `≤65字` + `manbo` 透亮原味档；用户主动指定其他音色按指定执行），统一走 `sfx_mixer.py` 混入拟音 SFX（内置同类高频连发阶梯递减防机枪感；有画外音**默认纯人声＋拟音无 BGM**，仅显式传 `--bgm` 时混入配乐；特殊拟音走 `sfx_forge.py` 现场生成并在拍内写 `custom:<名>`，缺件硬阻断）；密钥与私人音色编号不入工程；真实截图、录屏与 AI 图分别标注，如实汇报已验与未验范围。
