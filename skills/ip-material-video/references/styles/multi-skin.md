# 3 大视觉母型（10 套皮肤）× 8 版式封面 × 五池双画幅积木规范

> **唯一皮肤真相源**：[assets/skins/skins.json](../../assets/skins/skins.json)（修改后必须运行 `python3 scripts/sync_skins.py` 自动派生 `scripts/skins.js` 并通过 WCAG `10.0 / 5.5 / 4.2` 三级对比度门禁；`build_video.py doctor` 内置 `--check` 零漂移校验）。

## 一、3 大骨架级视觉母型（10 套现役皮肤，跨期由 `style-ledger.json` 强制轮换）

1. **`dark-tech`（暗场聚光极客母型 · 2 套）**：`obsidian-amber`（黑曜琥珀 + 细网格 + 径向聚光灯 + `neon-glow` 辉光字 + 默认 `cinema` 无框字幕）、`cyber-bento`（深板岩青绿点阵）。首选终端排障、性能压测与真机原片演示。
2. **`editorial-sharp`（硬核图纸/报刊社论母型 · 2 套，禁用苹果彩虹渐变）**：`blueprint-ink`（工程蓝图十字网格 + `6-8px` 微圆角 + `1.5px` 墨线框 + 硬偏移实影 + `solid-tape` 实心反白贴条）、`paper-brutalist`（报刊暖灰纸 + `Songti SC` 宋刻重黑 + `2px` 粗黑框 + `6px` 硬实影 + 朱砂印红）。单拍设 `"theme": "dark"` 洗盘时通过同母型 `invertSkin` 保持硬框与实心贴条，零跨风格串味。
3. **`bento-soft`（苹果柔光圆角母型 · 6 套浅色，隔期冷却禁连发）**：`warm-cream`、`mono-minimal`、`coral-pop`、`soft-violet`、`alert-red`、`bright-blue`（内置 1px 光学细边柔影防糊底，配 7 行苹果多色渐变重点词）。

**7 行苹果原厂多色渐变预设（源自 `04_font_color_grid.png`）：**
- `high-energy`（高能猛进）：`#F06620 → #EEB355 → #164BC5 → #7BAED1`
- `vivid-chroma`（神通妙彩）：`#A07AC7 → #8580C7 → #7189BC → #659955`
- `cool-breeze`（超拉风）：`#024F97 → #1D6EB6`
- `ultra-thin`（极致轻薄）：`#4E5D68 → #647582 → #929FAB`
- `hey-siri`（嘿 Siri）：`#FD9F59 → #F487A3 → #C488C8 → #81C4FD`
- `beauty-shot`（美美写照）：`#8846AA → #B93886`
- `focus-me`（都来看我）：`#398FFE → #7F50F3 → #E6529F → #F66941`

## 二、封面 vs 视频开头/正片硬隔离

| 维度 | 3:4 独立视频封面（`build_video.py cover`） | 视频开头与正片（3:4 & 16:9） |
| --- | --- | --- |
| 强调字工艺 | **仅用纯色 `solidAccent`**，代码级禁渐变 | **使用 7 行苹果多色渐变 `gradientPreset` / `videoGradient`** |
| 底部字幕条 | **彻底禁止**（含底部黑胶囊伪字幕） | 保留标准底部字幕安全区与字幕条 |
| 标注与小人 | 脱离旧手绘小人；最多 1 处克制锚点 | 自由叠加 `annotations.js` 与无框透明小人 + `mascotBubble` |

## 三、4 条高颜值构图铁律（全池通用）

1. **零眉标 + 物理上短下长**：主标题上方严禁叠眉标；短标题一行装得下不硬拆，拆两行必须第一行视觉宽严格短于第二行，杜绝孤字。
2. **严禁大圆角弯弧 `border-left`**：卡片一律走纯净微灰悬浮 + 弥散阴影；需要左侧强调时统一用笔直内嵌短圆角色条（`renderBarPill`）。
3. **严禁下半幅/中段死白空洞**：3:4 与 16:9 主体撑满核心黄金区（`68%–82%`），对比卡与清单卡自然配底部双指标或结论条稳住重心。
4. **开头与章节禁堆干瘪小正文**：A 池开头优先痛点道具卡、真机聚光灯聚焦、居中实机浮标或单主体首屏；B 池章节走 Apple 发布会单句大字定音（绝不堆 3–4 段散文）。

