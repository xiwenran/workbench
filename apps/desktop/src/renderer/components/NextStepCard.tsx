import type { NextStepAction } from "../../shared/project-stage.js";

interface Props {
  action: NextStepAction;
  onTrigger: () => void;
}

export function NextStepCard({ action, onTrigger }: Props) {
  return (
    <button className="studio-next-step-card" onClick={onTrigger}>
      <span className="studio-next-step-card__hint">下一步</span>
      <span className="studio-next-step-card__label">{action.label}</span>
    </button>
  );
}
