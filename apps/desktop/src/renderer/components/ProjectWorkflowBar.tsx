import type { ProjectStage } from "../../shared/contracts.js";
import type { NextStepModule } from "../../shared/project-stage.js";
import { getNextStepAction } from "../../shared/project-stage.js";

interface Props {
  projectName: string;
  stage: ProjectStage;
  onGotoModule: (module: NextStepModule) => void;
}

interface StageNode {
  key: ProjectStage;
  label: string;
}

const NODES: StageNode[] = [
  { key: "empty", label: "未开始" },
  { key: "imported", label: "已导入" },
  { key: "normalized", label: "已整理" },
  { key: "translated", label: "已翻译" },
  { key: "visualized", label: "图片就绪" },
  { key: "published", label: "已发布" }
];

function stageIndex(stage: ProjectStage): number {
  return NODES.findIndex((n) => n.key === stage);
}

export function ProjectWorkflowBar({ projectName, stage, onGotoModule }: Props) {
  const currentIdx = stageIndex(stage);
  const next = getNextStepAction(stage);

  return (
    <div className="studio-workflow-bar">
      <div className="studio-workflow-bar__title" title={projectName || "未选择项目"}>
        {projectName ? projectName : "未选择项目"}
      </div>
      <div className="studio-workflow-bar__progress">
        {NODES.map((node, i) => {
          const done = i < currentIdx;
          const active = i === currentIdx;
          return (
            <div
              key={node.key}
              className={
                "studio-workflow-node" +
                (done ? " is-done" : "") +
                (active ? " is-active" : "")
              }
              title={node.label}
            >
              <span className="studio-workflow-node__dot" />
              <span className="studio-workflow-node__label">{node.label}</span>
              {i < NODES.length - 1 && <span className="studio-workflow-node__bar" />}
            </div>
          );
        })}
      </div>
      <button
        className="studio-next-step-button"
        onClick={() => onGotoModule(next.module)}
      >
        {next.label}
      </button>
    </div>
  );
}