## 四、A/B/C/D/E 五池双画幅积木速查（共 47 个内置拍型，以 `lint_flow.py` `BUILTIN_KINDS` 为唯一真源，自由组合绝不绑定）

- **A 池 · 开场钩子（9）**：`soundwave-opener`（炭黑动态声场）、`prop-pain-card`（痛点道具卡）、`spotlight-focus`（真机聚光灯）、`hero-stage`（官网单主体首屏）、`phone-float-hero`（居中实机浮标）、`big-stat-hook`（大数证据）、`watermark-opener`（安全右侧竖排水印）、`dual-shot-hook`（双图对比冲击）、`inline-switch`（兼容保留，禁跨片连撞）。
- **B 池 · 章节重置（7）**：`band-contrast`（黑白交替条带）、`keynote-pause`（发布会单句大字 + 进度点）、`chapter-num-left`（大序号左置）、`keyword-zoom`（关键词渐变放大）、`divider-verdict`（色条分界翻转）、`question-flip`（反问翻出答案）、`contrast-beat`（明暗反差切章）。
- **C 池 · 正文拆解（18）**：`bento-showcase`（Bento 便当宫格）、`cyber-dashboard`（轻赛博仪表盘）、`steps-split`（官网左选右切）、`metrics-matrix`（官网数据矩阵）、`annotate-doc`（文档批注拆解）、`cards-rail`（横向重点卡推进）、`pitfall-compare`（踩坑 vs 实操 + 收益卡），以及向下兼容的 11 个原内置正文拍型（`crop-callout` / `media-zoom` / `multi-media` / `split-compare` / `metric-tick` / `ui-press` / `flow-relay` / `media-hero` / `left-anchor` / `spotlight-list` / `before-after`）。
- **D 池 · 收尾定音（6）**：`checklist-close`（清单 + 落点条）、`verdict-stamp`（金句数字盖章）、`outcome-gallery`（成品总览 Bento）、`gain-summary`（收益终局对照）、`cheatsheet-card`（一页速查卡）、`minimal-signoff`（极净落版）。
- **E 池 · 拟物微交互加法插件（6，`scripts/pools/pool_e_interactive.js`）**：全部严格继承 7 套皮肤 3 色与抖音美好体 / 苹果同色系渐变字，支持 3:4 & 16:9 双画幅与小人自动避让：
  - `social-proof-counter`（A 池风格 · 热帖实证 + 滚数 + 图标微弹）
  - `terminal-command`（C 池 · `zsh` 逐字敲命令 + 真实回显）
  - `code-debug-card`（C 池 · 代码逐行打字 + 直条高亮报错行 + 修正结论）
  - `notebook-shield`（C/D 池 · 翻页手写清单 + 勾选绘制 + 可选磨砂护盾）
  - `phone-switches`（C 池 · 时间快进 + 开关拨动 + 锁屏通知）
  - `curve-thermostat`（C/D 池 · 温控旋钮拨动 + SVG 动态折线联动）

## 五、可选质感开关、SVG 隐喻道具与开场快剪（全部默认关、不改现役默认风格）

- **可选纸艺柔影（`cardElevation: "paper"`）**：可在顶层 `plan.json` 或单拍声明，赋予卡片轻纸艺多层柔影与微边；未声明时完全保持现有 7 套皮肤（含 `warm-cream`）默认样式不变。
- **可选轻字幕（`subtitleStyle: "classic" | "soft"`）**：默认 `"classic"` 沿用原高反差字幕胶囊；显式设 `"soft"` 时切换为适配当前明/暗皮肤的轻灰半透明毛玻璃胶囊。
- **`morph-carry` 上推让位**：`transitionOpts: { "pushUp": true }`（或指定 `yieldY` 像素）可让旧拍温和上推退场、新拍自下托起接力；不传参数时保持原原地变形效果。
- **3 个皮肤自适应 SVG 隐喻道具（`templates/custom-snippets/`）**：`kind: "custom"` 配 `"snippet": "snippet-retro-crash"`（复古弹窗第 3 天报错）/ `"snippet-badge-peel"`（工牌撕便利贴）/ `"snippet-stack-compare"`（单页 vs 堆叠高塔），通过 `--sk-*` 自动跟随 7 套皮肤 3 色。
- **可选开场高能快剪蒙太奇（`build_video.py render --montage`，默认关）**：从正片高能镜段抽取 5–8 个 `0.8–1.1s` 切片踩鼓点拼装 6–8s 预告插在开头，并自动顺延导出 `.srt` 时间戳。
