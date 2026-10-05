import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { knowledgeApi, KnowledgeApiError } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { KnowledgeInitializePanel } from "./KnowledgeInitializePanel.js";

test("新库先预览后确认创建，编辑清预览、串行写入、过期与部分失败明确呈现", async () => {
  const original = { ...knowledgeApi }; const originalPick = workbenchApi.pickProjectDirectory;
  const plans: Array<Parameters<typeof knowledgeApi.planInitialization>[0]> = [];
  const creates: Array<Parameters<typeof knowledgeApi.createInitialization>[0]> = [];
  let gate: Promise<void> | undefined; let release!: () => void; let fail = false; let partialFailure = true;
  const plan = { target: "/fixture/基础库", directories: ["来源资料", "_templates"], files: [{ path: "_templates/通用记录.md", content: "---\ntitle: <标题>\n---" }], previewHash: "a".repeat(64), sourcePath: "/fixture/SKILL.md", sourceHash: "b".repeat(64), sourceVersion: "b".repeat(12) };
  knowledgeApi.planInitialization = async (input) => { plans.push(input); await gate; return { ...plan, target: `${input.parentDirectory}/${input.name}` }; };
  knowledgeApi.createInitialization = async (input) => { creates.push(input); await gate; if (fail) throw new KnowledgeApiError("磁盘写入中断", "CREATE_FAILED", partialFailure ? ["/fixture/基础库", "/fixture/基础库/来源资料"] : [], `${input.parentDirectory}/${input.name}`); return { target: `${input.parentDirectory}/${input.name}`, createdDirectories: ["来源资料", "_templates"], createdFiles: ["_templates/通用记录.md"], sourceHash: plan.sourceHash }; };
  knowledgeApi.register = async () => { throw new Error("创建不能自动连接"); };
  workbenchApi.pickProjectDirectory = async () => ({ path: "/fixture" });
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } }); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function input(label: string, value: string) {
    const field = host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement; field.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  try {
    await act(async () => root.render(<KnowledgeInitializePanel />));
    assert.equal(creates.length, 0); assert.equal(button("预览新知识库").disabled, true);
    await act(async () => button("选择父目录").click()); await input("新知识库名称", "基础库");
    await act(async () => button("预览新知识库").click());
    assert.deepEqual(plans, [{ parentDirectory: "/fixture", name: "基础库" }]); assert.equal(creates.length, 0);
    assert.match(host.querySelector('[aria-label="新知识库创建预览"]')!.textContent!, /目标：\/fixture\/基础库.*来源摘要/);
    assert.equal(host.querySelector("code")?.textContent, plan.files[0]?.content);
    await input("新知识库名称", "另一库"); assert.equal(host.querySelector('[aria-label="新知识库创建预览"]'), null);
    await act(async () => button("预览新知识库").click());
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => button("确认创建新知识库").click());
    assert.ok([...host.querySelectorAll("button")].every((entry) => entry.disabled));
    await act(async () => button("确认创建新知识库").click()); assert.equal(creates.length, 1);
    assert.deepEqual(creates[0], { parentDirectory: "/fixture", name: "另一库", expectedPreviewHash: plan.previewHash });
    await act(async () => release()); gate = undefined;
    assert.match(host.querySelector('[aria-label="新知识库创建结果"]')!.textContent!, /基础知识库已创建：\/fixture\/另一库.*实际创建/);
    assert.match(host.textContent!, /现有连接保持原样/);
    await input("新知识库名称", "过期库"); gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => button("预览新知识库").click());
    await input("新知识库名称", "新名字"); await act(async () => release()); gate = undefined;
    assert.equal(host.querySelector('[aria-label="新知识库创建预览"]'), null);
    await act(async () => button("预览新知识库").click()); fail = true;
    await act(async () => button("确认创建新知识库").click());
    assert.match(host.textContent!, /新库创建未完成：磁盘写入中断.*部分路径已创建/);
    assert.match(host.textContent!, /\/fixture\/基础库\/来源资料/);
    assert.match(host.textContent!, /创建目标：\/fixture\/新名字/);
    assert.equal(host.querySelector('[aria-label="新知识库创建结果"]'), null);
    assert.equal(host.querySelector('[aria-label="新知识库创建预览"]'), null);
    assert.equal(creates.length, 2);
    await input("新知识库名称", "零创建失败库");
    assert.doesNotMatch(host.textContent!, /创建目标：|磁盘写入中断|部分路径已创建/);
    await act(async () => button("预览新知识库").click()); partialFailure = false;
    await act(async () => button("确认创建新知识库").click());
    assert.match(host.textContent!, /新库创建未完成：磁盘写入中断/);
    assert.match(host.textContent!, /创建目标：\/fixture\/零创建失败库/);
    assert.doesNotMatch(host.textContent!, /部分路径已创建/);
    await act(async () => button("预览新知识库").click());
    assert.doesNotMatch(host.textContent!, /创建目标：|磁盘写入中断/);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); workbenchApi.pickProjectDirectory = originalPick; }
});
