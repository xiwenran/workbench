#!/usr/bin/env bash
# PreToolUse Hook：极简安全硬底线（方案 A 瘦身版）
# 职责边界：
#   - 仅拦两类不可逆/高风险硬禁区：
#     1. 绝对敏感文件与底层元数据：.env*、credentials/secrets、*.key/*.pem、~/.ssh/、
#        直接写入任何项目的 .git/ 底层文件与隐藏目录下的 hooks/
#     2. Obsidian PersonalWiki 绝对隐私禁区：来源资料/个人档案/、.obsidian/、_templates/
#   - 普通跨项目写文件与经授权的常规 git add/commit/push 均交由全局规则约束，本 hook 零打扰放行。
# 输入：stdin JSON（tool_name / tool_input / cwd）
# 输出：放行时静默 exit 0；拦截时 stderr 人类摘要 + stdout {"decision":"block","reason":...}，始终 exit 0。

set -euo pipefail

INPUT=$(cat || true)
export CROSS_PROJECT_HOOK_INPUT="$INPUT"

python3 - <<'PY'
from __future__ import annotations

import fnmatch
import json
import os
import re
import shlex
import sys
from pathlib import Path

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch", "ApplyPatch"}
PERSONALWIKI_ROOT = (Path.home() / "Obsidian" / "PersonalWiki").resolve()
PERSONALWIKI_FORBIDDEN_PREFIXES = (
    "来源资料/个人档案/",
    ".obsidian/",
    "_templates/",
)

# Bash 写入信号：仅在出现明确写文件动作时检查候选路径，常规只读命令与常规 git add/commit/push 直接放行
_BASH_WRITE_RE = re.compile(
    r"(?:^|[;&|]\s*|(?:&&|\|\|)\s*)(?:sudo\s+)?"
    r"(?:cp|mv|rm|tee|touch|chmod|chown|ln|install|dd|truncate|shred)\b"
    r"|\bsed\s+-[^\s]*i"
    r"|\bperl\s+-[^\s]*i"
    r"|(?:^|[^0-9&])>>?\s*[^&\s]"
    r"|\bpython3?\b.*\b(?:open\(|write_text|write_bytes|shutil\.|os\.remove|unlink)\b"
)


def allow() -> None:
    sys.exit(0)


