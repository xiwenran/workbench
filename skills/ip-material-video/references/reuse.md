# 新会话与工作台复用

## 共用风格工程接续

新会话读取根目录时间轴的 `stylePreset`、逐镜 implementation、fonts、素材裁切和实际认可样段。版式结构从共用实现生成，风格从预设读取，保留同一份素材与语义时间，不按风格复制一套版式代码。当前共用三类版式与字体登记方式见 `layout-catalog.md`「共用版式与风格切换」。

正式 `compile-timeline`、`build-timeline` 会归档声明字体并将相对路径写回可编辑工程，`player.js` 在渲染前等待字体。工程复编时字体文件和摘要也属于输入；字体缺失应补齐原文件，不能用系统回退后的新成像冒充相同复现。

无声视觉样片只确认布局和动作，不能当作声音、字幕同步或完整教程已验收。已认可的旧样片及全新风格分别记录范围；用户确认本篇样段后沿同一实现扩稿。

## 已认可基线

当前默认基线为 2026-11-04 用户认可的 71 秒、18 镜叙事样例，正式资源在 `../assets/narrative-reference/`，包含认可视频、旁白与音乐分轨、混音、计时词稿、分镜、网页源文件、真实截图、原型与生成场景。逐镜用途见 `approved-narrative.md`「18 镜怎么组织」。

2026-10-30 认可的 16.572 秒五镜样例保留在 `../assets/keynote-reference/`，可用 `--profile keynote` 选择。两个样例各有 `baseline.json` 登记摘要与认可范围；不覆盖旧基线。媒体保留在本机，Git 保存源码与摘要，仅克隆仓库还需补齐登记媒体。

复用的是原文、实际工具、作品和结果之间的关系，以及主体切边、大字留白、明暗章节、同主体特写、主图带动辅助格的排版。新选题重新选主体和画面，不固定使用耳机或这条口播。图片从分镜的用途、景别、留白与动作要求生成，生成文字交给网页排版。

## 本篇样段继承与整片接续

用户已认可本篇样段时，以该工程的 `timeline.json`、实际画面网页、素材、最终 MP4 和认可回执为起点；另外提供完整冻结文稿、完整原音轨和实际词级计时。确认工程保存到本篇生产目录后，再交接其路径与文件摘要，新会话按这些实物恢复。

先看已认可样段与对照，再沿用其实际源文件扩展后续镜头，保持字体、字重、字号层级、字色、主体比例、明暗、材质、镜内动作和转场。新增镜头先确定理解目的与对应素材；缺图按 `production.md`「素材选择与素材卡」补图。已确认段落直接复用，修改影响该段时定点复核。

样段使用自定义网页时，完整时间轴的 `compositionPath` 继续指向该实际实现，由 `build-timeline` 归档网页及摘要。通用构图编号用于选择工具，实际画面以已认可工程为准。

锁定原声的任务保持完整音轨及其语速、停顿和内容，分镜按实际词时序连续覆盖。任务要求 3 分钟以内时，先核对原音轨是否已满足，再核最终 MP4 时长；已有声音与时间上限冲突时报告具体差值，待用户决定内容取舍。

已有本次整片制作授权时，沿用通过的样段直接扩完整片，集中检查整篇素材总览、实际编码截图和连续播放。交付整片 MP4、可编辑工程、分镜及素材来源，分别记录导出、解码、实际观看、听验与用户认可范围。

## 手绘认可样段

2026-11-14 个人 AI 助理教程认可样段在关联 IP 内容实操项目 `imagegen/ai-assistant-tutorial-20261114/handdraw-warm-original-hand/`。`scene.js`、`writing-data.js`、`index.html`、`render.mjs` 与本篇原图组成可编辑工程，`receipt.json` 记录本人认可的范围。当前 `handdraw.mp4` 为 25.5 秒无声样段，SHA-256 `7cb01eca042af9ec6920d2edaffefa3ad8ac5776ae28249a4dbd4a346aa2ff71`；`ip-hand.png` 与专用手绘包原图相同，SHA-256 `f5a23feef4edbfa08c2a93f594d7b08434224879bd25eb81c880d5ad1fea79a9`。

此段使用自定义网页。扩片从实际工程复用纸面、文楷、真实笔顺、原白色握笔手、三次变焦与批注。通用 `handdraw` 预设提供版式与风格起点，握笔动作使用本段网页或专用手绘制作包实现。开工前核对实际加载的参考和素材；若缺少关联项目，先补齐原样段和工程。完整教程仍以本篇真实旁白定时，视觉认可范围见回执。

