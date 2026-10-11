// 原工程检查中的机制关系段；不调用派发、知识写入或共享配置。
export const workflowFiles = ["scripts/project-adapter/project-template.agents.md", "docs/codex-desktop-model-dispatch-implementation-plan.md"];
export const workflowEvaluator = String.raw`
workflow = []
def workflow_check(key, label, valid):
    workflow.append({"id": key, "state": "passed" if valid else "attention", "detail": label + ("通过" if valid else "存在关系差异")})
docs = [authoritative(data[file]) for file in ("config/CLAUDE.md", "config/AGENTS.md")]
dispatch = authoritative(data[".agents/skills/subagent-dispatch/SKILL.md"])
capture = authoritative(data[".agents/skills/obsidian-capture/SKILL.md"])
matrix_text = data["config/rule-sync-matrix.yml"]
workflow_check("delegate-responsibility", "执行闭环关系", all("执行闭环与验证责任" in doc for doc in docs) and "9.6 执行闭环与验证责任" in dispatch and bool(rule_by_id("ECHO-DELEGATE-VERIFY-001")))
workflow_check("action-necessity", "动作必要性关系", all("成本型动作" in doc and "subagent-dispatch Skill" in doc for doc in docs) and all(term in dispatch for term in ("动作必要性闸门完整版", "完整 5 问判断顺序", "默认最小足够证据", "会话态防滑坡")) and bool(rule_by_id("ECHO-ACTION-NECESSITY-001")) and all(term in precheck for term in ("bash_command_has_costly_action", "action_necessity_issue", "最小必要动作", "轻量证据", "安全底线")))
workflow_check("bounded-review", "有界审查收口关系", all("review" in doc and "Skill" in doc for doc in docs) and all(term in dispatch for term in ("返修属于同一审查批次，不重新触发独立审查", "非阻断问题只留在当次审查回执，不自动写入 Roadmap、不自动立项", "只对原阻断问题窄复核一次，随后强制收口")))
template = authoritative(data["scripts/project-adapter/project-template.agents.md"])
workflow_check("capture-retention", "知识捕获与项目模板关系", all("obsidian-capture Skill" in doc for doc in docs) and all(term in capture for term in ("触发点 A-I", "盘点四问", "Skill 缺口报告")) and "按需留存" in matrix_text and bool(rule_by_id("ECHO-SKILL-GAP-REPORT-001")) and all(term in template for term in ("按 Obsidian A-I 触发点盘点", "先列实质改动/洞察", "认知/经验性", "认知/哲科性")))
ark = [authoritative(section(file, "## 双端 ark-worker 引导（规则层）") or "").strip() for file in ("config/CLAUDE.md", "config/AGENTS.md")]
ark_terms = (f"Claude 和 Codex 顶层主会话均可调用 {tick}~/Echo/tools/ark-worker/run.sh{tick}", "批量读取／提取／初筛", '--disallowedTools "Bash"', "写入限定在本次任务显式指定的临时目录", "不得写项目文件", "业务敏感内容", "引导式默认路由，不是机械硬拦", "白名单锁定、可复算快照与证据包闭环", "常态化整包写入仍需单独授权", "不代表 Codex runtime 写入 Hook 已成为稳定机械防线")
workflow_check("dual-guidance", "双端批量引导与授权边界", bool(ark[0]) and ark[0] == ark[1] and all(term in doc for doc in docs for term in ark_terms) and bool(rule_by_id("ECHO-ARK-WORKER-GUIDANCE-001")) and all(term in matrix_text for term in ("引导式默认路由，不是机械硬拦", "白名单锁定、可复算快照与证据包闭环", "常态化整包写入仍需单独授权")))
topology_title = "### 0.1.2 主会话动态派发拓扑（模型派发专项唯一规范正文）"
topology_source = data[".agents/skills/subagent-dispatch/SKILL.md"]
topology_matches = list(re.finditer("^" + re.escape(topology_title) + r"[ \t]*$", topology_source, re.M))
topology_raw = ""
if len(topology_matches) == 1:
    match = topology_matches[0]
    end = re.search(r"^#{1,3} ", topology_source[match.end():], re.M)
    topology_raw = topology_source[match.start():match.end() + end.start() if end else len(topology_source)]
topology = authoritative(topology_raw)
pointer = "以 subagent-dispatch Skill「主会话动态派发拓扑」为唯一正文"
entries = [authoritative(section(file, title) or "") for file, title in (("config/CLAUDE.md", "## 子代理派发（细则见 subagent-dispatch Skill）"), ("config/AGENTS.md", "## Codex 子代理派发（细则见 subagent-dispatch Skill）"))]
topology_terms = ("dispatch_action: reuse | create", "target_model_effort", "owner_scope", "task_weight: <本单相对执行负载；不写死常数>", "context_budget: <本单及控制层当前可用上下文预算>", "reserved_control_slots: <实时空闲槽位中为主会话控制、守候与验收预留的容量>", "reuse_key", "batch_id: <批次标识>", "run_id: <本次运行标识>", "item_id: <单件标识>", "template_snapshot: <冻结模板快照>", "verification_contract_ref: <已有且本任务适用时原样传递，否则省略>", f"每轮先从实时空闲槽位扣除 {tick}reserved_control_slots{tick}，再以正在运行与待派单元的 {tick}task_weight{tick}、剩余 {tick}context_budget{tick} 计算可用加权容量", "parallelism = min(ready 独立单元数, 可用加权容量, 不冲突资源组数)", f"重量、上下文、真实状态、依赖或资源所有权未知时保守降并发，不让重型 PPT／OCR／PDF／图片批量吃满 {tick}reserved_control_slots{tick}。", "模板 owner", f"独立的 {tick}item_id{tick} 与 owner", "同一任务、输入、产物、工具和环境未变时，可复用仍适用的已有检查结果，不因换执行者或阶段变化重复同一检查。", "已有验证合同仅在本任务适用时原样传递；拓扑变化本身不新增验证合同或证据包。", f"{tick}verification_contract_ref{tick} 只是不透明引用：拓扑层不解释或扩大它，没有适用合同时不为填字段而新建。")
rule = rule_by_id("ECHO-DISPATCH-TOPOLOGY-001")
# 原检查对矩阵原文核对 source_of_truth；其他语义从对应条目字段取，避免其他条目冒充。
marker = "  - id: ECHO-DISPATCH-TOPOLOGY-001\n"
block_text = matrix_text.split(marker, 1)[1].split("\n  - id: ", 1)[0] if matrix_text.count(marker) == 1 else ""
matrix_terms = ('source_of_truth: ".agents/skills/subagent-dispatch/SKILL.md「主会话动态派发拓扑」"', "只规定模型、派发、复用和并发拓扑", "已有 verification_contract_ref 仅在本任务适用时原样传递", "task_weight、context_budget 与 reserved_control_slots", "先从实时空闲槽位扣除控制层预留，再按正在运行/待派单元重量计算可用加权容量", "parallelism=min(ready 独立单元数, 可用加权容量, 不冲突资源组数)")
plan = authoritative(data["docs/codex-desktop-model-dispatch-implementation-plan.md"])
plan_terms = ("## 2026-08-02 当前权威续实施计划", "本轮只施工模型、派发、复用和并发拓扑。", f"不修改或重定义 V0—V3、验证合同、信号码、证据包、批量样板验证或证据复用语义；它们只通过不透明的 {tick}verification_contract_ref{tick} 被本专项引用。", "### 历史快照状态", "下方 Task 1—6 保留为当时的实施证据和问题来源，**不得原样执行**。", "## 历史实施快照（Task 1—6）", f"V0—V3、验证合同、信号码、证据包、批量样板验证和证据复用均冻结在验证治理专项；本计划只传递 {tick}verification_contract_ref{tick}，不复制或修改其语义。")
# 拓扑字段含派单模板代码块，按原工程检查在唯一章节中核对，不能用别的章节补缺。
workflow_check("dispatch-topology", "派发拓扑与冻结验证接口", bool(topology) and all(pointer in entry for entry in entries) and bool(rule) and all(term in topology_raw for term in topology_terms) and all(term in block_text for term in matrix_terms) and all(term in plan for term in plan_terms))
issues.extend(check["detail"] for check in workflow if check["state"] == "attention")
`;
