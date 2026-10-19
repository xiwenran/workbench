import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WechatConversationBridge, type WechatInbound } from "./wechat-conversation-bridge.js";
import type { ConversationEvent, ConversationTurnInput } from "./conversation-types.js";
import type { ConversationService } from "./conversation-service.js";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-wechat-routing-")));
  let listener: ((event: ConversationEvent) => void) | undefined;
  const started: Array<{ threadId: string; input: ConversationTurnInput }> = [];
  const texts: string[] = []; const approvals: unknown[] = []; const interrupts: unknown[] = [];
  let readResults = 0;
  const fake = {
    async readPage(id: string) { return { thread: { id, cwd: root }, link: id === "external" ? undefined : { threadId: id, cwd: root }, eventEpoch: "fixture", eventCursor: 0 }; },
    async start() { return { thread: { id: "new-owned" } }; },
    async list() { return { threads: [{ id: "owned", name: "工作台会话" }] }; },
    async startTurn(threadId: string, input: ConversationTurnInput) { started.push({ threadId, input }); return { turnId: `turn-${started.length}` }; },
    async interrupt(threadId: string, turnId: string) { interrupts.push({ threadId, turnId }); },
    async compact() {},
    async approve(...args: unknown[]) { approvals.push(args); },
    onEvent(_id: string, next: (event: ConversationEvent) => void) { listener = next; return () => { if (listener === next) listener = undefined; }; },
    async readBridgeTurnResult() { readResults++; return { status: "completed", text: "真实回合结果", artifacts: [] }; }
  };
  const bridge = new WechatConversationBridge(fake as unknown as ConversationService, { async sendText(text) { texts.push(text); }, async sendImage() {}, async sendFile() {} }, root);
  const message = (id: string, text = "测试消息", senderId = "bound-user"): WechatInbound => ({ id, senderId, text, attachments: [] });
  const emit = (method: string, turnId: string, extra: Partial<ConversationEvent> = {}) => listener?.({ method, params: { turnId }, ...extra });
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  return { root, bridge, started, texts, approvals, interrupts, message, emit, settle, results: () => readResults };
}

test("微信只接受绑定发件人及工作台会话，旧完成通知和重复通知不推进队列", async () => {
  const f = await fixture();
  await assert.rejects(f.bridge.bind("bound-user", "external"), /工作台登记/);
  await f.bridge.bind("bound-user", "owned");
  await f.bridge.receive(f.message("foreign", "测试消息", "other-user")); assert.equal(f.started.length, 0); assert.equal(f.texts.length, 0);
  await f.bridge.receive(f.message("one")); await f.settle(); assert.equal(f.started.length, 1);
  await f.bridge.receive(f.message("one")); await f.bridge.receive(f.message("two")); await f.settle(); assert.equal(f.started.length, 1);
  f.emit("turn/completed", "older-turn"); await f.settle(); assert.equal(f.results(), 0); assert.equal(f.started.length, 1);
  f.emit("turn/completed", "turn-1"); f.emit("turn/completed", "turn-1"); await f.settle();
  assert.equal(f.results(), 1); assert.equal(f.texts.filter(text => text === "真实回合结果").length, 1); assert.equal(f.started.length, 2);
  f.emit("turn/completed", "turn-2"); await f.settle(); assert.equal(f.bridge.status().busy, false);
  f.bridge.close();
});

test("微信审批绑定真实请求与连接代次，停止只作用于当前微信回合", async () => {
  const f = await fixture(); await f.bridge.bind("bound-user", "owned");
  await assert.rejects(f.bridge.receive(f.message("no-approval", "/confirm")), /没有可确认/);
  await f.bridge.receive(f.message("one")); await f.settle();
  f.emit("item/commandExecution/requestApproval", "old", { requestId: "old-request" }); await f.settle();
  assert.equal(f.bridge.status().awaitingApproval, false);
  f.emit("item/commandExecution/requestApproval", "turn-1", { requestId: "real-request", connectionNonce: "real-connection", params: { turnId: "turn-1", command: "approved-fixture-command" } }); await f.settle();
  await f.bridge.receive(f.message("deny", "/deny"));
  assert.deepEqual(f.approvals, [["owned", "real-request", { decision: "decline", connectionNonce: "real-connection" }]]);
  await f.bridge.receive(f.message("queued")); await f.bridge.receive(f.message("stop", "/stop"));
  assert.deepEqual(f.interrupts, [{ threadId: "owned", turnId: "turn-1" }]); assert.equal(f.bridge.status().queued, 0);
  f.emit("turn/completed", "turn-1"); await f.settle(); assert.equal(f.started.length, 1); f.bridge.close();
});

