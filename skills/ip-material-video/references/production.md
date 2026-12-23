# 底层共用制作方法（风格无关 · 单一事实源）

本地 GIF 先抽取指定帧为 PNG 再放入舞台。需要保留动画的段落用 FFmpeg 按视频时间轴拼装。

本文件规定所有风格共用的底层生产规范（音画同步、OCR 聚焦、同舞台小人、混音与交付归档）。视觉皮肤与拍型选型只读本次选定的 `references/styles/<风格>.md`。

## 1. 原声、时间轴与项目目录

- 有旁白/旁白讲解时，按账号线默认分流（显式指定随时覆盖）：**长期个人 IP 线（西里Talk）**默认使用西里本人克隆音色（MiniMax `speech-2.8-turbo`，整篇一次生成；单条视频首次整篇配音受脚本 `<10000` 字符上限约束、含超 1000 字长视频免中途口头报价确认，仍须先跑 `narration.mjs status` 确认 `ready: true`、再 `quote` 取哈希与金额后带参执行 `generate`，保留底层安全确认条由用户点一次放行；批量多条配音及单条改稿第 2 次起收费重配仍须先报价获批）；**商业变现线（西里同学 / 教师课件类）**默认使用曼波讲故事音色（`~/Echo/scripts/colab/manbo_tts.py`，强制单段 `≤ 65 字` 或 `--auto-split` 按标点切短，下载后核对脚本输出的相对基频诊断告警）。均须锁定实测时间轴、不改写定稿、不伪造秒数；无旁白纯配乐视觉片直接按音乐与视觉节奏编排，不强塞字幕。
- **多档音色润色预设（唯一真源 `assets/voice-presets.json`）**：`narration.mjs`、`build_video.py` 与 `sfx_mixer.py` 共同读取同一预设表，CLI 选项自动从此 JSON 派生——**西里音色长视频 `16:9` 用 `longform`（B 档，舒缓稳重暖声）**、**短视频 `3:4` 用 `short`（C 档，利落微降调暖声）**；**曼波及清亮女声/故事音色统一用 `manbo`（M 档，1.0x 原速透亮原味，禁用男声 170Hz 增厚与 1.1k/3k 削亮）**。`build_video.py render / remux-audio` 优先级：`--voice-profile <显式>` > `plan.voiceProfile` > `brief.md` frontmatter `voice_profile:` > 按画幅兜底 `longform`/`short`。
- 每个新选题原始素材落在 `~/IP内容实操/imagegen/{YYYY-MM-DD}-{选题名}/assets/`，视频渲染工程建在 `~/IP内容实操/video-projects/{选题名}-{画幅}-{YYYYMMDD}/`，先填 [templates/production-brief.md](../templates/production-brief.md) 的「视觉母题与四锚点开工卡」，再参考 `templates/presets/` 起步。

## 2. 三轨视觉生产与 Vision OCR 实测坐标

按每镜内容性质选定模式，禁止纯文字硬撑整片：

| 模式 | 适用场景 | 节奏与画面标准 |
| --- | --- | --- |
| **`screenshot_ocr`（首选真实素材）** | 官网产品页、GitHub Demo、清晰软件界面与产出证据 | 16:9 横图在 3:4 竖屏下优先走 `crop-callout`（`focusRect` 聚焦撑满＋高亮框），禁止缩成居中邮票；需划蓝选字或圈注时用 macOS 原生 Vision OCR 提取真实坐标 |
| **`ui_rebuild`（高保真动态 UI / 144 动效）** | 界面过杂/偏糊，或需拆解交互因果的关键镜 | 复用 `keynote_stage.js` 12 种无框拍型，或用 `node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs"` 抽用 144 动效组件挂入 `custom` 槽位 |
| **`ai_fullbleed`（概念视觉点缀）** | 无实物可展示的开场/转折/收官观点镜 | 生成与当前皮肤一致的满幅图（`media-hero`），同片底图零复用 |

### Vision OCR 自动坐标提取规范（`build_video.py locate` 一键三格式输出）

对真实截图做局部推镜（`focusRect`）、手绘圈注或荧光笔高亮前，直接调用内置的零依赖 macOS 原生 Swift `Vision` 子命令（禁止肉眼盲猜百分比）：
```bash
python3 <本Skill>/scripts/build_video.py locate --image <截图路径> --query "目标报错词或按钮"
```
- 脚本在底层通过 `VNRecognizedText.boundingBox(for:)` 提取子串紧致包围盒，自动完成左下原点 → 左上原点换算，并同时输出 3 套即插即用 JSON 片段：`focusRect`（`0..1`）、`annotationCircle`（`space: "media"`, `0..100` 中心原点）与 `annotationHighlight`（`space: "media"`, `0..100` 左上原点）。
- 写入 `crop-callout / video-clip` 后，跑 `--sheet-only` 联系表实看框位，确认 100% 贴合目标文字且随相机推拉同步移动。

## 3. 共用构图与双闸门防失控（静态 ＋ 运行态职责切清）

