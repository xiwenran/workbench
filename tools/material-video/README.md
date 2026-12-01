# 素材解说视频制作入口

将口播、实际字幕、截图、录屏和图片生成同一视觉体系的视频。内容、分镜数量、镜头顺序和时长均来自清单；工具没有读取历史会话或旧样片临时目录的代码。制作流程见 [IP 素材解说视频 Skill](../../skills/ip-material-video/SKILL.md)。

## 命令

新会话与工作台优先使用 Skill 内的稳定入口，支持全局软链和任意工作目录：

```bash
node <Skill目录>/scripts/video.mjs doctor
node <Skill目录>/scripts/video.mjs init --out <新项目目录>
node <Skill目录>/scripts/video.mjs reproduce --out <新的样例目录>
node <Skill目录>/scripts/video.mjs render-web <项目>/project.json --html <项目>/compositions.html --out <项目>/scenes
node <Skill目录>/scripts/video.mjs prepare-clips <项目>/project.json --out <项目>/compatible --plan <项目>/project-render.json
```

`init-content` 建立本次内容工程，`init` 和 `reproduce` 用于打开或复现登记样例。`prepare-clips` 保留实际源片段，生成兼容副本及新渲染清单。日常制作从[视频 Skill 首页](../../skills/ip-material-video/SKILL.md)进入，按视觉基准、版式和动画选参考。

在任意工作目录均可使用工具的完整路径：

```bash
node /项目根/tools/material-video/cli.mjs doctor
node /项目根/tools/material-video/cli.mjs validate /当前视频/project.json
node /项目根/tools/material-video/cli.mjs render /当前视频/project.json --out /当前视频/检查帧 --stills-only
node /项目根/tools/material-video/cli.mjs render /当前视频/project.json --out /当前视频/正式输出
node /项目根/tools/material-video/cli.mjs serve /当前视频/正式输出
```

`--out` 必须是新目录，避免覆盖。工具需要 Node、Chrome、FFmpeg 与 FFprobe；`doctor` 检测后报告缺项，不修改系统。Chrome 不在常见位置时用 `MATERIAL_VIDEO_CHROME` 指定。当前输出 1920×1080、30fps，非整帧时长按编码帧粒度处理。

`render` 会复制授权素材、截取并编码原音轨为 AAC，生成音量响应数据，启动独立浏览器配置目录进行本地渲染，再导出 MP4。视频与预览使用同一份截取音轨。它不重新合成声音，也不读取日常浏览器登录资料。浏览器配置目录路径记录在回执中，流程不自动删除历史或共享文件。

## 统一时间轴命令

从工作台源码根目录运行，可将入口替换为 Skill 的完整路径。用本次实际定稿、完整原音轨、词级时间和素材填写 `timeline.json`。

```bash
sh skills/ip-material-video/scripts/video.sh init-content --out <新内容工程>
sh skills/ip-material-video/scripts/video.sh compile-timeline <工程>/timeline.json --out <新编译目录>
sh skills/ip-material-video/scripts/video.sh template-shot opening --out <新镜头.json>
sh skills/ip-material-video/scripts/video.sh sample-timeline <工程>/timeline.json --from <起镜ID> --to <止镜ID> --out <新样段工程>
sh skills/ip-material-video/scripts/video.sh build-timeline <工程>/timeline.json --out <新完整工程>
sh skills/ip-material-video/scripts/video.sh review-timeline <完整输出工程> --out <新对照目录>
```

`template-shot` 可选 `opening` 或 `appfan`。`sample-timeline` 取连续完整镜头，保留实际声音和内部转场。续制从认可样段的可编辑工程接回完整定稿、原音、词时与素材。局部返修时 `build-timeline` 可以加 `--reuse <上次 generated/scenes 目录>`，镜头输入和实际摘要匹配时复用旧片段。恢复审阅用 `review-timeline` 从既有码流和回执生成新对照。