test("微信附件拒绝越界与符号链接，问题答案按原请求发送", async () => {
  const f = await fixture(); await f.bridge.bind("bound-user", "owned");
  const outside = path.join(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wechat-outside-"))), "outside.txt");
  await fs.writeFile(outside, "fixture");
  await f.bridge.receive({ ...f.message("outside"), attachments: [{ path: outside, fileName: "sample.txt", kind: "file" }] }); await f.settle();
  assert.equal(f.started.length, 0); assert.match(f.texts.at(-1)!, /独立微信目录/);
  const link = path.join(f.root, "redirected.txt"); await fs.symlink(outside, link);
  await f.bridge.receive({ ...f.message("linked"), attachments: [{ path: link, fileName: "sample.txt", kind: "file" }] }); await f.settle(); assert.equal(f.started.length, 0);
  await f.bridge.receive(f.message("valid")); await f.settle();
  f.emit("item/tool/requestUserInput", "turn-1", { requestId: "question", connectionNonce: "nonce", params: { turnId: "turn-1", questions: [{ id: "choice", question: "选择测试结果", options: [{ label: "保留" }, { label: "暂缓" }] }] } }); await f.settle();
  await f.bridge.receive(f.message("answer", "/answer 1 2"));
  assert.deepEqual(f.approvals, [["owned", "question", { answers: { choice: { answers: ["暂缓"] } }, connectionNonce: "nonce" }]]);
  f.bridge.close();
});

test("工作台已处理的审批与断线代次不在微信残留，旧断线通知不影响新回合", async () => {
  const f = await fixture(); await f.bridge.bind("bound-user", "owned");
  await f.bridge.receive(f.message("valid")); await f.settle();
  f.emit("turn/started", "turn-1", { connectionNonce: "current" });
  f.emit("item/commandExecution/requestApproval", "turn-1", { requestId: "current-request", connectionNonce: "current" }); await f.settle();
  assert.equal(f.bridge.status().awaitingApproval, true);
  f.emit("serverRequest/resolved", "", { connectionNonce: "older", params: { requestId: "current-request" } }); await f.settle();
  assert.equal(f.bridge.status().awaitingApproval, true);
  f.emit("serverRequest/resolved", "", { connectionNonce: "current", params: { requestId: "current-request" } }); await f.settle();
  assert.equal(f.bridge.status().awaitingApproval, false);
  await assert.rejects(f.bridge.receive(f.message("confirm-old", "/confirm")), /没有可确认/);
  await f.bridge.receive(f.message("queued"));
  f.emit("conversation/connectionLost", "", { connectionNonce: "older" }); await f.settle(); assert.equal(f.bridge.status().connected, true);
  f.emit("conversation/connectionLost", "", { connectionNonce: "current" }); await f.settle();
  assert.equal(f.bridge.status().connected, false); assert.equal(f.bridge.status().queued, 1); assert.match(f.bridge.status().error!, /审批已失效/);
  assert.equal(f.approvals.length, 0); assert.equal(f.started.length, 1);
  f.bridge.close();
});

test("微信不确认被截断或缺少详情的操作，权限只授本回合原请求", async () => {
  const f = await fixture(); await f.bridge.bind("bound-user", "owned");
  await f.bridge.receive(f.message("start")); await f.settle();
  f.emit("item/commandExecution/requestApproval", "turn-1", { requestId: "long-command", connectionNonce: "nonce", params: { turnId: "turn-1", command: "fixture ".repeat(1100) } }); await f.settle();
  await assert.rejects(f.bridge.receive(f.message("cannot-confirm", "/confirm")), /完整显示/);
  assert.equal(f.approvals.length, 0);
  await f.bridge.receive(f.message("deny-long", "/deny")); assert.equal(f.approvals.length, 1);
  const requested = { network: { enabled: true } };
  f.emit("item/permissions/requestApproval", "turn-1", { requestId: "permissions", connectionNonce: "nonce", params: { turnId: "turn-1", permissions: requested } }); await f.settle();
  await f.bridge.receive(f.message("confirm-permission", "/confirm"));
  assert.deepEqual(f.approvals.at(-1), ["owned", "permissions", { permissions: requested, scope: "turn", connectionNonce: "nonce" }]);
  f.bridge.close();
});
