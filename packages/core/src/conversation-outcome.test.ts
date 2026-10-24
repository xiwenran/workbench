import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationOutcomeService, outcomeReport, type OutcomeNotes } from "./conversation-outcome.js";
import { listProjectContents, getProjectContent } from "./project-content-store.js";
import type { CollaborationTask } from "./conversation-types.js";

const notes: OutcomeNotes = { summary: "完成指定文稿并核对", solved: "避免漏记结果", lessons: "依据文件核对", limitations: "尚未上传与发布" };
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "outcome-"))), cwd = path.join(root, "project");
  await fs.mkdir(cwd); const file = path.join(cwd, "result.md"); await fs.writeFile(file, "实际产物");
  const task: CollaborationTask = { kind: "independent", taskId: "outcome-task", revision: 5, controllerThreadId: "controller", executorThreadId: "executor", currentTurnId: "turn-one", cwd, projectId: "project-one",
    contract: { name: "成果任务", goal: "制作指定文稿", references: [], writableFiles: [file], completionCriteria: ["文稿可用"], resultLocations: [file] }, contractHash: "contract-hash", previewId: "preview-one", generation: 1,
    executionState: "ended", reviewState: "accepted", execution: { model: "fixture-model", effort: "medium", verified: true }, result: "已生成本地文稿", evidenceRefs: [file], createdAt: "2026-10-22T01:00:00Z", updatedAt: "2026-10-23T02:00:00Z" };
  Object.assign(task, { reviewedAt: "2026-10-23T02:00:00Z" });
  const service = new ConversationOutcomeService(path.join(root, "app"), () => Date.parse("2026-10-23T03:00:00Z"));
  return { root, cwd, file, task, service };
}

test("只有已核对任务可生成，事实绑定轮次、实际文件和原生来源", async () => {
  const f = await fixture();
  await assert.rejects(f.service.prepare({ ...f.task, reviewState: "needs_review" }, { operationId: "prepare-one", notes }), /先查看实际产物/);
  const { outcome } = await f.service.prepare(f.task, { operationId: "prepare-one", notes });
  assert.equal(outcome.evidence[0]!.status, "verified"); assert.match(outcome.evidence[0]!.sha256!, /^[a-f0-9]{64}$/);
  assert.match(outcome.markdown, /交付、上传和公开发布尚未登记/); assert.match(outcome.markdown, /原生回合：turn-one/);
  assert.equal(outcome.taskId, f.task.taskId); assert.equal(outcome.generation, 1);
  assert.equal((await listProjectContents(f.cwd)).length, 0, "预览不写项目成品");
});

test("确认保存复用项目成品和来源登记，重复保存与重开不产生第二份", async () => {
  const f = await fixture(), prepared = await f.service.prepare(f.task, { operationId: "prepare-save", notes });
  const input = { outcomeId: prepared.outcome.id, expectedHash: prepared.outcome.contentSha256, confirmed: true as const };
  const [a, b] = await Promise.all([f.service.save(f.task, input), f.service.save(f.task, input)]);
  assert.equal(a.contentId, b.contentId); assert.equal(a.status, "saved");
  const contents = await listProjectContents(f.cwd); assert.equal(contents.length, 1);
  assert.deepEqual(contents[0]!.source, { threadId: "executor", turnId: "turn-one" });
  const item = await getProjectContent(f.cwd, a.contentId); assert.equal(item.text, a.markdown);
  const reopened = new ConversationOutcomeService(path.join(f.root, "app"));
  assert.equal((await reopened.save(f.task, input)).contentId, a.contentId);
  const again = await reopened.prepare(f.task, { operationId: "new-click-same-facts", notes });
  assert.equal(again.outcome.contentId, a.contentId, "不同按钮操作也不复制同一份事实成品");
});

test("预览后任务、文件和正文变化都拒绝，既有文稿不覆盖", async () => {
  const f = await fixture(), p = await f.service.prepare(f.task, { operationId: "prepare-change", notes });
  const input = { outcomeId: p.outcome.id, expectedHash: p.outcome.contentSha256, confirmed: true as const };
  await assert.rejects(f.service.save({ ...f.task, revision: 6 }, input), /任务或结果已变化/);
  await fs.writeFile(f.file, "外部修改"); await assert.rejects(f.service.save(f.task, input), /成果文件已变化/);
  assert.equal((await listProjectContents(f.cwd)).length, 0);
  const p2 = await f.service.prepare(f.task, { operationId: "prepare-new", notes });
  const saved = await f.service.save(f.task, { ...input, outcomeId: p2.outcome.id, expectedHash: p2.outcome.contentSha256 });
  await fs.writeFile(saved.savedPath!, "用户自行编辑");
  await assert.rejects(f.service.save(f.task, { ...input, outcomeId: p2.outcome.id, expectedHash: p2.outcome.contentSha256 }), /文稿已变化/);
  assert.equal(await fs.readFile(saved.savedPath!, "utf8"), "用户自行编辑");
});

