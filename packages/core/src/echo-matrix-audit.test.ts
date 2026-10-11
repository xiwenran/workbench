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
const routes = `approved_living_docs:
  - article: "~/Obsidian/PersonalWiki/规范/样本.md"
    allowed_sync_sections: [current]
  - article: "~/Obsidian/PersonalWiki/规范/手动规则.md"
    allowed_sync_sections: []
mappings:
  - source_file: config/CLAUDE.md
    section: 沟通原则
    article: "~/Obsidian/PersonalWiki/规范/样本.md"
    sync_sections: [current]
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
  await fs.mkdir(path.join(root, "docs")); await fs.writeFile(path.join(root, "docs/obsidian-sync-map.yml"), routes);
  return root;
}
test("实际矩阵声明通过，缺指针、语义和相反约定明确提示；核对不写来源", async () => {
  const root = await fixture();
  const passed = await auditEchoMatrix(root); assert.equal(passed.state, "passed"); assert.equal(passed.checkedRules, 1); assert.equal(passed.sources.length, 9); assert.equal(passed.relationshipChecks?.length, 6);
  assert.deepEqual(passed.routeConfig, { state: "passed", approvedArticles: 2, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [] });
  assert.equal(await fs.readFile(path.join(root, "config/rule-sync-matrix.yml"), "utf8"), matrix);
  const agents = path.join(root, "config/AGENTS.md"), skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md");
  await fs.writeFile(agents, (await fs.readFile(agents, "utf8")).replace("对应流程", "指针缺失"));
  await fs.writeFile(skill, (await fs.readFile(skill, "utf8")).replace("明确授权", "擅自扩大"));
  const failed = await auditEchoMatrix(root); assert.equal(failed.state, "attention"); assert.equal(failed.issues.length, 3);
});
test("映射只核对配置，未进入允许列表、区归属冲突及空列表不授权明确提示", async () => {
  const root = await fixture(); const file = path.join(root, "docs/obsidian-sync-map.yml");
  const suffix = routes.slice(routes.indexOf("  - source_file:"));
  const variants = [
    routes.replace('article: "~/Obsidian/PersonalWiki/规范/样本.md"\n    sync_sections:', 'article: "~/Obsidian/PersonalWiki/规范/未知.md"\n    sync_sections:'),
    routes + suffix,
    routes + suffix.replace("config/CLAUDE.md", "config/AGENTS.md"),
    routes.replace('article: "~/Obsidian/PersonalWiki/规范/样本.md"\n    sync_sections:', 'article: "~/Obsidian/PersonalWiki/规范/手动规则.md"\n    sync_sections:')
  ];
  for (const [index, value] of variants.entries()) {
    await fs.writeFile(file, value); const result = await auditEchoMatrix(root);
    assert.equal(result.routeConfig?.state, "attention"); assert.equal(result.routeConfig?.targetVerification, "not_checked");
    assert.match(result.issues.join("\n"), [/目标文章未进入/, /重复映射/, /归属冲突/, /同步区未进入/][index]!);
  }
  await assert.rejects(fs.stat(path.join(path.dirname(root), "Obsidian/PersonalWiki/规范/样本.md")));
});
test("映射越界、凭据来源、重复字段和畸形区声明拒绝，路径别名不能绕过重复检查", async () => {
  const root = await fixture(); const file = path.join(root, "docs/obsidian-sync-map.yml");
  for (const value of [routes.replaceAll("~/Obsidian/PersonalWiki/规范/样本.md", "/outside/private.md"), routes.replace("config/CLAUDE.md", "config/.env"), routes.replace("\n    sync_sections: [current]", "\n    sync_sections: []"), routes.replace("section: 沟通原则", "section: 沟通原则\n    section: 重复")]) {
    await fs.writeFile(file, value); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  const absolute = path.join(path.dirname(root), "Obsidian/PersonalWiki/规范/样本.md");
  const alias = routes.replace("mappings:\n", `  - article: "${absolute}"\n    allowed_sync_sections: [current]\nmappings:\n`);
  await fs.writeFile(file, alias); assert.match((await auditEchoMatrix(root)).issues.join("\n"), /允许页面重复/);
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
