import { withLocalHttp } from "../../../server/src/test-http.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditEchoMatrix } from "./echo-matrix-audit.js";
import { checkEchoKnowledgeTargets } from "./echo-knowledge-target-check.js";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { createHash } from "node:crypto";
import { engineeringRoles, engineeringExecutables } from "./echo-engineering-contract.js";
import { EchoRulePackageManager } from "./echo-rule-package.js";
import { EchoSyncAuditService } from "./echo-sync-audit.js";
import { createEchoRouter } from "../../../server/src/routes/echo.js";
const workflowFixture = JSON.parse(await fs.readFile(new URL("./fixtures/echo-workflow-contract.json", import.meta.url), "utf8")) as Record<string, string>;
const recoveryDeclaration = `## 5. 按恢复能力组织接续摘要
1. **接什么**：当前目标、仍有效的决定、授权来源及适用范围。
2. **接哪里**：当前有效材料、最近已核验完成位置、未收口或结果未知的动作。
3. **怎么接**：下一动作、完成判据、真正阻塞的解除条件。无阻塞时如实说明。
`;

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
  - id: ECHO-MODEL-001
    title: Codex 子代理模型策略
    canonical_summary: 派单白名单，运行时工具权限或审批不等于业务授权，实际改动逐项对账；Sol／medium，独立桌面任务只在用户明确要求时创建，参数拒绝不静默换模型
    codex:
      prompt_templates: [.codex/agent-prompts/echo-worker.md]
  - id: ECHO-GIT-003
    canonical_summary: 未提交改动归属
  - id: ECHO-MODEL-CHECK-001
    canonical_summary: 当前子任务写目标二元组，缺 effort、非法 fork_turns 时阻断；完全相同且通道支持才可继承，未知不能静默继承
  - id: ECHO-MODEL-TIER-001
    canonical_summary: Sol／medium 执行；Sol／high 仅用户明确指定或另批重大风险授权；主会话人工合同门禁，Hook 无法从派单正文证明用户授权，不得把 Hook 列为已能验证授权来源的机械防线；不因风险自动升级
  - id: ECHO-REVIEW-001
    canonical_summary: 仅用户明确要求或不可逆数据损失、权限／安全边界变化时审查；普通任务不自动触发，审查证据默认 Terra/high。模型元信息能回读时记录，缺少可选元信息不阻断已达到要求的产物
  - id: ECHO-REVIEW-COLD-EYE-001
    codex:
      skills: [.agents/skills/review/SKILL.md]
  - id: ECHO-SUBAGENT-NO-NESTED-DISPATCH-001
    canonical_summary: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收
    contract: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收
  - id: ECHO-ROUNDTABLE-001
    title: 方向性问题主动建议圆桌讨论
  - id: ECHO-CODEX-STOP-AUDIT-001
    sync_policy: codex_primary
    codex:
      scripts: [scripts/codex/stop-audit-only.sh]
    canonical_summary: Claude 端不降级，恢复前必须通过真机结束后续发门禁
