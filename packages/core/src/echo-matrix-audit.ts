import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { engineeringFiles, engineeringExecutables, engineeringEvaluator } from "./echo-engineering-contract.js";
import { workflowFiles, workflowEvaluator } from "./echo-workflow-contract.js";
import { registryFiles, registryEvaluator } from "./echo-registry-contract.js";
import { policyFiles, policyEvaluator, policyCheckIds } from "./echo-policy-contract.js";

export interface EchoMatrixAudit {
  targetCheck?: import("./echo-knowledge-target-check.js").EchoKnowledgeTargetCheck;
  state: "passed" | "attention";
  checkedRules: number;
  issues: string[];
  sources: { path: string; sha256: string }[];
  coverage: "matrix-validation" | "matrix-and-mechanism-links" | "matrix-mechanisms-and-route-config" | "matrix-routes-and-engineering-registration" | "matrix-routes-engineering-and-workflow" | "matrix-routes-workflow-and-registries" | "matrix-routes-registries-and-policy";
  policyChecks?: { id: string; state: "passed" | "attention"; detail: string }[];
  relationshipChecks?: { id: string; state: "passed" | "attention"; detail: string }[];
  routeConfig?: { state: "passed" | "attention"; approvedArticles: number; mappings: number; zones: number; targetVerification: "not_checked"; issues: string[]; root?: string; targets?: EchoKnowledgeRoute[] };
  engineeringChecks?: { id: string; state: "passed" | "attention"; detail: string }[];
  workflowChecks?: { id: string; state: "passed" | "attention"; detail: string }[];
  registryConfig?: { projects: number; activeProjects: number; skills: number; codexSkills: number; model: string | null; effort: string | null; activeRules: number; checkedPointers: number; missingPointers: number; unverifiedReferences: number; targetVerification: "not_checked"; checks: { id: string; state: "passed" | "attention"; detail: string }[] };
}
export interface EchoKnowledgeRoute { article: string; zone: string; sourceFile: string; section: string }
const files = ["config/CLAUDE.md", "config/AGENTS.md", "config/rule-sync-matrix.yml", "docs/obsidian-sync-map.yml", ...["subagent-dispatch", "session-state", "review", "roundtable", "obsidian-capture"].map(name => `.agents/skills/${name}/SKILL.md`), ...engineeringFiles, ...workflowFiles, ...registryFiles, ...policyFiles];
// 复用原矩阵 validation 的章节、指针、语义锚点与反向模式，不执行原工程检查脚本。
const evaluator = String.raw`
import json, re, sys, fnmatch, posixpath
import yaml
request = json.load(sys.stdin)
data = request["data"]
class UniqueLoader(yaml.SafeLoader):
    pass
def unique_mapping(loader, node):
    result = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node)
        if not isinstance(key, str) or key in result: raise ValueError("矩阵字段重复或无效")
        result[key] = loader.construct_object(value_node)
    return result
UniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, unique_mapping)
if any(isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken)) for token in yaml.scan(data["config/rule-sync-matrix.yml"])):
    raise ValueError("矩阵引用展开不支持")
matrix = yaml.load(data["config/rule-sync-matrix.yml"], Loader=UniqueLoader)
if not isinstance(matrix, dict) or not isinstance(matrix.get("rules"), list):
    raise ValueError("规则矩阵结构无效")
rules = matrix["rules"]
if len(rules) > 256 or any(not isinstance(r, dict) or not isinstance(r.get("id"), str) for r in rules):
    raise ValueError("规则矩阵条目无效")
ids = [r["id"] for r in rules]
if len(ids) != len(set(ids)):
    raise ValueError("规则矩阵标识重复")
validated = [r for r in rules if "validation" in r]
if "ECHO-DESKTOP-INTAKE-ROOT-001" not in [r["id"] for r in validated]:
    raise ValueError("缺少必需的接单根矩阵验证")
def section(file, title, strict=False):
    if not isinstance(file, str) or file not in data or file == "config/rule-sync-matrix.yml" or not isinstance(title, str) or not re.match(r"^#{1,6}\s\S", title):
        raise ValueError("矩阵引用超出固定核对文件")
    lines = (authoritative(data[file]) if strict else data[file]).splitlines()
    matches = [i for i, line in enumerate(lines) if (line.rstrip() == title if strict else line.startswith(title)) and re.match(r"^#{1,6}\s", line)]
    if len(matches) != 1:
        return None
    start = matches[0]
    level = len(re.match(r"^(#+)", lines[start]).group(1))
    end = next((j for j in range(start + 1, len(lines)) if re.match(r"^#{1,6}\s", lines[j]) and len(re.match(r"^(#+)", lines[j]).group(1)) <= level), len(lines))
    return "\n".join(lines[start:end])
issues = []
for rule in validated:
    v = rule["validation"]
    if not isinstance(v, dict) or v.get("strength") not in ("pointer+semantic", "verbatim"):
        raise ValueError("矩阵验证类型无法识别")
    targets = v.get("pointer_targets")
    terms = v.get("anchor_terms")
    patterns = v.get("forbidden_patterns", [])
    if not isinstance(targets, list) or not targets or not isinstance(terms, list) or not terms or not isinstance(patterns, list) or any(not isinstance(x, str) or not x for x in terms + patterns):
        raise ValueError("矩阵验证字段无效")
    if len(targets) > 16 or len(terms) + len(patterns) > 128:
        raise ValueError("矩阵验证字段过多")
    marker = "  - id: " + rule["id"] + "\n"
    if data["config/rule-sync-matrix.yml"].count(marker) != 1:
        raise ValueError("矩阵条目原文无法确认")
    texts = [data["config/rule-sync-matrix.yml"].split(marker, 1)[1].split("\n  - id: ", 1)[0]]
    for target in targets:
        if not isinstance(target, dict): raise ValueError("矩阵目标无效")
        text = section(target.get("file"), target.get("section"))
        if text is None:
            issues.append(rule["id"] + "：规则章节缺失或重复")
            continue
        texts.append(text)
        if v["strength"] == "pointer+semantic":
            pointer = v.get("pointer_text")
            if not isinstance(pointer, str) or not pointer: raise ValueError("矩阵指针无效")
            if pointer not in text: issues.append(rule["id"] + "：规则章节缺少指定流程指针")
        else:
            for term in terms:
                if term not in text: issues.append(rule["id"] + "：规则章节缺少指定锚点")
    if v["strength"] == "pointer+semantic":
        target = v.get("semantic_target")
        if not isinstance(target, dict): raise ValueError("矩阵语义目标无效")
        text = section(target.get("file"), target.get("section"))
        if text is None: issues.append(rule["id"] + "：流程说明章节缺失或重复")
        else:
            texts.append(text)
            for term in terms:
                if term not in text: issues.append(rule["id"] + "：流程说明缺少指定语义")
    for pattern in patterns:
        if len(pattern) > 2048: raise ValueError("矩阵模式过长")
        if any(re.search(pattern, text) for text in texts): issues.append(rule["id"] + "：出现与矩阵相反的约定")
if len(issues) > 128: raise ValueError("矩阵问题过多")
${engineeringEvaluator}
relationships = []
contracts = [
    ("session-state", "上下文接续", []),
    ("subagent-dispatch", "子任务收尾", ["子代理收尾与线程池", "completed", "通知", "close_agent", "max_threads = 6"]),
    ("review", "独立审查", ["独立子代理", "阻断", "范围"]),
    ("roundtable", "方向讨论", ["中书省", "门下省", "尚书省", "御史台"]),
    ("obsidian-capture", "知识记录", ["read-current", "replace_zone", "requires_user_confirmation", "--confirm"]),
]
for name, label, terms in contracts:
    notes = []
    if any(name + " Skill" not in data[file] for file in ("config/CLAUDE.md", "config/AGENTS.md")):
        notes.append("双端规则未同时指向对应说明书")
    body = data[".agents/skills/" + name + "/SKILL.md"]
    if name == "session-state":
        recovery = section(".agents/skills/session-state/SKILL.md", "## 5. 按恢复能力组织接续摘要", strict=True) or ""
        questions = [
            ("接什么", ["当前目标", "授权来源", "适用范围"]),
            ("接哪里", ["当前有效材料", "已核验", "结果未知"]),
            ("怎么接", ["下一动作", "完成判据", "阻塞", "解除条件"]),
        ]
        for index, (question, anchors) in enumerate(questions, 1):
            lines = re.findall(r"(?m)^" + str(index) + r"\. \*\*" + question + r"\*\*：([^\n]+)$", recovery)
            if len(lines) != 1 or any(anchor not in lines[0] for anchor in anchors):
                notes.append("说明书缺少检查所需的关键字段")
                break
    elif any(term not in body for term in terms): notes.append("说明书缺少检查所需的关键字段")
    relationships.append({"id": name, "state": "attention" if notes else "passed", "detail": label + ("：" + "、".join(notes) if notes else "引用与基础字段完整")})
sync = next((rule for rule in rules if rule["id"] == "ECHO-SYNC-001"), None)
samples = ["config/CLAUDE.md", "config/AGENTS.md", ".codex/agents/echo_worker.toml", "scripts/codex/check-rule-sync.sh"]
if sync is None:
    covered = False
else:
    trigger = sync.get("trigger")
    patterns = trigger.get("file_patterns") if isinstance(trigger, dict) else None
    if not isinstance(patterns, list) or any(not isinstance(pattern, str) or not pattern or len(pattern) > 2048 for pattern in patterns):
        raise ValueError("同步触发路径声明无效")
    covered = all(any(fnmatch.fnmatchcase(sample, pattern) for pattern in patterns) for sample in samples)
relationships.append({"id": "sync-triggers", "state": "passed" if covered else "attention", "detail": "规则同步触发路径完整" if covered else "规则同步矩阵未覆盖检查所需的触发路径"})
issues.extend(check["detail"] for check in relationships if check["state"] == "attention")
map_text = data["docs/obsidian-sync-map.yml"]
if any(isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken)) for token in yaml.scan(map_text)):
    raise ValueError("映射配置引用展开不支持")
routes = yaml.load(map_text, Loader=UniqueLoader)
if not isinstance(routes, dict): raise ValueError("映射配置结构无效")
approved = routes.get("approved_living_docs")
mappings = routes.get("mappings")
if not isinstance(approved, list) or not approved or len(approved) > 128 or not isinstance(mappings, list) or len(mappings) > 512:
    raise ValueError("映射允许列表或记录结构无效")
def article_key(value):
    if not isinstance(value, str) or len(value) > 1024 or "\\" in value or "\0" in value: raise ValueError("映射文章路径无效")
    if value.startswith("~/Obsidian/PersonalWiki/"):
        relative = value[len("~/Obsidian/PersonalWiki/"):]
    elif value.startswith(request["vaultRoot"] + "/"):
        relative = value[len(request["vaultRoot"]) + 1:]
    else:
        raise ValueError("映射文章超出固定知识库范围")
    parts = relative.split("/")
    if any(not part or part in (".", "..") or part.startswith(".") or re.search(r"credentials|secrets|\.(key|pem)$", part, re.I) for part in parts) or not relative.lower().endswith(".md"):
        raise ValueError("映射文章路径含未支持位置")
    return relative
def zone_names(value, allow_empty=False):
    if not isinstance(value, list) or not allow_empty and not value or len(value) > 128 or any(not isinstance(zone, str) or not zone.strip() or len(zone) > 256 or re.search(r'[\r\n"<>]', zone) for zone in value):
        raise ValueError("映射同步区字段无效")
    return value
route_issues = []
whitelist = {}
for item in approved:
    if not isinstance(item, dict): raise ValueError("映射允许页面无效")
    article = article_key(item.get("article"))
    allowed = zone_names(item.get("allowed_sync_sections"), allow_empty=True)
    if article in whitelist: route_issues.append("知识库映射配置：允许页面重复")
    if len(allowed) != len(set(allowed)): route_issues.append("知识库映射配置：允许同步区重复")
    whitelist[article] = set(allowed)
owners = {}
for mapping in mappings:
    if not isinstance(mapping, dict): raise ValueError("映射记录无效")
    article = article_key(mapping.get("article"))
    source = mapping.get("source_file", "config/CLAUDE.md")
    title = mapping.get("section")
    if not isinstance(source, str) or not source or len(source) > 500 or source.startswith(("/", "~")) or "\\" in source or posixpath.normpath(source) != source or any(part == ".." or re.search(r"^(\.git|\.ssh|\.env.*|auth(?:[.-].*)?|token(?:[.-].*)?)$|credentials|secrets|\.(key|pem)$", part, re.I) for part in source.split("/")) or not isinstance(title, str) or not title.strip() or len(title) > 500 or re.search(r"[\x00-\x1f]", source + title):
        raise ValueError("映射来源与章节字段无效")
    zones = zone_names(mapping.get("sync_sections"))
    if article not in whitelist: route_issues.append("知识库映射配置：目标文章未进入允许列表")
    for zone in zones:
        key = (article, zone)
        owner = (source, title)
        if key in owners: route_issues.append("知识库映射配置：同步区存在重复映射" if owners[key] == owner else "知识库映射配置：同步区归属冲突")
        else: owners[key] = owner
        if article in whitelist and zone not in whitelist[article]: route_issues.append("知识库映射配置：同步区未进入允许列表")
route = {"state": "attention" if route_issues else "passed", "approvedArticles": len(whitelist), "mappings": len(mappings), "zones": len(owners), "targetVerification": "not_checked", "issues": list(dict.fromkeys(route_issues)), "root": request["vaultRoot"], "targets": [] if route_issues else [{"article": article, "zone": zone, "sourceFile": owner[0], "section": owner[1]} for (article, zone), owner in owners.items()]}
issues.extend(route["issues"])
${workflowEvaluator}
${registryEvaluator}
${policyEvaluator}
print(json.dumps({"checkedRules": len(validated), "issues": issues, "relationshipChecks": relationships, "routeConfig": route, "engineeringChecks": engineering, "workflowChecks": workflow, "registryConfig": registry, "policyChecks": policy}, ensure_ascii=False))
`;
async function readFixed(root: string, relative: string) {
  const target = path.join(root, relative);
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw new Error("规则矩阵来源包含重定向");
  }
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 256 * 1024) throw new Error("规则矩阵来源类型或大小不支持");
    const bytes = await handle.readFile(); const after = await handle.stat(); const current = await fs.lstat(target);
    if (bytes.length > 256 * 1024 || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ino !== after.ino || current.dev !== after.dev || !current.isFile() || current.isSymbolicLink()) throw new Error("规则矩阵来源读取期间变化");
    const text = bytes.toString("utf8"); if (!Buffer.from(text).equals(bytes)) throw new Error("规则矩阵来源不是有效文本");
    return { bytes, executable: Boolean(after.mode & 0o111) };
  } finally { await handle.close(); }
}
function evaluate(input: string): Promise<Omit<EchoMatrixAudit, "state" | "coverage" | "sources">> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", "-c", evaluator], { stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = []; let size = 0, overflow = false;
    const timer = setTimeout(() => { overflow = true; child.kill(); }, 5000);
    child.stdout.on("data", (data: Buffer) => { size += data.length; if (size > 256 * 1024) { overflow = true; child.kill(); } else output.push(data); });
    // 错误细节不回显来源正文，也不将缺少 YAML 解析依赖当成核对通过。
    child.stderr.resume(); child.stdin.on("error", () => {});
    child.on("error", () => { clearTimeout(timer); reject(new Error("规则矩阵解析依赖不可用，请检查 Python 与 YAML 支持")); });
    child.on("close", code => {
      clearTimeout(timer);
      if (overflow || code !== 0) return reject(new Error("规则矩阵未核实：来源结构、表达式或 Python YAML 依赖异常"));
      try {
        const result = JSON.parse(Buffer.concat(output).toString("utf8"));
        if (!Number.isInteger(result.checkedRules) || result.checkedRules < 1 || result.checkedRules > 256 || !Array.isArray(result.issues) || result.issues.length > 128 || result.issues.some((value: unknown) => typeof value !== "string" || value.length > 1024)) throw new Error();
        if (!Array.isArray(result.relationshipChecks) || result.relationshipChecks.length !== 6 || result.relationshipChecks.some((check: any) => !check || typeof check.id !== "string" || check.id.length > 128 || !["passed", "attention"].includes(check.state) || typeof check.detail !== "string" || check.detail.length > 1024)) throw new Error();
        if (!Array.isArray(result.engineeringChecks) || result.engineeringChecks.length !== 7 || result.engineeringChecks.some((check: any) => !check || typeof check.id !== "string" || check.id.length > 128 || !["passed", "attention"].includes(check.state) || typeof check.detail !== "string" || check.detail.length > 2000)) throw new Error();
        if (!Array.isArray(result.workflowChecks) || result.workflowChecks.length !== 6 || result.workflowChecks.some((check: any) => !check || typeof check.id !== "string" || check.id.length > 128 || !["passed", "attention"].includes(check.state) || typeof check.detail !== "string" || check.detail.length > 2000)) throw new Error();
        if (!Array.isArray(result.policyChecks) || result.policyChecks.length !== policyCheckIds.length || result.policyChecks.some((check: any, index: number) => !check || check.id !== policyCheckIds[index] || !["passed", "attention"].includes(check.state) || typeof check.detail !== "string" || check.detail.length > 2000)) throw new Error();
        const registry = result.registryConfig;
        if (!registry || registry.targetVerification !== "not_checked" || ["projects", "activeProjects", "skills", "codexSkills", "activeRules", "checkedPointers", "missingPointers", "unverifiedReferences"].some(key => !Number.isInteger(registry[key]) || registry[key] < 0 || registry[key] > 65536) || [registry.model, registry.effort].some(value => value !== null && (typeof value !== "string" || value.length > 128)) || !Array.isArray(registry.checks) || registry.checks.length !== 4 || registry.checks.some((check: any) => !check || typeof check.id !== "string" || check.id.length > 128 || !["passed", "attention"].includes(check.state) || typeof check.detail !== "string" || check.detail.length > 2000)) throw new Error();
        const routes = result.routeConfig;
        if (!routes || !["passed", "attention"].includes(routes.state) || routes.targetVerification !== "not_checked" || !Number.isInteger(routes.approvedArticles) || routes.approvedArticles < 1 || routes.approvedArticles > 128 || !Number.isInteger(routes.mappings) || routes.mappings < 0 || routes.mappings > 512 || !Number.isInteger(routes.zones) || routes.zones < 0 || routes.zones > 65536 || !Array.isArray(routes.issues) || routes.issues.some((issue: unknown) => typeof issue !== "string" || issue.length > 1024)) throw new Error();
        resolve(result);
      } catch { reject(new Error("规则矩阵核对响应无效")); }
    });
    child.stdin.end(input);
  });
}
/** 只读固定规则及工程注册来源，不执行来源脚本或读取映射目标文章。 */
export async function auditEchoMatrix(root: string, homeDir = os.homedir()): Promise<EchoMatrixAudit> {
  if (!path.isAbsolute(root) || path.normalize(root) !== root) throw new Error("规则矩阵来源目录无效");
  const before = await Promise.all(files.map(file => readFixed(root, file)));
  const result = await evaluate(JSON.stringify({ data: Object.fromEntries(files.map((file, i) => [file, before[i]!.bytes.toString("utf8")])), executables: Object.fromEntries(engineeringExecutables.map(file => [file, before[files.indexOf(file)]!.executable])), vaultRoot: path.join(homeDir, "Obsidian", "PersonalWiki") }));
  const after = await Promise.all(files.map(file => readFixed(root, file)));
  if (before.some((entry, i) => !entry.bytes.equals(after[i]!.bytes) || entry.executable !== after[i]!.executable)) throw new Error("规则矩阵核对期间来源变化");
  return { ...result, state: result.issues.length ? "attention" : "passed", coverage: "matrix-routes-registries-and-policy", sources: files.map((file, i) => ({ path: file, sha256: createHash("sha256").update(before[i]!.bytes).digest("hex") })) };
}
