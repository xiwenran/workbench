# 视频制作模块：实现与验收记录

更新时间：2026-10-24。接单来源是 teacher 项目的会话 `01a1690a-11ff-7932-a0e7-ad88132c082b`。用户已明确授权完整方案写入 Obsidian 后施工，并再次明确要求「新建 xhsbj 施工聊天继续」。本文件保留接续合同与验证依据，当前状态以 `docs/roadmap.md` 的 `[video-production-20261023]` 为唯一入口。

## 当前施工状态（2026-10-24）

2026-10-25 按原流程返工：此前拆开生成头、身体与手臂的角色 v2 已被用户否决，不作为可用交付。现改用完整角色及其接触情境同图生成，按原 B1 的完整姿态精灵与 `from/to` 编排翻页、指页、递纸和核对，未见此前拼装断颈、多余手臂和截断桌脚。手绘补齐原版汉字笔顺字库及 Arphic 许可，先书写标题，再将完整主体逐部位描线填色，实际画速无压缩，画完退出手并保留观看时间。科普扩展固定声明式结构、弹簧、管线、灯泡与状态联动，RAG 片明确将资料装置作为类比，实际显示抽选、分路输入、回答输出和引用回原文。全部经工作台业务服务实际走通素材导入、短样、确认和整片导出；文件存在和技术通过不代表用户已认可原版复刻质量。三条本次片长约 33.83／127.20／31.97 秒，业务回执 `.tmp/video-replication-20261025/business-*.json`。声音尚未实际听音，不声明自然度通过。

生成入口同步改为完整角色与完整接触情境，成图后校准完整姿态裁区；不再引导分别生身体零件拼人。新图校准与重开恢复绑定实际素材摘要，开始下一张图片时清除上一张遗留的校准阶段。原生动作音效、线条、下划线和粗体已接入，科普仍只解释固定代码允许的有界数值 JSON；不执行模型给出的 JavaScript、网页或任意 SVG。真实配音已存在时，后续视觉分镜保留旁白和实测时长。

2026-10-25 语境插画抠图：按用户标图要求，用原生 imagegen 去除素材板的外部白底，保留人物、书架及物件内部白色。透明 PNG 已作为独立语境素材登记到原视频项目，四个镜头重走短样确认和正式导出，完整解码通过，旁白解码摘要与原片一致。视频、封面和透明原图已更新到最终交付目录，旧版保留。本次只更换业务素材，无需重新打包应用。回执 `.tmp/takeover-20261024/cutout/`。

2026-10-25 安装收口：包含封面修复的 `v1.1.0 (806d8c8)` 已正式安装并正常退出重开，服务健康与随包资源完整性验证通过，Mac 分享包 CRC 与交付副本摘要一致。旧安装保留在 `.tmp/protection/final-mac-806d8c8-20261025/work/backup/工作台.app`。最终交付目录为 `~/Downloads/_temp/IP内容实操/最终交付-20261024/`，三条成片、修复封面和分享包均已核对。下文旧阶段的「正式 App 未安装」描述已被本条取代；完整听音、参考风格认可和 Windows 实机仍无完成证据。

2026-10-25 接续核验：三条约 34 秒成片已在关联 IP 项目的最终交付目录正式导出，`formal-*.json` 与实物摘要一致，旧文下方的「尚未正式导出」不再适用。手绘封面原固定取 0.8 秒，实际仍在描线，现改取首幕绘制完成后的停留画面。整片重新渲染与完整解码通过，MP4 摘要不变，封面已目视核对完整插图及持笔手部退场。证据为 `.tmp/takeover-20261024/handdraw-cover-fixed/report.json`。未实际完整听音，不声明配音自然度通过；当前三片也不代表已达到上游完整视觉表现。后续验收使用文件与脚本，按用户要求停止 Computer Use。

三模板已由同一业务服务生成各自的原生清单。角色模板使用 Autopilot，支持独立姿态与道具图层、裁区和动作关键帧；手绘保留真实 draw-v2 描线、填色、持笔手部与画完后的停留，可把语境图与关键对象分别呈现；科普使用 Anatomy 构件，支持按旁白时点发生的信息流与确定性运动。镜头素材保持比例，短样在完整镜头边界结束。

已修复四项正确性缺口：短样确认包含素材、字体和渲染资源的实际摘要，正式渲染前后复核；视频任务可重开核对原模型请求，逐张完成的素材立即保存；上传时检查音频流及完整解码、图片尺寸与解码；整段任务持有跨执行端占用锁，只回收同机已退出的登记。启动响应丢失时，仅在原生记录中存在唯一新增回合且用户输入完全匹配时认领，不盲目重新生成。