## D04 完整片回看入口

当前完整质量依据是 312.6 秒连续配音定稿，SHA-256 `bd17fe6d328b76dc68623bcb171be326531b8cfc4349de0597fd76781ab52f9f`。附件为 PersonalWiki 的 `方案/内容产品/attachments/D04-不会编程我用AI做了个记账App-连续配音定稿.mp4`。全片观察窗与检查依据见仓库 `docs/plans/video-reference-20261105/README.md`，可编辑 71 秒工程继续保留。下方 383 秒版本只用于旧声音接点的问题对照

完整片「不会编程，我用 AI 做了个记账 App」用于参考标题、前三秒和画面节奏，也留作声音返修的定位样本。此片 383.633333 秒，SHA-256 `b59edfa19913dff242e8c302146458b6910ade8aa826484dab98bcfc439b5dbd`，建议在 Obsidian《IP内容转素材解说视频制作方案》的当前区打开所登记附件。默认 71 秒样例继续作为复现入口。

0:00～0:03 看结果先说，0:27～0:31 看同一件事怎样从整理账单说到查账和汇总。1:47.66 是「还要告诉 AI」接「人会怎么把这件事做完」的旧配音接点。2:46.01 在「配色和看起来很完整的介绍」同一句内，实际词时序和工程切点未发现该处有配音拼接。两处听感均由用户指出，留在这版作为检查例子。

具体附件为 `方案/内容产品/attachments/D04-不会编程我用AI做了个记账App-标题与衔接参考.mp4`，路径相对于 PersonalWiki。

## 原样复现

从原生 Skill 清单取得本 Skill 的文件路径，在相同目录找到 `scripts/video.mjs`。入口先解析真实路径，支持全局软链及任意当前工作目录。

macOS 工作台优先使用 `sh <Skill目录>/scripts/video.sh`，后面参数相同。它在图形界面精简环境中定位已有 Node，再进入同一制作入口，不加载终端登录配置或安装依赖。直接 `node` 可用时也可执行下列命令。

```bash
node <Skill目录>/scripts/video.mjs doctor
node <Skill目录>/scripts/video.mjs reproduce --out <新的样例目录>
node <Skill目录>/scripts/video.mjs reproduce --profile keynote --out <旧五镜样例的新目录>
```

该命令校验正式基线，复制独立输入，按当前清单导出网页片段，再合成配音、字幕与视频。复现直接使用已有素材与音轨，不再次生图或合成声音，也不依赖旧聊天或 `.tmp` 文件。

## 制作新内容

1. 读取冻结口播、已有音轨及实际词时序，先按 `production.md`「素材选择与素材卡」「分镜与衔接」选择本篇具体素材和信息推进，再填写逐镜卡并适配共用构图。
2. 用 `init --out <新项目目录>` 复制默认叙事样例的可编辑工程，也可显式选择 `--profile keynote`。填写 `templates/production-brief.md` 与逐镜卡，换成本次内容后再交付。修改 `project.json` 的音轨、字幕、时长和镜头、`storyboard.json` 的目的和动作、`storyboard-data.js` 的网页输入，重新设计 `compositions.html` 并把本次素材放进 `assets/`。后两个文件是叙事样例的本地约定，渲染器只认网页函数和 `project.json`。
3. 按素材卡生图、截图或录屏。生图提示包含具体主题、对应镜头、主体进入方向与占比、标题留白、底色、材质、光线和后续裁切；同主体多景别保持身份与材质一致。记录图片来源与实际尺寸。
4. 导出检查帧，核对画面与口播、参考构图及文字避让，再导出片段和成片。

```bash
node <Skill目录>/scripts/video.mjs render-web <项目>/project.json --html <项目>/compositions.html --out <项目>/检查帧 --stills-only
node <Skill目录>/scripts/video.mjs render-web <项目>/project.json --html <项目>/compositions.html --out <项目>/scenes
node <Skill目录>/scripts/video.mjs prepare-clips <项目>/project.json --out <项目>/compatible --plan <项目>/project-render.json
node <Skill目录>/scripts/video.mjs validate <项目>/project-render.json
node <Skill目录>/scripts/video.mjs render <项目>/project-render.json --out <项目>/final
```