def block(scene: str, reason: str, action: str) -> None:
    lines = [
        f"⛔ Echo Hook 拦截 [pretool-cross-project/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)
    print(json.dumps({"decision": "block", "reason": reason}, ensure_ascii=False))
    sys.exit(0)


def is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def resolve_candidate(base: Path, raw_path: str) -> list[Path]:
    """返回字面归一化路径与 resolve 后的真实路径，防止软链接绕过。"""
    raw = raw_path.strip().strip("'\"")
    if not raw or raw.startswith("-"):
        return []
    expanded = Path(os.path.expanduser(raw))
    literal = expanded if expanded.is_absolute() else (base / expanded)
    paths = [Path(os.path.normpath(str(literal)))]
    try:
        resolved = literal.resolve()
        if resolved != paths[0]:
            paths.append(resolved)
    except OSError:
        pass
    return paths


def check_forbidden_path(target: Path) -> tuple[str, str, str] | None:
    """命中硬禁区时返回 (scene, reason, action)，否则返回 None。"""
    target_str = target.as_posix()
    name = target.name.lower()
    home = Path.home().resolve()

    if "/.git/" in target_str or target_str.endswith("/.git"):
        return (
            "forbidden-git-internals",
            f"目标路径 {target} 属于 .git/ 底层目录，禁止直接写入或修改。",
            "如需常规提交，请使用正常的 git add / commit / push 命令，不要直接改写 .git/ 内部文件。",
        )
    if any(parent.name == "hooks" and parent.parent.name.startswith(".") for parent in target.parents):
        return (
            "forbidden-hidden-hooks",
            f"目标路径 {target} 属于隐藏目录下的 hooks/ 禁区，禁止直接写入。",
            "如需修改 Echo 钩子配置，请编辑仓库内的受控配置源（如 config/gemini-hooks/ 或 config/grok-hooks/）。",
        )
    if fnmatch.fnmatch(name, ".env*"):
        return (
            "forbidden-env",
            f"目标文件 {target.name} 属于环境变量密钥文件（.env*），授权也不碰。",
            "请由用户本人手动编辑 .env* 文件。",
        )
    if "credentials" in name or "secrets" in name or name.endswith((".key", ".pem")):
        return (
            "forbidden-secret",
            f"目标文件 {target.name} 属于密钥/凭据敏感文件，授权也不碰。",
            "请由用户本人手动管理密钥与凭据文件。",
        )
    if is_relative_to(target, home / ".ssh"):
        return (
            "forbidden-ssh",
            f"目标路径 {target} 属于 ~/.ssh/ 敏感目录，授权也不碰。",
            "请由用户本人手动管理 SSH 配置与密钥。",
        )
    if is_relative_to(target, PERSONALWIKI_ROOT):
        try:
            rel = target.relative_to(PERSONALWIKI_ROOT).as_posix()
        except ValueError:
            rel = ""
        rel_slash = rel + "/"
        for prefix in PERSONALWIKI_FORBIDDEN_PREFIXES:
            if rel_slash.startswith(prefix):
                return (
                    "personalwiki-forbidden",
                    f"目标路径 {rel} 属于 PersonalWiki 隐私或系统禁区（{prefix.rstrip('/')}），禁止写入。",
                    "个人档案（保单等隐私原件）、.obsidian 与 _templates 由本人手动维护，请更换目标目录。",
                )
    return None


def extract_tool_targets(tool_name: str, tool_input: dict, cwd: Path) -> list[Path]:
    raw_paths: list[str] = []
    if tool_name in {"Write", "Edit", "MultiEdit", "NotebookEdit"}:
        for key in ("file_path", "path", "notebook_path"):
            val = tool_input.get(key)
            if isinstance(val, str) and val.strip():
                raw_paths.append(val)
    elif tool_name in {"apply_patch", "ApplyPatch"}:
        patch_text = str(tool_input.get("patch") or tool_input.get("input") or "")
        for m in re.finditer(r"^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$", patch_text, re.M):
            raw_paths.append(m.group(1).strip())
        for m in re.finditer(r"^\*\*\* Move to:\s*(.+)$", patch_text, re.M):
            raw_paths.append(m.group(1).strip())

    targets: list[Path] = []
    for raw in raw_paths:
        targets.extend(resolve_candidate(cwd, raw))
    return targets


def extract_bash_write_targets(command: str, cwd: Path) -> list[Path]:
    # 剥离 heredoc 正文（仅分析 shell 命令本身，避免 python/cat heredoc 文本里的字面量被误当路径）
    shell_part = command
    if "<<" in command and "\n" in command:
        shell_part = command.split("\n", 1)[0]
    if not _BASH_WRITE_RE.search(shell_part):
        return []
    targets: list[Path] = []
    try:
        tokens = shlex.split(shell_part, comments=False, posix=True)
    except ValueError:
        tokens = shell_part.split()

    # 跟踪简单 cd <dir> 切换基准目录
    cur_base = cwd
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "cd" and i + 1 < len(tokens):
            nxt = tokens[i + 1]
            if not nxt.startswith("-"):
                cands = resolve_candidate(cur_base, nxt)
                if cands:
                    cur_base = cands[0]
            i += 2
            continue
        # 剥离紧贴的重定向前缀，如 >/path 或 >>/path
        cleaned = re.sub(r"^[0-9&]*>>?", "", tok)
        if not cleaned or cleaned.startswith("-"):
            i += 1
            continue
        # 只对像路径或敏感文件名的 token 做判定，避免把普通参数当路径
        if (
            "/" in cleaned
            or cleaned.startswith(("~", ".env", ".git"))
            or cleaned.lower().endswith((".key", ".pem"))
            or "credentials" in cleaned.lower()
            or "secrets" in cleaned.lower()
        ):
            targets.extend(resolve_candidate(cur_base, cleaned))
        i += 1
    return targets


def main() -> None:
    raw = os.environ.get("CROSS_PROJECT_HOOK_INPUT", "")
    try:
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        allow()

    tool_name = str(data.get("tool_name") or "")
    tool_input = data.get("tool_input")
    if not isinstance(tool_input, dict):
        tool_input = {}

    cwd_raw = data.get("cwd") or data.get("working_dir") or os.getcwd()
    try:
        cwd = Path(os.path.expanduser(str(cwd_raw))).resolve()
    except OSError:
        cwd = Path.cwd()

    targets: list[Path] = []
    if tool_name in WRITE_TOOLS:
        targets = extract_tool_targets(tool_name, tool_input, cwd)
    elif tool_name == "Bash":
        command = str(tool_input.get("command") or "")
        if command:
            targets = extract_bash_write_targets(command, cwd)
    else:
        allow()

    for target in targets:
        hit = check_forbidden_path(target)
        if hit is not None:
            scene, reason, action = hit
            block(scene, reason, action)

    allow()


if __name__ == "__main__":
    main()
PY
