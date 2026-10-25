"""sqlite_assessment.py — SQLite 引入评估。

只产出评估结论，不实际引入 SQLite。
结论只能是三类：not_needed | watch | introduce_sqlite

默认主从关系：Markdown 是事实源，SQLite 是索引缓存。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Optional

# ---------------------------------------------------------------------------
# 评估阈值（可由调用方覆盖）
# ---------------------------------------------------------------------------

DEFAULT_FILE_COUNT_THRESHOLD = 1000      # 超过此数量且查询明显变慢
DEFAULT_SCAN_TIME_THRESHOLD_SECONDS = 5  # 全库扫描超过此时间视为成本过高
DEFAULT_DUPLICATE_THRESHOLD = 20         # 同源重复出现超过此次数影响日常使用

AssessmentConclusion = Literal["not_needed", "watch", "introduce_sqlite"]


# ---------------------------------------------------------------------------
# 评估输入
# ---------------------------------------------------------------------------

@dataclass
class AssessmentInput:
    """评估所需的 vault 指标（由 cli.py 通过 vault 扫描填充）。"""
    vault_path: str = ""
    md_file_count: int = 0
    estimated_scan_time_seconds: float = 0.0
    duplicate_capture_count: int = 0
    cross_dir_query_frequency: str = "low"    # "low" / "medium" / "high"
    frontmatter_complexity: str = "simple"    # "simple" / "moderate" / "complex"
    # 用户观察（字符串描述）
    user_observations: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# 评估结果
# ---------------------------------------------------------------------------

@dataclass
class AssessmentResult:
    conclusion: str = "not_needed"   # AssessmentConclusion
    triggered_conditions: list[str] = field(default_factory=list)
    not_triggered_conditions: list[str] = field(default_factory=list)
    reasoning: str = ""

    # 仅当 conclusion == "introduce_sqlite" 时填充
    table_draft: Optional[str] = None
    migration_approach: Optional[str] = None
    source_of_truth: str = "Markdown 是事实源，SQLite 是索引缓存。"
    rollback_plan: Optional[str] = None

    def to_markdown(self) -> str:
        conclusion_label = {
            "not_needed":       "✅ 暂不需要 SQLite",
            "watch":            "🟡 观察阶段（持续监控）",
            "introduce_sqlite": "🔴 建议引入 SQLite",
        }.get(self.conclusion, self.conclusion)

        lines = [
            "# SQLite 引入评估",
            "",
            f"> 评估结论：**{conclusion_label}**",
            "",
            "## 评估依据",
            "",
            "### 已触发条件",
        ]
        if self.triggered_conditions:
            for c in self.triggered_conditions:
                lines.append(f"- ✅ {c}")
        else:
            lines.append("- （无）")

        lines += ["", "### 未触发条件"]
        if self.not_triggered_conditions:
            for c in self.not_triggered_conditions:
                lines.append(f"- ⬜ {c}")
        else:
            lines.append("- （无）")

        lines += [
            "",
            "## 结论说明",
            "",
            self.reasoning,
            "",
            "## 主从关系原则",
            "",
            f"> {self.source_of_truth}",
        ]

        if self.conclusion == "introduce_sqlite":
            lines += [
                "",
                "## 引入方案（仅当结论为 introduce_sqlite 时生成）",
                "",
                "### 数据表草案",
                "",
                self.table_draft or "（待补充）",
                "",
                "### 迁移方式",
                "",
                self.migration_approach or "（待补充）",
                "",
                "### 回滚方案",
                "",
                self.rollback_plan or "删除 SQLite 数据库文件，恢复纯 Markdown 工作流，无数据丢失风险（Markdown 是事实源）。",
            ]

        lines += [
            "",
            "---",
            "> ⚠️ 本期不实际引入 SQLite。本文档仅为评估记录。",
        ]
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# 评估逻辑（纯函数）
# ---------------------------------------------------------------------------

def assess_sqlite_need(inp: AssessmentInput) -> AssessmentResult:
    """根据输入指标判断是否需要引入 SQLite。

    触发条件（来自 Wave 3 规格 §6.11）：
    1. Obsidian 文件数量超过 1000 且查询明显变慢
    2. 重复捕获（同源重复）影响日常使用
    3. 跨目录索引频率高
    4. 全库扫描时间超过可接受阈值
    5. 单靠 frontmatter 难以维护状态一致性
    """
    triggered: list[str] = []
    not_triggered: list[str] = []

    # 条件 1：文件数量
    cond1 = f"Obsidian 文件数量超过 {DEFAULT_FILE_COUNT_THRESHOLD}（当前 {inp.md_file_count}）"
    if inp.md_file_count > DEFAULT_FILE_COUNT_THRESHOLD:
        triggered.append(cond1)
    else:
        not_triggered.append(cond1)

    # 条件 2：重复捕获
    cond2 = f"同源重复捕获超过 {DEFAULT_DUPLICATE_THRESHOLD} 次（当前 {inp.duplicate_capture_count}）"
    if inp.duplicate_capture_count > DEFAULT_DUPLICATE_THRESHOLD:
        triggered.append(cond2)
    else:
        not_triggered.append(cond2)

    # 条件 3：跨目录查询频率
    cond3 = f"跨目录索引查询频率高（当前 {inp.cross_dir_query_frequency}）"
    if inp.cross_dir_query_frequency == "high":
        triggered.append(cond3)
    else:
        not_triggered.append(cond3)

    # 条件 4：扫描时间
    cond4 = (
        f"全库扫描时间超过 {DEFAULT_SCAN_TIME_THRESHOLD_SECONDS}s"
        f"（当前估算 {inp.estimated_scan_time_seconds:.1f}s）"
    )
    if inp.estimated_scan_time_seconds > DEFAULT_SCAN_TIME_THRESHOLD_SECONDS:
        triggered.append(cond4)
    else:
        not_triggered.append(cond4)

    # 条件 5：frontmatter 复杂度
    cond5 = f"frontmatter 状态维护复杂度高（当前 {inp.frontmatter_complexity}）"
    if inp.frontmatter_complexity == "complex":
        triggered.append(cond5)
    else:
        not_triggered.append(cond5)

    n_triggered = len(triggered)

    # 结论判定
    if n_triggered == 0:
        conclusion = "not_needed"
        reasoning = (
            "当前 vault 规模和使用复杂度均未超过 SQLite 引入阈值。"
            "保持纯 Markdown 工作流，维护成本最低。"
        )
        table_draft = None
        migration = None
        rollback = None

    elif n_triggered <= 2:
        conclusion = "watch"
        reasoning = (
            f"已触发 {n_triggered} 个条件，尚未达到全面引入阈值（一般需 3+ 条触发）。"
            "建议继续观察，定期重跑本评估命令；若条件继续增加再升级。"
        )
        table_draft = None
        migration = None
        rollback = None

    else:
        conclusion = "introduce_sqlite"
        reasoning = (
            f"已触发 {n_triggered} 个条件，超过引入阈值。"
            "建议引入 SQLite 作为索引缓存，但 Markdown 仍为事实源。"
        )
        table_draft = _build_table_draft()
        migration = _build_migration_approach()
        rollback = (
            "直接删除 SQLite 数据库文件（`obsidian_index.db`），"
            "工作流自动回退到纯 Markdown 扫描模式。Markdown 文件不受影响。"
        )

    return AssessmentResult(
        conclusion=conclusion,
        triggered_conditions=triggered,
        not_triggered_conditions=not_triggered,
        reasoning=reasoning,
        table_draft=table_draft,
        migration_approach=migration,
        rollback_plan=rollback,
    )


def _build_table_draft() -> str:
    return """\
