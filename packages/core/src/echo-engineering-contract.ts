// 对应原 check-rule-sync.sh 的角色来源、Hook 注册及可执行状态检查，只处理冻结字节。
export const engineeringRoles = ["worker", "reviewer", "adversarial", "writer", "strategist", "challenger", "synthesizer", "censor"];
export const engineeringExecutables = ["pretool-git-push-sanitize.sh", "stop-rule-sync-check.sh", "check-rule-sync.sh"].map(name => `scripts/codex/${name}`);
export const engineeringFiles = [...engineeringRoles.map(name => `.codex/agent-prompts/echo-${name}.md`), ".codex/hooks.json", "scripts/shared/precheck-self-claim.sh", ...engineeringExecutables];
export const engineeringEvaluator = String.raw`
tick = chr(96)
def authoritative(text):
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    result, fence, length = [], None, 0
    for line in text.splitlines():
        if fence:
            if re.match(r" {0,3}" + re.escape(fence) + "{" + str(length) + r",}[ \t]*$", line): fence = None
        else:
            opening = re.match(r" {0,3}(" + tick + r"{3,}|~{3,})(.*)$", line)
            if opening and (opening[1][0] != tick or tick not in opening[2]): fence, length = opening[1][0], len(opening[1])
            else: result.append(line)
    return "\n".join(result)
def unique_json(pairs):
    result = {}
    for key, value in pairs:
        if key in result: raise ValueError("工程注册字段重复")
        result[key] = value
    return result
hooks = json.loads(data[".codex/hooks.json"], object_pairs_hook=unique_json)
if not isinstance(hooks, dict) or not isinstance(hooks.get("hooks"), dict): raise ValueError("工程注册结构无效")
def registered(event):
    rows = hooks["hooks"].get(event, [])
    if not isinstance(rows, list) or len(rows) > 128: raise ValueError("工程注册事件无效")
    result = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("matcher", ""), str) or not isinstance(row.get("hooks"), list) or len(row["hooks"]) > 128: raise ValueError("工程注册条目无效")
        for hook in row["hooks"]:
            if not isinstance(hook, dict) or hook.get("type") != "command" or not isinstance(hook.get("command"), str) or not isinstance(hook.get("statusMessage", ""), str): raise ValueError("工程注册命令无效")
            result.append((row.get("matcher", ""), hook["command"], hook.get("statusMessage", "")))
    return result
engineering = []
def engineering_check(key, label, notes):
    engineering.append({"id": key, "state": "attention" if notes else "passed", "detail": label + ("：" + "、".join(notes) if notes else "通过")})
engineering_check("role-sources", "八个角色来源", ["角色正文为空"] if any(not data[".codex/agent-prompts/echo-" + name + ".md"].strip() for name in ("worker", "reviewer", "adversarial", "writer", "strategist", "challenger", "synthesizer", "censor")) else [])
pretool = registered("PreToolUse")
matchers = [matcher for matcher, command, _ in pretool if "precheck-self-claim.sh" in command]
missing = [tool for tool in ("Bash", "apply_patch", "ApplyPatch", "spawn_agent", "multi_agent_v1.spawn_agent") if not any(re.fullmatch(matcher, tool) for matcher in matchers)]
engineering_check("pretool-coverage", "工具检查注册覆盖", missing)
stop = [(command, status) for _, command, status in registered("Stop")]
expected = {
    "stop-rule-sync-check.sh": "bash $HOME/Echo/scripts/codex/stop-audit-only.sh bash $HOME/Echo/scripts/shared/stop-rule-sync-check.sh",
    "stop-closeout-check.sh": "bash $HOME/Echo/scripts/codex/stop-audit-only.sh $HOME/Echo/scripts/shared/stop-closeout-check.sh",
    "stop-source-verify.sh": "bash $HOME/Echo/scripts/codex/stop-audit-only.sh $HOME/Echo/scripts/shared/stop-source-verify.sh",
    "stop-language-drift-check.sh": "bash $HOME/Echo/scripts/codex/stop-audit-only.sh bash $HOME/Echo/scripts/shared/stop-language-drift-check.sh",
}
notes = []
runtime = [(command, status) for command, status in stop if "codex-mechanism-guard.py" in command]
token = [(command, status) for command, status in stop if command == '"$HOME/Echo/scripts/codex/stop-token-tracker-status.py"']
if len(runtime) > 1 or len(stop) != 4 + bool(runtime) + bool(token): notes.append("Stop 注册数量不符")
if len(token) != 1 or token[0][1] != "Echo: safely reporting Token Tracker Stop status": notes.append("用量受控入口不匹配")
if any("codex-statusline.py" in command for command, _ in stop): notes.append("用量状态栏直接接入 Stop")
if runtime and (runtime[0][0] != "bash $HOME/Echo/scripts/codex/stop-audit-only.sh /usr/bin/python3 $HOME/Echo/scripts/codex/codex-mechanism-guard.py hook --repo $HOME/Echo --state-root $HOME/Echo/.tmp/codex-mechanism-state" or "audit-only" not in runtime[0][1].lower()): notes.append("可选运行检查入口不匹配")
for name, command in expected.items():
    matches = [(value, status) for value, status in stop if name in value]
    if len(matches) != 1 or matches[0][0] != command or "audit-only" not in matches[0][1].lower(): notes.append(name + " 审计接线不匹配")
engineering_check("stop-registration", "来源 Stop 审计注册", notes)
def rule_by_id(key):
    return next((rule for rule in rules if rule["id"] == key), {})
def registered_paths(rule, key):
    codex = rule.get("codex", {})
    if not isinstance(codex, dict): raise ValueError("工程矩阵端字段无效")
    paths = codex.get(key, [])
    if not isinstance(paths, list) or len(paths) > 128 or any(not isinstance(value, str) or not value or len(value) > 1024 for value in paths): raise ValueError("工程矩阵路径列表无效")
    return paths
worker = authoritative(data[".codex/agent-prompts/echo-worker.md"])
terms = ("Sol 当前 ID 见 subagent-dispatch Skill「当前 Sol 型号」", "reasoning_effort", "fork_turns=none", f"未传 {tick}model{tick}", "目标二元组（model, effort）", "都和父线程真实二元组相同", f"Luna、固定模型 {tick}echo_*{tick} 角色", "独立桌面任务", "你不能切换模型", "不再派发子智能体", "派发判定：执行末端按上级派单亲自执行，禁止再派")
model_rule = rule_by_id("ECHO-MODEL-001")
notes = []
if ".codex/agent-prompts/echo-worker.md" not in registered_paths(model_rule, "prompt_templates"): notes.append("矩阵未登记执行角色")
if any(term not in worker for term in terms): notes.append("执行角色缺少模型或执行末端约定")
if any(term in worker for term in (f"任务内 {tick}spawn_agent{tick} v2 只做同模型的上下文隔离与并行", "需要指定 Luna／Terra／Sol 时，应由父线程改走独立桌面后台任务")): notes.append("执行角色保留旧模型约定")
engineering_check("worker-contract", "执行角色与矩阵关系", notes)
agents = authoritative(section("config/AGENTS.md", "## Hook 分流协议（Codex 侧）") or "")
audit_rule = rule_by_id("ECHO-CODEX-STOP-AUDIT-001")
target = authoritative("\n".join(str(audit_rule.get(field, "")) for field in ("canonical_summary", "coverage_gap", "contract")))
notes = []
if any(term not in agents for term in ('stdout 只能返回 ' + tick + '{"continue": true}' + tick, "Claude 端继续使用共享 Stop hook 原有阻断／提醒语义，不受该兼容层影响", "必须真机完成一次「任务结束后再续发」且确认会话不再出现非法消息 ID，才允许撤销 audit-only", f"Codex Desktop {tick}0.144.2{tick} 存在 Stop hook 提示被保存为裸 UUID、续发时污染 {tick}input[].id{tick} 的兼容性故障")): notes.append("规则缺少来源审计契约")
if re.search(r"未完成真机续发.{0,12}允许撤销\s*audit-only", agents): notes.append("规则含相反恢复授权")
audit_scripts = registered_paths(audit_rule, "scripts")
if audit_rule.get("sync_policy") != "codex_primary" or "scripts/codex/stop-audit-only.sh" not in audit_scripts or any(term not in target for term in ("Claude 端不降级", "恢复前必须通过真机结束后续发门禁")): notes.append("矩阵缺少审计关系")
if re.search(r"Claude\s*端(?:同步)?降级为\s*audit-only", target): notes.append("矩阵含相反降级关系")
engineering_check("audit-only-contract", "来源审计规则与矩阵关系", notes)
precheck = data["scripts/shared/precheck-self-claim.sh"]
terms = ("Bash", "write_text", "apply_patch", "ApplyPatch", "spawn_agent", "multi_agent_v1.spawn_agent", "执行类自检", "bash_command_has_execution_responsibility", "agent_thread_limit", "approx_changed_lines", "tool_input.model", "get_codex_subagent_evidence", "has_successful_spawn_after_last_user", "user_forbids_initial_dispatch", "assistant_chose_dispatch", "bash_command_is_mandatory_skill_read", "bash_command_is_deterministic_single_command", "--no-index")
engineering_check("precheck-identifiers", "来源检查实现标识", ["缺少已核对标识"] if any(term not in precheck for term in terms) else [])
engineering_check("source-executables", "三个必要脚本执行标记", [name for name, executable in request["executables"].items() if not executable])
issues.extend(check["detail"] for check in engineering if check["state"] == "attention")
`;