test("读取不到的证据明确标未核实，保护文件和外部路径不读", async () => {
  const f = await fixture(), secret = path.join(f.cwd, ".env"), outside = path.join(f.root, "outside.md");
  await fs.writeFile(secret, "TEST_SECRET_DO_NOT_READ"); await fs.writeFile(outside, "outside");
  const p = await f.service.prepare({ ...f.task, evidenceRefs: [secret, outside, path.join(f.cwd, "missing.md"), "回执说明"] }, { operationId: "prepare-evidence", notes });
  assert.equal(p.outcome.evidence.filter(item => item.status === "verified").length, 0);
  assert.equal(p.outcome.evidence.length, 4); assert.doesNotMatch(p.outcome.markdown, /TEST_SECRET_DO_NOT_READ/);
});

test("成品目录拒绝外部链接，保存失败持久保留未知且不盲重做", async () => {
  const f = await fixture(), external = path.join(f.root, "external"); await fs.mkdir(external); await fs.symlink(external, path.join(f.cwd, "content"));
  const p = await f.service.prepare(f.task, { operationId: "prepare-unknown", notes });
  const input = { outcomeId: p.outcome.id, expectedHash: p.outcome.contentSha256, confirmed: true as const };
  await assert.rejects(f.service.save(f.task, input), /符号链接/);
  assert.equal((await f.service.list("controller"))[0]!.status, "unknown");
  await assert.rejects(f.service.save(f.task, input)); assert.deepEqual(await fs.readdir(external), []);
});

test("汇总按核对时间和唯一执行轮次统计，不把预览、交付或发布算成成果", async () => {
  const f = await fixture(), p = await f.service.prepare(f.task, { operationId: "prepare-report", notes });
  const saved = await f.service.save(f.task, { outcomeId: p.outcome.id, expectedHash: p.outcome.contentSha256, confirmed: true });
  const records = [saved, { ...saved, id: "revision-two", createdAt: "2026-10-23T04:00:00Z" }, { ...saved, id: "preview-only", status: "prepared" as const, generation: 2 }];
  const report = outcomeReport(records, "2026-10-23T00:00:00Z", "2026-10-24T00:00:00Z");
  assert.match(report, /任务执行轮次：1/); assert.match(report, /交付、上传和公开发布均未据此统计/);
  assert.match(report, /revision-two/); assert.doesNotMatch(report, /preview-only/);
  assert.match(outcomeReport(records, "2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"), /任务执行轮次：0/);
  assert.match(outcomeReport(records, "2026-10-23", "2026-10-24", "social"), /使用前核对成品与证据/);
  assert.throws(() => outcomeReport(records, "invalid", "2026-10-24"), /起止时间/);
});

test("过期成果预览可重新生成，同一操作保留身份后恢复可保存", async () => {
  const f = await fixture(), p = await f.service.prepare(f.task, { operationId: "expired-preview", notes });
  const reopened = new ConversationOutcomeService(path.join(f.root, "app"), () => p.expiresAt + 1);
  const refreshed = await reopened.prepare(f.task, { operationId: "expired-preview", notes });
  assert.equal(refreshed.outcome.id, p.outcome.id); assert.ok(refreshed.expiresAt > p.expiresAt + 1);
  const saved = await reopened.save(f.task, { outcomeId: refreshed.outcome.id, expectedHash: refreshed.outcome.contentSha256, confirmed: true });
  assert.equal(saved.status, "saved"); assert.equal((await listProjectContents(f.cwd)).length, 1);
});

test("未知成果保存过期后只读核对既有稿件，不重写文件或要求原证据仍不变", async () => {
  const f = await fixture(), p = await f.service.prepare(f.task, { operationId: "unknown-expired", notes });
  const input = { outcomeId: p.outcome.id, expectedHash: p.outcome.contentSha256, confirmed: true as const };
  const saved = await f.service.save(f.task, input), before = await fs.stat(saved.savedPath!);
  const index = path.join(f.root, "app", "conversation-outcomes.json"), records = JSON.parse(await fs.readFile(index, "utf8"));
  records[0].outcome.status = "unknown"; await fs.writeFile(index, JSON.stringify(records));
  await fs.writeFile(f.file, "成果文件已在后续继续修改");
  const reopened = new ConversationOutcomeService(path.join(f.root, "app"), () => p.expiresAt + 1);
  const resumed = await reopened.prepare(f.task, { operationId: "reopened-new-click", notes: { ...notes, summary: "后续新填说明" } });
  assert.equal(resumed.outcome.id, p.outcome.id); assert.equal(resumed.outcome.status, "unknown");
  const recovered = await reopened.save(f.task, input);
  assert.equal(recovered.status, "saved"); assert.equal((await fs.stat(saved.savedPath!)).mtimeMs, before.mtimeMs);
  assert.equal((await listProjectContents(f.cwd)).length, 1);
});
