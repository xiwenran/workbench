// 原工程来源声明断言，仅处理固定来源字节，不执行检查或读取密钥。
export const policyFiles = [".echo/mailbox/TASK_TEMPLATE.md", "scripts/shared/stop-rule-sync-check.sh"];
export const policyCheckIds = ["model-manual-authorization", "rule-wording", "shared-worktree", "capture-key-boundary", "shared-core-declaration", "roundtable-model-matrix", "roundtable-execution-declaration", "dispatch-scope-contract", "execution-endpoint-contract", "model-routing-contract", "review-routing-contract", "dispatch-reference-contract"] as const;
export const policyEvaluator = String.raw`
policy = []
def policy_check(key, label, notes):
    policy.append({"id": key, "state": "attention" if notes else "passed", "detail": label + ("：" + "、".join(dict.fromkeys(notes)) if notes else "通过")})
notes = []
dispatch_sections = [section(".agents/skills/subagent-dispatch/SKILL.md", title) for title in ("### 0.1 Codex 桌面端两通道选择", "## 4. 后台任务的并行派发", "### 11.1 三档强度判断")]
if any(body is None for body in dispatch_sections): notes.append("模型派发章节缺失或重复")
dispatch_policy = authoritative("\n".join(body or "" for body in dispatch_sections))
if any(term not in dispatch_policy for term in ("人工合同门禁", "Hook 不能从派单正文证明授权")): notes.append("高等级模型的人工授权边界缺失")
if "不自行判断模型能力不足或升级" not in dispatch_policy: notes.append("执行端自行升级边界缺失")
task_template = authoritative(data[".echo/mailbox/TASK_TEMPLATE.md"])
for field, terms in (("目标档位：", ("不指定", "例如 Terra／medium")), ("model:", ("不指定", "例如 gpt-5.6-terra")), ("reasoning_effort:", ("不指定", "例如 medium"))):
    lines = [line for line in task_template.splitlines() if line.lstrip().startswith("- " + field)]
    if len(lines) != 1 or any(term not in lines[0] for term in terms): notes.append("任务模板档位字段缺失、重复或语义不符")
if any(term not in task_template for term in ("允许的目标二元组", "Luna／low", "Terra／medium／high／xhigh", "Sol／medium", "Sol／high+ 须注明真实用户授权例外", "不能替代上述三个必填字段")): notes.append("任务模板模型选择或高等级授权边界缺失")
policy_check("model-manual-authorization", "模型人工授权声明", notes)
notes = []
hard = rf'({tick}?decision\s*:\s*"?block"?{tick}?|硬拦|安全红线|{tick}?continue\s*[:=]\s*false{tick}?)'
for file in ("config/AGENTS.md", "config/CLAUDE.md", "config/rule-sync-matrix.yml", ".agents/skills/roundtable/SKILL.md", "scripts/shared/precheck-self-claim.sh"):
    text = data[file]
    if file != ".agents/skills/roundtable/SKILL.md" and not re.search(hard, text): notes.append(file + " 缺少安全阻断声明")
    if file == "scripts/shared/precheck-self-claim.sh" and "软提醒" not in text: notes.append("原检查缺少软提醒声明")
    if any(re.search(pattern, text) for pattern in ("暂不启用硬阻断", "不声称运行态硬阻断", "不阻断；缺自检", "必须先在回复中写一行")): notes.append(file + " 含原工程检查排除的机制口径")
policy_check("rule-wording", "规则机制措辞", notes)
notes = []
if not rule_by_id("ECHO-GIT-003") or any(term not in data["config/CLAUDE.md"] for term in ("未提交改动", "git diff --cached --name-only")): notes.append("共享工作区改动归属声明缺失")
policy_check("shared-worktree", "共享工作区改动归属", notes)
notes = []
for file in ("config/AGENTS.md", "config/CLAUDE.md", "config/rule-sync-matrix.yml", "scripts/shared/stop-rule-sync-check.sh"):
    if any(term not in data[file] for term in ("~/.config/anthropic-key", "post-commit", "不能", "会话内 Obsidian 主路径")): notes.append(file + " 缺少知识写入主路径与提交后补写边界")
policy_check("capture-key-boundary", "知识写入与提交后补写边界", notes)
notes = []
for file in ("config/CLAUDE.md", "config/AGENTS.md"):
    text = authoritative(data[file])
    headings = list(re.finditer(r"(?m)^#{1,6}\s", text))
    header = text[:headings[1].start()] if len(headings) >= 2 else text
    if "rule-sync-matrix.yml" not in header or not re.search(r"逐字(?:共用|一致)", header): notes.append(file + "：头部缺少逐字共用与同步矩阵声明")
    if re.search(r"(?:不|无需|并非|不必|取消).{0,8}逐字(?:共用|一致)|(?:不采用|不使用|无需|取消).{0,30}rule-sync-matrix\.yml", header): notes.append(file + "：头部含反向同步声明")
policy_check("shared-core-declaration", "双端通用核来源声明", notes)
notes = []
if not rule_by_id("ECHO-ROUNDTABLE-001"): notes.append("config/rule-sync-matrix.yml：缺少圆桌同步条目 ECHO-ROUNDTABLE-001")
if rule_by_id("ECHO-MODEL-001").get("title") != "Codex 子代理模型策略": notes.append("config/rule-sync-matrix.yml：模型策略条目 ECHO-MODEL-001 标题缺失或不一致")
policy_check("roundtable-model-matrix", "圆桌与模型策略矩阵声明", notes)
notes = []
roundtable_file = ".agents/skills/roundtable/SKILL.md"
roundtable_sections = (
    ("### Codex 执行方式", ("不得由主会话补位", "本轮未完成真实 roundtable")),
    ("## 容错处理", ("不允许主会话内联代演", "不得由主会话补写综合结论", "不得由主会话补写御史意见")),
    ("## 与其他 Skill 的边界", ("触发分两层", "重要方向存在分歧", "需要多角度判断", "用户明确要求圆桌", "明确确认圆桌建议", "实际派发子代理", "不能用主会话自写的多视角分析冒充圆桌", "本轮未完成真实 roundtable")),
)
for title, terms in roundtable_sections:
    body = section(roundtable_file, title, strict=True)
    if body is None: notes.append(roundtable_file + "：" + title + " 缺失或重复")
    else:
        for term in terms:
            if term not in body: notes.append(roundtable_file + "：" + title + " 缺少「" + term + "」")
reverse_patterns = (
    r"(?<!不得由)(?<!不能由)(?<!不允许)(?<!禁止)主会话[^；。\n]{0,12}(?:直接|补|代|模拟)[^；。\n]{0,20}(?:综合|呈报|御史|圆桌)",
    r"(?<!不得由)(?<!不能由)(?<!不允许)(?<!禁止)主会话[^；。\n]{0,12}补位[^；。\n]{0,20}(?:综合|呈报|御史|圆桌)",
    r"(?<!不得由)(?<!不能由)(?<!不允许)(?<!禁止)主会话[^；。\n]{0,12}(?:整理|临时建议|补齐|兜底|收口|代写)[^；。\n]{0,30}(?:综合|呈报|御史|圆桌|建议|结论)",
    r"跳过御史审查.{0,30}主会话", r"本轮降级为主会话模拟圆桌",
    r"(?<!不)(?:可以|允许|无需|取消|省略)[^；。\n]{0,20}(?:不允许主会话内联代演|不得由主会话补写|不得由主会话补位|不能用主会话自写)",
    r"(?:不必|无需|不用|不需要).{0,8}实际派发子代理",
    r"日常任务\*\*不要自动触发\*\*",
)
for file in (roundtable_file, "config/CLAUDE.md", "config/AGENTS.md", "config/rule-sync-matrix.yml"):
    # 矩阵使用已解析值，不让 YAML 注释冒充来源声明。
    text = json.dumps(matrix, ensure_ascii=False, indent=2) if file.endswith(".yml") else authoritative(data[file])
    for line in text.splitlines():
        # 排除明确禁止措辞时只排除该次匹配，同行后面的反向声明仍须核对。
        match = next((found for pattern in reverse_patterns if (found := re.search(pattern, line))), None)
        if match: notes.append(file + "：含反向圆桌执行声明「" + match.group(0)[:96] + "」")
policy_check("roundtable-execution-declaration", "圆桌真实执行来源声明", notes)
# 原工程的范围／末端关系，只核对固定来源，不改变执行权限。
entry_file = "config/AGENTS.md"
skill_file = ".agents/skills/subagent-dispatch/SKILL.md"
plan_file = "docs/codex-desktop-model-dispatch-implementation-plan.md"
entry = section(entry_file, "## Codex 子代理派发（细则见 subagent-dispatch Skill）", strict=True)
dispatch_body = section(skill_file, "### 0.1 Codex 桌面端两通道选择", strict=True)
root_body = section(skill_file, "### 0.1.1 控制层接单根与普通执行末端的区分（规则 D 唯一规范正文）", strict=True)
scope_reverse = (
    r"运行时工具权限[^。\n]*(?:(?<!不)可|允许)[^。\n]*扩大[^。\n]*(?:白名单|业务范围)",
    r"(?:任务回复|工具审批通过)[^。\n]*(?:(?<!不)可|允许)[^。\n]*(?:替代|代替)[^。\n]*(?:实际改动文件清单|实际 diff|该证据)",
)
endpoint_reverse = (
    r"Codex[^。\n]*(?:显式授权|上级[^。\n]*授权)[^。\n]*(?:(?<!不)可|允许)[^。\n]*(?:再次派发|再派|创建任务)",
    r"独立桌面任务(?:由|依赖)[^。\n]*max_depth=1[^。\n]*(?:提供|作为|构成|保证|保障)[^。\n]*(?:机械阻断|机械防线|结构性封顶|硬拦)",
)
def relation_notes(label, body, terms, patterns):
    if body is None: return [label + "：权威章节缺失或重复"]
    body = authoritative(body)
    result = [label + "：缺少「" + term + "」" for term in terms if term not in body]
    if any(re.search(pattern, body) for pattern in patterns): result.append(label + "：含相反授权关系")
    return result
def matrix_contract(key, field):
    value = rule_by_id(key).get(field)
    return value if isinstance(value, str) and value.strip() else None
notes = relation_notes("AGENTS 派发入口", entry, ("派单白名单", "运行时工具权限或审批不等于业务授权", "回报实际改动"), scope_reverse)
notes += relation_notes("Skill 派发正文", dispatch_body, ("独立桌面任务只能修改主会话派单白名单内文件", "运行时工具权限或审批不等于业务授权", "取得实际改动文件清单并逐项与派单白名单对账", "任务回复、工具审批通过不能替代该证据"), scope_reverse)
notes += relation_notes("ECHO-MODEL-001.canonical_summary", matrix_contract("ECHO-MODEL-001", "canonical_summary"), ("派单白名单", "运行时工具权限或审批不等于业务授权", "实际改动", "逐项对账"), scope_reverse)
# 当前设计的正文只作为反向关系核对；其历史快照不进入检查。
plan_current = section(plan_file, "## 2026-08-02 当前权威续实施计划", strict=True)
notes += relation_notes("当前派发设计", plan_current, (), scope_reverse)
policy_check("dispatch-scope-contract", "派单范围与实际证据关系", notes)
notes = relation_notes("AGENTS 派发入口", entry, ("执行末端禁止再次派发",), endpoint_reverse)
notes += relation_notes("Skill 派发正文", dispatch_body, ("都是执行末端", "禁止再次派发", "max_depth=1", "独立桌面任务依赖规则层约束与主会话验收"), endpoint_reverse)
for field in ("canonical_summary", "contract"):
    notes += relation_notes("ECHO-SUBAGENT-NO-NESTED-DISPATCH-001." + field, matrix_contract("ECHO-SUBAGENT-NO-NESTED-DISPATCH-001", field), ("Codex 无再派例外", "任务内 max_depth=1", "独立桌面任务依赖规则层约束与主会话验收"), endpoint_reverse)
# 接单根三要件属于当前受控窄口，不能套用普通执行末端的禁再派模式。
notes += relation_notes("控制层接单根", root_body, ("显式角色登记", "Desktop 结构证据", "业务合同", "必须同时满足", "无 parent edge", "禁止再次派发或创建任务"), ())
notes += relation_notes("当前派发设计", plan_current, (), endpoint_reverse)
policy_check("execution-endpoint-contract", "普通执行末端与控制层窄口关系", notes)
# 当前路由的来源关系；不迁移旧常驻创建口径，不重复机器模型 ID 检查。
def routing_text(body):
    return None if body is None else re.sub(r"\s*/\s*", "／", authoritative(body))
model_reverse = (
    r"默认[^。\n]{0,20}Sol／high",
    r"(?:未知|不同|不匹配)[^。\n]*(?:允许|可以)[^。\n]*静默继承",
    r"Hook[^。\n]*(?:可以|允许|(?<!不)能够)[^。\n]*派单[^。\n]*证明[^。\n]*授权",
    r"派单[^。\n]*自称[^。\n]*(?:即可|可以|允许)[^。\n]*Hook[^。\n]*证明[^。\n]*授权",
    r"高风险[^。\n]*(?:可以|允许)[^。\n]*自动(?:升级|升档)",
)
model = routing_text(matrix_contract("ECHO-MODEL-001", "canonical_summary"))
check = routing_text(matrix_contract("ECHO-MODEL-CHECK-001", "canonical_summary"))
tier = routing_text(matrix_contract("ECHO-MODEL-TIER-001", "canonical_summary"))
notes = relation_notes("ECHO-MODEL-001.canonical_summary", model, ("Sol／medium", "独立桌面任务只在用户明确要求", "不静默换模型"), model_reverse)
notes += relation_notes("ECHO-MODEL-CHECK-001.canonical_summary", check, ("当前子任务", "目标二元组", "缺 effort", "非法 fork_turns", "阻断", "完全相同且通道支持才可继承", "不能静默继承"), model_reverse)
notes += relation_notes("ECHO-MODEL-TIER-001.canonical_summary", tier, ("Sol／medium", "Sol／high", "仅用户明确指定或另批重大风险授权", "主会话人工合同门禁", "Hook 无法从派单正文证明用户授权", "不得把 Hook 列为已能验证授权来源的机械防线", "不因风险自动升级"), model_reverse)
notes += relation_notes("Skill 当前派发", routing_text(dispatch_body), ("目标二元组", "完全相同且通道支持", "不能静默继承", "只在用户明确要求创建新任务或独立执行时"), model_reverse)
strength = section(skill_file, "### 11.1 三档强度判断", strict=True)
notes += relation_notes("Skill 当前分工", routing_text(strength), ("Sol／medium", "Sol／high 及以上", "仅用户明确指定或另批重大风险授权", "不作为默认路由", "不因风险自动升级"), model_reverse)
policy_check("model-routing-contract", "当前模型路由与例外授权关系", notes)
review_file = ".agents/skills/review/SKILL.md"
review_body = routing_text(section(review_file, "### 步骤五：Level 3 独立子代理冷眼审查", strict=True))
review_matrix = routing_text(matrix_contract("ECHO-REVIEW-001", "canonical_summary"))
review_reverse = (
    r"默认[^。\n]{0,20}Sol／high",
    r"普通[^。\n]*(?:文件|改动)[^。\n]*(?<!不)自动触发",
    r"(?:错误档位|错档)[^。\n]*(?:可以|允许)[^。\n]*(?:冒充|作为)[^。\n]*(?:Level 3|审查结果)",
)
notes = relation_notes("ECHO-REVIEW-001.canonical_summary", review_matrix, ("用户明确要求", "不可逆数据损失", "权限／安全边界", "不自动触发", "审查证据默认 Terra／high"), review_reverse)
notes += relation_notes("Review 当前 Level 3", review_body, ("用户明确要求", "不可逆数据损失", "不自动触发", "默认路由为 Terra／high", "精确档位 fail-closed", "必须停止并如实报告", "不得用错误档位结果冒充", "Sol／high 及以上仅用户明确指定或另批重大风险授权后可用"), review_reverse)
review_rule = rule_by_id("ECHO-REVIEW-COLD-EYE-001")
if review_file not in registered_paths(review_rule, "skills"): notes.append("ECHO-REVIEW-COLD-EYE-001.codex.skills：缺少准确 Review 指针")
policy_check("review-routing-contract", "独立审查触发与当前默认路由关系", notes)
# 只解释明确的引用语句；用户话语与一般中文引号不充当章节指针。
headings = re.findall(r"(?m)^#{2,4}[ \t]+(.+?)[ \t]*$", authoritative(data[skill_file]))
def reference_targets(pointer):
    exact = [heading for heading in headings if heading == pointer]
    if exact: return exact
    number_pattern = r"^(\d+(?:\.\d+)*)(?:\.)?[ \t]+(.+)$"
    requested = re.match(number_pattern, pointer)
    name = requested[2] if requested else pointer
    precise, numbered, aliases = [], [], []
    for heading in headings:
        found = re.match(number_pattern, heading)
        if requested and (not found or found[1] != requested[1]): continue
        body = found[2] if found else heading
        # 主名只允许完整相同或接一个括号副标题；别名只认冒号右侧完整名。
        if body == name or re.fullmatch(re.escape(name) + r"[ \t]*[（(][^（）()]*[）)]", body):
            precise.append(heading)
            if found: numbered.append(heading)
        elif not requested and re.search(r"[：:]", body) and re.split(r"[：:]", body)[-1].strip() == name:
            aliases.append(heading)
    # 短名引用编号主章／小节；复合父章和未编号模板标题不冒充它。
    return numbered or precise or aliases
notes = []
for file, title in (("config/CLAUDE.md", "## 子代理派发（细则见 subagent-dispatch Skill）"), (entry_file, "## Codex 子代理派发（细则见 subagent-dispatch Skill）")):
    body = section(file, title, strict=True)
    if body is None:
        notes.append(file + "：派发入口缺失或重复")
        continue
    refs = re.findall(r"(?:subagent-dispatch[ \t]+Skill|同[ \t]+Skill|详?见)[^。；\n「]{0,40}((?:「[^」]+」[、 \t]*)+)", authoritative(body))
    pointers = list(dict.fromkeys(pointer for group in refs for pointer in re.findall(r"「([^」]+)」", group)))
    if not pointers: notes.append(file + "：缺少具体节名指针")
    for pointer in pointers:
        matches = reference_targets(pointer)
        if len(matches) != 1: notes.append(file + "：指针「" + pointer + "」目标缺失或不唯一")
format_body = section(skill_file, "## 1. 派单格式（Codex 三段式／Claude 两段式）", strict=True)
notes += relation_notes("共同派单正文", format_body, ("需求关键语义", "验收", "简体中文"), ())
evidence_body = section(skill_file, "### 9.6 执行闭环与验证责任", strict=True)
notes += relation_notes("执行识别能力声明", evidence_body, ("固定命令的实际识别范围", "没有通用脚本或转换命令的副作用证明能力", "源码与注册不能替代当前环境真实触发证据"), (
    r"(?:任意|通用)脚本[^。\n]*(?:均可|可以|能够)[^。\n]*证明[^。\n]*(?:无副作用|副作用)",
    r"(?:源码|注册)[^。\n]*(?:即可|可以|能够)[^。\n]*(?:替代|代替)[^。\n]*真实触发",
))
policy_check("dispatch-reference-contract", "派发章节引用与执行能力边界", notes)
issues.extend(check["detail"] for check in policy if check["state"] == "attention")
`;
