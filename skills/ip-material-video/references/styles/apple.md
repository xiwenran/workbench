# 风格包：苹果经典风（apple · 历史兼容包）

本地 GIF 先抽取指定帧为 PNG 再放入舞台。需要保留动画的段落用 FFmpeg 按视频时间轴拼装。

本风格包仅用于**兼容历史 `apple-light` / `apple-dark` 旧工程**（新片请从 [styles/multi-skin.md](multi-skin.md) 与 `assets/skins/skins.json` 的 7 套推荐皮肤池选配；仅未声明 `skin` 的旧剧本沿用 `apple-light` 兜底）。底层由自有舞台引擎 `scripts/keynote_stage.js`、同舞台小人模块 `scripts/avatar_rig.js` 与 `144 动效库` 协同驱动；全部底层代码 100% 独立原创商用安全，音频、词级对齐与 10 类三级轻柔 SFX 沿用 [production.md](../production.md) 。

---

## 一、核心审美与 7 条视觉底线（高优先级）

1. **极净黑白高反差（本苹果风专用边界，不限制其他已注册皮肤）**：
   - 本风格包在 **极净冷白（`#F5F6F8` / `#FFFFFF` ＋ 锐利墨黑 `#0B0D12`）** 与 **纯粹曜石黑（`#07080B` ＋ 冷纯白 `#F8FAFC`）** 之间做 Apple Keynote 式高反差切换；
   - 本风格包内不铺大面积模糊发光团与米黄旧纸底图；颜色严格遵守 **≤3 层原则**（底面 ＋ 中性字 ＋ 1 个语义点缀色：默认苹果蓝 `#0071E3`，痛点/警示用克制红，完成/收益亮翡翠绿）。其他暖亮/电影/大众视觉皮肤见各自皮肤定义。
2. **零角标、零眉标、零顶部细条、禁重复小胶囊标签**：
   - 严禁顶部挂装饰细条或 `01 / xxx` 类章节眉标；卡片标题与正文已说透时直接留白，全片圆角小胶囊最多 1 镜（由 `lint_flow.py` 强制拦截）。
3. **零实线外框**：
   - 卡片、面板、对比栏与收官画面一律 `border: none`，纯靠无框排印、明暗面差与柔和弥散投影浮起层次。
4. **重点大字 / 大数字置顶，说明放正下方**：
   - 数据卡超大数字（`≥108px`）放最上方 C 位，指标名称与说明放正下方；主标上方不叠小字。
5. **真实一手素材主力 ＋ 根治 3:4 横图邮票病**：
   - **① 第一主力（60%–70%）**：官网产品页、GitHub 官方 Demo 视频/GIF/架构图与高清实拍图；**16:9 横截图/横向流程图在 3:4 竖屏下禁止用 `media-zoom + contain` 缩成居中邮票**，必须改用 `crop-callout`（`focusRect` 局部聚焦裁剪撑满 ＋ 高亮框）或 `cover` 满宽展示；
   - **② 第二辅助（20%–30%）**：用户清晰真机图配 Vision OCR 聚焦，或局部极简动态 UI 重建；
   - **③ 第三节奏（10%–20%）**：无框大字、左对齐非对称锚点、逐项点亮清单、实景对照与数据跳步。
6. **可读 DOM 防字糊边界**：
   - 需读清小字的 DOM 界面严禁 `rotateX`/`rotateY` 3D 倾斜与底叠 `<canvas>`，非激活拍严格 `display: none`。
7. **字体、双画幅字号、小人避让与禁 Base64**：
   - 中文 `PingFang SC` 无衬线，等宽数字/代码 `SF Mono / Menlo`；3:4（`1080×1440`）大数字 `≥108px`、主标 `≥52px`、卡片标题 `≥32px`、正文 `≥24px`；
   - 3:4 竖屏开启同舞台小人时，有小人出场的拍自动触发底部让位，并由 `stills_sheet.py` 运行态强制校验 **0 越界 / 0 压字幕 / 0 压小人**；
   - 图片一律走本地路径引用，严禁 Base64 内联。

---

## 二、动工前先锁「视觉母题」与「真样板锚点」（消灭均值填空）

写 `plan.json` 前，不要从空白 JSON 盲写，按两步锁定锚点：

1. **选定 1 个贯穿全片的视觉母题（3 选 1）**：
   - **句内活组件贯穿**：开关/标签嵌进中文句子，口播转折瞬间拨动切换，引出后续真图聚焦；
   - **真图大比例聚焦推拉**：极净白场真机图通过 `crop-callout` 推近核心细节，再切入暗场对比反转；
   - **单组件因果连跳**：围绕一个核心界面/痛点按「旧痛点 × → 拆步骤点亮 → 新结果 ✓ → 收官」连续推进。
2. **从 `templates/presets/` 克隆最贴题的真样板起步**：
   - `preset-pitfall-compare.json`：适合**西里Talk 避坑拆解型**（痛点对照 ＋ `crop-callout` ＋ `before-after` ＋ 同舞台小人节点陪伴）；
   - `preset-tool-demo.json`：适合**商业变现 / 工具实操型**（官网与真机聚焦 ＋ `ui-press` ＋ `multi-media` ＋ 账号隔离关小人）；
   - `preset-opinion-ip.json`：适合**个人 IP 观点方法型**（`left-anchor` 左对齐非对称 ＋ `spotlight-list` 逐条点亮 ＋ `metric-tick` ＋ 高频小人陪伴）。