网页提供 `readyPromise` 和 `renderScene(sceneId, localSeconds)`。导出器按镜头清单计算时长与离场转场余量，逐帧导出并禁止页面网络连接。`window.PEAKS` 来自本次音轨，`window.MATERIAL_SCENES` 提供镜头起止时间，`project.json` 的 `webInput` 可替换示例的网页输入文字。镜头 ID 与网页渲染分支对应，镜头增减时同步调整。片段路径为 `scenes/clip-<镜头ID>.mp4`。

网页演示使用授权存档或实际录屏，输入重现标明为演示。新的完整网页可按当前任务重新截图，既有存档不代表网站当前状态。

网页视频片段先经 `prepare-clips` 生成标准 High、全范围、短 GOP 的兼容副本，核对帧数、时长与格式后写入新的渲染清单。源片段和原清单保留，音轨内容与计时不变；目标目录和新清单均须不存在。`reproduce` 已自动包含此步。实际编码帧和浏览器颜色仍要核对，不能只比 YUV 摘要。

## 工作台调用

工作台使用原生 Skill 清单。登记名称只改变说明；技能须在引擎实际扫描的目录可见。全局链接安装后，在工作台创作会话的技能清单刷新并选用 `ip-material-video`，提供本次文案、音轨与素材。

在绑定项目的工作台会话中，可用现有 `tuyan_generate_image` 按单张素材卡生成图片，返回的实际图片路径接入本次工程；Codex 会话可用已授权的 imagegen。生成接口、比例与透明背景能力以当前工具实际支持为准，透明图检查真实 Alpha，使用前查看实际图片。原配音直接复用，缺音轨时沿用用户指定的配音方式，不切换音色。

桌面引擎能发现 Skill、工具能导出、用户认可视觉分别记录。当前认可基线可作复现对照；新选题仍检查语义、素材和最终画面，技术回执不替代审美判断。

## 本人音色与费用确认

本人已认可 MiniMax `speech-2.8-turbo` 的克隆音色。新内容沿用该音色和自然语气；中性语气是待试听选项，不能提前声称已改善气声。网页和手绘两类视频共用配音、真实计时字幕与原音频素材。

工作台「制作设置」选择「本人音色 · Turbo」，点击「生成本人配音与字幕」先查看本次费用。只有用户在弹窗中明确确认后才生成；缓存命中时核验并直接复用。尚未确认正式启用时，费用提示包括可能产生的首次音色费。开发、构建和打包授权不等于云端扣费授权，不能由会话代替用户确认费用。

密钥仅在用户发起生成后从 macOS 钥匙串固定记录 `com.xili.minimax.voice`／`default` 取用，启动与费用预览不读取。声音和密钥分别管理，音色编号不表示音色已付费启用；平台音色失效时明确停止，由用户决定后续处理。

当前正式接口关闭末尾节奏提示音，按实际生成的 PCM 样本数安排短句字幕与分镜；不能按字数估算时间。音频缓存区分音色、语气、文案与输出参数。网络中断或结果未知时保留原请求现场，先核对平台记录，不重复发请求。

独立 Codex 会话已有音轨时直接制作。需要新配音时，先取得用户对本次金额的明确批准，再由工作台或本会话调用已连接的现有配音服务，保存任务与收费估算回执；只使用已有密钥连接，不读取或改写凭据文件。已有授权范围内继续生成，无须反复询问相同费用。社区克隆试听脚本仅用于经批准的音色试验，不作为逐篇重新克隆的生产入口。当前密钥连接仅在本人 Mac 验证，其他电脑需单独连接与验证。


## 统一时间轴的技术入口

2026-11-07 接续已批准方案。程序入口为 `compile-timeline`，新内容可以用 `init-content` 建立空工程。技术样片用于检查执行路径，两条独立新选题完整片及质量复验仍未完成。现阶段继续保留已有制作路径和认可范围

新工程先准备自己的冻结稿、实际音轨和可信词级计时，再填写 `timeline.json`。`init-content` 生成的是待填输入，不能直接导出，也不会复制旧选题的正文与素材。`templates/timeline.example.json` 是复用 D04 既有内容的可执行技术例子，依赖本机已登记媒体，不能当作新内容交付

```bash
sh skills/ip-material-video/scripts/video.sh init-content --out <新的内容工程>
sh skills/ip-material-video/scripts/video.sh compile-timeline <工程>/timeline.json --out <工程>/compiled
sh skills/ip-material-video/scripts/video.sh render-web <工程>/compiled/project.json --html <工程>/compiled/compositions.html --out <工程>/compiled/scenes
sh skills/ip-material-video/scripts/video.sh prepare-clips <工程>/compiled/project.json --out <工程>/compatible --plan <工程>/project-render.json
sh skills/ip-material-video/scripts/video.sh validate <工程>/project-render.json
sh skills/ip-material-video/scripts/video.sh render <工程>/project-render.json --out <工程>/final
```

