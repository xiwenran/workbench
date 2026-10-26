#!/usr/bin/env python3
from __future__ import annotations

# NOTE: 本脚本依赖 Python 3.10+ 语法（dataclass slots、X|Y 联合类型）。
# 若系统默认 python3 < 3.10，自动用 python3.13 重新执行。
import sys as _sys
if _sys.version_info < (3, 10):
    import os as _os
    _os.execv("/usr/local/bin/python3.13", ["/usr/local/bin/python3.13"] + _sys.argv)

import argparse
import difflib
import fcntl
import hashlib
import json
import os
import math
import re
import sys
import tempfile
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path
from typing import Any

try:
    import yaml
except ImportError as exc:  # pragma: no cover - project install normally provides PyYAML.
    raise ImportError(
        "读取 types.yml 需要 PyYAML（pip install pyyaml）。这是 capture.py 的核心依赖，"
        "不做静默兜底——请先安装 PyYAML 再运行。"
    ) from exc

REPO_ROOT = Path(__file__).resolve().parents[2]
LINT_DIR = REPO_ROOT / "scripts" / "obsidian_lint"
if str(LINT_DIR) not in sys.path:
    sys.path.insert(0, str(LINT_DIR))

from graph import Page, build_graph  # noqa: E402


DEFAULT_VAULT = Path("~/Obsidian/PersonalWiki").expanduser()
STOPWORDS = {
    "the",
    "and",
    "for",
    "with",
    "this",
    "that",
    "from",
    "into",
    "已经",
    "这个",
    "那个",
    "不是",
    "可以",
    "因为",
    "所以",
    "如果",
    "但是",
    "需要",
    "确认",
    "生成",
    "进行",
    "一个",
    "我们",
    "你们",
}
TYPES_YML_PATH = Path(__file__).resolve().parent / "types.yml"


def load_types(path: str | Path | None = None) -> list[dict[str, Any]]:
    """读取 types.yml（记录类型唯一真相源），返回规范化后的类型条目列表。

    每个条目至少含 route / script_type（缺省等于 route）/ flow / target，
    可选 write_mode / needs_category / note。缺失 PyYAML 时在模块导入阶段
    已经 raise，这里不再兜底默认值。
    """
    types_path = Path(path).expanduser() if path else TYPES_YML_PATH
    raw = types_path.read_text(encoding="utf-8")
    data = yaml.safe_load(raw) or {}
    entries = data.get("types") or []
    normalized: list[dict[str, Any]] = []
    for entry in entries:
        route = entry["route"]
        normalized.append(
            {
                "route": route,
                "script_type": entry.get("script_type", route),
                "flow": entry["flow"],
                "target": entry.get("target", ""),
                "write_mode": entry.get("write_mode", ""),
                "needs_category": bool(entry.get("needs_category", False)),
                "note": entry.get("note", ""),
            }
        )
    return normalized


_TYPE_ENTRIES: list[dict[str, Any]] = load_types()
TYPE_TO_DIR = {
    entry["script_type"]: entry["target"]
    for entry in _TYPE_ENTRIES
    if entry["flow"] == "plan"
}
TARGET_BY_TYPE = {entry["script_type"]: entry["target"] for entry in _TYPE_ENTRIES}
FLOW_BY_TYPE = {entry["script_type"]: entry["flow"] for entry in _TYPE_ENTRIES}
ROUTE_TO_SCRIPT_TYPE = {entry["route"]: entry["script_type"] for entry in _TYPE_ENTRIES}
SUPPORTED_RECORD_TYPES: frozenset[str] = frozenset(
    {entry["script_type"] for entry in _TYPE_ENTRIES} | {"note"}
)
PLAN_CATEGORY_TO_DIR = {
    "engineering_project": "方案/工程项目",
    "content_product": "方案/内容产品",
    "content_archive": "方案/内容档案",
    "idea_or_decision": "方案/暂缓决策",
    "historical_archive": "方案/历史归档",
}
DRY_RUN_REQUIRED_FIELDS = {
    "route_id",
    "template_id",
    "allowed_anchor",
    "operation",
    "duplicate_policy",
    "no_safe_route",
}
DRY_RUN_OPERATIONS = {"append", "replace_zone", "insert_after"}
DRY_RUN_DUPLICATE_POLICIES = {"allow", "block", "replace"}

# ---------------------------------------------------------------------------
# create 子命令：新建页面（plan 流的落盘入口，独立于 _compute_write 的更新流）。
# 白名单根与禁区前缀须与 scripts/shared/pretool-cross-project-check.sh 的
# PERSONALWIKI 白名单/禁区表保持一致——两处任一改动都要同步另一处。
# ---------------------------------------------------------------------------
CREATE_OPERATIONS = {"create_only"}
CREATE_REQUIRED_FIELDS = {"route_id", "target_file", "operation", "requires_user_confirmation"}
CREATE_ALLOWED_ROOTS = (
    "方案/",
    "项目/",
    "认知/",
    "复盘/",
    "决策/",
    "操作/",
    "想法库/",
    "选题库/",
    "来源资料/",
    "分享/草稿/",
    "规范/",
)
CREATE_FORBIDDEN_PREFIXES = (
    "来源资料/个人档案/",
    "_templates/",
    ".obsidian/",
    ".git/",
)

# ---------------------------------------------------------------------------
# move 子命令：移动 vault 内已有 Markdown 文件，联动改写全库带路径 wikilink
# 与 docs/obsidian-sync-map.yml 中的 article 路径。白名单根/禁区前缀复用
# CREATE_ALLOWED_ROOTS / CREATE_FORBIDDEN_PREFIXES，不另起一套判据。
# ---------------------------------------------------------------------------
DEFAULT_SYNC_MAP = REPO_ROOT / "docs" / "obsidian-sync-map.yml"
_WIKILINK_MOVE_RE = re.compile(r"\[\[(?P<path>[^\]\|#]+?)(?P<anchor>#[^\]\|]+)?(?P<alias>\|[^\]]+)?\]\]")
_ARTICLE_LINE_RE = re.compile(r'^(?P<indent>\s*-?\s*article:\s*)(?P<quote>["\'])(?P<value>.*)(?P=quote)\s*$')


@dataclass(slots=True)
class Concept:
    name: str
    reason: str
    source: str = "fallback"


@dataclass(slots=True)
class RelatedPage:
    path: str
    title: str
    score: float
    reason: str


@dataclass(slots=True)
class CapturePlan:
    record_type: str
    title: str
    target_dir: str
    concepts: list[Concept]
    related_pages: list[RelatedPage]
    next_step: str


@dataclass(slots=True)
class ObsidianDryRunResult:
    route_id: str
    target_file: str
    operation: str
    allowed_anchor: str
    blocked: bool
    message: str
    diff: str


@dataclass(slots=True)
class CurrentReadResult:
    status: str
    source_path: str
    selector: dict[str, str]
    content: str
    source_sha256: str
    reason: str
    unknown_count: int = 0


def _read_input(args: argparse.Namespace) -> str:
    if args.input:
        return Path(args.input).expanduser().read_text(encoding="utf-8")
    if args.text:
        return args.text
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise SystemExit("请通过 --text、--input 或 stdin 提供待摄入内容。")


def _read_content_arg(args: argparse.Namespace) -> str:
    """按参数来源显式取值：字面正文 / 文件路径 / stdin，不做路径猜测。"""
    if args.content is not None:
        return args.content
    content_file = args.content_file
    if content_file == "-":
        return sys.stdin.read()
    path = Path(content_file).expanduser()
    if not path.exists():
        raise SystemExit(f"错误：--content-file 指向的文件不存在：{content_file}")
    return path.read_text(encoding="utf-8")


_ASCII_CONCEPT_MIN_LEN = 3


def _split_chinese_phrase(phrase: str) -> list[str]:
    """按虚词切分中文短语，不做机械硬切。

    超过 8 字的块不是词，是没被虚词命中的长句残留——直接丢弃，不再用
    4 字滑窗硬切（那会产出「今天在」这类无意义碎片）。
    """
    phrase = re.sub(r"(需要|可以|应该|必须|先|再|和|与|及|的|了|把|被|到|为|是)", " ", phrase)
    pieces = [piece.strip() for piece in phrase.split() if len(piece.strip()) >= 2]
    return [piece for piece in pieces if len(piece) <= 8]


def _tokenize(text: str) -> list[str]:
    tokens: list[str] = []
    for match in re.finditer(r"[A-Za-z0-9_\-]{2,}|[\u4e00-\u9fff]{2,}", text):
        raw = match.group(0)
        if re.fullmatch(r"[\u4e00-\u9fff]+", raw):
            tokens.extend(_split_chinese_phrase(raw))
        else:
            tokens.append(raw)

    cleaned: list[str] = []
    for token in tokens:
        normalized = token.strip("._- ")
        is_ascii = normalized.isascii()
        min_len = _ASCII_CONCEPT_MIN_LEN if is_ascii else 2
        if len(normalized) < min_len:
            continue
        if normalized.lower() in STOPWORDS or normalized in STOPWORDS:
            continue
        cleaned.append(normalized)
    return cleaned


