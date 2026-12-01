import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CODEX_ENGINE_VERSION, isSupportedCodexEngineVersion, type CodexEngineVersion } from "./codex-engine-version.js";

export const MAX_WRITE_APPROVAL_PREVIEW = 256_000;

export interface EchoHookBinding { sha256: string; adapterVersion: 1 | 2 | 3; engineVersion: CodexEngineVersion }
export interface EchoHookPackageClient {
  runtime?: { source: string; version: string; codexHome: string };
  request<T>(method: string, params: object): Promise<T>;
}
export interface EchoHookPackageOptions {
  appDataDir: string; adapterSourcePath: string; sourceRoot?: string;
  /** Trusted packaged interpreter; null explicitly marks unavailable resources. */
  pythonPath?: string | null;
  /** Verified, self-contained PortableGit Bash. Required on Windows. */
  bashPath?: string | null;
  platform?: NodeJS.Platform;
  getClient?: () => EchoHookPackageClient | Promise<EchoHookPackageClient>;
}
export interface EchoHookPackageStatus {
  enabled: boolean; selectedSha256?: string; available: boolean; registeredChecks: number;
  engineVersion: CodexEngineVersion; limitation: string;
  unavailableReason?: string; upgradePending?: boolean;
  checks: { id: string; label: string; state: "current" | "pending" | "closed"; reason?: string }[];
}
export interface EchoHookSourceCheck {
  selectedSha256: string; changed: boolean;
  files: { path: string; expectedSha256: string; actualSha256: string; changed: boolean }[];
}
export class EchoHookPackageError extends Error {
  readonly code = "ECHO_HOOK_PACKAGE_ERROR";
  readonly status = 409;
}
type Owned = { sha256: string; event: string; index: number; definitionSha256: string; command: string };
type Settings = { enabled: boolean; selectedSha256?: string; owned: Owned[]; workdirAdapters?: Record<string, string> };
type Check = { id: string; event: string; script: string; matcher?: string };
type Manifest = { adapterVersion: 1 | 2; engineVersion: CodexEngineVersion; pythonPath: string; bashPath?: string; sources: Record<string, string>; files: Record<string, string>; checks: Check[]; derivedFrom?: string };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function quoteWindowsHookArgument(value: string): string {
  // cmd expands percent and delayed-expansion variables even inside quotes.
  if (/[\0\r\n"%!^&|<>]/.test(value)) throw new EchoHookPackageError("执行检查路径包含 Windows 命令特殊字符，请移动到普通路径");
  return `"${value}"`;
}
const bashPath = (value: string) => value.replaceAll("\\", "/").replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
const queues = new Map<string, Promise<unknown>>();
const checks: Check[] = [
  { id: "push", event: "PreToolUse", script: "scripts/codex/pretool-git-push-sanitize.sh" },
  ...["roadmap-done-evidence", "cross-project-check", "skill-entry-check"].map((name, i) => ({ id: ["roadmap", "cross-project", "skill-entry"][i]!, event: "PreToolUse", script: `scripts/shared/pretool-${name}.sh` })),
  { id: "correction", event: "UserPromptSubmit", script: "scripts/shared/correction-counter.sh" },
  ...["closeout-check", "source-verify", "language-drift-check"].map((name, i) => ({ id: ["closeout", "source", "language"][i]!, event: "Stop", script: `scripts/shared/stop-${name}.sh` }))
];
const workflowChecks: Check[] = [
  ...checks.map(check => ({ ...check, ...(check.event === "PreToolUse" ? { matcher: ["cross-project", "skill-entry"].includes(check.id) ? "Bash|apply_patch|Edit|Write" : "Bash" } : {}) })),
  { id: "self-claim", event: "PreToolUse", script: "scripts/shared/precheck-self-claim.sh", matcher: "Bash|apply_patch|Edit|Write|spawn_agent|Agent" },
  { id: "capture", event: "PreToolUse", script: "scripts/shared/precheck-capture-route.sh", matcher: "apply_patch|Edit|Write" },
  { id: "zhifa", event: "UserPromptSubmit", script: "scripts/codex/precheck-zhifa.sh" }
];
const checkLabels: Record<string, string> = { push: "推送内容脱敏", roadmap: "完成依据提醒", "cross-project": "跨项目写检查", "skill-entry": "技能入口检查", correction: "纠错计数", closeout: "收尾证据审计", source: "来源核对审计", language: "中文比例审计", "self-claim": "执行派发判定", capture: "知识捕获路由提醒", zhifa: "知发流程提醒" };
export const ECHO_HOOK_FROZEN_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  "scripts/codex/pretool-git-push-sanitize.sh": "27f67dff3d905fe29a06872077c9ad06cb6880e3c0b20dc4a228569477b779af",
  "scripts/shared/pretool-roadmap-done-evidence.sh": "1d641a07705ad3862f90f252c55c63e270979f185425d597b1f47c329d55a3bb",
  "scripts/shared/pretool-cross-project-check.sh": "382fcfee04bb3db734c60e62669c4b95555e1e8851b42b489842da3d4ae8f669",
  "scripts/shared/pretool-skill-entry-check.sh": "cd181a2f590fa6d39b8f580d18c450f4ce88d551ba821c4c3e9d657209c0c45b",
  "scripts/shared/correction-counter.sh": "aee7e6158a609dcf705577c1d4932737790ba8a3d64c78b9e9b2aea5ad53265f",
  "scripts/shared/stop-closeout-check.sh": "1ed7fa1d81e44819d6256c4096ae394c21a2ba33c046a9a4cf574496a2576bbd",
  "scripts/shared/stop-source-verify.sh": "f3c9357065a4e8e651abca6195eddbaa8c8fc920842f034fa7bff9fd3f8dac20",
  "scripts/shared/stop-language-drift-check.sh": "33f6f39b95c1182931be54855222ac438d7a1865d88e6b547f26dc97c8000ea7",
  "scripts/shared/pretool-git-push-sanitize.sh": "69922e89b3ffc30ccfb0b0ddadc8b7480a77fe673d4b78f4c19b1423fdaffcd2",
  "scripts/shared/lib-resolve-target-repo.sh": "491c39524483e5580505bfd51795a98bcfd8499f12454a217eb1e70621830dbc",
  "scripts/shared/lib-resolve-target-repo.py": "5c7b1ef984821948c9b70885dd921f35f6ace90c496ecaa8a1911224191cc1b4",
  "scripts/pre-push-sanitize.sh": "477a70aa6108664ebf6385d8f205badb2077551f9ee178daf75411d70330bc59",
  "scripts/obsidian_capture/capture.py": "6e4542b5381b0f1f15515b355d1cda1dda737996c9ff327b8862d64386cddfc2",
  "scripts/obsidian_capture/types.yml": "50371ff8be58fa60cd90c9c7a435fba7b0931c8a1a2c88f122991ab55d7691b0",
  "scripts/obsidian_lint/graph.py": "25cbcd4965cc2e41c1a05cfc9a32808ac4ef2151386423c690410d26a610ec58",
  "scripts/obsidian_lint/fm_compat.py": "65c1cfbcc5a735132c6dcb9405dc3a1f23edbc59126d45a0b1779e20f4fee375",
  "scripts/obsidian_lint/nx_compat.py": "a888b39d4a05dd7ada5199aa663f4bb7db42cddb3efe86a1ede2cc4b85037b06",
  "scripts/shared/storage_permissions.py": "2ef5433c870c8161936bda7a840a9d6606cab67c994753f34c24294b8b1e5b5c"
});
export const ECHO_WORKFLOW_HOOK_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  "scripts/shared/cleanup-authorization.py": "64ac007a221f5f1b09427d63b92e87703f3dc6f56970f191954c44a7124add9c",
  ...ECHO_HOOK_FROZEN_SOURCES,
  "scripts/shared/precheck-self-claim.sh": "7cfc0fba993610774885445ea77d34ab9fc88ce798a6c2d2da32f1f0e2b5e125",
  "scripts/shared/precheck-capture-route.sh": "689c0ff603bb0b965a274dbf922c292db9febacaf174ad2324aa43e7ede701d8",
  "scripts/codex/precheck-zhifa.sh": "c854d897c3e3d7ee9787a6cd012bf638dabe74260262ca4f44fc3517864fd201"
});
const previousCaptureDependencies = new Set([
  "scripts/shared/storage_permissions.py",
  "scripts/obsidian_capture/capture.py", "scripts/obsidian_capture/types.yml", "scripts/obsidian_lint/graph.py",
  "scripts/obsidian_lint/fm_compat.py", "scripts/obsidian_lint/nx_compat.py"
]);
const previousFrozenSources = Object.freeze(Object.fromEntries(Object.entries(ECHO_HOOK_FROZEN_SOURCES)
  .filter(([name]) => !previousCaptureDependencies.has(name))
  .map(([name, sha]) => [name, ({
    "scripts/shared/pretool-cross-project-check.sh": "2405bf08c72d599b498761ccf7270349d30ff23d58b1328bf23baa5f8b665501",
    "scripts/shared/pretool-skill-entry-check.sh": "600cd7d2b92146bab13abf5c55bcc623c3f2eab7f50f694bf57b97ea149008b8",
    "scripts/pre-push-sanitize.sh": "8c24b5dc4125383c5324b6941e32cd96c7985ce6a5f2ae765bd8d8b74441c304"
  } as Record<string, string>)[name] ?? sha])));
const previousWorkflowSources = Object.freeze({
  ...previousFrozenSources,
  "scripts/shared/precheck-self-claim.sh": "1510ce1f55ee94bc0b8f59d9fd8aa78717d4f7b16d7349e4e1d5596e571183ed",
  "scripts/shared/precheck-capture-route.sh": ECHO_WORKFLOW_HOOK_SOURCES["scripts/shared/precheck-capture-route.sh"],
  "scripts/codex/precheck-zhifa.sh": ECHO_WORKFLOW_HOOK_SOURCES["scripts/codex/precheck-zhifa.sh"]
});
const sourcesFor = (version: 1 | 2) => version === 2 ? ECHO_WORKFLOW_HOOK_SOURCES : ECHO_HOOK_FROZEN_SOURCES;
const previousSourcesFor = (version: 1 | 2) => version === 2 ? previousWorkflowSources : previousFrozenSources;
// Exact source-set identities from the committed package before board retirement.
const preBoardRetirementSourceSets = Object.freeze({
  1: "4d9d2eb3fce33a262f91c0f8e209eacaf0a9b50ee3c86f720601dc642cce2981",
  2: "797543acc96ddde0b7fd09311fc6b2c839aa0a3b6ce7e45ea425fcd4f86a0c3e"
});
const prePermissionSourceSets: Record<1 | 2, string> = {"1": "0725a185612394d5fc17e8c39b290e17b680f9671db39bc96d711dbc122830ad", "2": "9fce3d0ad63b547f5e40bc5f3a14bf188868b0debbca0b7e9e229d3bd7753b1f"};
export const isKnownEchoHookSourceSet = (version: 1 | 2, sources: Record<string, string>) =>
  [sourcesFor(version), previousSourcesFor(version)].some(known => JSON.stringify(sources) === JSON.stringify(known)) ||
  (version === 2 && hash(JSON.stringify(sources)) === "e458a93b8c9addbb2ce71a0b9d4dd61ef3bd91ae15cfe03efeb063f210486e6a") ||
  hash(JSON.stringify(sources)) === preBoardRetirementSourceSets[version] ||
  hash(JSON.stringify(sources)) === prePermissionSourceSets[version];
export const checksFor = (version: 1 | 2) => version === 2 ? workflowChecks : checks;
/** Exact frozen-source edits: business roles, HOME and skill roots remain native. */
const nativeSkillParser = `def loaded_native_skill(text):
    match = re.fullmatch(r"<skill>\\n<name>([^<>\\n]+)</name>\\n<path>([^<>\\n]+)</path>\\n([\\s\\S]*)\\n</skill>", text)
    if not match:
        return None
    name, raw_path, content = match.groups()
    target = Path(raw_path)
    roots = [Path.home() / "Echo/.agents/skills", Path.home() / ".codex/skills", Path.home() / ".agents/skills"]
    if os.environ.get("ECHO_NATIVE_SKILL_ROOT"):
        roots.append(Path(os.environ["ECHO_NATIVE_SKILL_ROOT"]))
    try:
        resolved = target.resolve(strict=True)
        if not target.is_absolute() or resolved.name != "SKILL.md" or resolved.parent.name != name:
            return None
        if not any(target.is_relative_to(root) and resolved.is_relative_to(root.resolve()) for root in roots):
            return None
        if resolved.stat().st_size > 500000 or resolved.read_text(encoding="utf-8").strip() != content.strip():
            return None
        return str(resolved)
    except (OSError, ValueError, UnicodeError):
        return None`;