每个输出目录使用新路径。编译器锁定音轨、词时序和素材摘要，检查连续镜头与逐镜旁白实际时段，生成 `timeline.json`、`timeline.js`、`project.json`、`storyboard.md` 和镜内动作预览。帧数按真实音轨向上取整，传给现有合成器的秒数仍保持音轨实际时长

`compiled/preview.html` 用于检查分镜构图与镜内动作，画面在同一时间轴上执行。含转场、字幕、声音与配乐的完整预览位于最终合成输出 `final/preview.html`，两者的检查范围分别登记

局部返修先编译到新目录，网页导出可加 `--reuse <上次网页片段目录>`。只有镜头内容、素材、时点、帧数、画面代码摘要与旧片段文件摘要一致时才复用，变化的镜头重新渲染。共享构图、字体、画幅或环境变化时重新核对复用条件。兼容转码和完整合成仍按原入口执行

## 整篇配音与词级时间入口

已有合规音轨和词级时间直接进入时间轴，无需再次调用声音服务。新增配音沿用已连接的本人 Turbo 音色，命令从工作台源码根目录运行：

```bash
node --import tsx skills/ip-material-video/scripts/narration.mjs status
node --import tsx skills/ip-material-video/scripts/narration.mjs quote --text <纯稿.txt> --tempo 1.25
# 展示本次报价，得到用户对金额的明确批准后才执行 generate
node --import tsx skills/ip-material-video/scripts/narration.mjs generate --text <纯稿.txt> --out <新的声音目录> --quote-hash <本次报价摘要> --approved-max-rmb <已批准金额> --tempo 1.25
```

`status` 和 `quote` 不读取密钥，不发送收费请求。`generate` 使用整篇一次请求，保存原音频和平台原始字幕，再生成实际 WAV 与词级计时。缓存命中时核验摘要后复用。平台未返回真实词级时间、计时与正文不符或请求结果未知时，保留记录并停止，不按字数补造时间，不重复请求

