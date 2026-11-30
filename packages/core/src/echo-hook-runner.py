"""Bound Echo adapter. No arbitrary command or environment entry point."""
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import subprocess
import sys
import time
import queue
import threading

if os.name == "nt":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checked_path(file):
    file = Path(file)
    if not file.is_absolute() or file.resolve() != file or not file.is_file():
        raise ValueError("non-regular or redirected file")
    for part in (file, *file.parents):
        if part.is_symlink():
            raise ValueError("symlink rejected")
    return file


def checked_file(file):
    return checked_path(file).read_bytes()


def transcript_identity(file, deadline):
    """Read native identities with bounded buffers, independent of conversation body size."""
    max_record = 30_000_000
    structural = re.compile(rb'["\\{}\[\],:]')

    def read_range(stream, start, length):
        stream.seek(start)
        value = stream.read(length)
        if len(value) != length:
            raise ValueError("transcript changed during identity read")
        return value

    def record_type(stream, start, end):
        depth, key, keys, expect_key, kind = 0, None, set(), False, None
        in_string, string_start, capture = False, 0, None
        slash_at, slash_count, nonblank = -2, 0, False
        cursor = start
        while cursor < end:
            remaining_budget(deadline, "transcript identity")
            block = read_range(stream, cursor, min(65_536, end - cursor))
            nonblank = nonblank or bool(block.strip())
            for token in structural.finditer(block):
                at, char = cursor + token.start(), block[token.start()]
                if in_string:
                    if char == 92:
                        slash_count = slash_count + 1 if at == slash_at + 1 else 1
                        slash_at = at
                    elif char == 34 and not (at == slash_at + 1 and slash_count % 2):
                        in_string = False
                        if capture:
                            length = at - string_start + 1
                            if length > 4096:
                                raise ValueError("transcript record header size exceeded")
                            value = json.loads(read_range(stream, string_start, length))
                            if capture == "key":
                                if value in keys:
                                    raise ValueError("duplicate transcript record field")
                                if len(keys) >= 256:
                                    raise ValueError("transcript record header size exceeded")
                                keys.add(value)
                                key, expect_key = value, False
                            else:
                                kind, key = value, None
                    continue
                if char == 34:
                    if depth == 0:
                        raise ValueError("transcript record must be an object")
                    in_string, string_start = True, at
                    capture = ("key" if expect_key else "type" if key == "type" else None) if depth == 1 else None
                elif char in (123, 91):
                    if depth == 0 and char != 123:
                        raise ValueError("transcript record must be an object")
                    depth += 1
                    if depth > 1000:
                        raise ValueError("transcript record nesting exceeded")
                    if depth == 1:
                        expect_key = True
                elif char in (125, 93):
                    depth -= 1
                    if depth < 0:
                        raise ValueError("transcript record structure invalid")
                elif depth == 1 and char == 44:
                    expect_key = True
                elif char == 92:
                    raise ValueError("transcript record structure invalid")
            cursor += len(block)
        if not nonblank:
            return None
        if in_string or depth != 0 or not isinstance(kind, str):
            raise ValueError("transcript record type invalid")
        return kind

    def records_backwards(stream, size):
        cursor = end = size
        while cursor > 0:
            remaining_budget(deadline, "transcript identity")
            start = max(0, cursor - 65_536)
            block = read_range(stream, start, cursor - start)
            limit = len(block)
            while (index := block.rfind(b"\n", 0, limit)) >= 0:
                boundary = start + index
                if boundary + 1 < end:
                    yield boundary + 1, end
                end, limit = boundary, index
            cursor = start
        if end > 0:
            yield 0, end

    file = checked_path(file)
    with file.open("rb") as stream:
        for _attempt in range(3):
            remaining_budget(deadline, "transcript identity")
            before = os.fstat(stream.fileno())
            error, rows = None, []
            try:
                stream.seek(0)
                header = stream.readline(max_record + 1)
                if len(header) > max_record:
                    raise ValueError("transcript session identity record size exceeded")
                meta = json.loads(header)
                if not isinstance(meta, dict) or meta.get("type") != "session_meta" or not isinstance(meta.get("payload"), dict):
                    raise ValueError("transcript session identity header invalid")
                rows = [meta]
                for start, end in records_backwards(stream, before.st_size):
                    if record_type(stream, start, end) != "turn_context":
                        continue
                    if end - start > max_record:
                        raise ValueError("transcript turn identity record size exceeded")
                    row = json.loads(read_range(stream, start, end - start))
                    if not isinstance(row.get("payload"), dict):
                        raise ValueError("transcript turn identity payload invalid")
                    rows.append(row)
                    break
            except (ValueError, OSError) as cause:
                error = cause
            after, current = os.fstat(stream.fileno()), file.lstat()
            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) and (current.st_dev, current.st_ino) == (after.st_dev, after.st_ino):
                if error:
                    raise error
                return rows
        raise ValueError("transcript changed during identity check; retry operation")

