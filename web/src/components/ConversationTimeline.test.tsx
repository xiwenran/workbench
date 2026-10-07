import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationTimeline } from "./ConversationTimeline.js";
import type { TimelineEntry } from "../lib/conversation-timeline.js";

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
    assert.equal(toggles.length, 6);
    assert.ok(toggles.every((button) => button.getAttribute("aria-expanded") === "false"));
    assert.match(toggles[0].textContent ?? "", /已阻止/);
    assert.match(toggles[0].textContent ?? "", /会话级检查/);
    assert.match(toggles[1].textContent ?? "", /失败/);
    assert.doesNotMatch(toggles[1].textContent ?? "", /已阻止|已拦截/);
    assert.match(toggles[2].textContent ?? "", /进行中/);
    assert.match(toggles[3].textContent ?? "", /已完成/);
    assert.match(toggles[4].textContent ?? "", /已停止/);
    assert.match(toggles[5].textContent ?? "", /执行检查提示/);
    assert.doesNotMatch(toggles[5].textContent ?? "", /已完成|已阻止|你/);
    assert.equal(host.querySelectorAll(".conversation__load-state").length, 1);
    assert.equal(host.querySelector("pre"), null);
    await act(async () => { toggles[0].click(); toggles[5].click(); });
    assert.match(host.textContent ?? "", /原生提示原文\n检查来源：actual-run-id/);
    assert.match(host.textContent ?? "", /原始原因/);
    assert.equal(host.querySelector("script"), null);
    assert.equal(host.querySelector("img"), null);
    assert.equal((window as unknown as { bad?: boolean }).bad, undefined);
    assert.ok(host.querySelector("pre")!.textContent?.includes(rawReason));
    await act(async () => toggles[0].click());
    assert.equal(toggles[0].getAttribute("aria-expanded"), "false");
  } finally { await act(async () => root.unmount()); }
});