输出为 `narration.wav`、`words.json` 和摘要回执。正式状态目录沿用本机配音状态根，密钥仍由既有钥匙串连接取用，不进入工程。当前只完成无收费模拟检查，新的整篇付费生成与听验尚未实测。字段依据 [MiniMax 同步语音官方文档](https://platform.minimax.io/docs/api-reference/speech-t2a-http) 的 `subtitle_enable`、`subtitle_type: word` 和非流式 `subtitle_file`，实际平台账单另行核对


## 连续样段与审阅恢复

先看 `layout-catalog.md`「参考母版入口」，用正式内容适配母版并完成时间轴。命令从项目根运行，路径可替换为 Skill 的绝对路径：

```bash
sh skills/ip-material-video/scripts/video.sh template-shot opening --out <工程>/opening-shot.json
sh skills/ip-material-video/scripts/video.sh sample-timeline <工程>/timeline.json --from <起镜ID> --to <止镜ID> --out <新样段工程>
```

`template-shot` 输出字体、区域、动作及参考绑定的起点。替换本篇文字和素材，按实际声音调整镜长、事件与 `reviewStates`。`sample-timeline` 先验证原完整输入，再选连续完整镜头；原旁白及已安排配乐按范围截取，不变速、不调用配音服务。词时序、字幕、动作和语义检查帧一同平移，保留内部转场，末镜在样段内收尾。`selection/` 保存选择与验证依据，`project/` 是可移动的样段工程，视频和对照分别位于 `project/output/video.mp4`、`project/review/index.html`。

总览并排显示同一语义阶段的原参考与本片实际编码截图，并保留参考片段和每处转场短片。参考秒数位于该观察窗之内；引用完整视频时，索引 `clipStart` 指定窗口在媒体中的起始秒数，已有截取观察窗默认从零开始。缺少状态配对会明确标记，生成后仍待实际审阅。

已有完整输出工程补做或恢复审阅：

```bash
sh skills/ip-material-video/scripts/video.sh review-timeline <完整输出工程> --out <新的对照目录>
```

该入口核对既有 MP4 与导出回执摘要，仅从现成视频生成对照，不重新渲染。原失败回执保留，新目录另写 `recovery-receipt.json`。编码已完成但后续抽帧失败时，工程状态为 `exported_review_failed`；恢复后仅说明审阅材料已生成，观看、听验与用户认可仍待实际记录。

## 完整工程执行与交付

新内容按 `production.md`「素材选择与素材卡」「分镜与衔接」先组织全片素材和信息推进，再按「共用视觉与整篇制作」及 `layout-catalog.md`「共用视觉样例与选择」适配文字、构图与实际语音事件。需要自定义画面时沿用共用字体和字色，先核对连续样段，再扩整篇候选。

交接给新会话时，锁定原稿、音轨和词时序，说明可用的素材、截图或生图工具及本次授权范围。新会话先看全片需要出现的对象与变化，再按内容准备场景图、页面、操作过程及文字；既有文档只承担其对应的信息任务。素材准备按「制作新内容」「工作台调用」执行，构建入口消费准备好的素材。

视觉返修先按 `production.md`「原参考、分镜与成片对照」重排画面，沿用已锁定的音轨与真实词时序。保留重点字色、镜内变化和前后衔接的独立设计记录。

施工入口为 `build-timeline`，以已锁定的音轨和词时序为输入，不调用生图或配音收费服务。命令从同一时间轴依次完成输入归档、编译、网页片段、兼容处理、完整编码与交付文件：

```bash
sh skills/ip-material-video/scripts/video.sh build-timeline <工程>/timeline.json --out <新的完整输出工程>
# 局部返修时可增加 --reuse <上次 generated/scenes 目录>
```

完整输出工程的根目录 `timeline.json` 为可编辑入口，`input/` 保存旁白、来源时间轴与输入摘要，`generated/` 保存词级计时、素材原件、分镜和网页；`assets/prepared/` 保存兼容片段。音频与素材路径均指向该工程内文件，复制整个工程后可按根时间轴继续制作。原始外部媒体不删除

时间轴可填写 `compositionPath` 和可选的 `compositionSha256`，使用本次自定义 HTML 画面。HTML 从同目录 `timeline.js` 读取计时与已登记素材，内联自身绘图代码，提供 `readyPromise` 和 `renderScene(sceneId, localSeconds)`；归档时源码保存在 `input/compositions.html` 并成为实际渲染入口。相同输入的局部重绘继续使用既有摘要复用机制。

可选 `visualReview` 提供 `designPath`、`referenceIndexPath` 和 `fonts`：前两者分别指向独立设计 JSON 与实际参考索引，路径相对于输入时间轴；`fonts` 如实记录字体家族、来源及渲染环境。字体条目填写 `path` 和 `sha256` 时，文件核对后归档到 `generated/fonts/`，字体摘要参与片段复用判断；自定义 HTML 按改写后的路径加载。参考索引沿用 `cues` 中的 `referenceId/frame/clip` 及媒体摘要。程序归档设计和本片选用的参考媒体，工程移动后仍可定位。系统字体的跨机器效果仍需实测。

导出后打开 `review/index.html`。总览从最终编码视频抽取各镜阅读帧、内容事件前中后状态和动画关键状态，另导出每处转场的前后连续短片。`review/review.json` 登记源视频与设计摘要、图层样式变化、缺失动作、参考配对及逐镜审阅状态。脚本只提取和定位问题，视觉、动态、听验与用户认可仍待实际审阅。

已有成片可单独生成总览，无需重新配音或重渲染：

```bash
node skills/ip-material-video/scripts/visual-review.mjs --timeline <工程>/timeline.json --video <工程>/output/video.mp4 --out <新的对照目录> --design <独立设计.json> --reference-index <参考索引.json>
```

`output/` 包含 MP4、完整声画预览、可见字幕、独立音轨、`cover.png` 和 `publish-copy.md`。时间轴可选 `delivery` 中指定标题 `title`、正文 `body`、标签 `tags`、封面镜号 `coverShot`；正文未提供时交付文件明确标记待确认，不补造发布稿

`review/frames/` 保存从最终编码视频提取的检查帧，`review/review.json` 保存每镜请求帧与真实编码帧、参考 ID、实际听看与用户认可的待填写记录。非整帧音轨的最后检查点映射到真实视频末帧。根 `receipt.json` 记录成功阶段和真实文件摘要；中途失败保留已生成材料，不把计划或空记录标为通过。完整片质量仍按原方案逐段核验，程序导出不能代替认可