def extract_concepts(text: str, limit: int = 5) -> list[Concept]:
    """降级路径：无模型抽取的概念输入时，按词频统计推断概念。

    每条产出显式标注 source="fallback"，reason 前缀 [降级]，提醒使用方
    这是准确度有限的兜底结果，不是模型判断。
    """
    tokens = _tokenize(text)
    counts: dict[str, int] = {}
    first_seen: dict[str, int] = {}
    first_token: dict[str, str] = {}
    for index, token in enumerate(tokens):
        key = token.lower() if token.isascii() else token
        counts[key] = counts.get(key, 0) + 1
        first_seen.setdefault(key, index)
        first_token.setdefault(key, token)

    ranked = sorted(counts, key=lambda item: (-counts[item], first_seen[item], item))
    concepts: list[Concept] = []
    for key in ranked:
        if len(concepts) >= limit:
            break
        name = first_token[key]
        concepts.append(
            Concept(
                name=name,
                reason=f"[降级]内容中高频出现 {counts[key]} 次，适合作为摄入锚点。",
                source="fallback",
            )
        )
    return concepts


def _page_text(page: Page) -> str:
    tags = page.frontmatter.get("tags", "")
    if isinstance(tags, list):
        tags_text = " ".join(str(item) for item in tags)
    else:
        tags_text = str(tags)
    return "\n".join([page.title, page.rel_path, page.page_type, tags_text, page.body[:2000]])


def find_related_pages(vault: Path, concepts: list[Concept], top_n: int = 8) -> list[RelatedPage]:
    """纯文本召回：大小写不敏感 + ASCII 概念词边界匹配 + IDF 惩罚 + 相对阈值。

    不做图扩散（图构建仍复用 obsidian_lint 的 graph.py，只用来算链接度加分）。
    过泛的概念（命中页数超过总页数 20%）整体剔除，避免 `.py` 这类后缀
    噪声把召回拖成"随便一篇含 .py 的文档都算相关"。
    """
    graph, pages = build_graph(vault)
    total_pages = len(pages)
    if total_pages == 0 or not concepts:
        return []

    usable_concepts = [
        concept.name
        for concept in concepts
        if not (concept.name.isascii() and len(concept.name) < _ASCII_CONCEPT_MIN_LEN)
    ]
    if not usable_concepts:
        return []

    # 用 ASCII-only 边界而不是 \b：Python re 把 CJK 字符也算作 \w，
    # \b 在「Obsidian自动归档机制」这类中英文无空格拼接处不会断词，
    # 导致紧贴中文的英文概念永远匹配不上标题/正文。
    ascii_patterns = {
        name: re.compile(
            r"(?<![A-Za-z0-9_])" + re.escape(name) + r"(?![A-Za-z0-9_])",
            re.IGNORECASE,
        )
        for name in usable_concepts
        if name.isascii()
    }

    # 第一遍：收集每个概念在每页的命中信息，同时统计每个概念的命中页数（df）。
    per_page_hits: dict[str, dict[str, dict[str, Any]]] = {}
    concept_hit_pages: dict[str, set[str]] = {name: set() for name in usable_concepts}

    for rel_path, page in pages.items():
        haystack = _page_text(page).lower()
        title_lower = page.title.lower()
        path_lower = page.rel_path.lower()
        hits_for_page: dict[str, dict[str, Any]] = {}
        for name in usable_concepts:
            if name.isascii():
                pattern = ascii_patterns[name]
                hits = len(pattern.findall(haystack))
                title_hit = bool(pattern.search(title_lower))
                path_hit = bool(pattern.search(path_lower))
            else:
                name_lower = name.lower()
                hits = haystack.count(name_lower)
                title_hit = name_lower in title_lower
                path_hit = name_lower in path_lower
            if hits or title_hit or path_hit:
                concept_hit_pages[name].add(rel_path)
                hits_for_page[name] = {"hits": hits, "title_hit": title_hit, "path_hit": path_hit}
        per_page_hits[rel_path] = hits_for_page

    idf_weight: dict[str, float] = {}
    for name in usable_concepts:
        df = len(concept_hit_pages[name])
        if df == 0 or df > total_pages * 0.20:
            continue
        idf_weight[name] = math.log(total_pages / (1 + df))

    if not idf_weight:
        return []

    # 第二遍：基于 idf 加权计分。
    scored: list[RelatedPage] = []
    for rel_path, page in pages.items():
        score = 0.0
        reasons: list[str] = []
        for name, weight in idf_weight.items():
            hit_info = per_page_hits[rel_path].get(name)
            if not hit_info:
                continue
            local_score = 0.0
            if hit_info["hits"]:
                local_score += min(hit_info["hits"], 5) * 2.0
                reasons.append(f"命中 `{name}` {hit_info['hits']} 次")
            if hit_info["title_hit"]:
                local_score += 6.0
                reasons.append(f"标题包含 `{name}`")
            if hit_info["path_hit"]:
                local_score += 2.0
                reasons.append(f"路径包含 `{name}`")
            score += local_score * weight

        outgoing = graph.out_degree(rel_path)
        incoming = graph.in_degree(rel_path)
        if score > 0 and (incoming or outgoing):
            score += min(incoming + outgoing, 6) * 0.5
            reasons.append(f"已有链接度 {incoming + outgoing}")

        if score <= 0:
            continue
        scored.append(RelatedPage(path=rel_path, title=page.title, score=round(score, 2), reason="；".join(reasons[:3])))

    if not scored:
        return []

    scored.sort(key=lambda item: (-item.score, item.path))
    threshold = 0.35 * scored[0].score
    filtered = [item for item in scored if item.score >= threshold]
    return filtered[:top_n]


def build_capture_plan(
    text: str,
    *,
    vault: Path = DEFAULT_VAULT,
    record_type: str = "note",
    title: str = "",
    plan_category: str = "",
    concept_limit: int = 5,
    related_limit: int = 8,
    concepts: list[Concept] | None = None,
) -> CapturePlan:
    if record_type not in SUPPORTED_RECORD_TYPES:
        valid_types = "、".join(sorted(SUPPORTED_RECORD_TYPES))
        raise ValueError(
            f"不支持的 record_type：{record_type!r}。合法值：{valid_types}"
        )
    if FLOW_BY_TYPE.get(record_type) == "dry-run":
        target = TARGET_BY_TYPE.get(record_type, "")
        raise ValueError(
            f"{record_type} 走 dry-run 更新协议（目标 {target}），请用 dry-run 子命令，不走 plan 概念召回。"
        )
    # 概念传入是主路径：非空列表直接使用，完全跳过词频抽取；
    # 为 None 或空列表才走词频降级路径。
    resolved_concepts = concepts if concepts else extract_concepts(text, limit=concept_limit)
    related_pages = find_related_pages(vault, resolved_concepts, top_n=related_limit) if vault.exists() else []
    inferred_title = title or (resolved_concepts[0].name if resolved_concepts else "未命名记录")
    target_dir = TYPE_TO_DIR.get(record_type, "")
    if record_type == "plan" and not plan_category:
        raise ValueError("方案类记录必须提供 --plan-category，不能写入方案根目录。")
    if record_type == "plan":
        target_dir = PLAN_CATEGORY_TO_DIR[plan_category]
    return CapturePlan(
        record_type=record_type,
        title=inferred_title,
        target_dir=target_dir,
        concepts=resolved_concepts,
        related_pages=related_pages,
        next_step="请用户确认概念与关联页面后，再运行 draft 生成草稿。",
    )


def render_plan_markdown(plan: CapturePlan) -> str:
    lines = [
        f"目标目录：`{plan.target_dir or '未指定'}`",
    ]
    if any(concept.source == "fallback" for concept in plan.concepts):
        lines.append("⚠️ 本次为降级召回：概念由词频统计推断，未由模型提供，准确度有限。")
    lines.extend(
        [
            "",
            "本次涉及概念：",
            *[f"- {concept.name} — {concept.reason}" for concept in plan.concepts],
            "",
            "vault 中可关联页面（按相关度）：",
        ]
    )
    if plan.related_pages:
        lines.extend(
            f"- [[{Path(page.path).with_suffix('').as_posix()}]] — {page.reason}"
            for page in plan.related_pages
        )
    else:
        lines.append("- 暂未找到明确关联页。")
    lines.extend(
        [
            "",
            "以上概念与关联页面是否准确？可以直接纠正后再生成草稿。",
        ]
    )
    return "\n".join(lines) + "\n"


def _yaml_list(items: list[str]) -> str:
    if not items:
        return "[]"
    return "[" + ", ".join(json.dumps(item, ensure_ascii=False) for item in items) + "]"


def render_draft_markdown(
    text: str,
    plan: CapturePlan,
    *,
    status: str = "draft",
    created: date | None = None,
) -> str:
    created = created or date.today()
    related_links = [Path(page.path).with_suffix("").as_posix() for page in plan.related_pages]
    concept_names = [concept.name for concept in plan.concepts]
    link_line = "、".join(f"[[{link}]]" for link in related_links[:5])
    concept_line = "、".join(concept_names)
    body = text.strip()
    if link_line:
        body = f"关联页面：{link_line}\n\n{body}"
    if concept_line:
        body = f"核心概念：{concept_line}\n\n{body}"

    return (
        "---\n"
        f"title: {json.dumps(plan.title, ensure_ascii=False)}\n"
        f"date: {created.isoformat()}\n"
        f"type: {plan.record_type}\n"
        f"status: {status}\n"
        f"tags: {_yaml_list(concept_names)}\n"
        f"related: {_yaml_list(related_links)}\n"
        f"target_dir: {json.dumps(plan.target_dir, ensure_ascii=False)}\n"
        "---\n\n"
        f"# {plan.title}\n\n"
        f"{body}\n"
    )


