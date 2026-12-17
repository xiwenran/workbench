# 视频制作卡（视觉母题 ＋ 四锚点开工卡）

## 0. 四锚点开工卡（写 plan.json 前必锁，≤12 行）
- **① 目标用户具体处境卡 ＋ 语感样本库**：具体给谁看、此刻正卡在什么动作、最怕踩什么坑（例：在职教师 · 期末赶课件不想到处充 AI 会员，怕领错账号作废）；口播与画面字起草前已核对 `~/Obsidian/PersonalWiki/规范/写作方法论.md` 真人语感样本库；**结尾干脆收束，默认禁塞「评论区说说 XXX」互动尾句**（仅用户明确要求时写）。
- **② 本片唯一视觉母题（3 选 1）**：`句内活组件贯穿` / `真图大比例聚焦推拉` / `单组件因果连跳`
- **③ 账号线与同舞台小人**：`个人 IP（西里Talk · --avatar auto 开启 55%–65%）` / `商业变现（--avatar auto 关闭隔离）`
- **④ 基准样板锚点与禁区**：查拍型字段只读唯一速查卡 `references/shot-cheatsheet.md`（禁读 `pools/*.js` 源码）；可参考 `templates/presets/` 起步但禁止照抄开头与前 3 镜转场；**禁区**：第 1 镜避开最近 3 片 b01，严禁跨片连续使用 `bright-blue`，3:4 竖屏禁横图 `media-zoom + contain` 缩邮票，相邻禁同切页/同拍型，静态拍 `> 3.8s`（停顿拍 `> 2.5s`）禁无多段推进。

## 1. 锁定输入与风格（含 3 项视觉质感必勾选）
- **所选皮肤 × 苹果多色渐变**：皮肤从 `warm-cream` / `mono-minimal` / `cyber-bento` / `coral-pop` / `soft-violet` / `alert-red` / `bright-blue` 选 1（禁连撞蓝）；正片标题重点字与超大 KPI 必选 1 套苹果多色渐变预设 `gradientPreset`（`high-energy` / `vivid-chroma` / `focus-me` / `hey-siri` / `beauty-shot` / `cool-breeze` / `ultra-thin`；封面继续纯色禁渐变）
- **必勾选 ① 质感与破格开关**：`cardElevation: "paper"`（是/否）｜`subtitleStyle`（`classic`/`soft`）｜本片拟用破格积木（如 `soundwave-opener` / `bento-showcase(darkHero)` / `band-contrast` / `spotlight-focus(lens)`）
- **必勾选 ② SVG 隐喻道具槽位**：`snippet-retro-crash` / `snippet-badge-peel` / `snippet-stack-compare` / 无（写明原因）
- **必勾选 ③ 动态标注与小人气泡**：是否启用 `annotations` 手绘圈选/箭头与 `mascotBubble`（个人 IP 线无框小人默认开启）
- **画幅比例**：默认 `3:4`（`1080×1440`），横屏教程改选 `16:9`（`1920×1080`）
- **母本与素材目录**：`brief.md` 路径与本地高清素材目录
- **配音与对齐**：默认直接使用西里本人克隆音色（MiniMax `speech-2.8-turbo`，全账号与全题材通用，仅用户主动提时改原声或切音色）、`narration.mjs` / `build_video.py prep` 输出的词级时间轴（禁逐句硬拼 TTS）
- **配乐与音效**：默认纯配音 ＋ 皮肤派生 SFX（不自动垫 BGM，需配乐时显式传 `--bgm`）；特殊镜头需定制拟音用 `scripts/sfx_forge.py` 现场生成并引用 `custom:<名>`

## 2. 全片分镜与拍型轮换表（单屏重心 ≤3 组，相邻禁重）

| 镜号 | 起止秒数 | 拍型（A 开场 / B 章节 / C 正文 / D 收尾自由组合） | 切页（6 选 1 相邻禁重） | 小人状态 | 本地素材 / OCR `focusRect` |
| --- | --- | --- | --- | --- | --- |
| b01 | 0.0–4.5 | `custom`（或非重复开场，避开最近 3 片 b01） | `none` | `talk / blue` | |

## 3. 三重门禁 ＋ 独立盲审（含二审闭环，先 1 后 N）
- **静态门禁**：`lint_flow.py` 正向回执（拍数 / 独立拍型数 / 去重素材数 / 未知拍型 0 降级 / 静态时长达标 / 跨片防连撞蓝）
- **运行态门禁**：`stills_sheet.py` 全片分页联系表回执（采样帧数 / 小人现身帧数 / 0 越界 / 0 压字幕 / 0 压小人 / 含标注层与五池最小字号）
- **死停门禁**：`build_video.py render` 自动执行 `ffmpeg freezedetect`（草稿 `n=0.002:d=1.8`、精渲 `n=0.001:d=1.8`），0 死停方算通过
- **独立盲审 6 项与二审闭环**：只喂目标＋联系表图，专查 ① 撞型与白底表单感；② 横图清晰度与裁字；③ 无框小人 0 压卡；④ 字幕查重；⑤ 节奏快慢反差；⑥ 数据与图文数量核实。**有阻断级返修时，修完必须用 `send_message` 将终版联系表发回原盲审员二审通过后再精渲**。
- **独立 3:4 视频封面**：走 `build_video.py cover --spec cover.json --out ./video/cover-3x4.png`（硬锁纯色高反差大字、零渐变、零底部字幕条、脱离旧手绘小人、零眉标、两行上短下长）
- **交付与复利沉淀**：MP4、SRT、封面、`发布文案.txt` 归档至 `~/Downloads/{YYYY-MM-DD}-{选题名}/`；若有高复用 `custom` 组件，确认后沉淀至 `templates/custom-snippets/`。
