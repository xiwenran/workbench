# 参数化构图库

## 共用版式与风格切换

版式与风格分别登记。`stylePreset` 可在时间轴顶层指定，并按镜覆盖；当前值为 `apple` 和 `handdraw`。未指定时保留既有工程的渲染行为。初批共用版式如下，换风格时对象角色、裁切、空间关系和事件时间保持一致。

| 版式 | implementation | 对象角色 | 理解任务 |
|---|---|---|---|
| 双栏对照 | difference | title、两项 item、两项 label、result | 对照两种做法或前后结果 |
| 步骤流程 | journey | title、2—4 项 item 或图片、对应 label、result | 说明先后动作和各步交付 |
| 整页＋局部 | input | title、hero 原图、detail 同图裁切、label、result | 先定位真实界面，再读关键局部 |

`runtime.js` 的 `layoutSlots` 唯一维护槽位；预设只维护字体、层级、颜色、纸面和描绘。`rect` 可为本镜调整槽位。文字先按实际字体换行，再在最低阅读字号内适配；仍放不下则缩减文字或扩区域。标题与正文分别使用字重，避免所有文字同样粗大。

苹果式使用本机 PingFang SC 的 Regular/Medium，通过 `FontFace` 显式加载为 `Video PingFang`。手绘笔记使用工程字体清单中的 `Video WenKai`，字重 400。`player.js` 等待字体加载，失败直接报告；`window.fontProof` 保存载入来源与状态，实际缺字另看成图。手绘为真实截图配逐笔线条、连接和批注，完整 IP 插画描绘仍用专用手绘制作包。

工程字体示例：

```json
{"stylePreset":"handdraw","fonts":[{"family":"Video WenKai","weight":400,"path":"fonts/LXGWWenKai-Regular.ttf","sha256":"填写实际文件摘要"}]}
```

手绘边线的 `advance` 或 `reveal` 事件明确开始和结束帧，结果下划线用 `highlight`。镜内进入、聚焦和位移继续使用原事件与动画字段。参考索引中的认可范围仍按实际记录解释，切换风格后的成品须看同阶段截图与连续样段。

## 共用视觉样例与选择

`assets/scene-library/runtime.js` 统一实际字体、字重、文字层级、局部渐变、图像比例和事件执行；同目录 `index.html` 用既有 D04 页面与场景演示 13 种构图，可播放和拖动。先查看与本镜理解任务对应的样例及原参考，再填写本片的文字、真实素材与动作时点。该样例属于实现检查，不计作新选题或审美认可。

## 参考母版入口

`catalog.json` 中的 `template` 绑定可编辑原样例、当前运行实现摘要、实际认可样片及语义状态。当前先提供 `opening`（两行大字与声场）和 `appfan`（主页面与侧页面）两个可调用起点，命令 `template-shot` 输出可编辑镜头。其他构图继续保留，按信息任务选择后先做连续样段。

母版源为 `assets/narrative-reference/compositions.html`，参考为同目录 `accepted.mp4` 的实际片段；`N01/N02` 分别对应开场和页面出场，区别于完整片 `R01–R08` 观察窗。构建时自动归档这两段引用的视频及摘要。保留字号层级、主体比例与主次关系，替换本篇文字和素材，按真实旁白填写事件与状态的全片绝对帧。文字放不下时先按意群调整结构，再做样段对照。

当前母版属于有源绑定的适配实现，尚未取得新片质量认可。索引中的原样片认可、适配状态与独立整片复验分别记录。实现摘要变化时重新核对绑定和受影响样段，`production.md`「连续样段与冻结」说明裁定与复用范围。

共用文字采用原生 PingFang SC，默认字重 600，正文与来源按样例分别使用 500、400。开场默认 146 像素，大字判断末行 128 像素，对照标题 96 像素、页面标签 35 像素、来源 22 像素，数值对应不同承载关系。当前内容变长时先按语义拆行或改变构图，再核对手机上可读的比例。显式 `fontPx/fontWeight/rect` 调整属于本片适配，需在实际画面中核对。

强调文字填写 `color: "accent"` 或按真实语音安排 `highlight`；渐变在本图层范围内生成。图层自身的入场事件优先于通用入场，后出现的内容可与场景开头的主体分别计时。语义流程与对照以直接排版建立关系，图像与材料保留其真实身份和比例。整篇组织与集中审阅见 `production.md`「共用视觉与整篇制作」。

## 构图库与预览

实际实现为 `assets/scene-library/runtime.js`，浏览器适配为同目录 `player.js`。[交互画面预览](../assets/scene-library/index.html) 展示原参考素材、共用文字与显式事件。新片按自己的理解目的选择主体、素材与时点

| 实现 | 适用关系 | 主要图层与动作 |
| --- | --- | --- |
| opening | 主题与关键判断 | 大字、蓝紫声场，按显式事件变化 |
| appfan | 多页面与主页面 | hero/side/detail，中心突出、两侧错位 |
| materials | 材料到整理结果 | hero 场景，item/side/detail 汇聚 |
| input | 整体与对应控件 | hero 整页、detail 局部，保持对应线索 |
| desktop | 实际页面与聚焦 | hero、detail，支持裁区与相机关键帧 |
| journey | 同一流程的步骤 | item 或素材，label 标步骤 |
| compare | 上下两种表达 | item 或素材，advance 改变分区边界 |
| difference | 左右对照关系 | item、素材与 label，保留两侧参照 |
| three | 并列维度 | item 或素材，advance 改变分区宽度 |
| typography | 自然意群原句 | title、item，关键帧控制强调 |
| exploded | 同一结构分层 | item 或素材，gather 控制层间距离 |
| states | 同一记录的状态 | label 为阶段，hero 或 item 为同一对象 |
| closing | 推进与返回作品 | item 为步骤、hero 为作品，reveal 控制回归 |

这些实现与已有 D04 原片不等价，后三种属于新实现，仍需在新选题中检查质量。实际参考与原比例参数见仓库 `docs/plans/video-reference-20261105/README.md`「动态参考窗」及同目录 `layout-cards.json`

## 布局与时间

通用字段及单位见 `production.md`「统一时间轴字段」。优先用默认组织建立关系，再用图层 `rect` 精确安排本次文字、主体、辅助信息与字幕安全区。原比例较窄的手机截图按原比例显示，控件需要看清时采用整体与局部或显式相机关键帧

图层文字放不下时，运行端会报告具体镜头与图层。按意群拆行、调整区域或拆镜，保持手机上可读的字号。普通连线整体出现，场景动作只由明确事件与关键帧驱动

技术例子为 `templates/timeline.example.json`，沿用已有 D04 音轨和截图，只检查工具执行；其内容不是新选题或新质量验收

## 逐项参数与参考

实际索引为 `assets/scene-library/catalog.json`，逐项绑定用途、画面实现、可定位到具体构图的预览、可执行例子、原始参数观察和参考窗。观察到的原参数不是新实现已获认可的范围，新选题仍按同一份质量对照检查。
