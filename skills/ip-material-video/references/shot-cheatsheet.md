# IP 视频现役拍型与视觉参数一页速查卡（唯一现役入口）

> **铁律**：制片编写 `plan.json` 与 `cover.json` 时**只查阅本页速查卡与 `video-projects/style-ledger.json`（看跨期冷却禁令）**，严禁逐文件读取 `scripts/pools/*.js` 源码，**更严禁读取任何历史工程（含 `_archive/`）的 `plan.json / cover.json / brief.md / shots/*.html` 当范例照抄**。

---

## 一、统一现代品牌视觉家族（同家族浅/暗双场 ＋ 3 款现代实机封面，跨期免硬阻断）

- **主力品牌家族 1 · `dark-tech`（暗场聚光极客流 · 首选排障/终端/实机原片演示）**：`obsidian-amber`（黑曜琥珀 + 径向主聚光 + 辉光字 + 默认 `cinema` 无框字幕）、`cyber-bento`（深板岩青绿点阵）。
- **主力品牌家族 2 · `bento-soft`（现代苹果清爽浅场 · 首选日常工具/苹果生态/工作流拆解，长片可与暗场跨章节反色交替呼吸）**：`bright-blue`、`mono-minimal`、`warm-cream`、`alert-red`（避坑警示）。
- **按需冷备皮肤（默认不推荐，防跨画风跳戏）**：`blueprint-ink`、`coral-pop`、`soft-violet`、`paper-brutalist`（宋刻旧报纸，仅特殊专题点名使用）。
- **3:4 独立封面（锁死抖音美好体 `DouyinSansBold.ttf`，主力推荐同家族 3 款现代实机版式，跨期不硬阻断）**：
  - 主力 3 款：`shot-stamp`（满宽真机截图＋纯色圈注焦点）、`split-poster`（上纯色大字＋下真机大图跨线咬合）、`metric-shot`（实测大数字＋饱满真机截屏）；
  - 兼容保留：`poster-bleed`、`typo-giant`、`phone-float`、`compare-bento`、`bento-grid`。

| `gradientPreset` | 中文名 | 色标（源自 `04_font_color_grid.png`） | 适合题材 |
| --- | --- | --- | --- |
| `high-energy` | 高能猛进 | `#F06620 → #EEB355 → #164BC5 → #7BAED1` | 效率实测、算力对比、工具提效 |
| `vivid-chroma` | 神通妙彩 | `#A07AC7 → #8580C7 → #7189BC → #659955` | AI 拆解、提示词与创意工作流 |
| `focus-me` | 都来看我 | `#398FFE → #7F50F3 → #E6529F → #F66941` | 黑白撞色发布会、核心大结论 |
| `hey-siri` | 嘿 Siri | `#FD9F59 → #F487A3 → #C488C8 → #81C4FD` | 轻工具实战、亲和叙事、生活化避坑 |
| `beauty-shot` | 美美写照 | `#8846AA → #B93886` | 审美对比、内容质感升级 |
| `cool-breeze` | 超拉风 | `#024F97 → #1D6EB6` | 极简科技蓝单点（避免连片使用） |
| `ultra-thin` | 极致轻薄 | `#4E5D68 → #647582 → #929FAB` | 克制金属灰、极简复盘 |

---

## 二、全局质感开关、动态标注与 SVG 隐喻道具（开工卡必勾选）

- **纸艺柔影**：`"cardElevation": "paper"`（顶层或单拍，现已全池生效，替代扁平白卡片）。
- **字幕三态**：`"subtitleStyle": "classic" | "soft" | "cinema"`（`cinema` 为无框高反差描边电影字幕，适配满屏出血真机片）。
- **满屏零相框破框出血 + 四态标题重心 + 真机 ECU 连续推镜**：
  - `video-clip` 与 `crop-callout` 支持 `"bleed": true`（横向 `1080px` 满宽零白框出血 + 下三分之一光学暗雾托字 + 自动暂隐小人，且 `video-clip` 自动提至 `1920px` 高清抽帧）；
  - `video-clip / crop-callout / hero-stage / spotlight-focus` 支持 `"titleDock": "top" | "bottom" | "overlay-bottom" | "none"`（**门禁硬拦连续 ≥4 拍焊死顶左标题**）；
  - `video-clip` 原生支持 `"focusRect": {"x":0.08,"y":0.55,"w":0.42,"h":0.35}, "zoomTo": 1.9` 或 `"camera": [{"at":0,"x":0.5,"y":0.5,"zoom":1},{"at":1.2,"x":0.26,"y":0.76,"zoom":2.1}]` 平滑 ECU 大特写推镜（**≥10 拍正式片强制含 ≥2 拍 CU/ECU 特写、≥2 拍明暗/破框洗盘、≥1 拍 `custom` 或 `bleed:true` 高潮视觉锤**）。
