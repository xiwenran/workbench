import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { CollaborationContract, CollaborationSnapshot, CollaborationTask } from "@core/conversation-types.js";
import { ConversationCollaboration, collaborationState, emptyCollaboration, useCollaboration } from "./ConversationCollaboration.js";
import { conversationApi } from "../lib/conversation-api.js";

const contract: CollaborationContract = { name: "整理目录", goal: "整理指定文件", references: ["/work/source.md"], writableFiles: ["/work/result.md"], completionCriteria: ["结果可读"], resultLocations: ["/work/result.md"] };
function task(threadId: string, change: Partial<CollaborationTask> = {}): CollaborationTask { return { kind: "independent", taskId: `${threadId}-task`, revision: 1, controllerThreadId: threadId, executorThreadId: `${threadId}-executor`, cwd: "/work", contract, contractHash: "hash", previewId: "preview", generation: 1, currentTurnId: "turn", executionState: "running", reviewState: "unreviewed", evidenceRefs: [], createdAt: "now", updatedAt: "now", ...change }; }
async function mount() {
  const originalOutcomes = conversationApi.listCollaborationOutcomes;
  conversationApi.listCollaborationOutcomes = async () => [];
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  const saved = new Map<string, string>();
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const render = async (node: React.ReactNode) => act(async () => root.render(node));
  const click = async (label: string) => act(async () => { const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label); assert.ok(button, label); button.click(); });
  const fill = async (node: HTMLTextAreaElement | HTMLInputElement, value: string) => act(async () => { const setter = Object.getOwnPropertyDescriptor(node.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, "value")!.set!; setter.call(node, value); node.dispatchEvent(new window.Event("input", { bubbles: true })); });
  return { host, saved, render, click, fill, close: () => act(async () => { root.unmount(); conversationApi.listCollaborationOutcomes = originalOutcomes; }) };
}