- **3 原则硬上限**：颜色 ≤ 3 层（底面 ＋ 中性字 ＋ 1 主语义色）；字体层级 ≤ 3 档；单屏重心 ≤ 3 组（超过 3 条改用 `spotlight-list` 逐条聚焦或拆镜）；相邻两拍严禁重复切页或重复内置拍型。
- **双画幅安全边界**：
  - `3:4`（`1080×1440`，默认）：左右安全边 `≥64px`，底部短字幕 `bottom: 84px`（`35px`），主体下沿留白 `≥180px`（带小人拍自动抬升让位）；
  - `16:9`（`1920×1080`，横屏教程）：左右安全边 `≥80px`，底部短字幕 `bottom: 88px`（`42px`），主体下沿留白 `≥180px`。
- **双闸门强制过检（分工不混写）**：
  1. **静态闸门 `lint_flow.py`**：校验切页与拍型防重、相邻两拍近义文案复读拦截、相邻两拍撞图拦截、单一拍型上限、静态拍上限 `≤ 4.5s`（停顿拍 `≤ 2.5s`）、3:4 横图邮票（位图 Pillow ＋ SVG `viewBox` 分流解析）、单屏组数、独立本地素材数与字幕 ≥60% 重合自动隐藏（`--fix`），并对单图复用 > 2 次及真图占比 < 35% 发出警告，输出静态正向计数回执。
  2. **运行态闸门 `stills_sheet.py`（`window.__inspect`）**：2 秒导出每页 ≤9 帧的分页联系表，实测 DOM 渲染边界并签发「采样帧数 / 内容块数 / 小人帧数 / 0 越界 / 0 压字幕 / 0 压小人」正向回执。
- **独立盲审（打破自己查自己）**：联系表通过机检后，将「选题目标 ＋ `sheet-*.png` ＋ 分镜标题与素材摘要表 ＋ 6 项硬伤清单」交给干净只读子代理（或独立审查会话）冷眼复核，专查跨页语义复读、素材撞车与视觉硬伤，不喂创作过程的辩护理由。

## 3.5 双轨分镜与音画同步编排铁律（仅含画外音模式适用）

含画外音模式下规划 `plan.json` 前必须先读真实 `words.json`（含 MiniMax 扁平词表与 `mlx_whisper` 嵌套词表），严禁脱离人声时间轴把旧式 PPT 静态总结页硬贴逐字蹦字：

1. **严格划分标题双轨（门禁硬拦）**
   - **轨道 1 · 页眉提炼轨（标题 ≠ 嘴里原话，默认 `mask-rise`）**：标题在 `≤0.24s` 内干脆落稳当视觉页眉，无词表时不对高亮词自动微弹；仅当声明 `beat.highlightTrigger` 时，在嘴里念到该关键词的真实帧对 `.ks-t-hi` 触发一次扫色与轻弹。
   - **轨道 2 · 人声同步轨（标题 = 嘴里原话，`chunk-pop` / `type-cursor` / `slam-scale`）**：有画外音模式下**必须声明与标题行数等长且同文的 `lineTriggers`**（无画外音片可显式 `allowUnsyncedTitle: true`），由 `build_video.py --words` 默认自动执行**音频静音槽声学上升沿校准**（消除 MiniMax/ASR 句首吞静音抢跑并同步校准底栏字幕），再输出逐字 `charMap` 驱动前端逐词块精准对齐真实语速。
2. **镜内零件按词序拆件（绕开切页滞后）**
   - 卡片、指标、红章、列表项挂 `triggerWord`（经声学静音槽校准后默认 `triggerOffset: 0.0`），由 `computeItemDt` 直接走 `local` 轴绕开 `stageDelay` 拖慢，并在 `0.26s` 内纯 2D 利落成型；未挂 `triggerWord` 的默认元素仍走 `stageT` 保留切页 65% 防抢跑。
3. **晚触发落稳抽帧与切页防遮**
   - `stills_sheet.py` 自动按 `max(62%, max_trigger + 0.32s)` 抽取核心落稳帧，确保晚触发元素 100% 进碰撞门禁；若首词触发在开拍 `local < 0.15s`，切页优先避开强遮罩 `iris-open` / `zoom-through`。

## 4. 音画同步、皮肤派生 SFX 与按需 BGM

