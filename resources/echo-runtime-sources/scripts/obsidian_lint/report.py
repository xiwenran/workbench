from __future__ import annotations

from datetime import date
from typing import Any


def _health_score(file_count: int, health_issues: int, zero_backlinks: int, loose_communities: int) -> int:
    if file_count <= 0:
        return 0
    penalty = (
        health_issues * 1.2
        + zero_backlinks * 0.3
        + loose_communities * 5
    )
    score = round(max(0, 100 - penalty))
    return int(score)


def _priority_actions(summary: dict[str, Any]) -> list[str]:
    actions: list[str] = []
    if summary["health_issues"]:
        actions.append(f"优先整理 {summary['health_issues'][0]['path']}，先补齐最基础的元数据或正文。")
    if summary["suggestions"]:
        top = summary["suggestions"][0]
        actions.append(f"建议先为 {top['page_a']} 与 {top['page_b']} 补一条互相可达的上下文链接。")
    if summary["zero_backlinks"]:
        actions.append(f"建议回看 {summary['zero_backlinks'][0]['path']}，判断是否需要至少一个反向入口。")
    if summary["loose_communities"]:
        community = summary["loose_communities"][0]
        actions.append(
            f"建议检查松散聚类 #{community['community_id']}，先在 {community['members'][0]} 等页面间补最关键的导航链接。"
        )
    if not actions:
        actions.append("本次没有明显高优先级事项，建议继续保持当前记录节奏。")
    return actions[:5]


def render_report(summary: dict[str, Any], generated_on: date, output_path: str) -> str:
    file_count = summary["file_count"]
    link_count = summary["link_count"]
    community_count = summary["community_count"]
    health_issues = summary["health_issues"]
    suggestions = summary["suggestions"]
    zero_backlinks = summary["zero_backlinks"]
    loose_communities = summary["loose_communities"]
    health_score = _health_score(file_count, len(health_issues), len(zero_backlinks), len(loose_communities))

    lines = [
        f"# Obsidian Vault 体检报告（{generated_on.isoformat()}）",
        "",
        f"> Vault：`{summary['vault_path']}`",
        f"> 报告：`{output_path}`",
        "",
        "## 📊 总览",
        "",
        f"- 文件数：{file_count}",
        f"- 链接数：{link_count}",
        f"- 聚类数：{community_count}",
        f"- 健康得分：{health_score}",
        "",
        "## 🔗 建议补链",
        "",
    ]

    if suggestions:
        for item in suggestions:
            reason_text = "；".join(item["reasons"])
            lines.append(
                f"- `{item['page_a']}` ↔ `{item['page_b']}`（分数 {item['score']:.2f}）：建议建立关联，原因：{reason_text}"
            )
    else:
        lines.append("- 本次没有明显的补链候选，说明现有关系已经较集中，或样本中直接链接较少。")

    lines.extend(["", "## 🏝 孤立页清单", ""])
    if zero_backlinks:
        for item in zero_backlinks:
            lines.append(f"- `{item['path']}`：当前没有反向链接，可按需要补一个入口页。")
    else:
        lines.append("- 本次未发现零反向链接页面。")

    lines.extend(["", "## 🌫 松散聚类", ""])
    if loose_communities:
        for community in loose_communities:
            members = "、".join(f"`{member}`" for member in community["members"][:5])
            lines.append(
                f"- 聚类 #{community['community_id']}（{community['size']} 页，内聚度 {community['cohesion']:.3f}）：建议补足主题页之间的交叉引用，成员示例：{members}"
            )
    else:
        lines.append("- 本次未发现明显松散聚类。")

    lines.extend(["", "## ⚠ 基础问题", ""])
    if health_issues:
        for issue in health_issues:
            lines.append(f"- `{issue['path']}`：{issue['type']}。{issue['detail']}")
    else:
        lines.append("- 本次未发现明显基础问题。")

    lines.extend(["", "## 🎯 本次建议优先修的 3-5 条", ""])
    for action in _priority_actions(summary):
        lines.append(f"- {action}")
    lines.append("")
    lines.append("> 说明：本报告只提供结构观察和维护建议，孤立页不等于坏页，是否补链仍应以真实使用场景为准。")
    lines.append("")
    return "\n".join(lines)
