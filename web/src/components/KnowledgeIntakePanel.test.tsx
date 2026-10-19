import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import fs from "node:fs/promises";
import path from "node:path";
import { KnowledgeIntakePanel } from "./KnowledgeIntakePanel.js";
import { KnowledgeSavePanel, type KnowledgeSaveHandoff } from "./KnowledgeSavePanel.js";
import { knowledgeApi, type KnowledgeIntakeRun } from "../lib/knowledge-api.js";
import { projectContentApi } from "../lib/project-content-api.js";
import type { KnowledgePreparationHandoff } from "../lib/conversation-api.js";

const connection = { root: "/fixture/wiki", allowedDirectories: ["项目/工作台"], readonly: true as const, enabled: true };
const draft = { id: "intake-draft", title: "可复用的资料整理方法", kind: "text" as const, status: "draft" as const, path: "/fixture/project/content/items/intake-draft.md", tool: "创作会话", timestamp: 1 };
const prepared: KnowledgeIntakeRun = { version: 1, id: "intake-run", projectId: "project", createdAt: "2026-10-09T06:00:00Z", state: "prepared", inputSha256: "input-hash", sourceText: "先选择明确的资料，再逐条核对。原文里提到发飞书。", sourceUrl: "https://example.com/article", intent: "提炼可复用的方法", requestFeishuSuggestion: false, referencePaths: [] };
const reviewed: KnowledgeIntakeRun = { ...prepared, state: "review", threadId: "intake-thread", reviewHash: "review-hash", result: { runId: prepared.id, inputSha256: prepared.inputSha256, sourceType: "webpage", title: draft.title, summary: "整理需要明确来源，并保留可复核的结论。", judgment: { intent_type: "external_source", primary_destination: "obsidian", obsidian_layer: "note", raw_level: "raw-lite", feishu_action: "none", needs_user_confirmation: false, should_reject_or_ask: false, decision_basis: "内容具有可复用的方法，适合形成整理笔记。" }, targetDirectory: "项目/工作台", draftMarkdown: "# 可复用的资料整理方法\n\n先限定材料范围，再逐条核对。\n\n来源：https://example.com/article\nINTAKE_DRAFT_END", dedupe: { status: "not_checked", referencePaths: [], reason: "本次未选择参考页，不代表全库无重复。" }, associations: [], feishuSuggestion: "", nextSteps: ["确认草稿是否保留，再选择知识页保存位置。"] } };
const handoff: KnowledgePreparationHandoff = { requestId: "intake-run", intent: "根据已冻结正文提供分流报告", thread: { id: "intake-thread", cwd: "/fixture/project" }, link: { threadId: "intake-thread", cwd: "/fixture/project", createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: "intake-run", workflowId: "obsidian-intake", connection, rule: { name: "obsidian-intake", path: "/fixture/skill", sha256: "rule" }, companion: { id: "writing-methodology", path: "/fixture/writing", sha256: "writing", bytes: 20 }, intake: { projectId: "project", runId: "intake-run" } } } };
async function mount() {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client");
  const button = (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === text)!;
  async function input(label: string, value: string) {
    const element = host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(element, value); element.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  return { root: createRoot(host), host, window, button, input };
}

test("初始化记录或连接读取失败可重试，重复点击不重叠且失败保留表单", async () => {
  for (const failing of ["records", "status"]) {
    const original = { ...knowledgeApi }; const ui = await mount();
    let attempts = 0; let finish: (() => void) | undefined; let snapshots = 0;
    const read = async () => {
      attempts++;
      if (attempts === 1) throw new Error("首次连接中断");
      if (attempts === 2) throw new Error("再次连接中断");
      await new Promise<void>((resolve) => { finish = resolve; });
    };
    knowledgeApi.intakeList = async () => { if (failing === "records") await read(); return []; };
    knowledgeApi.status = async () => { if (failing === "status") await read(); return { configured: true, connection, health: { ok: true } }; };
    knowledgeApi.intakeSnapshot = async () => { snapshots++; return prepared; };
    try {
      await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" />));
      const stage = failing === "records" ? "项目分流记录" : "知识库连接状态";
      assert.match(ui.host.textContent!, new RegExp(`${stage}读取失败：首次连接中断`));
      assert.doesNotMatch(ui.host.textContent!, /请先连接只读知识库/);
      assert.equal(ui.button("准备这份资料").disabled, true);
      await ui.input("资料正文", "保留的正文"); await ui.input("资料整理要求", "保留的要求");
      await act(async () => ui.button("重新读取").click());
      assert.match(ui.host.textContent!, new RegExp(`${stage}读取失败：再次连接中断`));
      assert.equal((ui.host.querySelector('[aria-label="资料正文"]') as HTMLTextAreaElement).value, "保留的正文");
      assert.equal((ui.host.querySelector('[aria-label="资料整理要求"]') as HTMLTextAreaElement).value, "保留的要求");
      const retry = ui.button("重新读取");
      await act(async () => { retry.click(); retry.click(); });
      assert.equal(attempts, 3); assert.equal(ui.button("准备这份资料").disabled, true);
      await act(async () => finish!());
      assert.equal(ui.host.querySelector('[role="alert"]'), null); assert.equal(ui.button("重新读取"), undefined);
      assert.equal(ui.button("准备这份资料").disabled, false);
      assert.equal((ui.host.querySelector('[aria-label="资料正文"]') as HTMLTextAreaElement).value, "保留的正文");
      await act(async () => ui.button("准备这份资料").click()); assert.equal(snapshots, 1);
    } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
  }
});

test("旧项目重试响应及卸载后响应不污染新项目状态", async () => {
  const original = { ...knowledgeApi }; const ui = await mount();
  let reads = 0; let finish: ((records: KnowledgeIntakeRun[]) => void) | undefined; let statusReads = 0;
  knowledgeApi.intakeList = async (projectId) => {
    if (projectId === "other") return [];
    if (++reads === 1) throw new Error("暂时失败");
    return new Promise((resolve) => { finish = resolve; });
  };
  knowledgeApi.status = async () => { statusReads++; return { configured: true, connection, health: { ok: true } }; };
  try {
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" />));
    await act(async () => ui.button("重新读取").click());
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="other" cwd="/fixture" />));
    await ui.input("资料正文", "新项目正文");
    await act(async () => finish!([reviewed]));
    assert.equal(statusReads, 1); assert.doesNotMatch(ui.host.textContent!, /可复用的资料整理方法/);
    assert.equal((ui.host.querySelector('[aria-label="资料正文"]') as HTMLTextAreaElement).value, "新项目正文");
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" />));
    await act(async () => ui.root.unmount());
    await act(async () => finish!([reviewed])); assert.equal(statusReads, 1); assert.equal(ui.host.textContent, "");
  } finally { Object.assign(knowledgeApi, original); }
});

