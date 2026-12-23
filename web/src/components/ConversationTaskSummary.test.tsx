import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationTaskSummary, conversationMediaUrl, currentTaskTurnId, newestTaskPlan, taskPlanView } from "./ConversationTaskSummary.js";
import { ConversationTimeline } from "./ConversationTimeline.js";
import { ConversationApproval } from "./ConversationApproval.js";
import { artifactPaths } from "./modules/ConversationModule.js";
import { applyTimelineEvent, emptyLiveTimeline, type TimelineEntry, type TimelineItem } from "../lib/conversation-timeline.js";
import { sessionMessages } from "../lib/conversation-session-state.js";
import fs from "node:fs/promises";
import path from "node:path";

async function mount() {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); return { root: createRoot(host), host };
}

test("本轮过程按真实计划更新，无计划不编步骤且完整记录可展开", async () => {
  const ui = await mount();
  const render = async (entries: TimelineEntry[], livePlan?: TimelineItem) => act(async () => ui.root.render(<ConversationTimeline entries={entries} taskTurnId="turn"
    taskSummary={<ConversationTaskSummary entries={entries} turnId="turn" livePlan={livePlan} getArtifactPaths={artifactPaths} onInspect={() => {}} onArtifact={() => {}} />} onArtifact={() => {}} />));
  try {
    await render([]); assert.equal(ui.host.querySelector('[aria-label="本轮任务过程"]'), null);
    let live = applyTimelineEvent(emptyLiveTimeline(), { method: "turn/plan/updated", params: { turnId: "turn", plan: [{ step: "读取资料", status: "in_progress" }, { step: "核对结果", status: "pending" }] } });
    await render(sessionMessages("thread", [], live, null));
    assert.deepEqual([...ui.host.querySelectorAll('[aria-label="本轮步骤"] li')].map((node) => node.textContent), ["进行中读取资料", "待做核对结果"]);
    assert.equal(ui.host.querySelector(".conversation__process-body")?.hasAttribute("hidden"), true);
    live = applyTimelineEvent(live, { method: "turn/plan/updated", params: { turnId: "turn", plan: [{ step: "读取资料", status: "completed" }, { step: "核对结果", status: "in_progress" }] } });
    await render(sessionMessages("thread", [], live, null));
    assert.deepEqual([...ui.host.querySelectorAll('[aria-label="本轮步骤"] li')].map((node) => node.textContent), ["完成读取资料", "进行中核对结果"]);
    assert.doesNotMatch(ui.host.textContent!, /\d+%/);
    const head = ui.host.querySelector(".conversation__process-head") as HTMLButtonElement;
    await act(async () => head.click());
    const toggle = ui.host.querySelector(".conversation__process-body .conversation__timeline-toggle") as HTMLButtonElement;
    await act(async () => toggle.click());
    assert.match(ui.host.querySelector(".conversation__process-body pre")!.textContent!, /读取资料.*核对结果/s);
    const stored = [{ id: "turn", status: "inProgress", plan: [{ step: "读取资料", status: "pending" }] }];
    const update = { method: "turn/plan/updated", epoch: "native", sequence: 11, eventId: "native:11", params: { turnId: "turn", plan: [{ step: "读取资料", status: "completed" }] } };
    const mixed = sessionMessages("thread", stored, applyTimelineEvent(emptyLiveTimeline(), update), null);
    let frame = newestTaskPlan(null, update, "turn");
    frame = newestTaskPlan(frame, { ...update, sequence: 12, params: { turnId: "old-turn", plan: [{ step: "旧任务", status: "pending" }] } }, "turn");
    await render(mixed, taskPlanView(frame, "turn", "native:10"));
    assert.deepEqual([...ui.host.querySelectorAll('[aria-label="本轮步骤"] li')].map((node) => node.textContent), ["完成读取资料"]);
    assert.doesNotMatch(ui.host.querySelector('[aria-label="本轮任务过程"]')!.textContent!, /旧任务/);
    assert.equal(taskPlanView(frame, "turn", "native:11"), undefined, "回读游标已包含更新时以快照为准");
  } finally { await act(async () => ui.root.unmount()); }
});

