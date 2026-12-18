---
content_line: 个人 IP # 或 商业变现
account: 西里Talk # 或 西里同学 / 小西AI实操笔记
drive_mode: action_flow # kinetic_visual | action_flow | narrative_voice
voice_profile: none # 无画外音填 none；启用画外音时个人 IP 3:4 填 short / 16:9 填 longform，商业变现填 manbo
---

# 视频制作卡（视觉母题 ＋ 四锚点开工卡）

## 0. 承接第 2 层导演分镜单（写 plan.json 前必锁，解绑死样板）
- **① 驱动模式 ＋ 目标用户处境**：先选定 `纯视觉踩点（BGM+拟音，无字幕关小人）` / `操作因果流` / `叙事拆解（含 0.8–1.5s 视觉气口）`；具体给谁看、此刻正卡在什么动作、最怕踩什么坑；涉及台词与画面字前核对 `~/Obsidian/PersonalWiki/规范/写作方法论.md` 语感样本库；**结尾干脆收束，默认禁塞「评论区说说 XXX」互动尾句**（仅用户明确要求时写）。
- **② 电影景别呼吸与开放实现路线**：查现役参数只读唯一速查卡 `references/shot-cheatsheet.md`（禁读 `pools/*.js` 源码）；`templates/presets/` **仅作 JSON 语法格式参考，严禁硬套其镜头顺序**；鼓励按镜头意图自由组合五池 48 拍、独立单镜 `custom(pageFile)` `frame(t)` 画布与 `video-clip(#t=in,out)` 真视频切片。
- **③ 账号线与同舞台小人**：`个人 IP 有旁白（西里Talk · --avatar auto 开启 55%–65%，满屏真图与 video-clip 暂隐）` / `纯视觉无旁白与商业变现（--avatar auto 自动关闭隔离）`
- **④ 禁区硬红线**：第 1 镜避开最近 3 片 b01，严禁跨片连续使用 `bright-blue`，3:4 竖屏禁横图 `media-zoom + contain` 缩邮票，相邻禁同切页/同拍型/近义复读/撞图，静态拍 `> 4.5s`（停顿拍 `> 2.5s`）禁无多段推进，长镜内相邻动作及距拍尾静止间隔 `≤ 3.5s`。

## 1. 锁定输入与风格（含 3 项视觉质感必勾选）
- **所选皮肤 × 苹果多色渐变**：皮肤从 `warm-cream` / `mono-minimal` / `cyber-bento` / `coral-pop` / `soft-violet` / `alert-red` / `bright-blue` 选 1（禁连撞蓝）；正片标题重点字与超大 KPI 必选 1 套苹果多色渐变预设 `gradientPreset`（`high-energy` / `vivid-chroma` / `focus-me` / `hey-siri` / `beauty-shot` / `cool-breeze` / `ultra-thin`；封面继续纯色禁渐变）
- **必勾选 ① 质感与破格开关**：`cardElevation: "paper"`（是/否）｜`subtitleStyle`（`classic`/`soft`）｜本片拟用破格积木（如 `soundwave-opener` / `bento-showcase(darkHero)` / `band-contrast` / `spotlight-focus(lens)`）
- **必勾选 ② SVG 隐喻道具槽位**：`snippet-retro-crash` / `snippet-badge-peel` / `snippet-stack-compare` / 无（写明原因）
- **必勾选 ③ 动态标注与小人气泡**：是否启用 `annotations` 手绘圈选/箭头与 `mascotBubble`（个人 IP 线无框小人默认开启）
- **画幅比例**：默认 `3:4`（`1080×1440`），横屏教程改选 `16:9`（`1920×1080`）
- **母本与素材目录**：母本路径、原始素材目录（`imagegen/{日期}-{选题}/assets/`）与视频工程目录（`video-projects/{选题}-{画幅}-{YYYYMMDD}/`）
- **人声与对齐（仅含画外音模式）**：无画外音片跳过配音直出纯材质拟音轨（可选传 `--bgm`）；启用画外音时，个人 IP 线用西里克隆音色（MiniMax `speech-2.8-turbo` 支持 `<#0.9#>` 气口停顿 + `short/longform` 暖声档），商业变现线用曼波讲故事（`manbo_tts.py`，单段 `≤ 65 字` 或 `--auto-split`，下载后看相对基频诊断告警 + `manbo` 透亮原味档），经 `build_video.py prep` 输出词级时间轴
- **配乐与音效**：无画外音模式开箱直出皮肤派生与动作拟音 SFX（无需必传 `--bgm`，需配乐时显式传 `--bgm`）；有画外音默认纯人声 ＋ 拟音 SFX（内置高频连发阶梯递减防机枪感）；特殊镜头需定制拟音（如 `tension_riser` / `camera_shutter`）用 `scripts/sfx_forge.py` 现场生成并引用 `custom:<名>`

## 2. 全片分镜与拍型轮换表（单屏重心 ≤3 组，相邻禁重/禁复读/禁撞图）

| 镜号 | 起止秒数 | 拍型（A 开场 / B 章节 / C 正文 / D 收尾 / E 交互自由组合） | 切页（6 选 1 相邻禁重） | 小人状态 | 本地素材 / OCR `focusRect` |
| --- | --- | --- | --- | --- | --- |
| b01 | 0.0–4.2 | `dual-shot-hook`（避开最近 3 片 b01） | `none` | `talk / blue` | |

## 3. 三重门禁 ＋ 独立盲审 ＋ 审样闸门（不可跳过）
- **静态门禁**：`lint_flow.py` 正向回执（拍数 / 独立拍型数 / 去重素材数 / 未知拍型 0 降级 / 静态时长 `≤ 4.5s` / 相邻 0 近义复读 & 0 撞图 / 跨片防连撞蓝）
- **运行态门禁**：`stills_sheet.py` 全片分页联系表回执（采样帧数 / 小人现身帧数 / 0 越界 / 0 压字幕 / 0 压小人 / 含标注层与五池最小字号）
- **死停门禁**：`build_video.py render` 自动执行 `ffmpeg freezedetect`（草稿 `n=0.002:d=5.0`、精渲 `n=0.001:d=5.0`），0 异常死停方算通过
- **独立盲审 6 项与二审闭环**：喂目标＋联系表图＋分镜标题/素材摘要表，专查 ① 撞型、跨页近义复读与白底表单感；② 横图清晰度、素材撞车与裁字；③ 无框小人 0 压卡；④ 字幕查重；⑤ 节奏快慢反差；⑥ 数据与图文数量核实。**有阻断级返修时，修完必须用 `send_message` 将终版联系表发回原盲审员二审通过后再进入短样**。
- **审样代码硬闸门**：盲审通过后出 `--sample 20 --draft`（15–20s）有声短样并将「联系表＋短样 MP4」推送预览栏，**停等用户明确回复确认**，再显式传 `--approved-by-user` 解锁全片精渲。
- **独立 3:4 视频封面**：走 `build_video.py cover --spec cover.json --out ./video/cover-3x4.png`（硬锁纯色高反差大字、零渐变、零底部字幕条、脱离旧手绘小人、零眉标、两行上短下长）
- **交付与复利沉淀**：MP4、SRT、封面、`发布文案.txt` 归档至 `~/Downloads/{YYYY-MM-DD}-{选题名}/`；若有高复用 `custom` 组件，确认后沉淀至 `templates/custom-snippets/`。