def _plan_from_json(path: str) -> CapturePlan:
    data = json.loads(Path(path).expanduser().read_text(encoding="utf-8"))
    target_dir = data.get("target_dir", TYPE_TO_DIR.get(data["record_type"], ""))
    if data["record_type"] == "plan" and target_dir == "方案":
        raise SystemExit("方案类 plan JSON 缺少中文分类 target_dir，请重新运行 plan 并提供 --plan-category。")
    return CapturePlan(
        record_type=data["record_type"],
        title=data["title"],
        target_dir=target_dir,
        concepts=[Concept(**item) for item in data.get("concepts", [])],
        related_pages=[RelatedPage(**item) for item in data.get("related_pages", [])],
        next_step=data.get("next_step", ""),
    )


def load_write_protocol(path: str | Path) -> dict[str, Any]:
    protocol_path = Path(path).expanduser()
    raw = protocol_path.read_text(encoding="utf-8")
    if protocol_path.suffix.lower() in {".yml", ".yaml"}:
        data = yaml.safe_load(raw) or {}
    else:
        data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("写入协议必须是对象。")
    return data


def _validate_write_protocol(protocol: dict[str, Any]) -> tuple[bool, str]:
    missing = sorted(field for field in DRY_RUN_REQUIRED_FIELDS if not protocol.get(field))
    if missing:
        return False, "写入协议缺少必填字段：" + ", ".join(missing)

    operation = str(protocol["operation"])
    if operation not in DRY_RUN_OPERATIONS:
        return False, f"不支持的 operation：{operation}"

    duplicate_policy = str(protocol["duplicate_policy"])
    if duplicate_policy not in DRY_RUN_DUPLICATE_POLICIES:
        return False, f"不支持的 duplicate_policy：{duplicate_policy}"

    if str(protocol["no_safe_route"]) != "block":
        return False, "no_safe_route 必须为 block。"

    if not protocol.get("target_file"):
        return False, "无安全路由：缺少 target_file。"

    if protocol.get("requires_user_confirmation") is not True:
        return False, "写入协议必须要求用户确认：requires_user_confirmation: true。"

    return True, "OK"


def _resolve_target_file(vault: Path, target_file: str) -> Path:
    path = Path(target_file).expanduser()
    resolved = path if path.is_absolute() else vault / path
    try:
        resolved.resolve().relative_to(vault.resolve())
    except ValueError as exc:
        raise ValueError("无安全路由：target_file 必须位于 vault 内。") from exc
    return resolved


def _relative_posix(vault: Path, path: Path) -> str:
    """path 相对 vault 的 posix 形式；调用方须已确认 path 在 vault 内。"""
    return path.resolve().relative_to(vault.resolve()).as_posix()


def _check_allowed_root(rel_posix: str) -> str | None:
    """create / move 共用的白名单根判据；命中禁区或不在白名单根都拒绝。"""
    if any(rel_posix.startswith(prefix) for prefix in CREATE_FORBIDDEN_PREFIXES):
        return f"无安全路由：目标路径命中禁区前缀：{rel_posix}"
    if not any(rel_posix.startswith(root) for root in CREATE_ALLOWED_ROOTS):
        return f"无安全路由：目标路径不在白名单根内：{rel_posix}"
    return None


def _find_anchor_line(lines: list[str], allowed_anchor: str) -> int | None:
    for index, line in enumerate(lines):
        if line.strip() == allowed_anchor.strip():
            return index
    return None


def _heading_level(line: str) -> int | None:
    match = re.match(r"^(#+)\s+", line)
    return len(match.group(1)) if match else None


_ZONE_START_RE = re.compile(r'^\s*<!--\s*sync:start\s+section="([^"]+)"\s*-->\s*(?:\r?\n)?$')
_ZONE_END_RE = re.compile(r"^\s*<!--\s*sync:end\s*-->\s*(?:\r?\n)?$")
_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")


def _iter_lines_outside_fences(text: str):
    """产出代码围栏外的行及字符偏移。"""
    fence_char = ""
    fence_length = 0
    offset = 0
    for line in text.splitlines(keepends=True):
        match = _FENCE_RE.match(line)
        if match:
            marker = match.group(1)
            if not fence_char:
                fence_char = marker[0]
                fence_length = len(marker)
                offset += len(line)
                continue
            if marker[0] == fence_char and len(marker) >= fence_length:
                fence_char = ""
                fence_length = 0
                offset += len(line)
                continue
        if not fence_char:
            yield line, offset
        offset += len(line)


def _parse_sync_zones(text: str) -> tuple[dict[str, tuple[int, int]], str | None]:
    """严格解析同步区；重复、嵌套、孤立或未闭合标记均拒绝。"""
    zones: dict[str, tuple[int, int]] = {}
    active_name: str | None = None
    inner_start = 0
    for line, offset in _iter_lines_outside_fences(text):
        start_match = _ZONE_START_RE.match(line)
        end_match = _ZONE_END_RE.match(line)
        stripped = line.strip()
        if re.match(r"^<!--\s*sync:start\b", stripped) and start_match is None:
            return {}, "malformed_zone"
        if re.match(r"^<!--\s*sync:end\b", stripped) and end_match is None:
            return {}, "malformed_zone"
        if start_match:
            name = start_match.group(1)
            if active_name is not None:
                return {}, "nested_zone"
            if name in zones:
                return {}, "duplicate_zone"
            active_name = name
            inner_start = offset + len(line)
        elif end_match:
            if active_name is None:
                return {}, "orphan_zone_end"
            zones[active_name] = (inner_start, offset)
            active_name = None
    if active_name is not None:
        return {}, "unclosed_zone"
    return zones, None


def _select_markdown_section(text: str, section: str) -> tuple[str | None, str | None]:
    requested = re.sub(r"^#{1,6}\s+", "", section.strip()).strip()
    headings: list[tuple[int, int, str]] = []
    for line, offset in _iter_lines_outside_fences(text):
        match = re.match(r"^(#{1,6})\s+(.+?)\s*(?:\r?\n)?$", line)
        if match:
            title = re.sub(r"\s+#+\s*$", "", match.group(2)).strip()
            headings.append((offset, len(match.group(1)), title))
    matches = [item for item in headings if item[2] == requested]
    if len(matches) != 1:
        return None, "section_not_unique"
    start, level, _ = matches[0]
    end = len(text)
    passed_start = False
    for offset, candidate_level, _ in headings:
        if offset == start:
            passed_start = True
            continue
        if passed_start and candidate_level <= level:
            end = offset
            break
    return text[start:end], None


def _roadmap_item_status(heading: str, stage: str) -> str | None:
    marker_statuses = (
        ("🔸", "draft"),
        ("🔹", "dry_run"),
        ("⏸", "waiting"),
        ("🚧", "in_progress"),
    )
    heading_active = [status for marker, status in marker_statuses if marker in heading]
    heading_closed = bool(
        "✅" in heading
        or re.search(r"已完成|已关闭|已归档|已收口|已终止|已撤销|已作废|全部交付", heading)
    )
    if heading_closed and heading_active:
        return "unknown"
    if heading_closed:
        return None
    if len(set(heading_active)) > 1:
        return "unknown"
    if heading_active:
        return heading_active[0]
    if "阻塞" in heading or re.search(r"\bblocked\b", heading, re.IGNORECASE):
        return "blocked"
    if re.search(r"施工中|进行中|修复中|运行态", heading):
        return "in_progress"
    if re.search(r"待(?:确认|处理|验证|发布|排期|施工|修复|补齐|用户|终审|授权)", heading):
        return "waiting"

    stage_active = [status for marker, status in marker_statuses if marker in stage]
    if len(set(stage_active)) > 1:
        return "unknown"
    if stage_active:
        return stage_active[0]
    stage_prefix = stage.lstrip()
    if re.match(r"^(?:🚫\s*)?(?:阻塞|blocked)\b", stage_prefix, re.IGNORECASE):
        return "blocked"
    if re.match(r"^(?:施工中|进行中|修复中|运行态|返工)", stage_prefix):
        return "in_progress"
    if re.match(r"^(?:待|未完成|未实现|未验证|未发布|未排期)", stage_prefix):
        return "waiting"
    if re.match(r"^(?:观察期|生产观察期)", stage_prefix):
        return "observing"
    if "✅" in stage_prefix or re.match(
        r"^(?:已完成|已关闭|已归档|已收口|已终止|已撤销|已作废|完成)\b",
        stage_prefix,
    ):
        return None
    return "unknown"


def _select_roadmap_index(text: str) -> tuple[str | None, str | None, int]:
    current_section, error = _select_markdown_section(text, "当前主线状态")
    if error is not None or current_section is None:
        return None, "roadmap_current_section_missing", 0

    headings: list[tuple[int, str]] = []
    for line, offset in _iter_lines_outside_fences(current_section):
        match = re.match(r"^###\s+(.+?)\s*(?:\r?\n)?$", line)
        if match:
            headings.append((offset, match.group(1).strip()))

    items: list[dict[str, str]] = []
    unknown_count = 0
    for index, (start, heading) in enumerate(headings):
        end = headings[index + 1][0] if index + 1 < len(headings) else len(current_section)
        body = current_section[start:end]
        stage = ""
        for line, _ in _iter_lines_outside_fences(body):
            match = re.match(
                r"^\s*[-*]\s+(?:\*\*)?当前阶段(?:\*\*)?[：:]\s*(.*)$",
                line.rstrip("\r\n"),
            )
            if match:
                stage = match.group(1).strip()
                break
        id_match = re.match(r"^\[([^\]]+)\]\s*(.*)$", heading)
        status = _roadmap_item_status(heading, stage)
        if not id_match or status == "unknown":
            unknown_count += 1
            continue
        if status is None:
            continue
        item_id = id_match.group(1).strip()
        title = re.split(r"[🚧🔹🔸⏸✅❌↩]", id_match.group(2), maxsplit=1)[0].strip()
        if not title:
            title = item_id
        items.append(
            {
                "id": item_id,
                "title": title,
                "status": status,
                "section": heading,
            }
        )
    if not items:
        return None, "roadmap_no_active_items", unknown_count
    return json.dumps(items, ensure_ascii=False, separators=(",", ":")), None, unknown_count


