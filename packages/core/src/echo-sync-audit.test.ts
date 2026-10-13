import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EchoSyncAuditService } from "./echo-sync-audit.js";
import type { CodexTurn } from "./conversation-types.js";
const healthy = async () => ({ kernelConsistent: true, ruleSourceChanged: false, hookSourceChanged: false });
const turn = (id: string, text: string): CodexTurn => ({ id, status: "completed", items: [{ id: "change", type: "fileChange", status: "completed", changes: [{ path: "/fixture/AGENTS.md" }] }, { id: "final", type: "agentMessage", phase: "final_answer", text }] });
test("目标核验摘要进入新回合，旧回合记录原样保存且不报告已同步", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-target-check-20261013-audit-")));
  const service = new EchoSyncAuditService(data);
  const old = await service.audit("old", turn("old-turn", "Obsidian：不涉及\nGitHub：已推送"), healthy);
  for (const state of ["passed", "partial", "unavailable", "attention"] as const) {
    const result = await service.audit(state, turn(state, "Obsidian：未同步\nGitHub：不涉及"), async () => ({ ...await healthy(), matrix: {
      state: "passed", checkedRules: 1, issues: [], routeConfig: { state: "passed", mappings: 1, targetVerification: "not_checked" },
      targetCheck: { state, reason: state === "unavailable" ? "no_authorized_targets" : state === "attention" ? "target_structure_failed" : "structure_verified", authorized: 1, unauthorized: state === "partial" ? 1 : 0, checked: state === "unavailable" ? 0 : 1, sourceFingerprint: "a".repeat(64), targets: [] }
    } }));
    const row = result.checks.find(check => check.id === "knowledge-route-config")!;
    assert.equal(row.state, state === "partial" ? "attention" : state);
    if (state === "unavailable") assert.match(row.detail, /没有交集.*未读取/);
    if (state === "passed" || state === "partial") assert.match(row.detail, /不代表.*已同步/);
    assert.deepEqual(await new EchoSyncAuditService(data).read(state), result);
  }
  assert.deepEqual(await new EchoSyncAuditService(data).read("old"), old);
});
test("规则边界差异进入回合收尾且重开保持，不授予写入权限", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-policy-closeout-")));
  const result = await new EchoSyncAuditService(data).audit("own", turn("policy", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "attention", checkedRules: 1, issues: ["授权声明缺项"], policyChecks: [{ state: "passed" }, { state: "attention" }] } }));
  const check = result.checks.find(row => row.id === "policy-boundaries");
  assert.equal(result.state, "attention"); assert.equal(check?.state, "attention");
  assert.match(check?.detail ?? "", /1／2.*不授予模型或知识库写入权限/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("完整来源及规则写入的九项收尾记录保存后可冷重开", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-policy-full-closeout-")));
  const result = await new EchoSyncAuditService(data).audit("own", turn("policy-full", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "passed", checkedRules: 1, issues: [], relationshipChecks: [{ state: "passed" }], routeConfig: { state: "passed", mappings: 1, targetVerification: "not_checked" }, engineeringChecks: [{ state: "passed" }], workflowChecks: [{ state: "passed" }], policyChecks: [{ state: "passed" }], registryConfig: { missingPointers: 0, unverifiedReferences: 0, checks: [{ state: "passed" }] } } }));
  assert.equal(result.checks.length, 9); assert.equal(result.state, "passed");
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("矩阵差异进入回合核对且重开保持，缺失来源保持未核实", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-matrix-closeout-"))); const service = new EchoSyncAuditService(data);
  const result = await service.audit("own", turn("matrix", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "attention", checkedRules: 1, issues: ["差异"] } }));
  assert.equal(result.state, "attention"); assert.equal(result.checks.find(check => check.id === "matrix-validation")?.state, "attention");
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("映射配置单独报告范围，配置通过也不称目标文章已核验或同步", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-route-closeout-"))); const service = new EchoSyncAuditService(data);
  const result = await service.audit("own", turn("route", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "passed", checkedRules: 1, issues: [], routeConfig: { state: "passed", mappings: 21, targetVerification: "not_checked" } } }));
  const check = result.checks.find(check => check.id === "knowledge-route-config"); assert.equal(check?.state, "passed"); assert.match(check?.detail ?? "", /目标正文与同步区未核验/); assert.doesNotMatch(check?.detail ?? "", /已同步/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("工程来源差异单独保留，注册通过不冒充运行态触发", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-engineering-closeout-"))); const service = new EchoSyncAuditService(data);
  const result = await service.audit("own", turn("engineering", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "attention", checkedRules: 1, issues: ["注册差异"], engineeringChecks: [{ state: "passed" }, { state: "attention" }] } }));
  const check = result.checks.find(check => check.id === "engineering-registration"); assert.equal(check?.state, "attention"); assert.match(check?.detail ?? "", /1／2.*不代表.*已触发/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("流程关系差异保存在收尾与冷重开结果，不冒充完整流程验收", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-workflow-closeout-"))); const service = new EchoSyncAuditService(data);
  const result = await service.audit("own", turn("workflow", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "attention", checkedRules: 1, issues: ["流程差异"], workflowChecks: [{ state: "attention" }] } }));
  const check = result.checks.find(check => check.id === "workflow-relations"); assert.equal(check?.state, "attention"); assert.match(check?.detail ?? "", /不代表全部执行流程已验收/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("来源旧章节差异进入收尾且重开保持，范围外引用不被报告为核验通过", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-registry-closeout-"))); const service = new EchoSyncAuditService(data);
  const result = await service.audit("own", turn("registry", "Obsidian：不涉及\nGitHub：已推送"), async () => ({ ...await healthy(), matrix: { state: "attention", checkedRules: 1, issues: ["旧章节"], registryConfig: { missingPointers: 83, unverifiedReferences: 64, checks: [{ state: "passed" }, { state: "attention" }] } } }));
  const check = result.checks.find(check => check.id === "source-registries"); assert.equal(check?.state, "attention"); assert.match(check?.detail ?? "", /83.*未定位.*64.*未核验/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), result);
});
test("真实修改缺同步状态会提示，明确状态通过；重复通知和重开保留同一回合结论", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-sync-audit-"))); const service = new EchoSyncAuditService(data);
  const missing = await service.audit("own", turn("one", "已完成"), healthy); assert.equal(missing.state, "attention");
  const passed = await service.audit("own", turn("two", "Obsidian：不涉及\nGitHub：已推送"), healthy); assert.equal(passed.state, "passed");
  let repeats = 0; const repeated = await service.audit("own", turn("two", "changed"), async () => { ++repeats; throw new Error("not expected"); });
  assert.deepEqual(repeated, passed); assert.equal(repeats, 0);
  assert.deepEqual(await new EchoSyncAuditService(data).read("own"), passed); assert.equal(await service.read("other"), null);
});
test("来源不可确认如实记录，读取类命令不被当成写入；队列按完成入队顺序保存", async () => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-sync-source-"))); const service = new EchoSyncAuditService(data);
  const read: CodexTurn = { id: "read", status: "completed", items: [{ type: "commandExecution", command: "cat /fixture/AGENTS.md", exitCode: 0 }, { type: "agentMessage", phase: "final_answer", text: "已读取" }] };
  assert.equal((await service.audit("own", read, healthy)).state, "passed");
  const unavailable = await service.audit("own", { ...read, id: "bad-source" }, async () => { throw new Error("source missing"); }); assert.equal(unavailable.state, "unavailable");
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const first = service.audit("queued", async () => { await gate; return { ...read, id: "first" }; }, healthy);
  const second = service.audit("queued", { ...read, id: "second" }, healthy); release(); await Promise.all([first, second]);
  assert.equal((await service.read("queued"))?.turnId, "second");
});
test("同步审计文件重定向拒绝，不读取或覆盖外部记录", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-sync-boundary-"))); const data = path.join(root, "data"); await fs.mkdir(data);
  const outside = path.join(root, "outside.json"); await fs.writeFile(outside, "[]"); await fs.symlink(outside, path.join(data, "echo-sync-audits.json"));
  const service = new EchoSyncAuditService(data); await assert.rejects(service.read("own"), /重定向/);
  await assert.rejects(service.audit("own", turn("one", "done"), healthy), /重定向/);
  assert.equal(await fs.readFile(outside, "utf8"), "[]");
});