完整工程的 `output/video.mp4` 是实际编码成片，`review/index.html` 显示代表帧和连续接点，根目录 `receipt.json` 记录各阶段。自定义 HTML 使用时间轴的 `compositionPath`，可选的视觉对照参考和字体登记见[统一时间轴字段](../../skills/ip-material-video/references/production.md#统一时间轴字段)。

## 清单

```json
{
  "version": 1,
  "title": "新的内容主题",
  "duration": 12,
  "audio": {"path": "audio/voice.mp3", "start": 0},
  "assets": {
    "page": {"kind": "image", "path": "assets/page.png", "source": "授权网页截图"}
  },
  "subtitles": [
    {"start": 0, "end": 2.3, "text": "这里填与音轨对应的实际口播"}
  ],
  "scenes": [
    {"id": "opening", "start": 0, "end": 4, "layout": "hero", "title": "新的主题\n开始行动。", "subtitle": "用自己的内容验证"},
    {"id": "whole", "start": 4, "end": 8, "layout": "media", "title": "先看整体", "asset": "page", "transition": {"type": "whip", "duration": 0.8}},
    {"id": "detail", "start": 8, "end": 12, "layout": "focus", "title": "再看重点", "asset": "page", "focus": {"x": 0.1, "y": 0.1, "w": 0.4, "h": 0.3}, "transition": {"type": "match", "duration": 0.6}}
  ]
}
```

示例中的配音、图片和字幕需换成当前任务真实输入。路径相对于清单文件；`audio.start` 是原音轨截取起点，其他时间从当前视频的零秒开始。所有镜头连续覆盖 `duration`。素材键为字母开头的简单标识；图片支持 PNG/JPEG/WebP/SVG，录屏支持 MP4/WebM。SVG 应使用自包含的本地内容，页面有阻止外部资源的策略。

独立配乐可用 `"music": {"path": "audio/music.wav", "gain": 0.16}`，音量范围为 0 至 0.2。导出会循环补足配乐并在人声出现时降低其音量。已有预混音轨可直接通过 `audio` 导入。新片字幕根据底部画面使用淡黑渐变或半透明深灰底，导出会整理行首的句末标点。`reproduce` 沿用样例的旧字幕样式。

`layout`：

| 类型 | 内容 |
| --- | --- |
| `hero` | 动态蓝紫声场，1—3 行大标题；`theme` 默认深色 |
| `wave` | 标题和原配音响应线；可设 `theme: "dark"` |
| `media` | `asset` 指定截图、图片或静音录屏 |
| `focus` | 同素材聚焦；`focus` 为源图归一化的 x/y/w/h |
| `compare` | `assets` 指定两个素材键；用实际内容作对照 |
| `quote` | 结论或数据标题与 `body` 说明 |

各类型可用 `subtitle`；`media/focus/compare/quote` 可用 `body`。标题长度有限，过长时拆镜头。录屏素材可设置 `start`，从录屏对应位置起播，时间不足会明确失败，不循环补齐。

`quote` 与 `wave` 可填写 `asset`，使用左侧文字、右侧图片或视频的组合构图，素材随镜头缓慢推进。AI 生成图片在素材的 `source` 中注明生成来源，界面示意与真实操作截图分别登记。

已经按分镜完成网页排版与动画的画面，可先导出为静音片段，再用 `media` 加 `fullBleed: true` 按完整画幅接入。此时标题作为镜头说明保留，画面直接使用素材内的排版，字幕仍由统一时间轴绘制。这样可交替使用主体切边、真实网页、全幅特写和结尾汇总，不必每镜套同一左右模板。

转场在下一镜头的 `transition` 指定，并以该镜头起点为中心，前后各占一半时间。类型为 `cut/whip/zoom/iris/wipe/match/dissolve`，首幕无需转场。`iris` 可用 `origin: [0.5, 0.58]` 指定圆心。`match` 只接受共同素材的 `media/focus` 衔接。`zoom` 为本工具自制推进适配，不冒称字母孔洞示例的逐项复刻。

相邻非硬切转场不能重复相同动作；`validate` 会拒绝三连甩及相邻双甩。转场窗口不得长于前后镜头。`match` 当前用于同一图片；视频可使用其他转场，各镜头独立定位，不能把重置到开头的录像当连续匹配。字幕采用实际音轨计时，越界、重叠或过长时拒绝；文字无法放入布局时，渲染会要求拆分。

## 输出与独立复用

正式目录包含 `video.mp4`、`preview.html`、`runtime.js`、`data.js`、`audio.m4a`、素材副本、`captions.srt`、代表帧和 `receipt.json`。使用 `serve` 打开完整预览；单独移走 MP4 不影响其播放。预览包依赖的素材均在输出目录，播放不依赖源清单目录。

`project.json` 保留输入清单的原始路径语义，重新制作时需提供原清单及输入素材；它不是自动改写路径的项目导入包。技术回执记录输入摘要、引擎摘要、实际媒体信息、转场列表和预览播放检查，不等同于用户审美验收。

## 检查

```bash
node --test tools/material-video/manifest.test.mjs tools/material-video/render-web.test.mjs
```

同一套工具应至少用不同文案、分镜与实际时长各生成一次，检查实际编码视频与镜头重点；再从干净工作目录、仅凭工具与输入重新运行。该验证证明技术入口不依赖旧聊天，不能冒充新的 AI 会话已理解任务或每个主题都已获用户认可。

## MiniMax 本人音色试听

独立会话已有合规音轨和词时，可直接进入视频制作。使用已连接的本人音色生成新配音时，先由工作台从当前稿获取报价，或从源码根目录使用下列入口。金额获用户明确批准后才执行生成。缓存命中核验摘要，结果未知时保留回执并先查平台记录。

```bash
node --import tsx skills/ip-material-video/scripts/narration.mjs status
node --import tsx skills/ip-material-video/scripts/narration.mjs quote --text <纯稿.txt> --tempo <本篇语速>
node --import tsx skills/ip-material-video/scripts/narration.mjs generate --text <纯稿.txt> --out <新声音目录> --quote-hash <本次报价摘要> --approved-max-rmb <已批准金额> --tempo <本篇语速>
```

正式输出包含实际的 `narration.wav`、`words.json` 和摘要回执。平台连接使用既有钥匙串，平台真实词时与正文一起核对。

工作台正式制作使用 `packages/core/src/video-minimax-speech.ts`，从视频配音按钮先取得与当前文稿、语气绑定的费用预览，再经用户确认生成。新内容复用同一音色，关闭末尾节奏提示音；按实际 PCM 样本数安排短句字幕和镜头时间，缓存按音色、语气与文案隔离。结果未知时保留任务记录并停止重发。该流程已通过无真实扣费的服务、接口和组件检查；平台实际付费合成与中性语气效果尚未试听。

下列 Python 入口保留为音色初次试验工具，不用于逐篇内容重新克隆。

`minimax_preview.py` 使用 macOS 系统钥匙串，固定记录为 `service=com.xili.minimax.voice`、`account=default`。首次由本人在交互终端运行：

```bash
python3 tools/material-video/minimax_preview.py --store-key
python3 tools/material-video/minimax_preview.py --status
```

第一条命令通过系统工具无回显输入密钥，并在进程内回读验证；已有记录保留原值。密钥不写入项目文件、命令参数、环境变量或回执。第二条命令只检查记录是否存在，不读取密钥或调用云端。当前默认钥匙串已核对为登录钥匙串；系统可能要求解锁或授权。后续新会话可直接使用此入口，无需在聊天中提供密钥。

先核对计划，取得录音上传与费用授权后再执行：

```bash
python3 tools/material-video/minimax_preview.py --sample /本人授权录音.wav
python3 tools/material-video/minimax_preview.py --run --sample /本人授权录音.wav --out /本轮新试听目录 --approve-upload
```

参考录音为 10 秒至 5 分钟、最多 20 MB 的 WAV。执行时向 MiniMax 国内官方接口上传一次录音，分别生成 HD、Turbo 两条克隆接口内试听，保留平台水印。只调用 `/files/upload` 和 `/voice_clone`，当前入口没有正式配音调用，也不自动重试。中断、超时或返回不完整时，先核对输出目录的 `receipt.json`；结果未知不代表没有产生费用。

按 2026-11-01 核对的[官方价格](https://platform.minimax.cn/docs/pricing/overview)，默认文案两条试听合计预计 0.10285 元。脚本拒绝预计超过 0.20 元的文案，此为本地估算，实际计费以平台为准；价格变化后须重新核对。首次正式使用克隆音色配音可能触发 9.9 元音色费，当前试听授权不包含该步骤。

2026-11-01 已完成实际保存与调用验证：固定钥匙串记录存在，试听进程成功取用密钥；本人确认的 B 原声已生成 HD、Turbo 各一条试听，两份 MP3 完整解码通过。密钥未进入输出文件；实际扣费与本人音色听感尚待确认。该入口可供 Codex 或工作台会话调用，尚未接入工作台配音选择界面。
