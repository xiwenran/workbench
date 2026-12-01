import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { EchoWorkflowResources, ECHO_WORKFLOW_SOURCE_FILES } from "./echo-workflow-resources.js";
import { EchoRulePackageManager } from "./echo-rule-package.js";
import { KnowledgeWorkflowRules, KNOWLEDGE_WORKFLOW_RULES } from "./knowledge-workflow-rules.js";
import { KnowledgeInitializer } from "./knowledge-initializer.js";
const sourceRoot = process.env.WORKFLOW_TEST_RESOURCES ?? fileURLToPath(new URL("../../../resources/echo-workflow-sources", import.meta.url));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "portable-sources-")));
  const resourcesRoot = path.join(temp, "resources", "echo", "workflow-sources");
  const home = path.join(temp, "fresh-home"); await fs.mkdir(home); await fs.cp(sourceRoot, resourcesRoot, { recursive: true });
  return { temp, home, resourcesRoot, resources: new EchoWorkflowResources(resourcesRoot) };
}
test("clean install loads full default rules, all workflows and intake contracts and creates a new library without author directories", async () => {
  const f = await fixture(); await f.resources.verify();
  const manager = new EchoRulePackageManager(path.join(f.temp, "app"), f.home, f.resources);
  const status = await manager.ensureDefault(); assert.equal(status.enabled, true); assert.equal(status.scope, "codex-rules");
  const instruction = await manager.instructionsForNew(); assert.ok(instruction?.developerInstructions.includes("# 二、Codex 端机制层"));
  assert.ok(instruction?.developerInstructions.includes('允许对其他项目执行常规 `git add / commit / push`'));
  assert.ok(!instruction?.developerInstructions.includes('Astra 负责实质业务规划与设计'));
  assert.ok(!instruction?.developerInstructions.includes("我是西里"));
  assert.equal((await manager.checkSynchronization()).consistent, false);
  const rules = new KnowledgeWorkflowRules(undefined, f.home, f.resources);
  const listed = await rules.list(); assert.equal(listed.rules.length, 5); assert.ok(listed.rules.every(rule => rule.readable));
  assert.equal(listed.companion.readable, true); assert.equal((await rules.readCompanion()).name, "通用写作规范");
  for (const rule of KNOWLEDGE_WORKFLOW_RULES) {
    const document = await rules.read(rule.id); assert.equal(document.sha256, hash(await fs.readFile(document.sourcePath)));
    assert.ok(!document.content.includes("~/Obsidian/PersonalWiki"));
  }
  const intake = await rules.readIntakeRules(); assert.equal(intake.sources.length, 4); assert.ok(intake.judgmentPrompt.length > 100);
  for (const item of intake.sources) assert.equal(item.sha256, hash(await fs.readFile(item.path)));
  const initializer = new KnowledgeInitializer(undefined, f.resources);
  const plan = await initializer.plan({ parentDirectory: f.home, name: "知识库" });
  assert.ok(plan.directories.includes("规范")); assert.ok(plan.directories.includes("项目"));
  const result = await initializer.create({ parentDirectory: f.home, name: "知识库", expectedPreviewHash: plan.previewHash });
  assert.equal(result.createdFiles.length, 3); assert.ok((await fs.readFile(path.join(result.target, "_templates/通用记录.md"), "utf8")).includes("title:"));
  await assert.rejects(fs.stat(path.join(f.home, "Echo")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(f.home, ".codex")), { code: "ENOENT" });
});
test('new bundled release updates defaults while old conversation bindings retain their rules', async () => {
  const f = await fixture(); const appData = path.join(f.temp, 'app');
  const manager = new EchoRulePackageManager(appData, f.home, f.resources);
  const current = await manager.ensureDefault();
  const pack = JSON.parse(await fs.readFile(path.join(appData, 'echo-rule-packages', `${current.snapshot!.sha256}.json`), 'utf8'));
  pack.content += '\nprevious bundled release\n';
  pack.sha256 = hash(Buffer.from(pack.content)); pack.bytes = Buffer.byteLength(pack.content);
  pack.sections.desktopMechanism.endByte = pack.bytes;
  await fs.writeFile(path.join(appData, 'echo-rule-packages', `${pack.sha256}.json`), JSON.stringify(pack));
  await fs.writeFile(path.join(appData, 'echo-rule-settings.json'), JSON.stringify({ enabled: true, ruleScope: 'codex-rules', snapshotSha256: pack.sha256 }));
  const oldBinding = (await manager.instructionsForNew())!.binding;
  assert.ok((await manager.instructionsForBinding(oldBinding)).developerInstructions.includes('previous bundled release'));
  const updated = await manager.ensureDefault();
  assert.equal(updated.snapshot!.sha256, current.snapshot!.sha256);
  assert.ok(!(await manager.instructionsForNew())!.developerInstructions.includes('previous bundled release'));
  assert.ok((await manager.instructionsForBinding(oldBinding)).developerInstructions.includes('previous bundled release'));
});
test("missing or modified release resources fail explicitly and never fall back to home sources", async () => {
  const f = await fixture();
  await fs.appendFile(f.resources.sourcePath("config/AGENTS.md"), "\ntampered");
  await assert.rejects(new EchoRulePackageManager(path.join(f.temp, "app"), f.home, f.resources).ensureDefault(), /校验失败/);
  await fs.appendFile(f.resources.sourcePath("skills/obsidian-capture/SKILL.md"), "\ntampered");
  await assert.rejects(new KnowledgeInitializer(undefined, f.resources).plan({ parentDirectory: f.home, name: "库" }), /校验失败/);
  await fs.appendFile(f.resources.sourcePath("router/schema.py"), "\ntampered");
  await assert.rejects(new KnowledgeWorkflowRules(undefined, f.home, f.resources).readIntakeRules(), /校验失败/);
  const missing = new EchoWorkflowResources(path.join(f.temp, "missing"));
  await assert.rejects(missing.verify(), /缺失/);
  await assert.rejects(new KnowledgeWorkflowRules(undefined, f.home, missing).readCompanion(), /缺失/);
});
test("release manifest rejects extra files, duplicate entries and symlink roots", async () => {
  const f = await fixture(); const filename = path.join(f.resourcesRoot, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(filename, "utf8")); assert.equal(manifest.entries.length, ECHO_WORKFLOW_SOURCE_FILES.length);
  await fs.writeFile(path.join(f.resourcesRoot, "unexpected-private-note.md"), "fixture");
  await assert.rejects(f.resources.verify(), /固定清单不一致/);
  manifest.entries[0] = manifest.entries[1]; await fs.writeFile(filename, JSON.stringify(manifest));
  await assert.rejects(f.resources.read("config/AGENTS.md"), /清单无效|已核验版本/);
  const link = path.join(f.temp, "linked-resources"); await fs.symlink(f.resourcesRoot, link);
  await assert.rejects(new EchoWorkflowResources(link).read("config/AGENTS.md"), /符号链接/);
});

