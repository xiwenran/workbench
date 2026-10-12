import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationTimeline } from "./ConversationTimeline.js";
import type { TimelineEntry } from "../lib/conversation-timeline.js";
import { renderToStaticMarkup } from "react-dom/server";

test("子任务卡逐个真实线程展示，动作完成与最后已知状态分离", () => {
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(<ConversationTimeline entries={[
    { key: "spawn", turnId: "turn", item: { id: "action-only-id", type: "collabAgentToolCall", status: "completed", receiverThreadIds: ["child-a", "child-b"], agentsStates: { "child-a": { status: "running" } } } },
    { key: "wait", turnId: "turn", item: { id: "wait-action", type: "collabAgentToolCall", status: "completed", agentsStates: { "child-a": { status: "completed" } } } },
    { key: "no-target", turnId: "turn", item: { id: "missing-target-action", type: "collabAgentToolCall", status: "completed" } }
  ]} onArtifact={() => {}} onSubtask={() => {}} />);
  const document = parseHTML(html).document;
  assert.deepEqual([...document.querySelectorAll(".conversation__subtask-card")].map((node) => node.getAttribute("data-child-id")), ["child-a", "child-b"]);
  assert.match(document.querySelector('[data-child-id="child-a"]')!.textContent!, /最后已知状态：已完成/);
  assert.match(document.querySelector('[data-child-id="child-b"]')!.textContent!, /状态未取得/);
  assert.equal(document.querySelector('[data-entry-key="no-target"]')!.querySelector(".conversation__subtask-card"), null);
});

test("本轮连续工具分组保留正文顺序，失败详情可见且命令标题来自真实元信息", () => {
  Object.assign(globalThis, { React });
  const entry = (key: string, type: string, extra = {}): TimelineEntry => ({ key, turnId: "turn", item: { id: key, type, ...extra } });
  const originalResult = JSON.stringify({ summary: "GitHub 仓库元数据", artifactPaths: ["/workspace/result.json"], other: "完整工具正文" });
  const summaryEntry = entry("summary", "dynamicToolCall", { tool: "github_list_repositories", status: "completed", contentItems: [{ text: originalResult }] });
  const html = renderToStaticMarkup(<ConversationTimeline entries={[
    entry("user", "userMessage", { text: "检查资料" }),
    entry("before", "agentMessage", { text: "先读取资料。" }),
    entry("read", "commandExecution", { command: "cat roadmap.md", parsedCmd: [{ type: "read", name: "roadmap.md" }], status: "completed", aggregatedOutput: "实际目录信息" }),
    entry("compound", "commandExecution", { command: "cat roadmap.md && other-command", parsedCmd: [{ type: "read", name: "roadmap.md" }, { type: "unknown" }], status: "completed" }),
    summaryEntry,
    entry("failed", "mcpToolCall", { server: "本地", tool: "inspect", status: "failed", contentItems: [{ text: "真实读取失败" }] }),
    entry("after", "agentMessage", { text: "已收到读取结果。" }),
    entry("check", "hookRun", { status: "completed" })
  ]} onArtifact={() => {}} />);
  const doc = parseHTML(html).document;
  assert.deepEqual([...doc.querySelectorAll("article")].map((node) => node.getAttribute("data-entry-key")), ["user", "before", "read", "compound", "summary", "failed", "after"]);
  assert.equal(doc.querySelectorAll(".conversation__activities").length, 1);
  assert.equal(doc.querySelector(".conversation__activities")?.hasAttribute("open"), true);
  assert.match(doc.querySelector('[data-entry-key="read"]')!.textContent!, /读取 · roadmap.md.*实际目录信息/s);
  assert.match(doc.querySelector('[data-entry-key="compound"] .conversation__timeline-name')!.textContent!, /cat roadmap.md && other-command/);
  assert.doesNotMatch(doc.querySelector('[data-entry-key="compound"] .conversation__timeline-name')!.textContent!, /读取 ·/);
  assert.match(doc.querySelector('[data-entry-key="failed"] .conversation__timeline-detail')!.textContent!, /真实读取失败/);
  assert.equal(doc.querySelector(".conversation__checks"), null);
  assert.equal(doc.querySelector('[data-entry-key="summary"] .conversation__activity-result')?.textContent, "GitHub 仓库元数据");
  const expanded = parseHTML(renderToStaticMarkup(<ConversationTimeline entries={[summaryEntry]} focusedEntryKey="summary" onArtifact={() => {}} />)).document;
  assert.equal(expanded.querySelector(".conversation__timeline-detail pre")?.textContent, originalResult, "展开后保留完整JSON工具正文");
});

test("公开摘要按正文展开，普通检查隐藏且错误原因可查看", () => {
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(<ConversationTimeline entries={[
    { key: "summary", item: { type: "reasoning", status: "inProgress", summary: [{ text: "先核对 **来源**，再整理内容。" }], rawContent: "内部推理不展示" } },
    { key: "silent", item: { type: "hookRun", status: "completed", entries: [{ text: "内部例行检查" }] } },
    { key: "blocked", item: { type: "hookRun", status: "blocked", error: { message: "目标目录尚未授权" } } }
  ]} onArtifact={() => {}} focusedEntryKey="blocked" />);
  assert.match(html, /先核对 <strong>来源<\/strong>/);
  assert.match(html, /目标目录尚未授权/);
  assert.doesNotMatch(html, /内部推理不展示|内部例行检查/);
});

