import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { auditExecutionEvidence, revalidateExecutionEvidence, hostTaskFact } from "./execution-evidence-audit.js";
import { collaborationHash } from "./conversation-collaboration-store.js";
import { EchoSyncAuditService } from "./echo-sync-audit.js";
import type { CollaborationTask, CodexTurn } from "./conversation-types.js";

async function fixture() {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "execution-evidence-")));
  const input = path.join(cwd, "input.md"), result = path.join(cwd, "result.md");
  await fs.writeFile(input, "frozen input"); await fs.writeFile(result, "actual output");
  const contract = { name: "bounded", goal: "produce output", references: [input], writableFiles: [result], completionCriteria: ["result"], resultLocations: [result] };
  const task: CollaborationTask = { kind: "independent", taskId: "task-one", revision: 1, controllerThreadId: "parent", executorThreadId: "child", cwd, contract, contractHash: collaborationHash(contract), previewId: "preview", generation: 1, currentTurnId: "child-turn", executionState: "ended", reviewState: "needs_review", execution: { model: "sol", effort: "medium", verified: true }, evidenceRefs: [], createdAt: "now", updatedAt: "now" };
  const turn: CodexTurn = { id: "child-turn", status: "completed", items: [{ id: "native-write", type: "fileChange", status: "completed", changes: [{ path: result }] }, { id: "reply", type: "agentMessage", phase: "final_answer", text: "完成" }] };
  return { cwd, input, result, task, turn };
}
test("evidence: file hashes bind input, output, contract and stable environment without executor identity", async () => {
  const f = await fixture(), audit = await auditExecutionEvidence(f.task, [f.result], f.turn, "engine-v1/tool-v1");
  assert.equal(audit.reuse.state, "applicable"); assert.equal(audit.results[0]!.bytes, 13); assert.match(audit.results[0]!.sha256!, /^[a-f0-9]{64}$/);
  assert.equal((await revalidateExecutionEvidence({ ...f.task, executorThreadId: "another-executor" }, audit, "engine-v1/tool-v1")).state, "applicable");
  await fs.writeFile(f.result, "changed output");
  assert.equal((await revalidateExecutionEvidence(f.task, audit, "engine-v1/tool-v1")).state, "invalidated");
});
test("evidence: changed input, goal, round and tool version invalidate the existing baseline", async () => {
  const f = await fixture(), audit = await auditExecutionEvidence(f.task, [f.result], f.turn, "engine-v1");
  assert.equal((await revalidateExecutionEvidence(f.task, audit, "engine-v2")).state, "invalidated");
  assert.equal((await revalidateExecutionEvidence({ ...f.task, generation: 2 }, audit, "engine-v1")).state, "invalidated");
  assert.equal((await revalidateExecutionEvidence({ ...f.task, contract: { ...f.task.contract, goal: "changed" } }, audit, "engine-v1")).state, "invalidated");
  await fs.writeFile(f.input, "new input");
  assert.equal((await revalidateExecutionEvidence(f.task, audit, "engine-v1")).state, "invalidated");
});
test("evidence: plain text, URLs and unavailable tools remain human review", async () => {
  const f = await fixture(), audit = await auditExecutionEvidence(f.task, ["实际报告", "https://example.test/result"], f.turn);
  assert.equal(audit.reuse.state, "unverified"); assert.equal(audit.results.length, 0); assert.equal(audit.manualRefs.length, 2);
});
test("evidence: undeclared, symbolic, sensitive and oversized files cannot be machine verified", async () => {
  const f = await fixture(), link = path.join(f.cwd, "link.md"), hidden = path.join(f.cwd, ".env.private"), large = path.join(f.cwd, "large.bin");
  await fs.symlink(f.result, link); await fs.writeFile(hidden, "private fixture"); const handle = await fs.open(large, "w"); await handle.truncate(8 * 1024 * 1024 + 1); await handle.close();
  f.task.contract.resultLocations.push(link, hidden, large); f.task.contractHash = collaborationHash(f.task.contract);
  const audit = await auditExecutionEvidence(f.task, [link, hidden, large, f.input], f.turn, "engine-v1");
  assert.ok(audit.results.every(row => row.state === "unverified" && !row.sha256));
});
test("evidence: native host reports must match parent, child and actual result item", async () => {
  const child: CodexTurn = { id: "child-turn", status: "completed", items: [{ id: "contract", type: "userMessage", content: [{ type: "text", text: "contract" }] }, { id: "shell", type: "commandExecution", command: "node check.mjs", exitCode: 0, aggregatedOutput: "large private stdout" }] };
  const input = { taskId: "host-task", generation: 1 as const, requestId: "spawn", parentThreadId: "parent", parentTurnId: "parent-turn", childThreadId: "child", turnId: "child-turn", status: "completed", context: { model: "sol", effort: "medium" } };
  const parent: CodexTurn = { id: "parent-turn", status: "completed", items: [{ id: "report", type: "dynamicToolCall", tool: "tuyan_read_task", arguments: { taskId: "host-task" }, success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ task: { id: input.taskId, parentThreadId: input.parentThreadId, parentTurnId: input.parentTurnId, turnId: input.turnId }, childThreadId: "child" }) }] }] };
  const fact = hostTaskFact(input, child, parent); assert.deepEqual(fact.missing, []); assert.deepEqual(fact.reportItemIds, ["report"]); assert.equal(fact.native[0]!.exitCode, 0); assert.ok(!JSON.stringify(fact).includes("large private stdout"));
  assert.ok(hostTaskFact({ ...input, childThreadId: "other" }, child, parent).missing.some(s => s.includes("回报")));
  assert.ok(hostTaskFact(input, undefined, { ...parent, items: [{ id: "ai", type: "agentMessage", text: "全部完成" }] }).missing.length >= 2);
});
test("evidence: host audit persists compact facts and missing reports as attention", async () => {
  const f = await fixture(), service = new EchoSyncAuditService(f.cwd);
  const fact = hostTaskFact({ taskId: "host", generation: 1, requestId: "spawn", parentThreadId: "parent", parentTurnId: "parent-turn", status: "running" }, undefined, { id: "parent-turn", status: "completed" });
  const audit = await service.audit("parent", { id: "parent-turn", status: "completed", items: [{ type: "hostTask", executionFact: fact }] }, async () => ({ kernelConsistent: true, ruleSourceChanged: false, hookSourceChanged: false }));
  assert.equal(audit.state, "attention"); assert.equal((await new EchoSyncAuditService(f.cwd).read("parent"))?.hostTasks?.[0]?.taskId, "host");
});
