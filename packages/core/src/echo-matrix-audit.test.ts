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
  - id: ECHO-SYNC-001
    trigger:
      file_patterns: ["config/*.md", ".codex/agents/*.toml", "scripts/codex/*"]
`;
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-matrix-")));
  await fs.mkdir(path.join(root, "config")); await fs.mkdir(path.join(root, ".agents/skills/subagent-dispatch"), { recursive: true });
  const pointers = "session-state Skill\nsubagent-dispatch Skill\nreview Skill\nroundtable Skill\nobsidian-capture Skill\n";
  await fs.writeFile(path.join(root, "config/CLAUDE.md"), "## 派发\n对应流程\n" + pointers);
  await fs.writeFile(path.join(root, "config/AGENTS.md"), "## 派发\n对应流程\n" + pointers);
  await fs.writeFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), "### 执行\n明确授权\n子代理收尾与线程池 completed 通知 close_agent max_threads = 6\n");
  for (const [name, content] of Object.entries({ "session-state": "未完成项 验证状态 Obsidian 状态 GitHub 状态", review: "独立子代理 阻断 范围", roundtable: "中书省 门下省 尚书省 御史台", "obsidian-capture": "read-current replace_zone requires_user_confirmation --confirm" })) {
    await fs.mkdir(path.join(root, ".agents/skills", name), { recursive: true }); await fs.writeFile(path.join(root, ".agents/skills", name, "SKILL.md"), content);
  }
  await fs.writeFile(path.join(root, "config/rule-sync-matrix.yml"), matrix);
  return root;
}
test("实际矩阵声明通过，缺指针、语义和相反约定明确提示；核对不写来源", async () => {
  const root = await fixture();
  const passed = await auditEchoMatrix(root); assert.equal(passed.state, "passed"); assert.equal(passed.checkedRules, 1); assert.equal(passed.sources.length, 8); assert.equal(passed.relationshipChecks?.length, 6);
  assert.equal(await fs.readFile(path.join(root, "config/rule-sync-matrix.yml"), "utf8"), matrix);
  const agents = path.join(root, "config/AGENTS.md"), skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md");
  await fs.writeFile(agents, (await fs.readFile(agents, "utf8")).replace("对应流程", "指针缺失"));
  await fs.writeFile(skill, (await fs.readFile(skill, "utf8")).replace("明确授权", "擅自扩大"));
  const failed = await auditEchoMatrix(root); assert.equal(failed.state, "attention"); assert.equal(failed.issues.length, 3);
});
test("双端缺指向、说明书缺关键字段和矩阵漏触发路径分别显示差异，不更换来源", async () => {
  const root = await fixture(); const agents = path.join(root, "config/AGENTS.md"), map = path.join(root, "config/rule-sync-matrix.yml");
  await fs.writeFile(agents, (await fs.readFile(agents, "utf8")).replace("review Skill", "其他说明"));
  await fs.writeFile(path.join(root, ".agents/skills/session-state/SKILL.md"), "缺少接续字段");
  const changed = matrix.replace('", ".codex/agents/*.toml"', '"'); await fs.writeFile(map, changed);
  const result = await auditEchoMatrix(root); assert.equal(result.state, "attention");
  assert.deepEqual(result.relationshipChecks?.filter(check => check.state === "attention").map(check => check.id), ["session-state", "review", "sync-triggers"]);
  assert.equal(await fs.readFile(map, "utf8"), changed);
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