占用锁约束本服务及遵守同一协议的执行端，不是禁止任意外部文件编辑的操作系统权限。迟到结果会核对内容版本，生成文件另有独立回执；旧结果不写入新版本的分镜。

系统中文配音已在 Mac 实测。逐句生成 24 kHz 单声道 PCM，以真实采样数产生字幕边界、镜头时长和完整母带，相同稿件可复用缓存。当前 Mac 声音为系统 Tingting，Windows SAPI 适配仅有代码，仍待实机。此处是句级同步，未声明逐字对齐或自然度验收。导入已有旁白和 SRT 继续保留。

视频主创接入现有完整会话组件，文本讨论、生成分镜沿用本视频主创线程。讨论建议通过「按会话更新分镜」采用，制作期间串行，模型与权限保持绑定。参考素材从视频工作区添加；未添加角色参考时，先读取已核对的公开图集封面并校验摘要，再将真实图片传给生图。来源为 `vendor/video/character-references.json`，参考图仅在运行时下载，不把第三方角色图片放进仓库。内容雷达已保存结果可作为视频来源，没有正文的记录明确不可采用；新采集仍在内容雷达执行。知识取材使用当前区、指定章节或明确摘录，生成前复核来源版本。

Mac 视频组件已有独立构建入口 `scripts/prepare-video-runtime.mjs`。固定 Canvas 0.1.100、FFmpeg／FFprobe 9.0 和 9 个 Python 依赖，复用随包 Python 3.13.17，下载摘要由 `vendor/video/runtime-lock.json` 固定，保留许可证。当前 SciPy wheel 要求 macOS 14 或以上。用户于本聊天明确批准 4 个既有保护打包文件的视频接线；固定清单外文件仍拒绝，165 个原生文件已核对签名，其中 8 个原先未签名的库完成补签并登记前后摘要。没有降低 AI 权限或修改全局 Hook。

### 已有实物与验证

- 同一业务服务的三条中文有声工程片均约 12.45 秒，包含字幕、短样确认、整片及完整解码，根索引为 `.tmp/video-20261023/runtime/service-probe-dd61d22b-f2bc-4894-b616-f9d2d25e841a/receipt.json`。它们使用测试图形，不是用户业务样片。
- 移除 Homebrew 路径后，独立随包组件已分别重新编码三模板，索引 `.tmp/video-20261023/packaged-receipt.json`。科普局部改标签后，图像和配音素材不变，视频摘要实际变化，证据 `.tmp/video-20261023/partial-edit-receipt.json`。
- 最终资源目录为 `.tmp/video-20261023/final-runtime/`，共登记 3,074 个文件，签名前清单为 `.tmp/video-20261023/final-video-pre-sign-manifest.json`。补签后的三模板再次实际编码、解码，科普同时验证配图与构件布局，索引 `.tmp/video-20261023/final-runtime-receipt.json`。没有据此宣称正式 App 已安装。
- 配音实测同时核对有效 WAV、字幕末尾与 PCM 样本数、再次生成的缓存命中，入口 `VIDEO_LIVE_SPEECH=1`。生成速度和声音自然度没有用户验收。
- 隔离浏览器窗口已检查三栏、模板下拉、Esc 关闭及手绘选项。真实媒体读回时长为 12.466667 秒、无媒体错误，播放操作已触发。该窗口使用真实视频服务与工程项目，未连接模型，不代替正式 Electron 安装验收或完整播放听音。
- 视频专项检查、核心类型检查与网页构建的最终回执见本轮日志。完整会话组件的 5 项失败，在只移除本轮视频接线的临时基线上同样复现，未扩修；桌面类型检查还报告知识库模块已有的 `markdown-it` 声明缺失。

### 三类样片打磨（2026-10-24）

本轮按用户纠正同时处理角色讲解、手绘讲解和原理科普，复用已生成文稿与旁白，完成新的中文有声短样。新版角色使用平涂轮廓素材板，把角色、姿态、问题纸、资料纸与答案卡分开移动；第三幕有两路独立输入。手绘缩小手部并避开字幕，首帧保留语境内容，旁白窗口内真实描绘关键对象；整幅复杂图画不完时不降低 draw-v2 质量条件。科普按实际旁白时点连接问题、资料、模型和答案，修复构件越界及文字重叠，整幕使用固定安全投影。

