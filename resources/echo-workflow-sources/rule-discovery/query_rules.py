#!/usr/bin/env python3
"""Query Echo rule discovery metadata from rule-sync-matrix.yml."""

from __future__ import annotations

import argparse
from fnmatch import fnmatchcase
from pathlib import Path
import sys

try:
    import yaml
except ImportError as exc:  # pragma: no cover - exercised only without PyYAML.
    raise SystemExit("PyYAML is required to read config/rule-sync-matrix.yml") from exc


DEFAULT_MATRIX = Path(__file__).resolve().parents[2] / "config" / "rule-sync-matrix.yml"


def load_matrix(path: str | Path = DEFAULT_MATRIX) -> dict:
    matrix_path = Path(path).resolve()
    data = yaml.safe_load(matrix_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"matrix must be a YAML mapping: {matrix_path}")
    data["_matrix_path"] = str(matrix_path)
    data["_repo_root"] = str(matrix_path.parents[1])
    return data


def validate_matrix(matrix: dict) -> list[str]:
    issues: list[str] = []
    schema = matrix.get("rule_discovery_schema")
    if not isinstance(schema, dict):
        return ["missing rule_discovery_schema"]

    for key in ("schema_version", "applies_to", "required_fields", "optional_fields", "enums", "matching_semantics", "sort_order", "conflict_handling", "unknown_fields", "defaults"):
        if key not in schema:
            issues.append(f"schema missing {key}")

    if schema.get("applies_to") != "rules[]":
        issues.append("schema applies_to must be rules[]")

    enums = schema.get("enums", {})
    discoverable_count = 0

    for rule in matrix.get("rules", []):
        if not _is_discoverable_rule(rule):
            continue
        discoverable_count += 1
        rule_id = rule.get("id", "<unknown>")

        trigger = rule.get("trigger")
        if not isinstance(trigger, dict):
            issues.append(f"{rule_id}: trigger must be a mapping")
            trigger = {}
        for list_field in ("task_types", "risk_signals", "file_patterns"):
            value = trigger.get(list_field)
            if not isinstance(value, list):
                issues.append(f"{rule_id}: trigger.{list_field} must be a list")

        for enum_field in ("task_types", "risk_signals"):
            allowed = set(enums.get(enum_field, []))
            for item in trigger.get(enum_field, []):
                if item not in allowed:
                    issues.append(f"{rule_id}: unknown {enum_field} {item}")

        if "contract" not in rule:
            issues.append(f"{rule_id}: missing contract")
        if "knowledge_route" not in rule:
            issues.append(f"{rule_id}: missing knowledge_route")

        supervision = rule.get("supervision")
        if not isinstance(supervision, dict):
            issues.append(f"{rule_id}: supervision must be a mapping")
            supervision = {}
        level = supervision.get("level")
        if level not in set(enums.get("supervision.level", [])):
            issues.append(f"{rule_id}: unknown supervision.level {level}")
        if not isinstance(supervision.get("reason"), str):
            issues.append(f"{rule_id}: supervision.reason must be a string")

        maintenance = rule.get("maintenance")
        if not isinstance(maintenance, dict):
            issues.append(f"{rule_id}: maintenance must be a mapping")
            maintenance = {}
        mode = maintenance.get("mode")
        if mode not in set(enums.get("maintenance.mode", [])):
            issues.append(f"{rule_id}: unknown maintenance.mode {mode}")
        if not isinstance(maintenance.get("evidence_required"), bool):
            issues.append(f"{rule_id}: maintenance.evidence_required must be a boolean")
        if not isinstance(maintenance.get("evidence_sources"), list):
            issues.append(f"{rule_id}: maintenance.evidence_sources must be a list")
        if not isinstance(rule.get("eval_cases", []), list):
            issues.append(f"{rule_id}: eval_cases must be a list")

    if discoverable_count == 0:
        issues.append("no rules contain discovery metadata fields")
    return issues


