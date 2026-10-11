import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import fs from "node:fs/promises";
import path from "node:path";
import { KnowledgeIngestPanel } from "./KnowledgeIngestPanel.js";
import { knowledgeApi, type KnowledgeIngestRun } from "../lib/knowledge-api.js";
import type { KnowledgePreparationHandoff } from "../lib/conversation-api.js";

async function mount() {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  return { root: createRoot(host), host, window, button: (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === text)! };
}
const connection = { root: "/fixture/wiki", allowedDirectories: ["收件箱"], readonly: true as const, enabled: true };
const base: KnowledgeIngestRun = { version: 1, id: "run-1", projectId: "project", createdAt: "2026-10-09T00:00:00Z", state: "prepared", inboxPath: "收件箱/今日.md", inboxSha256: "inbox-hash", referencePaths: [], outcomes: { first: { state: "pending" }, second: { state: "pending" } }, entries: [
  { id: "first", title: "批量整理的经验", body: "已勾选的资料正文", url: "https://example.com/one", startLine: 3, endLine: 6, sha256: "one" },
  { id: "second", title: "追加已有主题页", body: "第二条已勾选资料", url: null, startLine: 8, endLine: 12, sha256: "two" }
] };
const reviewed: KnowledgeIngestRun = { ...base, state: "review", threadId: "thread", suggestions: [
  { entryId: "first", decision: "create", targetPath: "项目/图言/整理经验.md", newContent: "# 整理经验\n先选择资料，再逐条核对。", linkToPath: "", mocPath: "项目/图言/MOC.md", reason: "形成独立经验页，保留资料来源。" },
  { entryId: "second", decision: "append", targetPath: "主题/已有页.md", newContent: "补充本次实践。", linkToPath: "", mocPath: null, reason: "沿用已有主题，追加本次经验。" }
] };

test("关闭收件箱面板取消初始只读请求，不继续读取历史或触发写入", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let signal: AbortSignal | undefined; let historyReads = 0;
  knowledgeApi.status = async passed => { signal = passed; return new Promise((_resolve, reject) => passed?.addEventListener("abort", () => reject(passed.reason), { once: true })); };
  knowledgeApi.ingestList = async () => { historyReads++; return []; };
  try {
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="project" cwd="/fixture" />));
    assert.ok(signal); assert.equal(signal.aborted, false);
    await act(async () => ui.root.unmount()); assert.equal(signal.aborted, true); assert.equal(historyReads, 0);
  } finally { Object.assign(knowledgeApi, original); }
});