def read_current(
    path_value: str,
    *,
    zone: str | None = None,
    section: str | None = None,
    roadmap: bool = False,
) -> CurrentReadResult:
    selector_type = "roadmap" if roadmap else ("section" if section is not None else "zone")
    selector_value = "当前主线状态" if roadmap else (section if section is not None else (zone or "current"))
    selector = {"type": selector_type, "value": selector_value}
    path = Path(path_value).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    source_path = str(path.resolve())

    def unknown(reason: str, source_sha256: str = "", unknown_count: int = 0) -> CurrentReadResult:
        return CurrentReadResult("unknown", source_path, selector, "", source_sha256, reason, unknown_count)

    if path.suffix.lower() != ".md":
        return unknown("not_markdown")
    if not path.is_file():
        return unknown("file_missing")
    try:
        source_bytes = path.read_bytes()
        source_sha256 = hashlib.sha256(source_bytes).hexdigest()
    except OSError:
        return unknown("read_error")
    try:
        text = source_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return unknown("decode_error", source_sha256)

    unknown_count = 0
    if roadmap:
        content, error, unknown_count = _select_roadmap_index(text)
    elif section is not None:
        content, error = _select_markdown_section(text, section)
    else:
        zones, error = _parse_sync_zones(text)
        bounds = zones.get(selector_value) if error is None else None
        if bounds is None:
            content = None
            error = error or "zone_missing"
        else:
            content = text[bounds[0] : bounds[1]]
    if error is not None or content is None:
        return unknown(error or "selection_unknown", source_sha256, unknown_count)
    reason = "unclassified_items" if unknown_count else ""
    return CurrentReadResult("ok", source_path, selector, content, source_sha256, reason, unknown_count)


def _find_section_end(lines: list[str], anchor_index: int) -> int:
    anchor_level = _heading_level(lines[anchor_index])
    if anchor_level is None:
        return len(lines)
    for index in range(anchor_index + 1, len(lines)):
        level = _heading_level(lines[index])
        if level is not None and level <= anchor_level:
            return index
    return len(lines)


def _normalized_content(text: str) -> str:
    return text.strip()


def _make_diff(before: list[str], after: list[str], *, target_file: str, allowed_anchor: str) -> str:
    diff_lines = list(
        difflib.unified_diff(
            before,
            after,
            fromfile=f"a/{target_file}",
            tofile=f"b/{target_file}",
            lineterm="",
        )
    )
    header = [f"@@ allowed_anchor: {allowed_anchor} @@"]
    return "\n".join(header + diff_lines) + "\n"


@dataclass
class _WriteComputation:
    route_id: str
    target_file: str
    operation: str
    allowed_anchor: str
    blocked: bool
    message: str
    diff: str
    target_path: Path | None
    after_text: str | None
    source_sha256: str


def _compute_write(
    protocol: dict[str, Any],
    content: str,
    *,
    vault: Path,
) -> _WriteComputation:
    """校验写入协议并计算 before/after，供 dry-run 与正式写入共用，唯一一份校验逻辑。"""
    route_id = str(protocol.get("route_id", ""))
    target_file_value = str(protocol.get("target_file", ""))
    operation = str(protocol.get("operation", ""))
    allowed_anchor = str(protocol.get("allowed_anchor", ""))

    def _blocked(message: str) -> _WriteComputation:
        return _WriteComputation(
            route_id,
            target_file_value,
            operation,
            allowed_anchor,
            True,
            message,
            "",
            None,
            None,
            "",
        )

    valid, message = _validate_write_protocol(protocol)
    if not valid:
        return _blocked(message)

    try:
        target_path = _resolve_target_file(vault, target_file_value)
    except ValueError as exc:
        return _blocked(str(exc))
    if not target_path.exists():
        return _blocked(f"无安全路由：目标文件不存在：{target_path}")

    try:
        before_bytes = target_path.read_bytes()
        before_text = before_bytes.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return _blocked("无安全路由：目标文件无法按 UTF-8 读取。")
    source_sha256 = hashlib.sha256(before_bytes).hexdigest()
    if operation == "replace_zone":
        expected_sha256 = str(protocol.get("expected_source_sha256", ""))
        if not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
            return _blocked("replace_zone 必须提供合法的 expected_source_sha256。")
        if expected_sha256 != source_sha256:
            return _blocked("源版本已变化：expected_source_sha256 不匹配。")
    new_content = _normalized_content(content)
    if not new_content:
        return _blocked("待写入内容为空。")

    duplicate_policy = str(protocol["duplicate_policy"])
    if duplicate_policy == "block" and new_content in before_text:
        return _blocked("重复内容：duplicate_policy=block。")

    before = before_text.splitlines()
    after = list(before)
    after_text: str | None = None
    if operation in {"append", "insert_after"}:
        anchor_index = _find_anchor_line(before, allowed_anchor)
        if anchor_index is None:
            return _blocked("无安全路由：allowed_anchor 不存在。")
        insert_lines = new_content.splitlines()
        if operation == "insert_after":
            insert_at = anchor_index + 1
            after[insert_at:insert_at] = ["", *insert_lines]
        else:
            insert_at = _find_section_end(before, anchor_index)
            prefix = [] if insert_at > 0 and before[insert_at - 1] == "" else [""]
            after[insert_at:insert_at] = [*prefix, *insert_lines]
    elif operation == "replace_zone":
        if re.search(r"<!--\s*sync:(?:start|end)\b", new_content):
            return _blocked("待写入内容不得包含 sync start/end 标记。")
        zones, zone_error = _parse_sync_zones(before_text)
        bounds = zones.get(allowed_anchor) if zone_error is None else None
        if bounds is None:
            return _blocked("无安全路由：sync zone 缺失、重复或结构畸形。")
        inner_start, inner_end = bounds
        old_inner = before_text[inner_start:inner_end]
        line_ending = "\r\n" if old_inner.endswith("\r\n") else ("\n" if old_inner.endswith("\n") else "")
        replacement = new_content.rstrip("\r\n") + line_ending
        after_text = before_text[:inner_start] + replacement + before_text[inner_end:]
        after = after_text.splitlines()
    else:
        return _blocked(f"不支持的 operation：{operation}")

    diff = _make_diff(before, after, target_file=target_file_value, allowed_anchor=allowed_anchor)
    if after_text is None:
        after_text = "\n".join(after)
        if before_text.endswith("\n"):
            after_text += "\n"
    return _WriteComputation(
        route_id,
        target_file_value,
        operation,
        allowed_anchor,
        False,
        "dry-run diff 已生成，未写入目标文件；正式写入前需要用户确认。",
        diff,
        target_path,
        after_text,
        source_sha256,
    )


def render_obsidian_dry_run(
    protocol: dict[str, Any],
    content: str,
    *,
    vault: Path = DEFAULT_VAULT,
) -> ObsidianDryRunResult:
    computed = _compute_write(protocol, content, vault=vault)
    return ObsidianDryRunResult(
        computed.route_id,
        computed.target_file,
        computed.operation,
        computed.allowed_anchor,
        computed.blocked,
        computed.message,
        computed.diff,
    )


@dataclass
class ObsidianWriteResult:
    route_id: str
    target_file: str
    operation: str
    allowed_anchor: str
    blocked: bool
    written: bool
    message: str
    target_path: str
    lines_changed: int