test("明确填写范围并确认才创建派发，连续点击只提交一个操作", async context => {
  const ui = await mount(); let prepares = 0, confirms = 0; let resolve!: (value: CollaborationTask) => void;
  context.mock.method(conversationApi, "prepareCollaboration", async (id: string, input: Parameters<typeof conversationApi.prepareCollaboration>[1]) => { assert.ok("contract" in input); prepares++; return { previewId: "confirmed-preview", operationId: input.operationId, controllerThreadId: id, contract: input.contract, contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" } }; });
  context.mock.method(conversationApi, "confirmCollaboration", (_id: string, input: Parameters<typeof conversationApi.confirmCollaboration>[1]) => { confirms++; assert.equal(input.confirmed, true); assert.equal(input.expectedContractHash, "hash"); return new Promise<CollaborationTask>(done => { resolve = done; }); });
  try {
    await ui.render(<ConversationCollaboration threadId="create-case" snapshot={emptyCollaboration()} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={() => {}} />);
    await ui.click("新建独立协作任务"); assert.equal(prepares, 0); assert.equal(confirms, 0);
    const values = [contract.name, contract.goal, contract.references[0], contract.writableFiles[0], contract.completionCriteria[0], contract.resultLocations[0]];
    for (const [index, field] of [...document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')].entries()) await ui.fill(field, values[index]);
    await ui.click("核对任务范围"); assert.equal(prepares, 1); assert.equal(confirms, 0);
    await ui.click("确认创建并派发"); await ui.click("确认创建并派发"); assert.equal(confirms, 1);
    await act(async () => resolve(task("create-case"))); assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { await ui.close(); }
});

test("主从打开、来源跳转、专用发送与精确停止使用真实身份", async context => {
  const ui = await mount(); const current = task("routing-case"); const opens: string[] = []; const sent: unknown[] = []; const stopped: unknown[] = [];
  context.mock.method(conversationApi, "sendCollaboration", async (...args: Parameters<typeof conversationApi.sendCollaboration>) => { sent.push(args); return { task: current, message: {} }; });
  context.mock.method(conversationApi, "stopCollaboration", async (...args: Parameters<typeof conversationApi.stopCollaboration>) => { stopped.push(args); return current; });
  const snapshot: CollaborationSnapshot = { tasks: [current], questions: [], messages: [{ messageId: "m", operationId: "op", taskId: current.taskId, generation: 1, source: { actor: "agent", threadId: current.executorThreadId! }, targetThreadId: current.controllerThreadId, body: "进度回传", bodySha256: "body", status: "delivered", createdAt: "now" }] };
  try {
    await ui.render(<ConversationCollaboration threadId={current.controllerThreadId} snapshot={snapshot} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={id => opens.push(id)} />);
    await ui.click("打开执行会话"); await ui.click("来自执行者 · 关联会话"); assert.deepEqual(opens, [current.executorThreadId, current.executorThreadId]);
    await ui.fill(ui.host.querySelector("textarea")!, "补充具体要求"); await ui.click("发送补充"); await ui.click("停止任务");
    assert.equal((sent[0] as unknown[])[0], current.controllerThreadId); assert.equal((sent[0] as unknown[])[1], current.taskId);
    assert.equal(((sent[0] as unknown[])[2] as { contractHash: string }).contractHash, "hash");
    assert.equal(((stopped[0] as unknown[])[2] as { expectedTurnId: string }).expectedTurnId, "turn");
    await ui.render(<ConversationCollaboration key="executor" threadId={current.executorThreadId!} snapshot={snapshot} loading={false} error="" executor canCreate={false} onRefresh={() => {}} onOpen={id => opens.push(id)} />);
    await ui.click("打开主会话"); assert.equal(opens[opens.length - 1], current.controllerThreadId);
    assert.equal([...ui.host.querySelectorAll("button")].some(button => button.textContent === "新建独立协作任务"), false);
  } finally { await ui.close(); }
});

test("共享问题使用相同问题身份，重复点击不生成第二操作", async context => {
  const ui = await mount(); const current = task("question-case"); const calls: unknown[][] = []; let resolve!: (value: unknown) => void;
  context.mock.method(conversationApi, "answerCollaboration", (...args: Parameters<typeof conversationApi.answerCollaboration>) => { calls.push(args); return new Promise(done => { resolve = done; }); });
  const snapshot: CollaborationSnapshot = { tasks: [current], messages: [], questions: [{ questionId: "same-question", taskId: current.taskId, generation: 1, revision: 2, origin: { threadId: current.executorThreadId!, turnId: "turn", requestId: "request", connectionNonce: "nonce", method: "item/tool/requestUserInput" }, questions: [{ id: "answer", question: "是否按原范围完成？" }], payloadHash: "payload", state: "open" }] };
  try {
    await ui.render(<ConversationCollaboration threadId={current.controllerThreadId} snapshot={snapshot} loading={false} error="" executor={false} canCreate={false} onRefresh={() => {}} onOpen={() => {}} />);
    assert.equal(ui.host.querySelector("[data-question-id]")?.getAttribute("data-question-id"), "same-question");
    await ui.fill(ui.host.querySelector<HTMLInputElement>('[aria-label="answer的回答"]')!, "是");
    await ui.click("提交回答"); await ui.click("提交回答"); assert.equal(calls.length, 1); assert.equal(calls[0][1], "same-question");
    assert.deepEqual((calls[0][2] as { answers: unknown }).answers, { answer: { answers: ["是"] } });
    await act(async () => resolve(snapshot.questions[0]));
  } finally { await ui.close(); }
});

test("版本冲突展示原错误，网络失败保留操作且刷新不再发送", async context => {
  const ui = await mount(); let current = task("failure-case"); let calls = 0;
  context.mock.method(conversationApi, "sendCollaboration", async () => { calls++; if (calls === 1) throw Object.assign(new Error("任务版本已改变"), { status: 409 }); throw new Error("网络中断"); });
  const render = () => ui.render(<ConversationCollaboration threadId={current.controllerThreadId} snapshot={{ tasks: [current], messages: [], questions: [] }} loading={false} error="" executor={false} canCreate={false} onRefresh={() => {}} onOpen={() => {}} />);
  try {
    await render(); await ui.fill(ui.host.querySelector("textarea")!, "继续原范围"); await ui.click("发送补充"); assert.match(ui.host.textContent!, /任务版本已改变/);
    await ui.click("发送补充"); assert.equal(calls, 1, "同版本拒绝后先核对状态，不盲重试");
    current = { ...current, revision: 2 }; await render(); await ui.click("发送补充"); assert.match(ui.host.textContent!, /结果未知/); assert.equal(calls, 2);
    const saved = [...ui.saved.values()].join(); assert.match(saved, /unknown/); assert.match(saved, /operationId/);
    await ui.click("刷新核对状态"); await ui.click("发送补充"); assert.equal(calls, 2);
  } finally { await ui.close(); }
});

test("切换会话保留补充草稿，旧读取响应不会串入新身份", async context => {
  const ui = await mount(); let finish!: (value: CollaborationSnapshot) => void;
  context.mock.method(conversationApi, "readCollaboration", async (id: string) => id === "read-old" ? new Promise<CollaborationSnapshot>(done => { finish = done; }) : { tasks: [task(id)], messages: [], questions: [] });
  function Probe({ id }: { id: string }) { const state = useCollaboration(id, true, 0); return <p>{state.snapshot.tasks.map(value => value.controllerThreadId).join(",")}</p>; }
  try {
    await ui.render(<Probe id="read-old" />); await ui.render(<Probe id="read-new" />); await act(async () => finish({ tasks: [task("read-old")], messages: [], questions: [] }));
    assert.equal(ui.host.textContent, "read-new");
    const render = (id: string) => ui.render(<ConversationCollaboration key={id} threadId={id} snapshot={{ tasks: [task(id)], messages: [], questions: [] }} loading={false} error="" executor={false} canCreate={false} onRefresh={() => {}} onOpen={() => {}} />);
    await render("draft-old"); await ui.fill(ui.host.querySelector("textarea")!, "原会话补充草稿"); await render("draft-new"); assert.equal(ui.host.querySelector("textarea")!.value, ""); await render("draft-old"); assert.equal(ui.host.querySelector("textarea")!.value, "原会话补充草稿");
  } finally { await ui.close(); }
});

test("原生执行结束只标待核对，实际接受后才显示完成", () => {
  assert.equal(collaborationState(task("review", { executionState: "ended", reviewState: "needs_review" })), "待核对");
  assert.equal(collaborationState(task("review", { executionState: "ended", reviewState: "accepted" })), "已核对完成");
});

test("只读合同可核对并确认，保持空可写范围", async context => {
  const ui = await mount(); let confirmed = false;
  context.mock.method(conversationApi, "prepareCollaboration", async (id: string, input: Parameters<typeof conversationApi.prepareCollaboration>[1]) => {
    assert.ok("contract" in input);
    assert.deepEqual(input.contract.writableFiles, []);
    return { previewId: "readonly-preview", operationId: input.operationId, controllerThreadId: id, contract: input.contract, contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" } };
  });
  context.mock.method(conversationApi, "confirmCollaboration", async () => { confirmed = true; return task("readonly-case"); });
  try {
    await ui.render(<ConversationCollaboration threadId="readonly-case" snapshot={emptyCollaboration()} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={() => {}} />);
    await ui.click("新建独立协作任务");
    const values = [contract.name, contract.goal, contract.references[0], "", contract.completionCriteria[0], contract.resultLocations[0]];
    for (const [index, field] of [...document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')].entries()) await ui.fill(field, values[index]);
    await ui.click("核对任务范围");
    assert.match(document.body.textContent!, /只读/);
    await ui.click("确认创建并派发"); assert.equal(confirmed, true);
  } finally { await ui.close(); }
});

test("停止响应丢失后只按准确操作和轮次收口，重开不重发", async context => {
  const ui = await mount(); let current = task("stop-recovery"); let calls = 0;
  let operationId = "";
  context.mock.method(conversationApi, "stopCollaboration", async (_id: string, _taskId: string, input: Parameters<typeof conversationApi.stopCollaboration>[2]) => { calls++; operationId = input.operationId; throw new Error("响应丢失"); });
  const render = (key = "initial") => ui.render(<ConversationCollaboration key={key} threadId={current.controllerThreadId} snapshot={{ tasks: [current], messages: [], questions: [] }} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={() => {}} />);
  try {
    await render(); await ui.click("停止任务"); assert.equal(calls, 1);
    await ui.fill(ui.host.querySelector("textarea")!, "继续原范围");
    const disabled = () => [...ui.host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "发送补充")!.disabled;
    assert.equal(disabled(), true);
    current = { ...current, revision: 2, executionState: "stopped", stopOperation: { operationId: "other", generation: 1, turnId: "turn", settled: true } };
    await render(); assert.equal(disabled(), true, "其他停止不能认领");
    current = { ...current, stopOperation: { operationId, generation: 0, turnId: "turn", settled: true } };
    await render("reopened"); assert.equal(disabled(), true, "旧轮次不能认领");
    current = { ...current, stopOperation: { operationId, generation: 1, turnId: "turn", settled: true } };
    await render("reopened"); assert.equal(disabled(), false);
    assert.equal(calls, 1); assert.doesNotMatch([...ui.saved.values()].join(), /unknown/);
  } finally { await ui.close(); }
});

test("执行接续与主控交接均先核对卡片，确认后才创建并跳到接收方", async context => {
  for (const action of ["executor-handoff", "controller-handoff"] as const) {
    const ui = await mount(), current = task(`handoff-${action}`, { executionState: "ended" });
    let prepares = 0, confirms = 0; const opens: string[] = [];
    const prepare = context.mock.method(conversationApi, "prepareCollaboration", async (id: string, input: Parameters<typeof conversationApi.prepareCollaboration>[1]) => {
      prepares++; assert.equal(input.action, action); assert.ok("summary" in input && input.summary === "已完成第一部分");
      assert.equal("taskId" in input ? input.taskId : undefined, action === "executor-handoff" ? current.taskId : undefined);
      return { previewId: `${action}-preview`, operationId: input.operationId, controllerThreadId: id, action, contract, contractHash: "bound-handoff-hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" as const } };
    });
    const confirm = context.mock.method(conversationApi, "confirmCollaboration", async () => { confirms++; return action === "controller-handoff" ? { kind: "controller-handoff" as const, controllerThreadId: "new-controller", previousControllerThreadId: current.controllerThreadId, tasks: [current] } : { ...current, executorThreadId: "new-executor", generation: 2 }; });
    try {
      await ui.render(<ConversationCollaboration threadId={current.controllerThreadId} snapshot={{ tasks: [current], messages: [], questions: [] }} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={id => opens.push(id)} />);
      await ui.click(action === "controller-handoff" ? "移交主控" : "交给新会话继续"); assert.equal(prepares, 0); assert.equal(confirms, 0);
      await ui.fill(document.querySelector<HTMLTextAreaElement>('[aria-label="当前进度与必要现场"]')!, "已完成第一部分");
      await ui.fill(document.querySelector<HTMLTextAreaElement>('[aria-label="下一步"]')!, "继续核对剩余材料");
      await ui.click("核对接续范围"); assert.equal(prepares, 1); assert.equal(confirms, 0);
      await ui.click("确认创建并接续"); assert.equal(confirms, 1); assert.deepEqual(opens, [action === "controller-handoff" ? "new-controller" : "new-executor"]);
    } finally { await ui.close(); prepare.mock.restore(); confirm.mock.restore(); }
  }
});

test("只读核对请求瞬时失败后可原操作重试，不要求修改合同", async context => {
  const ui = await mount(); const ids: string[] = [];
  context.mock.method(conversationApi, "prepareCollaboration", async (id: string, input: Parameters<typeof conversationApi.prepareCollaboration>[1]) => {
    ids.push(input.operationId); if (ids.length === 1) throw Object.assign(new Error("服务暂不可用"), { status: 503 });
    assert.ok("contract" in input);
    return { previewId: "retry-preview", operationId: input.operationId, controllerThreadId: id, contract: input.contract, contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" as const } };
  });
  try {
    await ui.render(<ConversationCollaboration threadId="prepare-retry" snapshot={emptyCollaboration()} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={() => {}} />);
    await ui.click("新建独立协作任务");
    const values = [contract.name, contract.goal, contract.references[0], "", contract.completionCriteria[0], contract.resultLocations[0]];
    for (const [index, field] of [...document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')].entries()) await ui.fill(field, values[index]);
    await ui.click("核对任务范围"); assert.match(document.body.textContent!, /服务暂不可用/);
    await ui.click("核对任务范围"); assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]); assert.match(document.body.textContent!, /确认创建并派发/);
  } finally { await ui.close(); }
});

test("交接已知失败仅解除准确操作的未知锁，真正未知仍禁止再次发送", async context => {
  const ui = await mount(), current = task("failed-handoff", { executionState: "ended" }); let operationId = "";
  let snapshot: CollaborationSnapshot = { tasks: [current], questions: [], messages: [] };
  context.mock.method(conversationApi, "prepareCollaboration", async (id: string, input: Parameters<typeof conversationApi.prepareCollaboration>[1]) => ({ previewId: "failed-transfer-preview", operationId: input.operationId, controllerThreadId: id, action: "executor-handoff" as const, taskId: current.taskId, contract, contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" as const } }));
  context.mock.method(conversationApi, "confirmCollaboration", async (_id: string, input: Parameters<typeof conversationApi.confirmCollaboration>[1]) => { operationId = input.operationId; throw new Error("执行权限无法核实"); });
  const render = () => ui.render(<ConversationCollaboration threadId={current.controllerThreadId} snapshot={snapshot} loading={false} error="" executor={false} canCreate onRefresh={() => {}} onOpen={() => {}} />);
  const disabled = () => [...ui.host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "发送补充")!.disabled;
  try {
    await render(); await ui.fill(ui.host.querySelector("textarea")!, "继续原范围"); await ui.click("交给新会话继续");
    await ui.fill(document.querySelector<HTMLTextAreaElement>('[aria-label="当前进度与必要现场"]')!, "已完成部分");
    await ui.fill(document.querySelector<HTMLTextAreaElement>('[aria-label="下一步"]')!, "继续核对");
    await ui.click("核对接续范围"); await ui.click("确认创建并接续"); assert.equal(disabled(), true);
    const preview = { previewId: "failed-transfer-preview", operationId: "prepare", controllerThreadId: current.controllerThreadId, action: "executor-handoff" as const, contract, contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" as const } };
    snapshot = { ...snapshot, handoffs: [{ ...preview, transfer: { operationId: "other", state: "failed" } }] }; await render(); assert.equal(disabled(), true);
    snapshot = { ...snapshot, handoffs: [{ ...preview, transfer: { operationId, state: "unknown" } }] }; await render(); assert.equal(disabled(), true);
    snapshot = { ...snapshot, handoffs: [{ ...preview, transfer: { operationId, state: "failed" } }] }; await render(); assert.equal(disabled(), false);
    assert.doesNotMatch([...ui.saved.values()].join(), /unknown/);
  } finally { await ui.close(); }
});