test("release upgrade preserves exact legacy snapshot provenance without reading old source, and rejects changed content", async () => {
  const f = await fixture(); const appData = path.join(f.temp, "app");
  const oldSource = path.join(f.home, "Echo/config/AGENTS.md");
  await fs.mkdir(path.dirname(oldSource), { recursive: true });
  await fs.writeFile(oldSource, await f.resources.read("config/AGENTS.md"));
  const oldManager = new EchoRulePackageManager(appData, f.home);
  await oldManager.ensureDefault(); const oldInstruction = await oldManager.instructionsForNew(); assert.ok(oldInstruction);
  // 旧来源现已不可用；升级只读取appData中的不可变版本包。
  await fs.writeFile(oldSource, "old source no longer contains rules");
  const upgraded = new EchoRulePackageManager(appData, f.home, f.resources);
  const status = await upgraded.ensureDefault(); assert.equal(status.snapshot?.sourcePath, oldSource);
  const instruction = await upgraded.instructionsForBinding(oldInstruction.binding);
  assert.equal(instruction.developerInstructions, oldInstruction.developerInstructions);
  const stored = path.join(appData, "echo-rule-packages", `${oldInstruction.binding.sha256}.json`);
  const pack = JSON.parse(await fs.readFile(stored, "utf8"));
  await fs.writeFile(stored, JSON.stringify({ ...pack, sourcePath: path.join(f.home, "other/config/AGENTS.md") }));
  await assert.rejects(upgraded.instructionsForBinding(oldInstruction.binding), /损坏/);
  await fs.writeFile(stored, JSON.stringify({ ...pack, content: pack.content + "tampered" }));
  await assert.rejects(upgraded.instructionsForBinding(oldInstruction.binding), /校验失败/);
});