def render_obsidian_write(
    protocol: dict[str, Any],
    content: str,
    *,
    vault: Path = DEFAULT_VAULT,
    confirm: bool,
) -> ObsidianWriteResult:
    """正式写入；确认写入时用目标 fd 协作锁串行 capture 写者。"""

    def blocked_result(message: str, target_path: str = "") -> ObsidianWriteResult:
        return ObsidianWriteResult(
            str(protocol.get("route_id", "")),
            str(protocol.get("target_file", "")),
            str(protocol.get("operation", "")),
            str(protocol.get("allowed_anchor", "")),
            True,
            False,
            message,
            target_path,
            0,
        )

    if not confirm:
        computed = _compute_write(protocol, content, vault=vault)
        if computed.blocked:
            return blocked_result(computed.message)
        return ObsidianWriteResult(
            computed.route_id,
            computed.target_file,
            computed.operation,
            computed.allowed_anchor,
            False,
            False,
            "需 --confirm 才会写入；当前行为等同 dry-run，未写入目标文件。",
            str(computed.target_path),
            0,
        )

    try:
        target_path = _resolve_target_file(vault, str(protocol.get("target_file", "")))
        lock_fd = os.open(target_path, os.O_RDONLY)
    except (OSError, ValueError) as exc:
        return blocked_result(f"无法打开目标文件进行协作锁定：{type(exc).__name__}")

    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        locked_stat = os.fstat(lock_fd)
        try:
            path_stat = os.stat(target_path)
        except OSError:
            return blocked_result("concurrent_change：锁定后目标路径不可用。", str(target_path))
        if (locked_stat.st_dev, locked_stat.st_ino) != (path_stat.st_dev, path_stat.st_ino):
            return blocked_result("concurrent_change：锁定对象已不是当前目标路径。", str(target_path))

        computed = _compute_write(protocol, content, vault=vault)
        if computed.blocked:
            return blocked_result(computed.message, str(target_path))
        assert computed.target_path is not None and computed.after_text is not None

        os.lseek(lock_fd, 0, os.SEEK_SET)
        locked_bytes = b""
        while True:
            chunk = os.read(lock_fd, 1024 * 1024)
            if not chunk:
                break
            locked_bytes += chunk
        if hashlib.sha256(locked_bytes).hexdigest() != computed.source_sha256:
            return blocked_result("concurrent_change：锁定文件内容已变化。", str(target_path))
        try:
            path_stat = os.stat(target_path)
        except OSError:
            return blocked_result("concurrent_change：写入前目标路径不可用。", str(target_path))
        if (locked_stat.st_dev, locked_stat.st_ino) != (path_stat.st_dev, path_stat.st_ino):
            return blocked_result("concurrent_change：写入前目标路径已替换。", str(target_path))

        before_lines = locked_bytes.decode("utf-8").splitlines()
        tmp_fd = -1
        tmp_path = ""
        try:
            tmp_fd, tmp_path = tempfile.mkstemp(
                prefix=f".{target_path.name}.",
                suffix=".tmp-write",
                dir=target_path.parent,
            )
            os.fchmod(tmp_fd, locked_stat.st_mode & 0o777)
            with os.fdopen(tmp_fd, "wb") as handle:
                tmp_fd = -1
                handle.write(computed.after_text.encode("utf-8"))
                handle.flush()
                os.fsync(handle.fileno())
            path_stat = os.stat(target_path)
            if (locked_stat.st_dev, locked_stat.st_ino) != (path_stat.st_dev, path_stat.st_ino):
                return blocked_result(
                    f"concurrent_change：原子替换前目标路径已变化；临时文件保留：{tmp_path}",
                    str(target_path),
                )
            os.replace(tmp_path, target_path)
        except OSError as exc:
            if tmp_fd >= 0:
                os.close(tmp_fd)
            suffix = f"；临时文件保留：{tmp_path}" if tmp_path else ""
            return blocked_result(f"写入失败：{type(exc).__name__}{suffix}", str(target_path))

        after_lines = computed.after_text.splitlines()
        lines_changed = abs(len(after_lines) - len(before_lines)) or sum(
            1 for a, b in zip(before_lines, after_lines) if a != b
        )
        return ObsidianWriteResult(
            computed.route_id,
            computed.target_file,
            computed.operation,
            computed.allowed_anchor,
            False,
            True,
            f"已写入：{computed.target_path}",
            str(computed.target_path),
            lines_changed,
        )
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def _validate_create_protocol(protocol: dict[str, Any]) -> tuple[bool, str]:
    missing = sorted(field for field in CREATE_REQUIRED_FIELDS if not protocol.get(field))
    if missing:
        return False, "create 协议缺少必填字段：" + ", ".join(missing)

    operation = str(protocol["operation"])
    if operation not in CREATE_OPERATIONS:
        return False, f"create 协议不支持的 operation：{operation}"

    if protocol.get("requires_user_confirmation") is not True:
        return False, "create 协议必须要求用户确认：requires_user_confirmation: true。"

    return True, "OK"


@dataclass
class _CreateComputation:
    route_id: str
    target_file: str
    blocked: bool
    message: str
    diff: str
    target_path: Path | None
    content: str | None


def _compute_create(protocol: dict[str, Any], content: str, *, vault: Path) -> _CreateComputation:
    """校验 create 协议并计算新文件 diff，不修改 _compute_write 的既有更新流。"""
    route_id = str(protocol.get("route_id", ""))
    target_file_value = str(protocol.get("target_file", ""))

    def _blocked(message: str) -> _CreateComputation:
        return _CreateComputation(route_id, target_file_value, True, message, "", None, None)

    valid, message = _validate_create_protocol(protocol)
    if not valid:
        return _blocked(message)

    try:
        target_path = _resolve_target_file(vault, target_file_value)
    except ValueError as exc:
        return _blocked(str(exc))

    if target_path.suffix.lower() != ".md":
        return _blocked("无安全路由：create 目标文件必须是 .md 后缀。")

    rel_posix = _relative_posix(vault, target_path)

    root_error = _check_allowed_root(rel_posix)
    if root_error:
        return _blocked(root_error)

    if target_path.exists():
        return _blocked(f"目标文件已存在，create 拒绝覆盖：{target_path}")

    if not target_path.parent.exists():
        return _blocked(
            f"无安全路由：父目录不存在：{target_path.parent}"
            "（项目骨架请先用 init-project 子命令创建）。"
        )

    new_content = _normalized_content(content)
    if not new_content:
        return _blocked("待写入内容为空。")

    after_text = new_content if new_content.endswith("\n") else new_content + "\n"
    diff = "\n".join(
        difflib.unified_diff(
            [],
            after_text.splitlines(),
            fromfile="/dev/null",
            tofile=rel_posix,
            lineterm="",
        )
    ) + "\n"

    return _CreateComputation(
        route_id,
        target_file_value,
        False,
        "create diff 已生成，未创建目标文件；正式创建前需要用户确认。",
        diff,
        target_path,
        after_text,
    )


@dataclass
class ObsidianCreateResult:
    route_id: str
    target_file: str
    blocked: bool
    created: bool
    message: str
    target_path: str
    diff: str


