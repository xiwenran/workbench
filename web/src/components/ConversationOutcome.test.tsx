import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationOutcomePanel } from "./ConversationOutcome.js";
import type { OutcomePreview } from "@core/conversation-outcome.js";

async function mount() {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  return { host, render: (node: React.ReactNode) => act(async () => root.render(node)),
    click: (text: string) => act(async () => { const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text); assert.ok(button, text); button.click(); }), close: () => act(async () => root.unmount()) };
}
const preview = { outcome: { id: "outcome", title: "结果", markdown: "# 已核对结果", roadmapLine: "简要进度", evidence: [], status: "prepared" }, expiresAt: Date.now() + 600000 } as unknown as OutcomePreview;

test("预览与项目保存、知识库准备分开，重复点击保持同一个操作", async () => {
  const ui = await mount(); const operations: string[] = []; let saves = 0, captures = 0;
  let finish!: (value: OutcomePreview) => void;
  try {
    await ui.render(<ConversationOutcomePanel prepare={id => { operations.push(id); return new Promise(done => { finish = done; }); }} save={async () => { saves++; return { ...preview.outcome, status: "saved" }; }} onCapture={() => { captures++; }} />);
    await ui.click("生成成果记录预览"); await ui.click("正在处理…"); assert.equal(operations.length, 1); assert.equal(saves, 0);
    await act(async () => finish(preview)); assert.match(ui.host.textContent!, /# 已核对结果/);
    assert.equal(captures, 0); await ui.click("确认保存到项目"); assert.equal(saves, 1); assert.equal(captures, 0);
    await ui.click("准备写入知识库"); assert.equal(captures, 1);
  } finally { await ui.close(); }
});

test("保存响应丢失保留原预览以便核实，不自动重做或误报成功", async () => {
  const ui = await mount(); let saves = 0; const inputs: OutcomePreview[] = [];
  try {
    await ui.render(<ConversationOutcomePanel prepare={async () => preview} save={async p => { saves++; inputs.push(p); if (saves === 1) throw new Error("响应丢失，请核对"); return { ...p.outcome, status: "saved" }; }} />);
    await ui.click("生成成果记录预览"); await ui.click("确认保存到项目");
    assert.match(ui.host.textContent!, /响应丢失/); assert.doesNotMatch(ui.host.textContent!, /成果记录已保存/); assert.equal(saves, 1);
    await ui.click("核对保存结果"); assert.equal(saves, 2); assert.equal(inputs[0], inputs[1]);
    assert.match(ui.host.textContent!, /成果记录已保存/);
  } finally { await ui.close(); }
});
