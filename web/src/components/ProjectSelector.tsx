import { useState } from "react";
import type { BootstrapState } from "../shared/contracts.js";

interface ProjectSelectorProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  newProjectName: string;
  onSelectProject: (id: string) => void;
  onNewProjectNameChange: (name: string) => void;
  onCreateProject: () => void;
}

export function ProjectSelector(props: ProjectSelectorProps) {
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);

  const projects = props.bootstrap?.projects ?? [];
  const selected = projects.find((p) => p.id === props.selectedProjectId);

  return (
    <div className="project-selector">
      <div className="project-selector__header">
        <span className="project-selector__label">当前项目</span>
        <button
          className="project-selector__create-btn"
          onClick={() => setShowCreate((v) => !v)}
          title="新建项目"
        >
          +
        </button>
      </div>

      {showCreate && (
        <div className="project-selector__create">
          <input
            className="project-selector__name-input"
            value={props.newProjectName}
            onChange={(e) => props.onNewProjectNameChange(e.target.value)}
            placeholder="项目名称"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                props.onCreateProject();
                setShowCreate(false);
              }
            }}
          />
          <button
            className="project-selector__confirm-btn"
            onClick={() => {
              props.onCreateProject();
              setShowCreate(false);
            }}
          >
            创建
          </button>
        </div>
      )}

      <button
        className="project-selector__current"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="project-selector__current-dot" />
        <span className="project-selector__current-name">
          {selected?.name ?? "未选择项目"}
        </span>
        <span className="project-selector__chevron">{expanded ? "▲" : "▼"}</span>
      </button>

      {expanded && projects.length > 0 && (
        <div className="project-selector__dropdown">
          {projects.map((p) => (
            <button
              key={p.id}
              className={`project-selector__item${p.id === props.selectedProjectId ? " is-active" : ""}`}
              onClick={() => {
                props.onSelectProject(p.id);
                setExpanded(false);
              }}
            >
              {p.name}
            </button>
          ))}
        </div>
      )}

      {expanded && projects.length === 0 && (
        <div className="project-selector__dropdown">
          <span className="project-selector__empty">还没有项目，点 + 新建</span>
        </div>
      )}
    </div>
  );
}
