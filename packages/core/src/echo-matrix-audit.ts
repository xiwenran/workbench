import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

export interface EchoMatrixAudit {
  state: "passed" | "attention";
  checkedRules: number;
  issues: string[];
  sources: { path: string; sha256: string }[];
  coverage: "matrix-validation" | "matrix-and-mechanism-links";
  relationshipChecks?: { id: string; state: "passed" | "attention"; detail: string }[];
}
const files = ["config/CLAUDE.md", "config/AGENTS.md", "config/rule-sync-matrix.yml", ...["subagent-dispatch", "session-state", "review", "roundtable", "obsidian-capture"].map(name => `.agents/skills/${name}/SKILL.md`)];
// 复用原矩阵 validation 的章节、指针、语义锚点与反向模式，不执行原工程检查脚本。
const evaluator = String.raw`
import json, re, sys, fnmatch
import yaml
data = json.load(sys.stdin)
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
def section(file, title):
    if not isinstance(file, str) or file not in data or file == "config/rule-sync-matrix.yml" or not isinstance(title, str) or not re.match(r"^#{1,6}\s\S", title):
        raise ValueError("矩阵引用超出固定核对文件")
    lines = data[file].splitlines()
    matches = [i for i, line in enumerate(lines) if line.startswith(title) and re.match(r"^#{1,6}\s", line)]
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
relationships = []
contracts = [
    ("session-state", "上下文接续", ["未完成项", "验证状态", "Obsidian 状态", "GitHub 状态"]),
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
    if any(term not in body for term in terms): notes.append("说明书缺少检查所需的关键字段")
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
print(json.dumps({"checkedRules": len(validated), "issues": issues, "relationshipChecks": relationships}, ensure_ascii=False))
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
    return bytes;
  } finally { await handle.close(); }
}
function evaluate(input: string): Promise<{ checkedRules: number; issues: string[]; relationshipChecks: NonNullable<EchoMatrixAudit["relationshipChecks"]> }> {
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
        resolve(result);
      } catch { reject(new Error("规则矩阵核对响应无效")); }
    });
    child.stdin.end(input);
  });
}
/** 只读八个固定规则与说明书来源，不执行来源脚本、不访问共享状态、不更换会话绑定。 */
export async function auditEchoMatrix(root: string): Promise<EchoMatrixAudit> {
  if (!path.isAbsolute(root) || path.normalize(root) !== root) throw new Error("规则矩阵来源目录无效");
  const before = await Promise.all(files.map(file => readFixed(root, file)));
  const result = await evaluate(JSON.stringify(Object.fromEntries(files.map((file, i) => [file, before[i]!.toString("utf8")]))));
  const after = await Promise.all(files.map(file => readFixed(root, file)));
  if (before.some((bytes, i) => !bytes.equals(after[i]!))) throw new Error("规则矩阵核对期间来源变化");
  return { ...result, state: result.issues.length ? "attention" : "passed", coverage: "matrix-and-mechanism-links", sources: files.map((file, i) => ({ path: file, sha256: createHash("sha256").update(before[i]!).digest("hex") })) };
}