- **Agent 自由 HTML/SVG `frame(t)` 画布（`kind: "custom", pageFile: "./shots/sXX.html"` 一等主力，不限数量）＋ 无框空间舞台 `fullStage: true` ＋ 安全航拍原语 `ctx.focusWorld` ＋ `ctx.wordAt` 词级直绑**：
  - 加 `"fullStage": true` 即解锁 `1080×1440` / `1920×1080` 全画幅零外框舞台（保留右下透明说话小人，前景核心元素标 `data-safe-check="1"` 自动受安全区与防撞小人机检保护，背景氛围光晕标 `data-bg-layer="1"`）；
  - 无限画布连续航拍统一调 `ctx.focusWorld(worldEl, [{ at: 0, node: "n0" }, { word: "关键词", nodes: ["n1", "n2"], fit: 0.88 }])`：底层数学自动将聚焦节点居中于扣除字幕与说话小人后的黄金安全视窗、锁死字号缩放区间、执行五阶对数平滑航拍并自动挂载 `data-active-focus="1"` 接受运行态越界/碰撞硬闸门校验；
  - `video-clip` 支持 `"cinemaStage": true`（同源高斯虚化动态环境底 ＋ `1px` 玻璃高光无框立体悬浮实机层 ＋ 半透明毛玻璃导览浮签，消隐呆板大页眉且零边缘残字）。
  ```html
  <style>.my-box{background:var(--sk-surface);color:var(--sk-ink);border-radius:24px;box-shadow:var(--sk-shadow);}</style>
  <div class="my-box"><h2 style="font-family:var(--sk-title-font);color:var(--sk-accent)">确定性动态画布</h2></div>
  <script>
  function frame(t, inner, beat, ctx) {
    // 直接按本机 mlx_whisper 校对出的关键词真实开口毫秒触发动画！
    const p = ctx.swiftSpring(Math.max(0, t - ctx.wordAt('核心关键词', 0.4)), 0.45, 0.12);
    inner.firstElementChild.style.transform = `scale(${0.90 + 0.10 * p})`;
  }
  </script>
  ```
- **电影自然切换（70%–80% 主力，0 切页风声，免连用限制）**：`"transition": "cut"`（0s 顺气口瞬切）｜`"transition": "dissolve"`（0.20s 柔和微叠化）｜`"transition": "camera-pan"`；章节点缀保留 `morph-carry` / `mask-wipe` / `ribbon-slide` / `iris-open` / `zoom-through(限1次)`。
- **贴图跟随动态标注（`space: "media"` 随相机对数推拉同步移动）＋ 原生 Vision OCR 找坐标**：
  - 先跑 `python3 scripts/build_video.py locate --image <截图> --query "目标词"` 直接获取 `focusRect`（`0..1`）与 `annotationCircle / annotationHighlight`（`space: "media"`, `0..100`）；
  - `{"type": "circle" | "highlight" | "arrow" | "stamp" | "callout", "space": "media", "at": 0.6, "until": 3.2, "x": 52, "y": 42, "w": 30, "h": 12}`（相机在 `crop-callout / video-clip` 中推拉时，红圈与高亮严丝合缝钉在底图文字上同步放大移动，移出视框自动消隐）。
- **无框透明小人情绪气泡**：单拍配 `"mascotBubble": "重点在这！", "mascotBubbleAt": 0.45`（无框融合、零白方盒，仅说话时脚底轻亮微光）。
- **3 个皮肤自适应 SVG 隐喻道具 ＋ OpenFilm 式独立单镜确定性画布（`kind: "custom"`）**：
  - 独立单镜自由画布：`"kind": "custom", "pageFile": "./shots/s03-orbit.html", "layoutTag": "s03-orbit"`（HTML 内写 `<style>`、`<body>` 与 `<script>function frame(t, inner, beat, ctx) { ... }</script>`，**画面必须只依赖时间 `t`**，静态门禁自动拦截 `Math.random` / `Date.now` / `setInterval`）
  - `"snippet": "snippet-retro-crash"`（复古弹窗第 3 天报错，适合踩坑/闲置扣费/口径失控，配 `props: {titleLine1, titleLine2, dayTarget, windowTitle, errorTitle, errorDesc, buttonText, footerText}`）
  - `"snippet": "snippet-badge-peel"`（工牌撕便利贴，适合揭穿误区露出真实能力）
  - `"snippet": "snippet-stack-compare"`（单页 vs 堆叠高塔，适合零散拼凑 vs 唯一真源对照）

---

## 三、五池内置双画幅积木速查（共 48 个，含兼容 `seal`，以 `lint_flow.py` 为准｜时长红线：静态拍 ≤4.5s｜停顿拍 ≤2.5s｜交互/多段拍 ≤6.5s｜多焦区/视频切片 ≤10s）

