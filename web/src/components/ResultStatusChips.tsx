import React from "react";
import type { ProjectStage } from "../shared/contracts.js";

interface Props {
  stage: ProjectStage;
}

const CHIPS: { key: ProjectStage; label: string }[] = [
  { key: "imported", label: "导入" },
  { key: "normalized", label: "整理" },
  { key: "translated", label: "翻译" },
  { key: "visualized", label: "图片" },
  { key: "published", label: "发布" }
];

const ORDER: ProjectStage[] = [
  "empty",
  "imported",
  "normalized",
  "translated",
  "visualized",
  "published"
];

export function ResultStatusChips({ stage }: Props) {
  const currentIdx = ORDER.indexOf(stage);
  return (
    <div className="studio-chip-row">
      {CHIPS.map((chip) => {
        const chipIdx = ORDER.indexOf(chip.key);
        const done = currentIdx >= chipIdx;
        return (
          <span
            key={chip.key}
            className={"studio-chip" + (done ? " is-done" : "")}
          >
            {chip.label}
          </span>
        );
      })}
    </div>
  );
}
