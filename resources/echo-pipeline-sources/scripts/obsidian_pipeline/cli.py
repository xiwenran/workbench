"""cli.py — obsidian_pipeline 统一 CLI 入口。

用法：
    python3 -m scripts.obsidian_pipeline.cli <command> [options]

22 个命令（全部默认 dry-run，仅支持 --apply 的命令才写）：
    source-object   从 URL / 文件 / 文本快照生成标准化资料对象
    route           读取标准化资料对象，输出 router 判定
    draft           根据 router 输出生成 Obsidian Markdown 草稿
    handoff         生成飞书 handoff 文件
    dedupe          根据 URL / hash / fingerprint 做重复检查
    tool-audit      输出渠道工具候选清单与失败模式
    sqlite-assess   判断是否达到 SQLite 引入条件
    retrieve        只读检索 Obsidian vault，返回候选条目和命中片段
    topic-flow      读取选题库并在确认后流转选题状态
    evidence-cases  只读召回 raw / note / 项目 changelog 证据案例
    topic-suggest   只读生成选题建议（note / compiled / published）
    topic-card-draft 从选题库选题生成图文卡片草稿
    content-draft   生成步骤 11 的统一图文卡片短文案
    course-outline  只读生成教程课程大纲（compiled / 项目经验 / SOP）
    card-render     步骤 12 guizang 配图流 preflight
    usage-artifacts 生成并落盘配图/案例/教程/发布包产出物
    publish-package 步骤 15 发布包生成流（文案 + 配图状态 + manifest）
    publish-status-suggest 生成 published 层发布状态回写建议
    publish-backfill 步骤 16 发布回写流（从发布包/显式参数生成 published 记录）
    mvp-recall      步骤 17 MVP 召回验收（只读联调）
    intake          端到端入口预览和受控写入
    apply           在用户确认后执行写入

apply 允许写入：
    - Echo 本地 fixtures / /tmp 路径（仍受命令层级规则限制，不能借 /tmp 绕过层级护栏）
    - Echo 仓库内 artifacts/tmp 或系统临时目录下的新发布包目录
    - handoff JSON / Markdown 文件
    - 工具尽调文档
    - PersonalWiki raw 草稿层（来源资料/ 和 收件箱/ 目录，仅新建不覆盖）
    - PersonalWiki note 层（资料页/、想法库/、操作/学习/、操作/工作/、决策/，仅新建不覆盖）
    - PersonalWiki topic 层（选题库/、分享/草稿/，仅直接 .md 新建不覆盖）
    - PersonalWiki published 层（分享/已发布/、复盘/，仅直接 .md 新建不覆盖）

apply 禁止：
    - 调用飞书 API
    - 删除 Obsidian 文件
    - 覆盖已存在文件
    - 写入密钥 / token
    - 写入 PersonalWiki compiled 正文层（方案/ 规范/ 认知/ 等）
    - 写入 .git / .obsidian / _templates 目录
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

# ---------------------------------------------------------------------------
# Repo root path 注入（与 obsidian_capture/capture.py 风格一致）
# ---------------------------------------------------------------------------

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

# ---------------------------------------------------------------------------
# 内部模块导入（复用 obsidian_router / obsidian_relations）
# ---------------------------------------------------------------------------

from scripts.obsidian_router.schema import StandardSourceObject, RouterOutput
from scripts.obsidian_router.route import route
from scripts.obsidian_relations.feishu_handoff import (
    build_suggest_handoff,
    build_intake_ready_handoff,
    build_lark_knowledge_payload,
    FeishuHandoffObject,
)
from scripts.obsidian_relations.published_chain import (
    build_published_guard_evidence,
    build_published_record,
    build_published_record_from_package,
    write_published_record,
)
from scripts.obsidian_pipeline.markdown_templates import generate_draft, suggest_filename
from scripts.obsidian_pipeline import capture_guard
from scripts.obsidian_pipeline.dedupe import (
    check_dedupe,
    check_dedupe_against_fixture,
    check_topic_dedupe,
    scan_vault_records,
)
from scripts.obsidian_pipeline.tool_audit import (
    render_tool_candidates_md,
    render_failure_modes_md,
)
from scripts.obsidian_pipeline.sqlite_assessment import (
    assess_sqlite_need,
    collect_vault_metrics,
    AssessmentInput,
)
from scripts.obsidian_pipeline.retrieve import retrieve
from scripts.obsidian_pipeline.topic_flow import (
    list_topic_items,
    transition_topic_status,
)
from scripts.obsidian_pipeline.topic_card_draft import generate_topic_card_draft
from scripts.obsidian_pipeline.evidence_cases import find_evidence_cases
from scripts.obsidian_pipeline.topic_suggest import suggest_topics
from scripts.obsidian_pipeline.content_draft import generate_content_draft
from scripts.obsidian_pipeline.course_outline import generate_course_outline
from scripts.obsidian_pipeline.card_render import (
    CardRenderContent,
    load_card_render_content,
    render_content_card,
)
from scripts.obsidian_pipeline.publish_package import (
    generate_publish_package,
    write_publish_package,
)
from scripts.obsidian_pipeline.usage_artifacts import (
    generate_usage_artifacts,
    write_usage_artifacts,
)
from scripts.obsidian_pipeline.publish_status_suggestion import (
    build_publish_status_suggestion,
    write_publish_status_suggestion,
)
from scripts.obsidian_pipeline.mvp_recall import run_mvp_recall_check
from scripts.obsidian_pipeline.orchestrator import run_orchestrator
from scripts.obsidian_pipeline.report_render import render_report

# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

_NOW_ISO = datetime.now(timezone.utc).isoformat()

_DEFAULT_VAULT = Path("~/Obsidian/PersonalWiki").expanduser()
_FIXTURES_DIR = _REPO_ROOT / "scripts" / "obsidian_pipeline" / "fixtures"

# ---------------------------------------------------------------------------
# 写目标白/黑名单护栏
# ---------------------------------------------------------------------------

_WRITE_WHITELIST = [
    _REPO_ROOT.resolve(),
    Path("/tmp").resolve(),
]

_PERSONAL_WIKI = Path("~/Obsidian/PersonalWiki").expanduser().resolve()

# PersonalWiki raw 草稿层白名单目录（相对于 _PERSONAL_WIKI）
# 只允许新建草稿，不允许写 compiled 正文层
_PERSONALWIKI_RAW_DRAFT_DIRS = {
    "来源资料",
    "收件箱",
}

# PersonalWiki note 层白名单目录（相对于 _PERSONAL_WIKI）
_PERSONALWIKI_NOTE_DIRS = {
    ("资料页",),
    ("来源资料", "小红书商品"),
    ("想法库",),
    ("操作", "学习"),
    ("操作", "工作"),
    ("决策",),
}

# PersonalWiki topic 层白名单目录（相对于 _PERSONAL_WIKI）
_PERSONALWIKI_TOPIC_DIRS = {
    ("选题库",),
    ("分享", "草稿"),
}

# PersonalWiki published 层白名单目录（相对于 _PERSONAL_WIKI）
_PERSONALWIKI_PUBLISHED_DIRS = {
    ("分享", "已发布"),
    ("复盘",),
}

# PersonalWiki 绝对禁区子目录（无论哪个层都不允许）
_PERSONALWIKI_BLOCKED_SUBDIRS = {".git", ".obsidian", "_templates"}

_SENSITIVE_KEYWORDS = {".env", ".key", ".pem", "credentials", "secrets"}


class WriteGuardError(Exception):
    """写目标被护栏拒绝时抛出。

    注意：故意不继承 ValueError，避免被 _check_write_target 内
    ``except ValueError`` 块（用于捕获 relative_to 控制流）意外吞掉。
    """
    pass


def _check_write_target(path: "str | Path", *, obsidian_layer: str | None = None) -> None:
    """写文件前调用：检查目标路径是否在允许范围内。

    拒绝顺序（先黑名单，再存在性，再白名单）：
    1. .git / .obsidian / _templates / 密钥文件（绝对禁区）
    2. PersonalWiki 下：只放行 raw/note/topic/published 对应白名单目录，
       compiled 正文层目录（认知/ 方案/ 规范/ 等）一律拒绝
    3. 目标文件已存在（apply 只新增，不覆盖）
    4. 不在白名单内的路径（Echo 项目或 /tmp）—— PersonalWiki 受控层已在上面放行

    命中任一拒绝条件 → 抛出 WriteGuardError。
    """
    normalized_layer = (obsidian_layer or "").strip().lower()
    if normalized_layer == "compiled":
        raise WriteGuardError(
            f"禁止自动写入 {normalized_layer} 层：{Path(path).expanduser()}\n"
            "compiled 正文层需人工处理。"
        )

    real = Path(path).expanduser().resolve()
    real_str = str(real)
    real_str_lower = real_str.lower()

    if normalized_layer == "topic":
        try:
            real.relative_to(_PERSONAL_WIKI)
        except ValueError:
            raise WriteGuardError(
                f"topic 层只允许写入 PersonalWiki 受控目录：{real}"
            )

    # --- 黑名单：绝对禁区子目录（.git / .obsidian / _templates） ---
    for blocked in _PERSONALWIKI_BLOCKED_SUBDIRS:
        if f"/{blocked}/" in real_str or real_str.endswith(f"/{blocked}"):
            raise WriteGuardError(f"禁止写入 {blocked} 目录：{real}")

    # --- 黑名单：密钥/敏感文件（路径片段大小写不敏感） ---
    for kw in _SENSITIVE_KEYWORDS:
        if kw in real_str_lower:
            raise WriteGuardError(
                f"禁止写入敏感路径（含 {kw!r}）：{real}"
            )

    # --- PersonalWiki 目录分级处理 ---
    try:
        rel = real.relative_to(_PERSONAL_WIKI)
        # 在 PersonalWiki 下：检查是否落在 raw 草稿层白名单
        parts = rel.parts
        if not parts:
            raise WriteGuardError(
                f"禁止直接写入 PersonalWiki 根目录：{real}"
            )
        top_dir = parts[0]
        is_raw_target = top_dir in _PERSONALWIKI_RAW_DRAFT_DIRS
        is_note_target = _is_personalwiki_note_target(parts)
        is_topic_target = _is_personalwiki_topic_target(parts)
        if is_raw_target and normalized_layer in {"", "raw"}:
            pass
        elif is_note_target and normalized_layer == "note":
            pass
        elif is_topic_target and normalized_layer == "topic":
            pass
        elif _is_personalwiki_published_target(parts) and normalized_layer == "published":
            pass
        else:
            allowed_dirs = sorted(_PERSONALWIKI_RAW_DRAFT_DIRS) + [
                "/".join(parts) for parts in sorted(_PERSONALWIKI_NOTE_DIRS)
            ] + [
                "/".join(parts) for parts in sorted(_PERSONALWIKI_TOPIC_DIRS)
            ] + [
                "/".join(parts) for parts in sorted(_PERSONALWIKI_PUBLISHED_DIRS)
            ]
            raise WriteGuardError(
                f"禁止写入 PersonalWiki/{top_dir}/ （当前层级不允许）：{real}\n"
                f"允许写入目录：{allowed_dirs}\n"
                "compiled 正文层需人工处理。"
            )
        # 落在草稿层白名单 → 继续做已存在检查，然后放行（不进通用白名单检查）
        if real.exists():
            raise WriteGuardError(
                f"目标文件已存在，apply 不覆盖：{real}\n"
                "请先删除目标文件或改用其他路径。"
            )
        # 草稿层白名单通过 → 直接返回（跳过通用白名单）
        return
    except ValueError:
        pass  # 不在 PersonalWiki 下，继续通用检查

    if normalized_layer == "published":
        raise WriteGuardError(
            f"published 层只允许写入真实 PersonalWiki 受控目录：{real}"
        )

    # --- 已存在检查（apply 只新增，不覆盖） ---
    if real.exists():
        raise WriteGuardError(
            f"目标文件已存在，apply 不覆盖源文件：{real}\n"
            "请先删除目标文件或改用其他路径。"
        )

    # --- 白名单：必须在 Echo 项目内或 /tmp 下 ---
    in_whitelist = False
    for allowed in _WRITE_WHITELIST:
        try:
            real.relative_to(allowed)
            in_whitelist = True
            break
        except ValueError:
            continue

    if not in_whitelist:
        raise WriteGuardError(
            f"目标路径不在允许写入范围内：{real}\n"
            f"允许写入：{[str(p) for p in _WRITE_WHITELIST]} 及 PersonalWiki raw/note/topic/published 受控层；"
            "compiled 不自动写入。"
        )


def _load_json(path_str: str, label: str = "文件") -> dict:
    p = Path(path_str)
    if not p.exists():
        _die(f"{label} 不存在: {p}")
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        _die(f"{label} JSON 解析失败: {e}")


def _die(msg: str) -> None:
    print(f"[ERROR] {msg}", file=sys.stderr)
    sys.exit(1)


def _csv_arg(value: str | None) -> list[str]:
    return [item.strip() for item in (value or "").split(",") if item.strip()]


def _print_dry_run_header(cmd: str) -> None:
    print(f"\n{'='*60}")
    print(f"  DRY-RUN: {cmd}")
    print(f"  （默认不写文件；传 --apply 才执行写入）")
    print(f"{'='*60}\n")


def _write_file(
    path: Path,
    content: str,
    apply: bool,
    label: str = "文件",
    obsidian_layer: str | None = None,
) -> None:
    """输出文件内容：dry-run 模式只打印预览，apply 模式才落盘。

    apply 模式写盘前先调用 _check_write_target(path) 做白/黑名单校验。
    """
    if apply:
        try:
            _check_write_target(path, obsidian_layer=obsidian_layer)
        except WriteGuardError as e:
            _die(str(e))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        print(f"[apply] 已写入: {path}")
    else:
        preview = content[:600]
        ellipsis = "...\n（内容已截断，传 --apply 才落盘）" if len(content) > 600 else ""
        print(f"[dry-run] 将写入: {path}\n")
        print(preview + ellipsis)


def _source_object_from_dict(d: dict) -> StandardSourceObject:
    """从 dict 恢复 StandardSourceObject（只取已知字段）。"""
    known = {
        f.name for f in StandardSourceObject.__dataclass_fields__.values()
    }
    filtered = {k: v for k, v in d.items() if k in known}
    return StandardSourceObject(**filtered)


def _is_personalwiki_note_target(parts: tuple[str, ...]) -> bool:
    """PersonalWiki note 白名单只放行目录下的直接 Markdown 新文件。"""
    if not parts or Path(parts[-1]).suffix != ".md":
        return False
    for prefix in _PERSONALWIKI_NOTE_DIRS:
        if parts[:len(prefix)] == prefix and len(parts) == len(prefix) + 1:
            return True
    return False


def _is_personalwiki_topic_target(parts: tuple[str, ...]) -> bool:
    """PersonalWiki topic 白名单只放行目录下的直接 Markdown 新文件。"""
    if not parts or Path(parts[-1]).suffix != ".md":
        return False
    for prefix in _PERSONALWIKI_TOPIC_DIRS:
        if parts[:len(prefix)] == prefix and len(parts) == len(prefix) + 1:
            return True
    return False


def _is_personalwiki_published_target(parts: tuple[str, ...]) -> bool:
    """PersonalWiki published 白名单只放行目录下的直接 Markdown 新文件。"""
    if not parts or Path(parts[-1]).suffix != ".md":
        return False
    for prefix in _PERSONALWIKI_PUBLISHED_DIRS:
        if parts[:len(prefix)] == prefix and len(parts) == len(prefix) + 1:
            return True
    return False


# ---------------------------------------------------------------------------
# 命令：source-object
# ---------------------------------------------------------------------------

def cmd_source_object(args: argparse.Namespace) -> None:
    """从参数生成 StandardSourceObject，dry-run 打印，--apply 写到 --out。"""
    _print_dry_run_header("source-object")

    # 构造 source object
    captured_at = _NOW_ISO
    title = args.title or None
    content_hash = None
    content_markdown = None

    if args.file:
        fp = Path(args.file)
        if not fp.exists():
            _die(f"--file 指定的文件不存在: {fp}")
        # 读取文件内容（用于 hash，不传原始 bytes 给 schema）
        try:
            content_markdown = fp.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            content_markdown = None
        if content_markdown:
            content_hash = hashlib.sha256(content_markdown.encode()).hexdigest()
        if not title:
            title = fp.stem

    obj = StandardSourceObject(
        intent_type=args.intent,
        source_type=args.channel or "unknown",
        source_locator=args.url or (str(args.file) if args.file else ""),
        canonical_url=args.url or None,
        fetch_state=args.fetch_state or ("raw-link" if not args.file else "fetched-text"),
        raw_level=args.raw_level or "raw-lite",
        title=title,
        author=args.author or None,
        published_at=args.published_at or None,
        captured_at=captured_at,
        language=args.language or "zh",
        content_markdown=content_markdown,
        content_hash=content_hash,
        value_hypothesis=args.value_hypothesis or None,
        user_instruction=args.user_instruction or None,
    )

    # 验证
    errors = obj.validate()
    if errors:
        print("[WARN] schema 校验警告：")
        for e in errors:
            print(f"  - {e}")

    obj_dict = obj.to_dict()
    obj_json = json.dumps(obj_dict, ensure_ascii=False, indent=2)

    print("[dry-run] StandardSourceObject 预览：\n")
    print(obj_json)

    if args.out:
        out_path = Path(args.out)
        _write_file(out_path, obj_json, apply=args.apply, label="source-object JSON")
    elif args.apply:
        _die("--apply 时必须指定 --out")


# ---------------------------------------------------------------------------
# 命令：route
# ---------------------------------------------------------------------------

def cmd_route(args: argparse.Namespace) -> None:
    """读取 source-object JSON，运行 router，输出 RouterOutput。"""
    _print_dry_run_header("route")

    if not args.source_object:
        _die("必须指定 --source-object <path>")

    d = _load_json(args.source_object, "source-object")
    obj = _source_object_from_dict(d)

    router_out = route(obj)

    ro_dict = router_out.to_dict()
    ro_json = json.dumps(ro_dict, ensure_ascii=False, indent=2)

    print("[dry-run] RouterOutput 预览：\n")
    print(ro_json)

    if router_out.should_reject_or_ask:
        print(f"\n[WARN] router 建议拒绝或追问：{router_out.reason}")

    if args.out:
        out_path = Path(args.out)
        _write_file(out_path, ro_json, apply=args.apply, label="router-result JSON")
    elif args.apply:
        _die("--apply 时必须指定 --out")


# ---------------------------------------------------------------------------
# 命令：draft
# ---------------------------------------------------------------------------

def cmd_draft(args: argparse.Namespace) -> None:
    """根据 source-object + router-result 生成 Obsidian Markdown 草稿。"""
    _print_dry_run_header("draft")

    if not args.source_object:
        _die("必须指定 --source-object <path>")

    obj_dict = _load_json(args.source_object, "source-object")
    obj = _source_object_from_dict(obj_dict)

    if args.router_result:
        ro_dict = _load_json(args.router_result, "router-result")
        ro = RouterOutput(**{
            k: v for k, v in ro_dict.items()
            if k in RouterOutput.__dataclass_fields__
        })
    else:
        # 如果没有 router-result，现场跑 router
        ro = route(obj)
        print("[info] --router-result 未指定，现场运行 router。\n")

    draft_content = generate_draft(obj, ro)
    filename = suggest_filename(obj, ro)

    print(f"[dry-run] 建议文件名: {filename}")
    print(f"[dry-run] 建议目录: {ro.candidate_target or '（未知）'}\n")

    out_path: Path | None = None
    if args.out:
        out_path = Path(args.out)
    elif args.apply:
        _die("--apply 时必须指定 --out")

    if out_path:
        normalized_layer = (ro.obsidian_layer or "").strip().lower()
        if args.apply and normalized_layer == "note":
            _validate_note_out_path_for_draft(out_path.expanduser().resolve())
            _assert_note_write_allowed(
                source_object=obj,
                route=ro.candidate_target or "",
                title=obj.title or filename,
                draft_content=draft_content,
                occurrence_count=1,
                asset_shape=ro.asset_shape,
            )
        elif args.apply and normalized_layer == "topic":
            _validate_topic_out_path_for_draft(out_path.expanduser().resolve())
            _assert_topic_write_allowed(
                source_object=obj,
                route=ro.candidate_target or "",
                title=obj.title or filename,
                draft_content=draft_content,
                occurrence_count=1,
            )
        elif args.apply and normalized_layer == "published":
            _validate_published_out_path_for_draft(out_path.expanduser().resolve())
            _assert_published_write_allowed(
                source_object=obj,
                route=ro.candidate_target or "",
                title=obj.title or filename,
                draft_content=draft_content,
                occurrence_count=1,
            )
        _write_file(
            out_path,
            draft_content,
            apply=args.apply,
            label="Obsidian 草稿 MD",
            obsidian_layer=ro.obsidian_layer,
        )
    else:
        print(draft_content[:800])
        if len(draft_content) > 800:
            print("...（内容已截断，传 --out 查看完整草稿）")


# ---------------------------------------------------------------------------
# 命令：handoff
# ---------------------------------------------------------------------------

def cmd_handoff(args: argparse.Namespace) -> None:
    """生成飞书 handoff 文件（建议态，不触发 API）。"""
    _print_dry_run_header("handoff")

    if not args.source_object:
        _die("必须指定 --source-object <path>")

    obj_dict = _load_json(args.source_object, "source-object")
    obj = _source_object_from_dict(obj_dict)

    if args.router_result:
        ro_dict = _load_json(args.router_result, "router-result")
        ro = RouterOutput(**{
            k: v for k, v in ro_dict.items()
            if k in RouterOutput.__dataclass_fields__
        })
    else:
        ro = route(obj)

    if ro.feishu_action == "none":
        print("[dry-run] router 判定 feishu_action=none，无需 handoff。")
        return

    obsidian_file = args.obsidian_file or (suggest_filename(obj, ro))
    payload = build_lark_knowledge_payload(
        title=obj.title or "",
        source_type=obj.source_type,
        canonical_url=obj.canonical_url or "",
        intent_type=obj.intent_type or "",
        asset_shape=ro.asset_shape,
        obsidian_layer=ro.obsidian_layer,
        candidate_target=ro.candidate_target,
    )
    handoff_builder = (
        build_intake_ready_handoff
        if ro.feishu_action == "intake_ready"
        else build_suggest_handoff
    )
    hobj = handoff_builder(
        obsidian_file=obsidian_file,
        reason=ro.reason,
        target_skill="lark-knowledge-intake",
        payload=payload,
    )

    print(hobj.to_markdown())

    if args.out:
        out_path = Path(args.out)
        # 支持 .json 和 .md 两种格式
        if out_path.suffix == ".md":
            content = hobj.to_markdown()
        else:
            content = hobj.to_json()
        _write_file(out_path, content, apply=args.apply, label="handoff 文件")
    elif args.apply:
        _die("--apply 时必须指定 --out")


# ---------------------------------------------------------------------------
# 命令：dedupe
# ---------------------------------------------------------------------------

def cmd_dedupe(args: argparse.Namespace) -> None:
    """根据 source-object 做去重 dry-run（只报告，不写入）。"""
    _print_dry_run_header("dedupe")

    if args.topic and args.source_object:
        _die("--topic 和 --source-object 只能二选一")

    if args.topic:
        if args.apply:
            _die("主题查重是只读命令，不支持 --apply。")
        vault_path = Path(args.fixture).expanduser() if args.fixture else (
            Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
        )
        print(f"[dry-run] 主题查重只读扫描: {vault_path}\n")
        result = check_topic_dedupe(
            args.topic,
            vault_path=vault_path,
            max_candidates=args.max_candidates,
        )
        print(result.to_markdown())
        return

    if not args.source_object:
        _die("必须指定 --source-object <path>，或使用 --topic <主题>")

    obj_dict = _load_json(args.source_object, "source-object")
    obj = _source_object_from_dict(obj_dict)

    if args.fixture:
        fixture_dir = Path(args.fixture)
        print(f"[dry-run] 使用 fixture 目录做去重检查: {fixture_dir}\n")
        vault_records = scan_vault_records(fixture_dir)
    elif args.vault:
        vault_path = Path(args.vault).expanduser()
        print(f"[dry-run] 扫描 vault: {vault_path}\n")
        vault_records = scan_vault_records(vault_path)
    else:
        print("[dry-run] 未指定 --vault 或 --fixture，使用空 vault 做演示。\n")
        vault_records = []

    from scripts.obsidian_pipeline.dedupe import check_dedupe as _check
    result = _check(obj, vault_records)

    print(result.to_markdown())
    print()
    print("YAML 格式：")
    print(result.to_yaml_str())

    # dedupe 结果只输出，不写文件（禁止 apply 写入）
    if args.apply:
        print("\n[info] dedupe 结果不支持 --apply 写入（只报告，不写入）。")


# ---------------------------------------------------------------------------
# 命令：tool-audit
# ---------------------------------------------------------------------------

def cmd_tool_audit(args: argparse.Namespace) -> None:
    """输出渠道工具候选清单与失败模式。"""
    _print_dry_run_header("tool-audit")

    candidates_md = render_tool_candidates_md()
    failures_md = render_failure_modes_md()

    if args.out:
        out_path = Path(args.out)
        _write_file(out_path, candidates_md, apply=args.apply, label="工具尽调表 MD")
        if args.failures_out:
            failures_path = Path(args.failures_out)
            _write_file(failures_path, failures_md, apply=args.apply, label="渠道失败模式 MD")
    else:
        print(candidates_md[:1000])
        if len(candidates_md) > 1000:
            print("...（工具尽调表已截断，传 --out 查看完整内容）")
        print("\n---\n")
        print(failures_md[:500])
        if len(failures_md) > 500:
            print("...（失败模式已截断）")

    if args.apply and not args.out:
        _die("--apply 时必须指定 --out")


# ---------------------------------------------------------------------------
# 命令：sqlite-assess
# ---------------------------------------------------------------------------

def cmd_sqlite_assess(args: argparse.Namespace) -> None:
    """判断是否达到 SQLite 引入条件，输出评估报告。"""
    _print_dry_run_header("sqlite-assess")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT

    inp = collect_vault_metrics(vault_path)

    print(f"[dry-run] vault 路径: {vault_path}")
    print(f"[dry-run] Markdown 文件数: {inp.md_file_count}")
    print(f"[dry-run] 估计扫描时间: {inp.estimated_scan_time_seconds:.2f}s\n")

    result = assess_sqlite_need(inp)

    print(f"[dry-run] 评估结论: {result.conclusion}\n")
    print(result.to_markdown())

    if args.out:
        out_path = Path(args.out)
        _write_file(out_path, result.to_markdown(), apply=args.apply, label="SQLite 评估报告 MD")
    elif args.apply:
        _die("--apply 时必须指定 --out")


# ---------------------------------------------------------------------------
# 命令：retrieve
# ---------------------------------------------------------------------------

def cmd_retrieve(args: argparse.Namespace) -> None:
    """只读检索 Obsidian vault，返回候选条目和命中片段。"""
    if getattr(args, "apply", False):
        _die("retrieve 是只读命令，不支持 --apply。")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = retrieve(
        args.query,
        vault_path=vault_path,
        max_candidates=args.max_candidates,
        layers=_csv_arg(args.layer),
        asset_shapes=_csv_arg(args.asset_shape),
        statuses=_csv_arg(args.status),
    )
    print(result.to_markdown())


def cmd_topic_suggest(args: argparse.Namespace) -> None:
    """只读生成选题建议。"""
    if getattr(args, "apply", False):
        _die("topic-suggest 是只读命令，不支持 --apply。")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = suggest_topics(
        args.query,
        vault_path=vault_path,
        max_suggestions=args.max_suggestions,
        max_sources=args.max_sources,
        max_candidates=args.max_candidates,
    )
    print(result.to_markdown())


def cmd_topic_flow(args: argparse.Namespace) -> None:
    """读取选题库，并在确认后更新选题状态。"""
    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    statuses = [item.strip() for item in (args.status or "").split(",") if item.strip()]
    if args.topic:
        try:
            result = transition_topic_status(
                vault_path=vault_path,
                topic_path=args.topic,
                new_status=args.new_status,
                apply=getattr(args, "apply", False),
            )
        except (FileNotFoundError, ValueError) as exc:
            _die(str(exc))
        print(result.to_markdown())
        return

    if getattr(args, "apply", False):
        _die("topic-flow 读取模式不支持 --apply；写入状态时必须同时传 --topic 与 --new-status。")
    result = list_topic_items(
        vault_path=vault_path,
        statuses=statuses,
        max_items=args.max_items,
    )
    print(result.to_markdown())


def cmd_evidence_cases(args: argparse.Namespace) -> None:
    """只读召回证据案例。"""
    if getattr(args, "apply", False):
        _die("evidence-cases 是只读命令，不支持 --apply。")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = find_evidence_cases(
        args.query,
        vault_path=vault_path,
        max_cases=args.max_cases,
        max_candidates=args.max_candidates,
    )
    print(result.to_markdown())


def cmd_content_draft(args: argparse.Namespace) -> None:
    """生成步骤 11 的统一图文卡片短文案。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：content-draft（只允许写入 PersonalWiki/分享/草稿）")
        print("  （不写 compiled/published，不分双平台两份）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("content-draft（统一图文卡片文案）")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = generate_content_draft(
        args.query,
        vault_path=vault_path,
        max_sources=args.max_sources,
        max_candidates=args.max_candidates,
    )
    content = result.to_markdown()
    print(content)

    if not args.out:
        if apply:
            _die(
                "--apply 时必须指定 --out，且只允许 PersonalWiki/分享/草稿/ 下的直接 .md 文件。"
            )
        return

    out_path = Path(args.out)
    if apply:
        resolved_out = out_path.expanduser().resolve()
        _validate_share_draft_out_path_for_content_draft(resolved_out)
        _assert_content_draft_write_allowed(result)
        try:
            _check_write_target(resolved_out, obsidian_layer="topic")
        except WriteGuardError as e:
            _die(str(e))
        resolved_out.parent.mkdir(parents=True, exist_ok=True)
        try:
            with resolved_out.open("x", encoding="utf-8") as f:
                f.write(content)
        except FileExistsError:
            _die(f"[apply] 护栏拒绝写入：目标文件已存在，apply 不覆盖：{resolved_out}")
        print(f"[apply] 已写入: {resolved_out}")
        return

    _write_file(out_path, content, apply=False, label="统一图文卡片文案 MD")