test("正文与链接冻结后只交接准备会话，审阅中文报告后明确保存，继续入库选择真实草稿", async () => {
  const original = { ...knowledgeApi }; const contentOriginal = { ...projectContentApi }; const ui = await mount();
  const calls: string[] = []; let run = structuredClone(prepared); let preparedHandoff: KnowledgePreparationHandoff | undefined; let received: KnowledgeSaveHandoff | null = null; let reviews = 0; let saves = 0; let knowledgeWrites = 0;
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.intakeList = async () => []; knowledgeApi.ingestList = async () => [];
  knowledgeApi.list = async () => ({ scanned: 0, truncated: false, entries: [] });
  knowledgeApi.intakeSnapshot = async (input) => { calls.push("snapshot"); assert.deepEqual(input, { projectId: "project", sourceText: prepared.sourceText, sourceUrl: prepared.sourceUrl, intent: prepared.intent, requestFeishuSuggestion: false, referencePaths: [] }); return run; };
  knowledgeApi.intakeStart = async (input) => { calls.push("start"); assert.deepEqual(input, { projectId: "project", runId: prepared.id, cwd: "/fixture/project" }); return handoff; };
  knowledgeApi.intakeReview = async (input) => { calls.push("review"); reviews++; assert.deepEqual(input, { projectId: "project", runId: prepared.id, threadId: "intake-thread" }); run = structuredClone(reviewed); return run; };
  knowledgeApi.intakeSave = async (input) => { calls.push("save"); saves++; assert.deepEqual(input, { projectId: "project", runId: prepared.id, expectedReviewHash: "review-hash", confirmed: true }); run = { ...run, state: "saved", savedDraft: { id: draft.id, status: "saved", expectedSha256: "draft-sha", item: draft } }; return { run, draft }; };
  knowledgeApi.intakeRun = async () => { calls.push("reopen"); return run; };
  knowledgeApi.previewSave = async () => { knowledgeWrites++; throw new Error("不能自动预览知识写入"); }; knowledgeApi.confirmSave = async () => { knowledgeWrites++; throw new Error("不能自动写库"); };
  projectContentApi.list = async () => saves ? [draft] : [];
  function Flow({ review = false }: { review?: boolean }) {
    const [saveHandoff, setSaveHandoff] = React.useState<KnowledgeSaveHandoff | null>(null);
    return <><KnowledgeIntakePanel projectId="project" cwd="/fixture/project" onPreparation={(value) => { preparedHandoff = value; }} {...(review ? { handoff: { projectId: "project", runId: prepared.id, threadId: "intake-thread" } } : {})} onContinueSave={(value) => { received = value; setSaveHandoff(value); }} /><KnowledgeSavePanel projectId="project" handoff={saveHandoff} onHandoffConsumed={() => setSaveHandoff(null)} /></>;
  }
  const evidence = path.resolve(".tmp/knowledge-intake-20261009/ui");
  async function capture(name: string) { await fs.mkdir(evidence, { recursive: true }); const panel = ui.host.querySelector('[aria-label="本地资料分流"]')!; await fs.writeFile(path.join(evidence, name), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1050px;margin:24px auto"><div class="studio-settings-main__body">${panel.outerHTML}</div></main></body></html>`); }
  try {
    await act(async () => ui.root.render(<Flow />)); assert.deepEqual(calls, []);
    await ui.input("资料正文", prepared.sourceText); await ui.input("资料来源链接", prepared.sourceUrl!); await ui.input("资料整理要求", prepared.intent);
    assert.equal((ui.host.querySelector('[aria-label="仅请求飞书收录建议"]') as HTMLInputElement).checked, false);
    await act(async () => ui.button("准备这份资料").click()); assert.ok(ui.button("进入资料准备会话"), ui.host.textContent!); await act(async () => ui.button("进入资料准备会话").click());
    assert.equal(preparedHandoff?.thread.id, "intake-thread"); assert.equal(reviews, 0); assert.equal(saves, 0);
    await act(async () => ui.root.render(<Flow review />)); assert.equal(reviews, 1); assert.equal(saves, 0);
    assert.match(ui.host.querySelector('[aria-label="中文资料分流报告"]')!.textContent!, /网页资料.*本地知识库.*判断依据.*未检查重复/s); assert.equal(ui.host.querySelector('[aria-label="资料分流完整草稿"]')!.textContent, reviewed.result!.draftMarkdown); assert.match(ui.host.textContent!, /正文由用户提供，未自动访问网页/); await capture("report.html");
    await act(async () => { ui.button("确认保存为项目草稿").click(); ui.button("确认保存为项目草稿").click(); });
    assert.equal(saves, 1); assert.match(ui.host.querySelector('[aria-label="资料分流草稿保存结果"]')!.textContent!, /已保存为项目草稿，知识库未写入/); assert.equal(received, null); await capture("saved-result.html");
    await act(async () => ui.button("继续保存到知识库").click()); assert.equal(received!.contentId, draft.id); assert.equal(received!.projectId, "project"); assert.equal((ui.host.querySelector('[aria-label="入库项目草稿"]') as HTMLSelectElement).value, draft.id); assert.equal(knowledgeWrites, 0);
    const reopen = [...ui.host.querySelectorAll("button")].find((button) => button.textContent?.includes(`${draft.title} · 项目草稿已保存`))!;
    await act(async () => reopen.click()); assert.ok(calls.includes("reopen")); assert.equal(ui.button("确认保存为项目草稿"), undefined); assert.equal(saves, 1);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); Object.assign(projectContentApi, contentOriginal); }
});

test("只有链接不准备、不调用模型，飞书选项默认关闭且正文措辞不改变开关", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let snapshots = 0; let starts = 0; let folders = 0;
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.intakeList = async () => [];
  knowledgeApi.intakeSnapshot = async (input) => { snapshots++; assert.equal(input.requestFeishuSuggestion, false); return { ...prepared, ...input }; };
  knowledgeApi.intakeStart = async () => { starts++; return handoff; }; knowledgeApi.list = async () => { folders++; return { scanned: 0, truncated: false, entries: [] }; };
  try {
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" />)); assert.equal(folders, 0);
    await ui.input("资料来源链接", "https://example.com/only-url"); await act(async () => ui.button("准备这份资料").click()); assert.match(ui.host.textContent!, /请提供资料正文.*不会自动访问网页/); assert.equal(snapshots + starts, 0);
    await ui.input("资料正文", "请把这段正文发飞书"); await act(async () => ui.button("准备这份资料").click()); assert.equal(snapshots, 1); assert.equal(starts, 0);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("参考页仅按明确目录选择读取，飞书建议只由独立勾选控制", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); const selected: unknown[] = []; const listed: string[] = [];
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.intakeList = async () => [];
  knowledgeApi.list = async (directory) => { listed.push(directory); return { scanned: 2, truncated: false, entries: [{ path: "项目/工作台/参考.md", name: "参考.md", type: "file" }, { path: "项目/工作台/未选.md", name: "未选.md", type: "file" }] }; };
  knowledgeApi.intakeSnapshot = async (input) => { selected.push(input); return { ...prepared, ...input }; };
  try {
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" />)); assert.deepEqual(listed, []);
    const field = ui.host.querySelector('[aria-label="资料参考授权目录"]') as HTMLSelectElement;
    await act(async () => { const options = [...field.querySelectorAll("option")]; for (const option of options) option.selected = false; options.find((option) => option.value === "项目/工作台")!.selected = true; field.dispatchEvent(new ui.window.Event("change", { bubbles: true })); });
    await ui.input("资料正文", "本次提供正文");
    const reference = [...ui.host.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent === "项目/工作台/参考.md") as HTMLInputElement;
    const feishu = ui.host.querySelector('[aria-label="仅请求飞书收录建议"]') as HTMLInputElement;
    await act(async () => { reference.checked = true; reference.dispatchEvent(new ui.window.Event("click", { bubbles: true })); feishu.checked = true; feishu.dispatchEvent(new ui.window.Event("click", { bubbles: true })); });
    await act(async () => ui.button("准备这份资料").click());
    assert.deepEqual(listed, ["项目/工作台"]); assert.deepEqual(selected, [{ projectId: "project", sourceText: "本次提供正文", sourceUrl: null, intent: "", requestFeishuSuggestion: true, referencePaths: ["项目/工作台/参考.md"] }]);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("信息不足、不入库、一次性用途和空草稿不开放保存；旧参考失效仍可重开只读报告", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let saves = 0; let directoryReads = 0;
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: false, error: "旧参考目录已不可读" } });
  let value = structuredClone(reviewed);
  knowledgeApi.intakeList = async () => [value]; knowledgeApi.intakeRun = async () => value; knowledgeApi.intakeSave = async () => { saves++; throw new Error("不应保存"); }; knowledgeApi.list = async () => { directoryReads++; throw new Error("不应列目录"); };
  try {
    for (const reason of ["clarify", "none", "one_off", "empty", "stale", "unverified"]) {
      value = structuredClone(reviewed);
      if (reason === "clarify") value.result!.judgment.should_reject_or_ask = true;
      if (reason === "none") value.result!.judgment.primary_destination = "none";
      if (reason === "one_off") value.result!.judgment.intent_type = "one_off";
      if (reason === "empty") value.result!.draftMarkdown = "";
      if (reason === "stale") value.state = "stale";
      if (reason === "unverified") { value.state = "unverified"; value.savedDraft = { id: draft.id, status: "unverified", expectedSha256: "sha", reason: "文件未完成核实" }; }
      await act(async () => ui.root.render(<KnowledgeIntakePanel key={reason} projectId="project" cwd="/fixture" onContinueSave={() => assert.fail("未核实不能交接")} />));
      const history = [...ui.host.querySelectorAll("button")].find((button) => button.textContent?.startsWith(`${draft.title} ·`))!;
      await act(async () => history.click()); assert.ok(ui.host.querySelector('[aria-label="中文资料分流报告"]')); assert.equal(ui.button("确认保存为项目草稿"), undefined); assert.equal(ui.button("继续保存到知识库"), undefined);
    }
    assert.equal(directoryReads, 0); assert.equal(saves, 0);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});

test("切换项目时忽略旧准备响应，异项目或异线程报告不能接入", async () => {
  const original = { ...knowledgeApi }; const ui = await mount(); let resolve: ((value: KnowledgeIntakeRun) => void) | undefined; let handoffs = 0;
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } }); knowledgeApi.intakeList = async () => [];
  knowledgeApi.intakeSnapshot = () => new Promise((done) => { resolve = done; }); knowledgeApi.intakeReview = async () => ({ ...reviewed, threadId: "other-thread" });
  try {
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" onPreparation={() => handoffs++} />)); await ui.input("资料正文", "资料正文");
    await act(async () => ui.button("准备这份资料").click());
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="other" cwd="/fixture" onPreparation={() => handoffs++} />));
    await act(async () => resolve!(prepared)); assert.equal(ui.host.querySelector('[aria-label="资料分流处理记录"]'), null); assert.equal(handoffs, 0);
    await act(async () => ui.root.render(<KnowledgeIntakePanel projectId="project" cwd="/fixture" handoff={{ projectId: "project", runId: prepared.id, threadId: "intake-thread" }} />)); assert.match(ui.host.textContent!, /分流报告与准备会话不一致/); assert.equal(ui.host.querySelector('[aria-label="中文资料分流报告"]'), null);
  } finally { await act(async () => ui.root.unmount()); Object.assign(knowledgeApi, original); }
});
