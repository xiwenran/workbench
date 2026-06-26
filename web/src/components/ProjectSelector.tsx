import { useState } from "react";
import type { BootstrapState } from "../shared/contracts.js";
import { ConfirmDialog } from "./ConfirmDialog.js";

interface ProjectSelectorProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  newProjectName: string;
  onSelectProject: (id: string) => void;
  onNewProjectNameChange: (name: string) => void;
  onCreateProject: () => void;
  onRemoveProject?: (id: string) => void;
  onManageProject?: (id: string) => void;
}

export function ProjectSelector(props: ProjectSelectorProps) {
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [pendingRemoveId, setPendingRemoveId] = useState<string | null>(null);

  const projects = props.bootstrap?.projects ?? [];
  const selected = projects.find((p) => p.id === props.selectedProjectId);
  const pendingRemoveProject = projects.find((p) => p.id === pendingRemoveId) ?? null;

  return (
    <>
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
          <span className="project-selector__current-text">
            <span className="project-selector__current-caption">
              {selected ? "正在使用" : "当前状态"}
            </span>
            <span className="project-selector__current-name">
              {selected?.name ?? "未选择项目"}
            </span>
          </span>
          <span className="project-selector__chevron">{expanded ? "▲" : "▼"}</span>
        </button>

        {expanded && projects.length > 0 && (
          <div className="project-selector__dropdown">
            {projects.map((p) => (
              <div
                key={p.id}
                className={`project-selector__item${p.id === props.selectedProjectId ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  className="project-selector__item-main"
                  onClick={() => {
                    props.onSelectProject(p.id);
                    setExpanded(false);
                  }}
                >
                  <span className="project-selector__item-name">{p.name}</span>
                  {p.id === props.selectedProjectId && (
                    <span className="project-selector__item-badge">当前</span>
                  )}
                </button>
                <div className="project-selector__item-actions">
                  {props.onManageProject && (
                    <button
                      type="button"
                      className="project-selector__action-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onManageProject?.(p.id);
                      }}
                    >
                      管理
                    </button>
                  )}
                  {props.onRemoveProject && (
                    <button
                      type="button"
                      className="project-selector__action-btn project-selector__action-btn--danger"
                      aria-label={`移除${p.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setPendingRemoveId(p.id);
                      }}
                    >
                      移除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {expanded && projects.length === 0 && (
          <div className="project-selector__dropdown">
            <span className="project-selector__empty">还没有项目，点 + 新建</span>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={pendingRemoveProject !== null}
        title="确认移除"
        message={`确定要移除「${pendingRemoveProject?.name ?? ""}」吗？只从列表移除，不删除本地文件夹。`}
        confirmLabel="确认移除"
        onCancel={() => setPendingRemoveId(null)}
        onConfirm={() => {
          if (pendingRemoveProject) {
            props.onRemoveProject?.(pendingRemoveProject.id);
          }
          setPendingRemoveId(null);
          setExpanded(false);
        }}
      />
    </>
  );
}