const nativeWriteApproval = String.raw`
def confirm_write_in_turn(raw, operations, fingerprints=(), preview="", prepared=None):
    """Only the native answer to this exact question can authorize this operation."""
    turn_id = data.get("turn_id")
    transcript = data.get("transcript_path")
    if (not IS_CODEX_ENV or not isinstance(turn_id, str) or not turn_id or not transcript
            or data.get("permission_mode") == "bypassPermissions"):
        return False
    if not operations or any(not str(path).isprintable() for path, _operation in operations):
        return False
    if len(operations) > 500:
        block("写入目标超过单次审批上限。请按文件拆分操作后继续审批。")
    question = "确认本次写入？\n" + "\n".join(
        f"{operation} {path}" for path, operation in operations
    )
    if preview:
        question += "\n\n" + preview
    identity = json.dumps([turn_id, str(cwd), tool_name, raw, fingerprints], ensure_ascii=False)
    question_id = "echo_write_" + hashlib.sha256(identity.encode()).hexdigest()
    question_size = len(question.encode("utf-16-le")) // 2
    if question_size > ${MAX_WRITE_APPROVAL_PREVIEW}:
        block("写入操作超过审批卡的完整预览上限。请按文件或逻辑变更拆分后继续审批。")
    if question_size > 2400:
        try:
            from stat import S_ISREG
            state = Path(os.environ["ECHO_RUNTIME_STATE_ROOT"])
            parent = state.parents[2] / "echo-write-previews" / state.name
            parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if parent.resolve() != parent:
                raise ValueError("预览目录不能是链接")
            content = question.encode()
            digest = hashlib.sha256(content).hexdigest()
            preview_file = parent / (question_id + ".preview")
            nofollow = getattr(os, "O_NOFOLLOW", 0)
            try:
                fd = os.open(preview_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, 0o600)
                with os.fdopen(fd, "wb") as stream:
                    stream.write(content)
            except FileExistsError:
                fd = os.open(preview_file, os.O_RDONLY | nofollow | getattr(os, "O_NONBLOCK", 0))
                with os.fdopen(fd, "rb") as stream:
                    if not S_ISREG(os.fstat(fd).st_mode) or stream.read(len(content) + 1) != content:
                        raise ValueError("写入预览文件异常")
            question = f"确认本次写入？\n本次涉及 {len(operations)} 个写入目标。\n\n完整写入预览由工作台展示。SHA-256：{digest}"
        except (OSError, KeyError, ValueError):
            block("无法准备可核对的完整写入预览。请按文件拆分操作后继续审批。")
    approve = {"label": "批准本次写入", "description": "只批准清单中的本次操作。"}
    decline = {"label": "拒绝本次写入（推荐）", "description": "跳过这项写入，继续其他工作。"}
    card = {"id": question_id, "header": "写入审批", "question": question, "options": [decline, approve]}
    approved_question = question + "\n" + approve["label"] + ": " + approve["description"]
    declined_question = question + "\n" + decline["label"] + ": " + decline["description"]
    call_id = None
    receipt_id = None
    decision = None
    native_write_roots = None
    escalated = False
    try:
        with Path(transcript).open(encoding="utf-8") as stream:
            for line in stream:
                event = json.loads(line)
                payload = event.get("payload", {})
                if event.get("isMeta") is True:
                    continue
                if event.get("type") == "turn_context" and payload.get("turn_id") == turn_id:
                    policy = payload.get("file_system_sandbox_policy") or {}
                    if policy.get("kind") == "restricted":
                        native_write_roots = [
                            Path(entry["path"]["path"]) for entry in policy.get("entries", [])
                            if entry.get("access") == "write" and entry.get("path", {}).get("type") == "path"
                        ]
                if event.get("type") == "response_item":
                    meta = payload.get("internal_chat_message_metadata_passthrough", {})
                    if (tool_name == "Bash" and data.get("tool_use_id") and payload.get("call_id") == data["tool_use_id"]
                            and payload.get("type") == "function_call" and payload.get("name") == "exec_command"
                            and meta.get("turn_id") == turn_id):
                        arguments = json.loads(payload.get("arguments", "{}"))
                        escalated = arguments.get("cmd") == raw and arguments.get("sandbox_permissions") == "require_escalated"
                    if payload.get("role") == "user":
                        call_id, receipt_id, decision = None, None, None
                    if (payload.get("type") != "function_call" or payload.get("name") != "request_user_input"
                            or payload.get("namespace") not in {"functions", None}
                            or meta.get("turn_id") != turn_id
                            or event.get("metadata", {}).get("client_authored") is not False):
                        continue
                    if json.loads(payload.get("arguments", "{}")) == {"questions": [card]}:
                        call_id, receipt_id, decision = payload.get("call_id"), None, None
                elif (event.get("type") == "retained_context" and payload.get("type") == "verified_answer"
                        and call_id and payload.get("call_id") == call_id and payload.get("turn_id") == turn_id):
                    verified = payload.get("questions")
                    if verified == [{"question": approved_question, "answer": approve["label"]}]:
                        receipt_id, decision = call_id, True
                    elif verified == [{"question": declined_question, "answer": decline["label"]}]:
                        decision = False
                    call_id = None
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        return False
    if decision is True:
        if (tool_name == "Bash" and native_write_roots is not None and not escalated
                and any(not any(is_relative_to(path, root) for root in native_write_roots) for path, _ in operations)):
            block("本次写入已经获批，当前沙箱尚无目标写权限。保持命令正文和工作目录不变，"
                  "使用原生 sandbox_permissions=require_escalated 重试。若本轮无法申请沙箱许可，跳过本项并继续其他工作。")
        try:
            # Reserve a verified answer before execution so parallel retries cannot consume it twice.
            file = Path(transcript)
            parent = file.parent / ".echo-write-approvals"
            if not file.is_absolute() or file.resolve() != file or not file.is_file():
                return False
            parent.mkdir(mode=0o700, exist_ok=True)
            if parent.resolve() != parent:
                return False
            name = hashlib.sha256(json.dumps([file.name, question_id, receipt_id]).encode()).hexdigest()
            fd = os.open(parent / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.close(fd)
            if prepared is not None:
                argv = shlex.split(raw)
                for position, suffix, content in zip((4, 6), ("protocol.json", "content.md"), prepared):
                    snapshot = parent / (name + "." + suffix)
                    with snapshot.open("xb") as stream:
                        stream.write(content)
                    snapshot.chmod(0o400)
                    argv[position] = str(snapshot)
                emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                    "updatedInput": {"command": shlex.join(argv)}}})
            return True
        except FileExistsError:
            block("这份批准已经使用。请先核对写入结果，再继续其他工作。")
        except OSError:
            return False
    if decision is False:
        block("用户已拒绝这项写入。跳过该操作并继续其他工作。")
    block("此项写入等候本人确认。立即调用原生 request_user_input，参数原样使用下列 JSON。"
          "收到批准后按原参数重试。拒绝时跳过本项并继续其他工作。\n"
          + json.dumps({"questions": [card]}, ensure_ascii=False))


def capture_attempt(command: str, pin_sources=False):
    argv = shlex.split(command)
    canonical = (Path.home() / "Echo/scripts/obsidian_capture/capture.py").resolve()
    if (len(argv) != 8 or argv[0] != "python3" or argv[2] not in {"write", "create"}
            or argv[3] != "--protocol" or argv[5] != "--content-file" or argv[7] != "--confirm"):
        raise ValueError("不符合受控写入协议")
    invoked = Path(argv[1]).expanduser()
    if invoked.resolve() != canonical:
        raise ValueError("捕获程序路径不匹配")
    if pin_sources:
        sources = {
            "obsidian_capture/capture.py": "6e4542b5381b0f1f15515b355d1cda1dda737996c9ff327b8862d64386cddfc2",
            "obsidian_capture/types.yml": "50371ff8be58fa60cd90c9c7a435fba7b0931c8a1a2c88f122991ab55d7691b0",
            "obsidian_lint/graph.py": "25cbcd4965cc2e41c1a05cfc9a32808ac4ef2151386423c690410d26a610ec58",
            "obsidian_lint/fm_compat.py": "65c1cfbcc5a735132c6dcb9405dc3a1f23edbc59126d45a0b1779e20f4fee375",
            "obsidian_lint/nx_compat.py": "a888b39d4a05dd7ada5199aa663f4bb7db42cddb3efe86a1ede2cc4b85037b06",
        }
        if any(hashlib.sha256((canonical.parents[1] / name).read_bytes()).hexdigest() != expected
               for name, expected in sources.items()):
            raise ValueError("捕获程序或依赖已变更，请核对后再执行")
    frozen_root = Path(sys.argv[1]).resolve().parents[2]
    python_home = Path(sys.executable).resolve().parent
    python_version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    for packages in (python_home.parent / "lib" / python_version / "site-packages",
                     python_home / "Lib" / "site-packages"):
        if packages.resolve() == packages and (packages / "yaml/__init__.py").is_file():
            sys.path.append(str(packages))
            break
    spec = importlib.util.spec_from_file_location("echo_capture_scope_check", frozen_root / "scripts/obsidian_capture/capture.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    protocol_bytes = Path(argv[4]).read_bytes()
    protocol = module.load_write_protocol(argv[4])
    if protocol_bytes != Path(argv[4]).read_bytes():
        raise ValueError("预览协议已变化")
    target = module._resolve_target_file(module.DEFAULT_VAULT, protocol.get("target_file", ""))
    operation = protocol.get("operation")
    if (argv[2] == "create") != (operation == "create_only"):
        raise ValueError("捕获操作与协议不一致")
    content = Path(argv[6]).read_bytes()
    compute = module._compute_create if argv[2] == "create" else module._compute_write
    result = compute(protocol, content.decode("utf-8"), vault=module.DEFAULT_VAULT)
    fingerprints = [hashlib.sha256(blob).hexdigest() for blob in (protocol_bytes, content)]
    fingerprints.append(getattr(result, "source_sha256", ""))
    return target, operation, result, fingerprints, (protocol_bytes, content)


def confirm_capture_in_turn(command, messages):
    if (not IS_CODEX_ENV or not data.get("turn_id")
            or re.search(r"[<>\r\n\x00*?\[\]{}()]", command)):
        return False
    try:
        target, operation, result, fingerprints, prepared = capture_attempt(command, pin_sources=True)
        labels = {"append": "追加知识库笔记", "replace_zone": "替换知识库同步区", "create_only": "新建知识库笔记"}
        if (result.blocked or operation not in labels or not result.diff
                or not personalwiki_allowed_root(target) or is_personalwiki_forbidden(target)
                or target.exists() and target.stat().st_nlink != 1
                or not approval_target_not_excluded(target, messages)
                or messages and not update_capture_scope(messages[-1], {str(target): {operation}})):
            return False
    except (OSError, ValueError, TypeError, KeyError, AttributeError, ImportError):
        return False
    return confirm_write_in_turn(command, [(target, labels[operation])], fingerprints, result.diff, prepared)


def eligible_project_write(target: Path, literal: Path, messages) -> bool:
    if (target != literal or is_relative_to(target, PERSONALWIKI_ROOT)
            or any(is_forbidden_path(part) for part in (target, *target.parents))
            or {part.casefold() for part in target.parts} & {".git", ".ssh", ".codex", ".claude", ".grok", ".agents", ".aws", ".config"}
            or len(target.parts) < 2
            or target.parts[1].casefold() in {"applications", "system", "library", "private"}):
        return False
    try:
        if target.exists() and (not target.is_file() or target.stat().st_nlink != 1):
            return False
        return (any((parent / ".git").exists() for parent in target.parents)
                and approval_target_not_excluded(target, messages))
    except OSError:
        return False


_NATIVE_SHELL_QUOTE = r"""(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.)"""
_NATIVE_SHELL_TOKEN = re.compile(r"(?P<redirect>>>?|<<<|<<|<)|(?:" + _NATIVE_SHELL_QUOTE + r"""|[^\s<>'"\\])+""")


def simple_write_shape(command):
    if re.search(r"[;&|\x60$*?\[\]\r\n\\(){}#!~]", command):
        return None
    try:
        args = shlex.split(command)
    except ValueError:
        return None
    if len(args) < 2:
        return None
    target = Path(args[-1])
    if not target.is_absolute():
        return None
    if len(args) == 2 and args[0] in {"touch", "/usr/bin/touch"}:
        return target, "创建文件或更新时间"
    tokens = list(_NATIVE_SHELL_TOKEN.finditer(command))
    if (len(tokens) >= 4 and len(args) == len(tokens)
            and args[0] in {"echo", "printf", "/bin/echo", "/usr/bin/printf"}
            and tokens[-2].group("redirect") in {">", ">>"}
            and sum(bool(item.group("redirect")) for item in tokens) == 1):
        return target, "追加文件" if args[-2] == ">>" else "新建文件"
    return None


def confirm_simple_bash_write(command, target, messages, shape):
    if not shape or not eligible_project_write(target, shape[0], messages):
        return False
    if shape[1] == "新建文件" and os.path.lexists(target):
        return False
    return confirm_write_in_turn(command, [(target, shape[1])], preview=command)


def confirm_patch_write(patch_text, targets, messages):
    headers = re.findall(r"^\*\*\* (Add|Update) File: (.+)$", patch_text, re.M)
    operations = [(cwd / Path(name), operation) for operation, name in headers]
    if (not patch_text.startswith("*** Begin Patch\n") or not patch_text.rstrip().endswith("*** End Patch")
            or re.search(r"^\*\*\* (?:Delete File|Move to):", patch_text, re.M)
            or len(operations) != len(targets) or {path for path, _ in operations} != set(targets)
            or any(operation == "Add" and os.path.lexists(path) or not eligible_project_write(path, path, messages)
                   for path, operation in operations)):
        return False
    return confirm_write_in_turn(patch_text, [
        (path, "新建文件" if operation == "Add" else "修改文件")
        for path, operation in operations
    ], preview=patch_text)


`;