```sql
-- 索引缓存表（主从：Markdown 是事实源，SQLite 是只读缓存）
CREATE TABLE IF NOT EXISTS obsidian_index (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    md_path         TEXT NOT NULL UNIQUE,    -- vault 相对路径
    canonical_url   TEXT,
    content_hash    TEXT,
    source_fingerprint TEXT,
    title           TEXT,
    author          TEXT,
    published_at    TEXT,
    captured_at     TEXT,
    intent_type     TEXT,
    source_type     TEXT,
    obsidian_layer  TEXT,
    asset_shape     TEXT,
    feishu_action   TEXT,
    indexed_at      TEXT NOT NULL            -- 最后索引时间
);

-- 注：此表只作查询加速，写入时以 Markdown frontmatter 为准。
-- 发现冲突时，以 Markdown 文件内容为准，重建索引。
```"""


def _build_migration_approach() -> str:
    return """\
1. 新建 `obsidian_index.db`（放在 Echo 本地，不进 PersonalWiki）。
2. 全量扫描 vault 的 Markdown frontmatter，批量写入 `obsidian_index` 表。
3. 后续每次通过 CLI `apply` 写入新文件时，同时更新索引。
4. 查询（dedupe / related）优先查 SQLite；SQLite 不存在时降级扫描 Markdown。
5. 定期运行 `reindex` 命令确保索引与 Markdown 一致。"""


# ---------------------------------------------------------------------------
# vault 指标采集（轻量，只读）
# ---------------------------------------------------------------------------

def collect_vault_metrics(vault_path: Path) -> AssessmentInput:
    """扫描 vault，收集评估所需指标（只读，不修改文件）。"""
    import time

    if not vault_path.exists():
        return AssessmentInput(
            vault_path=str(vault_path),
            md_file_count=0,
        )

    start = time.time()
    md_files = list(vault_path.rglob("*.md"))
    elapsed = time.time() - start

    return AssessmentInput(
        vault_path=str(vault_path),
        md_file_count=len(md_files),
        estimated_scan_time_seconds=elapsed,
        # 重复捕获和查询频率无法纯静态推断，使用默认保守值
        duplicate_capture_count=0,
        cross_dir_query_frequency="low",
        frontmatter_complexity="simple",
    )