def remaining_budget(deadline, stage):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("hook " + stage + " deadline exceeded")
    return remaining


def read_hook_input(deadline):
    if os.name == "nt":
        # Windows select supports sockets, not the anonymous stdin pipe.
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        result = queue.Queue(maxsize=1)
        def read_bounded():
            try:
                chunks, size = [], 0
                while True:
                    chunk = os.read(sys.stdin.fileno(), min(65_536, 3_000_001 - size))
                    if not chunk:
                        result.put(b"".join(chunks))
                        return
                    size += len(chunk)
                    if size > 3_000_000:
                        raise ValueError("hook input size exceeded")
                    chunks.append(chunk)
            except Exception as error:
                result.put(error)
        threading.Thread(target=read_bounded, daemon=True).start()
        try:
            value = result.get(timeout=remaining_budget(deadline, "input"))
        except queue.Empty:
            raise TimeoutError("hook input deadline exceeded")
        if isinstance(value, Exception):
            raise value
        return value
    chunks, size = [], 0
    fd = sys.stdin.fileno()
    while True:
        if not select.select([fd], [], [], remaining_budget(deadline, "input"))[0]:
            raise TimeoutError("hook input deadline exceeded")
        chunk = os.read(fd, min(65_536, 3_000_001 - size))
        if not chunk:
            return b"".join(chunks)
        size += len(chunk)
        if size > 3_000_000:
            raise ValueError("hook input size exceeded")
        chunks.append(chunk)


def workflow_context(app_data, link, event, context, sha, engine_version):
    execution = link.get("workflowExecution")
    if not isinstance(execution, dict) or link.get("workflowKind") not in ("text", "image") or not isinstance(link.get("taskId"), str) or not link["taskId"]:
        raise ValueError("controlled workflow contract invalid")
    if not isinstance(event.get("turn_id"), str) or not event["turn_id"] or not link.get("workflowTurnId"):
        raise ValueError("controlled workflow turn identity missing")
    # 正常用户续发不再沿用自动内容流程的执行端身份。
    if event["turn_id"] != link["workflowTurnId"]:
        return None
    binding = link.get("echoHooks", {})
    if binding.get("sha256") != sha or binding.get("adapterVersion") != 2 or binding.get("engineVersion") != engine_version:
        raise ValueError("controlled workflow hook binding mismatch")
    cwd = str((app_data / "codex-workflows").resolve())
    if any(value != cwd for value in (event.get("cwd"), link.get("cwd"), context.get("cwd"))) or context.get("turn_id") != event["turn_id"]:
        raise ValueError("controlled workflow native identity mismatch")
    if not all(isinstance(execution.get(key), str) and execution[key] and context.get(key) == execution[key] for key in ("model", "effort")):
        raise ValueError("controlled workflow actual execution mismatch")
    policy = context.get("sandbox_policy", {})
    # 固定 0.160 的 readOnly.networkAccess 默认为 false；原生日志省略该默认字段。
    if context.get("approval_policy") != "never" or policy.get("type") != "read-only" or policy.get("network_access", False) is not False:
        raise ValueError("controlled workflow permission widened")
    return {"kind": "tuyan-workflow", "validated": True, "taskId": link["taskId"], "turnId": event["turn_id"]}


