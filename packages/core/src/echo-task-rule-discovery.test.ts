import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { EchoTaskRuleDiscovery } from "./echo-task-rule-discovery.js";
import { EchoWorkflowResources, ECHO_WORKFLOW_MANIFEST_SHA256 } from "./echo-workflow-resources.js";
const execute = promisify(execFile);
const root = process.env.WORKFLOW_TEST_RESOURCES ?? fileURLToPath(new URL("../../../resources/echo-workflow-sources", import.meta.url));
const python = process.env.ECHO_DISCOVERY_TEST_PYTHON;
const task = JSON.stringify({ sha256: createHash("sha256").update("实现查询").digest("hex"), source: "composerText", cwd: root });
const query = { task_types: ["rule"], risk_signals: [], file_paths: [], unclassified: [] };
const run = (resourceRoot: string, value: unknown, pin = ECHO_WORKFLOW_MANIFEST_SHA256) => execute(python!, ["-I", "-B", path.join(resourceRoot, "rule-discovery/bridge.py"), resourceRoot, pin, task, JSON.stringify(value)], { maxBuffer: 1024 * 1024 });

test("task discovery uses bundled Python and authoritative query, returning actual sources and missing specialist materials", { skip: !python }, async () => {
  const resources = new EchoWorkflowResources(root); await resources.verify();
  const context = await new EchoTaskRuleDiscovery(resources, python!).context("实现查询；$(touch ignored)；'引号", "composerText", root);
  assert.match(context, /原生命令工具/); assert.match(context, /流程约定，非机械权限拦截/); assert.ok(context.includes(python!));
  assert.doesNotMatch(context, /touch ignored|exec\(compile/);
  const command = context.split("\n")[1]!;
  const actualCommand = await execute("/bin/sh", ["-c", command + " '" + JSON.stringify(query) + "'"], { maxBuffer: 1024 * 1024 });
  assert.equal(JSON.parse(actualCommand.stdout).taskSha256, createHash("sha256").update("实现查询；$(touch ignored)；'引号").digest("hex"));
  const result = JSON.parse((await run(root, query)).stdout);
  assert.equal(result.status, "matched"); assert.ok(result.rules.some((r: { id: string }) => r.id === "ECHO-SYNC-001"));
  assert.ok(result.sources.some((r: { content?: string }) => r.content));
  assert.ok(result.requiredMaterials.length); assert.ok(result.sources.some((s: { path: string }) => s.path === "rule-discovery/query_rules.py"));
  assert.match(result.notice, /不授予业务权限/);
  const byAbsolutePath = JSON.parse((await run(root, { task_types: [], risk_signals: [], file_paths: [path.join(root, "config/AGENTS.md")], unclassified: [] })).stdout);
  assert.ok(byAbsolutePath.rules.some((r: { id: string }) => r.id === "ECHO-SYNC-001"));
  const unmatched = JSON.parse((await run(root, { task_types: [], risk_signals: [], file_paths: [], unclassified: ["未分类请求"] })).stdout);
  assert.equal(unmatched.status, "unclassified"); assert.equal(unmatched.rules.length, 0); assert.match(unmatched.notice, /通用核持续有效/);
  await assert.rejects(run(root, { ...query, task_types: ["made-up"] }), /未知规则发现枚举/);
  await assert.rejects(run(root, { ...query, unknown: true }), /未知或缺失查询字段/);
});
test("task discovery does not fall back to a system Python", async () => {
  await assert.rejects(new EchoTaskRuleDiscovery(new EchoWorkflowResources(root), null).context("任务", "composerText", root), /随包 Python/);
});
test("compiled release pin rejects a rewritten manifest together with modified content", { skip: !python }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-discovery-tamper-")));
  const target = path.join(temp, "resources"); await fs.cp(root, target, { recursive: true });
  const file = path.join(target, "rule-discovery/query_rules.py"); await fs.appendFile(file, "\n# tampered\n");
  await assert.rejects(new EchoWorkflowResources(target).read("rule-discovery/query_rules.py"), /校验失败/);
  const manifestPath = path.join(target, "manifest.json"); const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const bytes = await fs.readFile(file), entry = manifest.entries.find((e: { path: string }) => e.path === "rule-discovery/query_rules.py");
  entry.sha256 = createHash("sha256").update(bytes).digest("hex"); entry.bytes = bytes.length;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(new EchoWorkflowResources(target).read("rule-discovery/query_rules.py"), /已核验版本/);
  await assert.rejects(run(target, query), /已核验版本/);
});

test("authority bridge rejects conflicting rule IDs even in an explicitly frozen test release", { skip: !python }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-discovery-conflict-")));
  const target = path.join(temp, "resources"); await fs.cp(root, target, { recursive: true });
  const matrixPath = path.join(target, "rule-discovery/rule-sync-matrix.yml");
  await fs.writeFile(matrixPath, (await fs.readFile(matrixPath, "utf8")).replace("- id: ECHO-RULE-LAYER-001", "- id: ECHO-SYNC-001"));
  const bytes = await fs.readFile(matrixPath), manifestPath = path.join(target, "manifest.json"), manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const entry = manifest.entries.find((e: { path: string }) => e.path === "rule-discovery/rule-sync-matrix.yml");
  entry.sha256 = createHash("sha256").update(bytes).digest("hex"); entry.bytes = bytes.length;
  const frozen = JSON.stringify(manifest); await fs.writeFile(manifestPath, frozen);
  await assert.rejects(run(target, query, createHash("sha256").update(frozen).digest("hex")), /规则ID冲突/);
});
