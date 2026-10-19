import test from "node:test";
import assert from "node:assert/strict";
import { conversationWorkflowContext } from "./conversation-workflow.js";
test("六视觉入口自包含且版式示意不作为附件", () => {
  for (const tool of ["xhs", "infographic", "cover", "comic", "illustrator", "slides"]) {
    const context = conversationWorkflowContext({ kind: "visual", tool, title: tool });
    assert.match(context.text, /工作台/);
    assert.match(context.text, /原生图片能力/);
    assert.match(context.text, /内容密度：均衡。清楚展示主要信息/);
    assert.deepEqual(context.referenceFiles, []);
  }
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", reference: { path: "/workflow-previews/cards-list.svg", name: "示意" } }), /版式示意/);
});
test("显式密度覆盖旧历史缺省，描述与扩充画幅进入真实会话上下文", () => {
  for (const [density, label] of [["airy", "疏朗"], ["balanced", "均衡"], ["rich", "充实"]]) {
    const context = conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { style: "cards-bold", density: density! }, aspectRatio: "4:5" });
    assert.match(context.text, new RegExp(`内容密度：${label}`));
    assert.equal(context.text.match(/内容密度：/g)?.length, 1);
    assert.match(context.text, /画幅比例：4:5/);
    assert.match(context.text, /封面用少量文字/);
    assert.match(context.text, /内容页标题降级/);
    if (density === "rich") assert.match(context.text, /实际材料.*必要时拆页.*不补造/);
  }
  const legacy = conversationWorkflowContext({ kind: "visual", tool: "cover", title: "封面", dimensions: { style: "cover-type" }, aspectRatio: "2.35:1" });
  assert.match(legacy.text, /内容密度：均衡/);
  assert.match(legacy.text, /画幅比例：2.35:1/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { density: "unknown" } }), /个性选项/);
});
test("真实用户图片继续受控传入，旧参数与错误比例提示重新选择", () => {
  const context = conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { style: "cards-journal" }, aspectRatio: "3:4", reference: { path: "/project/input/photo.png", name: "用户图片" } });
  assert.match(context.text, /纸感手记/);
  assert.match(context.text, /细腻纸张肌理/);
  assert.match(context.text, /画幅比例：3:4/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { composition: "cards-list" } }), /个性选项/);
  assert.deepEqual(context.referenceFiles, [{ path: "/project/input/photo.png", name: "用户图片", type: "localImage" }]);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { style: "unknown" } }), /个性选项/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { count: "5" } }), /数量/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", aspectRatio: "99:1" }), /画幅比例/);
});
test("六文字指引明确业务边界，无外部流程文件", () => {
  for (const tool of ["translate", "format", "html", "url2md", "youtube", "compress"]) {
    const context = conversationWorkflowContext({ kind: "text", tool, title: tool });
    assert.deepEqual(context.referenceFiles, []);
    assert.match(context.text, /缺少工具、依赖或权限/);
  }
  assert.match(conversationWorkflowContext({ kind: "text", tool: "youtube", title: "字幕" }).text, /仅处理 YouTube 字幕/);
  assert.throws(() => conversationWorkflowContext({ kind: "text", tool: "unknown", title: "未知" }), /不支持/);
});

test("六视觉入口分别声明可核对的结果要求", () => {
  const cases: Array<[string, RegExp[]]> = [
    ["xhs", [/封面说明主题/, /内页分配/, /收束页归纳/, /每张承担不同内容/]],
    ["infographic", [/先确定材料中的流程、比较、层级/, /图形关系与原材料一致/, /数据保留数值、单位/]],
    ["cover", [/单一主题/, /主体视觉焦点/, /留白与安全边距/, /标题可读/]],
    ["comic", [/事件因果/, /人物外观、身份与场景关系跨页一致/, /知识结论准确对应材料/]],
    ["illustrator", [/文章具体段落逐一对应/, /每张只表达对应内容/, /不把整篇原样重复作每张内容/]],
    ["slides", [/按页序组织的幻灯片图片/, /可打开的 \.pptx/, /真实文件链接/, /图片内文字不可编辑/, /工具或依赖不足/, /只有图片时不得报告 PPT 已完成/]]
  ];
  for (const [tool, expectations] of cases) {
    const context = conversationWorkflowContext({ kind: "visual", tool, title: tool });
    for (const expected of expectations) assert.match(context.text, expected, tool);
    assert.match(context.text, /素材理解、结构分配、制作保存、核对结果/);
    assert.match(context.text, /能根据材料判断时说明采用的安排并继续/);
    assert.match(context.text, /必要信息缺失时最多问一个问题/);
  }
});
