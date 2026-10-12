// 原工程来源声明断言，仅处理固定来源字节，不执行检查或读取密钥。
export const policyFiles = [".echo/mailbox/TASK_TEMPLATE.md", "scripts/shared/stop-rule-sync-check.sh"];
export const policyCheckIds = ["model-manual-authorization", "rule-wording", "shared-worktree", "capture-key-boundary", "shared-core-declaration", "roundtable-model-matrix", "roundtable-execution-declaration"] as const;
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
issues.extend(check["detail"] for check in policy if check["state"] == "attention")
`;