def _repo_relative_path(matrix: dict, file_path: str) -> str:
    raw = Path(file_path).expanduser()
    repo_root = Path(matrix.get("_repo_root", DEFAULT_MATRIX.parents[1]))
    if raw.is_absolute():
        try:
            return raw.resolve().relative_to(repo_root).as_posix()
        except ValueError:
            return raw.as_posix()
    return raw.as_posix().lstrip("./")


def _matches_path(matrix: dict, patterns: list[str], file_path: str | None) -> bool:
    if not file_path:
        return False
    normalized = _repo_relative_path(matrix, file_path)
    expanded = str(Path(file_path).expanduser())
    home = Path.home()
    try:
        home_relative = "~/" + Path(expanded).resolve().relative_to(home).as_posix()
    except ValueError:
        home_relative = expanded
    return any(
        fnmatchcase(normalized, pattern) or fnmatchcase(expanded, pattern) or fnmatchcase(home_relative, pattern)
        for pattern in patterns
    )


def _deep_merge_defaults(defaults: dict, rule: dict) -> dict:
    merged = dict(defaults)
    for key in ("trigger", "supervision", "maintenance"):
        merged[key] = dict(defaults.get(key, {}))
        if isinstance(rule.get(key), dict):
            merged[key].update(rule[key])
    for key in ("contract", "knowledge_route", "eval_cases"):
        if key in rule:
            merged[key] = rule[key]
    return merged


def _is_discoverable_rule(rule: dict) -> bool:
    return any(
        key in rule
        for key in ("trigger", "contract", "knowledge_route", "supervision", "maintenance", "eval_cases")
    )


def _supervision_rank(rule_data: dict) -> int:
    order = {"block": 0, "remind": 1, "record": 2}
    level = rule_data.get("supervision", {}).get("level", "record")
    return order.get(level, order["record"])


def query_rules(
    matrix: dict,
    *,
    task_type: str | None = None,
    risk_signal: str | None = None,
    file_path: str | None = None,
) -> list[dict]:
    schema = matrix.get("rule_discovery_schema", {})
    defaults = schema.get("defaults", {})
    matches: list[dict] = []
    for rule in matrix.get("rules", []):
        if not _is_discoverable_rule(rule):
            continue
        normalized = _deep_merge_defaults(defaults, rule)
        trigger = normalized.get("trigger", {})
        matched = False
        if task_type and task_type in trigger.get("task_types", []):
            matched = True
        if risk_signal and risk_signal in trigger.get("risk_signals", []):
            matched = True
        if _matches_path(matrix, trigger.get("file_patterns", []), file_path):
            matched = True
        if matched:
            matches.append(rule)
    return sorted(
        matches,
        key=lambda rule: (_supervision_rank(_deep_merge_defaults(defaults, rule)), rule["id"]),
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Query Echo rule discovery metadata")
    parser.add_argument("--matrix", default=str(DEFAULT_MATRIX), help="Path to rule-sync-matrix.yml")
    parser.add_argument("--task-type", help="Task type enum to query")
    parser.add_argument("--risk-signal", help="Risk signal enum to query")
    parser.add_argument("--file-path", help="Repo-relative or absolute file path to query")
    parser.add_argument("--validate", action="store_true", help="Validate discovery schema and sample rules")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    matrix = load_matrix(args.matrix)
    if args.validate:
        issues = validate_matrix(matrix)
        if issues:
            for issue in issues:
                print(f"ISSUE {issue}")
            return 1
        print("OK rule discovery schema valid")
        return 0

    matches = query_rules(
        matrix,
        task_type=args.task_type,
        risk_signal=args.risk_signal,
        file_path=args.file_path,
    )
    for rule in matches:
        rule_data = _deep_merge_defaults(matrix["rule_discovery_schema"].get("defaults", {}), rule)
        level = rule_data["supervision"]["level"]
        print(f"{rule['id']}\tsupervision.level={level}\t{rule['title']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