test("本轮变更成果隔离旧轮，点击复用详情预览，原生确认只保留一份", async () => {
  const ui = await mount(); let detailReads = 0;
  const scrollCalls: Array<{ key: string | null; options: ScrollIntoViewOptions }> = [];
  const originalScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function (options) {
    scrollCalls.push({ key: this.getAttribute("data-entry-key"), options: options as ScrollIntoViewOptions });
    assert.equal(this.closest(".conversation__process-body")?.hasAttribute("hidden"), false, "定位时所在过程卡片已展开");
    assert.equal(this.closest(".conversation__tool-batch-body")?.hasAttribute("hidden"), false);
  };
  const entry = (key: string, turnId: string, type: string, extra = {}): TimelineEntry => ({ key, turnId, turnStatus: "completed", item: { id: key, type, ...extra } });
  const entries = [entry("old", "old-turn", "dynamicToolCall", { contentItems: [{ text: JSON.stringify({ artifactPaths: ["/workspace/old.png"] }) }], status: "completed" }),
    entry("plan", "turn", "turnPlan", { plan: [{ step: "读取资料", status: "completed" }, { step: "核对成果", status: "in_progress" }] }),
    entry("changed", "turn", "fileChange", { status: "completed", truncated: true, changes: [{ path: "new.md", kind: { type: "update" }, diff: "摘要" }] }),
    entry("added", "turn", "fileChange", { status: "completed", changes: [{ path: "added.md", kind: "add" }] }),
    entry("deleted", "turn", "fileChange", { status: "completed", changes: [{ path: "deleted.md", kind: { type: "delete" } }] }),
    entry("untyped", "turn", "fileChange", { status: "completed", changes: [{ path: "untyped.md" }] }),
    entry("failed", "turn", "fileChange", { status: "failed", changes: [{ path: "failed.md" }] }),
    entry("unknown", "turn", "fileChange", { changes: [{ path: "unknown.md" }] }),
    entry("diff", "turn", "turnDiff", { diff: "真实变更摘要" }),
    entry("result", "turn", "dynamicToolCall", { status: "completed", contentItems: [{ text: JSON.stringify({ artifactPaths: ["/workspace/new.png"] }) }] }),
    entry("uncertain", "turn", "dynamicToolCall", { contentItems: [{ text: JSON.stringify({ artifactPaths: ["/workspace/uncertain.png"] }) }] }),
    entry("rejected-result", "turn", "dynamicToolCall", { status: "completed", success: false, contentItems: [{ text: JSON.stringify({ artifactPaths: ["/workspace/rejected.png"] }) }] }),
    entry("error-result", "turn", "mcpToolCall", { status: "completed", result: { isError: true }, contentItems: [{ text: JSON.stringify({ artifactPaths: ["/workspace/error.png"] }) }] }),
    entry("future-output", "turn", "imageGeneration", { status: "inProgress", outputPath: "/workspace/expected.png" }),
    entry("reference", "turn", "imageView", { status: "completed", path: "/workspace/reference.png", mediaUrl: "/api/conversations/thread/media/reference" }),
    entry("image", "turn", "imageGeneration", { mediaUrl: "/api/conversations/thread/media/image", status: "completed" })];
  function Flow() {
    const [focus, setFocus] = React.useState({ key: "", request: 0 }); const [selected, setSelected] = React.useState("");
    return <><ConversationTimeline entries={entries} taskTurnId="turn" focusedEntryKey={focus.key} focusRequest={focus.request} onArtifact={setSelected}
      onLoadDetail={async () => { detailReads++; return { text: JSON.stringify({ id: "changed", type: "fileChange", changes: [{ path: "new.md", diff: "受控完整变更" }] }), nextOffset: null }; }}
      taskSummary={<ConversationTaskSummary entries={entries} turnId="turn" pendingConfirmations={1} getArtifactPaths={artifactPaths}
        onInspect={(entry) => setFocus((state) => ({ key: entry.key, request: state.request + 1 }))} onArtifact={setSelected} />} />
      <ConversationApproval approval={{ requestId: "approval", connectionNonce: "nonce", method: "item/commandExecution/requestApproval", params: { command: "pwd" } }} onRespond={async () => {}} />
      {selected && <aside aria-label="现有结果预览">{conversationMediaUrl(selected) ? <img src={selected} alt="本轮图片" /> : selected}</aside>}</>;
  }
  try {
    await act(async () => ui.root.render(<Flow />)); const summary = ui.host.querySelector('[aria-label="本轮任务过程"]')!;
    assert.doesNotMatch(summary.textContent!, /old.png|rejected.png|error.png|expected.png|reference.png/);
    assert.match(summary.textContent!, /new.md已修改.*added.md已新增.*deleted.md已删除.*untyped.md已结束.*failed.md执行失败，变更待核实.*unknown.md状态待核实/s);
    assert.match(summary.textContent!, /uncertain.png结果待核实/);
    assert.match(ui.host.querySelector('[data-entry-key="rejected-result"]')!.textContent!, /工具报告失败/);
    assert.match(ui.host.querySelector('[data-entry-key="error-result"]')!.textContent!, /工具报告失败/);
    assert.ok(ui.host.querySelector('[data-entry-key="reference"]'), "参考图仍在原时间线保留");
    assert.equal(ui.host.querySelectorAll('[aria-label="需要确认"]').length, 1); assert.match(summary.textContent!, /1 项需要确认/);
    const click = async (label: string) => act(async () => ([...summary.querySelectorAll("button")].find((button) => button.textContent?.startsWith(label)) as HTMLButtonElement).click());
    await click("new.md"); assert.equal(ui.host.querySelector('[data-entry-key="changed"] .conversation__timeline-toggle')?.getAttribute("aria-expanded"), "true");
    assert.deepEqual(scrollCalls, [{ key: "changed", options: { block: "nearest" } }]);
    await act(async () => ([...ui.host.querySelectorAll('[data-entry-key="changed"] button')].find((button) => button.textContent === "读取完整详情") as HTMLButtonElement).click());
    assert.equal(detailReads, 1); assert.match(ui.host.querySelector('[data-entry-key="changed"]')!.textContent!, /受控完整变更/);
    await click("生成图片"); assert.equal(ui.host.querySelector('[aria-label="现有结果预览"] img')?.getAttribute("src"), "/api/conversations/thread/media/image");
    await click("new.png"); assert.equal(ui.host.querySelector('[aria-label="现有结果预览"]')?.textContent, "/workspace/new.png");
    assert.equal(scrollCalls.length, 1, "详情与预览更新不再次自动滚动");
    assert.equal(currentTaskTurnId({}, "old-turn"), "", "ACK前不能投影旧回合成果为本轮");
    assert.equal(conversationMediaUrl("https://example.invalid/image.png"), "");
    const directory = path.resolve(".tmp/conversation-task-display-20261009"); await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "preview.html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>组件任务过程预览</title><link rel="stylesheet" href="../../web/src/styles.css"><link rel="stylesheet" href="../../web/src/conversation.css"></head><body><main class="conversation__main" style="max-width:920px;margin:24px auto;padding:20px"><p>组件预览：以下为固定测试样例，不是正式任务数据。</p><div class="conversation__messages">${ui.host.innerHTML}</div></main></body></html>`);
  } finally { await act(async () => ui.root.unmount()); HTMLElement.prototype.scrollIntoView = originalScroll; }
});
