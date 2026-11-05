import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, verify, randomUUID } from "node:crypto";
import { AutomaticControllerHandoff } from "../src/automatic-controller-handoff.js";
import { DesktopCollaborationConsent } from "../src/collaboration-consent.js";
import { collaborationConsentPayload } from "../../../packages/core/src/conversation-collaboration-store.js";
import type { CollaborationPreview } from "../../../packages/core/src/conversation-types.js";

async function fixture() {
  // 保留测试证据；路径在候选工作区内，不触碰正式应用。
  const root = path.join(process.env.AUTOMATIC_HANDOFF_TEST_ROOT ?? path.join(process.cwd(), ".tmp/automatic-handoff-tests"), randomUUID());
  await fs.mkdir(root, { recursive: true });
  const errors: string[] = [], calls: string[] = [];
  const a = { action: "controller-handoff", operationId: "once-operation", sourceThreadId: "source", sourceTurnId: "turn", projectId: "project", cwd: "/project", summary: "接续本项目", nextStep: "核对现场", unresolvedOperations: ["发布结果待核实"], expiresAt: Date.now() + 60000 };
  const prepareId = createHash("sha256").update(`automatic-controller-handoff-prepare:${a.operationId}`).digest("hex");
  let preview: CollaborationPreview | undefined;
  const state = { sessionToken: undefined as string | undefined, authorizations: 0, approve: true, beforeAuthorize: undefined as (() => Promise<void>) | undefined, turnStatus: "completed", latestTurn: "turn", threadStatus: "idle", project: "project", path: "/project", failConfirm: false, losePrepare: false, completed: false, prepares: 0, confirms: 0, beforeConfirm: undefined as (() => Promise<void>) | undefined, mutatePreview: undefined as ((p: CollaborationPreview) => void) | undefined };
  let controller!: AutomaticControllerHandoff;
  const consent = new DesktopCollaborationConsent();
  const fetcher: typeof fetch = async (url, init) => {
    const route = new URL(String(url)).pathname; calls.push(`${init?.method} ${route}`);
    assert.equal(new Headers(init?.headers).get("X-Tuyan-Session"), "local-session");
    if (route === "/api/conversations/source") return Response.json({ thread: { id: "source", cwd: "/project", status: state.threadStatus }, turns: [{ id: state.latestTurn, status: state.turnStatus }], link: { projectId: state.project, cwd: "/project" } });
    if (route === "/api/bootstrap") return Response.json({ projects: [{ id: "project", path: state.path }] });
    if (route.endsWith("/prepare")) {
      state.prepares++;
      const input = JSON.parse(String(init?.body)); assert.equal(input.operationId, prepareId); assert.equal(input.action, "controller-handoff");
      preview = { action: "controller-handoff", operationId: prepareId, previewId: "preview-card", controllerThreadId: "source", cwd: "/project", projectId: "project", contractHash: "hash", expiresAt: Date.now() + 60000, source: { kind: "ui-confirmation" }, contract: { name: "主控接续", goal: a.summary, references: [], writableFiles: [], completionCriteria: [a.nextStep], resultLocations: [] }, handoff: { sourceThreadId: "source", sourceTurnId: "turn", summary: a.summary, nextStep: a.nextStep, unresolvedOperations: a.unresolvedOperations, files: [], gitStatus: null, nativeHash: "n", stateHash: "s" } };
      state.mutatePreview?.(preview);
      if (state.losePrepare) throw new Error("prepare 响应丢失");
      return Response.json(preview);
    }
    if (route.endsWith("/previews/preview-card")) { if (state.beforeConfirm) await state.beforeConfirm(); return Response.json(preview); }
    if (route.endsWith("/confirm")) {
      state.confirms++;
      const persisted = JSON.parse(await fs.readFile(path.join(controller.directory, "operation-once-operation.json"), "utf8"));
      assert.equal(persisted.phase, "attempted");
      const signed = JSON.parse(String(init?.body)); assert.equal(signed.operationId, "once-operation");
      assert.equal(verify(null, collaborationConsentPayload("source", signed, signed.consent.expiresAt), consent.publicKey, Buffer.from(signed.consent.signature, "base64")), true);
      if (state.failConfirm) throw new Error("confirm 响应丢失");
      state.completed = true;
      return Response.json({ kind: "controller-handoff", controllerThreadId: "successor", previousControllerThreadId: "source", tasks: [] });
    }
    if (route.endsWith("/collaboration")) return Response.json({ tasks: [], handoffs: preview ? [{ ...preview, ...(state.completed ? { transfer: { operationId: "once-operation", state: "completed", candidateThreadId: "successor" } } : {}) }] : [] });
    throw new Error(`未预期请求：${route}`);
  };
  const make = () => new AutomaticControllerHandoff({ appData: root, consent, fetch: fetcher, session: () => ({ origin: "http://127.0.0.1:49000", token: state.sessionToken ?? "local-session" }), authorize: async request => { state.authorizations++; assert.equal(request.operationId, a.operationId); await state.beforeAuthorize?.(); return state.approve; }, onError: e => errors.push(e.message) });
  controller = make();
  await fs.mkdir(controller.directory, { mode: 0o700 });
  const write = (value: unknown = a) => fs.writeFile(controller.requestPath, JSON.stringify(value), { mode: 0o600 });
  const receipt = async () => JSON.parse(await fs.readFile(path.join(controller.directory, "operation-once-operation.json"), "utf8"));
  await write();
  return { a, state, calls, errors, controller, make, write, receipt };
}

