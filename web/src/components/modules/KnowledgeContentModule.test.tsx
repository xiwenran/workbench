import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { KnowledgeContentModule } from "./KnowledgeContentModule.js";

test("知识阅读保留目录搜索与常驻会话，设置和维护快捷入口移出阅读页", async () => {
  const calls: string[] = [];
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<KnowledgeContentModule onSettings={() => calls.push("settings")} onCapture={() => calls.push("capture")} onMaintenance={value => calls.push(value)} onSourceHandoff={async () => { calls.push("source"); }} />));
    assert.deepEqual(calls, []);
    for (const label of ["知识库设置", "同步来源", "记录信息", "知识维护", "发现知识资料", "归档已发布文章", "维护项目总览"]) assert.equal(button(label), undefined);
    assert.ok(host.querySelector('input[aria-label="搜索知识库"]'));
    assert.ok(host.querySelector(".knowledge-tree"));
    assert.equal(host.querySelector(".knowledge-reader__chat-toggle"), null);
    assert.ok(host.querySelector(".knowledge-reader__chat-dock > .knowledge-reader__chat"));
    assert.equal(host.querySelector(".knowledge-reader__empty button"), null);
    const app = await fs.readFile(new URL("../../App.tsx", import.meta.url), "utf8");
    assert.match(app, /knowledgeDialog === "publication" && <KnowledgePublicationPanel/); assert.match(app, /knowledgeDialog === "profile" && <KnowledgeProfilePanel/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