test("conversation keeps public prose and activity order, hides routine checks, and renders safe Markdown", () => {
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const entry = (id: string, type: string, extra = {}): TimelineEntry => ({ key: id, turnId: "turn", item: { id, type, ...extra } });
  const html = renderToStaticMarkup(<ConversationTimeline entries={[
    entry("a", "agentMessage", { text: "先读取 **资料**。" }),
    entry("h", "hookRun", { status: "completed" }),
    entry("c", "commandExecution", { command: "pwd", status: "completed" }),
    entry("b", "agentMessage", { text: "## 结果\n\n<script>bad()</script>\n\n[危险](javascript:bad())\n\n![远程图片](https://example.invalid/test.png)\n\n[来源](https://example.invalid/source)\n\n[本地](/api/bootstrap)\n\n[邮件](mailto:example@example.invalid)" }),
    entry("f", "hookRun", { status: "failed", entries: [{ text: "检查超时" }] })
  ]} onArtifact={() => undefined} />);
  assert.doesNotMatch(html, /Codex|正在回复/);
  assert.match(html, /<strong>资料<\/strong>/);
  assert.match(html, /<h2>结果<\/h2>/);
  assert.doesNotMatch(html, /<script>|<img|href="javascript:/);
  assert.match(html, /href="https:\/\/example.invalid\/source" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /href="\/api\/bootstrap"|href="mailto:/);
  assert.ok(html.indexOf("先读取") < html.indexOf("pwd"));
  assert.ok(html.indexOf("pwd") < html.indexOf("<h2>结果"));
  assert.match(html, /conversation__timeline-row--attention/);
  assert.match(html, /失败/);
  assert.doesNotMatch(html, /conversation__checks/);
  const failure = renderToStaticMarkup(<ConversationTimeline entries={[
    entry("error-only", "hookRun", { error: { message: "失败原文" } }),
    entry("normal", "hookRun", { status: "completed" })
  ]} onArtifact={() => undefined} />);
  assert.match(failure, /此操作未能继续/);
});

test("truncated agent message can be saved only after complete validated detail", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const entry: TimelineEntry = { key: "turn-1:agent-1", turnId: "turn-1", turnStatus: "completed",
    item: { id: "agent-1", type: "agentMessage", text: "摘要", truncated: true } };
  const complete = JSON.stringify({ id: "agent-1", type: "agentMessage", text: "完整正文".repeat(3_000) });
  const saved: TimelineEntry[] = [];
  try {
    await act(async () => root.render(<ConversationTimeline entries={[entry]} onArtifact={() => undefined}
      onSaveAgent={(value) => saved.push(value)} onLoadDetail={async (_value, offset) => ({
        text: complete.slice(offset, offset + 16_000), nextOffset: offset + 16_000 < complete.length ? offset + 16_000 : null
      })} />));
    assert.equal(host.textContent?.includes("保存这段文字"), false);
    while (host.textContent?.includes("读取完整详情") || host.textContent?.includes("继续读取详情")) {
      const button = Array.from(host.querySelectorAll("button")).find((node) => /读取完整详情|继续读取详情/.test(node.textContent ?? ""));
      if (!button) break;
      await act(async () => (button as HTMLButtonElement).click());
    }
    const save = Array.from(host.querySelectorAll("button")).find((node) => node.textContent === "保存这段文字");
    assert.ok(save);
    await act(async () => (save as HTMLButtonElement).click());
    assert.equal(saved[0].item.text, "完整正文".repeat(3_000));
    const command = "node scripts/检查课堂资料.ts " + "--课堂内容=原始参数 ".repeat(30) + "\nprintf '下一条命令原文'";
    await act(async () => root.render(<ConversationTimeline entries={[{
      key: "command-long", item: { id: "command-long", type: "commandExecution", command, aggregatedOutput: "执行结果", status: "completed" }
    }]} onArtifact={() => undefined} />));
    const toggle = host.querySelector(".conversation__timeline-toggle") as HTMLButtonElement;
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.ok((toggle.querySelector(".conversation__timeline-name > span")!.textContent ?? "").length <= 65);
    assert.doesNotMatch(toggle.textContent ?? "", /下一条命令原文/);
    assert.equal(host.querySelector("pre"), null);
    await act(async () => toggle.click());
    assert.equal(host.querySelector("pre")!.textContent, command);
    await act(async () => root.render(<ConversationTimeline entries={[{
      key: "cmd-fallback", item: { id: "cmd-fallback", type: "commandExecution", cmd: "printf 'cmd 字段保留原文'", status: "completed" }
    }]} onArtifact={() => undefined} />));
    await act(async () => (host.querySelector(".conversation__timeline-toggle") as HTMLButtonElement).click());
    assert.equal(host.querySelector("pre")!.textContent, "printf 'cmd 字段保留原文'");
    const rawReason = '<script>window.bad = true</script><img src=x onerror="bad()">原始原因';
    const hooks: TimelineEntry[] = [
      { key: "hook-blocked", turnId: "", live: true, item: { type: "hookRun", turnId: null, eventName: "preToolUse",
        status: "blocked", statusMessage: null, entries: [{ kind: "feedback", text: rawReason }], source: "project", sourcePath: "/workspace/hooks.json" } },
      { key: "hook-failed", turnId: "turn-1", item: { type: "hookRun", status: "failed" } },
      { key: "hook-running", turnId: "turn-1", item: { type: "hookRun", status: "running" } },
      { key: "hook-completed", turnId: "turn-1", item: { type: "hookRun", status: "completed" } },
      { key: "hook-stopped", turnId: "turn-1", item: { type: "hookRun", status: "stopped" } },
      { key: "prompt", turnId: "turn-1", item: { type: "hookPrompt", fragments: [{ hookRunId: "actual-run-id", text: "原生提示原文" }] } }
    ];
    await act(async () => root.render(<ConversationTimeline entries={hooks} onArtifact={() => undefined} />));
    const toggles = [...host.querySelectorAll<HTMLButtonElement>(".conversation__timeline-toggle")];
    assert.equal(toggles.length, 3);
    assert.ok(toggles.every((button) => button.getAttribute("aria-expanded") === "false"));
    assert.match(toggles[0].textContent ?? "", /已阻止/);
    assert.match(toggles[0].textContent ?? "", /操作检查/);
    assert.match(toggles[1].textContent ?? "", /失败/);
    assert.doesNotMatch(toggles[1].textContent ?? "", /已阻止|已拦截/);
    assert.match(toggles[2].textContent ?? "", /操作提示/);
    assert.doesNotMatch(toggles[2].textContent ?? "", /已完成|已阻止|你/);
    assert.equal(host.querySelector("pre"), null);
    await act(async () => { toggles[0].click(); toggles[2].click(); });
    assert.match(host.textContent ?? "", /原生提示原文/);
    assert.doesNotMatch(host.textContent ?? "", /actual-run-id|sourcePath|hooks.json/);
    assert.match(host.textContent ?? "", /原始原因/);
    assert.equal(host.querySelector("script"), null);
    assert.equal(host.querySelector("img"), null);
    assert.equal((window as unknown as { bad?: boolean }).bad, undefined);
    assert.ok(host.querySelector("pre")!.textContent?.includes(rawReason));
    await act(async () => toggles[0].click());
    assert.equal(toggles[0].getAttribute("aria-expanded"), "false");

    const message: TimelineEntry = { key: "live:message", turnId: "turn-2", live: true,
      item: { id: "message", type: "agentMessage", text: "正在读取" } };
    const commandEntry: TimelineEntry = { key: "live:command", turnId: "turn-2", live: true,
      item: { id: "command", type: "commandExecution", command: "pwd", status: "inProgress", aggregatedOutput: "开始" } };
    await act(async () => root.render(<ConversationTimeline entries={[message, commandEntry]} onArtifact={() => undefined} />));
    const agentRow = host.querySelector('[data-entry-key="live:message"]');
    const commandToggle = host.querySelector(".conversation__timeline-toggle") as HTMLButtonElement;
    await act(async () => commandToggle.click());
    await act(async () => root.render(<ConversationTimeline entries={[
      { ...message, item: { ...message.item, text: "正在读取 **资料**。" } },
      { ...commandEntry, item: { ...commandEntry.item, status: "completed", aggregatedOutput: "当前目录" } },
      { key: "live:result", turnId: "turn-2", live: true, item: { id: "result", type: "agentMessage", text: "## 完成\n\n已读取。" } }
    ]} onArtifact={() => undefined} />));
    assert.equal(host.querySelector('[data-entry-key="live:message"]'), agentRow);
    assert.equal(host.querySelectorAll('[data-entry-key="live:command"]').length, 1);
    assert.equal(commandToggle.getAttribute("aria-expanded"), "true");
    assert.match(host.textContent ?? "", /当前目录/);
    assert.deepEqual([...host.querySelectorAll("article")].map((node) => node.getAttribute("data-entry-key")), ["live:message", "live:command", "live:result"]);
    assert.equal(host.querySelector(".conversation__prose strong")?.textContent, "资料");
    assert.doesNotMatch(host.textContent ?? "", /Codex|正在回复/);
    await act(async () => root.render(<ConversationTimeline entries={[
      { key: "history", turnId: "old-turn", turnStatus: "completed", item: { id: "history", type: "agentMessage", text: "旧记录".repeat(1000) } }
    ]} onArtifact={() => undefined} />));
    assert.equal(host.querySelector(".conversation__prose")!.textContent!.trim().length, 2400);
    assert.match(host.textContent ?? "", /展开完整内容/);
    await act(async () => (host.querySelector(".conversation__timeline-text button") as HTMLButtonElement).click());
    assert.equal(host.querySelector(".conversation__prose")!.textContent!.trim().length, 3000);
  } finally { await act(async () => root.unmount()); }
});