新样片与逐幕截图保存在 `.tmp/video-polish-20261024/`，关联 IP 项目的同名临时目录保存可播放副本及 `preview/receipt.json`。三条时长分别为角色 33.83 秒、手绘 33.57 秒、科普 33.63 秒，均已完成编码与完整解码。手绘第三幕裁掉机器人残边，末幕改用纯答案卡，独立语境素材仍须属于本视频，并计入确认摘要；修改其字节后会拒绝沿用原短样确认，项目外及符号链接路径有直接拒绝用例。

最终样片回执：

- 角色：`characters-fee8737f-6142-439b-9708-2abbe7e109ea/receipt.json`。
- 手绘：`handdraw-94fdb3ee-725d-4bcf-95c1-7ed2a6372607/receipt.json`。
- 科普：`science-81ce7638-b514-44bd-bf9f-fd4062793cd4/receipt.json`。

上述路径均相对于 `.tmp/video-polish-20261024/`。本轮统计与视频 85 项定向检查中 83 项通过、2 项按环境跳过；最后手绘增量另跑 15 项，13 项通过、2 项默认关闭的实渲染检查跳过，实际新版 MP4 另有完整解码证据。核心类型检查及隔离网页构建通过；独立定点复核未发现新增语境素材的路径或指纹阻断。此处证明新版已产生和关键画面已核对，不代表用户已认可原参考风格或配音自然度。正式打包安装与 Windows 验收仍统一后置。

### 真实模型样片与恢复

三模板已分别用真实 `gpt-6.1-sol / low` 生成 RAG 主题的两轮旁白与分镜，角色和手绘各生成两张图，使用真实中文配音和字幕完成短样。角色约 33.83 秒、手绘约 33.57 秒、科普约 33.63 秒，均完整解码通过。统一索引为 `.tmp/video-20261023/live-samples-receipt.json`，保留各视频摘要、制作回执及恢复回执。角色使用实际参考图，手绘在同一主创线程读取实际成图后校准语义分区，校准重试复用原图与原配音。科普保留真实构件运动，标题采用视频主题，标签有避让和引线。已检查角色封面、手绘 8 秒画面与科普封面，不替代完整听音及用户质量判断。

角色与手绘各使用一个主创线程和一个生图线程，科普使用一个主创线程；角色主创两轮累计输入 75,357 token，其中缓存输入 37,120，生图线程累计输入 214,927，其中缓存输入 179,200。以上为实际线程快照，没有无复用对照，不能据此声称节省比例。新执行端已只读恢复原文稿、分区与图片回合，恢复调用仅含 `thread/read`，恢复图片摘要与原登记一致，没有重复发送。恢复日志为 `.tmp/video-20261023/live-recovery.log`、`live-science-recovery.log`、`live-handdraw-recovery.log`。

真实验收定位并修复两项视频问题：新线程首轮不能恢复尚未落盘的 rollout，现直接核对创建响应，后续回合仍恢复并核对权限；PCM 字幕末尾与 FFprobe 六位小数时长存在不足一微秒的舍入差，现仅容许一微秒，真实越界仍拒绝。手绘校准作为独立登记的原文本回合恢复，校准失败后保留已完成图片，再次制作不重复生图。

此前原生路由发现、账户额度读取与运行包来源检查曾阻塞。账户定点修复已获本聊天批准，运行包兼容由并行会话提交 `08cccdc`：仅识别看板退役前的精确来源组合，未改写已安装规则或接受其他未知摘要。新线程修复为 `5d95e9e`，视频主体为 `3a8a126`。旧诊断 `.tmp/video-20261023/hook-contract-diagnostic.json` 记录的是修复前状态，不作为当前阻塞。

当前日志为 `.tmp/video-20261023/account-service-diagnostic.log`、`live-model-probe-final.log` 和 `live-model-installed-hooks.log`。此前测试进程停止时还遇到 `kill EPERM`，没有将该异常写成原生进程回收已通过；渲染器所属进程回收的既有独立证据仍单独保留。

本轮最终检查：视频与账户共 56 项，54 项通过、2 项需显式启用的系统配音／渲染实测在默认检查中跳过。系统配音此前已实测，本轮另启用 PCM 舍入差渲染检查，正常成片通过，超出时长 0.02 秒的对照被拒绝；三模板真实样片也已实际渲染。打包脚本 10 项通过，核心类型检查和网页构建通过。日志分别为 `.tmp/video-20261023/video-final-current-tests.log`、`pcm-rounding-tests.log`、`package-closeout-tests.log`、`check-final-current.log` 和 `build-web-closeout.log`。

