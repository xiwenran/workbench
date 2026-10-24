import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { knowledgeMaintenanceApi } from "../lib/knowledge-maintenance-api.js";

test("profile面板明确选真实表格/行、完整预览、改字段清预览、双确认一次与切换迟到隔离", async () => {
  const original = { ...knowledgeMaintenanceApi }, { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const { KnowledgeProfilePanel } = await import("./KnowledgeProfilePanel.js");
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const inspectedPaths: (string | undefined)[] = [];
  const calls: Parameters<typeof knowledgeMaintenanceApi.profilePreview>[0][] = []; let confirms = 0, gate: Promise<void> | undefined, release!: () => void;
  knowledgeMaintenanceApi.profileInspect = async selectedPath => { inspectedPaths.push(selectedPath); return ({ inspectId: "host-inspection", expiresAt: Date.now() + 60000, tables: [{ id: "real-table", headers: ["任意真实列", "状态"], rows: [{ id: "real-row", values: ["原字段", "原状态"] }] }], tasks: [{ id: "task", content: "- [ ] 完整任务\n  子项\n", sectionId: "doing", checked: false }], sections: [{ id: "doing", title: "## 原章节" }, { id: "done", title: "## 目标章节" }], unavailable: [] }); };
  knowledgeMaintenanceApi.profilePreview = async input => { calls.push(input); await gate; return { previewId: "preview", previewHash: "hash", expiresAt: Date.now() + 60000, version: "fixture", changes: [{ path: "关于我/项目总览.md", before: "完整原文", after: "完整新文", diff: "完整差异", action: "明确更新" }] }; };
  knowledgeMaintenanceApi.profileConfirm = async () => { confirms++; return { status: "saved", changed: ["关于我/项目总览.md"], unverified: [], unchanged: [], backupPaths: ["/fixture/before.md"] }; };
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text)!;
  async function ready(predicate: () => boolean) { for (let n = 0; n < 80; n++) { if (predicate()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); } assert.fail(host.textContent!); }
  async function select(label: string, value: string) { await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click()); const node = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value); assert.ok(node); await act(async () => node.click()); }
  async function input(label: string, value: string) { const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; field.type = field.getAttribute("type") || "text"; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new window.Event("input", { bubbles: true })); }); }
  try {
    await act(async () => root.render(<KnowledgeProfilePanel projectId="fixture" />)); await ready(() => !button("读取项目表格").disabled); assert.equal(button("预览选中的资料变更").disabled, true);
    await select("项目现存表格", "real-table"); await select("项目现存行", "real-row"); await input("项目字段 任意真实列", "新字段"); await act(async () => button("预览选中的资料变更").click()); await ready(() => !!host.querySelector('[aria-label="个人资料完整预览"]'));
    assert.deepEqual(calls[0], { inspectId: "host-inspection", operation: "table_update", tableId: "real-table", rowId: "real-row", cellValues: ["新字段", "原状态"] }); for (const content of ["完整原文", "完整新文", "完整差异"]) assert.ok(host.textContent!.includes(content));
    await input("项目总览知识页路径", "Projects/Index.md"); assert.equal(host.querySelector('[aria-label="个人资料完整预览"]'), null); assert.equal(button("预览选中的资料变更").disabled, true);
    await act(async () => button("读取项目表格").click()); await ready(() => !button("读取项目表格").disabled); assert.equal(inspectedPaths[inspectedPaths.length - 1], "Projects/Index.md");
    await select("项目现存表格", "real-table"); await select("项目现存行", "real-row");
    await input("项目字段 任意真实列", "再改字段"); assert.equal(host.querySelector('[aria-label="个人资料完整预览"]'), null); await act(async () => button("预览选中的资料变更").click()); await ready(() => !!host.querySelector('[aria-label="个人资料完整预览"]')); const confirm = button("确认这次个人资料变更"); await act(async () => { confirm.click(); confirm.click(); }); await ready(() => !!host.querySelector('[aria-label="个人资料维护结果"]')); assert.equal(confirms, 1);
    await select("个人资料维护方式", "table_add"); await select("项目现存表格", "real-table");
    assert.equal(host.querySelector('[aria-label="现存完整任务"]'), null); assert.ok(!host.textContent!.includes("任务看板"));
    gate = new Promise(resolve => { release = resolve; }); await input("项目字段 任意真实列", "新增项目"); await act(async () => button("预览选中的资料变更").click()); await act(async () => root.render(<KnowledgeProfilePanel projectId="other" />)); await act(async () => release()); await ready(() => !button("读取项目表格").disabled); assert.equal(host.querySelector('[aria-label="个人资料完整预览"]'), null); assert.equal(host.querySelector('[aria-label="个人资料维护结果"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeMaintenanceApi, original); }
});