- **离线词级物理校对（强制绕开配音平台假时间戳）**：统一走 `build_video.py prep --audio narration.wav --script script.txt --out-dir ./video`，复用本机 `mlx-whisper` + 10ms 声学静音检测并将物理秒数映射回定稿原文（`<80%` 对齐率自动报错阻断），生成带 `alignmentSource: "local-mlx-whisper"` 签名的 `words.json`、`sentences.txt` 与句间安全切镜窗口 `cut_windows.json`。`build_video.py render` 强制要求本机校对签名并自动透传 `--words` 给 `lint_flow.py` 硬拦字中切镜。
- **Foley 动作绑定拟音 ＋ 说话期自动退让 -6dB（禁止无动作盲塞噪音）**：`cut / dissolve` 硬切与普通静态满屏图 **0 自动切页风声与重低音**；仅在推镜滑移、圈注落笔、敲键、盖章等真实动作帧触发轻拟音，统一调用 `scripts/sfx_mixer.py`（基准振幅已下调 38%，并在传入 `--voice` 时自动检测人声 20ms 能量包络，说话活跃期 SFX 自动平滑衰减 `-6dB`）。
- **默认零垫乐（停用未核许可兜底 BGM）**：无论无画外音（直出纯材质拟音轨）还是有画外音（纯人声＋拟音），默认均不强制垫 BGM；显式传入 `--bgm <曲目>` 时自动混入配乐（有画外音自动启用 `sidechaincompress` 退让）；事后给成片补加/更换 BGM 走 `build_video.py remux-audio` 1 秒无损换轨。

## 5. 按素材分流渲染、先 1 后 N 与交付归档

- **极速渲染**：HTML 动画段统一走 `build_video.py render` 串联 `scripts/render_fast.py`（内存管道零磁盘 PNG 读写，默认 2 并发，按 `window.__motion` 位移自动开关快门模糊）；现成官网 MP4 / 长录屏段由工作台 FFmpeg 原生直出拼装。
- **先审后渲代码硬闸门（先 1 后 N）**：每条视频先跑全片 `--sheet-only` 联系表 ＋ 短样（常规全片 `>22s` 用 `--sample 20 --draft`，全片 `≤22s` 动态取 `< full_dur` 的秒数如 `floor(full_dur * 0.7)` 防命中全片硬拦）并将「封面 ＋ 联系表 ＋ 短样」推右侧预览栏，**必须停等用户明确回复确认**后，再显式传 `--approved-by-user` 解锁全片精渲（未传或目录无样片时 `build_video.py render` 硬拦截）。
- **交付清单与统一目录**：最终 MP4、分页联系表、`subtitles.srt`、对应画幅封面图（`cover-3x4.*` / `cover-16x9.*`）、纯净 `video/发布文案*.txt`（零 `候选标题 / 标题：/ 正文：/ 标签：` 等元标签，多平台拆独立 `.txt` 文件，由 `build_video.py archive` 代码硬校验）、素材与音频来源回执，统一按同选题 `slug` 收敛归档至 **`~/Downloads/IP内容/{YYYY-MM-DD}-{选题slug}/视频/`**（与同选题 `长文/`、`贴图/` 共用同一选题目录）。

## 6. 同舞台 PNGTuber 轻量小人挂件（按账号线自动驱动）

小人挂件现已作为原生层整合进 `keynote_stage.js` 同一舞台，**一次渲染直接出片、直接进联系表预检、自动防压主卡与防压字幕**：

- **唯一真源资产与模块**：
  - 资产目录：`assets/avatar/`（4 张无嘴透明 PNG `idle_nomouth.png` / `talk_nomouth.png` / `think_nomouth.png` / `point_nomouth.png` ＋ 从原模板提取的 `anchors.json`）；
  - 同舞台模块：`scripts/avatar_rig.js`（由 `build_video.py render` 自动注入舞台与 70ms 前瞻人声峰值包络）；
  - 录屏兜底脚本：`scripts/avatar_overlay.py`（仅面向纯 FFmpeg 实拍录屏段复用，与舞台共用同一份 `assets/avatar/`）。
- **账号线自动开关（`--brief ../brief.md --avatar auto`）**：
  - **个人 IP 线（西里Talk）**：默认自动开启，默认采用 **55%–65% 陪伴节奏**（开头亮身份、痛点/对照转折用 `think`＋`amber`、核心结论/步骤用 `point`＋`emerald`/`blue`、收官用 `talk`＋`emerald`；满屏精细截图 `crop-callout`/`media-zoom`/`multi-media`/`media-hero` 暂隐），可在 `plan.json` 的 `avatar.segments` 中逐镜覆写。
  - **商业变现线（豆包工作 / 小西AI实操笔记 / 西里同学）**：默认自动关闭，保持账号视觉隔离。
- **视觉定稿与零碰撞**：透明手绘人物彻底无框融合（无常驻方框、无白描边贴纸感、无黑底电平块，仅说话时脚底轻亮柔和同色光晕与极细声波）；3:4 竖屏下小人尺寸 `160×160` 停靠 `right: 26px; bottom: 160px;`，有小人的拍自动抬升主内容安全底线（含五池新积木），并由 `stills_sheet.py` 强制校验 0 压主卡、0 压字幕、0 压标注。

---

> **历史冷区说明（Mode 8 冷热分离）**：仓库内留存的 `templates/layouts/layouts-kit.html`、`assets/scene-library/`、`references/layout-catalog.md`、`scripts/lint_events.py` 与 `scripts/render_motion_blur.py` 仅作历史旧工程只读留档，不再作为现役制作入口。
