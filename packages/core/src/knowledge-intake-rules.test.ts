import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeWorkflowRules } from "./knowledge-workflow-rules.js";
import { INTAKE_INTENTS, INTAKE_DESTINATIONS, INTAKE_LAYERS, INTAKE_RAW_LEVELS, INTAKE_FEISHU_ACTIONS, INTAKE_SOURCE_TYPES, INTAKE_TARGET_CONTRACT } from "./knowledge-intake-types.js";

async function fixture() {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-intake-rules-"))); const dir = path.join(home, "Echo/scripts/obsidian_router"); await fs.mkdir(dir, { recursive: true });
  const list = (values: readonly string[]) => `[${values.map(v => JSON.stringify(v)).join(", ")}]`;
  const enums = { JUDGE_INTENT_TYPE_VALUES: INTAKE_INTENTS, JUDGE_PRIMARY_DESTINATION_VALUES: INTAKE_DESTINATIONS, JUDGE_OBSIDIAN_LAYER_VALUES: INTAKE_LAYERS, JUDGE_RAW_LEVEL_VALUES: INTAKE_RAW_LEVELS, JUDGE_FEISHU_ACTION_VALUES: INTAKE_FEISHU_ACTIONS };
  await fs.writeFile(path.join(dir, "normalize.py"), Object.entries(enums).map(([key, values]) => `${key}: frozenset[str] = frozenset(${list(values)})`).join("\n"));
  await fs.writeFile(path.join(dir, "schema.py"), `SourceType = Literal${list(INTAKE_SOURCE_TYPES)}`);
  await fs.writeFile(path.join(dir, "intake_judge.py"), `JUDGE_PROMPT = """AI判定契约"""\n_LAYER_FEISHU_MATRIX: dict = {\n${Object.entries({ raw: INTAKE_FEISHU_ACTIONS, note: INTAKE_FEISHU_ACTIONS, compiled: ["none"], topic: ["none", "suggest_intake"], published: ["none"] }).map(([key, values]) => `"${key}": frozenset(${list(values)}),`).join("\n")}\n}`);
  await fs.writeFile(path.join(dir, "validate.py"), `LAYER_SHAPE_MATRIX: dict = {\n${["raw", "note", "compiled", "topic", "published"].map(layer => `"${layer}": frozenset(${list(INTAKE_TARGET_CONTRACT.filter(row => row[0] === layer).map(row => row[1]))}),`).join("\n")}\n}\nCANDIDATE_TARGET_MAP: dict = {\n${INTAKE_TARGET_CONTRACT.map(row => `("${row[0]}", "${row[1]}"): "${row[2]}",`).join("\n")}\n}`);
  return { dir, rules: new KnowledgeWorkflowRules(path.join(home, "skills"), home) };
}
test("辅助规则固定四源SHA和enum/层级/候选目录契约，未执行Python", async () => {
  const f = await fixture(); const result = await f.rules.readIntakeRules(); assert.equal(result.sources.length, 4); assert.equal(result.judgmentPrompt, "AI判定契约"); assert.ok(result.sources.every(source => /^[a-f0-9]{64}$/.test(source.sha256) && source.bytes > 0));
});
test("辅助enum、层级或目录变化拒绝，纯内容变化可见SHA不同", async () => {
  for (const [file, oldText, newText] of [["normalize.py", '"unknown"', '"other"'], ["validate.py", '"来源资料/"', '"elsewhere/"'], ["intake_judge.py", '"compiled": frozenset(["none"])', '"compiled": frozenset(["intake_ready"])']]) { const f = await fixture(); const target = path.join(f.dir, file!); const text = await fs.readFile(target, "utf8"); await fs.writeFile(target, text.replace(oldText!, newText!)); await assert.rejects(f.rules.readIntakeRules(), /变化|不一致|契约/); }
  const f = await fixture(); const before = await f.rules.readIntakeRules(); await fs.appendFile(path.join(f.dir, "schema.py"), "\n# different source revision"); assert.notEqual((await f.rules.readIntakeRules()).sources[2]!.sha256, before.sources[2]!.sha256);
});
test("辅助源符号链接拒绝、不追其他路径", async () => {
  const f = await fixture(); const existing = path.join(f.dir, "schema.py"); await fs.rename(existing, path.join(f.dir, "schema-original.py")); await fs.symlink("schema-original.py", existing); await assert.rejects(f.rules.readIntakeRules(), /符号链接/);
});