分发边界独立检查曾复现「额外源码自动登记后被允许」的问题，现已固定 51 个视频源码资源名称，构建复制前与保护检查分别核对，拒绝缺项、额外文件和来源链接。构建前拒绝路径、自登记 `extra.ts` 仍拒绝的回归检查已通过，既有最终资源清单也通过固定源码子集检查。签名前后摘要与原生文件变化检查未发现其他可复现阻断，没有重新制作正式包。审查实际模型与档位缺少可回读证据，仅记录工具请求和独立回执。

### 尚未完成

三条真实模型样片仍待完整播放听音与用户质量判断，正式 App 打包安装及 Windows 视频实机尚未完成。按用户最新安排，正式打包、安装、分享包和 Windows 验收集中到阶段完成后统一执行，由「工作台会话协作施工接续」汇总，本轮不重复制作正式包。受控中断与异常启动响应的恢复有定点检查，真实回合已验证完成结果的只读恢复，尚未人为中断真实生图来验证未知结果路径。

## 用户已经确认的目标

首版采用本地自动成片，不接按视频片段收费的 AI 视频 API。尽可能复用三个上游项目：角色讲解使用草地牛＋水豚噜噜替换原火柴人；手绘保留现有表现，按内容增加图片；原理科普采用简明版，服务 AI IP 和自媒体。

图片按内容需要由 Codex 生成，不预设固定张数，不限制为少量姿态反复使用。角色参考由执行者自行网上搜索，用户已明确说公开图片很多，不再要求用户提供路径或自行新设计取代原角色。

业务流程已经批准：平台候选选题 → 选定角度 → 检索 Obsidian 相关资料 → 补查当前事实 → 文稿与内容分镜 → 选择模板及画面细化 → 短样预览 → 完整视频。优先使用本人知识与真实案例，缺少事实不能编成亲历。平台采集和手动导入分开标能力，TikHub 本机配置未找到，不成为本地制作前置条件。

Echo 的优化重点是控制新建原生模型线程次数，减少反复加载全局规则。保留当前已授权规则、Hook 与权限，不自动精简规则。不把线程复用描述成规则仅消耗一次 token；用真实线程数、输入和缓存输入数据判断节省。同线程串行，按需少量专用生图线程，固定本地程序不新建模型会话。

工作台现有模块 Windows 稳定性与视频专项分开；视频 Windows 实测后置，从开始保持跨系统结构。其他会话正在处理 Windows 融景，不重复或覆盖其工作。

## 完整方案与源材料

完整方案及八项常规自审修订，已追加到 `~/Obsidian/PersonalWiki/方案/工程项目/xhsbj-个人内容生产工作台.md` 的第二十九节「视频制作模块完整方案与审查结论（2026-10-23）」。已用受控 capture.py 追加，166行，读回确认正文完全匹配且章节只有一处。只读该节，不全文重读约200KB历史。PersonalWiki 未推送，由用户手动 sync.sh。

原预览正文：`~/teacher/.tmp/obsidian-capture/video-module-20261023.md`。正式方案不依赖此临时副本，跨项目读取不必作为续接前提。

上游来源、固定提交和授权保留在 `vendor/video/upstream-lock.json`、`vendor/video/README.md`。三份用户 PDF 正文和静态配图已经读过，动态视频并未完整播放；无需再次全量读取或重新调研同一材料。

## 本轮已落地的文件

| 文件／目录 | 实际内容 |
|---|---|
| `packages/core/src/video-types.ts` | 视频、分镜、素材、任务与输出类型 |
| `packages/core/src/video-workspace.ts` | JSON项目清单、修订号、资料及知识引用、分镜规划、生图、素材导入、SRT、短样确认与导出业务 |
| `packages/core/src/video-model-sessions.ts` | 按projectId＋purpose持久化原生线程，串行与requestId幂等，规则绑定恢复、参考图、取消及未知结果阻断 |
| `packages/core/src/codex-native-workflow.ts` | 新增显式视频会话入口；原text/image默认行为不变；视频分支允许经校验的自身cwd回收图片 |
| `packages/core/src/video-renderer.ts`、`video-runtime.ts` | 声明式三渲染器入口、输入路径检查、独立批次、进程取消、哈希缓存、ffprobe及完整解码 |
| `scripts/video/`、`vendor/video/` | 固定上游的最小运行资源与薄适配，不执行输入的任意JS或Shell |
| `server/src/routes/videos.ts` | 受现有本机会话保护的CRUD、生成、上传、预览确认、媒体单范围读取等接口 |
| `web/src/components/modules/VideoModule.tsx`、`video.css`、`web/src/lib/video-api.ts` | 项目跟随、视频列表、资料与知识搜索、分镜编辑、逐幕生图／导图、配音字幕导入、短样确认及下载 |
| 对应模型、渲染、路由和组件测试 | 直接测试，无真实付费模型请求 |