def render_obsidian_create(
    protocol: dict[str, Any],
    content: str,
    *,
    vault: Path = DEFAULT_VAULT,
    confirm: bool,
) -> ObsidianCreateResult:
    """新建页面。--confirm 未给出时行为等同 dry-run（不落盘），只输出 diff。"""
    computed = _compute_create(protocol, content, vault=vault)
    if computed.blocked:
        return ObsidianCreateResult(
            computed.route_id, computed.target_file, True, False, computed.message, "", ""
        )

    if not confirm:
        return ObsidianCreateResult(
            computed.route_id,
            computed.target_file,
            False,
            False,
            "需 --confirm 才会创建；当前行为等同 dry-run，未创建目标文件。",
            str(computed.target_path),
            computed.diff,
        )

    assert computed.target_path is not None and computed.content is not None
    try:
        # 排他创建：并发第二方必须拿到 FileExistsError 转拒绝，不用 tmp+os.replace
        # （那是覆盖语义，create 语义是「不存在才创建」）。
        fd = os.open(computed.target_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return ObsidianCreateResult(
            computed.route_id,
            computed.target_file,
            True,
            False,
            f"目标文件已存在，create 拒绝覆盖（并发创建冲突）：{computed.target_path}",
            str(computed.target_path),
            "",
        )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(computed.content)
    except Exception:
        # 写入/flush 中途失败会留下本次调用刚创建的空/截断文件，之后又会被
        # exists() 判为「已存在」而拒绝覆盖，需人工清理。只清理本次调用刚
        # 创建的那个路径，清理失败不掩盖原异常（2026-08-08 独立审查非阻断项）。
        try:
            os.unlink(computed.target_path)
        except OSError:
            pass
        raise

    return ObsidianCreateResult(
        computed.route_id,
        computed.target_file,
        False,
        True,
        f"已创建：{computed.target_path}",
        str(computed.target_path),
        computed.diff,
    )


def _stem_path_from_rel(rel_posix: str) -> str:
    return rel_posix[:-3] if rel_posix.endswith(".md") else rel_posix


def _iter_vault_markdown_files(vault: Path) -> list[Path]:
    """遍历 vault 内 Markdown 文件，跳过隐藏目录、_templates、_lint-reports。"""
    files: list[Path] = []
    for path in vault.rglob("*.md"):
        rel_parts = path.relative_to(vault).parts
        if any(part.startswith(".") for part in rel_parts):
            continue
        if rel_parts and rel_parts[0] in {"_templates", "_lint-reports"}:
            continue
        files.append(path)
    return sorted(files)


def _rewrite_wikilinks_in_text(text: str, old_stem: str, new_stem: str) -> tuple[str, int]:
    """只重写「路径部分与 old_stem 完全一致」的 wikilink，锚点与别名原样保留。

    短链（裸文件名，不带路径前缀）在 old_stem 含有 "/" 时天然不会匹配，
    不受影响；若源文件本身在 vault 顶层（old_stem 不含 "/"），裸链接与
    带路径链接在字面上无法区分，会被一并改写——这是已知边界，见回执。
    """
    count = 0

    def _sub(match: re.Match[str]) -> str:
        nonlocal count
        raw_path = match.group("path").strip()
        had_md_suffix = raw_path.endswith(".md")
        base = raw_path[:-3] if had_md_suffix else raw_path
        if base != old_stem:
            return match.group(0)
        count += 1
        new_path = new_stem + (".md" if had_md_suffix else "")
        anchor = match.group("anchor") or ""
        alias = match.group("alias") or ""
        return f"[[{new_path}{anchor}{alias}]]"

    return _WIKILINK_MOVE_RE.sub(_sub, text), count


def _format_article_path(old_value: str, new_path: Path) -> str:
    new_abs = new_path.resolve()
    if old_value.strip().startswith("~"):
        home = Path.home().resolve()
        try:
            rel = new_abs.relative_to(home)
            return "~/" + rel.as_posix()
        except ValueError:
            return str(new_abs)
    return str(new_abs)


def _rewrite_sync_map_text(text: str, old_path: Path, new_path: Path) -> tuple[str, int]:
    """逐行改写 sync-map 中指向 old_path 的 article 字段，不做 YAML 全量重排

    （避免破坏原文件的注释与格式）。只比较解析后的绝对路径，不做子串匹配。
    """
    old_resolved = old_path.resolve()
    count = 0
    out_lines: list[str] = []
    for line in text.splitlines(keepends=True):
        stripped = line.rstrip("\r\n")
        line_ending = line[len(stripped):]
        match = _ARTICLE_LINE_RE.match(stripped)
        if match:
            value = match.group("value")
            try:
                candidate_abs = Path(value).expanduser().resolve()
            except OSError:
                candidate_abs = None
            if candidate_abs == old_resolved:
                new_value = _format_article_path(value, new_path)
                indent = match.group("indent")
                quote = match.group("quote")
                out_lines.append(f"{indent}{quote}{new_value}{quote}{line_ending}")
                count += 1
                continue
        out_lines.append(line)
    return "".join(out_lines), count


@dataclass
class _LinkRewritePreview:
    rel_path: str
    diff: str
    match_count: int


@dataclass
class _MoveComputation:
    source_file: str
    dest_file: str
    blocked: bool
    message: str
    source_path: Path | None
    dest_path: Path | None
    source_rel_posix: str
    dest_rel_posix: str
    link_previews: list[_LinkRewritePreview]
    sync_map_path: Path | None
    sync_map_diff: str


def _compute_move(
    source_file: str,
    dest_file: str,
    *,
    vault: Path,
    sync_map_path: Path,
) -> _MoveComputation:
    """校验 move 请求并计算 wikilink / sync-map 改写预览，不做任何落盘。"""

    def _blocked(message: str) -> _MoveComputation:
        return _MoveComputation(source_file, dest_file, True, message, None, None, "", "", [], None, "")

    try:
        source_path = _resolve_target_file(vault, source_file)
    except ValueError as exc:
        return _blocked(f"来源{exc}")
    try:
        dest_path = _resolve_target_file(vault, dest_file)
    except ValueError as exc:
        return _blocked(f"目标{exc}")

    if source_path.suffix.lower() != ".md":
        return _blocked("无安全路由：move 仅支持 .md 文件。")
    if dest_path.suffix.lower() != ".md":
        return _blocked("无安全路由：move 目标文件必须是 .md 后缀。")

    source_rel_posix = _relative_posix(vault, source_path)
    dest_rel_posix = _relative_posix(vault, dest_path)

    root_error = _check_allowed_root(source_rel_posix)
    if root_error:
        return _blocked(f"来源{root_error}")
    root_error = _check_allowed_root(dest_rel_posix)
    if root_error:
        return _blocked(f"目标{root_error}")

    if source_path.resolve() == dest_path.resolve():
        return _blocked("源路径与目标路径相同，无需移动。")
    if not source_path.exists():
        return _blocked(f"源文件不存在：{source_path}")
    if not source_path.is_file():
        return _blocked(f"源路径不是文件：{source_path}")
    if dest_path.exists():
        return _blocked(f"目标文件已存在，move 拒绝覆盖：{dest_path}")
    if not dest_path.parent.exists():
        return _blocked(f"无安全路由：目标父目录不存在：{dest_path.parent}")

    if not sync_map_path.exists():
        return _blocked(f"sync-map 文件不存在：{sync_map_path}")

    old_stem = _stem_path_from_rel(source_rel_posix)
    new_stem = _stem_path_from_rel(dest_rel_posix)

    link_previews: list[_LinkRewritePreview] = []
    for md_path in _iter_vault_markdown_files(vault):
        # 被移动文件自身也要纳入改写范围（自引用链接，如带锚点的自我小节引用）；
        # 它在改写时已经落在新路径，diff 标签用 dest_rel_posix，不再用旧路径，
        # 也不会因为在此处处理而在下面被重复扫描——每个路径只在循环里出现一次。
        is_self = md_path.resolve() == source_path.resolve()
        try:
            before_text = md_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        after_text, count = _rewrite_wikilinks_in_text(before_text, old_stem, new_stem)
        if count:
            rel = dest_rel_posix if is_self else _relative_posix(vault, md_path)
            diff = _make_diff(
                before_text.splitlines(),
                after_text.splitlines(),
                target_file=rel,
                allowed_anchor="wikilink-rewrite",
            )
            link_previews.append(_LinkRewritePreview(rel, diff, count))

    sync_map_diff = ""
    sync_text = sync_map_path.read_text(encoding="utf-8")
    new_sync_text, sync_count = _rewrite_sync_map_text(sync_text, source_path, dest_path)
    if sync_count:
        sync_map_diff = _make_diff(
            sync_text.splitlines(),
            new_sync_text.splitlines(),
            target_file=str(sync_map_path),
            allowed_anchor="article-path",
        )

    return _MoveComputation(
        source_file,
        dest_file,
        False,
        "move diff 已生成，未移动文件；正式移动前需要用户确认。",
        source_path,
        dest_path,
        source_rel_posix,
        dest_rel_posix,
        link_previews,
        sync_map_path,
        sync_map_diff,
    )


@dataclass
class ObsidianMoveResult:
    source_file: str
    dest_file: str
    blocked: bool
    moved: bool
    message: str
    source_path: str
    dest_path: str
    diff: str
    rewritten_files: list[str]
    sync_map_updated: bool
    residual_matches: list[str]


def _atomic_write_text(path: Path, text: str) -> None:
    tmp_fd, tmp_path = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp-move", dir=path.parent)
    try:
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def render_obsidian_move(
    source_file: str,
    dest_file: str,
    *,
    vault: Path = DEFAULT_VAULT,
    sync_map_path: Path | None = None,
    confirm: bool,
) -> ObsidianMoveResult:
    """移动 vault 内 Markdown 文件；--confirm 未给出时行为等同 dry-run，只输出 diff。"""
    resolved_sync_map = sync_map_path if sync_map_path is not None else DEFAULT_SYNC_MAP
    computed = _compute_move(source_file, dest_file, vault=vault, sync_map_path=resolved_sync_map)

    def blocked_result(message: str) -> ObsidianMoveResult:
        return ObsidianMoveResult(
            computed.source_file,
            computed.dest_file,
            True,
            False,
            message,
            str(computed.source_path or ""),
            str(computed.dest_path or ""),
            "",
            [],
            False,
            [],
        )

    if computed.blocked:
        return blocked_result(computed.message)

    diff_parts = [f"MOVE: {computed.source_rel_posix} -> {computed.dest_rel_posix}\n"]
    diff_parts.extend(preview.diff for preview in computed.link_previews)
    if computed.sync_map_diff:
        diff_parts.append(computed.sync_map_diff)
    full_diff = "".join(diff_parts)

    if not confirm:
        return ObsidianMoveResult(
            computed.source_file,
            computed.dest_file,
            False,
            False,
            "需 --confirm 才会移动；当前行为等同 dry-run，未移动文件、未改写链接、未更新 sync-map。",
            str(computed.source_path),
            str(computed.dest_path),
            full_diff,
            [preview.rel_path for preview in computed.link_previews],
            bool(computed.sync_map_diff),
            [],
        )

    assert computed.source_path is not None and computed.dest_path is not None
    if computed.dest_path.exists():
        return blocked_result(f"concurrent_change：确认前目标文件已被创建：{computed.dest_path}")

    try:
        os.rename(computed.source_path, computed.dest_path)
    except OSError as exc:
        return blocked_result(f"移动失败：{type(exc).__name__}：{exc}")

    old_stem = _stem_path_from_rel(computed.source_rel_posix)
    new_stem = _stem_path_from_rel(computed.dest_rel_posix)

    rewritten_files: list[str] = []
    for preview in computed.link_previews:
        target_path = vault / preview.rel_path
        try:
            before_text = target_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            return blocked_result(
                f"文件已移动到 {computed.dest_path}，但改写链接时读取失败："
                f"{target_path}（{exc}）；请人工检查残留链接。"
            )
        after_text, count = _rewrite_wikilinks_in_text(before_text, old_stem, new_stem)
        if count:
            try:
                _atomic_write_text(target_path, after_text)
            except OSError as exc:
                return blocked_result(
                    f"文件已移动到 {computed.dest_path}，但改写链接写入失败："
                    f"{target_path}（{exc}）；请人工检查残留链接。"
                )
            rewritten_files.append(preview.rel_path)

    sync_map_updated = False
    if computed.sync_map_diff and computed.sync_map_path is not None:
        sync_text = computed.sync_map_path.read_text(encoding="utf-8")
        new_sync_text, sync_count = _rewrite_sync_map_text(sync_text, computed.source_path, computed.dest_path)
        if sync_count:
            try:
                _atomic_write_text(computed.sync_map_path, new_sync_text)
            except OSError as exc:
                return blocked_result(
                    f"文件与链接已更新，但 sync-map 写入失败（{exc}）；"
                    f"请人工检查：{computed.sync_map_path}"
                )
            sync_map_updated = True

    # 落盘后残留扫描：old_stem 理论上不应再以「路径形式 wikilink」出现在
    # 任何文件或 sync-map 里；命中说明改写逻辑有实现缺口，如实报告，不吞掉。
    residual: list[str] = []
    for md_path in _iter_vault_markdown_files(vault):
        try:
            text = md_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        _, count = _rewrite_wikilinks_in_text(text, old_stem, new_stem)
        if count:
            residual.append(_relative_posix(vault, md_path))
    if computed.sync_map_path is not None and computed.sync_map_path.exists():
        sync_text = computed.sync_map_path.read_text(encoding="utf-8")
        _, sync_residual_count = _rewrite_sync_map_text(sync_text, computed.source_path, computed.dest_path)
        if sync_residual_count:
            residual.append(str(computed.sync_map_path))

    if residual:
        residual_list = "、".join(residual)
        return ObsidianMoveResult(
            computed.source_file,
            computed.dest_file,
            False,
            True,
            f"文件已移动到 {computed.dest_path}，但落盘后残留扫描发现旧路径未清干净："
            f"{residual_list}（这是自检发现的实现缺口，不是正常结果，请人工核查）。",
            str(computed.source_path),
            str(computed.dest_path),
            full_diff,
            rewritten_files,
            sync_map_updated,
            residual,
        )

    return ObsidianMoveResult(
        computed.source_file,
        computed.dest_file,
        False,
        True,
        f"已移动：{computed.source_path} -> {computed.dest_path}"
        f"（改写 {len(rewritten_files)} 个文件的 wikilink"
        + ("，并更新 sync-map" if sync_map_updated else "")
        + "）。",
        str(computed.source_path),
        str(computed.dest_path),
        full_diff,
        rewritten_files,
        sync_map_updated,
        [],
    )


def init_project_skeleton(vault: Path, name: str) -> list[Path]:
    """在 vault 的 项目/{name}/ 下创建新项目三件套骨架，返回创建的文件路径清单。"""
    if not name or "/" in name or ".." in name:
        raise ValueError(f"非法项目名：{name!r}")

    project_dir = vault / "项目" / name
    try:
        resolved = project_dir.resolve()
        resolved.relative_to((vault / "项目").resolve())
    except ValueError as exc:
        raise ValueError(f"无安全路由：项目目录必须位于 vault/项目 内：{name!r}") from exc

    if project_dir.exists():
        raise ValueError(f"项目目录已存在，拒绝覆盖：{project_dir}")

    changelog_dir = project_dir / "changelog"
    changelog_dir.mkdir(parents=True)

    today = date.today().isoformat()
    readme_path = project_dir / "README.md"
    readme_path.write_text(
        "---\n"
        f"title: {name}\n"
        f"created: {today}\n"
        "---\n\n"
        f"# {name}\n\n"
        "（项目介绍占位，待补充。）\n",
        encoding="utf-8",
    )

    pitfall_path = project_dir / "踩坑记录.md"
    pitfall_path.write_text(
        "---\n"
        f"title: {name} 踩坑记录\n"
        f"created: {today}\n"
        "---\n\n"
        f"# {name} 踩坑记录\n\n"
        "（暂无记录。）\n",
        encoding="utf-8",
    )

    return [readme_path, pitfall_path, changelog_dir]


# ---------------------------------------------------------------------------
# suggest subcommand helpers
# ---------------------------------------------------------------------------

# Mapping from file extension / path patterns to candidate capture types.
_SUGGEST_RULES: list[tuple[str, str, str, str]] = [
    # (pattern_type, pattern, capture_type, reason)
    # pattern_type: "suffix" | "path_contains" | "name"
    ("path_contains", "scripts/", "method", "脚本改动通常包含可复用方法论"),
    ("path_contains", "docs/", "method", "文档改动可能包含经验方法论或决策记录"),
    ("name", "CLAUDE.md", "method", "规则文件改动应同步到 Obsidian 经验性/哲科性知识库"),
    ("name", "AGENTS.md", "method", "规则文件改动应同步到 Obsidian 经验性知识库"),
    ("name", "SKILL.md", "method", "Skill 文件改动可沉淀到经验方法论"),
    ("name", "roadmap.md", "plan", "路线图改动可沉淀为方案记录"),
    ("suffix", ".py", "method", "Python 代码改动可沉淀踩坑或经验方法论"),
    ("suffix", ".ts", "method", "TypeScript 代码改动可沉淀踩坑或经验方法论"),
    ("suffix", ".md", "method", "Markdown 文档改动可沉淀经验或决策"),
    ("suffix", ".json", "decision", "配置/数据改动可沉淀决策记录"),
    ("suffix", ".yml", "decision", "配置文件改动可沉淀决策记录"),
    ("suffix", ".yaml", "decision", "配置文件改动可沉淀决策记录"),
]

# Canonical capture types from the spec
_CAPTURE_TYPE_LABELS = {
    "changelog": "项目 changelog",
    "pitfall": "踩坑记录",
    "method": "经验方法论",
    "decision": "决策记录",
    "spec": "内容规范",
    "plan": "方案记录",
}

# Whether each type requires user confirmation before writing
_REQUIRES_CONFIRMATION = {
    "changelog": False,
    "pitfall": True,
    "method": True,
    "decision": True,
    "spec": True,
    "plan": True,
}


def _infer_capture_type(file_path: str) -> tuple[str, str]:
    """Return (capture_type, reason) for a given file path."""
    p = Path(file_path)
    name = p.name
    suffix = p.suffix.lower()
    path_str = file_path.replace("\\", "/")

    for pattern_type, pattern, capture_type, reason in _SUGGEST_RULES:
        if pattern_type == "name" and name == pattern:
            return capture_type, reason
        if pattern_type == "path_contains" and pattern in path_str:
            return capture_type, reason
        if pattern_type == "suffix" and suffix == pattern:
            return capture_type, reason

    return "method", "未匹配特定规则，默认建议经验方法论类型"


def build_capture_suggestions(changed_files: list[str]) -> list[dict[str, Any]]:
    """Generate capture candidates from a list of changed file paths."""
    candidates: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    for file_path in changed_files:
        capture_type, reason = _infer_capture_type(file_path)
        p = Path(file_path)
        name_stem = p.stem

        # Build a suggested draft title
        label = _CAPTURE_TYPE_LABELS.get(capture_type, capture_type)
        draft_title = f"{name_stem} — {label}"

        # Target directory from existing TYPE_TO_DIR
        target_dir = TYPE_TO_DIR.get(capture_type, "认知/经验性")

        key = (capture_type, file_path)
        if key in seen:
            continue
        seen.add(key)

        candidates.append(
            {
                "file": file_path,
                "capture_type": capture_type,
                "type_label": label,
                "target_dir": target_dir,
                "draft_title": draft_title,
                "reason": reason,
                "requires_user_confirmation": _REQUIRES_CONFIRMATION.get(capture_type, True),
            }
        )

    return candidates


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    if "--protocol" in argv and (not argv or argv[0] not in {"plan", "draft", "dry-run", "suggest", "write", "init-project", "create"}):
        argv = ["dry-run", *argv]

    parser = argparse.ArgumentParser(description="Obsidian 两步停顿式摄入辅助工具。")
    subparsers = parser.add_subparsers(dest="command", required=True)

    plan_parser = subparsers.add_parser("plan", help="生成概念与关联页面确认清单。")
    plan_parser.add_argument("--text")
    plan_parser.add_argument("--input")
    plan_parser.add_argument("--vault", default=str(DEFAULT_VAULT))
    plan_parser.add_argument("--type", default="note", dest="record_type")
    plan_parser.add_argument("--title", default="")
    plan_parser.add_argument("--plan-category", choices=sorted(PLAN_CATEGORY_TO_DIR), default="")
    plan_parser.add_argument("--format", choices=["markdown", "json"], default="markdown")
    plan_concept_group = plan_parser.add_mutually_exclusive_group(required=False)
    plan_concept_group.add_argument(
        "--concept",
        action="append",
        default=None,
        help="模型抽好的概念，格式 name:reason（只按第一个半角冒号切），可重复传入。",
    )
    plan_concept_group.add_argument(
        "--concepts-json",
        default=None,
        help="概念 JSON 数组文件路径（[{\"name\":..., \"reason\":...}]），传 - 从 stdin 读。",
    )

    draft_parser = subparsers.add_parser("draft", help="基于已确认清单生成草稿，不写正式文件。")
    draft_parser.add_argument("--text")
    draft_parser.add_argument("--input")
    draft_parser.add_argument("--plan-json", required=True)
    draft_parser.add_argument("--status", default="draft")

    read_current_parser = subparsers.add_parser(
        "read-current",
        help="只读取指定 Markdown 的一个当前同步区或章节，输出 JSON。",
    )
    read_current_parser.add_argument("--file", required=True, help="要读取的 Markdown 文件路径。")
    read_current_selector = read_current_parser.add_mutually_exclusive_group(required=False)
    read_current_selector.add_argument("--zone", help="sync zone 名称；省略时固定为 current。")
    read_current_selector.add_argument("--section", help="Markdown 标题，读取至下个同级或更高级标题。")
    read_current_selector.add_argument(
        "--roadmap",
        action="store_true",
        help="读取 Roadmap 当前主线并输出在役事项索引。",
    )

    dry_run_parser = subparsers.add_parser("dry-run", help="根据写入协议生成 diff，不写正式文件。")
    dry_run_parser.add_argument("--protocol", required=True)
    dry_run_content_group = dry_run_parser.add_mutually_exclusive_group(required=True)
    dry_run_content_group.add_argument("--content", default=None, help="待写入的字面正文。")
    dry_run_content_group.add_argument(
        "--content-file",
        default=None,
        help="文本文件路径，传 - 从 stdin 读。",
    )
    dry_run_parser.add_argument("--vault", default=str(DEFAULT_VAULT))
    dry_run_parser.add_argument("--dry-run", action="store_true", help="显式 dry-run 标记；本命令永远不会写入正式文件。")

    init_project_parser = subparsers.add_parser(
        "init-project",
        help="在 vault 的 项目/{name}/ 下创建新项目三件套骨架（README/changelog/踩坑记录）。",
    )
    init_project_parser.add_argument("--name", required=True, help="项目名（不得含 / 或 ..）。")
    init_project_parser.add_argument("--vault", default=str(DEFAULT_VAULT))

    write_parser = subparsers.add_parser(
        "write",
        help="根据写入协议正式写入目标文件；需 --confirm 才会落盘，否则行为等同 dry-run。",
    )
    write_parser.add_argument("--protocol", required=True)
    write_content_group = write_parser.add_mutually_exclusive_group(required=True)
    write_content_group.add_argument("--content", default=None, help="待写入的字面正文。")
    write_content_group.add_argument(
        "--content-file",
        default=None,
        help="文本文件路径，传 - 从 stdin 读。",
    )
    write_parser.add_argument("--vault", default=str(DEFAULT_VAULT))
    write_parser.add_argument("--confirm", action="store_true", help="确认正式写入；不带此参数不会落盘。")

    create_parser = subparsers.add_parser(
        "create",
        help="根据 create 协议新建页面；需 --confirm 才会落盘，否则输出 diff 不写入。",
    )
    create_parser.add_argument("--protocol", required=True)
    create_content_group = create_parser.add_mutually_exclusive_group(required=True)
    create_content_group.add_argument("--content", default=None, help="待写入的字面正文。")
    create_content_group.add_argument(
        "--content-file",
        default=None,
        help="文本文件路径，传 - 从 stdin 读。",
    )
    create_parser.add_argument("--vault", default=str(DEFAULT_VAULT))
    create_parser.add_argument("--confirm", action="store_true", help="确认正式创建；不带此参数不会落盘。")

    move_parser = subparsers.add_parser(
        "move",
        help=(
            "移动 vault 内已有 Markdown 文件，联动改写全库带路径 wikilink 与 "
            "obsidian-sync-map.yml 的 article 路径；需 --confirm 才会落盘。"
        ),
    )
    move_parser.add_argument("--source", required=True, help="源文件路径（vault 内相对路径或绝对路径）。")
    move_parser.add_argument("--dest", required=True, help="目标文件路径（vault 内相对路径或绝对路径）。")
    move_parser.add_argument("--vault", default=str(DEFAULT_VAULT))
    move_parser.add_argument(
        "--sync-map",
        default=str(DEFAULT_SYNC_MAP),
        help="obsidian-sync-map.yml 路径（测试可指向 fixtures 里的假文件）。",
    )
    move_parser.add_argument("--confirm", action="store_true", help="确认正式移动；不带此参数只输出 diff，不落盘。")

    suggest_parser = subparsers.add_parser(
        "suggest",
        help="根据本轮改动文件，输出 Obsidian 捕获候选清单（JSON），不写正式文件。",
    )
    suggest_content_group = suggest_parser.add_mutually_exclusive_group(required=True)
    suggest_content_group.add_argument(
        "--changed-files",
        default=None,
        help="包含改动文件路径列表的 JSON 文件路径，传 - 从 stdin 读。",
    )
    suggest_content_group.add_argument(
        "--changed-files-json",
        default=None,
        help="改动文件路径列表的字面 JSON 数组字符串。",
    )
    suggest_parser.add_argument(
        "--output",
        default="",
        help="输出 JSON 文件路径（默认输出到 stdout）。",
    )

    args = parser.parse_args(argv)
    if args.command == "read-current":
        result = read_current(args.file, zone=args.zone, section=args.section, roadmap=args.roadmap)
        print(json.dumps(asdict(result), ensure_ascii=False))
        return 0 if result.status == "ok" else 1

    if args.command == "suggest":
        # 按参数来源显式取值：JSON 文件路径 / stdin / 字面 JSON 字符串，不做路径猜测。
        if args.changed_files is not None:
            if args.changed_files == "-":
                raw_text = sys.stdin.read()
            else:
                cf_path = Path(args.changed_files).expanduser()
                if not cf_path.exists():
                    print(f"错误：--changed-files 指向的文件不存在：{args.changed_files}", file=sys.stderr)
                    return 1
                raw_text = cf_path.read_text(encoding="utf-8")
        else:
            raw_text = args.changed_files_json

        try:
            raw_files = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            print(f"错误：--changed-files/--changed-files-json 不是合法 JSON：{exc}", file=sys.stderr)
            return 1
        if not isinstance(raw_files, list):
            print("错误：--changed-files/--changed-files-json 必须是 JSON 数组。", file=sys.stderr)
            return 1

        candidates = build_capture_suggestions([str(f) for f in raw_files])
        output_json = json.dumps(candidates, ensure_ascii=False, indent=2)
        if args.output:
            Path(args.output).expanduser().write_text(output_json + "\n", encoding="utf-8")
            print(f"候选清单已写入：{args.output}", file=sys.stderr)
        else:
            print(output_json)
        return 0

    if args.command == "init-project":
        try:
            created = init_project_skeleton(Path(args.vault).expanduser(), args.name)
        except ValueError as exc:
            print(f"错误：{exc}", file=sys.stderr)
            return 1
        for path in created:
            print(str(path))
        return 0

    if args.command == "write":
        protocol = load_write_protocol(args.protocol)
        result = render_obsidian_write(
            protocol,
            _read_content_arg(args),
            vault=Path(args.vault).expanduser(),
            confirm=args.confirm,
        )
        if result.blocked:
            print(f"BLOCKED: {result.message}", file=sys.stderr)
            return 1
        if not result.written:
            print(f"NOT WRITTEN: {result.message}", file=sys.stderr)
            return 0
        print(f"已写入：{result.target_path}（变更 {result.lines_changed} 行）")
        return 0

    if args.command == "create":
        protocol = load_write_protocol(args.protocol)
        result = render_obsidian_create(
            protocol,
            _read_content_arg(args),
            vault=Path(args.vault).expanduser(),
            confirm=args.confirm,
        )
        if result.blocked:
            print(f"BLOCKED: {result.message}", file=sys.stderr)
            return 1
        if not result.created:
            print(result.diff, end="")
            print(f"NOT CREATED: {result.message}", file=sys.stderr)
            return 0
        print(f"已创建：{result.target_path}")
        return 0

    if args.command == "move":
        result = render_obsidian_move(
            args.source,
            args.dest,
            vault=Path(args.vault).expanduser(),
            sync_map_path=Path(args.sync_map).expanduser(),
            confirm=args.confirm,
        )
        if result.blocked:
            print(f"BLOCKED: {result.message}", file=sys.stderr)
            return 1
        if not result.moved:
            print(result.diff, end="")
            print(f"NOT MOVED: {result.message}", file=sys.stderr)
            return 0
        print(result.message)
        if result.rewritten_files:
            print("改写的文件：" + "、".join(result.rewritten_files))
        return 1 if result.residual_matches else 0

    if args.command == "dry-run":
        protocol = load_write_protocol(args.protocol)
        result = render_obsidian_dry_run(protocol, _read_content_arg(args), vault=Path(args.vault).expanduser())
        if result.blocked:
            print(f"BLOCKED: {result.message}", file=sys.stderr)
            return 1
        print(result.diff, end="")
        print(f"# {result.message}", file=sys.stderr)
        return 0

    text = _read_input(args)
    if args.command == "plan":
        concepts_arg: list[Concept] | None = None
        if args.concept:
            concepts_arg = []
            for item in args.concept:
                parts = item.split(":", 1)
                name = parts[0]
                reason = parts[1] if len(parts) > 1 else ""
                concepts_arg.append(Concept(name=name, reason=reason, source="model"))
        elif args.concepts_json:
            if args.concepts_json == "-":
                raw_concepts_text = sys.stdin.read()
            else:
                concepts_json_path = Path(args.concepts_json).expanduser()
                if not concepts_json_path.exists():
                    print(f"错误：--concepts-json 指向的文件不存在：{args.concepts_json}", file=sys.stderr)
                    return 1
                raw_concepts_text = concepts_json_path.read_text(encoding="utf-8")
            try:
                raw_concepts = json.loads(raw_concepts_text)
            except json.JSONDecodeError as exc:
                print(f"错误：--concepts-json 不是合法 JSON：{exc}", file=sys.stderr)
                return 1
            if not isinstance(raw_concepts, list):
                print("错误：--concepts-json 必须是 JSON 数组。", file=sys.stderr)
                return 1
            concepts_arg = [
                Concept(name=item["name"], reason=item.get("reason", ""), source="model")
                for item in raw_concepts
            ]

        try:
            plan = build_capture_plan(
                text,
                vault=Path(args.vault).expanduser(),
                record_type=args.record_type,
                title=args.title,
                plan_category=args.plan_category,
                concepts=concepts_arg,
            )
        except ValueError as exc:
            print(f"错误：{exc}", file=sys.stderr)
            return 1
        if args.format == "json":
            print(json.dumps(asdict(plan), ensure_ascii=False, indent=2))
        else:
            print(render_plan_markdown(plan), end="")
        return 0

    plan = _plan_from_json(args.plan_json)
    print(render_draft_markdown(text, plan, status=args.status), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