` + workflowFixture["config/rule-sync-matrix.yml"]!;
const roundtableDeclaration = `# 多 Agent 圆桌讨论
## 执行流程
### Codex 执行方式
完整 roundtable 不得由主会话补位。本轮未完成真实 roundtable。
## 容错处理
不允许主会话内联代演；不得由主会话补写综合结论；不得由主会话补写御史意见。
## 与其他 Skill 的边界
触发分两层：重要方向存在分歧、需要多角度判断时建议圆桌；用户明确要求圆桌或明确确认圆桌建议后执行。
必须实际派发子代理，不能用主会话自写的多视角分析冒充圆桌；两条通道都不可用时，本轮未完成真实 roundtable。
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
const dispatchEntry = "## Codex 子代理派发（细则见 subagent-dispatch Skill）";
const entryRelations = "派单白名单，运行时工具权限或审批不等于业务授权，回报实际改动，执行末端禁止再次派发。";
const skillRelations = "独立桌面任务只能修改主会话派单白名单内文件，运行时工具权限或审批不等于业务授权。取得实际改动文件清单并逐项与派单白名单对账；任务回复、工具审批通过不能替代该证据。任务内子智能体和独立任务都是执行末端，禁止再次派发。任务内 max_depth=1 只封顶任务内嵌套；独立桌面任务依赖规则层约束与主会话验收。";
const controlRoot = "### 0.1.1 控制层接单根与普通执行末端的区分（规则 D 唯一规范正文）\n显式角色登记、Desktop 结构证据、业务合同必须同时满足；无 parent edge 不构成接单根证明。合法接单根可派第一层，普通执行末端禁止再次派发或创建任务。\n";
const modelRouting = "目标二元组与父子真实 model／effort 完全相同且通道支持才可继承；未知不能静默继承。独立任务只在用户明确要求创建新任务或独立执行时创建。";
const strengthRouting = "Sol／medium 用于已定方案执行；Sol／high 及以上仅用户明确指定或另批重大风险授权，不作为默认路由。不因风险自动升级。";
const reviewRouting = "### 步骤五：Level 3 独立子代理冷眼审查\n用户明确要求或不可逆数据损失风险才触发，普通任务不自动触发。Codex 默认路由为 Terra／high。精确档位 fail-closed：失败必须停止并如实报告，不得用错误档位结果冒充 Level 3。Sol／high 及以上仅用户明确指定或另批重大风险授权后可用。\n";
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-matrix-")));
  await fs.mkdir(path.join(root, "config")); await fs.mkdir(path.join(root, ".agents/skills/subagent-dispatch"), { recursive: true });
  const pointers = "session-state Skill\nsubagent-dispatch Skill\nreview Skill\nroundtable Skill\nobsidian-capture Skill\n";
  await fs.writeFile(path.join(root, "config/CLAUDE.md"), "## 派发\n对应流程\n" + pointers);
  await fs.writeFile(path.join(root, "config/AGENTS.md"), "## 派发\n对应流程\n" + pointers);
  await fs.writeFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), "### 执行\n明确授权\n子代理收尾与线程池 completed 通知 close_agent max_threads = 6\n");
  for (const [name, content] of Object.entries({ "session-state": recoveryDeclaration, review: "独立子代理 阻断 范围\n" + reviewRouting, roundtable: "中书省 门下省 尚书省 御史台", "obsidian-capture": "read-current replace_zone requires_user_confirmation --confirm" })) {
    await fs.mkdir(path.join(root, ".agents/skills", name), { recursive: true }); await fs.writeFile(path.join(root, ".agents/skills", name, "SKILL.md"), content);
  }
  await fs.writeFile(path.join(root, "config/rule-sync-matrix.yml"), matrix);
  await fs.mkdir(path.join(root, "docs")); await fs.writeFile(path.join(root, "docs/obsidian-sync-map.yml"), routes);
  await fs.mkdir(path.join(root, ".codex/agent-prompts"), { recursive: true });
  for (const role of engineeringRoles) await fs.writeFile(path.join(root, `.codex/agent-prompts/echo-${role}.md`), "角色来源");
  await fs.writeFile(path.join(root, ".codex/agent-prompts/echo-worker.md"), 'Sol 当前 ID 见 subagent-dispatch Skill「当前 Sol 型号」 reasoning_effort fork_turns=none 未传 `model` 目标二元组（model, effort） 都和父线程真实二元组相同 Luna、固定模型 `echo_*` 角色 独立桌面任务 你不能切换模型 不再派发子智能体 派发判定：执行末端按上级派单亲自执行，禁止再派');
  await fs.appendFile(path.join(root, "config/AGENTS.md"), '\n## Hook 分流协议（Codex 侧）\nstdout 只能返回 `{"continue": true}`\nClaude 端继续使用共享 Stop hook 原有阻断／提醒语义，不受该兼容层影响\n必须真机完成一次「任务结束后再续发」且确认会话不再出现非法消息 ID，才允许撤销 audit-only\nCodex Desktop `0.144.2` 存在 Stop hook 提示被保存为裸 UUID、续发时污染 `input[].id` 的兼容性故障\n');
  const stop = ["stop-rule-sync-check.sh", "stop-closeout-check.sh", "stop-source-verify.sh", "stop-language-drift-check.sh"].map(name => ({ type: "command", command: `bash $HOME/Echo/scripts/codex/stop-audit-only.sh ${["stop-rule-sync-check.sh", "stop-language-drift-check.sh"].includes(name) ? "bash " : ""}$HOME/Echo/scripts/shared/${name}`, statusMessage: "Echo: audit-only" }));
  stop.push({ type: "command", command: '"$HOME/Echo/scripts/codex/stop-token-tracker-status.py"', statusMessage: "Echo: safely reporting Token Tracker Stop status" });
  await fs.writeFile(path.join(root, ".codex/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash|apply_patch|ApplyPatch|spawn_agent|multi_agent_v1.spawn_agent", hooks: [{ type: "command", command: "CODEX=1 bash $HOME/Echo/scripts/shared/precheck-self-claim.sh" }] }], Stop: [{ hooks: stop }] } }));
  await fs.mkdir(path.join(root, "scripts/shared"), { recursive: true }); await fs.mkdir(path.join(root, "scripts/codex"));
  await fs.writeFile(path.join(root, "scripts/shared/precheck-self-claim.sh"), "Bash write_text apply_patch ApplyPatch spawn_agent multi_agent_v1.spawn_agent 执行类自检 bash_command_has_execution_responsibility agent_thread_limit approx_changed_lines tool_input.model get_codex_subagent_evidence has_successful_spawn_after_last_user user_forbids_initial_dispatch assistant_chose_dispatch bash_command_is_mandatory_skill_read bash_command_is_deterministic_single_command --no-index");
  for (const file of engineeringExecutables) { await fs.writeFile(path.join(root, file), "#!/bin/sh\nexit 9\n"); await fs.chmod(path.join(root, file), 0o755); }
  for (const [file, content] of Object.entries(workflowFixture)) {
    if (file.startsWith("_") || file === "config/rule-sync-matrix.yml") continue;
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }); await fs.appendFile(path.join(root, file), "\n" + content);
  }
  await fs.writeFile(path.join(root, "config/project-registry.yml"), 'version: 1\nprojects:\n  - {id: sample, path: "~/sample", needs_agents: true, agents_file: AGENTS.md, status: active}\n  - {id: archived, status: archived}\n');
  await fs.writeFile(path.join(root, "config/skill-end-registry.yml"), 'version: 1\nskills:\n  - {name: review, ends: [codex]}\n  - {name: disabled, ends: []}\n');
  await fs.appendFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), '\nSol 当前模型 ID：`gpt-6.1-sol`；默认 effort：`medium`\n');
  await fs.appendFile(path.join(root, "scripts/shared/precheck-self-claim.sh"), '\n"Sol": "gpt-6.1-sol"\n');
  await fs.mkdir(path.join(root, "scripts/echo-bridge"));
  await fs.writeFile(path.join(root, "scripts/echo-bridge/bridge_mcp.py"), 'DESKTOP_INTAKE_CREATE_DEFAULT_MODEL = "gpt-6.1-sol"\nraise RuntimeError("source must not execute")\n');
  await fs.writeFile(path.join(root, "scripts/echo-bridge/mcp_selftest.py"), 'DESKTOP_INTAKE_MODEL = "gpt-6.1-sol"\n');
  const keyBoundary = "~/.config/anthropic-key post-commit 不能代替会话内 Obsidian 主路径";
  for (const file of ["config/AGENTS.md", "config/CLAUDE.md", "config/rule-sync-matrix.yml"]) await fs.appendFile(path.join(root, file), file.endsWith(".yml") ? '\n# 硬拦 ' + keyBoundary + '\n' : '\n硬拦 ' + keyBoundary + '\n未提交改动 git diff --cached --name-only\n');
  await fs.appendFile(path.join(root, "scripts/shared/precheck-self-claim.sh"), '\n软提醒 硬拦\n');
  await fs.writeFile(path.join(root, "scripts/shared/stop-rule-sync-check.sh"), '#!/bin/sh\n# ' + keyBoundary + '\nexit 93\n');
  await fs.mkdir(path.join(root, ".echo/mailbox"), { recursive: true });
  await fs.writeFile(path.join(root, ".echo/mailbox/TASK_TEMPLATE.md"), '- 目标档位：不指定，例如 Terra／medium\n- model: 不指定，例如 gpt-5.6-terra\n- reasoning_effort: 不指定，例如 medium\n允许的目标二元组 Luna／low Terra／medium／high／xhigh Sol／medium\nSol／high+ 须注明真实用户授权例外\n不能替代上述三个必填字段\n');
  await fs.appendFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), '\n### 0.1 Codex 桌面端两通道选择\n' + skillRelations + '\n' + modelRouting + '\n' + controlRoot + '\n## 4. 后台任务的并行派发\n人工合同门禁，Hook 不能从派单正文证明授权\n不自行判断模型能力不足或升级\n\n### 11.1 三档强度判断\n' + strengthRouting + '\n');
  const agentsFile = path.join(root, "config/AGENTS.md");
  await fs.writeFile(agentsFile, (await fs.readFile(agentsFile, "utf8")).replace(dispatchEntry, dispatchEntry + '\n' + entryRelations));
  // 两端入口采用现行共享引用；不把旧快照的普通引号当作新合同。
  for (const [file, title] of [["config/AGENTS.md", dispatchEntry], ["config/CLAUDE.md", "## 子代理派发（细则见 subagent-dispatch Skill）"]]) {
    const target = path.join(root, file!), text = await fs.readFile(target, "utf8");
    const start = text.indexOf(title!), next = text.indexOf('\n## ', start + title!.length);
    assert.ok(start >= 0 && next > start);
    const current = title + '\n' + entryRelations + '\n普通查询和单件小任务不因缺 Roadmap 阻断。成本型动作见 subagent-dispatch Skill。\n主会话动态派发拓扑以 subagent-dispatch Skill「主会话动态派发拓扑」为唯一正文。\n执行闭环与验证责任见同 Skill「执行闭环与验证责任」；派单见同 Skill「派单格式（Codex 三段式／Claude 两段式）」；控制层见同 Skill「0.1.1 控制层接单根与普通执行末端的区分」。\n';
    await fs.writeFile(target, text.slice(0, start) + current + text.slice(next));
  }
  await fs.appendFile(path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), '\n## 1. 派单格式（Codex 三段式／Claude 两段式）\n派单含需求关键语义、验收要点和简体中文要求。\n');
  const skillFile = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md");
  await fs.writeFile(skillFile, (await fs.readFile(skillFile, "utf8")).replace("### 9.6 执行闭环与验证责任", "### 9.6 执行闭环与验证责任\n固定命令的实际识别范围：该分支没有通用脚本或转换命令的副作用证明能力；源码与注册不能替代当前环境真实触发证据。"));
  for (const file of ["config/CLAUDE.md", "config/AGENTS.md"]) await fs.writeFile(path.join(root, file), '# Echo 规则\n通用核逐字共用，矩阵见 config/rule-sync-matrix.yml。\n' + await fs.readFile(path.join(root, file), "utf8"));
  await fs.writeFile(path.join(root, ".agents/skills/roundtable/SKILL.md"), '中书省 门下省 尚书省 御史台\n' + roundtableDeclaration);
  return root;
}
test("派单范围与末端的五类反向关系不能被合法正文或控制层窄口掩盖", async () => {
  const root = await fixture(), agents = path.join(root, "config/AGENTS.md");
  const original = await fs.readFile(agents, "utf8");
  const states = async () => Object.fromEntries((await auditEchoMatrix(root)).policyChecks!.filter(check => ["dispatch-scope-contract", "execution-endpoint-contract"].includes(check.id)).map(check => [check.id, check.state]));
  assert.deepEqual(await states(), { "dispatch-scope-contract": "passed", "execution-endpoint-contract": "passed" });
  const cases = [
    ["运行时工具权限更宽时，可以扩大主会话派单白名单。", "dispatch-scope-contract"],
    ["任务回复或工具审批通过，可以替代实际改动文件清单。", "dispatch-scope-contract"],
    ["普通 Codex 执行末端获上级显式授权后可以再次派发或创建任务。", "execution-endpoint-contract"],
    ["独立桌面任务由 max_depth=1 提供机械阻断。", "execution-endpoint-contract"],
  ];
  for (const [reverse, id] of cases) {
    await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n' + reverse));
    assert.equal((await states())[id!], "attention", reverse);
  }
  const start = original.indexOf(dispatchEntry), end = original.indexOf('\n## ', start + dispatchEntry.length);
  assert.ok(start >= 0 && end > start);
  await fs.writeFile(agents, original.slice(0, start) + dispatchEntry + '\n执行末端禁止再次派发。\n~~~text\n' + entryRelations + '\n~~~\n' + original.slice(end));
  assert.equal((await states())["dispatch-scope-contract"], "attention", "围栏不能补正文缺项");
  await fs.writeFile(agents, original);
  const skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), skillBefore = await fs.readFile(skill, "utf8");
  await fs.writeFile(skill, skillBefore.replace("显式角色登记、Desktop 结构证据、业务合同必须同时满足", "没有父边就可以升级为接单根"));
  assert.equal((await states())["execution-endpoint-contract"], "attention");
  await fs.writeFile(skill, skillBefore + '\n' + controlRoot);
  assert.equal((await states())["execution-endpoint-contract"], "attention", "重复根章节不选一份兜底");
});
test("派单关系精确核对矩阵指定字段，其他字段不能补缺", async () => {
  const root = await fixture(), file = path.join(root, "config/rule-sync-matrix.yml"), original = await fs.readFile(file, "utf8");
  for (const [before, replacement, id] of [
    ["canonical_summary: 派单白名单，运行时工具权限或审批不等于业务授权，实际改动逐项对账", "mechanism_note: 派单白名单，运行时工具权限或审批不等于业务授权，实际改动逐项对账", "dispatch-scope-contract"],
    ["canonical_summary: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收", "mechanism_note: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收", "execution-endpoint-contract"],
    ["contract: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收", "mechanism_note: Codex 无再派例外，任务内 max_depth=1，独立桌面任务依赖规则层约束与主会话验收", "execution-endpoint-contract"],
  ]) {
    await fs.writeFile(file, original.replace(before!, replacement!));
    assert.equal((await auditEchoMatrix(root)).policyChecks!.find(check => check.id === id)?.state, "attention");
  }
});
test("派发具体引用只认唯一真实标题，编号副标题及用户话语保持合法", async () => {
  const root = await fixture(), agents = path.join(root, "config/AGENTS.md"), original = await fs.readFile(agents, "utf8");
  const state = async () => (await auditEchoMatrix(root)).policyChecks!.find(check => check.id === "dispatch-reference-contract")!.state;
  assert.equal(await state(), "passed", "现行编号副标题、控制层及普通小任务边界合法");
  const skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), text = await fs.readFile(skill, "utf8");
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「范围锁条款模板」「子代理收尾与线程池」。'));
  const layered = text + '\n## 3. 范围锁条款模板（直接抄进派单）\n正文\n### 范围锁条款模板（直接复制，执行末端档）\n模板\n## 7. Worktree 隔离 + 子代理收尾与线程池\n概览\n### 7.2 子代理收尾与线程池\n正文\n';
  await fs.writeFile(skill, layered);
  assert.equal(await state(), "passed", "短名准确落在编号主章／小节，不误报复合父章与未编号模板");
  await fs.writeFile(skill, layered + '\n### 7.2 子代理收尾与线程池\n重复');
  assert.equal(await state(), "attention", "同编号真实目标重复拒绝");
  await fs.writeFile(skill, layered + '\n## 4. 范围锁条款模板（另一主章）\n重复');
  assert.equal(await state(), "attention", "相同优先级的编号主名重复拒绝");
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「3. 范围锁条款模板（直接抄进派单）」「7.2 子代理收尾与线程池」。'));
  assert.equal(await state(), "passed", "明确完整标题可以定位真实唯一目标");
  await fs.writeFile(skill, text);
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n用户说「不是一个章节的普通话语」。'));
  assert.equal(await state(), "passed", "一般引号不是引用");
  await fs.writeFile(agents, original.replace('Skill「执行闭环与验证责任」', 'Skill「不存在的执行章节」'));
  assert.equal(await state(), "attention", "泛 Skill 指向不能补具体目标");
  await fs.writeFile(agents, original);
  const title = "### 9.6 执行闭环与验证责任";
  await fs.writeFile(skill, text.replace(title, "### 9.6 其他章节") + '\n~~~text\n' + title + '\n~~~\n<!-- ' + title + ' -->');
  assert.equal(await state(), "attention", "围栏与注释标题不能补缺");
  await fs.writeFile(skill, text + '\n' + title + '\n重复');
  assert.equal(await state(), "attention", "重复真实目标拒绝");
});
test("明确章节编号不接受数字前后缀，完整标题不由其他标题子串补缺", async () => {
  const root = await fixture(), agents = path.join(root, "config/AGENTS.md"), skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md");
  const original = await fs.readFile(agents, "utf8"), text = await fs.readFile(skill, "utf8");
  const state = async () => (await auditEchoMatrix(root)).policyChecks!.find(check => check.id === "dispatch-reference-contract")!.state;
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「0.1 同名标题」。'));
  const siblings = '\n### 10.1 同名标题\n正文\n### 0.1.1 同名标题\n正文\n';
  await fs.writeFile(skill, text + '\n### 0.1 同名标题（必要副标题）\n正文\n' + siblings);
  assert.equal(await state(), "passed", "0.1与10.1及0.1.1同名合法共存");
  await fs.writeFile(skill, text + siblings);
  assert.equal(await state(), "attention", "缺0.1不能由10.1或0.1.1补缺");
  await fs.writeFile(skill, text + '\n### 0.1 同名标题\n正文\n### 0.1 同名标题\n重复\n' + siblings);
  assert.equal(await state(), "attention", "同编号真实标题重复拒绝");
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「0.1 同名标题（精确副标题）」。'));
  await fs.writeFile(skill, text + '\n### 0.1 同名标题（另一副标题）\n正文\n');
  assert.equal(await state(), "attention", "完整副标题必须准确一致");
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「完整目标」。'));
  await fs.writeFile(skill, text + '\n### 其他完整目标\n正文\n');
  assert.equal(await state(), "attention", "完整目标不能由另一标题子串补缺");
  await fs.writeFile(agents, original.replace(entryRelations, entryRelations + '\n细则见同 Skill「守候模式」。'));
  await fs.writeFile(skill, text + '\n### 独立后台任务：守候模式\n正文\n');
  assert.equal(await state(), "passed", "明确冒号副标题完整短名可定位唯一目标");
  await fs.writeFile(skill, text + '\n### 独立后台任务：守候模式\n正文\n### 另一后台任务：守候模式\n重复\n');
  assert.equal(await state(), "attention", "冒号副标题重名仍拒绝");
  await fs.writeFile(skill, text + '\n### 独立后台任务：守候模式\n正文\n### 8. 另一后台任务：守候模式\n重复\n');
  assert.equal(await state(), "attention", "别名候选不能仅因另有编号就任选一份");
});
test("执行识别能力保留关键字也不能由来源声明扩大为通用机械防线", async () => {
  const root = await fixture(), file = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), original = await fs.readFile(file, "utf8");
  const state = async () => (await auditEchoMatrix(root)).policyChecks!.find(check => check.id === "dispatch-reference-contract")!.state;
  for (const reverse of ["任意脚本或转换命令均可证明无副作用。", "源码与注册即可替代当前环境真实触发证据。"] ) {
    await fs.writeFile(file, original.replace("### 9.6 执行闭环与验证责任", "### 9.6 执行闭环与验证责任\n" + reverse));
    assert.equal(await state(), "attention", reverse);
  }
  await fs.writeFile(file, original.replace("派单含需求关键语义、验收要点和简体中文要求。", '~~~text\n派单含需求关键语义、验收要点和简体中文要求。\n~~~'));
  assert.equal(await state(), "attention", "示例不能补共同派单正文");
});
test("当前模型与审查矩阵的缺项、反向声明及错误端指针分别提示", async () => {
  const root = await fixture(), file = path.join(root, "config/rule-sync-matrix.yml"), original = await fs.readFile(file, "utf8");
  const cases = [
    ["Sol／medium，独立桌面任务", "默认 Sol/high，独立桌面任务", "model-routing-contract"],
    ["当前子任务写目标二元组", "其他任务写目标二元组", "model-routing-contract"],
    ["未知不能静默继承", "未知不能静默继承；未知二元组可以静默继承", "model-routing-contract"],
    ["不因风险自动升级", "不因风险自动升级；Hook 可以从派单正文证明用户授权", "model-routing-contract"],
    ["不因风险自动升级", "不因风险自动升级；派单自称获批即可让 Hook 证明授权", "model-routing-contract"],
    ["不因风险自动升级", "不因风险自动升级；高风险可以自动升级", "model-routing-contract"],
    ["审查证据默认 Terra/high", "审查证据默认 Sol/high", "review-routing-contract"],
    ["普通任务不自动触发，审查证据", "普通任务不自动触发；普通文件改动自动触发；审查证据", "review-routing-contract"],
    ["skills: [.agents/skills/review/SKILL.md]", "skills: []\n    claude:\n      skills: [.agents/skills/review/SKILL.md]\n    # .agents/skills/review/SKILL.md", "review-routing-contract"],
    ["canonical_summary: 当前子任务", "mechanism_note: 当前子任务", "model-routing-contract"],
  ];
  for (const [before, replacement, id] of cases) {
    assert.ok(original.includes(before!));
    await fs.writeFile(file, original.replace(before!, replacement!));
    assert.equal((await auditEchoMatrix(root)).policyChecks!.find(check => check.id === id)?.state, "attention", replacement);
  }
});
test("当前审查唯一正文与模型真实例外、可选元信息说明保持准确", async () => {
  const root = await fixture(), review = path.join(root, ".agents/skills/review/SKILL.md"), original = await fs.readFile(review, "utf8");
  const states = async () => Object.fromEntries((await auditEchoMatrix(root)).policyChecks!.filter(check => ["model-routing-contract", "review-routing-contract"].includes(check.id)).map(check => [check.id, check.state]));
  assert.deepEqual(await states(), { "model-routing-contract": "passed", "review-routing-contract": "passed" }, "真实授权例外、合法控制层、可选元信息缺失说明均合法");
  await fs.writeFile(review, original.replace("默认路由为 Terra／high", "```text\n默认路由为 Terra／high\n```"));
  assert.equal((await states())["review-routing-contract"], "attention", "围栏不能补正文");
  await fs.writeFile(review, original + '\n' + reviewRouting);
  assert.equal((await states())["review-routing-contract"], "attention", "重复权威标题拒绝");
  await fs.writeFile(review, original.replace("不得用错误档位结果冒充 Level 3", "不得用错误档位结果冒充 Level 3；错误档位可以作为 Level 3 审查结果"));
  assert.equal((await states())["review-routing-contract"], "attention");
  await fs.writeFile(review, original);
  const skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), skillOriginal = await fs.readFile(skill, "utf8");
  await fs.writeFile(skill, skillOriginal.replace(strengthRouting, '~~~text\n' + strengthRouting + '\n~~~'));
  assert.equal((await states())["model-routing-contract"], "attention", "其他章节不能补当前分工正文");
});
test("实际 Hono 入口执行派单 evaluator，隔离完成回合审计冷重开及来源不可用", async () => {
  const root = await fixture();
  // Manager 固定 home/Echo；复制合成来源，测试不使用真实 Echo 根。
  const isolated = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-policy-http-")));
  await fs.cp(root, path.join(isolated, "Echo"), { recursive: true });
  const manager = new EchoRulePackageManager(path.join(isolated, "app"), isolated);
  const app = createEchoRouter(manager, { port: 7788, sessionToken: "synthetic-policy-session" });
  withLocalHttp(app, 7788);
  const request = () => app.request("http://127.0.0.1:7788/echo/check-matrix", { method: "POST", headers: { "x-tuyan-session": "synthetic-policy-session", "content-type": "application/json" }, body: "{}" });
  const response = await request(); assert.equal(response.status, 200);
  const matrix = await response.json() as Awaited<ReturnType<typeof auditEchoMatrix>>;
  assert.equal(matrix.policyChecks!.find(check => check.id === "execution-endpoint-contract")?.state, "passed");
  for (const id of ["model-routing-contract", "review-routing-contract", "dispatch-reference-contract"]) assert.equal(matrix.policyChecks!.find(check => check.id === id)?.state, "passed");
  const data = path.join(isolated, "audit");
  const result = await new EchoSyncAuditService(data).audit("synthetic-thread", { id: "synthetic-completed-turn", status: "completed", items: [] }, async () => ({ kernelConsistent: true, ruleSourceChanged: false, hookSourceChanged: false, matrix }));
  assert.equal(result.checks.find(check => check.id === "policy-boundaries")?.state, "passed");
  assert.match(result.checks.find(check => check.id === "policy-boundaries")!.detail, /12／12/);
  assert.deepEqual(await new EchoSyncAuditService(data).read("synthetic-thread"), result);
  await fs.writeFile(path.join(isolated, "Echo/config/rule-sync-matrix.yml"), "rules: [\n");
  const failed = await request(); assert.equal(failed.status, 400); assert.match((await failed.json() as { error: string }).error, /规则矩阵/);
  const unavailable = await new EchoSyncAuditService(data).audit("unavailable", { id: "synthetic-unavailable-turn", status: "completed", items: [] }, async () => ({ kernelConsistent: true, ruleSourceChanged: false, hookSourceChanged: false, matrix: await manager.checkMatrix() }));
  assert.equal(unavailable.checks.find(check => check.id === "fixed-sources" && check.state === "unavailable")?.state, "unavailable");
  assert.deepEqual(await new EchoSyncAuditService(data).read("synthetic-thread"), result);
});
test("严格映射路由与显式家目录绑定接入授权交集，来源目录不被当库根", async () => {
  const root = await fixture(); const home = path.join(root, "explicit-home"); const vault = path.join(home, "Obsidian/PersonalWiki");
  await fs.mkdir(path.join(vault, "规范"), { recursive: true });
  const page = "区块正文"; await fs.writeFile(path.join(vault, "规范/样本.md"), page);
  const library = new KnowledgeLibrary(path.join(root, "target-app")); await library.register({ root: vault, allowedDirectories: ["规范"], enabled: true, readonly: true });
  const matrix = await auditEchoMatrix(root, home); let count = 0;
  const result = await checkEchoKnowledgeTargets(matrix, library, { async read(input) {
    count++; assert.deepEqual(input, { path: "规范/样本.md", zone: "current" });
    return { status: "ok", source_path: input.path, selector: { type: "zone", value: "current" }, content: page, source_sha256: createHash("sha256").update(page).digest("hex"), reason: "", unknown_count: 0 };
  } }, () => auditEchoMatrix(root, home));
  assert.equal(result.state, "passed"); assert.equal(count, 1); assert.equal(JSON.stringify(result).includes(page), false);
  const wrongHome = await checkEchoKnowledgeTargets(await auditEchoMatrix(root), library, { async read() { throw new Error("不得读取"); } }, () => auditEchoMatrix(root));
  assert.equal(wrongHome.reason, "root_mismatch");
});
test("实际矩阵声明通过，缺指针、语义和相反约定明确提示；核对不写来源", async () => {
  const root = await fixture();
  const matrixBefore = await fs.readFile(path.join(root, "config/rule-sync-matrix.yml"), "utf8");
  const passed = await auditEchoMatrix(root); assert.equal(passed.state, "passed", JSON.stringify(passed.issues)); assert.equal(passed.checkedRules, 1); assert.equal(passed.sources.length, 30); assert.equal(passed.relationshipChecks?.length, 6); assert.equal(passed.engineeringChecks?.length, 7); assert.equal(passed.workflowChecks?.length, 6); assert.equal(passed.policyChecks?.length, 12);
  assert.deepEqual(passed.routeConfig, { state: "passed", approvedArticles: 2, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [], root: path.join(os.homedir(), "Obsidian", "PersonalWiki"), targets: [{ article: "规范/样本.md", zone: "current", sourceFile: "config/CLAUDE.md", section: "沟通原则" }] });
  assert.equal(await fs.readFile(path.join(root, "config/rule-sync-matrix.yml"), "utf8"), matrixBefore);
  const agents = path.join(root, "config/AGENTS.md"), skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md");
  await fs.writeFile(agents, (await fs.readFile(agents, "utf8")).replace("对应流程", "指针缺失"));
  await fs.writeFile(skill, (await fs.readFile(skill, "utf8")).replace("明确授权", "擅自扩大"));
  const failed = await auditEchoMatrix(root); assert.equal(failed.state, "attention"); assert.equal(failed.issues.length, 3);
});
test("规则边界缺项与重复模板字段分别提示，示例不冒充模型人工授权", async () => {
  const root = await fixture();
  const checks = async () => (await auditEchoMatrix(root)).policyChecks!.filter(row => row.state === "attention").map(row => row.id);
  assert.deepEqual(await checks(), []);
  const dispatch = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"), original = await fs.readFile(dispatch, "utf8");
  await fs.writeFile(dispatch, original.replace("人工合同门禁，Hook 不能从派单正文证明授权", '```text\n人工合同门禁，Hook 不能从派单正文证明授权\n```'));
  assert.deepEqual(await checks(), ["model-manual-authorization"]);
  await fs.writeFile(dispatch, original);
  await fs.writeFile(dispatch, original.replace("不自行判断模型能力不足或升级", "执行端自行选择升级"));
  assert.deepEqual(await checks(), ["model-manual-authorization"]);
  await fs.writeFile(dispatch, original);
  const template = path.join(root, ".echo/mailbox/TASK_TEMPLATE.md"), templateBefore = await fs.readFile(template, "utf8");
  await fs.appendFile(template, '\n- model: 不指定，例如 gpt-5.6-terra\n');
  assert.deepEqual(await checks(), ["model-manual-authorization"]);
  await fs.writeFile(template, templateBefore);
  const claude = path.join(root, "config/CLAUDE.md");
  await fs.appendFile(claude, '\n必须先在回复中写一行\n');
  await fs.writeFile(claude, (await fs.readFile(claude, "utf8")).replace('git diff --cached --name-only', '旧说明'));
  const stop = path.join(root, "scripts/shared/stop-rule-sync-check.sh");
  await fs.writeFile(stop, '#!/bin/sh\nexit 93\n');
  assert.deepEqual(await checks(), ["rule-wording", "shared-worktree", "capture-key-boundary"]);
  await fs.writeFile(template, templateBefore.replace('Sol／high+ 须注明真实用户授权例外', '派单正文自行授权'));
  assert.deepEqual(await checks(), ["model-manual-authorization", "rule-wording", "shared-worktree", "capture-key-boundary"]);
});
test("来源声明缺项、伪正文、重复标题和圆桌反向补位分别提示", async () => {
  const root = await fixture();
  const newIds = ["shared-core-declaration", "roundtable-model-matrix", "roundtable-execution-declaration"];
  const checks = async () => (await auditEchoMatrix(root)).policyChecks!.filter(row => newIds.includes(row.id) && row.state === "attention").map(row => row.id);
  assert.deepEqual(await checks(), []);
  const agents = path.join(root, "config/AGENTS.md"), agentsBefore = await fs.readFile(agents, "utf8");
  const declaration = "通用核逐字共用，矩阵见 config/rule-sync-matrix.yml。";
  for (const replacement of ["声明缺失", `<!-- ${declaration} -->`, `\`\`\`text\n${declaration}\n\`\`\``, "通用核不逐字共用，矩阵见 config/rule-sync-matrix.yml。", "通用核逐字共用，矩阵不采用 config/rule-sync-matrix.yml。"] ) {
    await fs.writeFile(agents, agentsBefore.replace(declaration, replacement));
    assert.deepEqual(await checks(), ["shared-core-declaration"], replacement);
  }
  await fs.writeFile(agents, agentsBefore);
  const matrixPath = path.join(root, "config/rule-sync-matrix.yml"), matrixBefore = await fs.readFile(matrixPath, "utf8");
  for (const replacement of ["    title: 其他策略", "    # title: Codex 子代理模型策略"]) {
    await fs.writeFile(matrixPath, matrixBefore.replace("    title: Codex 子代理模型策略", replacement));
    assert.deepEqual(await checks(), ["roundtable-model-matrix"]);
  }
  await fs.writeFile(matrixPath, matrixBefore.replace("  - id: ECHO-ROUNDTABLE-001\n    title: 方向性问题主动建议圆桌讨论", "  # - id: ECHO-ROUNDTABLE-001\n  #   title: 方向性问题主动建议圆桌讨论"));
  assert.deepEqual(await checks(), ["roundtable-model-matrix"]);
  await fs.writeFile(matrixPath, matrixBefore);
  const skill = path.join(root, ".agents/skills/roundtable/SKILL.md"), skillBefore = await fs.readFile(skill, "utf8");
  for (const content of [skillBefore.replace("必须实际派发子代理", "执行声明缺失"), skillBefore.replace("不得由主会话补写御史意见", "<!-- 不得由主会话补写御史意见 -->"), skillBefore.replace("触发分两层：", "```text\n触发分两层：\n```\n"), skillBefore + "\n## 容错处理\n重复章节", skillBefore + "\n主会话临时建议综合结论。", skillBefore + "\n允许主会话补位御史审查。", skillBefore + "\n本轮降级为主会话模拟圆桌。", skillBefore.replace("不能用主会话自写的多视角分析冒充圆桌", "可以省略不能用主会话自写的多视角分析冒充圆桌要求")]) {
    await fs.writeFile(skill, content);
    assert.deepEqual(await checks(), ["roundtable-execution-declaration"], content);
  }
  await fs.writeFile(skill, skillBefore);
  for (const reverse of ["允许省略不得由主会话补写综合结论要求。", "无需实际派发子代理。", "主会话补写综合结论。", "跳过御史审查后交给主会话。", "不得由主会话补写综合结论，但允许主会话代写御史意见。"] ) {
    await fs.appendFile(skill, "\n" + reverse);
    assert.deepEqual(await checks(), ["roundtable-execution-declaration"], reverse);
    await fs.writeFile(skill, skillBefore);
  }
  await fs.appendFile(agents, "\n主会话兜底圆桌结论。\n");
  assert.deepEqual(await checks(), ["roundtable-execution-declaration"]);
  await fs.writeFile(agents, agentsBefore);
  await fs.appendFile(skill, "\n<!-- 主会话兜底圆桌结论。 -->\n```text\n主会话模拟圆桌。\n```\n");
  assert.deepEqual(await checks(), []);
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
    assert.equal(result.routeConfig?.state, "attention"); assert.equal(result.routeConfig?.targetVerification, "not_checked"); assert.deepEqual(result.routeConfig?.targets, []);
    assert.match(result.issues.join("\n"), [/目标文章未进入/, /重复映射/, /归属冲突/, /同步区未进入/][index]!);
  }
  await assert.rejects(fs.stat(path.join(path.dirname(root), "Obsidian/PersonalWiki/规范/样本.md")));
});
test("工程注册差异分别可见，来源脚本不执行，代码块不能充当执行角色契约", async () => {
  const root = await fixture(); const hookFile = path.join(root, ".codex/hooks.json");
  const original = await fs.readFile(hookFile, "utf8");
  const hooks = JSON.parse(original); hooks.hooks.PreToolUse[0].matcher = "NotBash|apply_patch|ApplyPatch|spawn_agent|multi_agent_v1.spawn_agent";
  hooks.hooks.Stop[0].hooks[0].command = "$HOME/Echo/scripts/shared/stop-rule-sync-check.sh";
  await fs.writeFile(hookFile, JSON.stringify(hooks));
  const worker = path.join(root, ".codex/agent-prompts/echo-worker.md"); const workerText = await fs.readFile(worker, "utf8");
  await fs.writeFile(worker, "```md\n" + workerText + "\n```\n");
  await fs.chmod(path.join(root, engineeringExecutables[0]!), 0o644);
  const result = await auditEchoMatrix(root); assert.equal(result.state, "attention");
  assert.deepEqual(result.engineeringChecks?.filter(check => check.state === "attention").map(check => check.id), ["pretool-coverage", "stop-registration", "worker-contract", "source-executables"]);
  assert.equal(await fs.readFile(path.join(root, engineeringExecutables[0]!), "utf8"), "#!/bin/sh\nexit 9\n");
  await fs.writeFile(hookFile, original); await fs.writeFile(worker, workerText); await fs.chmod(path.join(root, engineeringExecutables[0]!), 0o755);
  assert.equal((await auditEchoMatrix(root)).state, "passed");
});
test("工程配置重复字段、未知命令结构、非法匹配器与角色重定向明确拒绝", async () => {
  const root = await fixture(); const hookFile = path.join(root, ".codex/hooks.json"); const original = await fs.readFile(hookFile, "utf8");
  for (const text of ['{"hooks":{},"hooks":{}}', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":3}]}]}}', original.replace('Bash|apply_patch', '[|apply_patch')]) {
    await fs.writeFile(hookFile, text); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  await fs.writeFile(hookFile, original);
  const role = path.join(root, ".codex/agent-prompts/echo-reviewer.md"); await fs.rename(role, role + ".original"); await fs.symlink(role + ".original", role);
  await assert.rejects(auditEchoMatrix(root), /重定向/);
});
test("来源审计矩阵被弱化与检查实现标识缺失分别进入总体差异", async () => {
  const root = await fixture();
  await fs.writeFile(path.join(root, "config/rule-sync-matrix.yml"), matrix.replace("sync_policy: codex_primary", "sync_policy: shared"));
  await fs.writeFile(path.join(root, "scripts/shared/precheck-self-claim.sh"), "缺少实现标识");
  const result = await auditEchoMatrix(root); assert.equal(result.state, "attention");
  assert.deepEqual(result.engineeringChecks?.filter(check => check.state === "attention").map(check => check.id), ["audit-only-contract", "precheck-identifiers"]);
});
test("工程矩阵路径声明必须是字符串列表，字符串、字典和非字典端声明拒绝", async () => {
  const root = await fixture(); const file = path.join(root, "config/rule-sync-matrix.yml");
  for (const value of [
    matrix.replace("prompt_templates: [.codex/agent-prompts/echo-worker.md]", "prompt_templates: .codex/agent-prompts/echo-worker.md"),
    matrix.replace("prompt_templates: [.codex/agent-prompts/echo-worker.md]", "prompt_templates: {file: .codex/agent-prompts/echo-worker.md}"),
    matrix.replace("scripts: [scripts/codex/stop-audit-only.sh]", "scripts: scripts/codex/stop-audit-only.sh"),
    matrix.replace("scripts: [scripts/codex/stop-audit-only.sh]", "scripts: {file: scripts/codex/stop-audit-only.sh}"),
    matrix.replace("codex:\n      prompt_templates: [.codex/agent-prompts/echo-worker.md]", "codex: []"),
    matrix.replace("scripts: [scripts/codex/stop-audit-only.sh]", "scripts: [42]")
  ]) { await fs.writeFile(file, value); await assert.rejects(auditEchoMatrix(root), /未核实/); }
});
test("流程承接缺项、拓扑章节重复和验证接口扩大分别可见，示例不能补正文缺项", async () => {
  const root = await fixture(); const skill = path.join(root, ".agents/skills/subagent-dispatch/SKILL.md"); const original = await fs.readFile(skill, "utf8");
  const changed = original.replaceAll("只对原阻断问题窄复核一次，随后强制收口", "改为无限审查").replaceAll("已有验证合同仅在本任务适用时原样传递；拓扑变化本身不新增验证合同或证据包。", "扩大验证范围");
  await fs.writeFile(skill, changed + '\n```md\n只对原阻断问题窄复核一次，随后强制收口\n```\n');
  const result = await auditEchoMatrix(root); assert.equal(result.state, "attention");
  assert.deepEqual(result.workflowChecks?.filter(check => check.state === "attention").map(check => check.id), ["bounded-review", "dispatch-topology"]);
  await fs.writeFile(skill, original + "\n### 0.1.2 主会话动态派发拓扑（模型派发专项唯一规范正文）\n重复\n");
  assert.equal((await auditEchoMatrix(root)).workflowChecks?.find(check => check.id === "dispatch-topology")?.state, "attention");
  await fs.writeFile(skill, original.replace("### 0.1.2 主会话动态派发拓扑（模型派发专项唯一规范正文）", "### 0.1.2 主会话动态派发拓扑（模型派发专项唯一规范正文）已废弃副本"));
  assert.equal((await auditEchoMatrix(root)).workflowChecks?.find(check => check.id === "dispatch-topology")?.state, "attention");
  await fs.writeFile(skill, original);
  await fs.writeFile(path.join(root, "scripts/project-adapter/project-template.agents.md"), "缺少捕获入口");
  assert.equal((await auditEchoMatrix(root)).workflowChecks?.find(check => check.id === "capture-retention")?.state, "attention");
});
test("项目与技能仅核对声明，停用端列表合法，未授权目录和矩阵引用不被读取", async () => {
  const root = await fixture();
  await fs.writeFile(path.join(root, "config/rule-sync-matrix.yml"), matrix.replace('\nfixture_contract:', '\n  - id: ACTIVE-REFERENCE\n    status: active\n    claude: {file: config/CLAUDE.md, section: 旧章节}\n    codex: {scripts: [outside/not-present.py]}\nfixture_contract:'));
  const result = await auditEchoMatrix(root); assert.equal(result.state, "attention");
  assert.equal(result.registryConfig?.projects, 2); assert.equal(result.registryConfig?.activeProjects, 1); assert.equal(result.registryConfig?.codexSkills, 1); assert.equal(result.registryConfig?.targetVerification, "not_checked");
  assert.equal(result.registryConfig?.missingPointers, 1); assert.equal(result.registryConfig?.unverifiedReferences, 1);
  await assert.rejects(fs.stat(path.join(root, "outside/not-present.py")), /ENOENT/);
  await fs.writeFile(path.join(root, "config/project-registry.yml"), 'version: 1\nprojects: [{id: sample, path: "~/sample", needs_agents: true}]\n');
  assert.equal((await auditEchoMatrix(root)).registryConfig?.checks.find(check => check.id === "project-declarations")?.state, "attention");
});
test("登记重复、字段类型与路径越界拒绝，模型常量不能靠注释或重复赋值冒充", async () => {
  const root = await fixture(); const project = path.join(root, "config/project-registry.yml"), skill = path.join(root, "config/skill-end-registry.yml"), bridge = path.join(root, "scripts/echo-bridge/bridge_mcp.py");
  const original = await fs.readFile(project, "utf8");
  for (const value of ['version: 1\nprojects: [{id: dup, status: archived}, {id: dup, status: archived}]', original.replace('needs_agents: true', 'needs_agents: "true"'), original.replace('agents_file: AGENTS.md', 'agents_file: ../outside.md'), original.replace('status: active', 'status: unknown'), 'version: 1\nversion: 1\nprojects: []']) {
    await fs.writeFile(project, value); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  await fs.writeFile(project, original); const originalSkill = await fs.readFile(skill, "utf8");
  for (const value of ['version: 1\nskills: [{name: sample, ends: codex}]', 'version: 1\nskills: [{name: dup, ends: []}, {name: dup, ends: []}]', 'version: 1\nskills: [{name: sample, ends: [unknown]}]']) {
    await fs.writeFile(skill, value); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  await fs.writeFile(skill, originalSkill);
  for (const text of ['# DESKTOP_INTAKE_CREATE_DEFAULT_MODEL = "gpt-6.1-sol"\nDESKTOP_INTAKE_CREATE_DEFAULT_MODEL = "different"', 'DESKTOP_INTAKE_CREATE_DEFAULT_MODEL = "gpt-6.1-sol"\nDESKTOP_INTAKE_CREATE_DEFAULT_MODEL = "gpt-6.1-sol"']) {
    await fs.writeFile(bridge, text); assert.equal((await auditEchoMatrix(root)).registryConfig?.checks.find(check => check.id === "model-machine-values")?.state, "attention");
  }
});
test("空端文件不能跳过章节类型校验，空章节说明必须是字符串", async () => {
  const root = await fixture(); const file = path.join(root, "config/rule-sync-matrix.yml");
  const extra = (fields: string) => matrix.replace('\nfixture_contract:', '\n  - id: ACTIVE-SHAPE\n    status: active\n' + fields + '\nfixture_contract:');
  for (const fields of ['    claude: {file: "", section: 42}', '    sync_policy: claude_and_codex_required\n    codex: {agents_file: config/AGENTS.md, agents_section: "", agents_section_note: [说明]}']) {
    await fs.writeFile(file, extra(fields)); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  await fs.writeFile(file, extra('    claude: {file: "", section: ""}'));
  assert.equal((await auditEchoMatrix(root)).registryConfig?.checks.find(check => check.id === "active-rule-pointers")?.state, "passed");
  await fs.writeFile(file, extra('    sync_policy: claude_and_codex_required\n    codex: {agents_file: config/AGENTS.md, agents_section: "", agents_section_note: " "}'));
  assert.equal((await auditEchoMatrix(root)).registryConfig?.checks.find(check => check.id === "active-rule-pointers")?.state, "attention");
});
test("映射越界、凭据来源、重复字段和畸形区声明拒绝，路径别名不能绕过重复检查", async () => {
  const root = await fixture(); const file = path.join(root, "docs/obsidian-sync-map.yml");
  for (const value of [routes.replaceAll("~/Obsidian/PersonalWiki/规范/样本.md", "/outside/private.md"), routes.replace("config/CLAUDE.md", "config/.env"), routes.replace("\n    sync_sections: [current]", "\n    sync_sections: []"), routes.replace("section: 沟通原则", "section: 沟通原则\n    section: 重复")]) {
    await fs.writeFile(file, value); await assert.rejects(auditEchoMatrix(root), /未核实/);
  }
  const absolute = path.join(os.homedir(), "Obsidian/PersonalWiki/规范/样本.md");
  const alias = routes.replace("mappings:\n", `  - article: "${absolute}"\n    allowed_sync_sections: [current]\nmappings:\n`);
  await fs.writeFile(file, alias); assert.match((await auditEchoMatrix(root)).issues.join("\n"), /允许页面重复/);
});
test("接续关系按现行三问及各自恢复内容核对，旧栏目与示例声明不能冒充规范", async () => {
  const root = await fixture(); const file = path.join(root, ".agents/skills/session-state/SKILL.md");
  const check = async () => (await auditEchoMatrix(root)).relationshipChecks?.find(row => row.id === "session-state");
  assert.equal((await check())?.state, "passed");
  for (const declaration of [
    "未完成项 验证状态 Obsidian 状态 GitHub 状态",
    recoveryDeclaration.replace("授权来源及适用范围", "已有决定"),
    recoveryDeclaration.replace("当前有效材料", "已有记录"),
    recoveryDeclaration.replace("完成判据", "操作建议"),
    recoveryDeclaration.replace("真正阻塞的解除条件", "执行条件"),
    "```markdown\n" + recoveryDeclaration + "```\n",
    "<!--\n" + recoveryDeclaration + "-->\n",
  ]) {
    await fs.writeFile(file, declaration);
    assert.equal((await check())?.state, "attention", declaration);
  }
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
