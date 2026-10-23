import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import React, { act, useState } from "react";
import { parseHTML } from "linkedom";
import { KnowledgeContentModule } from "./KnowledgeContentModule.js";
import { KnowledgePublicationPanel } from "../KnowledgePublicationPanel.js";
import { KnowledgeProfilePanel } from "../KnowledgeProfilePanel.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { knowledgeMaintenanceApi } from "../../lib/knowledge-maintenance-api.js";

test("真实知识内容入口点击→现有审阅modal→正确维护panel，App实际回调已接线", async () => {
  const original = { ...knowledgeMaintenanceApi }, calls: string[] = [];
  knowledgeMaintenanceApi.publicationInspect = async () => { calls.push("publication"); throw new Error("合成未授权，零读"); };
  knowledgeMaintenanceApi.profileInspect = async () => { calls.push("profile"); throw new Error("合成未授权，零读"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  function Parent() { const [workflow, setWorkflow] = useState<"publication" | "profile" | null>(null); return <><KnowledgeContentModule onSettings={() => undefined} onMaintenance={setWorkflow} />{workflow && <WorkbenchModal label="知识审阅" onClose={() => setWorkflow(null)}>{workflow === "publication" ? <KnowledgePublicationPanel projectId="fixture" /> : <KnowledgeProfilePanel projectId="fixture" />}</WorkbenchModal>}</>; }
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<Parent />)); assert.deepEqual(calls, []);
    assert.ok(host.querySelector(".knowledge-content-nav .studio-settings-nav__item"));
    assert.equal(host.querySelector(".knowledge-reader__empty button"), null);
    await act(async () => button("归档已发布文章").click()); assert.deepEqual(calls, ["publication"]); assert.ok(document.querySelector('[role="dialog"] [aria-label="已发布文章归档"]'));
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click()); assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button("维护项目总览与任务看板").click()); assert.deepEqual(calls, ["publication", "profile"]); assert.ok(document.querySelector('[role="dialog"] [aria-label="个人项目与任务维护"]'));
    const app = await fs.readFile(new URL("../../App.tsx", import.meta.url), "utf8");
    assert.match(app, /KnowledgeContentModule onMaintenance=\{workflow => \{ setKnowledgeMaintenanceHandoff\(null\); setKnowledgeDialog\(workflow\); \}\}/);
    assert.match(app, /knowledgeDialog === "publication" && <KnowledgePublicationPanel/); assert.match(app, /knowledgeDialog === "profile" && <KnowledgeProfilePanel/);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeMaintenanceApi, original); }
});