test("自然终态后由宿主复用真实签名，只提交一次，与活动页面无关", async () => {
  const f = await fixture(); await Promise.all([f.controller.tick(), f.controller.tick()]); await f.controller.tick();
  assert.deepEqual(f.errors, []); assert.equal(f.state.prepares, 1); assert.equal(f.state.confirms, 1); assert.equal(f.state.authorizations, 1);
  assert.equal((await f.receipt()).phase, "completed");
  assert.equal((await f.receipt()).result.controllerThreadId, "successor");
  await f.make().tick(); assert.equal(f.state.confirms, 1);
});
test("运行中先等待，仅原指定回合自然完成后继续", async () => {
  const f = await fixture(); f.state.turnStatus = "inProgress";
  await f.controller.tick(); assert.equal(f.state.prepares, 0);
  f.state.turnStatus = "completed"; await f.controller.tick(); assert.equal(f.state.confirms, 1); assert.equal(f.state.authorizations, 1);
});
for (const mode of ["failed", "interrupted", "cancelled", "new-turn", "project", "cwd"] as const) test(`${mode} 不提交交接`, async () => {
  const f = await fixture();
  if (["failed", "interrupted", "cancelled"].includes(mode)) f.state.turnStatus = mode;
  if (mode === "new-turn") f.state.latestTurn = "new";
  if (mode === "project") f.state.project = "other";
  if (mode === "cwd") f.state.path = "/other";
  await f.controller.tick(); assert.equal(f.state.prepares, 0); assert.equal(f.state.confirms, 0); assert.equal(f.errors.length, 1);
});
for (const mode of ["revoke", "expire", "cancel", "new-turn", "stop"] as const) test(`签名前 ${mode} 停止提交`, async () => {
  const f = await fixture();
  f.state.beforeConfirm = async () => {
    if (mode === "revoke") await f.write({ ...f.a, summary: "变更授权" });
    if (mode === "expire") await f.write({ ...f.a, expiresAt: 1 });
    if (mode === "cancel") await f.write({ ...f.a, cancelled: true });
    if (mode === "new-turn") f.state.latestTurn = "new";
    if (mode === "stop") f.controller.stop();
  };
  await f.controller.tick(); assert.equal(f.state.confirms, 0);
});
for (const field of ["action", "projectId", "cwd", "sourceTurnId", "summary", "unresolvedOperations"] as const) test(`确认卡 ${field} 不匹配即拒绝`, async () => {
  const f = await fixture();
  f.state.mutatePreview = p => {
    if (field === "action") p.action = "executor-handoff";
    else if (field === "sourceTurnId" || field === "summary") p.handoff![field] = "other";
    else if (field === "unresolvedOperations") p.handoff!.unresolvedOperations = [];
    else p[field] = "/other";
  };
  await f.controller.tick(); assert.equal(f.state.confirms, 0); assert.equal((await f.receipt()).phase, "stopped");
});
test("confirm 未知结果、授权取消和宿主重启后只查同操作结果", async () => {
  const f = await fixture(); f.state.failConfirm = true;
  await f.controller.tick(); assert.equal((await f.receipt()).phase, "attempted");
  await f.write({ ...f.a, cancelled: true });
  await f.make().tick(); assert.equal(f.state.confirms, 1); assert.equal(f.state.prepares, 1);
  f.state.completed = true; await f.make().tick();
  assert.equal((await f.receipt()).phase, "completed"); assert.equal(f.state.confirms, 1);
});
test("prepare 回执丢失不盲目重发", async () => {
  const f = await fixture(); f.state.losePrepare = true;
  await f.controller.tick(); await f.make().tick();
  assert.equal(f.state.prepares, 1); assert.equal(f.state.confirms, 0);
});
test("授权文件对其他用户可读时拒绝，不触发 HTTP", async () => {
  const f = await fixture(); await fs.chmod(f.controller.requestPath, 0o644);
  await f.controller.tick(); assert.equal(f.calls.length, 0); assert.match(f.errors[0], /权限无效/);
});
test("符号链接授权文件拒绝", async () => {
  const f = await fixture(); const original = path.join(f.controller.directory, "original.json");
  await fs.rename(f.controller.requestPath, original); await fs.symlink(original, f.controller.requestPath);
  await f.controller.tick(); assert.equal(f.calls.length, 0); assert.equal(f.errors.length, 1);
});
test("过期、取消或非主控动作的初始授权不会 prepare", async () => {
  for (const update of [{ expiresAt: 1 }, { cancelled: true }, { action: "create" }]) {
    const f = await fixture(); await f.write({ ...f.a, ...update });
    await f.controller.tick(); assert.equal(f.state.prepares, 0); assert.equal(f.state.confirms, 0);
  }
});
test("已提交操作在请求文件被移走后仍可只读收敛", async () => {
  const f = await fixture(); f.state.failConfirm = true; await f.controller.tick();
  await fs.rename(f.controller.requestPath, path.join(f.controller.directory, "withdrawn.json"));
  f.state.completed = true; await f.make().tick();
  assert.equal((await f.receipt()).phase, "completed"); assert.equal(f.state.confirms, 1);
});
test("prepare 已落服务端、宿主中断在保存 prepared 前可读回同卡", async () => {
  const f = await fixture(); f.state.losePrepare = true; await f.controller.tick();
  const entry = await f.receipt(); entry.phase = "preparing";
  await fs.writeFile(path.join(f.controller.directory, "operation-once-operation.json"), JSON.stringify(entry));
  await f.make().tick(); assert.equal(f.state.prepares, 1); assert.equal(f.state.confirms, 1);
});
test("损坏回执禁止重建或重发", async () => {
  const f = await fixture(); f.state.failConfirm = true; await f.controller.tick();
  const entry = await f.receipt(); entry.phase = "corrupt";
  await fs.writeFile(path.join(f.controller.directory, "operation-once-operation.json"), JSON.stringify(entry));
  await f.make().tick(); assert.equal(f.state.confirms, 1); assert.equal(f.state.prepares, 1); assert.match(f.errors.at(-1)!, /回执无效/);
});
test("桌面宿主在服务 ready 启动，并在退出及服务错误时停止", async () => {
  const source = await fs.readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(source, /origin = ready.origin; nonce = ready.sessionToken;[\s\S]*?new AutomaticControllerHandoff/);
  assert.match(source, /automaticControllerHandoff.start\(\)/);
  for (const marker of ["function errorPage", 'service.on("exit"', 'app.on("before-quit"']) {
    const block = source.slice(source.indexOf(marker), source.indexOf(marker) + 650);
    assert.match(block, /automaticControllerHandoff\?\.stop\(\)/);
  }
  assert.doesNotMatch(source, /ipcMain\.handle\([^\n]*automatic-controller-handoff/);
  assert.match(source, /authorize: async request =>[\s\S]*?dialog.showMessageBox/);
});
test("同 UID 伪造私有请求只能请求原生登记，拒绝后不 prepare、不重复弹窗", async () => {
  const f = await fixture(); f.state.approve = false;
  await f.controller.tick(); await f.controller.tick(); await f.make().tick();
  assert.equal(f.state.authorizations, 1); assert.equal(f.state.prepares, 0); assert.equal(f.state.confirms, 0);
  assert.equal((await f.receipt()).phase, "stopped");
});
test("重启不信任磁盘记录的批准，prepared 回执仍须原生重新登记", async () => {
  const f = await fixture(); f.state.losePrepare = true; await f.controller.tick();
  const entry = await f.receipt(); entry.phase = "prepared"; entry.previewId = "preview-card"; entry.approved = true;
  await fs.writeFile(path.join(f.controller.directory, "operation-once-operation.json"), JSON.stringify(entry));
  f.state.approve = false; await f.make().tick();
  assert.equal(f.state.authorizations, 2); assert.equal(f.state.prepares, 1); assert.equal(f.state.confirms, 0);
});
for (const mode of ["session", "stop", "change", "expire", "cancel"] as const) test(`原生登记等待期间 ${mode} 使旧确认失效`, async () => {
  const f = await fixture();
  f.state.beforeAuthorize = async () => {
    if (mode === "session") f.state.sessionToken = "new-session";
    if (mode === "stop") f.controller.stop();
    if (mode === "change") await f.write({ ...f.a, summary: "变更" });
    if (mode === "expire") await f.write({ ...f.a, expiresAt: 1 });
    if (mode === "cancel") await f.write({ ...f.a, cancelled: true });
  };
  await f.controller.tick(); assert.equal(f.state.prepares, 0); assert.equal(f.state.confirms, 0);
  assert.equal((await f.receipt()).phase, "stopped");
});
test("等待自然完成时重启需重新登记；已提交结果查询不再登记", async () => {
  const f = await fixture(); f.state.turnStatus = "inProgress"; await f.controller.tick();
  assert.equal(f.state.authorizations, 1);
  f.state.turnStatus = "completed"; f.state.failConfirm = true; await f.make().tick();
  assert.equal(f.state.authorizations, 2); assert.equal(f.state.confirms, 1);
  await f.make().tick(); assert.equal(f.state.authorizations, 2); assert.equal(f.state.confirms, 1);
});
test("同 UID 篡改回执摘要不能用另一份文字骗取登记确认", async () => {
  const f = await fixture(); f.state.losePrepare = true; await f.controller.tick();
  const entry = await f.receipt(); entry.phase = "prepared"; entry.previewId = "preview-card"; entry.request.summary = "伪造安全摘要";
  await fs.writeFile(path.join(f.controller.directory, "operation-once-operation.json"), JSON.stringify(entry));
  await f.make().tick(); assert.equal(f.state.authorizations, 1); assert.equal(f.state.confirms, 0);
  assert.match(f.errors.at(-1)!, /内容不匹配/);
});
