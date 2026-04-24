import type { ProjectStage } from "../../shared/contracts.js";

interface Props {
  projectName: string;
  stage: ProjectStage;
  lastUpdatedAt?: string;
}

const STAGE_LABEL: Record<ProjectStage, string> = {
  empty: "未开始，等待导入内容",
  imported: "已导入，待整理",
  normalized: "已整理，待翻译",
  translated: "已翻译，待生成图片",
  visualized: "图片就绪，待发布",
  published: "已发布"
};

export function ProjectContextCard({ projectName, stage, lastUpdatedAt }: Props) {
  return (
    <div className="studio-context-card">
      <div className="studio-context-card__name">
        {projectName || "未选择项目"}
      </div>
      <div className="studio-context-card__stage">{STAGE_LABEL[stage]}</div>
      {lastUpdatedAt && (
        <div className="studio-context-card__time">更新于 {lastUpdatedAt}</div>
      )}
    </div>
  );
}