### A 池 · 开场钩子（9）
- `soundwave-opener` ⭐破格无卡开场：`titleLines`, `highlight`, `subline`, `darkStage`(默认 true), `metrics:[{value,label}]`（26–34 根实时律动多色声场光柱＋滚数，支持 ≤6.5s）
- `spotlight-focus` ⭐支持圆形放大镜：`titleLines`, `highlight`, `image`, `stamp`, `focusCard:{title,desc}`, `lens:{x,y,size,zoom,dx,dy}`（移动圆形放大镜特写）或 `circle:{x,y,w,h}`
- `prop-pain-card`：`titleLines`, `highlight`, `prop:{topLeft,topRight,formula,errorValue,pills:[{label,value}],alert,button}`, `actionText`
- `hero-stage`：`titleLines`, `highlight`, `subline`, `image`, `metrics:[{value,label}]`
- `phone-float-hero`：`titleLines`, `highlight`, `image`, `leftCards:[{title,desc,filled}]`, `rightTag`（自动绘出左右弯曲指向箭头）
- `big-stat-hook`：`titleLines`, `highlight`, `metrics:[{value,label}]`（自动数字滚动）, `image`
- `watermark-opener`：`titleLines`, `highlight`, `subline`, `watermark`, `cards:[{value,title,desc}]`
- `dual-shot-hook`：`titleLines`, `highlight`, `left:{label,image}`, `right:{label,image}`
- `inline-switch`（兼容保留，禁跨片连撞）：`prefix`, `beforeWord`, `afterWord`, `flipAt`

### B 池 · 章节重置（7，停顿类严控 ≤2.5s）
- `band-contrast` ⭐破格满幅黑白交替条带：`bands:[{text,sub,dark,gradient,highlight}]`（或 `topText`/`midText`/`bottomText`）
- `keynote-pause`（≤2.5s）：`titleLines`, `highlight`, `subline`, `stepIndex`, `totalSteps`
- `divider-verdict`（≤2.5s）：`topText`, `bottomText`, `highlight`
- `keyword-zoom`（≤2.5s）：`keyword`, `subline`
- `chapter-num-left`：`num`, `titleLines`, `highlight`, `subline`
- `question-flip`：`question`, `answer`, `flipAt`
- `contrast-beat`：`titleLines`, `highlight`, `subline`（深浅反差瞬切）

### C 池 · 正文拆解（19）
- `video-clip` ⭐原片 `#t=in,out` 零重编混排：`video`（如 `"../assets/demo.mp4#t=1.2,5.2"`，或显式 `clipIn`/`clipOut`）, `speed`(默认 1.0), `fit`(`"cover"`/`"contain"`), `windowTitle`, `titleLines`, `highlight`, `subline`（同舞台原生叠合双层切页与 `annotations` 手绘圈注）
- `bento-showcase` ⭐暗黑撞色破框 Bento：`titleLines`, `highlight`, `darkHero`(浅底默认 true), `bleedImage`(破框叠影), `hero:{title,desc,highlights,image}`, `cards:[{label,value,desc,filled}]`
- `metrics-matrix`：`titleLines`, `highlight`, `hero:{label,value,desc}`（自动滚数）, `cards:[{label,value,desc}]`
- `cyber-dashboard`：`titleLines`, `highlight`, `mainLabel`, `mainValue`（自动滚数）, `bars:[...]`, `progress:{label,value,ratio}`, `heatmap:{label,badge,cells}`
- `steps-split`（多段 `at` 可至 6.5s）：`titleLines`, `highlight`, `steps:[{title,desc,image,at}]`
- `cards-rail`（多段 `at` 可至 6.5s）：`titleLines`, `highlight`, `cards:[{tag,title,desc,image,at}]`
- `annotate-doc`：`titleLines`, `highlight`, `doc:{headerLeft,headerRight,text,highlights,circleWord}`, `stamp`, `callout`
- `pitfall-compare`：`titleLines`, `highlight`, `badStamp`, `before:{label,desc}`, `after:{label,desc}`, `stats:[{label,value}]`
- 向下兼容 11 拍（均已接入渐变 `highlight`）：`crop-callout`（`image`, `focusSteps:[{at,focusRect,calloutLabel}]`, `title`, `highlight`）、`media-zoom`（≤6.5s 自动慢推）、`multi-media`、`split-compare`、`metric-tick`、`ui-press`、`flow-relay`（`steps[].at`）、`media-hero`、`left-anchor`（`points[].at`）、`spotlight-list`（`items[].at`）、`before-after`