test("收件箱完成标记只在结束且成功后出现，预览不写入，确认和取消分别处理", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let confirms = 0;
  let value: KnowledgeIngestRun = { ...reviewed, state: "completed", outcomes: { first: { state: "saved" }, second: { state: "discarded" } } };
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.ingestList = async () => [value]; knowledgeApi.ingestRun = async () => value;
  knowledgeApi.ingestInboxPreview = async () => ({ runId: value.id, previewId: "mark", previewHash: "hash", expiresAt: Date.now() + 60000, target: "/fixture/wiki/inbox.md", content: "原文\n✅ 已 ingest → [[页]]\n", addedMarkers: ["✅ 已 ingest → [[页]]"], backupPath: "/fixture/backup" });
  knowledgeApi.ingestInboxConfirm = async input => { assert.equal(input.confirmed, true); confirms++; value = { ...value, inboxMark: { state: "saved", beforeSha256: "before", afterSha256: "after", backupPath: "/fixture/backup", entryIds: ["first"] } }; return value; };
  try {
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="project" cwd="/fixture" />));
    await act(async () => [...ui.host.querySelectorAll("button")].find(button => button.textContent?.includes(value.createdAt))!.click());
    await act(async () => ui.button("预览收件箱完成标记").click()); assert.equal(confirms, 0); assert.ok(ui.host.querySelector('[aria-label="收件箱完成标记预览"]'));
    await act(async () => ui.button("取消回写").click()); assert.equal(confirms, 0); assert.equal(ui.host.querySelector('[aria-label="收件箱完成标记预览"]'), null);
    await act(async () => ui.button("预览收件箱完成标记").click()); await act(async () => ui.button("确认回写完成标记").click());
    assert.equal(confirms, 1); assert.match(ui.host.textContent!, /完成标记已写入/); assert.equal(ui.button("预览收件箱完成标记"), undefined);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("收件箱快照、会话交接、建议审阅、单条确认、部分结果与重开，导航失败保留原成功", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let run = structuredClone(base); const calls: string[] = []; let sent: KnowledgePreparationHandoff | undefined;
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } });
  knowledgeApi.ingestList = async () => [];
  knowledgeApi.list = async (directory) => { calls.push(`list:${directory}`); return { scanned: 2, truncated: false, entries: [{ name: "今日.md", path: "收件箱/今日.md", type: "file" }, { name: "参考.md", path: "收件箱/参考.md", type: "file" }] }; };
  knowledgeApi.ingestSnapshot = async (input) => { calls.push("snapshot"); assert.deepEqual(input, { projectId: "project", inboxPath: base.inboxPath, referencePaths: ["收件箱/参考.md"] }); return run; };
  const handoff: KnowledgePreparationHandoff = { requestId: "request", intent: "请审阅已勾选资料", thread: { id: "thread", cwd: "/fixture/project" }, link: { threadId: "thread", cwd: "/fixture/project", createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "fixture", requestId: "request", workflowId: "obsidian-wiki", connection, rule: { name: "obsidian-wiki", path: "/fixture/skill", sha256: "rule" }, ingest: { projectId: "project", runId: base.id } } } };
  knowledgeApi.ingestStart = async (input) => { calls.push("start"); assert.deepEqual(input, { projectId: "project", runId: base.id, cwd: "/fixture/project" }); return handoff; };
  knowledgeApi.ingestReview = async (input) => { calls.push("review"); assert.deepEqual(input, { projectId: "project", runId: base.id, threadId: "thread" }); run = structuredClone(reviewed); return run; };
  knowledgeApi.ingestPreview = async ({ entryId }) => { calls.push(`preview:${entryId}`); return { runId: base.id, entryId, previewId: "preview", previewHash: "hash", expiresAt: Date.now() + 60000, status: "preview", save: { previewId: "preview", previewHash: "hash", expiresAt: Date.now() + 60000, targetPath: "项目/图言/整理经验.md", target: "/fixture/wiki/项目/图言/整理经验.md", title: "整理经验", content: "# 整理经验\n先选择资料，再逐条核对。", originalContent: "", addedContent: "# 整理经验\n先选择资料，再逐条核对。", diff: "+经验", bytes: 60, sha256: "content", sourceSha256: "source", operation: "create_only", version: "fixture" } }; };
  knowledgeApi.ingestConfirm = async (input) => { calls.push(`confirm:${input.entryId}`); assert.equal(input.expectedPreviewHash, "hash"); assert.equal(input.confirmed, true); run = { ...run, state: "partial", outcomes: { ...run.outcomes, [input.entryId]: input.entryId === "first" ? { state: "saved", result: { status: "saved", path: "项目/图言/整理经验.md", target: "/fixture/wiki/项目/图言/整理经验.md", content: "# 整理经验\n先选择资料，再逐条核对。", bytes: 60, sha256: "saved", operation: "create_only" } } : { state: "failed", reason: "已有主题页发生变化，请重新预览。" } } }; if (input.entryId === "second") throw new Error("已有主题页发生变化，请重新预览。"); return run; };
  knowledgeApi.ingestMocPreview = async ({ entryId }) => { calls.push("moc-preview"); return { runId: base.id, entryId, previewId: "moc", previewHash: "moc-hash", expiresAt: Date.now() + 60000, status: "preview", reason: "向项目/图言/MOC.md追加链接" }; };
  knowledgeApi.ingestMocConfirm = async () => { calls.push("moc-confirm"); run = { ...run, outcomes: { ...run.outcomes, first: { ...run.outcomes.first!, moc: { state: "failed", reason: "导航页已变化，补链未完成。" } } } }; throw new Error("导航页已变化，补链未完成。"); };
  knowledgeApi.ingestRun = async (input) => { calls.push("reopen"); assert.equal(input.runId, base.id); return run; };
  const render = (incoming = false) => <KnowledgeIngestPanel projectId="project" cwd="/fixture/project" onPreparation={(value) => { sent = value; }} {...(incoming ? { handoff: { projectId: "project", runId: base.id, threadId: "thread" } } : {})} />;
  const evidence = path.resolve(".tmp/knowledge-ingest-20261009/ui");
  async function capture(name: string) { await fs.mkdir(evidence, { recursive: true }); await fs.writeFile(path.join(evidence, name), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1050px;margin:24px auto"><div class="studio-settings-main__body">${ui.host.innerHTML}</div></main></body></html>`); }
  try {
    await act(async () => ui.root.render(render())); assert.deepEqual(calls, []);
    const choose = async (label: string, value: string) => { const field = ui.host.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement; await act(async () => { const options = [...field.querySelectorAll("option")]; for (const option of options) option.selected = false; options.find((option) => option.value === value)!.selected = true; field.dispatchEvent(new ui.window.Event("change", { bubbles: true })); }); };
    await choose("收件箱授权目录", "收件箱"); await choose("收件箱文件", base.inboxPath);
    const check = ui.host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    // linkedom 不模拟浏览器的 checkbox 默认动作，通过 React 事件设置选择。
    if (!check.checked) await act(async () => { check.checked = true; check.dispatchEvent(new ui.window.Event("click", { bubbles: true })); });
    await act(async () => ui.button("查看已勾选条目").click()); assert.match(ui.host.textContent!, /已勾选 2 条/); assert.equal(calls.includes("review"), false);
    await act(async () => ui.button("进入沉淀准备会话").click()); assert.equal(sent?.thread.id, "thread"); assert.equal(calls.filter((item) => item.startsWith("confirm:")).length, 0);
    await act(async () => ui.root.render(render(true))); assert.match(ui.host.textContent!, /新建知识页.*理由：形成独立经验页/); await capture("normal-plan.html");
    await act(async () => ui.button("预览这一条：批量整理的经验").click()); assert.match(ui.host.querySelector('[aria-label="单条沉淀实际预览"]')!.textContent!, /实际目标.*本次新增内容/);
    await act(async () => { ui.button("确认只处理这一条").click(); ui.button("确认只处理这一条").click(); }); assert.deepEqual(calls.filter((item) => item.startsWith("confirm:")), ["confirm:first"]);
    await act(async () => ui.button("预览这一条：追加已有主题页").click()); await act(async () => ui.button("确认只处理这一条").click()); assert.match(ui.host.textContent!, /部分处理完成.*已有主题页发生变化/s);
    await act(async () => ui.button("另行预览导航补链：批量整理的经验").click()); assert.equal(calls.includes("moc-confirm"), false);
    await act(async () => ui.button("确认只补这一条导航链接").click()); assert.match(ui.host.textContent!, /导航页已变化.*原条目保存结果保留/); await capture("partial-result.html");
    const reopen = [...ui.host.querySelectorAll("button")].find((button) => button.textContent?.includes("部分处理完成"))!;
    await act(async () => reopen.click()); assert.ok(calls.includes("reopen")); assert.match(ui.host.textContent!, /已保存并核对.*未完成/s);
    assert.match(ui.host.textContent!, /另行预览并确认收件箱完成标记，原文与备份保留/);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("无项目和未连接不列目录、不读取记录；项目切换忽略旧响应", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let lists = 0; let runs = 0; let resolve: ((value: Awaited<ReturnType<typeof knowledgeApi.status>>) => void) | undefined;
  knowledgeApi.status = async () => ({ configured: false, connection: null, health: { ok: false } });
  knowledgeApi.list = async () => { lists++; throw new Error("不应列目录"); }; knowledgeApi.ingestList = async () => { runs++; return []; };
  try {
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="" cwd="" />)); assert.match(ui.host.textContent!, /先选择一个图言项目/); assert.equal(lists + runs, 0);
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="project" cwd="" />)); assert.match(ui.host.textContent!, /先连接知识库/); assert.equal(lists + runs, 0);
    knowledgeApi.status = () => new Promise((done) => { resolve = done; });
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="old" cwd="" />));
    knowledgeApi.status = async () => ({ configured: false, connection: null, health: { ok: false } });
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="new" cwd="" />));
    await act(async () => resolve!({ configured: true, connection, health: { ok: true } })); assert.equal(runs, 0); assert.equal(ui.host.querySelector('[aria-label="收件箱授权目录"]'), null);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("重开已存在、不入库与未核实结果保持准确，未核实条目没有重复写入入口", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let confirms = 0;
  const value: KnowledgeIngestRun = { ...reviewed, state: "partial", entries: [...reviewed.entries, { ...reviewed.entries[0]!, id: "third", title: "未核实目标" }], outcomes: { first: { state: "already_present", reason: "相同来源已记录。" }, second: { state: "discarded", reason: "不适合当前知识库。" }, third: { state: "unverified", reason: "写入已执行，最终结果未核实。" } }, suggestions: [...reviewed.suggestions!.map((item, index) => ({ ...item, decision: index ? "discard" as const : "link_only" as const })), { ...reviewed.suggestions![0]!, entryId: "third" }] };
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.ingestList = async () => [value]; knowledgeApi.ingestRun = async () => value; knowledgeApi.ingestConfirm = async () => { confirms++; throw new Error("不应写入"); };
  try {
    await act(async () => ui.root.render(<KnowledgeIngestPanel projectId="project" cwd="/fixture" />));
    await act(async () => [...ui.host.querySelectorAll("button")].find((button) => button.textContent?.includes("部分处理完成"))!.click());
    assert.match(ui.host.textContent!, /内容已存在.*只补链接/s); assert.match(ui.host.textContent!, /已确认不入库.*不入库/s); assert.match(ui.host.textContent!, /结果未核实.*写入已执行/s);
    assert.equal([...ui.host.querySelectorAll("button")].some((button) => button.textContent?.startsWith("预览这一条")), false); assert.equal(confirms, 0);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});