---

## 三、双层瞬时交接：6 种自然切页 ＋ 镜内逐层渐进

切拍窗口（`0.48–0.54s`）内同时渲染上一拍（底层）与下一拍（顶层）实现真实无缝叠合，全片在 6 种自然切页间轮换，**相邻两拍严禁重复**：

- `ribbon-slide`（弹性横轨滑切）
- `iris-open`（中心光圈揭幕，最适合白↔黑明暗反转）
- `mask-wipe`（锐利硬边推幕 ＋ 文字出线）
- `morph-carry`（实体容器原地弹簧变形）
- `camera-pan`（同画布连续移镜）
- `zoom-through`（高潮大跨度穿镜，**全片限用 1 次**）

> **防抢跑与防久停铁律**：镜内微动效一律在切页完成约 65% 后才开始计演出时间（`stageT`），杜绝切进来只剩静帧；同时单拍 `> 6.5s` 必须配多段推进（`crop-callout` 配 ≥2 段 `focusSteps`，或 `left-anchor`/`flow-relay`/`spotlight-list` 配 ≥2 条口播 `at` 卡点），纯静态长拍由 `lint_flow.py` 直接拦截。结尾讲完落点干脆收束，默认禁止硬塞「评论区说说 XXX」互动尾句（仅用户明确要求时写）。

---

## 四、防版式单一：12 种无框拍型 ＋ 144 动效库直插

1. **12 种内置无框拍型（`lint_flow.py` 强制相邻禁重，且单一内置拍型全片不超 `max(2, ceil(拍数/4))` 次）**：
   - **交互与观点（4 种）**：
     - `inline-switch`（句内真实拨动开关，切换瞬间旧词划暗、新词亮起）
     - `left-anchor`（左对齐非对称大锚点 ＋ 最多 3 条左对齐要点，支持为每条填 `at` 秒数卡口播逐条激活）
     - `spotlight-list`（3–5 条精简清单同屏逐条点亮，支持为每条填 `at` 秒数精准跟随口播切换高亮、其余退暗，配右侧短芯片）
     - `ui-press`（光标移入按压蓄色局部组件特写 ＋ 结果展开）
   - **真图与界面聚焦（3 种）**：
     - `crop-callout`（**横图首选**：16:9 截图/流程图横向撑满裁切 ＋ `focusRect` 单焦区或 `focusSteps: [{at, focusRect, calloutLabel}]` 多焦区平滑接力，彻底告别居中缩邮票与长停死镜）
     - `media-zoom`（竖图/方图高清无框大投影 ＋ 推近聚焦；单拍 `> 4.5s` 自动拉满全拍持续微推，单拍 `> 6.5s` 须拆镜或改多焦区接力）
     - `multi-media`（2–3 张高清真图错位扇形立体展开 ＋ 主屏聚焦）
   - **对比、步骤、数据与收官（5 种）**：
     - `before-after`（真实「旧写法/旧做法 × → 新写法/新做法 ✓」紧凑红绿实景对照）
     - `split-compare`（无框高反差双栏/上下理念对比，先旧后新＋扫光）
     - `flow-relay`（无框三步因果接力，限 ≤3 步，支持为每步填 `at` 秒数卡口播点亮）
     - `metric-tick`（超大数字置顶 ＋ 86%→100% 阶梯跳步 ＋ 说明在下方，限 ≤2 卡）
     - `media-hero`（满幅电影级实景大图 ＋ 无框大字收官）
2. **`custom` 自由扩展槽位 ＋ 144 动画图库按需抽用**：
   - 涉及特殊交互（如 `#087 前后对比滑块`、`#143 爆炸图`、`#144 多屏分屏`、`#006 打字机+#069 骨架屏`、`#080 荧光笔高亮`）时，运行：
     `node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" search / get / kit`
     按编号抽用源码，在剧本中写 `kind: "custom"`（连续 `custom` 须填不同 `layoutTag`）挂入定制 HTML 并通过 `window.__CUSTOM_BEATS__[id]` 驱动，100% 共享外层 6 种丝滑切页、同舞台小人与极速渲染。

---

## 五、字幕皮肤与两步极速总控

- **字幕皮肤**：有旁白时 3:4 放 `bottom: 84px`（16:9 `bottom: 88px`），主体下沿留白 `≥180px`；6–12 字单行语义短句，深透毛玻璃圆角胶囊白字，画面重合 ≥ 60% 自动隐藏（`hide_sub: true`）；无旁白时 `subtitles` 留空自动回收留白区。
- **两步极速总控（唯一默认入口）**：
  1. 词级对齐：`python3 <本Skill>/scripts/build_video.py prep --audio narration.mp3 --out-dir ./video`
  2. 预检与渲染：`python3 <本Skill>/scripts/build_video.py render --plan plan.json --out-dir ./video --audio narration.wav --brief ../brief.md --avatar auto [--sheet-only | --sample 28 --draft]`
  3. 1 秒无损换配乐：`python3 <本Skill>/scripts/build_video.py remux-audio --video final.mp4 --voice narration.wav --events sfx-events-final.json --bgm new_bgm.wav --out final-v2.mp4`