def cmd_topic_card_draft(args: argparse.Namespace) -> None:
    """从选题库选题生成图文卡片草稿。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：topic-card-draft（只允许写入 vault/分享/草稿）")
        print("  （生成图文卡片短草稿，不做公众号长文，不发布）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("topic-card-draft（选题 → 图文卡片草稿）")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    try:
        result = generate_topic_card_draft(
            vault_path=vault_path,
            topic_path=args.topic,
            out_path=args.out,
            apply=apply,
            max_sources=args.max_sources,
            max_candidates=args.max_candidates,
        )
    except (FileNotFoundError, FileExistsError, ValueError) as exc:
        _die(str(exc))
    print(result.to_markdown())


def cmd_course_outline(args: argparse.Namespace) -> None:
    """只读生成教程课程大纲。"""
    if getattr(args, "apply", False):
        _die("course-outline 是只读命令，不支持 --apply。")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = generate_course_outline(
        args.query,
        vault_path=vault_path,
        max_items=args.max_items,
        max_candidates=args.max_candidates,
    )
    print(result.to_markdown())


def cmd_card_render(args: argparse.Namespace) -> None:
    """步骤 12：guizang 配图流 preflight（默认 dry-run）。"""
    _print_dry_run_header("card-render（步骤 12 配图流 / guizang）")

    if args.content_file:
        content = load_card_render_content(args.content_file)
    else:
        if not args.title or not args.body:
            _die("card-render 需要 --content-file，或同时提供 --title 与 --body。")
        tags = [item.strip().lstrip("#") for item in (args.tags or "").split(",") if item.strip()]
        content = CardRenderContent(
            title=args.title.strip(),
            body=args.body.strip(),
            tags=tags,
        )

    result = render_content_card(content)
    payload = json.dumps(result.to_dict(), ensure_ascii=False, indent=2)
    print(payload)

    if not args.out:
        return

    resolved_out = Path(args.out).expanduser().resolve()
    _validate_card_render_out_path(resolved_out)
    _write_file(resolved_out, payload, apply=False, label="配图流结果 JSON")


def cmd_publish_package(args: argparse.Namespace) -> None:
    """步骤 15：文案 + 配图状态 → 发布包（默认 dry-run）。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：publish-package（只允许写 Echo/artifacts/tmp 或系统临时目录）")
        print("  （只生成发布包目录，不自动发布，不写 PersonalWiki）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("publish-package（步骤 15 发布包生成流）")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = generate_publish_package(
        args.query,
        vault_path=vault_path,
        max_sources=args.max_sources,
        max_candidates=args.max_candidates,
    )
    markdown = result.to_markdown()
    payload = json.dumps(result.to_dict(), ensure_ascii=False, indent=2)
    print(markdown)
    print()
    print("### manifest.json")
    print(payload)

    if not args.out:
        if apply:
            _die(
                "--apply 时必须指定 --out，且只允许 Echo 仓库内 artifacts/tmp 或系统临时目录下的新目录。"
            )
        return

    resolved_out = Path(args.out).expanduser().resolve()
    _validate_publish_package_out_path(resolved_out)
    if not apply:
        return

    try:
        written = write_publish_package(result, resolved_out)
    except FileExistsError:
        _die(f"[apply] 护栏拒绝写入：目标目录已存在，apply 不覆盖：{resolved_out}")
    except ValueError as exc:
        _die(f"[apply] {exc}")
    print(f"[apply] 已写入发布包目录: {written}")


