# 底层共用制作方法（风格无关）

本文件规定所有风格共用的底层生产规范；视觉皮肤只读本次选定的 `references/styles/<风格>.md`。

## 1. 真实素材主动搜集、原声与目录

- **开工第一步：真实素材主动搜集**：按口播提纲列出涉及的产品、工具、平台与案例，先去官网、GitHub、文档页及本机已有成片多搜高清界面图、演示视频/GIF 与实测画面，真实素材越多成片质感越高。
- **原声与时间轴**：优先锁定本人连贯原声与实测时间轴，保持定稿与真实秒数；AI 配音整篇或大段连贯生成，收费配音先报价获批。
- **独立项目目录**：每个新选题建独立目录并填写 [templates/production-brief.md](../templates/production-brief.md) 。

## 2. 三级素材优先级与 Vision OCR

按以下优先级为每镜配图配画面，真实素材优先，同一视频内不同镜头使用不同实景底图：

1. **① 真实一手素材（首选）**：官网图/录屏、产品页、已有成片切片、脱敏界面。
2. **② 苹果风动态 UI 与可视化（次选）**：超清仿真软件窗口（如 Finder / Obsidian / 终端）、动态 SVG 图表与交互信息图。
3. **③ 贴题概念图/光影图（按需点缀）**：与当前明暗配色一致的极简 3D 物件、留白静物或流动光影图，用于开场、转折与收官。

### Vision OCR 自动坐标提取（macOS 原生）

对真实截图做划蓝选字或圈注前，用 macOS 原生 `Vision`（`VNRecognizeTextRequest`，语言 `["zh-Hans", "en-US"]`，精度 `.accurate`）提取每行归一化边框并换算为左上角像素坐标 `(x, y, w, h)`：
- `y_top = (1.0 - box.origin.y - box.size.height) * imgHeight`。
- 写分镜前在调试图上画框复核，确认精准对准目标句再交给动画层渲染。

## 3. 镜头节奏、构图与字幕规范

- **镜头节奏**：单镜推荐 **6–9 秒**（2 分钟片约 **15–20 镜**）；镜内每 **2–3 秒一拍推进**（全景入场 → 局部快推 → 红/蓝圈注或划重点），核心交互留足 `0.8s–1.6s` 观察消化时间，实操铺垫期用动态概念交互承接。
- **长视频前置核对**：超过 3 分钟的长视频，先输出精简分镜素材表给用户核对，确认后再进入渲染。
- **干净画布与主标提炼**：
  - 取消顶部居中固定小胶囊框与左上角章节眉标，保持顶部留白清爽；
  - 每镜主标手工提炼 **6–12 字完整短语**，不直接切字幕碎片贴屏；开场主标在画布中央逐字弹簧入场或扫光登场，下方舞台出现时再顺滑上移让位；
  - 卡片高度贴合内容并保持饱满，选中态通过微抬升、景深投影、柔光晕或扫光呈现；大面积卡片落稳后保持稳态，依次聚焦扫光引导视线（`#096 漂浮` 仅用于小图标/角标）。
- **16 套高反差版式母版**：直接选用 [templates/layouts/layouts-kit.html](../templates/layouts/layouts-kit.html) ；相邻两镜轮换不同 `layout`，卡片/便当盒占比 ≤ 35%，且至少包含 2 镜非卡片呼吸镜：
  - *结构与动效（8 套）*：`split-50-50`、`frameless-typo`、`big-number-hero`、`tilt-3d-window`、`fullbleed-visual`、`timeline-rail`、`exploded-layers`、`bento-asymmetric`。
  - *真实素材与视频承载（8 套）*：`device-mockup-video`、`fullbleed-cinema-overlay`、`gallery-stagger-3`、`pip-explain`、`split-photo-quote`、`before-after-media`、`zoom-callout`、`floating-badges-hero`。
- **语义点缀色与字号底线（1080p）**：痛点用克制琥珀红，操作步骤用墨黑或原生蓝，完成态用翡翠绿；大字金句 `≥72px`、模块标题 `≥32px`、正文列表 `≥24px`、辅助信息 `≥20px`。
- **画面与字幕防重复双保险**：
  - 卡片与列表优先写 **2–6 字结构关键词**，完整口语留给口播和底部字幕；
  - 底部字幕为 **6–12 字单行短句**（`bottom: 88px`，紧凑毛玻璃小胶囊），与画面主标/高亮文案字符重合度 ≥ 60% 时标记 `hide_sub: true` 隐藏。
- **渲染前自动质检闸门（必跑）**：渲染前必须运行 `python3 <本Skill>/scripts/lint_events.py --events events.json --fix`，拦住相邻撞版式、缺呼吸镜、超 10 秒死镜、字幕重合未隐藏及非法 SFX/越界时间；质检通过再渲染。

## 4. 音画零误差同步、BGM 与固定混音脚本

- **单一真相源 `events.json` ＋ 离线词级对齐**：音频未自带词级字幕时，调用本机离线 `mlx-whisper`（`mlx-community/whisper-large-v3-turbo`，`word_timestamps=True`）生成 `words.json`；所有切镜、交互与音效时间点写入同一份 `events.json`（含 `t`、`type`、`sfx`、`tier`），渲染层与混音脚本共用一份文件保证 0 帧误差。
- **模块级微动效**：从 144 动效库为列表项、KPI 数字、进度条、按钮等子模块挂载语义微动效，串联因果链。
- **固定混音脚本（统一入口）**：调用 `python3 <本Skill>/scripts/sfx_mixer.py --events events.json --voice narration.wav --out mix.wav` 输出最终音轨。脚本统一封装 **10 类语义 SFX** ＋ ±6% 音高微变化 ＋ **三级轻柔响度**（`t1: -24dB` / `t2: -20dB` / `t3: -19dB`）及 FFmpeg `sidechaincompress` BGM 自动退让（人声起音压至 `-17dB ~ -19dB`）。
- **本机音乐库约定**：优先读取 `~/Library/Application Support/融景/music`；目录为空时默认使用 `xhsbj/skills/ip-material-video/assets/narrative-reference/audio/music.wav`。

## 5. 短样验收与快速封装

- 扩全片前先导出 **10–15 秒连续有声短样**（含连贯原声、BGM 退让、轻柔 SFX、真实素材与动态 UI 画面、短字幕）并附关键帧，经用户播放确认后扩完整片。
- 封装优先使用工作台 FFmpeg（`/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg`，内置 `libass`/`libx264`）直接混音编码。
- 交付清单：最终 MP4、关键帧检查图、短句字幕 SRT、分镜 JSON、素材与音频来源回执。
