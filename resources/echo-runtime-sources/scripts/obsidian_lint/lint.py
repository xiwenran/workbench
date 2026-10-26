from __future__ import annotations

import argparse
from datetime import date
from pathlib import Path
import sys

from community import analyze_communities
from graph import build_graph
from health import analyze_health
from report import render_report
from signals import suggest_links


def parse_args() -> argparse.Namespace:
    today = date.today().isoformat()
    parser = argparse.ArgumentParser(description="扫描 Obsidian vault，生成 Markdown 体检报告。")
    parser.add_argument(
        "--vault",
        default="~/Obsidian/PersonalWiki/",
        help="Obsidian vault 路径，默认 ~/Obsidian/PersonalWiki/",
    )
    parser.add_argument(
        "--output",
        default=None,
        help="输出 Markdown 路径，默认写入 vault/_lint-reports/YYYY-MM-DD.md",
    )
    parser.add_argument(
        "--top-n",
        type=int,
        default=20,
        help="建议补链条数，默认 20",
    )
    parser.add_argument(
        "--stdout",
        action="store_true",
        help="同时把完整报告输出到标准输出。",
    )
    parser.add_argument(
        "--today",
        default=today,
        help=argparse.SUPPRESS,
    )
    return parser.parse_args()


def _resolve_output(vault: Path, output: str | None, today: str) -> Path:
    if output:
        return Path(output).expanduser()
    return vault / "_lint-reports" / f"{today}.md"


def main() -> int:
    args = parse_args()
    vault = Path(args.vault).expanduser()
    if not vault.exists():
        print(f"未找到 vault：{vault}", file=sys.stderr)
        return 1
    if not vault.is_dir():
        print(f"vault 路径不是目录：{vault}", file=sys.stderr)
        return 1

    markdown_files = list(vault.rglob("*.md"))
    if not markdown_files:
        print(f"vault 中没有 Markdown 文件：{vault}", file=sys.stderr)
        return 0

    graph, pages = build_graph(vault)
    today = date.fromisoformat(args.today)
    output_path = _resolve_output(vault, args.output, args.today)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    suggestions = suggest_links(graph, pages, top_n=args.top_n)
    community = analyze_communities(graph, pages)
    health_issues = analyze_health(pages, today=today)

    summary = {
        "vault_path": str(vault),
        "file_count": graph.number_of_nodes(),
        "link_count": graph.number_of_edges(),
        "community_count": community["community_count"],
        "suggestions": suggestions,
        "zero_backlinks": community["zero_backlinks"],
        "loose_communities": community["loose_communities"],
        "health_issues": health_issues,
    }
    report_text = render_report(summary, generated_on=today, output_path=str(output_path))
    output_path.write_text(report_text, encoding="utf-8")

    print("Obsidian 体检完成")
    print(f"文件数：{summary['file_count']}")
    print(f"链接数：{summary['link_count']}")
    print(f"孤立页数：{len(summary['zero_backlinks'])}")
    print(f"补链建议数：{len(summary['suggestions'])}")
    print(f"报告路径：{output_path}")
    if args.stdout:
        print("")
        print(report_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