def cmd_usage_artifacts(args: argparse.Namespace) -> None:
    """生成并落盘配图/案例/教程/发布包产出物。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：usage-artifacts（只允许写 Echo/artifacts/tmp 或系统临时目录）")
        print("  （生成产出物目录，不自动发布，不写 PersonalWiki）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("usage-artifacts（配图/案例/教程/发布包产出物）")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    try:
        result = generate_usage_artifacts(
            args.query,
            vault_path=vault_path,
            max_cases=args.max_cases,
            max_course_items=args.max_course_items,
            max_sources=args.max_sources,
            max_candidates=args.max_candidates,
        )
    except ValueError as exc:
        _die(str(exc))

    print(json.dumps(result.to_manifest_dict(), ensure_ascii=False, indent=2))
    if result.warnings:
        print("\n提示：")
        for warning in result.warnings:
            print(f"- {warning}")

    if not args.out:
        if apply:
            _die(
                "--apply 时必须指定 --out，且只允许 Echo 仓库内 artifacts/tmp 或系统临时目录下的新目录。"
            )
        return

    resolved_out = Path(args.out).expanduser().resolve()
    _validate_publish_package_out_path(resolved_out)
    if not apply:
        print(f"\n[dry-run] 将写入产出物目录: {resolved_out}")
        return

    try:
        written = write_usage_artifacts(result, resolved_out)
    except FileExistsError:
        _die(f"[apply] 护栏拒绝写入：目标目录已存在，apply 不覆盖：{resolved_out}")
    except ValueError as exc:
        _die(f"[apply] {exc}")
    print(f"[apply] 已写入产出物目录: {written}")


def cmd_publish_status_suggest(args: argparse.Namespace) -> None:
    """生成 published 层发布状态回写建议。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：publish-status-suggest（只写建议产物，不写 PersonalWiki）")
        print("  （published 正文仍需用户确认后走 publish-backfill --apply）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("publish-status-suggest（published 层回写建议）")

    try:
        suggestion = build_publish_status_suggestion(
            args.package,
            platform=args.platform,
            title=args.title or "",
            published_url=args.url or "",
            published_at=args.published_at or "",
            campaign_id=args.campaign_id or "",
            review_what_worked=args.review_what_worked or "",
            review_what_failed=args.review_what_failed or "",
            review_next_iteration=args.review_next_iteration or "",
        )
    except (FileNotFoundError, ValueError) as exc:
        _die(str(exc))

    print(suggestion.to_markdown())
    if not args.out:
        if apply:
            _die(
                "--apply 时必须指定 --out，且只允许 Echo 仓库内 artifacts/tmp 或系统临时目录下的新目录。"
            )
        return

    resolved_out = Path(args.out).expanduser().resolve()
    _validate_publish_package_out_path(resolved_out)
    if not apply:
        print(f"\n[dry-run] 将写入回写建议目录: {resolved_out}")
        return

    try:
        written = write_publish_status_suggestion(suggestion, resolved_out)
    except FileExistsError:
        _die(f"[apply] 护栏拒绝写入：目标目录已存在，apply 不覆盖：{resolved_out}")
    print(f"[apply] 已写入回写建议目录: {written}")


def cmd_publish_backfill(args: argparse.Namespace) -> None:
    """步骤 16：从发布包/显式参数生成 published 回写记录。"""
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print("  APPLY 模式：publish-backfill（只允许写 PersonalWiki 分享/已发布/ 或 复盘/）")
        print("  （只回写 published 记录，不自动发布，不调飞书 API，不改 compiled 正文）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("publish-backfill（步骤 16 发布回写流）")

    try:
        if getattr(args, "package", None):
            record = build_published_record_from_package(
                args.package,
                platform=args.platform or "",
                title=args.title or "",
                published_url=args.url or "",
                published_at=args.published_at or "",
                campaign_id=args.campaign_id or "",
                review_what_worked=args.review_what_worked or "",
                review_what_failed=args.review_what_failed or "",
                review_next_iteration=args.review_next_iteration or "",
            )
        else:
            record = build_published_record(
                title=(args.title or "").strip(),
                platform=(args.platform or "").strip(),
                published_url=(args.url or "").strip(),
                published_at=(args.published_at or "").strip(),
                campaign_id=(args.campaign_id or "").strip(),
                source_materials=list(args.source_materials or []),
                review_what_worked=args.review_what_worked or "",
                review_what_failed=args.review_what_failed or "",
                review_next_iteration=args.review_next_iteration or "",
            )
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        _die(str(exc))

    print(record.display_dry_run())

    if not apply:
        return
    if not args.out:
        _die("--apply 时必须指定 --out，且只允许写入 PersonalWiki 的 分享/已发布/ 或 复盘/ 下直接 .md 文件。")

    blocking_issues = record.blocking_issues()
    if blocking_issues:
        _die("[apply] published 回写缺少最小字段：" + "；".join(blocking_issues))
    if not record.chain.source_materials:
        _die("[apply] published 回写必须包含 source_materials，需从发布包读取或用 --source-material 补充。")

    resolved_out = Path(args.out).expanduser().resolve()
    _validate_published_out_path_against_vault(resolved_out, _PERSONAL_WIKI)

    route = _published_route_for_path(resolved_out)
    guard_result = capture_guard.evaluate_capture_candidate(
        layer="published",
        route=route,
        title=record.minimal.title or "未命名 published",
        text=record.to_markdown_document(),
        evidence=build_published_guard_evidence(record),
        occurrence_count=1,
        route_code="",
    )
    if not guard_result.allowed:
        reasons = "；".join(guard_result.reasons) or "未通过写入质量门"
        _die(f"[apply] published 写入质量门拒绝：{reasons}")

    try:
        _check_write_target(resolved_out, obsidian_layer="published")
        written = write_published_record(record, resolved_out)
    except WriteGuardError as exc:
        _die(f"[apply] 护栏拒绝写入：{exc}")
    except FileExistsError:
        _die(f"[apply] 护栏拒绝写入：目标文件已存在，apply 不覆盖：{resolved_out}")
    print(f"[apply] 已写入发布回写记录: {written}")


def cmd_mvp_recall(args: argparse.Namespace) -> None:
    """步骤 17：MVP 召回验收（只读）。"""
    if getattr(args, "apply", False):
        _die("mvp-recall 是只读验收命令，不支持 --apply。")

    vault_path = Path(args.vault).expanduser() if args.vault else _DEFAULT_VAULT
    result = run_mvp_recall_check(
        args.query,
        vault_path=vault_path,
        max_sources=args.max_sources,
        max_candidates=args.max_candidates,
        min_raw_facts=args.min_raw_facts,
    )
    print(result.to_markdown())


# ---------------------------------------------------------------------------
# 命令：intake（T3+T4 端到端 dry-run orchestrator）
# ---------------------------------------------------------------------------

def cmd_intake(args: argparse.Namespace) -> None:
    """端到端分析：一个 URL 或文本，跑完全链路，输出用户可读报告。

    流程：detect → fetch → intake_judge → normalize → route →
          draft → dedupe → weave → published（如适用）→ handoff
    默认 dry-run（不写文件）。传 --apply 时，把生成的 Obsidian 草稿
    真正写入 PersonalWiki raw 草稿层或受控 note 层。
    """
    apply = getattr(args, "apply", False)
    if apply:
        print(f"\n{'='*60}")
        print(f"  APPLY 模式：intake（将写入 PersonalWiki raw/note/topic/published 受控层）")
        print(f"  （不写 compiled 正文层）")
        print(f"{'='*60}\n")
    else:
        _print_dry_run_header("intake（端到端全链路分析）")

    raw_input = (args.input or "").strip()
    if not raw_input:
        _die("--input 不能为空")

    vault_path: Path | None = None
    if args.vault:
        vault_path = Path(args.vault).expanduser()
    else:
        default_vault = Path("~/Obsidian/PersonalWiki").expanduser()
        if default_vault.exists():
            vault_path = default_vault

    # 解析会话判定结果（--judgment JSON 字符串）
    judgment_dict: dict | None = None
    if getattr(args, "judgment", None):
        import json
        try:
            judgment_dict = json.loads(args.judgment)
        except json.JSONDecodeError as e:
            _die(f"--judgment 参数不是合法的 JSON: {e}")

    # 运行 orchestrator（judgment 由会话 AI 按 JUDGE_PROMPT 完成后注入）
    result = run_orchestrator(
        raw_input=raw_input,
        intent_hint=args.intent or "",
        manual_content=args.manual_content or None,
        vault_path=vault_path,
        backend=None,  # 使用 RealBackend
        judgment=judgment_dict,
    )

    # 渲染用户可读报告
    report = render_report(result, verbose=getattr(args, "verbose", False))
    print(report)

    # --apply：把草稿写入 PersonalWiki raw/note/topic/published 受控层
    if apply:
        _do_intake_apply(args, result)

    # 可选：输出原始 JSON
    if getattr(args, "json_out", None):
        json_out_path = Path(args.json_out)
        try:
            _check_write_target(json_out_path)
        except WriteGuardError as e:
            _die(str(e))
        # 只序列化可序列化的字段
        raw_data = {
            "raw_input": result.raw_input,
            "intent_hint": result.intent_hint,
            "detected_source_type": result.detected_source_type,
            "detected_is_url": result.detected_is_url,
            "detected_notes": result.detected_notes,
            "fetch_fallback_reason": result.fetch_fallback_reason,
            "judge_normalized": result.judge_normalized,
            "draft_filename": result.draft_filename,
            "step_errors": result.step_errors,
            "step_warnings": result.step_warnings,
        }
        if result.source_object:
            raw_data["source_object"] = result.source_object.to_dict()
        if result.router_output:
            raw_data["router_output"] = result.router_output.to_dict()
        if result.dedupe_result:
            raw_data["dedupe_result"] = result.dedupe_result.to_dict()

        json_str = json.dumps(raw_data, ensure_ascii=False, indent=2)
        json_out_path.parent.mkdir(parents=True, exist_ok=True)
        json_out_path.write_text(json_str, encoding="utf-8")
        print(f"\n[info] 原始 JSON 已写入：{json_out_path}")


def _do_intake_apply(args: argparse.Namespace, result) -> None:
    """intake --apply 的写入逻辑：把草稿落盘到受控 raw/note/topic/published 层。

    落点优先级：
    1. 用户通过 --out 显式指定路径
    2. 根据 router 的 candidate_target + draft_filename 自动推断

    写入前：打印「将写入：<绝对路径>」+ 草稿前若干行
    写入后：打印「✅ 已写入：<路径>」
    """
    router_output = getattr(result, "router_output", None)
    router_layer = (getattr(router_output, "obsidian_layer", None) or "").strip().lower()
    if router_layer not in {"raw", "note", "topic", "published"}:
        _die(
            "[apply] 本期只允许写入 raw、note、topic 或 published 层；"
            f"当前路由层级为 {router_layer or '未知'}，不执行写入。"
        )

    # 获取草稿内容（OrchestratorResult.draft_markdown）
    if not result.draft_markdown:
        _die("[apply] orchestrator 未生成草稿内容，无法写入。请先确认 dry-run 输出有草稿。")

    draft_content = result.draft_markdown
    if router_layer == "note":
        _evaluate_note_capture_guard(result, draft_content)
    elif router_layer == "topic":
        _evaluate_topic_capture_guard(result, draft_content)
    elif router_layer == "published":
        _evaluate_published_capture_guard(result, draft_content)

    # 确定写入路径
    out_path: Path | None = None
    if getattr(args, "out", None):
        out_path = Path(args.out).expanduser()
        _validate_explicit_intake_out_path(out_path, args, router_layer)
    else:
        # 自动推断：vault + candidate_target + filename
        vault = None
        if router_layer in {"topic", "published"}:
            vault = _PERSONAL_WIKI
            if args.vault and Path(args.vault).expanduser().resolve() != _PERSONAL_WIKI:
                _die(
                    f"[apply] {router_layer} 层真写入只允许 PersonalWiki；"
                    f"当前 --vault 为 {Path(args.vault).expanduser().resolve()}。"
                )
        elif args.vault:
            vault = Path(args.vault).expanduser()
        else:
            default_vault = _PERSONAL_WIKI
            if default_vault.exists():
                vault = default_vault

        if not vault:
            _die(
                "[apply] 无法确定写入路径：vault 不存在且未指定 --out。\n"
                "请通过 --vault <路径> 指定 vault，或 --out <绝对路径> 指定目标文件。"
            )

        # 优先用 router 的 candidate_target，否则默认 收件箱/
        candidate = None
        if result.router_output and result.router_output.candidate_target:
            candidate = result.router_output.candidate_target

        filename = result.draft_filename or "untitled.md"
        if not filename.endswith(".md"):
            filename += ".md"

        if candidate:
            # 自动推断只接受 vault-relative 的受控候选目录。
            cand_path = Path(candidate)
            if cand_path.is_absolute():
                _die(
                    "[apply] 自动候选目录必须是 vault 相对目录；"
                    f"当前候选目录为绝对路径 {candidate!r}。"
                )
            else:
                if router_layer == "raw":
                    apply_dir = _normalize_raw_apply_dir(candidate)
                    if apply_dir is None:
                        _die(
                            "[apply] raw 层只允许自动写入 来源资料/ 或 收件箱/；"
                            f"当前候选目录为 {candidate!r}。"
                        )
                else:
                    if router_layer == "topic":
                        apply_dir = _normalize_topic_apply_dir(candidate)
                    elif router_layer == "published":
                        apply_dir = _normalize_published_apply_dir(candidate)
                    else:
                        apply_dir = _normalize_note_apply_dir(candidate)
                    if apply_dir is None:
                        _die(
                            "[apply] "
                            + (
                                "topic 层只允许自动写入 选题库/ 或 分享/草稿/；"
                                if router_layer == "topic"
                                else "published 层只允许自动写入 分享/已发布/ 或 复盘/；"
                                if router_layer == "published"
                                else "note 层只允许自动写入 资料页/、来源资料/小红书商品/、想法库/、操作/学习/、操作/工作/ 或 决策/；"
                            )
                            + f"当前候选目录为 {candidate!r}。"
                        )
                out_path = vault / apply_dir / filename
        else:
            # 默认落到对应层的保守入口目录
            if router_layer == "raw":
                default_dir = "收件箱"
            elif router_layer == "topic":
                asset_shape = (getattr(router_output, "asset_shape", "") or "").strip().lower()
                default_dir = "分享/草稿" if asset_shape == "draft" else "选题库"
            elif router_layer == "published":
                default_dir = "分享/已发布"
            else:
                default_dir = "想法库"
            out_path = vault / default_dir / filename

    out_path = out_path.resolve()

    # 回显：落盘前告知用户
    print(f"\n[apply] 将写入：{out_path}")
    preview_lines = draft_content.splitlines()[:8]
    print("─" * 50)
    print("\n".join(preview_lines))
    if len(draft_content.splitlines()) > 8:
        print("  ... （更多内容略）")
    print("─" * 50)

    # 护栏检查
    try:
        _check_write_target(out_path, obsidian_layer=router_layer)
    except WriteGuardError as e:
        _die(f"[apply] 护栏拒绝写入：{e}")

    # 落盘
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with out_path.open("x", encoding="utf-8") as f:
            f.write(draft_content)
    except FileExistsError:
        _die(f"[apply] 护栏拒绝写入：目标文件已存在，apply 不覆盖：{out_path}")
    print(f"\n✅ 已写入：{out_path}")


def _normalize_raw_apply_dir(candidate: str) -> str | None:
    """把 raw 层候选目录收口到本期允许的两个草稿层目录。"""
    normalized = str(candidate).strip().strip("/")
    if normalized in {"raw", "来源资料"}:
        return "来源资料"
    if normalized == "收件箱":
        return "收件箱"
    return None


def _normalize_note_apply_dir(candidate: str) -> str | None:
    """把 note 层候选目录收口到本期允许的四个目录。"""
    normalized = str(candidate).strip().strip("/")
    parts = tuple(part for part in Path(normalized).parts if part not in {"", "."})
    if parts in _PERSONALWIKI_NOTE_DIRS:
        return "/".join(parts)
    return None


def _normalize_topic_apply_dir(candidate: str) -> str | None:
    """把 topic 层候选目录收口到选题库/ 或 分享/草稿/。"""
    normalized = str(candidate).strip().strip("/")
    parts = tuple(part for part in Path(normalized).parts if part not in {"", "."})
    if parts in _PERSONALWIKI_TOPIC_DIRS:
        return "/".join(parts)
    return None


def _normalize_published_apply_dir(candidate: str) -> str | None:
    """把 published 层候选目录收口到 分享/已发布/ 或 复盘/。"""
    normalized = str(candidate).strip().strip("/")
    parts = tuple(part for part in Path(normalized).parts if part not in {"", "."})
    if parts in _PERSONALWIKI_PUBLISHED_DIRS:
        return "/".join(parts)
    return None


def _validate_explicit_intake_out_path(
    out_path: Path,
    args: argparse.Namespace,
    router_layer: str,
) -> None:
    """显式 --out 时，note/topic/published 层仍必须落在对应白名单目录。"""
    if router_layer not in {"note", "topic", "published"}:
        return

    vault = Path(args.vault).expanduser().resolve() if args.vault else _PERSONAL_WIKI
    resolved_out_path = out_path.expanduser().resolve()
    if router_layer == "topic":
        if vault != _PERSONAL_WIKI:
            _die(
                "[apply] topic 层显式 --out 只允许写入 PersonalWiki；"
                f"当前 --vault 为 {vault}。"
            )
        _validate_topic_out_path_against_vault(resolved_out_path, _PERSONAL_WIKI)
    elif router_layer == "published":
        if vault != _PERSONAL_WIKI:
            _die(
                "[apply] published 层显式 --out 只允许写入 PersonalWiki；"
                f"当前 --vault 为 {vault}。"
            )
        _validate_published_out_path_against_vault(resolved_out_path, _PERSONAL_WIKI)
    else:
        _validate_note_out_path_against_vault(resolved_out_path, vault)


def _validate_note_out_path_for_draft(out_path: Path) -> None:
    """draft --apply 的 note 显式 --out 只允许 PersonalWiki note 白名单目录。"""
    if _note_out_path_matches_vault(out_path, _PERSONAL_WIKI):
        return

    _die(
        "[apply] note 层显式 --out 只允许写入 PersonalWiki 的 资料页/、"
        "来源资料/小红书商品/、想法库/、操作/学习/、操作/工作/ 或 决策/ 下的直接 .md 文件；"
        f"当前路径为 {out_path}。"
    )


def _validate_topic_out_path_for_draft(out_path: Path) -> None:
    """draft --apply 的 topic 显式 --out 只允许 PersonalWiki topic 白名单目录。"""
    if _topic_out_path_matches_vault(out_path, _PERSONAL_WIKI):
        return

    _die(
        "[apply] topic 层显式 --out 只允许写入 PersonalWiki 的 选题库/ 或 分享/草稿/ "
        "下的直接 .md 文件；"
        f"当前路径为 {out_path}。"
    )


def _validate_published_out_path_for_draft(out_path: Path) -> None:
    """draft --apply 的 published 显式 --out 只允许 PersonalWiki published 白名单目录。"""
    if _published_out_path_matches_vault(out_path, _PERSONAL_WIKI):
        return

    _die(
        "[apply] published 层显式 --out 只允许写入 PersonalWiki 的 分享/已发布/ "
        "或 复盘/ 下的直接 .md 文件；"
        f"当前路径为 {out_path}。"
    )


def _validate_share_draft_out_path_for_content_draft(out_path: Path) -> None:
    """content-draft --apply 只允许写入 PersonalWiki/分享/草稿/。"""
    try:
        rel = out_path.relative_to(_PERSONAL_WIKI)
    except ValueError:
        _die(
            "[apply] content-draft 只允许写入 PersonalWiki 的 分享/草稿/ "
            "下的直接 .md 文件。"
        )
    if rel.parts[:2] != ("分享", "草稿") or len(rel.parts) != 3 or out_path.suffix != ".md":
        _die(
            "[apply] content-draft 只允许写入 PersonalWiki 的 分享/草稿/ "
            "下的直接 .md 文件。"
        )


def _validate_card_render_out_path(out_path: Path) -> None:
    """card-render --out 只允许 Echo 仓库或系统临时目录下的结果文件。"""
    forbidden_parts = {"分享", "认知", "方案", "规范", "选题库", "复盘", "资料页"}
    temp_roots = {Path("/tmp").resolve(), Path(tempfile.gettempdir()).resolve()}
    if out_path.suffix != ".json":
        _die("card-render --out 只允许输出 .json 结果文件。")
    if forbidden_parts.intersection(out_path.parts):
        _die(
            "card-render --out 只允许写 Echo 仓库内 artifacts/tmp 或系统临时目录；"
            "禁止使用 PersonalWiki published/compiled 风格路径。"
        )
    allowed = _path_is_within(out_path, _REPO_ROOT) or any(
        _path_is_within(out_path, root) for root in temp_roots
    )
    if not allowed:
        _die(
            "card-render --out 只允许写 Echo 仓库内 artifacts/tmp 或系统临时目录。"
        )


def _validate_publish_package_out_path(out_path: Path) -> None:
    """publish-package --out 只允许写 Echo 仓库或系统临时目录下的新目录。"""
    temp_roots = {Path("/tmp").resolve(), Path(tempfile.gettempdir()).resolve()}
    forbidden_parts = {
        "分享",
        "已发布",
        "认知",
        "方案",
        "规范",
        "资料页",
        "选题库",
        "复盘",
        "compiled",
        ".git",
        ".obsidian",
        "_templates",
    }
    if out_path.suffix:
        _die("publish-package --out 只允许输出目录，不允许直接写 manifest 或其他文件。")
    try:
        out_path.relative_to(_PERSONAL_WIKI)
        _die("publish-package --out 不允许写入 PersonalWiki。")
    except ValueError:
        pass
    if forbidden_parts.intersection(out_path.parts):
        _die(
            "publish-package --out 只允许写 Echo 仓库内 artifacts/tmp 或系统临时目录；"
            "禁止使用 PersonalWiki published/compiled 风格路径。"
        )
    in_repo = False
    in_repo_artifacts_tmp = False
    try:
        repo_rel = out_path.relative_to(_REPO_ROOT)
        in_repo = True
        in_repo_artifacts_tmp = repo_rel.parts[:2] == ("artifacts", "tmp")
    except ValueError:
        pass
    allowed = in_repo_artifacts_tmp or (
        not in_repo and any(_path_is_within(out_path, root) for root in temp_roots)
    )
    if not allowed:
        _die(
            "publish-package --out 只允许写 Echo 仓库内 artifacts/tmp 或系统临时目录。"
        )


def _validate_note_out_path_against_vault(out_path: Path, vault: Path) -> None:
    """严格校验 note 显式 --out 是否落在给定 vault 的白名单目录。"""
    if not _note_out_path_matches_vault(out_path, vault):
        _die(
            "[apply] note 层只允许写入 资料页/、来源资料/小红书商品/、想法库/、操作/学习/、操作/工作/ 或 决策/ "
            "下的直接 .md 文件；"
            f"当前路径为 {out_path}。"
        )


def _validate_topic_out_path_against_vault(out_path: Path, vault: Path) -> None:
    """严格校验 topic 显式 --out 是否落在给定 vault 的白名单目录。"""
    if not _topic_out_path_matches_vault(out_path, vault):
        _die(
            "[apply] topic 层只允许写入 选题库/ 或 分享/草稿/ 下的直接 .md 文件；"
            f"当前路径为 {out_path}。"
        )


def _validate_published_out_path_against_vault(out_path: Path, vault: Path) -> None:
    """严格校验 published 显式 --out 是否落在给定 vault 的白名单目录。"""
    if not _published_out_path_matches_vault(out_path, vault):
        _die(
            "[apply] published 层只允许写入 分享/已发布/ 或 复盘/ 下的直接 .md 文件；"
            f"当前路径为 {out_path}。"
        )


def _published_route_for_path(out_path: Path) -> str:
    """把 published 目标路径转回质量门所需的路由目录。"""
    try:
        rel = out_path.relative_to(_PERSONAL_WIKI)
    except ValueError:
        return "published"
    if rel.parts[:2] == ("分享", "已发布"):
        return "分享/已发布"
    if rel.parts[:1] == ("复盘",):
        return "复盘"
    return "published"


def _note_out_path_matches_vault(out_path: Path, vault: Path) -> bool:
    """判断目标路径是否是 vault 内 note 白名单目录下的直接 md 文件。"""
    try:
        rel = out_path.relative_to(vault)
    except ValueError:
        return False
    return _is_personalwiki_note_target(rel.parts)


def _topic_out_path_matches_vault(out_path: Path, vault: Path) -> bool:
    """判断目标路径是否是 vault 内 topic 白名单目录下的直接 md 文件。"""
    try:
        rel = out_path.relative_to(vault)
    except ValueError:
        return False
    return _is_personalwiki_topic_target(rel.parts)


def _published_out_path_matches_vault(out_path: Path, vault: Path) -> bool:
    """判断目标路径是否是 vault 内 published 白名单目录下的直接 md 文件。"""
    try:
        rel = out_path.relative_to(vault)
    except ValueError:
        return False
    return _is_personalwiki_published_target(rel.parts)


def _path_is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _assert_quality_gate_allowed(
    *,
    layer: str,
    source_object,
    route: str,
    title: str,
    draft_content: str,
    occurrence_count: int,
) -> None:
    """统一执行 capture_guard 质量门，不处理各层额外结构约束。"""
    guard_result = capture_guard.evaluate_capture_candidate(
        layer=layer,
        route=route,
        title=title or f"未命名 {layer}",
        text=draft_content,
        evidence=_build_guard_evidence(source_object),
        occurrence_count=occurrence_count or 1,
        route_code="",
    )
    if not guard_result.allowed:
        reasons = "；".join(guard_result.reasons) or "未通过写入质量门"
        _die(f"[apply] {layer} 写入质量门拒绝：{reasons}")


def _assert_note_write_allowed(
    *,
    source_object,
    route: str,
    title: str,
    draft_content: str,
    occurrence_count: int,
    asset_shape: str = "note",
) -> None:
    """note 写入前统一执行质量门和结构门。"""
    _assert_quality_gate_allowed(
        layer="note",
        source_object=source_object,
        route=route,
        title=title or "未命名 note",
        draft_content=draft_content,
        occurrence_count=occurrence_count,
    )

    normalized_shape = (asset_shape or "note").strip().lower()
    if normalized_shape == "product_research":
        missing_sections = _missing_required_product_research_sections(draft_content)
        placeholder_sections = _placeholder_product_research_sections(draft_content)
    else:
        missing_sections = _missing_required_note_sections(draft_content)
        placeholder_sections = _placeholder_note_sections(draft_content)
    if missing_sections:
        _die(
            "[apply] note 草稿缺少必需结构："
            f"{'、'.join(missing_sections)}。"
        )

    if placeholder_sections:
        _die(
            "[apply] note 草稿仍是占位内容，缺少真实个人判断："
            f"{'、'.join(placeholder_sections)}。"
        )


def _assert_topic_write_allowed(
    *,
    source_object,
    route: str,
    title: str,
    draft_content: str,
    occurrence_count: int,
) -> None:
    """topic 写入前只执行质量门，不套用 note 结构门。"""
    _assert_quality_gate_allowed(
        layer="topic",
        source_object=source_object,
        route=route,
        title=title or "未命名 topic",
        draft_content=draft_content,
        occurrence_count=occurrence_count,
    )


def _assert_published_write_allowed(
    *,
    source_object,
    route: str,
    title: str,
    draft_content: str,
    occurrence_count: int,
) -> None:
    """published 写入前执行质量门；不触发自动发布或外部回写。"""
    _assert_quality_gate_allowed(
        layer="published",
        source_object=source_object,
        route=route,
        title=title or "未命名 published",
        draft_content=draft_content,
        occurrence_count=occurrence_count,
    )


def _evaluate_note_capture_guard(result, draft_content: str) -> None:
    """兼容 intake 路径的 note 写入门禁入口。"""
    router_output = getattr(result, "router_output", None)
    source_object = getattr(result, "source_object", None)
    title = getattr(source_object, "title", "") if source_object else ""
    route = getattr(router_output, "candidate_target", "") or ""
    asset_shape = getattr(router_output, "asset_shape", "") or "note"
    _assert_note_write_allowed(
        source_object=source_object,
        route=route,
        title=title or (getattr(result, "draft_filename", "") or "未命名 note"),
        draft_content=draft_content,
        occurrence_count=getattr(result, "occurrence_count", 1) or 1,
        asset_shape=asset_shape,
    )


def _evaluate_topic_capture_guard(result, draft_content: str) -> None:
    """兼容 intake 路径的 topic 写入门禁入口。"""
    router_output = getattr(result, "router_output", None)
    source_object = getattr(result, "source_object", None)
    title = getattr(source_object, "title", "") if source_object else ""
    route = getattr(router_output, "candidate_target", "") or ""
    _assert_topic_write_allowed(
        source_object=source_object,
        route=route,
        title=title or (getattr(result, "draft_filename", "") or "未命名 topic"),
        draft_content=draft_content,
        occurrence_count=getattr(result, "occurrence_count", 1) or 1,
    )


def _evaluate_published_capture_guard(result, draft_content: str) -> None:
    """兼容 intake 路径的 published 写入门禁入口。"""
    router_output = getattr(result, "router_output", None)
    source_object = getattr(result, "source_object", None)
    title = getattr(source_object, "title", "") if source_object else ""
    route = getattr(router_output, "candidate_target", "") or ""
    _assert_published_write_allowed(
        source_object=source_object,
        route=route,
        title=title or (getattr(result, "draft_filename", "") or "未命名 published"),
        draft_content=draft_content,
        occurrence_count=getattr(result, "occurrence_count", 1) or 1,
    )


def _missing_required_note_sections(draft_content: str) -> list[str]:
    """note 层必须包含独立 Markdown 标题，防止正文子串伪装结构。"""
    content = draft_content or ""
    required = {
        "我的判断": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+我的判断[ \t]*$"),
        "可复用方法": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+可复用方法[ \t]*$"),
        "反对理由": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+反对理由[ \t]*$"),
    }
    return [section for section, pattern in required.items() if not pattern.search(content)]


def _placeholder_note_sections(draft_content: str) -> list[str]:
    """note 层不能把模板占位文案当作真实个人判断写入。"""
    content = draft_content or ""
    required_sections = ("我的判断", "可复用方法", "反对理由")
    return [
        section
        for section in required_sections
        if _is_placeholder_note_section(_markdown_section_body(content, section))
    ]


def _missing_required_product_research_sections(draft_content: str) -> list[str]:
    """商品调研 note 使用独立结构，不套普通 note 的三段标题。"""
    content = draft_content or ""
    required = {
        "商品信息摘录": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+商品信息摘录[ \t]*$"),
        "结构化拆解": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+结构化拆解[ \t]*$"),
        "我的分析": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+我的分析[ \t]*$"),
        "可迁移经验": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+可迁移经验[ \t]*$"),
        "选题价值": re.compile(r"(?m)^[ \t]*#{2,6}[ \t]+选题价值[ \t]*$"),
    }
    return [section for section, pattern in required.items() if not pattern.search(content)]


def _placeholder_product_research_sections(draft_content: str) -> list[str]:
    """商品调研分析字段不能停留在模板占位。"""
    content = draft_content or ""
    required_sections = ("我的分析", "可迁移经验", "选题价值")
    return [
        section
        for section in required_sections
        if _is_placeholder_note_section(_markdown_section_body(content, section))
    ]


def _markdown_section_body(content: str, heading: str) -> str:
    pattern = re.compile(
        rf"(?ms)^[ \t]*#{{2,6}}[ \t]+{re.escape(heading)}[ \t]*\n"
        r"(?P<body>.*?)(?=^[ \t]*#{1,6}[ \t]+\S|\Z)"
    )
    match = pattern.search(content)
    return (match.group("body") if match else "").strip()


def _is_placeholder_note_section(body: str) -> bool:
    normalized = body.strip()
    if not normalized:
        return True
    placeholder_markers = (
        "待补",
        "不要只复述原文",
        "用户未提供",
    )
    return any(marker in normalized for marker in placeholder_markers)


def _build_guard_evidence(source_object) -> list[dict[str, str]]:
    """从 StandardSourceObject 机械构造守门证据，不调用 LLM。"""
    if not source_object:
        return []

    quote = (
        getattr(source_object, "content_excerpt", None)
        or getattr(source_object, "content_markdown", None)
        or ""
    ).strip()
    if len(quote) > 500:
        quote = quote[:500]

    canonical_url = (getattr(source_object, "canonical_url", None) or "").strip()
    source_locator = (getattr(source_object, "source_locator", None) or "").strip()
    source_path = ""
    source_url = canonical_url
    if source_locator:
        if source_locator.startswith(("http://", "https://")):
            source_url = source_url or source_locator
        else:
            source_path = source_locator

    evidence = {
        "source_path": source_path,
        "source_url": source_url,
        "quote": quote,
    }
    return [evidence]


def _assert_content_draft_write_allowed(result) -> None:
    """content-draft 写入前复用 topic 质量门。"""
    evidence = []
    for item in getattr(result, "source_materials", []) or []:
        evidence.append(
            {
                "source_path": getattr(item, "path", ""),
                "source_url": getattr(item, "canonical_url", ""),
                "quote": getattr(item, "snippet", ""),
            }
        )
    guard_result = capture_guard.evaluate_capture_candidate(
        layer="topic",
        route="分享/草稿",
        title=getattr(result, "title", "") or "未命名 topic",
        text=getattr(result, "body", "") or "",
        evidence=evidence,
        occurrence_count=1,
        route_code="",
    )
    if not guard_result.allowed:
        reasons = "；".join(guard_result.reasons) or "未通过写入质量门"
        _die(f"[apply] content-draft 写入质量门拒绝：{reasons}")


# ---------------------------------------------------------------------------
# 命令：apply
# ---------------------------------------------------------------------------

def cmd_apply(args: argparse.Namespace) -> None:
    """apply 子命令：说明 apply 允许/禁止写入的范围。

    用法：直接在其他命令中传 --apply，无需单独调用 apply 子命令。
    intake 命令已支持 --apply 真写入 PersonalWiki raw 草稿层和受控 note/topic/published 层。
    """
    print("[apply] apply 子命令说明：")
    print("  在各具体命令中传 --apply 参数即可执行写入。")
    print("  intake 命令支持 --apply 真写入 PersonalWiki raw 草稿层和受控 note/topic/published 层。")
    print("  draft/intake 即使写 /tmp，也仍受 obsidian_layer 护栏限制。")
    print("  publish-package 命令支持 --apply 写新发布包目录，但只允许 Echo/artifacts/tmp 或系统临时目录。")
    print("  publish-backfill 命令支持 --apply 写 PersonalWiki 分享/已发布/ 或 复盘/ 下新的 published 记录。")
    print()
    print("  示例（写 /tmp）：")
    print("    python3 -m scripts.obsidian_pipeline.cli source-object \\")
    print("      --channel web --url 'https://example.com' \\")
    print("      --intent external_source --out /tmp/so.json --apply")
    print()
    print("  示例（intake 写入 PersonalWiki 草稿层）：")
    print("    python3 -m scripts.obsidian_pipeline.cli intake \\")
    print("      --input 'https://example.com' --apply")
    print()
    print("apply 允许写：")
    print("  - /tmp/ 路径（仍受命令层级规则限制）")
    print("  - Echo 本地 fixtures/")
    print("  - Echo 仓库内 artifacts/tmp 或系统临时目录下的新发布包目录")
    print("  - handoff JSON / MD 文件")
    print("  - 工具尽调文档")
    print("  - PersonalWiki 来源资料/ 和 收件箱/ 目录（raw 草稿层，仅新建）")
    print("  - PersonalWiki 资料页/、来源资料/小红书商品/、想法库/、操作/学习/、操作/工作/、决策/（note 层，仅新建）")
    print("  - PersonalWiki 选题库/、分享/草稿/（topic 层，仅直接 .md 新建）")
    print("  - PersonalWiki 分享/已发布/、复盘/（published 层，仅直接 .md 新建）")
    print()
    print("apply 禁止：")
    print("  - 调用飞书 API")
    print("  - 删除 Obsidian 文件")
    print("  - 覆盖已存在文件")
    print("  - 写入密钥 / token")
    print("  - PersonalWiki compiled 正文层（方案/ 规范/ 认知/ 等）")
    print("  - .git / .obsidian / _templates 目录")


# ---------------------------------------------------------------------------
# 参数解析
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m scripts.obsidian_pipeline.cli",
        description=(
            "obsidian_pipeline 统一 CLI。"
            "所有命令默认 dry-run（不写文件），传 --apply 才执行写入。"
        ),
    )
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")

    # ---- source-object ----
    p_so = sub.add_parser("source-object", help="生成标准化资料对象（StandardSourceObject）")
    p_so.add_argument("--channel", required=True,
                      help="渠道类型：web / wechat_article / pdf / docx / pptx / github / feishu_doc / video_transcript")
    p_so.add_argument("--url", help="URL 或链接")
    p_so.add_argument("--file", help="本地文件路径（PDF / DOCX / PPTX 等）")
    p_so.add_argument("--intent", required=True,
                      help="intent_type：external_source / ai_session / project_fact / publish_record / one_off")
    p_so.add_argument("--title", help="标题（可选）")
    p_so.add_argument("--author", help="作者（可选）")
    p_so.add_argument("--published-at", dest="published_at", help="发布时间 ISO 8601（可选）")
    p_so.add_argument("--language", default="zh", help="语言（默认 zh）")
    p_so.add_argument("--fetch-state", dest="fetch_state", help="fetch_state（可选，自动推断）")
    p_so.add_argument("--raw-level", dest="raw_level", default="raw-lite", help="raw_level（默认 raw-lite）")
    p_so.add_argument("--value-hypothesis", dest="value_hypothesis", help="价值假设（可选）")
    p_so.add_argument("--user-instruction", dest="user_instruction", help="用户原话/路由意图（可选）")
    p_so.add_argument("--out", help="输出 JSON 路径（可选）")
    p_so.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- route ----
    p_rt = sub.add_parser("route", help="运行 router 判定")
    p_rt.add_argument("--source-object", dest="source_object", required=True,
                      help="StandardSourceObject JSON 路径")
    p_rt.add_argument("--out", help="输出 router-result JSON 路径（可选）")
    p_rt.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- draft ----
    p_dr = sub.add_parser("draft", help="生成 Obsidian Markdown 草稿（--apply 仅允许 raw/note/topic/published 受控层）")
    p_dr.add_argument("--source-object", dest="source_object", required=True)
    p_dr.add_argument("--router-result", dest="router_result", help="router-result JSON 路径（可选，无则现场跑）")
    p_dr.add_argument("--out", help="输出 MD 路径（可选）")
    p_dr.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run；仍遵守层级护栏）")

    # ---- handoff ----
    p_hf = sub.add_parser("handoff", help="生成飞书 handoff 文件")
    p_hf.add_argument("--source-object", dest="source_object", required=True)
    p_hf.add_argument("--router-result", dest="router_result")
    p_hf.add_argument("--obsidian-file", dest="obsidian_file", help="Obsidian 目标文件名（可选）")
    p_hf.add_argument("--out", help="输出文件路径（.json 或 .md）（可选）")
    p_hf.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- dedupe ----
    p_dd = sub.add_parser("dedupe", help="去重 dry-run（只报告，不写入）")
    p_dd.add_argument("--source-object", dest="source_object")
    p_dd.add_argument("--topic", help="主题查重：回答这个主题之前发过没（只读）")
    p_dd.add_argument("--vault", help="vault 路径（可选）")
    p_dd.add_argument("--fixture", help="fixture 目录路径（测试用，代替 vault）")
    p_dd.add_argument("--max-candidates", dest="max_candidates", type=int, default=10,
                      help="主题查重最多返回候选数（默认 10）")
    p_dd.add_argument("--apply", action="store_true", help="（dedupe 不支持 apply，此参数无效）")

    # ---- tool-audit ----
    p_ta = sub.add_parser("tool-audit", help="输出渠道工具候选清单与失败模式")
    p_ta.add_argument("--out", help="工具尽调表输出路径（可选）")
    p_ta.add_argument("--failures-out", dest="failures_out", help="渠道失败模式输出路径（可选）")
    p_ta.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- sqlite-assess ----
    p_sq = sub.add_parser("sqlite-assess", help="SQLite 引入评估")
    p_sq.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_sq.add_argument("--out", help="评估报告输出路径（可选）")
    p_sq.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- retrieve ----
    p_re = sub.add_parser("retrieve", help="只读检索 Obsidian vault，返回候选条目和命中片段")
    p_re.add_argument("--query", "-q", required=True, help="主题或关键词")
    p_re.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_re.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                      help="最多返回候选数（默认 20）")
    p_re.add_argument("--layer", default="",
                      help="按 obsidian_layer 过滤，逗号分隔，如 topic,published")
    p_re.add_argument("--asset-shape", dest="asset_shape", default="",
                      help="按 asset_shape 过滤，逗号分隔，如 topic,draft")
    p_re.add_argument("--status", default="",
                      help="按 frontmatter status 过滤，逗号分隔，如 selected,drafting")
    p_re.add_argument("--apply", action="store_true", help="不支持；retrieve 永远只读")

    # ---- topic-flow ----
    p_tf = sub.add_parser("topic-flow", help="读取选题库，并在确认后流转选题状态")
    p_tf.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_tf.add_argument("--status", default="", help="读取时按状态过滤，逗号分隔，如 selected,drafting")
    p_tf.add_argument("--max-items", dest="max_items", type=int, default=20,
                      help="最多返回选题数（默认 20）")
    p_tf.add_argument("--topic", default=None,
                      help="要流转状态的选题文件路径；相对 vault，如 选题库/某选题.md")
    p_tf.add_argument("--new-status", dest="new_status", default="selected",
                      help="新状态：candidate/selected/drafting/published/archived")
    p_tf.add_argument("--apply", action="store_true",
                      help="执行状态写入；未传 --topic 时不支持")

    # ---- evidence-cases ----
    p_ec = sub.add_parser("evidence-cases", help="只读召回 raw / note / 项目 changelog 证据案例")
    p_ec.add_argument("--query", "-q", required=True, help="观点或关键词")
    p_ec.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_ec.add_argument("--max-cases", dest="max_cases", type=int, default=5,
                      help="最多返回案例数（默认 5）")
    p_ec.add_argument("--max-candidates", dest="max_candidates", type=int, default=30,
                      help="检索候选上限（默认 30）")
    p_ec.add_argument("--apply", action="store_true", help="不支持；evidence-cases 永远只读")

    # ---- topic-suggest ----
    p_ts = sub.add_parser("topic-suggest", help="只读生成选题建议（note / compiled / published）")
    p_ts.add_argument("--query", "-q", required=True, help="主题或关键词")
    p_ts.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_ts.add_argument("--max-suggestions", dest="max_suggestions", type=int, default=3,
                      help="最多返回选题数（默认 3）")
    p_ts.add_argument("--max-sources", dest="max_sources", type=int, default=3,
                      help="每条选题最多引用证据来源数（默认 3）")
    p_ts.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                      help="检索候选上限（默认 20）")
    p_ts.add_argument("--apply", action="store_true", help="不支持；topic-suggest 永远只读")

    # ---- content-draft ----
    p_cd = sub.add_parser(
        "content-draft",
        help="生成步骤 11 的统一图文卡片短文案（标题 + 短正文 + 标签）",
    )
    p_cd.add_argument("--query", "-q", required=True, help="主题或关键词")
    p_cd.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_cd.add_argument("--max-sources", dest="max_sources", type=int, default=3,
                      help="最多引用来源材料数（默认 3）")
    p_cd.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                      help="检索候选上限（默认 20）")
    p_cd.add_argument(
        "--out",
        dest="out",
        default=None,
        help="输出 Markdown 路径；--apply 时只允许写入 PersonalWiki/分享/草稿/ 下的直接 .md 文件",
    )
    p_cd.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- topic-card-draft ----
    p_tcd = sub.add_parser(
        "topic-card-draft",
        help="从选题库 selected/drafting 选题生成图文卡片草稿",
    )
    p_tcd.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_tcd.add_argument("--topic", default=None,
                       help="选题文件路径；相对 vault，如 选题库/某选题.md。不传则取第一个 selected/drafting 选题")
    p_tcd.add_argument("--max-sources", dest="max_sources", type=int, default=3,
                       help="最多引用来源材料数（默认 3）")
    p_tcd.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                       help="检索候选上限（默认 20）")
    p_tcd.add_argument("--out", default=None,
                       help="输出 Markdown 路径；--apply 时只允许 vault/分享/草稿/ 下的直接 .md 文件")
    p_tcd.add_argument("--apply", action="store_true",
                       help="执行写入并把选题状态流转为 drafting（默认 dry-run）")

    # ---- course-outline ----
    p_co = sub.add_parser(
        "course-outline",
        help="只读生成教程课程大纲（compiled / 项目经验 / SOP）",
    )
    p_co.add_argument("--query", "-q", required=True, help="课程主题或培训目标")
    p_co.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_co.add_argument("--max-items", dest="max_items", type=int, default=4,
                      help="最多返回课程模块数（默认 4）")
    p_co.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                      help="检索候选上限（默认 20）")
    p_co.add_argument("--apply", action="store_true", help="不支持；course-outline 永远只读")

    # ---- card-render ----
    p_cr = sub.add_parser(
        "card-render",
        help="步骤 12：guizang 配图流 preflight（默认 dry-run，不自动发布）",
    )
    p_cr.add_argument("--content-file", dest="content_file", help="步骤 11 产出的 Markdown/JSON 文案文件")
    p_cr.add_argument("--title", help="直接输入标题（与 --body 一起使用）")
    p_cr.add_argument("--body", help="直接输入正文（与 --title 一起使用）")
    p_cr.add_argument("--tags", default="", help="直接输入标签，逗号分隔（可选）")
    p_cr.add_argument(
        "--out",
        dest="out",
        default=None,
        help="dry-run 结果 JSON 路径；只允许 Echo 仓库内 artifacts/tmp 或系统临时目录",
    )

    # ---- usage-artifacts ----
    p_ua = sub.add_parser(
        "usage-artifacts",
        help="生成并落盘配图/案例/教程/发布包产出物",
    )
    p_ua.add_argument("--query", "-q", required=True, help="主题或关键词")
    p_ua.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_ua.add_argument("--max-cases", dest="max_cases", type=int, default=5,
                      help="最多返回案例数（默认 5）")
    p_ua.add_argument("--max-course-items", dest="max_course_items", type=int, default=4,
                      help="最多返回课程模块数（默认 4）")
    p_ua.add_argument("--max-sources", dest="max_sources", type=int, default=3,
                      help="发布包最多引用来源材料数（默认 3）")
    p_ua.add_argument("--max-candidates", dest="max_candidates", type=int, default=30,
                      help="检索候选上限（默认 30）")
    p_ua.add_argument(
        "--out",
        dest="out",
        default=None,
        help="产出物目录；--apply 时只允许写 Echo/artifacts/tmp 或系统临时目录下的新目录",
    )
    p_ua.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- publish-package ----
    p_pp = sub.add_parser(
        "publish-package",
        help="步骤 15：打包统一短文案 + 配图状态，形成发布包（不自动发布）",
    )
    p_pp.add_argument("--query", "-q", required=True, help="主题或关键词")
    p_pp.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_pp.add_argument("--max-sources", dest="max_sources", type=int, default=3,
                      help="最多引用来源材料数（默认 3）")
    p_pp.add_argument("--max-candidates", dest="max_candidates", type=int, default=20,
                      help="检索候选上限（默认 20）")
    p_pp.add_argument(
        "--out",
        dest="out",
        default=None,
        help="发布包目录；--apply 时只允许写 Echo/artifacts/tmp 或系统临时目录下的新目录",
    )
    p_pp.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- publish-status-suggest ----
    p_ps = sub.add_parser(
        "publish-status-suggest",
        help="生成 published 层发布状态回写建议（不自动写正文）",
    )
    p_ps.add_argument("--package", required=True,
                      help="发布包目录或 manifest.json 路径")
    p_ps.add_argument("--platform", default="",
                      help="发布平台，如 xiaohongshu / wechat_xiaolushu")
    p_ps.add_argument("--title", default=None, help="发布标题（可选；优先覆盖发布包标题）")
    p_ps.add_argument("--url", default=None, help="发布链接（可选）")
    p_ps.add_argument("--published-at", dest="published_at", default=None,
                      help="发布时间 ISO 字符串（建议提供，缺失时建议会标阻断项）")
    p_ps.add_argument("--campaign-id", dest="campaign_id", default=None,
                      help="活动 / 发布包 ID（可选；默认取 package_id）")
    p_ps.add_argument("--review-what-worked", dest="review_what_worked", default=None)
    p_ps.add_argument("--review-what-failed", dest="review_what_failed", default=None)
    p_ps.add_argument("--review-next-iteration", dest="review_next_iteration", default=None)
    p_ps.add_argument(
        "--out",
        dest="out",
        default=None,
        help="建议产物目录；--apply 时只允许写 Echo/artifacts/tmp 或系统临时目录下的新目录",
    )
    p_ps.add_argument("--apply", action="store_true",
                      help="写入建议产物目录；不写 PersonalWiki published 正文")

    # ---- publish-backfill ----
    p_pb = sub.add_parser(
        "publish-backfill",
        help="步骤 16：从发布包或显式参数生成/回写 published 记录（默认 dry-run）",
    )
    p_pb.add_argument(
        "--package",
        dest="package",
        default=None,
        help="步骤 15 的发布包目录或 manifest.json 路径（可选）",
    )
    p_pb.add_argument("--title", default=None, help="发布标题（可选；优先覆盖发布包标题）")
    p_pb.add_argument("--platform", default=None, help="实际发布平台（建议显式提供）")
    p_pb.add_argument("--url", default=None, help="发布后的公开链接（可选）")
    p_pb.add_argument("--published-at", dest="published_at", default=None, help="发布时间 ISO 8601")
    p_pb.add_argument("--campaign-id", dest="campaign_id", default=None, help="活动或投放 ID（可选）")
    p_pb.add_argument(
        "--source-material",
        dest="source_materials",
        action="append",
        default=[],
        help="来源材料回指，可重复；例如 raw: 来源资料/a.md / note: 资料页/b.md / compiled: 认知/经验性/c.md",
    )
    p_pb.add_argument("--review-what-worked", dest="review_what_worked", default="", help="复盘：这次什么有效")
    p_pb.add_argument("--review-what-failed", dest="review_what_failed", default="", help="复盘：这次什么失效")
    p_pb.add_argument("--review-next-iteration", dest="review_next_iteration", default="", help="复盘：下一轮怎么改")
    p_pb.add_argument(
        "--out",
        dest="out",
        default=None,
        help="发布回写 Markdown 路径；--apply 时只允许写入 PersonalWiki/分享/已发布/ 或 复盘/ 下直接 .md 文件",
    )
    p_pb.add_argument("--apply", action="store_true", help="执行写入（默认 dry-run）")

    # ---- mvp-recall ----
    p_mr = sub.add_parser(
        "mvp-recall",
        help="步骤 17：只读运行 MVP 召回验收",
    )
    p_mr.add_argument("--query", "-q", required=True, help="3 天后新会话里的一句自然语言召回请求")
    p_mr.add_argument("--vault", help="vault 路径（默认 ~/Obsidian/PersonalWiki）")
    p_mr.add_argument("--max-sources", dest="max_sources", type=int, default=5,
                      help="草稿最多引用来源材料数（默认 5）")
    p_mr.add_argument("--max-candidates", dest="max_candidates", type=int, default=30,
                      help="检索候选上限（默认 30）")
    p_mr.add_argument("--min-raw-facts", dest="min_raw_facts", type=int, default=2,
                      help="raw 层事实依据最低条数（默认 2）")
    p_mr.add_argument("--apply", action="store_true", help="不支持；mvp-recall 永远只读")

    # ---- intake ----
    p_in = sub.add_parser(
        "intake",
        help="端到端 dry-run：URL 或文本一键跑完全链路，输出用户可读报告",
    )
    p_in.add_argument(
        "--input", "-i", dest="input", required=True,
        help="URL 或文本（用户输入）",
    )
    p_in.add_argument(
        "--intent", dest="intent", default="",
        help="意图提示（可选）：例如「帮我存这篇公众号文章」",
    )
    p_in.add_argument(
        "--manual-content", dest="manual_content", default=None,
        help="手动粘贴的正文（公众号等无法自动抓取时使用）",
    )
    p_in.add_argument(
        "--vault", dest="vault", default=None,
        help="Obsidian vault 路径（用于去重；默认 ~/Obsidian/PersonalWiki）",
    )
    p_in.add_argument(
        "--verbose", "-v", action="store_true",
        help="显示草稿预览等更多细节",
    )
    p_in.add_argument(
        "--judgment", dest="judgment", default=None,
        help=(
            "会话 AI 产出的 8 字段判定 JSON 字符串（通过 intake_judge.JUDGE_PROMPT 完成后注入）。"
            "例：'{\"intent_type\": \"external_source\", \"primary_destination\": \"obsidian\", "
            "\"obsidian_layer\": \"raw\", \"raw_level\": \"raw-full\", \"feishu_action\": \"none\", "
            "\"needs_user_confirmation\": false, \"should_reject_or_ask\": false, "
            "\"decision_basis\": \"...\"}'"
        ),
    )
    p_in.add_argument(
        "--json-out", dest="json_out", default=None,
        help="把 orchestrator 原始结果输出为 JSON 文件（可选）",
    )
    p_in.add_argument(
        "--apply", action="store_true",
        help="执行写入：把生成的 Obsidian 草稿真正写入 PersonalWiki raw/note/topic/published 受控层（默认 dry-run）",
    )
    p_in.add_argument(
        "--out", dest="out", default=None,
        help=(
            "--apply 时的目标文件路径（可选）。"
            "不指定时按 router candidate_target 自动推断，默认落 收件箱/。"
            "路径必须在 PersonalWiki 的 来源资料/、收件箱/、资料页/、来源资料/小红书商品/、想法库/、操作/学习/、"
            "操作/工作/、决策/、选题库/、分享/草稿/、分享/已发布/ 或 复盘/ 下；"
            "topic/published 层不接受任意临时 vault。"
        ),
    )

    # ---- apply ----
    sub.add_parser("apply", help="说明 apply 允许/禁止写入的范围")

    return parser


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