def managed_execution_context(app_data, event, rows, sha, engine_version):
    """受控身份来自宿主登记及实际回合，不冒充 native subagent。"""
    index = app_data / "codex-managed-conversation-links.json"
    if not index.exists():
        return None
    raw = checked_file(index)
    if len(raw) > 10_000_000:
        raise ValueError("host task index size exceeded")
    links = json.loads(raw)
    if not isinstance(links, list):
        raise ValueError("host task index invalid")
    matched = [link for link in links if isinstance(link, dict) and link.get("threadId") == event["session_id"]]
    if len(matched) > 1:
        raise ValueError("duplicate host thread identity")
    if not matched:
        return None
    link = matched[0]
    context = next((row.get("payload", {}) for row in reversed(rows) if row.get("type") == "turn_context"), {})
    if not link.get("hostTask"):
        if link.get("workflowExecution"):
            native = next((row.get("payload", {}) for row in rows if row.get("type") == "session_meta"), {})
            if link.get("provider", "openai") not in ("openai", "deepseek") or native.get("model_provider", "openai") != link.get("provider", "openai") or link.get("workflowKind") == "image" and link.get("provider", "openai") != "openai":
                raise ValueError("controlled workflow provider mismatch")
        if link.get("workflowExecution"):
            return workflow_context(app_data, link, event, context, sha, engine_version)
        if any(key in link for key in ("preparation", "hostTask", "workflowExecution")):
            return None
        binding = link.get("echoHooks", {})
        native = next((row.get("payload", {}) for row in rows if row.get("type") == "session_meta"), {})
        if binding.get("sha256") != sha or binding.get("adapterVersion") != 2 or binding.get("engineVersion") != engine_version:
            raise ValueError("conversation hook binding mismatch")
        provider = link.get("provider", "openai")
        if provider not in ("openai", "deepseek") or native.get("model_provider", "openai") != provider:
            raise ValueError("conversation provider mismatch")
        session_cwd = link.get("cwd")
        tool_cwd = str(Path(event["cwd"]).resolve())
        shell_workdir = engine_version == "0.169.1" and event.get("hook_event_name") == "PreToolUse" and event.get("tool_name") == "Bash"
        same_turn = event.get("turn_id") and context.get("turn_id") == event["turn_id"]
        same_session_cwd = isinstance(session_cwd, str) and Path(session_cwd).is_absolute() and context.get("cwd") == session_cwd
        if not same_turn or not same_session_cwd or (tool_cwd != session_cwd and not shell_workdir):
            raise ValueError("conversation native identity mismatch")
        return {"kind": "tuyan-conversation", "validated": True, "turnId": event["turn_id"], "cwd": session_cwd}
    task = link["hostTask"]
    if not isinstance(task, dict):
        raise ValueError("host task contract invalid")
    parent = [value for value in links if isinstance(value, dict) and value.get("threadId") == task.get("parentThreadId")]
    if task.get("kind") != "tuyan-host" or task.get("status") not in ("running", "completed", "interrupted") or len(parent) != 1 or parent[0].get("hostTask") or parent[0].get("preparation"):
        raise ValueError("host task parent contract invalid")
    hook_binding = link.get("echoHooks", {})
    if hook_binding.get("sha256") != sha or hook_binding.get("adapterVersion") != 2 or hook_binding.get("engineVersion") != engine_version:
        raise ValueError("host task hook binding mismatch")
    if parent[0].get("echoHooks") != hook_binding:
        raise ValueError("host task inherited hook binding mismatch")
    if not task.get("id") or not task.get("requestId") or not task.get("parentTurnId") or not task.get("turnId") or task["parentThreadId"] == event["session_id"]:
        raise ValueError("host task identity missing")
    cwd = str(Path(event["cwd"]).resolve())
    if any(value != cwd for value in (link.get("cwd"), task.get("cwd"), parent[0].get("cwd"), context.get("cwd"))):
        raise ValueError("host task cwd mismatch")
    if not isinstance(event.get("turn_id"), str) or not event["turn_id"]:
        raise ValueError("host tool turn identity missing")
    provider = task.get("provider", "openai")
    native = next((row.get("payload", {}) for row in rows if row.get("type") == "session_meta"), {})
    if provider not in ("openai", "deepseek") or link.get("provider", "openai") != provider or parent[0].get("provider", "openai") != provider or native.get("model_provider", "openai") != provider:
        raise ValueError("host task provider mismatch")
    supported = (task.get("model") in ("gpt-6.2-sol", "gpt-6.1-sol") and task.get("effort") == "medium") if provider == "openai" else (task.get("model") in ("deepseek-flash", "deepseek-v4-pro") and task.get("effort") in ("low", "high", "max"))
    if context.get("turn_id") != task["turnId"] or event["turn_id"] != task["turnId"] or not supported or context.get("model") != task["model"] or context.get("effort") != task["effort"]:
        raise ValueError("host task actual execution mismatch")
    policy = context.get("sandbox_policy", {})
    if context.get("approval_policy") != "never":
        raise ValueError("host task approval permission widened")
    files = task.get("writableFiles")
    if not isinstance(files, list) or any(not isinstance(file, str) or not Path(file).is_absolute() or not Path(file).is_relative_to(cwd) for file in files):
        raise ValueError("host task file scope invalid")
    for file in files:
        target = Path(file)
        if target.resolve() != target or re.search(r"(?:^|[/\\])(?:\.env[^/\\]*|\.ssh|\.git|\.codex|\.claude|\.agents|[^/\\]*(?:credentials|secrets)[^/\\]*)(?:[/\\]|$)|\.(?:key|pem)$", file, re.I):
            raise ValueError("host task protected or redirected write path")
    if policy.get("network_access", False if policy.get("type") == "read-only" else None) is not False:
        raise ValueError("host task network permission widened")
    if files:
        if policy.get("type") != "workspace-write" or sorted(policy.get("writable_roots", [])) != sorted(files) or policy.get("exclude_tmpdir_env_var") is not True or policy.get("exclude_slash_tmp") is not True:
            raise ValueError("host task write permission widened")
    elif policy.get("type") != "read-only":
        raise ValueError("host task read permission widened")
    return {"kind": "tuyan-host", "validated": True, "taskId": task["id"], "parentThreadId": task["parentThreadId"], "turnId": task["turnId"]}


