# 新会话与工作台复用

## 已认可基线

2026-10-30，用户认可 16.572 秒、五镜头的版本。正式资源在 `../assets/keynote-reference/`，包含原样片、原配音、分镜、网页源文件、两张生成图片、网页存档及完整提示。`baseline.json` 记录每项摘要和认可范围。媒体保留在本机，Git 只保存工具、模板源码和摘要；仅克隆仓库还需补齐登记的媒体。

复用的是原文、实际工具、作品和结果之间的关系，以及主体切边、大字留白、明暗章节、同主体特写、主图带动辅助格的排版。新选题重新选主体和画面，不固定使用耳机或这条口播。图片从分镜的用途、景别、留白与动作要求生成，生成文字交给网页排版。

## 原样复现

从原生 Skill 清单取得本 Skill 的文件路径，在相同目录找到 `scripts/video.mjs`。入口先解析真实路径，支持全局软链及任意当前工作目录。

macOS 工作台优先使用 `sh <Skill目录>/scripts/video.sh`，后面参数相同。它在图形界面精简环境中定位已有 Node，再进入同一制作入口，不加载终端登录配置或安装依赖。直接 `node` 可用时也可执行下列命令。

```bash
node <Skill目录>/scripts/video.mjs doctor
node <Skill目录>/scripts/video.mjs reproduce --out <新的样例目录>
```

该命令校验正式基线，复制独立输入，按当前清单导出网页片段，再合成配音、字幕与视频。复现直接使用已有素材与音轨，不再次生图或合成声音，也不依赖旧聊天或 `.tmp` 文件。

## 制作新内容

1. 读取完整口播和已有音轨、实际计时字幕，按语义写分镜表。每镜说明内容目的、参考构图、主素材、起止构图、动作与下一幕的关系。
2. 用 `init --out <新项目目录>` 复制可编辑工程。此时是已认可样例副本，先换成本次内容，再用于交付。修改 `project.json` 的音轨、字幕、时长和镜头，重新设计 `compositions.html`，把本次素材放进 `assets/`。
3. 按素材卡生图、截图或录屏。生图提示包含具体主题、对应镜头、主体进入方向与占比、标题留白、底色、材质、光线和后续裁切；同主体多景别保持身份与材质一致。记录图片来源与实际尺寸。
4. 导出检查帧，核对画面与口播、参考构图及文字避让，再导出片段和成片。

```bash
node <Skill目录>/scripts/video.mjs render-web <项目>/project.json --html <项目>/compositions.html --out <项目>/检查帧 --stills-only
node <Skill目录>/scripts/video.mjs render-web <项目>/project.json --html <项目>/compositions.html --out <项目>/scenes
node <Skill目录>/scripts/video.mjs validate <项目>/project.json
node <Skill目录>/scripts/video.mjs render <项目>/project.json --out <项目>/final
```

网页提供 `readyPromise` 和 `renderScene(sceneId, localSeconds)`。导出器按镜头清单计算时长与离场转场余量，逐帧导出并禁止页面网络连接。`window.PEAKS` 来自本次音轨，`window.MATERIAL_SCENES` 提供镜头起止时间，`project.json` 的 `webInput` 可替换示例的网页输入文字。镜头 ID 与网页渲染分支对应，镜头增减时同步调整。片段路径为 `scenes/clip-<镜头ID>.mp4`。

网页演示使用授权存档或实际录屏，输入重现标明为演示。新的完整网页可按当前任务重新截图，既有存档不代表网站当前状态。

## 工作台调用

工作台使用原生 Skill 清单。登记名称只改变说明；技能须在引擎实际扫描的目录可见。全局链接安装后，在工作台创作会话的技能清单刷新并选用 `ip-material-video`，提供本次文案、音轨与素材。

在绑定项目的工作台会话中，可用现有 `tuyan_generate_image` 按单张素材卡生成图片，返回的实际图片路径接入本次工程；Codex 会话可用已授权的 imagegen。生成接口、比例与透明背景能力以当前工具实际支持为准，透明图检查真实 Alpha，使用前查看实际图片。原配音直接复用，缺音轨时沿用用户指定的配音方式，不切换音色。

桌面引擎能发现 Skill、工具能导出、用户认可视觉分别记录。当前认可基线可作复现对照；新选题仍检查语义、素材和最终画面，技术回执不替代审美判断。
