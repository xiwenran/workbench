# 参数化构图库

## 构图库与预览

实际实现为 `assets/scene-library/runtime.js`，浏览器适配为同目录 `player.js`。[交互画面预览](../assets/scene-library/index.html) 展示 13 种构图和显式事件。图库中通用文字只用于检查组织和动作，新片按自己的理解目的选择主体、素材与时点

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
