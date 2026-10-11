// 只读登记声明与模型常量，不依据登记路径访问其他项目、技能目录或共享配置。
export const registryFiles = ["config/project-registry.yml", "config/skill-end-registry.yml", "scripts/echo-bridge/bridge_mcp.py", "scripts/echo-bridge/mcp_selftest.py"];
export const registryEvaluator = String.raw`
import ast
registry_checks = []
def registry_check(key, label, notes):
    registry_checks.append({"id": key, "state": "attention" if notes else "passed", "detail": label + ("：" + "、".join(notes) if notes else "通过")})
def registry_yaml(file, field):
    text = data[file]
    if any(isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken)) for token in yaml.scan(text)): raise ValueError("登记引用展开不支持")
    value = yaml.load(text, Loader=UniqueLoader)
    if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1 or not isinstance(value.get(field), list) or len(value[field]) > 512: raise ValueError("登记结构无效")
    return value[field]
def ordinary_relative(value):
    return isinstance(value, str) and bool(value) and len(value) <= 1024 and not value.startswith(("/", "~")) and "\\" not in value and not re.search(r"[\x00-\x1f]", value) and posixpath.normpath(value) == value and all(part not in (".", "..") and not re.search(r"^(\.git|\.ssh|\.env.*)$|credentials|secrets|\.(key|pem)$", part, re.I) for part in value.split("/"))
projects = registry_yaml("config/project-registry.yml", "projects")
seen, active, project_notes = set(), 0, []
for row in projects:
    if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", row["id"]): raise ValueError("项目登记标识无效")
    if row["id"] in seen: raise ValueError("项目登记标识重复")
    seen.add(row["id"])
    status = row.get("status", "active")
    if status not in ("active", "archived", "obsidian-only", "external-skill"): raise ValueError("项目登记状态无效")
    for field in ("needs_claude", "needs_agents"):
        if field in row and type(row[field]) is not bool: raise ValueError("项目规则声明类型无效")
    if status != "active": continue
    active += 1
    directory = row.get("path")
    if not isinstance(directory, str) or len(directory) > 1024 or not directory.startswith(("/", "~/")) or "\\" in directory or re.search(r"[\x00-\x1f]", directory) or any(part in (".", "..") for part in directory.split("/")): raise ValueError("项目路径声明无效")
    for required, field in (("needs_claude", "claude_file"), ("needs_agents", "agents_file")):
        value = row.get(field)
        if value is not None and not ordinary_relative(value): raise ValueError("项目规则文件声明无效")
        if row.get(required) and not value: project_notes.append("在役项目缺少所需规则文件声明")
registry_check("project-declarations", "项目规则文件声明", list(dict.fromkeys(project_notes)))
skills = registry_yaml("config/skill-end-registry.yml", "skills")
seen, codex_skills = set(), 0
for row in skills:
    if not isinstance(row, dict) or not isinstance(row.get("name"), str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", row["name"]): raise ValueError("技能登记名称无效")
    if row["name"] in seen: raise ValueError("技能登记名称重复")
    seen.add(row["name"])
    ends = row.get("ends")
    if not isinstance(ends, list) or any(not isinstance(end, str) or end not in ("claude", "codex", "grok") for end in ends) or len(set(ends)) != len(ends): raise ValueError("技能端归属无效")
    codex_skills += "codex" in ends
registry_check("skill-end-declarations", "技能端归属声明", [])
model_matches = re.findall("Sol 当前模型 ID：" + tick + r"([^" + tick + r"]+)" + tick + "；默认 effort：" + tick + r"([^" + tick + r"]+)" + tick, authoritative(data[".agents/skills/subagent-dispatch/SKILL.md"]))
model, effort = (model_matches[0] if len(model_matches) == 1 else (None, None))
model_notes = []
if model is None or not re.fullmatch(r"gpt-\d+(?:\.\d+)?-sol", model) or effort != "medium": model_notes.append("当前执行模型或默认等级不符")
else:
    if ('"Sol": "' + model + '"') not in precheck: model_notes.append("派发检查模型常量不一致")
    for file, key in (("scripts/echo-bridge/bridge_mcp.py", "DESKTOP_INTAKE_CREATE_DEFAULT_MODEL"), ("scripts/echo-bridge/mcp_selftest.py", "DESKTOP_INTAKE_MODEL")):
        assignments = [node for node in ast.parse(data[file]).body if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == key for target in node.targets)]
        if len(assignments) != 1 or not isinstance(assignments[0].value, ast.Constant) or assignments[0].value.value != model: model_notes.append("桥接默认模型声明不一致")
registry_check("model-machine-values", "当前模型与来源机器常量", list(dict.fromkeys(model_notes)))
reference_notes, active_rules, checked_pointers, unverified_references, missing_pointers = [], 0, 0, 0, 0
for rule in rules:
    if rule.get("status") != "active": continue
    active_rules += 1
    for end in ("claude", "codex"):
        if end in rule and not isinstance(rule[end], dict): raise ValueError("矩阵端登记无效")
    claude, codex = rule.get("claude", {}), rule.get("codex", {})
    for record, field in ((claude, "section"), (codex, "agents_section"), (codex, "agents_section_note")):
        if record.get(field) is not None and not isinstance(record[field], str): raise ValueError("矩阵章节或说明字段无效")
    pointers = [(claude.get("file"), claude.get("section"))]
    if rule.get("sync_policy") == "claude_and_codex_required":
        if not codex.get("agents_file"): reference_notes.append("双端规则缺少 Codex 文件声明")
        if codex.get("agents_section") == "" and not (codex.get("agents_section_note") or "").strip(): reference_notes.append("空章节缺少说明")
        pointers.append((codex.get("agents_file"), codex.get("agents_section")))
    for file, title in pointers:
        if file is None or file == "": continue
        if not ordinary_relative(file) or title is not None and not isinstance(title, str): raise ValueError("矩阵规则位置声明无效")
        if file not in data: unverified_references += 1; continue
        checked_pointers += 1
        if title and title not in authoritative(data[file]): missing_pointers += 1
    for field in ("prompt_templates", "cli_agents", "scripts", "skills", "hooks"):
        for value in registered_paths(rule, field):
            if re.search(r"[\x00-\x1f]", value): raise ValueError("矩阵路径声明包含控制字符")
            file = value.split("#", 1)[0]
            if not file: raise ValueError("矩阵路径声明为空")
            if file not in data: unverified_references += 1
if missing_pointers: reference_notes.append(str(missing_pointers) + " 个旧章节声明未在固定来源中定位")
registry_check("active-rule-pointers", "在役矩阵规则位置", list(dict.fromkeys(reference_notes)))
issues.extend(check["detail"] for check in registry_checks if check["state"] == "attention")
registry = {"projects": len(projects), "activeProjects": active, "skills": len(skills), "codexSkills": codex_skills, "model": model, "effort": effort, "activeRules": active_rules, "checkedPointers": checked_pointers, "missingPointers": missing_pointers, "unverifiedReferences": unverified_references, "targetVerification": "not_checked", "checks": registry_checks}
`;
