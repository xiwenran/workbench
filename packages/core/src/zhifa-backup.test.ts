import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { ZhifaBackupService, backupHash, type ZhifaBackup } from "./zhifa-backup.js";
import { validateIntegrationSettings } from "./integration-settings.js";
import { randomUUID } from "node:crypto";
import { readLocalDraft } from "./zhifa-preparation.js";
import { readLocalPlan } from "./zhifa-planning.js";
import { listProjectArtifacts } from "./artifact-store.js";

async function fixture() {
  const base = path.resolve(".tmp/backup-repair-20261019/tests"); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "project-")), factsRoot = await fs.mkdtemp(path.join(base, "facts-"));
  const sources = [{ sourceId: "fixture-source", label: "素材", relativePath: "materials" }];
  await fs.mkdir(path.join(root, ".zhifa/runtime"), { recursive: true }); await fs.mkdir(path.join(root, "materials"));
  await fs.writeFile(path.join(root, ".zhifa/runtime/sources.json"), JSON.stringify(sources));
  await fs.writeFile(path.join(root, ".zhifa/runtime/authorization.json"), '{"xiaohongshu":["fixture-account"]}');
  await fs.writeFile(path.join(root, "materials/1.png"), Buffer.from([0, 1, 128, 255]));
  await fs.writeFile(path.join(root, "materials/ignored.env"), "fixture-private-value");
  await fs.writeFile(path.join(factsRoot, "history.json"), JSON.stringify({ original: { xiaohongshu: [{ contentHash: "fixture-fingerprint" }] } }));
  let settings = validateIntegrationSettings({}).zhifa, busy = false, active = false, invalidations = 0, failSettings = false;
  const service = new ZhifaBackupService({
    project: async () => { if (busy) throw Error("busy"); return { root, factsRoot, sources, validate: () => {} }; },
    idle: () => { if (active) throw Error("active"); }, busy: value => { busy = value; }, invalidate: () => { invalidations++; },
    settings: { read: async () => structuredClone(settings), apply: async (expected, value) => { if (failSettings) throw Error("fixture settings write failed"); assert.equal(expected, backupHash(settings)); settings = value; } }
  });
  return { service, root, factsRoot, get settings() { return settings; }, get busy() { return busy; }, get invalidations() { return invalidations; }, activate: () => { active = true; }, failSettings: () => { failSettings = true; } };
}
test("工作台迁移备份包含素材及共享事实，跨项目往返保留本机事实并关闭授权", async () => {
  const source = await fixture(), target = await fixture();
  const backup = await source.service.export("source-project");
  assert.equal(backup.projectFiles["materials/1.png"], Buffer.from([0, 1, 128, 255]).toString("base64"));
  assert.ok(!Object.hasOwn(backup.projectFiles, "materials/ignored.env")); assert.ok(!Object.hasOwn(backup.projectFiles, ".zhifa/runtime/authorization.json"));
  assert.ok(!JSON.stringify(backup).includes("fixture-private-value"));
  await fs.writeFile(path.join(target.factsRoot, "ledger.json"), '{"newer-record":{"published":true}}');
  const preview = await target.service.preview("target-project", backup);
  await assert.rejects(target.service.restore("target-project", preview.previewId, true, false));
  const result = await target.service.restore("target-project", preview.previewId, true, true);
  assert.equal(result.restored, true); assert.ok(await fs.stat(result.recoveryPath)); assert.equal(target.settings.schedule.isMasterPublisher, false);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(target.root, ".zhifa/runtime/authorization.json"), "utf8")), { xiaohongshu: [], douyin: [] });
  assert.ok(JSON.parse(await fs.readFile(path.join(target.factsRoot, "ledger.json"), "utf8"))["newer-record"]); assert.equal(target.invalidations, 1);
  await assert.rejects(target.service.restore("target-project", preview.previewId, true, true));
});
test("越界、密钥字段、陈旧预览、素材冲突与运行中任务阻止恢复", async () => {
  const f = await fixture(); const backup = await f.service.export("p");
  for (const bad of ["../escape.png", "/absolute.png", "materials/../escape.png", ".zhifa/runtime/authorization.json", ".env"]) {
    const attack = structuredClone(backup); attack.projectFiles[bad] = "e30=";
    await assert.rejects(f.service.preview("p", attack));
  }
  const secret = structuredClone(backup); Object.assign(secret.settings.feishu, { appSecret: "fixture-never-import" }); await assert.rejects(f.service.preview("p", secret));
  const conflict = structuredClone(backup); conflict.projectFiles["materials/1.png"] = "e30="; await assert.rejects(f.service.preview("p", conflict), /素材文件已存在/);
  const preview = await f.service.preview("p", backup);
  await fs.writeFile(path.join(f.factsRoot, "ledger.json"), '{"changed":true}');
  await assert.rejects(f.service.restore("p", preview.previewId, true, true), /已变化/); assert.equal(f.busy, false);
  f.activate(); await assert.rejects(f.service.export("p"), /active/);
});
test("写入设置失败回滚工作数据与新增文件，恢复副本可读取", async () => {
  const f = await fixture(), backup = await f.service.export("p");
  backup.projectFiles["materials/new.png"] = "e30=";
  backup.projectFiles[".zhifa/runtime/account-mappings.json"] = Buffer.from('{"accountMapping":{"fixture":"new"}}').toString("base64");
  const scope = { baseToken: "fixture-base", tableId: "fixture-table", recordId: "fixture-record", platform: "xiaohongshu" };
  const attemptDir = `publish-attempts/${backupHash(scope)}`;
  backup.publishFacts[`${attemptDir}/state.json`] = Buffer.from(JSON.stringify({ schema: 1, scope, currentPermitId: null, permits: {}, attempts: {} })).toString("base64");
  const preview = await f.service.preview("p", backup); f.failSettings();
  await assert.rejects(f.service.restore("p", preview.previewId, true, true), /已回滚/);
  await assert.rejects(fs.stat(path.join(f.root, "materials/new.png")), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, ".zhifa/runtime/authorization.json"), "utf8")), { xiaohongshu: ["fixture-account"] });
  await assert.rejects(fs.stat(path.join(f.factsRoot, attemptDir)), { code: "ENOENT" });
  assert.equal(f.busy, false); assert.equal((await fs.readdir(path.join(f.root, ".zhifa/restore-backups"))).length, 2);
});
test("符号链接不进入导出与恢复范围", async () => {
  const f = await fixture(); await fs.symlink(path.join(f.root, "materials/1.png"), path.join(f.root, "materials/link.png"));
  await assert.rejects(f.service.export("p"), /异常链接/); assert.equal(f.busy, false);
});
test("新项目目标文件或授权在预览后变化时保持现状", async () => {
  const f = await fixture(), backup = await f.service.export("p");
  backup.projectFiles["materials/new.png"] = "e30=";
  const preview = await f.service.preview("p", backup);
  await fs.writeFile(path.join(f.root, "materials/new.png"), "new local file");
  await assert.rejects(f.service.restore("p", preview.previewId, true, true), /已变化/);
  assert.equal(await fs.readFile(path.join(f.root, "materials/new.png"), "utf8"), "new local file");
  const backup2 = await f.service.export("p"), preview2 = await f.service.preview("p", backup2);
  await fs.writeFile(path.join(f.root, ".zhifa/runtime/authorization.json"), '{"xiaohongshu":["new-local-authorization"]}');
  await assert.rejects(f.service.restore("p", preview2.previewId, true, true), /授权已变化/);
});
test("同一恢复预览并发提交时只有一个写入，最终工作数据与设置一致", async () => {
  const f = await fixture(), backup = await f.service.export("p");
  backup.settings.yixiaoer.teamId = "fixture-source-team";
  backup.projectFiles[".zhifa/workspace.json"] = Buffer.from('{"revision":2,"state":null}').toString("base64");
  const preview = await f.service.preview("p", backup);
  const results = await Promise.allSettled([f.service.restore("p", preview.previewId, true, true), f.service.restore("p", preview.previewId, true, true)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, ".zhifa/workspace.json"), "utf8")).revision, 2);
  assert.equal(f.settings.yixiaoer.teamId, "fixture-source-team");
});
test("所有扫描器支持的素材均导出，恢复移除备份中不存在的旧运行记录", async () => {
  const source = await fixture(), target = await fixture();
  const extensions = ["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov", "avi", "mkv", "pptx", "docx", "pdf"];
  for (const extension of extensions) await fs.writeFile(path.join(source.root, `materials/sample.${extension}`), extension);
  const backup = await source.service.export("source");
  for (const extension of extensions) assert.ok(backup.projectFiles[`materials/sample.${extension}`], extension);
  await fs.writeFile(path.join(target.root, ".zhifa/runtime/import-recovery.json"), '{"fixture-old":"fixture-cache"}');
  await fs.writeFile(path.join(target.root, ".zhifa/runtime/writing-cache.json"), '{"fixture-old":"fixture-cache"}');
  const preview = await target.service.preview("target", backup);
  assert.ok(preview.warnings.some(warning => warning.includes("旧运行记录 2 份")));
  const result = await target.service.restore("target", preview.previewId, true, true);
  await assert.rejects(fs.stat(path.join(target.root, ".zhifa/runtime/import-recovery.json")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(target.root, ".zhifa/runtime/writing-cache.json")), { code: "ENOENT" });
  const recovery = JSON.parse(await fs.readFile(result.recoveryPath, "utf8")) as ZhifaBackup;
  assert.ok(recovery.projectFiles[".zhifa/runtime/import-recovery.json"]);
  for (const extension of extensions) assert.equal(await fs.readFile(path.join(target.root, `materials/sample.${extension}`), "utf8"), extension);
});
test("历史整理草稿、排期计划与引用图片跨项目恢复后可以重新读取", async () => {
  const source = await fixture(), target = await fixture(), draftId = randomUUID(), planId = randomUUID();
  await fs.mkdir(path.join(source.root, ".zhifa/drafts")); await fs.mkdir(path.join(source.root, ".zhifa/plans")); await fs.mkdir(path.join(source.root, "visuals"));
  const imagePath = path.join(source.root, "visuals/xiaohongshu-1760000000000-1.png"); await fs.writeFile(imagePath, "fixture-image");
  const draft = { schemaVersion: 1, id: draftId, projectId: "source", artifactId: "xiaohongshu::1760000000000", createdAt: "2026-10-19", title: "测试标题", body: "测试正文", images: [{ artifactId: "xiaohongshu::1760000000000", imageIndex: 0, path: imagePath, name: path.basename(imagePath) }], coverIndex: 0 };
  const plan = { schemaVersion: 1, id: planId, projectId: "source", status: "local", createdAt: "2026-10-19", entries: [{ draftId, account: { label: "fixture-account", platform: "xiaohongshu", storeGroup: "fixture-store" }, scheduledAt: "2026-11-01T10:00:00+08:00" }], sourceDrafts: [draftId], validation: { ok: true, approvals: [], stats: { warnings: [] } } };
  await fs.writeFile(path.join(source.root, `.zhifa/drafts/${draftId}.json`), JSON.stringify(draft)); await fs.writeFile(path.join(source.root, `.zhifa/plans/${planId}.json`), JSON.stringify(plan));
  const backup = await source.service.export("source");
  assert.ok(!JSON.stringify(backup).includes(source.root));
  const invalid = structuredClone(backup), invalidPlan = { ...plan, entries: [] };
  invalid.projectFiles[`.zhifa/plans/${planId}.json`] = Buffer.from(JSON.stringify(invalidPlan)).toString("base64");
  await assert.rejects(target.service.preview("target", invalid), /1 至 500/);
  const mismatched = structuredClone(backup);
  mismatched.projectFiles[`.zhifa/plans/${planId}.json`] = Buffer.from(JSON.stringify({ ...plan, sourceDrafts: [] })).toString("base64");
  await assert.rejects(target.service.preview("target", mismatched), /关联草稿不一致/);
  const preview = await target.service.preview("target", backup); await target.service.restore("target", preview.previewId, true, true);
  const restoredDraft = await readLocalDraft(target.root, "target", draftId), restoredPlan = await readLocalPlan(target.root, "target", planId);
  assert.equal(restoredDraft.images[0].path, path.join(target.root, path.relative(source.root, imagePath)));
  assert.equal(restoredPlan.projectId, "target");
  assert.ok((await listProjectArtifacts(target.root)).some(artifact => artifact.id === restoredDraft.artifactId));
});
test("冻结事实可以导出，恢复后冻结证据原样保留；冻结目标拒绝覆盖", async () => {
  const source = await fixture(), target = await fixture(); await fs.mkdir(path.join(source.factsRoot, "publish-attempts"));
  await fs.writeFile(path.join(source.factsRoot, "publish-attempts/mutation.lock"), "fixture-frozen-evidence");
  const backup = await source.service.export("source");
  await assert.rejects(source.service.preview("source", backup), /已冻结/);
  const preview = await target.service.preview("target", backup); assert.ok(preview.warnings.some(warning => warning.includes("继续冻结")));
  await target.service.restore("target", preview.previewId, true, true);
  assert.equal(await fs.readFile(path.join(target.factsRoot, "publish-attempts/mutation.lock"), "utf8"), "fixture-frozen-evidence");
});
