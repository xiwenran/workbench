// 原工程检查的四组声明断言，仅处理固定来源字节，不执行检查或读取密钥。
export const policyFiles = [".echo/mailbox/TASK_TEMPLATE.md", "scripts/shared/stop-rule-sync-check.sh"];
export const policyCheckIds = ["model-manual-authorization", "rule-wording", "shared-worktree", "capture-key-boundary"] as const;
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
issues.extend(check["detail"] for check in policy if check["state"] == "attention")
`;