父会话仅在共享文件做以下接线：

- `server/src/local-service.ts`：两条video import、构造VideoWorkspaceService、注册createVideosRouter、两处dispose。
- `web/src/App.tsx`：VideoModule与CSS import、video模块联合类型、videoVisited、导航按钮与挂载区域。
- `web/src/components/ModuleIcon.tsx`：video图标。
- `package.json`与`package-lock.json`：固定依赖 `@napi-rs/canvas@0.1.100`，通过项目内npm install --ignore-scripts安装，没有全局安装。
- `docs/roadmap.md`：新增本专项段落，其余段落不归本轮。

`vendor/video/fonts/`由父会话补入现有OFL中文字体及官方许可证：霞鹜文楷与Noto Sans SC静态400字重。其清单在同目录manifest.json，避免分发Mac系统商业字体。

## API与运行合同

模型入口：`workflow.createVideoModelSessions({stateDir})`，然后 `sessions.text/image({projectId,purpose:'creation'|'image',cwd,taskId,requestId,prompt,referenceImagePaths?,signal?})`，返回 `{threadId,turnId,requestId,value}`。同requestId复查原回合，不自动提交新请求；明确下一轮才换ID。服务当前用 `${workbenchProjectId}:${videoId}` 作为模型隔离键。

渲染入口：`renderVideo({projectRoot,manifestPath,renderer?,runtimeRoot?,runId?,previewSeconds?}, signal?)`。`renderer`为autopilot／handdraw／anatomy，默认autopilot。结果包含videoPath、coverPath、subtitlePath、reportPath、duration与cacheHit。详细清单格式见 `vendor/video/README.md`，不要凭本摘要猜字段。

本地项目目录为已登记工作台项目下 `video/<uuid>/`，持久化project.json与assets、生成记录和renders。API位于 `/api/videos`，前端客户端与路由已经相互对应。

## 交接时的验证证据（2026-10-23）

父会话集中重跑：

```sh
node --import tsx --test packages/core/src/video-model-sessions.test.ts packages/core/src/codex-native-workflow.test.ts packages/core/src/video-renderer.test.ts server/src/routes/videos.test.ts web/src/components/modules/VideoModule.test.tsx
```

39项通过、0失败、0跳过，日志 `.tmp/video-20261023/final-tests.log`。含一个通用选择控件在测试DOM中的NaN left警告，尚未以真实浏览器确认是否出现；不要写成窗口验收通过。

父会话最后运行 `npm run check` 成功，`npm run build:web` 成功。网页构建仍提示大chunk，未扩大范围优化。单独web tsconfig此前有大量其他施工/既有类型诊断，不把上述检查扩大成全部检查通过。

三条工程短片均真实编码、ffprobe检查、完整解码并复用缓存；使用公开上游或合成测试素材，是工程证据，不是草地牛／噜噜的业务样片，也没有实测真实模型token消耗：

- Autopilot：`.tmp/video-20261023/runtime/autopilot-sample/renders/51d409a97b29bfe8f5831288d3bb04088a86a1982cf72107cf4af34124e6edcc/a0b85750-0f78-4a99-acaf-2cb8fe5354b0/`
- Anatomy：`.tmp/video-20261023/runtime/anatomy-sample/renders/9aa2254488200258cf395ab7e1f6fb1d3f7a1d01b10f6ba6b9d11780581a0b10/9095c934-d5ac-4b36-8647-e866b10048b0/`
- 手绘：`.tmp/video-20261023/runtime/handdraw-sample/renders/470e0d73fdfcc5d91c3d9b0d036e8ca447fd42a2a9d1df8b4bd5679e5a883fae/48e5d584-5d99-49d8-b213-e5cd001300b5/`