def main():
    deadline = time.monotonic() + 25
    if len(sys.argv) != 4:
        raise ValueError("fixed bundle, SHA and check ID required")
    root, sha, check_id = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
    raw = checked_file(root / "manifest.json")
    if digest(raw) != sha or root.name != sha:
        raise ValueError("bundle manifest mismatch")
    manifest = json.loads(raw)
    engine_version = manifest.get("engineVersion")
    if engine_version not in ("0.160.0", "0.163.0", "0.169.1"):
        raise ValueError("bundle engine version unsupported")
    for relative, expected in manifest["files"].items():
        if relative.startswith("/") or ".." in Path(relative).parts:
            raise ValueError("invalid manifest path")
        if digest(checked_file(root / relative)) != expected:
            raise ValueError("bundle code hash mismatch: " + relative)
    check = next((c for c in manifest["checks"] if c["id"] == check_id), None)
    if not check:
        raise ValueError("unknown check ID")
    raw_input = read_hook_input(deadline)
    event = json.loads(raw_input)
    # 输入自述及继承环境均不能授予宿主身份。
    event.pop("tuyan_host_task_context", None)
    event.pop("tuyan_execution_context", None)
    sid = event.get("session_id", "")
    if not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", sid):
        raise ValueError("missing or unsafe session_id")
    cwd = Path(event.get("cwd", ""))
    if not cwd.is_absolute() or not cwd.is_dir():
        raise ValueError("existing absolute cwd required")
    if event.get("hook_event_name") != check["event"]:
        raise ValueError("native event mismatch")
    if check["event"] == "PreToolUse":
        name, value = event.get("tool_name"), event.get("tool_input")
        if not isinstance(value, dict):
            raise ValueError("native tool arguments required")
        if manifest.get("adapterVersion") == 2 and name == "collaborationspawn_agent" and check_id == "self-claim":
            # Codex 0.160.0 真机输入中的命名空间名称；保留原名，仅映射同一工具。
            event["tuyan_native_tool_name"] = name
            event["tool_name"] = name = "spawn_agent"
        if name == "Bash":
            if not isinstance(value.get("command"), str):
                raise ValueError("native Bash command required")
        elif manifest.get("adapterVersion") == 2 and name == "apply_patch" and check_id in ("cross-project", "skill-entry", "self-claim", "capture"):
            patch = value.get("command")
            if not isinstance(patch, str) or not patch.startswith("*** Begin Patch\n") or not patch.rstrip().endswith("*** End Patch"):
                raise ValueError("native complete patch command required")
            if "patch" in value and value["patch"] != patch:
                raise ValueError("conflicting native patch fields")
            # 原捕获脚本使用 patch 字段；实际执行仍使用原生 command 原文。
            event["tool_input"] = {**value, "patch": patch}
        elif manifest.get("adapterVersion") == 2 and name == "spawn_agent" and check_id == "self-claim":
            if not isinstance(value.get("message", value.get("prompt")), str):
                raise ValueError("native subagent task required")
        else:
            raise ValueError("native tool outside bound check coverage")
    if check["event"] == "UserPromptSubmit" and not isinstance(event.get("prompt"), str):
        raise ValueError("native prompt required")
    session_cwd = None
    if check["event"] != "UserPromptSubmit":
        transcript = Path(event.get("transcript_path", ""))
        sessions = root.parent.parent / "codex" / "sessions"
        if not transcript.is_absolute() or not transcript.is_relative_to(sessions) or sid not in transcript.name:
            raise ValueError("managed transcript identity/path invalid")
        rows = transcript_identity(transcript, deadline)
        if not any(row.get("type") == "session_meta" and row.get("payload", {}).get("id") == sid for row in rows):
            raise ValueError("transcript session_meta mismatch")
        session_workdir_changed = engine_version == "0.169.1" and check_id == "cross-project" and name == "Bash" and any(
            row.get("type") == "turn_context" and isinstance(row["payload"].get("cwd"), str)
            and row["payload"]["cwd"] != str(cwd.resolve()) for row in rows
        )
        if manifest.get("adapterVersion") == 2 and (check_id in ("self-claim", "skill-entry") or session_workdir_changed):
            host = managed_execution_context(root.parent.parent, event, rows, sha, engine_version)
            if host:
                if event.get("tool_name") in ("spawn_agent", "Agent", "collaborationspawn_agent"):
                    sys.stdout.write('{"decision":"block","reason":"工作台受控执行末端不能再次派发任务。"}\n')
                    return 2
                event["tuyan_execution_context"] = host
            if session_workdir_changed:
                if not host or host["kind"] != "tuyan-conversation":
                    raise ValueError("conversation workdir scope unavailable")
                session_cwd = host["cwd"]
        if check["event"] == "Stop" and not event.get("turn_id"):
            # A native turn_context record is evidence, unlike fixture active.turnId.
            turns = [r.get("payload", {}).get("turn_id") for r in rows if r.get("type") == "turn_context"]
            turn = next((t for t in reversed(turns) if isinstance(t, str) and t), None)
            if not turn:
                raise ValueError("real native turn identity required")
            event["turn_id"] = turn
    state = root.parent.parent / "echo-hook-state" / sha / sid
    for relative in ("tmp", "auth", "audit", "correction-log", "source-dedupe", "closeout-dedupe"):
        target = state / relative
        for part in (target, *target.parents):
            if part.is_symlink():
                raise ValueError("state symlink rejected")
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("ECHO_", "PRETOOL_", "STOP_", "CROSS_PROJECT_", "LANG_DRIFT_", "BASH_FUNC_", "PYTHON")) and k not in ("BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS", "DEEPSEEK_API_KEY")}
    env.update(CODEX="1", PWD=str(cwd), TMPDIR=str(state / "tmp"), ECHO_RUNTIME_STATE_ROOT=str(state), ECHO_WRITE_AUTH_DIR=str(state / "auth"), ECHO_CORRECTION_STATE_DIR=str(state / "correction-log"), ECHO_SOURCE_DEDUPE_DIR=str(state / "source-dedupe"), STOP_CLOSEOUT_DEDUPE_DIR=str(state / "closeout-dedupe"), ECHO_AUDIT_ROOT=str(state / "audit"), ECHO_ACTIVE_CHECK=check_id, ECHO_NATIVE_SKILL_ROOT=str(root.parent.parent / "codex" / "skills"))
    script = root / "adapted" / check["script"]
    if session_cwd is not None:
        if b'ECHO_CONVERSATION_CWD' not in checked_file(script):
            raise ValueError("conversation workdir scope adapter unavailable")
        env["ECHO_CONVERSATION_CWD"] = session_cwd
    runtime_paths = [str(root / "bin")]
    if os.name == "nt":
        bash = manifest.get("bashPath")
        if not isinstance(bash, str):
            raise ValueError("packaged Bash required")
        checked_file(bash)
        git_root = Path(bash).parents[2]
        checked_file(git_root / "cmd/git.exe")
        runtime_paths += [str(git_root / "usr/bin"), str(git_root / "cmd")]
        # Preserve native C:/ paths in the JSON payload and Python-facing env.
        # MSYS owns conversion only for shell filesystem arguments.
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["LC_ALL"] = "C.UTF-8"
    else:
        bash = shutil.which("bash")
    env["PATH"] = os.pathsep.join(runtime_paths + [env.get("PATH", "")])
    if not bash or (os.name != "nt" and not shutil.which("python3")):
        raise ValueError("Bash/Python dependency unavailable")
    result = subprocess.run([bash, script.as_posix()], input=json.dumps(event, ensure_ascii=False), text=True, encoding="utf-8", capture_output=True, cwd=cwd, env=env, timeout=remaining_budget(deadline, "execution"))
    if len(result.stdout) + len(result.stderr) > 1_000_000:
        raise ValueError("hook output size exceeded")
    if check["event"] == "Stop":
        audit = {"check": check_id, "exitCode": result.returncode, "stdout": result.stdout, "stderr": result.stderr}
        with (state / "audit" / (check_id + ".jsonl")).open("a") as file:
            file.write(json.dumps(audit, ensure_ascii=False) + "\n")
        sys.stderr.write(result.stderr)
        sys.stdout.write('{"continue":true}\n')
        return 0
    if check_id == "push" and (result.returncode != 0 or '"block"' in result.stdout):
        sys.stderr.write("发现疑似敏感内容或扫描失败，已阻止推送，请检查本地待推送改动。\n")
        if result.returncode == 0:
            sys.stdout.write('{"decision":"block","reason":"推送检查未通过，请检查本地待推送改动。"}\n')
        return result.returncode
    sys.stdout.write(result.stdout)
    stderr = result.stderr
    if result.returncode == 2 and not stderr.strip():
        try:
            output = json.loads(result.stdout)
            stderr = output.get("reason") or output.get("hookSpecificOutput", {}).get("permissionDecisionReason") or "Echo check rejected this operation"
        except json.JSONDecodeError:
            stderr = "Echo check rejected this operation without a structured reason"
    sys.stderr.write(stderr)
    return result.returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        if len(sys.argv) == 4 and sys.argv[3] == "push":
            sys.stderr.write("执行检查不可用，操作未执行：" + str(error) + "\n")
        else:
            sys.stderr.write("Echo runtime unavailable: " + str(error) + "\n")
        if len(sys.argv) == 4 and sys.argv[3] in ("closeout", "source", "language"):
            sys.stdout.write('{"continue":true}\n')
            sys.exit(0)
        sys.exit(2)