_CMD_MAP = {
    "source-object": cmd_source_object,
    "route":         cmd_route,
    "draft":         cmd_draft,
    "handoff":       cmd_handoff,
    "dedupe":        cmd_dedupe,
    "tool-audit":    cmd_tool_audit,
    "sqlite-assess": cmd_sqlite_assess,
    "retrieve":      cmd_retrieve,
    "topic-flow":    cmd_topic_flow,
    "evidence-cases": cmd_evidence_cases,
    "topic-suggest": cmd_topic_suggest,
    "topic-card-draft": cmd_topic_card_draft,
    "content-draft": cmd_content_draft,
    "course-outline": cmd_course_outline,
    "card-render":   cmd_card_render,
    "usage-artifacts": cmd_usage_artifacts,
    "publish-package": cmd_publish_package,
    "publish-status-suggest": cmd_publish_status_suggest,
    "publish-backfill": cmd_publish_backfill,
    "mvp-recall":    cmd_mvp_recall,
    "intake":        cmd_intake,
    "apply":         cmd_apply,
}


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)

    if not args.command:
        parser.print_help()
        sys.exit(0)

    handler = _CMD_MAP.get(args.command)
    if handler is None:
        _die(f"未知命令: {args.command}")

    handler(args)


if __name__ == "__main__":
    main()