const workdirCheck = "adapted/scripts/shared/pretool-cross-project-check.sh";
const projectRootLine = "project_root = get_project_root(cwd) if cwd is not None else None";
const wikiWriteLine = "        if is_relative_to(_wt, PERSONALWIKI_ROOT):";
const relativeWriteLine = '        elif not raw.startswith("/"):\n            continue';
function adaptWorkdirCheck(input: string): string {
  if ([projectRootLine, wikiWriteLine, relativeWriteLine].some(line => input.split(line).length !== 2)) {
    throw new Error("无法确认跨项目检查的会话目录适配位置");
  }
  return input
    .replace(projectRootLine, 'session_cwd = Path(os.environ["ECHO_CONVERSATION_CWD"]) if "ECHO_CONVERSATION_CWD" in os.environ else cwd\nproject_root = get_project_root(session_cwd) if session_cwd is not None else None')
    .replace(wikiWriteLine, wikiWriteLine + '\n            if "ECHO_CONVERSATION_CWD" in os.environ:\n                block("切换工作目录时须通过受控入口写入 PersonalWiki。")')
    .replace(relativeWriteLine, '        elif not raw.startswith("/") and "ECHO_CONVERSATION_CWD" not in os.environ:\n            continue');
}

export function adapt(relative: string, input: string): string {
  const replace = (before: string, after: string) => {
    if (!input.includes(before)) throw new Error(`生产适配定位失败：${relative}`);
    input = input.replace(before, after);
  };
  if (relative.endsWith("cleanup-authorization.py")) {
    replace("PYTHON = '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3'", "PYTHON = sys.executable");
    replace("SESSION_ROOT = Path.home() / '.codex/sessions'", "SESSION_ROOT = Path(__file__).resolve().parents[5] / 'codex/sessions'");
  }
  if (relative === "scripts/codex/pretool-git-push-sanitize.sh") replace('if [[ -n "${PRETOOL_GIT_PUSH_SANITIZE_SCRIPT:-}" && -z "${PRETOOL_SANITIZE_SCRIPT:-}" ]]; then\n    export PRETOOL_SANITIZE_SCRIPT="$PRETOOL_GIT_PUSH_SANITIZE_SCRIPT"\nfi', '# Fixed dependency; runtime scanner overrides are not accepted.');
  if (relative === "scripts/shared/pretool-git-push-sanitize.sh") replace('SANITIZE_SCRIPT="${PRETOOL_SANITIZE_SCRIPT:-$ECHO_DIR/scripts/pre-push-sanitize.sh}"', 'SANITIZE_SCRIPT="$ECHO_DIR/scripts/pre-push-sanitize.sh"');
  if (relative === "scripts/pre-push-sanitize.sh") {
    const start = input.indexOf('  # teacher 仓 2026-10-20：roadmap');
    const endMarker = '  ":(exclude)tests/test_windows_note_kit.py"\n';
    const end = input.indexOf(endMarker, start);
    if (start < 0 || end < start || input.indexOf(endMarker, end + endMarker.length) >= 0) throw new Error("推送脱敏排除范围定位失败");
    input = input.slice(0, start) + input.slice(end + endMarker.length);
    if (input.split("git log --format=").length - 1 !== 6) throw new Error("脱敏只读 Git 调用定位失败");
    input = input.replaceAll("git log --format=", "git --no-pager log --no-ext-diff --no-textconv --format=");
  }
  if (relative.endsWith("lib-resolve-target-repo.sh")) {
    replace('local log_dir="$HOME/.echo/logs"', 'local log_dir="${ECHO_RUNTIME_STATE_ROOT:?explicit state root required}/logs"');
    replace('_lib_resolve_target_repo_log_error() {', '_lib_resolve_target_repo_log_error() {\n    [ "${ECHO_ACTIVE_CHECK:-}" = "push" ] && return 0');
  }
  if (relative.endsWith("pretool-cross-project-check.sh")) {
    const modernSource = input.includes('hook_python=python3\n');
    if (modernSource) {
    const interpreterStart = input.indexOf('hook_python=python3\n');
    const interpreterEnd = input.indexOf('from __future__ import annotations', interpreterStart);
    if (interpreterStart < 0 || interpreterEnd < 0) throw new Error('固定解释器入口定位失败');
    input = input.slice(0, interpreterStart) + 'python3 - "${BASH_SOURCE[0]}" <<\'PY\'\n' + input.slice(interpreterEnd);
    } else {
      replace("python3 <<'PY'", 'python3 - "${BASH_SOURCE[0]}" <<\'PY\'');
      const legacySeparators = String.raw`_BASH_CMD_SPLIT_RE = re.compile(r"&&|\|\||;|\|")`;
      replace(legacySeparators, legacySeparators + "\n" + String.raw`_BASH_COMMAND_RE = re.compile(r"""(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^;&|\n'"\\])+""")
_BASH_WORD_RE = re.compile(r"""(?P<single>'[^']*')|(?P<double>"(?:[^"\\]|\\[\s\S])*")|(?P<escape>\\[\s\S])|(?P<heredoc><<)""")


def _join_bash_lines(part):
    if part["double"]:
        return re.sub(r"\\[\s\S]", lambda pair: "" if pair[0] == "\\\n" else pair[0], part[0])
    return "" if part["escape"] == "\\\n" else part[0]
`);
      replace('    for sub in _BASH_CMD_SPLIT_RE.split(cmd):', [
        '    # Preserve legacy handling of heredoc bodies, which can contain shell-like text.',
        '    legacy = any(part["heredoc"] for part in _BASH_WORD_RE.finditer(cmd))',
        '    if not legacy:',
        '        cmd = _BASH_WORD_RE.sub(_join_bash_lines, cmd)',
        '    for sub in (_BASH_CMD_SPLIT_RE.split(cmd) if legacy else _BASH_COMMAND_RE.findall(cmd)):'
      ].join('\n'));
      replace('        tokens = sub.split()\n', [
        '        literal = not legacy',
        '        try:',
        '            tokens = shlex.split(sub) if literal else sub.split()',
        '        except ValueError:',
        '            literal = False',
        '            tokens = sub.split()',
        ''
      ].join('\n'));
      const legacyParseStart = input.indexOf('def _extract_bash_write_targets(');
      const legacyParseEnd = input.indexOf('\n\nraw = os.environ.get("CROSS_PROJECT_HOOK_INPUT"', legacyParseStart);
      if (legacyParseStart < 0 || legacyParseEnd < 0) throw new Error('旧版 Bash 写入目标适配定位失败');
      const legacyParse = input.slice(legacyParseStart, legacyParseEnd)
        .replace('candidates: list[str] = []', 'candidates: list[tuple[str, bool]] = []')
        .replace('candidates.append(m.group(1))', 'candidates.append((m.group(1), False))')
        .replace('candidates.append(args[-1])', 'candidates.append((args[-1], literal))')
        .replaceAll('candidates.extend(args)', 'candidates.extend((arg, literal) for arg in args)')
        .replace('for raw in candidates:', 'for raw, literal in candidates:')
        .replace(String.raw`        raw = raw.strip().strip("'\"")`, String.raw`        if not literal:
            raw = raw.strip().strip("'\"")`);
      input = input.slice(0, legacyParseStart) + legacyParse + input.slice(legacyParseEnd);
    }
    input = input.replace('def eligible_project_write(', 'def legacy_eligible_project_write(')
      .replace('def confirm_simple_bash_write(', 'def legacy_confirm_simple_bash_write(');
    replace("def resolve_from(", nativeWriteApproval + "def resolve_from(");
    const handoffSupport = String.raw`
def native_handoff_roots(context):
    if not isinstance(context, dict) or context.get("turn_id") != data.get("turn_id"):
        return ()
    if context.get("active_permission_profile") != {"id": ":workspace"}:
        return ()
    policy = context.get("file_system_sandbox_policy")
    if not isinstance(policy, dict) or policy.get("kind") != "restricted":
        return ()
    return tuple(
        Path(entry["path"]["path"]) for entry in policy.get("entries", [])
        if entry.get("access") == "write" and entry.get("path", {}).get("type") == "path"
        and isinstance(entry["path"].get("path"), str)
        and Path(entry["path"]["path"]).parts[-2:] == (".tmp", "cross-project")
    )


def handoff_target_allowed(target, raw, messages):
    if not messages or _INVALID_USER in messages or raw != target or is_relative_to(target, PERSONALWIKI_ROOT):
        return False
    if not any(root.is_absolute() and root.resolve() == root and is_relative_to(target, root) for root in _handoff_roots):
        return False
    if any(is_forbidden_path(part) or part.name.lower() in {".agents", ".codex", ".aws"} for part in (target, *target.parents)):
        return False
    try:
        if target.is_file() and target.stat().st_nlink != 1:
            return False
    except OSError:
        return False
    return approval_target_not_excluded(target, messages)


def approval_target_not_excluded(target, messages):
    revoked = _handoff_revoked or any(target == Path(path) or Path(path) in target.parents for path in _handoff_exclusions)
    if revoked and not (_authorization_active and str(target.resolve()) in _authorization_paths):
        return False
    if not messages or _INVALID_USER in messages:
        return False
    for message in messages:
        for clause in authorization_clauses(direct_authorization_text(message)):
            if re.search(r"不要|不允许|不修改|不改|不写|排除|只读|禁止", clause) and not _QUESTION_RE.search(clause):
                paths = authorization_paths(clause)
                literal = clause.replace("~/", str(Path.home()) + "/")
                if not paths or str(target) in literal or str(target) not in without_excluded({str(target)}, paths):
                    return False
    return True


def simple_handoff_target(command):
    if re.search(r"[;&|<>\x60$*?\[\]\n\r\\(){}]", command):
        return None
    try:
        args = shlex.split(command)
    except ValueError:
        return None
    if args[:2] in (["mkdir", "-p"], ["/bin/mkdir", "-p"]):
        args = [args[0], *args[2:]]
    if len(args) == 2 and args[0] in ("mkdir", "/bin/mkdir", "touch", "/usr/bin/touch"):
        target = Path(args[1])
        if target.is_absolute() and target.parts.count("cross-project") == 1 and target.resolve() == target:
            return target
    return None


def patch_handoff_allowed(target, messages):
    if tool_name != "apply_patch" or re.search(r"^\*\*\* (?:Delete File|Move to):", patch_text, re.M):
        return False
    literals = [cwd / Path(raw).expanduser() for raw in _seen_paths if resolve_from(cwd, raw) == target]
    return bool(literals) and all(handoff_target_allowed(target, literal, messages) for literal in literals)
`;
    // The runner pins TMPDIR to its verified session state. Asking tempfile to
    // enumerate fallbacks also calls getcwd(), which can stall in business folders.
    replace('for raw_base in ("/tmp", tempfile.gettempdir()):', 'for raw_base in ("/tmp", os.environ["TMPDIR"]):');
    replace('            bases.append(Path(raw_base).resolve())', '            if Path(raw_base).is_absolute():\n                bases.append(Path(raw_base).resolve())');
    const start = input.indexOf('def extract_user_text(event: dict) -> str:');
    const end = input.indexOf('\n\ndef update_capture_scope(', start);
    if (start < 0 || end < 0) throw new Error('授权消息适配定位失败');
    input = input.slice(0, start) + nativeSkillParser + `


_INVALID_USER = "（本人消息来源无法核对，拒绝授权）"
_authorization_paths = set()
_authorization_active = False
_handoff_roots = ()
_handoff_revoked = False
_handoff_exclusions = set()
${handoffSupport}


def extract_user_text(event: dict) -> str:
    if not isinstance(event, dict) or event.get("isMeta") is True:
        return ""
    # Native response items carry the original content boundary. Derived event
    # summaries and tool/attachment text cannot stand in for direct user speech.
    payload = event.get("payload", {})
    if event.get("type") != "response_item" or not isinstance(payload, dict):
        return ""
    if payload.get("type") != "message" or payload.get("role") != "user":
        return ""
    content = payload.get("content")
    if not isinstance(content, list) or not content or not all(isinstance(item, dict) for item in content):
        return _INVALID_USER
    text = content[0].get("text")
    if content[0].get("type") != "input_text" or not isinstance(text, str):
        return _INVALID_USER
    metadata = payload.get("internal_chat_message_metadata_passthrough", {})
    if not isinstance(metadata, dict):
        return _INVALID_USER
    kinds = metadata.get("content_item_kinds")
    if (kinds == ["environments.environment_context"] and len(content) == 1
            and text.strip().startswith("<environment_context>")
            and text.strip().endswith("</environment_context>")):
        return ""
    if loaded_native_skill(text) and len(content) == 1 and (kinds is None or kinds == ["skills.selected_skill_instructions"] or kinds == ["user.text"]):
        return ""
    if text.lstrip().startswith("<skill>"):
        return _INVALID_USER
    if kinds is not None and (not isinstance(kinds, list) or len(kinds) != len(content) or not kinds or kinds[0] != "user.text" or any(kind not in ("user.text", "user.image", "user.mention") for kind in kinds)):
        return _INVALID_USER
    if kinds is None and len(content) != 1:
        return _INVALID_USER
    return text.strip() or _INVALID_USER


def direct_authorization_text(text):
    lines, fenced = [], False
    for line in text.splitlines():
        stripped = line.lstrip()
        if not fenced and re.search(r"(?:原文|材料|报告|引用|示例|例句|以下内容)[：:]\\s*$", stripped):
            break
        if stripped.startswith(("~~~", "\x60\x60\x60")):
            fenced = not fenced
            continue
        if not fenced and not stripped.startswith(">") and not re.match(r"(?:报告原文|引用|示例|例句|材料)[：:]", stripped):
            lines.append(line)
    return "\\n".join(lines)


def authorization_paths(text, *, literal=False):
    # Exact files only. A folder, a glob, or a referenced list file never grants
    # implicit access to its descendants or contents.
    if literal:
        values = [text]
    else:
        quoted = r"\x60([^\x60\\r\\n]*)\x60"
        unquoted = r"(?<![\\w/])((?:/|~/)[^\x60\\s，。；！？、,;!?：:<>\\\"'“”「」]+)"
        values = [code or bare for code, bare in re.findall(quoted + "|" + unquoted, text)]
    return {str(Path(value).expanduser().resolve()) for value in values
            if value.startswith(("/", "~/")) and not any(char in value for char in "*?[]")}


def authorization_clauses(text):
    # A code span is one path even when it contains punctuation.
    return re.findall(r"(?:\x60[^\x60\\r\\n]*\x60|[^\x60，。；！？、,;!?\\r\\n])+[，。；！？、,;!?]?", text)


def without_excluded(paths, excluded):
    return {file for file in paths if not any(Path(file).is_relative_to(Path(parent)) for parent in excluded)}


def approval_clauses(text):
    negative = re.compile(r"(?:不|勿|莫|没|未|别|先不|暂不)")
    for clause in authorization_clauses(direct_authorization_text(text)):
        if _is_negative_or_question(clause, negative):
            continue
        clause = clause.strip().rstrip("，。；！？、,.;!?")
        if re.fullmatch(r"允许(?:你)?写入(?:并)?执行(?:啊|吧)?", clause):
            yield clause
            continue
        # Approval is an instruction, not a mention or explanation of a phrase.
        if re.match(r"^(?:请)?(?:现在|本轮|本次)?(?:明确)?(?:" + "|".join(map(re.escape, AUTH_WORDS)) + r")(?=$|[\\s/\x60~]|的吧$|吧$|上述|以上|这些|这[0-9一二两三四五六七八九十]|本轮|本次)", clause):
            yield clause


def authorization_file_count(value):
    return int(value) if value.isdecimal() else "零一二三四五六七八九十".index(value.replace("两", "二"))


_GROUPED_AUTHORIZATION_START = r"^\\s*(?:(?:本轮|本次)?(?:落地|修改|写入)只涉及以下|请授权修改以下)"


def proposed_authorization_paths(text):
    text = direct_authorization_text(text)
    paths = set()
    for line in text.splitlines():
        # A proposal must actually list files and explain their changes. Prose
        # references and exclusions are not an approved file list.
        match = re.fullmatch(r"\\s*(?:[-*]|[0-9]+[.)、])\\s+(?:\x60([^\x60]+)\x60|((?:/|~/)[^\x60：:]+?))\\s*[：:]\\s*(.+)", line)
        if match and not re.search(r"不要|不修改|不改|不写|排除|只读|禁止", match[3]):
            paths.update(authorization_paths(match[1] or match[2], literal=True))
    groups = list(re.finditer(
        _GROUPED_AUTHORIZATION_START + r"(?:(\\d+|[一二两三四五六七八九十])[个份])?文件(?:的|[，,]\\s*)([^\\r\\n：:]+)[：:]\\s*\\n"
        r"((?:\\s*[-*]\\s+\\x60(?:/|~/)[^\\x60\\r\\n]+\\x60[^\\S\\r\\n]*\\n)+)\\s*(?:请回复|可直接回复)「(?:授权写入|授权修改|允许修改|批准修改)[^」\\r\\n]*」",
        text, re.M,
    ))
    if len(re.findall(_GROUPED_AUTHORIZATION_START, text, re.M)) != len(groups):
        return set()
    if not groups:
        return paths
    if len(groups) != 1 or paths:
        return set()
    count, purpose, rows = groups[0].groups()
    listed = re.findall(r"\\x60([^\\x60\\r\\n]+)\\x60", rows)
    expected = len(listed) if not count else authorization_file_count(count)
    if len(listed) != expected or re.search(r"不要|不修改|不改|不写|排除|只读|禁止|暂缓|暂不|无需", purpose):
        return set()
    for raw in listed:
        path = Path(raw).expanduser()
        if path.resolve() != path or path.is_dir():
            return set()
        paths.update(authorization_paths(raw, literal=True))
    return paths if len(paths) == expected else set()


def manifest_proposal(text):
    if not re.search(r"确认|授权|允许", text):
        return None
    matches = re.findall(r"\\[[^\\]\\n]*(?:文件清单|修改清单|授权清单|范围清单)[^\\]\\n]*\\]\\(<?((?:/|~/)[^)<>\\n]+)>?\\)", text)
    if len(matches) != 1:
        return None
    hashes = re.findall(r"(?:SHA-256|sha256|摘要)\\s*[=:：]\\s*([a-f0-9]{64})", text)
    return (matches[0], hashes[0] if len(hashes) == 1 else None)


def checked_manifest(raw_path, expected):
    target = Path(raw_path).expanduser()
    if not target.is_absolute() or target.resolve() != target or is_forbidden_path(target):
        raise ValueError("清单路径不是可核验的普通来源")
    if any(part.is_symlink() for part in (target, *target.parents)):
        raise ValueError("清单来源包含符号链接")
    if not re.fullmatch(r"[a-f0-9]{64}", expected or ""):
        raise ValueError("清单缺少批准前的固定摘要")
    with target.open("rb") as stream:
        raw = stream.read(1_000_001)
    if len(raw) > 1_000_000 or hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("清单内容已变化或超过读取上限")
    document = json.loads(raw, object_pairs_hook=unique_object)
    entries = document.get("write_targets", document.get("files"))
    if not isinstance(entries, list) or not 1 <= len(entries) <= 500:
        raise ValueError("清单必须列出具体文件及改动说明")
    paths = set()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not isinstance(entry.get("purpose", entry.get("change")), str) or not entry.get("purpose", entry.get("change")).strip():
            raise ValueError("清单文件缺少路径或改动说明")
        file = Path(entry["path"]).expanduser()
        if not file.is_absolute() or str(file) != str(file.resolve()) or file.is_dir() or any(char in str(file) for char in "*?[]") or is_forbidden_path(file) or str(file) in paths:
            raise ValueError("清单包含目录、重复项或不可授权的文件路径")
        paths.add(str(file))
    excluded = document.get("explicitly_excluded", [])
    if not isinstance(excluded, list) or any(not isinstance(item, str) for item in excluded):
        raise ValueError("清单排除项格式无效")
    excluded_paths = set()
    for item in excluded:
        # A bare path in JSON is a complete value, including internal spaces.
        excluded_paths.update(authorization_paths(item, literal=item.startswith(("/", "~/"))))
    paths = without_excluded(paths, excluded_paths)
    if not paths:
        raise ValueError("清单没有可授权文件")
    return paths


def output_documents(value, depth=0, successful=False):
    if depth > 8:
        return
    if isinstance(value, str):
        try:
            yield from output_documents(json.loads(value), depth + 1, successful)
        except (ValueError, TypeError):
            return
    elif isinstance(value, list):
        for item in value:
            yield from output_documents(item, depth + 1, successful)
    elif isinstance(value, dict):
        if "exit_code" in value and value["exit_code"] != 0:
            return
        successful = successful or value.get("exit_code") == 0
        if successful:
            yield value
        for key in ("text", "output", "content"):
            yield from output_documents(value.get(key), depth + 1, successful)


def receipt_read_path(payload, cwd):
    # Legacy native evidence may contain a source digest receipt. Only an actual
    # successful read is data evidence; its user_text field never grants consent.
    code = payload.get("input", payload.get("arguments", ""))
    if not isinstance(code, str):
        return None
    match = re.search(r'\\bcmd\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")', code)
    try:
        command = json.loads(match[1]) if match else json.loads(code).get("cmd", "")
        tokens = shlex.split(command)
        if len(tokens) != 2 or tokens[0] != "cat":
            return None
        file = Path(tokens[1]).expanduser()
        if not file.is_absolute():
            file = Path(cwd) / file
        if file.name != "authorization.json":
            return None
        return file.resolve().parent
    except (ValueError, TypeError, AttributeError):
        return None


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("原生记录存在重复字段")
        result[key] = value
    return result


def scope_ended(text):
    value = direct_authorization_text(text)
    if re.search(r"另起|另一个任务|新任务|换个任务", value):
        return True
    for clause in authorization_clauses(value):
        leading = r"^\\s*(?:但是|但|不过)?(?:请)?(?:先|暂时)?"
        if re.match(leading + r"(?:撤销|取消|暂停|停止|只读)", clause):
            return True
        if re.match(leading + r"(?:别做|(?:不要|不允许|别|不再)(?:你)?(?:再)?(?:写入|写|修改|改|执行|做)|先不[写改做])", clause) and not authorization_paths(clause):
            return True
    return False


def scoped_continuation(text):
    value = direct_authorization_text(text).strip()
    first = re.split(r"[，。；\\n]", value, maxsplit=1)[0]
    if scope_ended(value):
        return False
    for clause in re.findall(r"[^，。；！？、,;!?\\n]+[，。；！？、,;!?]?", value):
        if not _QUESTION_RE.search(clause) and re.fullmatch(r"(?:请|你)?(?:处理|修复)一下[，。；！,;!]?", clause.strip()):
            prefix = value[:value.index(clause)].strip("，。；、,; \\n")
            if prefix in ("", "这个问题", "这个问题如果要修复"):
                return True
    # Only an unambiguous reference to this approved task may inherit its scope.
    # A named or changed object needs a fresh, explicit file-scope approval.
    return not _QUESTION_RE.search(first) and bool(re.fullmatch(r"(?:你就|那就|请|就)?继续(?:执行|做|处理|完成|修复|上传到?)?(?:(?:原定|刚才|上述|已批准)的?(?:任务|工作|范围|修复)|(?:这个|这次|这批)(?:任务|工作|修复)?|(?:任务|工作|修复|商品上传)的这个)?(?:吧|下去)?", first))


def recent_user_messages(transcript_path: str, limit: int = 40) -> list[str]:
    global _authorization_paths, _authorization_active, _handoff_roots, _handoff_revoked, _handoff_exclusions
    _authorization_paths = set()
    _authorization_active = False
    _handoff_roots = ()
    _handoff_revoked = False
    _handoff_exclusions = set()
    messages, proposal, manifest, receipts, calls = [], set(), None, {}, {}
    approved_manifest, exclusions = None, set()
    proposal_grouped = False
    accepted = None
    native_cwd = str(cwd)
    try:
        with Path(transcript_path).open(encoding="utf-8") as stream:
            for line in stream:
                if not line.strip():
                    continue
                event = json.loads(line, object_pairs_hook=unique_object)
                payload = event.get("payload", {})
                if event.get("type") == "turn_context" and isinstance(payload, dict):
                    native_cwd = payload.get("cwd", native_cwd)
                    if payload.get("turn_id") == data.get("turn_id"):
                        _handoff_roots = native_handoff_roots(payload)
                if event.get("type") == "response_item" and isinstance(payload, dict):
                    if payload.get("type") in ("custom_tool_call", "function_call"):
                        source = receipt_read_path(payload, native_cwd)
                        if source and manifest:
                            if payload.get("call_id") in calls:
                                raise ValueError("清单来源读取身份重复")
                            calls[payload.get("call_id")] = source
                    if payload.get("type") in ("custom_tool_call_output", "function_call_output") and payload.get("call_id") in calls:
                        for document in output_documents(payload.get("output")):
                            digest = document.get("manifest_sha256")
                            if isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest):
                                receipts[calls[payload["call_id"]]] = digest
                if event.get("type") == "response_item" and isinstance(payload, dict) and payload.get("type") == "message" and payload.get("role") == "assistant":
                    assistant_text = content_text(payload.get("content"))
                    listed = proposed_authorization_paths(assistant_text)
                    referenced = manifest_proposal(assistant_text)
                    grouped = re.search(_GROUPED_AUTHORIZATION_START, direct_authorization_text(assistant_text), re.M)
                    if grouped and referenced:
                        listed, referenced = set(), None
                    if listed or referenced or grouped:
                        if (listed, referenced) != (proposal, manifest):
                            receipts, calls = {}, {}
                            accepted = None
                        proposal, manifest = listed, referenced
                        proposal_grouped = bool(grouped)
                text = extract_user_text(event)
                if text:
                    messages.append(text)
                    messages = messages[-limit:]
                    continuing = scoped_continuation(text)
                    changed_continuation = re.match(r"^(?:你就|那就|请|就)?继续", direct_authorization_text(text).strip()) and not continuing
                    ended = text == _INVALID_USER or scope_ended(text) or changed_continuation
                    if ended:
                        _handoff_revoked = True
                        accepted = None
                        proposal, manifest, receipts, calls = set(), None, {}, {}
                        proposal_grouped = False
                    current_exclusions = set()
                    for clause in authorization_clauses(direct_authorization_text(text)):
                        if re.search(r"不要|不允许|不修改|不改|不写|排除|只读|禁止", clause):
                            current_exclusions.update(authorization_paths(clause))
                    _handoff_exclusions.update(current_exclusions)
                    if accepted and current_exclusions:
                        paths, source, excluded = accepted
                        accepted = (paths, source, excluded | current_exclusions)
                    if continuing and accepted and not ended:
                        paths, approved_manifest, excluded = accepted
                        _authorization_paths, exclusions = set(paths), set(excluded)
                        _authorization_active = True
                        continue
                    approvals = list(approval_clauses(text))
                    if not approvals:
                        proposal, manifest, receipts, calls = set(), None, {}, {}
                        proposal_grouped = False
                    direct = set().union(*(authorization_paths(clause) for clause in approvals))
                    if manifest and approvals:
                        source, expected = manifest
                        expected = expected or receipts.get(Path(source).expanduser().parent)
                        manifest_paths = checked_manifest(source, expected) if expected else set()
                    else:
                        manifest_paths = set()
                    scoped = manifest_paths if manifest else proposal
                    numbered = [
                        match for clause in approvals
                        if (match := re.search(r"(?:以上|上述|这)(\\d+|[一二两三四五六七八九十])[个份]\\s*(文件|[\\w.-]+\\.[\\w-]+)(?:啊|吧)?$", clause))
                    ]
                    if ((direct and proposal_grouped and not direct <= proposal)
                            or any(authorization_file_count(match[1]) != len(scoped)
                                   or match[2] != "文件" and any(Path(file).name != match[2] for file in scoped)
                                   for match in numbered)):
                        _authorization_paths, _authorization_active = set(), False
                        approved_manifest, accepted = None, None
                        proposal, manifest, receipts, calls = set(), None, {}, {}
                        proposal_grouped = False
                        continue
                    _authorization_paths, approved_manifest, exclusions = direct or scoped, None, current_exclusions
                    if not direct and manifest and manifest_paths:
                        approved_manifest = (source, expected)
                    _authorization_active = not ended and bool(approvals)
                    if _authorization_active and (_authorization_paths or approved_manifest and approved_manifest[1]):
                        accepted = (set(_authorization_paths), approved_manifest, set(exclusions))
        if approved_manifest:
            _authorization_paths = checked_manifest(*approved_manifest)
        _authorization_paths = without_excluded(_authorization_paths, exclusions)
    except (OSError, ValueError, TypeError, AttributeError) as error:
        _authorization_paths = set()
        _authorization_active = False
        print("授权来源或清单核对失败：" + str(error), file=sys.stderr)
        return [_INVALID_USER]
    return messages
` + input.slice(end);
    replace('IS_CODEX_ENV = os.environ.get("CODEX", "") == "1"', 'AUTH_WORDS = (*AUTH_WORDS, "允许修改")\nIS_CODEX_ENV = os.environ.get("CODEX", "") == "1"');
    const authStart = input.indexOf('def has_explicit_authorization(messages: list[str]) -> bool:');
    const authEnd = input.indexOf('\n\ndef is_forbidden_path(', authStart);
    if (authStart < 0 || authEnd < 0) throw new Error('授权判断适配定位失败');
    input = input.slice(0, authStart) + 'def has_explicit_authorization(messages: list[str], target: Path) -> bool:\n    return _authorization_active and str(target.resolve()) in _authorization_paths\n' + input.slice(authEnd);
    if (modernSource) {
    replace('for _wt in _extract_bash_write_targets(_cmd, cwd, _bash_literals):', '_bash_messages = recent_user_messages(data.get("transcript_path", "") or "")\n    _handoff_bash = simple_handoff_target(_cmd)\n    _native_write = simple_write_shape(_cmd)\n    for _wt in ([resolve_from(cwd, str(_native_write[0]))] if _native_write else [_handoff_bash] if _handoff_bash else _extract_bash_write_targets(_cmd, cwd, _bash_literals)):');
    const sourceHandoffStart = input.indexOf('        if (is_simple_handoff_command(_cmd)');
    const sourceHandoffEnd = input.indexOf('        # /dev/null', sourceHandoffStart);
    if (sourceHandoffStart < 0 || sourceHandoffEnd < 0) throw new Error('来源交接适配定位失败');
    input = input.slice(0, sourceHandoffStart) + input.slice(sourceHandoffEnd);
    replace('        if _bash_scope is None:\n            _bash_scope = cross_project_scope(data.get("transcript_path", "") or "")\n        if _wt in _bash_scope:\n            continue\n        if confirm_simple_bash_write(_cmd, _wt, _bash_literals[_wt]):',
      '        if has_explicit_authorization(_bash_messages, _wt) or (_handoff_bash == _wt and handoff_target_allowed(_wt, _handoff_bash, _bash_messages)):\n            continue\n        if confirm_simple_bash_write(_cmd, _wt, _bash_messages, _native_write):');
    } else {
      replace('for _wt in _extract_bash_write_targets(_cmd, cwd):', '_handoff_bash = simple_handoff_target(_cmd)\n    _native_write = simple_write_shape(_cmd)\n    for _wt in ([resolve_from(cwd, str(_native_write[0]))] if _native_write else [_handoff_bash] if _handoff_bash else _extract_bash_write_targets(_cmd, cwd)):');
      replace('if has_explicit_authorization(_bash_messages):', 'if has_explicit_authorization(_bash_messages, _wt) or (_handoff_bash == _wt and handoff_target_allowed(_wt, _handoff_bash, _bash_messages)) or confirm_simple_bash_write(_cmd, _wt, _bash_messages, _native_write):');
    }
    const bashDenyStart = input.indexOf('        emit_stderr_summary(\n            "block", "bash-cross-project-write",');
    const bashDenyEnd = input.indexOf('\n# ── Bash 通用跨项目写入检测结束', bashDenyStart);
    if (bashDenyStart < 0 || bashDenyEnd < 0) throw new Error('Bash 跨项目拒绝提示适配定位失败');
    input = input.slice(0, bashDenyStart) + [
      '        emit_stderr_summary("block", "bash-cross-project-write", f"写入 {_wt}，超出项目边界【{_project_root}】。", "先核对实际写入路径。")',
      '        block(f"检测到跨项目写入【{_wt}】，超出当前项目【{_project_root}】。"',
      '              "这条命令未执行。先核对实际写入路径，拆开可独立执行的同项目步骤并继续。"',
      '              "确需跨项目写入时，将它拆成可预览的单项写入并走本次授权卡。若仍无法核对完整改动，列出具体目标等待确认。"',
      '              "其余工作继续，回复中交付已核实的产物，并说明仍受阻的步骤。")'
    ].join('\n') + input.slice(bashDenyEnd);
    replace('or has_explicit_authorization(messages)):', 'or has_explicit_authorization(messages, target)):');
    if (modernSource) replace('approved_paths = cross_project_scope(data.get("transcript_path", "") or "")', 'approved_paths = _authorization_paths if _authorization_active else set()');
    else replace('if has_explicit_authorization(messages):\n    allow()\n\n', '');
    replace('    if check_write_authorization(_target, "cross-project"):', '    if patch_handoff_allowed(_target, messages) or has_explicit_authorization(messages, _target) or check_write_authorization(_target, "cross-project"):');
    if (modernSource) {
    const patchHandoffStart = input.indexOf('    if (_target in _handoff_literals');
    const patchHandoffEnd = input.indexOf('    if is_relative_to(cwd, echo_root)', patchHandoffStart);
    if (patchHandoffStart < 0 || patchHandoffEnd < 0) throw new Error('补丁交接来源定位失败');
    input = input.slice(0, patchHandoffStart) + input.slice(patchHandoffEnd);
    const sourceConfirmStart = input.indexOf('    if IS_CODEX_ENV and tool_name in {"apply_patch", "ApplyPatch"}:');
    const sourceConfirmEnd = input.indexOf('    emit_stderr_summary(', sourceConfirmStart);
    if (sourceConfirmStart < 0 || sourceConfirmEnd < 0) throw new Error('原生补丁确认适配定位失败');
    input = input.slice(0, sourceConfirmStart) + input.slice(sourceConfirmEnd);
    }
    const denyStart = modernSource ? input.lastIndexOf('    emit_stderr_summary(') : input.lastIndexOf('    _auth_words_hint = "／".join(AUTH_WORDS)');
    const denyEnd = input.indexOf('\n\nallow()', denyStart);
    if (denyStart < 0 || denyEnd < 0) throw new Error('跨项目拒绝提示适配定位失败');
    input = input.slice(0, denyStart) + [
      '    if tool_name == "apply_patch" and confirm_patch_write(patch_text, targets, messages):',
      '        allow()',
      '    if _authorization_active and _authorization_paths:',
      '        reason = "该文件不在本轮批准的清单内。"',
      '    elif _authorization_active:',
      '        reason = "已识别明确确认，但没有绑定到本轮文件清单。"',
      '    else:',
      '        reason = "没有识别到适用于本轮清单的直接确认。"',
      '    emit_stderr_summary("block", "cross-project-write", f"写入 {_target}：{reason}", "先核对本轮文件清单及逐文件改动。")',
      '    block(f"检测到跨项目写入【{_target}】，超出当前项目【{cwd}】；{reason}")',
    ].join('\n') + input.slice(denyEnd);
    replace('os.environ.get("ECHO_WRITE_AUTH_DIR", "") or str(Path.home() / "Echo" / ".echo" / "write-authorizations")', 'os.environ["ECHO_WRITE_AUTH_DIR"]');
    const captureSources = Object.fromEntries([
      "scripts/obsidian_capture/capture.py", "scripts/obsidian_capture/types.yml", "scripts/obsidian_lint/graph.py",
      "scripts/obsidian_lint/fm_compat.py", "scripts/obsidian_lint/nx_compat.py"
    ].map(name => [name, ECHO_HOOK_FROZEN_SOURCES[name]]));
    replace('import fnmatch\n', 'import fnmatch\nimport hashlib\n');
    replace('def scoped_capture_permission(transcript_path: str, command: str):', [
      'def frozen_capture_sources_ok():',
      '    try:',
      `        pinned = ${JSON.stringify(captureSources)}`,
      '        return all(hashlib.sha256((Path.home() / "Echo" / relative).read_bytes()).hexdigest() == expected for relative, expected in pinned.items())',
      '    except OSError:',
      '        return False',
      '',
      '',
      'def scoped_capture_permission(transcript_path: str, command: str):'
    ].join('\n'));
    replace('        _CAPTURE_WRITE_SUBCOMMANDS = {"init-project", "write", "create"}', [
      '        capture_script = next((token for token in _cmd_tokens if _CAPTURE_SCRIPT_MARKER in token), "")',
      '        canonical_capture = (Path.home() / "Echo/scripts/obsidian_capture/capture.py").resolve()',
      '        invoked_capture = Path(capture_script).expanduser()',
      '        if not invoked_capture.is_absolute():',
      '            invoked_capture = Path.cwd() / invoked_capture',
      '        if not capture_script or invoked_capture.resolve() != canonical_capture:',
      '            block("Bash 窄口拦截：仅允许已核对的本机捕获程序。")',
      '        if not frozen_capture_sources_ok():',
      '            block("Bash 窄口拦截：捕获程序或依赖已变化，请先核对工作台固定来源。")',
      '        _CAPTURE_WRITE_SUBCOMMANDS = {"init-project", "write", "create"}'
    ].join('\n'));
    replace('spec = importlib.util.spec_from_file_location("echo_capture_scope_check", canonical)', [
      'frozen_root = Path(sys.argv[1]).resolve().parents[2]',
      'spec = importlib.util.spec_from_file_location("echo_capture_scope_check", frozen_root / "scripts/obsidian_capture/capture.py")'
    ].map((line, index) => index === 0 ? line : `${modernSource ? "    " : "        "}${line}`).join('\n'));
    replace('            block("Bash 窄口拦截：capture.py 写入类子命令需要 Obsidian 确认词。")',
      '            if _capture_subcommand in {"write", "create"} and confirm_capture_in_turn(_cmd, _capture_messages):\n                allow()\n            block("Bash 窄口拦截：capture.py 写入类子命令需要 Obsidian 确认词。")');
  }
  if (relative.endsWith("correction-counter.sh")) replace('state_dir = Path.home() / ".echo" / "correction-log"', 'state_dir = Path(os.environ["ECHO_CORRECTION_STATE_DIR"])');
  if (relative.endsWith("stop-source-verify.sh")) replace('dedupe_dir = os.path.expanduser("~/.echo/stop-hook-dedupe")', 'dedupe_dir = os.environ["ECHO_SOURCE_DEDUPE_DIR"]');
  if (relative.endsWith("stop-closeout-check.sh")) replace('dedupe_dir = os.environ.get(\n            "STOP_CLOSEOUT_DEDUPE_DIR",\n            os.path.expanduser("~/.echo/stop-closeout-dedupe"),\n        )', 'dedupe_dir = os.environ["STOP_CLOSEOUT_DEDUPE_DIR"]');
  if (relative.endsWith("stop-language-drift-check.sh")) {
    const start = input.indexOf('def hook_workspace_root('), end = input.indexOf('\n\ndef strip_noise', start);
    if (start < 0 || end < 0) throw new Error("语言审计适配定位失败");
    input = input.slice(0, start) + 'def hook_workspace_root(transcript_path: str) -> Path:\n    return Path(os.environ["ECHO_AUDIT_ROOT"])\n' + input.slice(end);
  }
  if (relative.endsWith("precheck-self-claim.sh")) {
    // 产品交互会话由宿主及原生回合确认执行身份，不套用开发端的强制派发流程。
    const decisionDescription = input.includes('    """计算分工建议；调用端仅提醒，真实权限检查由独立门禁负责。"""')
      ? '    """计算分工建议；调用端仅提醒，真实权限检查由独立门禁负责。"""'
      : '    """Codex 首个非轻量执行责任调用的 fail-closed 派发判定。"""';
    replace(decisionDescription, `${decisionDescription}\n    host = data.get("tuyan_execution_context", {})\n    if isinstance(host, dict) and host.get("kind") == "tuyan-conversation" and host.get("validated") is True:\n        return ""`);
    replace('def get_last_user_text(path):', nativeSkillParser + '\n\ndef get_last_user_text(path):');
    replace('text = content_text(message.get("content", []))\n                    if text:', 'text = content_text(message.get("content", []))\n                    if text and not loaded_native_skill(text):');
    replace('probe_path = Path.home() / ".echo" / "agent-id-probe.log"', 'probe_path = Path(os.environ["ECHO_RUNTIME_STATE_ROOT"]) / "agent-id-probe.log"');
    replace('log_path = root / ".echo" / "hook-violations.log"', 'log_path = Path(os.environ["ECHO_AUDIT_ROOT"]) / "hook-violations.log"');
    replace('def get_codex_subagent_evidence(path):', 'def get_tuyan_execution_evidence():\n    host = data.get("tuyan_execution_context", {})\n    return isinstance(host, dict) and host.get("kind") in ("tuyan-host", "tuyan-workflow") and host.get("validated") is True\n\n\ndef get_codex_subagent_evidence(path):');
    input = input.replaceAll('if get_codex_subagent_evidence(transcript_path):', 'if get_codex_subagent_evidence(transcript_path) or get_tuyan_execution_evidence():');
    replace('def is_subagent_context(payload):', 'def is_subagent_context(payload):\n    host = payload.get("tuyan_execution_context", {})\n    if isinstance(host, dict) and host.get("kind") in ("tuyan-host", "tuyan-workflow") and host.get("validated") is True:\n        return True');
  }
  if (relative.endsWith("pretool-skill-entry-check.sh")) {
    replace('def is_subagent_context(payload):', 'def is_subagent_context(payload):\n    host = payload.get("tuyan_execution_context", {})\n    if isinstance(host, dict) and host.get("kind") in ("tuyan-host", "tuyan-workflow") and host.get("validated") is True:\n        return True');
    // 原生选中技能注入完整正文。只有与受控来源逐字一致的正文才是规则输入；
    // 普通消息、伪造／截断的包装以及无法读取的来源仍按用户请求检查。
    replace('recent_user = []\nread_paths = []', 'recent_user = []\nread_paths = []\n' + nativeSkillParser);
    replace('        if text:\n            texts.append(text)', '        if text:\n            skill_path = loaded_native_skill(text)\n            if skill_path:\n                read_paths.append(skill_path)\n                continue\n            texts.append(text)');
  }
  if (relative.endsWith("precheck-capture-route.sh")) replace('log_path = root / ".echo" / "hook-violations.log"', 'log_path = Path(os.environ["ECHO_AUDIT_ROOT"]) / "hook-violations.log"');
  return `adapted/${relative}` === workdirCheck ? adaptWorkdirCheck(input) : input;
}
async function safePath(target: string, missing = false): Promise<void> {
  if (!path.isAbsolute(target) || path.normalize(target) !== target) throw new Error("必须使用规范绝对路径");
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error(`拒绝符号链接：${current}`); }
    catch (error) { if (missing && (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  }
}
async function read(file: string): Promise<Buffer> {
  await safePath(file);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("必须为普通文件");
    const bytes = await handle.readFile(), after = await handle.stat(), target = await fs.lstat(file);
    if (before.ino !== target.ino || before.dev !== target.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("读取期间文件变化");
    return bytes;
  } finally { await handle.close(); }
}
async function optional(file: string): Promise<Buffer | undefined> {
  try { return await read(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
async function atomic(file: string, bytes: Buffer, expected?: Buffer): Promise<void> {
  await safePath(file, true);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const old = await optional(file);
  if ((old && hash(old)) !== (expected && hash(expected))) throw new Error("并发修改冲突");
  if (old) await fs.writeFile(`${file}.backup-${randomUUID()}`, old, { flag: "wx", mode: 0o600 });
  const temporary = `${file}.tmp-${randomUUID()}`;
  await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  await safePath(file, true);
  const latest = await optional(file);
  if ((latest && hash(latest)) !== (expected && hash(expected))) throw new Error("并发修改冲突");
  await fs.rename(temporary, file);
  if (!(await read(file)).equals(bytes)) throw new Error("写入读回失败");
}
export class EchoHookPackageManager {
  readonly root: string;
  readonly managedHome: string;
  readonly settingsPath: string;
  #initializationError: Error | null = null;
  #providerAdapter?: { selected: string; binding: EchoHookBinding };
  constructor(private options: EchoHookPackageOptions) {
    for (const target of [options.appDataDir, options.adapterSourcePath, ...(options.sourceRoot ? [options.sourceRoot] : []), ...(options.pythonPath ? [options.pythonPath] : [])]) {
      if (!path.isAbsolute(target) || path.normalize(target) !== target || target.includes("\0")) throw new EchoHookPackageError("必须使用规范绝对路径");
    }
    this.root = path.join(options.appDataDir, "echo-hook-packages");
    this.managedHome = path.join(options.appDataDir, "codex");
    this.settingsPath = path.join(options.appDataDir, "echo-hook-settings.json");
  }
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = (queues.get(this.managedHome) ?? Promise.resolve()).then(operation);
    const settled = task.catch(() => undefined); queues.set(this.managedHome, settled);
    void settled.then(() => { if (queues.get(this.managedHome) === settled) queues.delete(this.managedHome); });
    return task;
  }
  async #settings(): Promise<Settings> {
    const bytes = await optional(this.settingsPath);
    if (!bytes) return { enabled: false, owned: [] };
    const settings = JSON.parse(bytes.toString()) as Settings;
    if (typeof settings.enabled !== "boolean" || !Array.isArray(settings.owned)) throw new Error("运行包设置损坏");
    return settings;
  }
  async #save(settings: Settings) { const before = await optional(this.settingsPath); await atomic(this.settingsPath, Buffer.from(JSON.stringify(settings, null, 2)), before); }
  async #client() {
    if (!this.options.getClient) throw new Error("需要内置引擎");
    const client = await this.options.getClient(), runtime = client.runtime;
    if (!runtime || runtime.source !== "bundled" || runtime.version !== CODEX_ENGINE_VERSION || path.resolve(runtime.codexHome) !== this.managedHome) throw new Error("需要固定版本内置引擎与受控目录");
    await safePath(this.managedHome);
    if (await fs.realpath(runtime.codexHome) !== this.managedHome) throw new Error("内置引擎目录发生重定向");
    return client;
  }
  async #package(sha: string, requireRuntime = true): Promise<Manifest> {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error("运行包绑定无效");
    const directory = path.join(this.root, sha), raw = await read(path.join(directory, "manifest.json"));
    if (hash(raw) !== sha) throw new Error("运行包 manifest 损坏");
    const manifest = JSON.parse(raw.toString()) as Manifest;
    if (![1, 2].includes(manifest.adapterVersion) || !isSupportedCodexEngineVersion(manifest.engineVersion) || JSON.stringify(manifest.checks) !== JSON.stringify(checksFor(manifest.adapterVersion)) || !isKnownEchoHookSourceSet(manifest.adapterVersion, manifest.sources)) throw new Error("运行包契约不匹配");
    if (typeof manifest.pythonPath !== "string" || !path.isAbsolute(manifest.pythonPath) || manifest.pythonPath.includes("\0")) throw new Error("运行包解释器路径无效");
    if (requireRuntime) await read(manifest.pythonPath);
    if ((this.options.platform ?? process.platform) === "win32") {
      if (typeof manifest.bashPath !== 'string' || !path.isAbsolute(manifest.bashPath) || manifest.bashPath.includes('\0')) throw new Error("运行包 Bash 路径无效");
      if (requireRuntime) {
        if (!this.options.bashPath || manifest.bashPath !== this.options.bashPath) throw new Error("运行包 Bash 路径不匹配");
        await read(manifest.bashPath);
      }
    }
    const required = ["runner.py", "bin/python3", ...Object.keys(manifest.sources).flatMap(relative => [`source/${relative}`, `adapted/${relative}`])].sort();
    if (!manifest.files || JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(required)) throw new Error("运行包文件清单不完整");
    for (const [relative, expected] of Object.entries(manifest.files)) {
      if (path.isAbsolute(relative) || relative.split("/").includes("..") || hash(await read(path.join(directory, relative))) !== expected) throw new Error(`运行包文件损坏：${relative}`);
    }
    return manifest;
  }
  async status(): Promise<EchoHookPackageStatus> {
    if (this.#initializationError) throw this.#initializationError;
    const settings = await this.#settings();
    let selectedChecks = checks;
    let engineVersion: CodexEngineVersion = CODEX_ENGINE_VERSION;
    if (settings.selectedSha256) {
      const selected = await this.#package(settings.selectedSha256, false);
      selectedChecks = selected.checks;
      engineVersion = selected.engineVersion;
      const registered = JSON.parse((await read(path.join(this.managedHome, "hooks.json"))).toString());
      this.#verifyOwned(registered, settings);
      if (settings.owned.filter(owned => owned.sha256 === settings.selectedSha256).length !== selectedChecks.length) throw new Error("所选运行包注册不完整");
    }
    const dependencyError = await this.#dependencies();
    const current = new Set(selectedChecks.map(check => check.id));
    return { enabled: settings.enabled, selectedSha256: settings.selectedSha256, available: !!settings.selectedSha256 && !dependencyError, unavailableReason: dependencyError ?? (!settings.selectedSha256 ? "尚未导入固定运行包" : undefined), registeredChecks: settings.owned.filter(o => o.sha256 === settings.selectedSha256).length, engineVersion, limitation: selectedChecks.length === checks.length ? "原包仅适配 Bash 与生命周期检查；结束检查保留审计模式。" : "工作流程包增加文件修改、任务派发与捕获提醒；注册不代表已触发，原生路径与 Windows 仍需按项核验，结束检查保持审计模式。", checks: [
      ...selectedChecks.map(check => ({ id: check.id, label: checkLabels[check.id]!, state: "current" as const })),
      { id: "self-claim", label: "执行派发判定", state: "pending", reason: "须核对现行业务规则" },
      { id: "capture", label: "知识捕获路由", state: "pending", reason: "原生工具匹配未验证" },
      { id: "zhifa", label: "知发流程提醒", state: "pending", reason: "旧业务规则须单独裁决" },
      { id: "sync", label: "规则与知识库同步审计", state: "pending", reason: "工作台已接入收尾、矩阵、映射配置与工程来源核对；原全量工程检查尚未迁移" },
      { id: "token-inline", label: "第三方用量记录", state: "pending", reason: "工作台原生会话用量已接入；原终端共享队列保持隔离" },
      { id: "token-status", label: "第三方状态栏", state: "pending", reason: "工作台用量与官方额度分别展示；原终端状态栏未迁入" }
    ].filter(check => check.state === "current" || !current.has(check.id)) as EchoHookPackageStatus["checks"] };
  }
  /** 仅核对固定来源字节，不导入、不换版本、不执行来源脚本。 */
  async checkSource(): Promise<EchoHookSourceCheck> {
    const settings = await this.#settings();
    if (!settings.selectedSha256) throw new EchoHookPackageError("请先导入执行检查，再核对来源");
    const manifest = await this.#package(settings.selectedSha256, false);
    const sourceRoot = this.options.sourceRoot ?? path.join(os.homedir(), "Echo");
    const files = await Promise.all(Object.entries(manifest.sources).map(async ([relative, expectedSha256]) => {
      const actualSha256 = hash(await read(path.join(sourceRoot, relative)));
      return { path: relative, expectedSha256, actualSha256, changed: actualSha256 !== expectedSha256 };
    }));
    return { selectedSha256: settings.selectedSha256, changed: files.some(file => file.changed), files };
  }
  async #dependencies(): Promise<string | undefined> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "win32") return "此平台的执行检查尚未验证";
    if (platform === "win32" && (!this.options.bashPath || !this.options.pythonPath)) return "随包 Bash 或 Python 运行资源不可用，请更新工作台";
    const python = this.options.pythonPath === undefined ? "python3" : this.options.pythonPath;
    if (!python) return "随包 Python 运行资源不可用，请更新工作台";
    try {
      if (platform === "win32") { await read(this.options.bashPath!); quoteWindowsHookArgument(this.options.bashPath!); quoteWindowsHookArgument(python); }
      await promisify(execFile)(this.options.bashPath ?? "bash", ["--version"], { timeout: 3000 }); await promisify(execFile)(python, ["-I", "-S", "-B", "--version"], { timeout: 3000 });
    }
    catch { return "Bash 或 Python 不可用；不会安装全局依赖"; }
    return undefined;
  }
  importFixedBundle(): Promise<EchoHookPackageStatus> { return this.#importBundle(1); }
  importWorkflowBundle(): Promise<EchoHookPackageStatus> { return this.#importBundle(2); }
  #importBundle(version: 1 | 2): Promise<EchoHookPackageStatus> { return this.#serial(() => this.#prepareBundle(version)); }
  async #prepareBundle(version: 1 | 2, enable = false): Promise<EchoHookPackageStatus> {
    await this.#client();
    const dependencyError = await this.#dependencies(); if (dependencyError) throw new EchoHookPackageError(dependencyError);
    const sourceRoot = this.options.sourceRoot ?? path.join(os.homedir(), "Echo");
    const executable = this.options.pythonPath === undefined ? "python3" : this.options.pythonPath;
    if (!executable) throw new EchoHookPackageError("随包 Python 运行资源不可用，请更新工作台");
    const interpreter = await promisify(execFile)(executable, ["-I", "-S", "-B", "-c", "import sys;print(sys.executable)"], { timeout: 3000 });
    const pythonPath = await fs.realpath(interpreter.stdout.trim());
    await read(pythonPath);
    const bytes: Record<string, Buffer> = {
      "runner.py": await read(this.options.adapterSourcePath),
      "bin/python3": Buffer.from(`#!/bin/sh\nexec ${quote((this.options.platform ?? process.platform) === "win32" ? bashPath(pythonPath) : pythonPath)} -I -S -B${(this.options.platform ?? process.platform) === "win32" ? " -X utf8" : ""} "$@"\n`)
    };
    const frozenSources = sourcesFor(version);
    for (const [relative, expected] of Object.entries(frozenSources)) {
      const source = await read(path.join(sourceRoot, relative));
      if (hash(source) !== expected) throw new Error(`固定来源版本变化，不支持自动信任：${relative}`);
      bytes[`source/${relative}`] = source;
      bytes[`adapted/${relative}`] = Buffer.from(adapt(relative, source.toString()));
    }
    // Recheck the frozen source after the complete read, before any package write.
    for (const [relative, expected] of Object.entries(frozenSources)) if (hash(await read(path.join(sourceRoot, relative))) !== expected) throw new Error("固定来源并发变化");
    const manifest: Manifest = { adapterVersion: version, engineVersion: CODEX_ENGINE_VERSION, pythonPath, ...((this.options.platform ?? process.platform) === "win32" ? { bashPath: this.options.bashPath! } : {}), sources: { ...frozenSources }, files: Object.fromEntries(Object.entries(bytes).map(([name, value]) => [name, hash(value)])), checks: checksFor(version) };
    const raw = Buffer.from(JSON.stringify(manifest, null, 2)), sha = hash(raw), directory = path.join(this.root, sha);
    await safePath(directory, true);
    if (await optional(path.join(directory, "manifest.json"))) await this.#package(sha);
    else {
      for (const [relative, value] of Object.entries(bytes)) {
        const target = path.join(directory, relative); await safePath(target, true); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const existing = await optional(target);
        if (existing && !existing.equals(value)) throw new Error("不可变运行包冲突");
        if (!existing) await fs.writeFile(target, value, { flag: "wx", mode: relative === "bin/python3" || (relative.startsWith("adapted/") && relative.endsWith(".sh")) ? 0o500 : 0o400 });
      }
      await fs.writeFile(path.join(directory, "manifest.json"), raw, { flag: "wx", mode: 0o400 });
      await this.#package(sha);
    }
    const settings = await this.#settings();
    await this.#register(sha, settings);
    settings.selectedSha256 = sha; if (enable) settings.enabled = true; await this.#save(settings);
    return this.status();
  }
  ensureDefault(): Promise<EchoHookPackageStatus> { return this.#serial(async () => {
    this.#initializationError = null;
    try {
      if (!(await optional(this.settingsPath))) return await this.#prepareBundle(2, true);
      const settings = await this.#settings();
      if (settings.selectedSha256) {
        const selected = await this.#package(settings.selectedSha256, false);
        if (settings.enabled && selected.engineVersion !== CODEX_ENGINE_VERSION) return await this.#prepareBundle(selected.adapterVersion, true);
        if (settings.enabled) await this.#deriveAdapter(settings.selectedSha256, selected, settings);
      }
      return await this.status();
    } catch (cause) { this.#initializationError = cause instanceof Error ? cause : new Error(String(cause)); throw this.#initializationError; }
  }); }
  async #register(sha: string, settings: Settings) {
    const target = path.join(this.managedHome, "hooks.json"), original = await optional(target);
    const tree = original ? JSON.parse(original.toString()) : {};
    if (!tree || typeof tree !== "object" || Array.isArray(tree)) throw new Error("hooks.json 结构无效");
    tree.hooks ??= {};
    if (!tree.hooks || typeof tree.hooks !== "object" || Array.isArray(tree.hooks)) throw new Error("hooks 结构无效");
    this.#verifyOwned(tree, settings);
    if (settings.owned.some(o => o.sha256 === sha)) {
      if (settings.owned.filter(o => o.sha256 === sha).length !== (await this.#package(sha)).checks.length) throw new Error("运行包注册不完整");
      return;
    }
    const manifest = await this.#package(sha);
    const definitions = manifest.checks.map(check => {
      const invocation = `${quote(manifest.pythonPath)} -I -S -B ${quote(path.join(this.root, sha, "runner.py"))} ${quote(path.join(this.root, sha))} ${quote(sha)} ${quote(check.id)}`;
      // The native shell owns Stop's unconditional audit contract even if Python/runner is absent.
      let command = check.event === "Stop"
        ? `( ${invocation} ) >/dev/null; printf '%s\\n' '{"continue":true}'; exit 0`
        : `${invocation}; echo_hook_code=$?; if [ "$echo_hook_code" -ne 0 ]; then printf '%s\\n' 'Echo check unavailable or rejected' >&2; exit 2; fi`;
      if (manifest.bashPath) {
        const native = [manifest.pythonPath, "-I", "-S", "-B", path.join(this.root, sha, "runner.py"), path.join(this.root, sha), sha, check.id].map(quoteWindowsHookArgument).join(" ");
        command = check.event === "Stop" ? `${native} >nul & echo {"continue":true} & exit /b 0` : native;
      }
      const group = { ...(check.event === "PreToolUse" ? { matcher: check.matcher ?? "Bash" } : {}), hooks: [{ type: "command", command, timeout: 30 }] };
      return { event: check.event, group, command, definitionSha256: hash(JSON.stringify(group)) };
    });
    // hooks.json may have committed before settings failed. Recover only this exact complete bundle.
    const bundleDirectory = path.join(this.root, sha);
    const existing: Owned[] = [];
    for (const [event, groups] of Object.entries(tree.hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const [index, group] of groups.entries()) {
        const matching = definitions.find(definition => definition.event === event && JSON.stringify(definition.group) === JSON.stringify(group));
        const related = Array.isArray(group?.hooks) && group.hooks.some((handler: any) => typeof handler?.command === "string" && handler.command.includes(bundleDirectory));
        if (matching) existing.push({ sha256: sha, event, index, definitionSha256: matching.definitionSha256, command: matching.command });
        else if (related) throw new Error("遗留运行包注册被修改，无法恢复管理索引");
      }
    }
    if (existing.length) {
      if (existing.length !== definitions.length || definitions.some(definition => existing.filter(owned => owned.event === definition.event && owned.definitionSha256 === definition.definitionSha256).length !== 1)) throw new Error("遗留运行包注册残缺或重复，无法恢复管理索引");
      settings.owned.push(...existing);
      return;
    }
    for (const { event, group, command, definitionSha256 } of definitions) {
      tree.hooks[event] ??= [];
      if (!Array.isArray(tree.hooks[event])) throw new Error("Hook 事件结构无效");
      const index = tree.hooks[event].length;
      tree.hooks[event].push(group);
      settings.owned.push({ sha256: sha, event, index, definitionSha256, command });
    }
    await atomic(target, Buffer.from(JSON.stringify(tree, null, 2)), original);
  }
  #verifyOwned(tree: any, settings: Settings) {
    for (const owned of settings.owned) if (hash(JSON.stringify(tree.hooks?.[owned.event]?.[owned.index]) ?? "") !== owned.definitionSha256) throw new Error("工作台注册位置被外部修改，存在冲突");
  }
  setEnabled(enabled: boolean): Promise<EchoHookPackageStatus> { return this.#serial(async () => {
    let settings = await this.#settings();
    if (enabled) {
      if (!settings.selectedSha256) throw new Error("请先导入固定运行包");
      const selected = await this.#package(settings.selectedSha256, false);
      if (selected.engineVersion !== CODEX_ENGINE_VERSION) {
        await this.#prepareBundle(selected.adapterVersion);
        settings = await this.#settings();
      } else {
        await this.#client();
        const dependencyError = await this.#dependencies(); if (dependencyError) throw new EchoHookPackageError(dependencyError);
        await this.#deriveAdapter(settings.selectedSha256, selected, settings);
      }
    }
    settings.enabled = enabled; await this.#save(settings); return this.status();
  }); }
  async configForNew(cwd: string) {
    if (this.#initializationError) throw this.#initializationError;
    const settings = await this.#settings();
    const selected = settings.enabled && settings.selectedSha256 ? await this.#package(settings.selectedSha256, false) : undefined;
    const binding: EchoHookBinding | undefined = selected ? { sha256: settings.selectedSha256!, adapterVersion: selected.adapterVersion, engineVersion: selected.engineVersion } : undefined;
    const adapted = this.#providerAdapter && this.#providerAdapter.selected === settings.selectedSha256 ? this.#providerAdapter.binding : undefined;
    return this.configForBinding(binding ? adapted ?? binding : undefined, cwd);
  }
  /** Derivation preserves frozen sources, selected checks and logical bindings;
   * application-owned execution adapters refresh in a new immutable package. */
  async #deriveAdapter(selected: string, original: Manifest, settings: Settings, updateApplication: boolean | "runner" | "workdir" = false): Promise<EchoHookBinding> {
    const dependencyError = await this.#dependencies(); if (dependencyError) throw new EchoHookPackageError(dependencyError);
    const pythonPath = this.options.pythonPath === undefined ? original.pythonPath : this.options.pythonPath ? await fs.realpath(this.options.pythonPath) : null;
    if (!pythonPath) throw new EchoHookPackageError('随包 Python 运行资源不可用，请更新工作台');
    await read(pythonPath);
    const runtimeMoved = pythonPath !== original.pythonPath || (this.options.platform ?? process.platform) === 'win32' && original.bashPath !== this.options.bashPath;
    const originalRunner = await read(path.join(this.root, selected, 'runner.py'));
    const applicationRunner = updateApplication ? await read(this.options.adapterSourcePath) : originalRunner;
    const originalCode = originalRunner.toString().replace(/((?:hook_)?binding\.get\("sha256"\)) not in \(sha, "([a-f0-9]{64})"\)/g,
      (match, comparison, parent) => parent === original.derivedFrom ? `${comparison} != sha` : match);
    const refreshRunner = !!updateApplication && originalCode !== applicationRunner.toString();
    const bytes: Record<string, Buffer> = {};
    const applicationChecks = [
      ...(updateApplication === true ? ['scripts/shared/precheck-self-claim.sh'] : []),
      ...(updateApplication && updateApplication !== "workdir" ? ['scripts/shared/pretool-cross-project-check.sh', 'scripts/shared/pretool-skill-entry-check.sh'] : [])
    ];
    for (const relative of Object.keys(original.files)) {
      bytes[relative] = refreshRunner && relative === 'runner.py' ? applicationRunner
        : runtimeMoved && relative === 'bin/python3' ? Buffer.from(`#!/bin/sh\nexec ${quote((this.options.platform ?? process.platform) === 'win32' ? bashPath(pythonPath) : pythonPath)} -I -S -B${(this.options.platform ?? process.platform) === 'win32' ? ' -X utf8' : ''} "$@"\n`)
        : updateApplication === "workdir" && relative === workdirCheck ? Buffer.from(adaptWorkdirCheck((await read(path.join(this.root, selected, relative))).toString()))
        : applicationChecks.some(name => relative === `adapted/${name}` && original.files[`source/${name}`]) ? Buffer.from(adapt(relative.slice('adapted/'.length), (await read(path.join(this.root, selected, 'source', relative.slice('adapted/'.length)))).toString()))
        : await read(path.join(this.root, selected, relative));
    }
    let sha = selected;
    if (runtimeMoved || Object.entries(bytes).some(([relative, value]) => original.files[relative] !== hash(value))) {
      // Any changed check gives the execution bundle a new SHA. The old session
      // still presents its original binding, even when runner.py was unchanged.
      const runner = bytes['runner.py']!.toString();
      const relocated = runner.replace(/((?:hook_)?binding\.get\("sha256"\)) (?:!= sha|not in \(sha, "[a-f0-9]{64}"\))/g, `$1 not in (sha, "${selected}")`);
      if (original.adapterVersion === 2 && relocated === runner && !runner.includes(`not in (sha, "${selected}")`)) throw new Error('运行包绑定适配位置无法核对');
      bytes['runner.py'] = Buffer.from(relocated);
      const manifest: Manifest = { ...original, pythonPath, ...((this.options.platform ?? process.platform) === 'win32' ? { bashPath: this.options.bashPath! } : {}), derivedFrom: selected, files: Object.fromEntries(Object.entries(bytes).map(([name, value]) => [name, hash(value)])) };
      const raw = Buffer.from(JSON.stringify(manifest, null, 2)); sha = hash(raw);
      const directory = path.join(this.root, sha); await safePath(directory, true);
      if (!await optional(path.join(directory, 'manifest.json'))) {
        for (const [relative, value] of Object.entries(bytes)) {
          const target = path.join(directory, relative); await safePath(target, true); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          const existing = await optional(target);
          if (existing && !existing.equals(value)) throw new Error('不可变运行包冲突');
          if (!existing) await fs.writeFile(target, value, { flag: 'wx', mode: relative === 'bin/python3' || relative.startsWith('adapted/') && relative.endsWith('.sh') ? 0o500 : 0o400 });
        }
        await fs.writeFile(path.join(directory, 'manifest.json'), raw, { flag: 'wx', mode: 0o400 });
      }
      await this.#package(sha); await this.#register(sha, settings);
      if (updateApplication === "workdir") settings.workdirAdapters = { ...settings.workdirAdapters, [selected]: sha };
      await this.#save(settings);
    }
    else await this.#package(sha);
    return { sha256: sha, adapterVersion: original.adapterVersion, engineVersion: original.engineVersion };
  }
  prepareConversationWorkdirAdapter(binding: EchoHookBinding): Promise<EchoHookBinding> {
    return this.#serial(async () => {
      const settings = await this.#settings();
      const original = await this.#package(binding.sha256, false);
      if (binding.adapterVersion !== 2 || binding.engineVersion !== "0.169.1" ||
          original.adapterVersion !== binding.adapterVersion || original.engineVersion !== binding.engineVersion ||
          settings.owned.filter(row => row.sha256 === binding.sha256).length !== original.checks.length) {
        throw new Error("仅能适配已完整登记的 0.169.1 会话检查包");
      }
      const python = this.options.pythonPath ?? original.pythonPath;
      if (await fs.realpath(python) !== original.pythonPath) {
        throw new Error("会话检查包的解释器位置有变化，须先完成原运行资源迁移");
      }
      return this.#deriveAdapter(binding.sha256, original, settings, "workdir");
    });
  }
  /** Startup-only adapter: preserve the selected rules and all prior bindings. */
  prepareProviderAdapter(): Promise<void> { return this.#serial(async () => {
    this.#providerAdapter = undefined;
    const settings = await this.#settings();
    if (!settings.enabled || !settings.selectedSha256) return;
    const selected = settings.selectedSha256, original = await this.#package(selected, false);
    this.#providerAdapter = { selected, binding: await this.#deriveAdapter(selected, original, settings, true) };
  }); }
  async configForProviderNew(provider: import('./ai-provider-types.js').AiProviderId, cwd: string) {
    if (provider === 'openai') return this.configForNew(cwd);
    if (this.#initializationError) throw this.#initializationError;
    const settings = await this.#settings();
    if (!settings.enabled || !settings.selectedSha256) return this.configForBinding(undefined, cwd);
    if (!this.#providerAdapter || this.#providerAdapter.selected !== settings.selectedSha256) throw new Error('任务检查适配尚未准备，请重新打开工作台。');
    return this.configForBinding(this.#providerAdapter.binding, cwd);
  }
  async validateBinding(binding: EchoHookBinding, cwd: string): Promise<void> {
    if (![1, 2].includes(binding.adapterVersion) || !isSupportedCodexEngineVersion(binding.engineVersion)) throw new Error("会话运行包版本不支持");
    if (!path.isAbsolute(cwd) || cwd.includes("\0") || !(await fs.stat(cwd)).isDirectory()) throw new Error("工作目录无效");
    const manifest = await this.#package(binding.sha256, false);
    if (manifest.adapterVersion !== binding.adapterVersion || manifest.engineVersion !== binding.engineVersion) throw new Error("会话运行包版本不支持");
    const settings = await this.#settings();
    if (settings.owned.filter(owned => owned.sha256 === binding.sha256).length !== manifest.checks.length) throw new Error("绑定运行包注册缺失");
    this.#verifyOwned(JSON.parse((await read(path.join(this.managedHome, "hooks.json"))).toString()), settings);
    await this.#serial(async () => {
      await this.#deriveAdapter(binding.sha256, await this.#package(binding.sha256, false), await this.#settings());
    });
  }
  async configForBinding(binding: EchoHookBinding | undefined, cwd: string): Promise<{ binding?: EchoHookBinding; config: Record<string, unknown> }> {
    let settings = await this.#settings();
    let execution = binding;
    if (!settings.owned.length && !binding) return { config: {} };
    if (binding) {
      if (![1, 2].includes(binding.adapterVersion) || !isSupportedCodexEngineVersion(binding.engineVersion)) throw new Error("会话运行包版本不支持");
      const manifest = await this.#package(binding.sha256, false);
      if (manifest.adapterVersion !== binding.adapterVersion || manifest.engineVersion !== binding.engineVersion) throw new Error("会话运行包版本不支持");
      const dependencyError = await this.#dependencies(); if (dependencyError) throw new EchoHookPackageError(dependencyError);
      if (settings.owned.filter(o => o.sha256 === binding.sha256).length !== manifest.checks.length) throw new Error("绑定运行包注册缺失");
      execution = await this.#serial(async () => this.#deriveAdapter(binding.sha256, await this.#package(binding.sha256, false), await this.#settings(), "runner"));
      settings = await this.#settings();
    }
    if (!path.isAbsolute(cwd) || !(await fs.stat(cwd)).isDirectory()) throw new Error("工作目录无效");
    const client = await this.#client(), target = path.join(this.managedHome, "hooks.json"), tree = JSON.parse((await read(target)).toString());
    this.#verifyOwned(tree, settings);
    const result = await client.request<any>("hooks/list", { cwds: [cwd] });
    const entry = result?.data?.find((row: any) => row.cwd === cwd);
    if (!entry || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || entry.errors.length || !Array.isArray(entry.warnings) || entry.warnings.length) throw new Error("原生 Hook 发现失败或存在冲突");
    const states: Record<string, { enabled: boolean; trusted_hash?: string }> = {};
    for (const owned of settings.owned) {
      const normalized = { PreToolUse: "pre_tool_use", UserPromptSubmit: "user_prompt_submit", Stop: "stop" }[owned.event];
      const key = `${target}:${normalized}:${owned.index}:0`;
      const found = entry.hooks.filter((hook: any) => hook.key === key);
      if (found.length !== 1 || found[0].sourcePath !== target || found[0].command !== owned.command || !/^sha256:[a-f0-9]{64}$/.test(found[0].currentHash)) throw new Error("原生定义与受控注册不匹配");
      states[key] = owned.sha256 === execution?.sha256 ? { enabled: true, trusted_hash: found[0].currentHash } : { enabled: false };
    }
    return { ...(binding ? { binding } : {}), config: { ...(binding ? { "features.hooks": true, "features.default_mode_request_user_input": true } : {}), "hooks.state": states } };
  }
}