每批含film.mp4、cover.png、captions.srt和report.json。取消证据 `.tmp/video-20261023/runtime/cancel-sample/cancellation-receipt.json`，本批Node＋FFmpeg从2个进程归零。渲染worker核对36个vendor来源文件SHA一致。运行临时目录约381MB，含公开上游副本和有效制作证据，接续期间保留，不擅自清理。

## 交接时待办快照（当前状态以上文为准）

1. **三模板业务接线未完成。** `video-workspace.ts #manifest` 当前明确只允许characters；手绘和科普运行器有工程样本，但还未由分镜流程生成相应清单。手绘目前复用真实draw-v2，完整分部件设计和可见手部配置仍需接入。Anatomy薄适配目前只有box/cylinder及位置关键帧，不是完整原版能力。
2. **真实模型与用量未测。** 持久化和接口测试使用伪客户端，须在已连接的工作台环境真实触发文稿、生图、参考图、重开恢复与用量读取，不读取或复制凭据，不把本聊天能生图等同工作台已验收。
3. **自动配音与对齐未接。** 当前只导入已有音频和SRT，镜头时长需人工设定且合计必须等于实测旁白。需要选定并实测一条声音路径，取得时间戳。尝试本机3900端口未得到可用服务结果，不应假定VoiceStudio已配置。
4. **断点恢复还不完整。** 模型层相同requestId可复查，但视频业务没有recover入口。重开后running/unknown可能阻塞；生成过程的阶段登记和多图已完成资产恢复需要接上，不能简单清状态然后新ID重跑付费请求。
5. **确认指纹存在待修缺口。** 服务的preview批准目前按manifest JSON指纹，外部改动同路径资产或字体后可能不改变该指纹，应将实际输入摘要纳入确认，并在最终渲染前复核。
6. **音频上传验证待加强。** 当前按扩展名接受音频，直到预览才ffprobe检查，应在上传阶段有界检查并给出真实错误，不能把任意.wav字节登记为有效配音。现有图片检查也只是文件头，实际可解码性需要验证。
7. **状态与锁需要复核。** 父会话已区分模型提交前失败、完成后解析失败和结果未知，仍需针对前置拒绝路径补测试；`.write-lock`是短时文件锁，崩溃后残留处理和跨执行端整项目占用未完成。
8. **UI尚未真实窗口验收。** 已接App，但现在是表单式工作区，完整创作会话体验、任务恢复和用量展示仍待连接。现有图层动作很基础，不能将实际角色成片质量视为80分。
9. **选题入口尚未连接自动获取。** 现在可以保存来源文字和URL、搜索引用知识库，URL未自动抓正文，内容雷达结果未直接交接。知识引用目前read整个选中Markdown，需按方案明确current/段落与必要摘录，不放大已有授权。
10. **桌面打包未接。** `scripts/video`、`vendor/video`、Canvas原生依赖、Python／FFmpeg运行资源需要进入正式构建并校验，local-service应把runtimeRoot传给渲染器。未替换/重启正式工作台，Windows未测。
11. **角色参考尚未取得。** 搜索连接器传输失败、IAB启动超时、Google提取遇验证页，Bing结果未可靠定位角色。用户要求自行公开搜索，继续尝试正常来源，不要求用户重复交图，不凭名称猜形象。

优先先修确认指纹、恢复、素材验证等直接影响正确性的缺口，再接三模板业务/音频，并做真实模型短样与窗口验证。只处理本目标必要范围，其他模块旧问题单独简报。

## 并发施工和Git边界

本轮开始HEAD为 `050788a3433ad3da9715db675ee6539c96130b96`，准备交接时其他会话已推进到 `a4c89c7a084307a1e53b8bd534b795c8cc6a5767`；不要假定HEAD冻结。整个工作区一直有别的施工，不能git restore/reset/clean，也不能整仓或整共享文件stage。

其他工作包括conversation-service/types、Echo任务与规则运行包、知识库编辑、desktop main/preload、协作组件、README与其他roadmap段落等。父会话没有改这些非接线内容，也没有把它们纳入本批提交。具体文件快照见 `.tmp/video-20261023/handoff-manifest.json`；shared App/local-service/roadmap按上述video块拆分。

本轮尚未commit/push：正在按用户要求将未完成施工交给新项目聊天，且共享文件混有其他改动。后续完成验收后仅提交本轮文件及共享文件对应修改块，按现有规则脱敏并push当前upstream，不带入其他会话提交或未提交内容。

原teacher会话与其三个子代理均停止本轮写入后才创建新聊天，避免交接后双写。无需向原聊天发送消息；新聊天由用户继续使用。
