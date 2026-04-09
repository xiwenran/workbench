import type { ProjectRecord } from "../../../../../../../packages/core/src/types.js";
import type { BootstrapState } from "../../../../shared/contracts.js";

export function ContentSourcePicker(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  onSelectProject: (id: string) => void;
}) {
  const projects = props.bootstrap?.projects ?? [];

  if (projects.length === 0) {
    return <p className="muted">还没有内容，先去「导入」模块添加。</p>;
  }

  return (
    <label className="field-label">
      选择内容
      <select
        value={props.selectedProjectId}
        onChange={(event) => props.onSelectProject(event.target.value)}
      >
        <option value="">请选择内容</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </label>
  );
}
