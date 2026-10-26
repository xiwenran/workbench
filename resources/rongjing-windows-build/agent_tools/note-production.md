# 融景制作笔记

## 制作流程

Agent 先读用户给的 PPT、Word 或 PDF，回源核对页码或段落，扫描页看图核对，识别不清处如实记录。软件处理导图、固定封面、备忘录分页、实拍合成与拼图。正文由 Agent 根据原资料生成。

PPT 展示篇保留实际课堂页面与教学关系，固定封面配精选页面，总图数在 9 张以内。固定封面可选粉色 O Note 或负鼠样式，标题按实际资料命名，图面标题与发布标题分别写。

Word/PDF 备忘录篇把同一份资料整理成自然连贯的 4–5 张卡片，末页内容至少占 30%，再配原资料的 4 张实拍。配置按 memo-example 的 title/date_time/paragraphs 结构，脚本自动分页。段内支持 ==高亮==、**粗体**、{红:文字}。字号与分页沿用稳定渲染器，回源补足或删减内容，保留教学关系。

同篇使用同一新场景，不同篇换新场景。先用 bg-prompt 取得基础提示词，结合真实教师住宅或普通办公室、偏暗环境、克制透视、清晰屏幕，由 Agent 自己的生图能力生成精确 3:4 背景。屏幕横向 16:9，四角完整，定位不触边，屏幕宽高比至少 1.5。纸张宽高比为 0.70–0.95。用 create-template 建模板，查看定位预览及真实合成图后使用 key。生图、Office 或字体缺失时依据真实报错说明，解决受影响步骤后继续。

## 命令与样例

所有动作使用同一个软件命令，在其后追加：

```text
--agent <动作> --result <绝对JSON路径> [动作参数]
```

Windows 软件命令是安装或保存后的「融景.exe」绝对路径，使用带空格路径时按当前 shell 正确引用。结果文件包括 ok、exit_code、stdout、stderr、data。等待进程结束再读回结果。不同任务使用各自结果路径，避免互相覆盖。

```text
docs --topic note-production
docs --topic memo-example
docs --topic copy-example
memo --config <JSON路径> --output <输出根目录>
cover --title <图面标题> --template pink|opossum --output <新PNG路径>
cover --title <图面标题> --template pink --copy-style day --subject <学科> --method <教学方式> --output <新PNG路径>
pdf --input <PDF路径> --output <输出根目录>
export-material --type ppt|word --input <原文件或目录> --output <输出根目录> --max-pages 17
list-templates
bg-prompt --target 笔记本室内 --device 笔记本电脑 --scene 教师住宅 --json-result
create-template --bg <屏幕场景图> --name <名称> --category 教师场景 --preview-out <定位图> --json-result
bg-prompt --target 文档纸张 --scene 教师办公桌 --light 自然光 --angle 略偏侧角 --json-result
create-template --bg <纸张场景图> --name <名称> --detect paper --category 文档纸张 --preview-out <定位图> --json-result
process --input <页面图目录> --templates <key> --output <输出根目录> --format JPEG --json-result
collage --input-dir <页面图目录> --rows 2 --cols 2 --pages 1,2,3,4 --output <拼图路径> --json-result
assemble-memo --receipt <memo结果JSON> --photos <实拍1> <实拍2> <实拍3> <实拍4> --output <组包根目录>
install-skill [--target <技能根目录>]
```

上面每行的第一个词放在 --agent 后，后面的参数原样追加。资料导出、合成、拼图、建模板沿用原 CLI 参数；`--help` 可通过对应动作取得。PPT/Word 默认按平台选择 Office 或现有后端，报错内容保留在结果文件。

屏幕与纸张分别使用上面的示例。纸张背景通过 `--detect paper --category 文档纸张` 建模，合成时使用该模板 key，保留文档纸张默认的打印融合效果和默认质感强度 0。屏幕模板沿用屏幕识别与默认质感强度 70。纸张示例中的自然光与略偏侧角可按场景调整。

读取 memo-example 后把 data.text 保存为本轮配置文件，按原资料修改 title/date_time/paragraphs 再交给 memo。示例是演示内容。读取 copy-example 得到发布文案的 JSON 样例。

memo 输出 1242×1656，固定封面输出 1080×1440。memo、pdf 与组包每轮分配新子目录，重名追加序号。cover 输出需指定新文件。PDF 按 2 倍尺寸逐页渲染，保持原比例，选取适合的实拍模板使最终成品精确 3:4。

Windows 默认使用系统微软雅黑，缺字或不同字体时可在 memo 配置 fonts.regular/fonts.bold 中指定 path 与 TTC index；固定封面可设置 TEACHER_LEAD_FONT、TEACHER_LEAD_FONT_INDEX，emoji 字体可设置 TEACHER_EMOJI_FONT 与 TEACHER_EMOJI_FONT_INDEX。现有脚本直接报告不存在或无法加载的字体。

## 交付

逐图查看文字、截断、透视、同源与场景一致性，回原资料核验。全量成品精确 3:4，避免裁掉教学内容凑比例或图数。

备忘录用 assemble-memo 按 memo 结果的 out_paths 顺序组包：卡片在前、4 张实拍在后，首卡作为封面只出现一次，首卡文件名为 0.png，其余按 1、2…数字排序并保留图片扩展名，共 8–9 张。发布标题 8–20 字，短正文目标 60–100 字、允许 50–120 字，正文分两三段空行，至少一段以 emoji 开头，标签独立，按现有知发规范使用 5–10 个 # 标签。卡片长文与发布短正文各有用途。

保留原资料定位与本轮结果，展示实际成品预览，报告目录和未完成项。图文确认后由知发负责上传、排期与发布，使用该软件提供的独立技能入口，真实发布按用户授权执行。
