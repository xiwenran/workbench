import React from "react";
import type { ProjectStage } from "../shared/contracts.js";
import { ResultStatusChips } from "./ResultStatusChips.js";

interface Counts {
  normalizedChars?: number;
  translatedChars?: number;
  visualCount?: number;
  exported?: boolean;
}

interface Props {
  projectName: string;
  stage: ProjectStage;
  counts?: Counts;
}

export function ProjectSummaryCard({ projectName, stage, counts }: Props) {
  const hasStats = counts
    ? Object.values({
        normalizedChars: counts.normalizedChars ?? 0,
        translatedChars: counts.translatedChars ?? 0,
        visualCount: counts.visualCount ?? 0,
        exported: counts.exported ? 1 : 0
      }).some((value) => value > 0)
    : false;

  return (
    <div className="studio-summary-card">
      <div className="studio-summary-card__name">
        {projectName || "未选择项目"}
      </div>
      <ResultStatusChips stage={stage} />
      {counts && hasStats && (
        <div className="studio-summary-card__stats">
          {typeof counts.normalizedChars === "number" && counts.normalizedChars > 0 && (
            <div className="studio-summary-card__row">
              <span>整理字数</span>
              <span>{counts.normalizedChars}</span>
            </div>
          )}
          {typeof counts.translatedChars === "number" && counts.translatedChars > 0 && (
            <div className="studio-summary-card__row">
              <span>翻译字数</span>
              <span>{counts.translatedChars}</span>
            </div>
          )}
          {typeof counts.visualCount === "number" && counts.visualCount > 0 && (
            <div className="studio-summary-card__row">
              <span>图片数量</span>
              <span>{counts.visualCount}</span>
            </div>
          )}
          {counts.exported && (
            <div className="studio-summary-card__row">
              <span>网页结果</span>
              <span>已导出</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
