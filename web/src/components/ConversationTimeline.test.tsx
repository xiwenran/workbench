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
  } finally { await act(async () => root.unmount()); }
});