### D 池 · 收尾定音（6）
- `checklist-close`：`titleLines`, `highlight`, `stamp`, `items:[{title,desc}]`, `takeaway`, `takeawayTag`
- `verdict-stamp`：`titleLines`, `highlight`, `bigValue`, `quote`, `stamp`
- `outcome-gallery`：`titleLines`, `highlight`, `shots:[{image,label}]`（图文数须严格对齐分镜文案）
- `gain-summary`：`titleLines`, `highlight`, `gains:[{label,before,after}]`
- `cheatsheet-card`：`titleLines`, `highlight`, `rows:[{key,val}]`
- `minimal-signoff`：`titleLines`, `highlight`, `subline`

### E 池 · 拟物微交互插件（6，支持 ≤6.5s）
- `terminal-command`：`titleLines`, `highlight`, `windowTitle`, `cwd`, `command`, `typeStart`, `typeDur`, `outputs:[{text,badge,accent}]`, `statusLeft`, `statusRight`, `takeaway`
- `code-debug-card`：`titleLines`, `highlight`, `filename`, `statusBadge`, `lines:[{code,highlight,error,note}]`, `fix:{label,desc,badge}`
- `social-proof-counter`：`titleLines`, `highlight`, `post:{author,handle,badge,body,quote}`, `counters:[{icon,value,label}]`
- `notebook-shield`：`titleLines`, `highlight`, `pageLabel`, `sheetTitle`, `items:[{text,sub}]`, `shield:{title,desc,badge}`
- `phone-switches`：`titleLines`, `highlight`, `switches:[{label,desc,on}]`（≤3 组）, `notification:{title,body}`
- `curve-thermostat`：`titleLines`, `highlight`, `fromVal`, `toVal`, `unit`, `points:[...]`

---

## 四、文字动力学、2D 入场与词级卡点（规范见 `production.md` §3.5）

- **轨道 1 · 页眉提炼轨**（默认 `titleAnim: "mask-rise"`，≤0.24s 极速落稳、无词表不自嗨微弹）：可选 `highlightTrigger: { triggerWord, triggerOffset }` 在真实人声帧对 `.ks-t-hi` 扫色轻弹；`titleAnim: "none"` 豁免
- **轨道 2 · 人声同步轨**（`chunk-pop`｜`type-cursor`｜`slam-scale`）：有画外音拍**强制配等长同文 `lineTriggers: [...]`**（按 `words.json` 真实语速走 `local` 轴，缺或不同文门禁硬阻断；无画外音片可设 `allowUnsyncedTitle: true`）
- **纯 2D 元素入场**（拍级或子项 `enterAnim`，严禁 3D 倾斜，唯一默认耗时 `0.26s`）：`spring-pop`｜`mask-unveil`（卡片默认自顶向下）｜`stamp-slam`（2D 盖章砸落）｜`stroke-grow`（默认 `0.28s`）
- **词级人声卡点**（子项 `triggerWord` + 默认 `triggerOffset: -0.06` 抢先 2 帧走 `local` 轴绕开 `stageDelay`）：`build_video.py render --words <words.json>`（兼容 MiniMax 扁平数组与 mlx_whisper 嵌套格式，缺文件或缺词失败即停）
- **4 连帧起演与区间声波卡点核验**：`stills_sheet.py ... --motion-probe b01a,b01b`（或 `all`）；卡点与连续动作核验用 `stills_sheet.py ... --range 2.0-5.5 --audio mix.wav`（或 `build_video.py render --sheet-only --sheet-range 2.0-5.5 --bgm ...`），在联系表底部直出真实声波包络与抽帧对齐游标线

---

## 五、三重门禁 ＋ 审样闸门速查（命中即停，严禁静默降级）

1. **静态门禁**：`lint_flow.py`（未知 `kind` 与非法 `titleAnim`/`enterAnim` 硬报错、普通静态拍 ≤4.5s、停顿拍 ≤2.5s、相邻拍近义文案复读 ≥40% 与相邻撞图硬拦截、单图复用 >2 次与真图占比 <35% 警告、跨片防连撞 `bright-blue`、字幕查重）。
2. **运行态门禁**：`stills_sheet.py`（含 `.ks-anno-layer`、`mascotBubble`、五池最小字号 17px、3:4 小人真实底边线、0 碰撞，支持 `--motion-probe`）。
3. **死停门禁**：`build_video.py render` 自动执行 `ffmpeg freezedetect`（草稿 `n=0.002:d=5.0`，精渲 `n=0.001:d=5.0`，默认关闭全局画布持续放大，专抓异常渲染卡死或超长无推进死镜），检出异常死停自动返回非零阻断。
4. **审样硬闸门**：`build_video.py render` 全片精渲默认强制拦截，必须先出 `--sheet-only` / `--sample 20 --draft` 推送用户预览并获确认，再加 `--approved-by-user` 解锁全片精渲。
