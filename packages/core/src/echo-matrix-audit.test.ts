import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditEchoMatrix } from "./echo-matrix-audit.js";

const matrix = `rules:
  - id: ECHO-DESKTOP-INTAKE-ROOT-001
    validation:
      strength: pointer+semantic
      pointer_text: 对应流程
      pointer_targets:
        - file: config/AGENTS.md
          section: "## 派发"
      semantic_target:
        file: .agents/skills/subagent-dispatch/SKILL.md
        section: "### 执行"
      anchor_terms: [明确授权]
      forbidden_patterns: ["(?:擅自)扩大"]
`;
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-matrix-")));
  await fs.mkdir(path.join(root, "config")); await fs.mkdir(path.join(root, ".agents/skills/subagent-dispatch"), { recursive: true });
  await fs.writeFile(path.join(root, "config/CLAUDE.md"), "## 派发\n对应流程\n");
  await fs.writeFile(path.join(root, "config/AGENTS.md"), "## 派发\n对应流程\n");
  await fs.writeFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), "### 执行\n明确授权\n");
  await fs.writeFile(path.join(root, "config/rule-sync-matrix.yml"), matrix);
  return root;
}
test("实际矩阵声明通过，缺指针、语义和相反约定明确提示；核对不写来源", async () => {
  const root = await fixture();
  const passed = await auditEchoMatrix(root); assert.equal(passed.state, "passed"); assert.equal(passed.checkedRules, 1); assert.equal(passed.sources.length, 4);
  assert.equal(await fs.readFile(path.join(root, "config/rule-sync-matrix.yml"), "utf8"), matrix);
  await fs.writeFile(path.join(root, "config/AGENTS.md"), "## 派发\n指针缺失\n");
  await fs.writeFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), "### 执行\n擅自扩大\n");
  const failed = await auditEchoMatrix(root); assert.equal(failed.state, "attention"); assert.equal(failed.issues.length, 3);
});
test("未知引用、缺少必需验证、重复规则和畸形矩阵均拒绝，不读取声明之外的文件", async () => {
  const root = await fixture(); const file = path.join(root, "config/rule-sync-matrix.yml");
  for (const text of [matrix.replace("file: config/AGENTS.md", "file: ../outside.md"), "rules: []", matrix + matrix.split("rules:\n")[1], "rules: [", matrix.replace("anchor_terms: [明确授权]", "anchor_terms: [明确授权]\n      anchor_terms: [其他]"), matrix.replace("section: \"## 派发\"", "section: \"\"")]) {
    await fs.writeFile(file, text); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
});
test("来源重定向与无效文本拒绝，固定来源的硬链接仅只读核对", async () => {
  const root = await fixture(); const file = path.join(root, "config/CLAUDE.md");
  await fs.link(file, path.join(root, "peer.md")); assert.equal((await auditEchoMatrix(root)).state, "passed");
  await fs.writeFile(path.join(root, "config/AGENTS.md"), Buffer.from([255])); await assert.rejects(auditEchoMatrix(root), /有效文本/);
  const other = await fixture(); await fs.rename(path.join(other, "config"), path.join(other, "original-config")); await fs.symlink(path.join(other, "original-config"), path.join(other, "config"));
  await assert.rejects(auditEchoMatrix(other), /重定向/);
});
