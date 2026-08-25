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
  onDeleteProject?: (id: string) => void;
  onManageProject?: (id: string) => void;
  /** 外层容器已展示「当前项目」标题时传 true，隐藏组件内部重复的同名标签 */
  hideLabel?: boolean;
  /** "flat"：项目直接平铺成列表（设置页「项目管理」用），不收进下拉。默认 "dropdown"。 */
  variant?: "dropdown" | "flat";
}

export function ProjectSelector(props: ProjectSelectorProps) {
  const isFlat = props.variant === "flat";
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [pendingRemoveId, setPendingRemoveId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const projects = props.bootstrap?.projects ?? [];
  const selected = projects.find((p) => p.id === props.selectedProjectId);
  const pendingRemoveProject = projects.find((p) => p.id === pendingRemoveId) ?? null;
  const pendingDeleteProject = projects.find((p) => p.id === pendingDeleteId) ?? null;

  if (isFlat) {
    return (
      <>
        <div className="project-selector project-selector--flat">
          <div className="project-selector__header">
            {!props.hideLabel && <span className="project-selector__label">项目管理</span>}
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

          {projects.length > 0 ? (
            <div className="project-selector__list">
              {projects.map((p) => {
                const isMissing = p.status === "missing";
                return (
                <div
                  key={p.id}
                  className={`project-selector__item${p.id === props.selectedProjectId ? " is-active" : ""}${isMissing ? " is-missing" : ""}`}
                >
                  <button
                    type="button"
                    className="project-selector__item-main"
                    disabled={isMissing}
                    onClick={() => props.onSelectProject(p.id)}
                  >
                    <span className="project-selector__item-name">{p.name}</span>
                    {isMissing && <span className="project-selector__missing-note">文件夹已不存在，可移出列表</span>}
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
                        className="project-selector__action-btn"
                        aria-label={`移出列表${p.name}`}
                        title="移出列表（保留文件夹）"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingRemoveId(p.id);
                        }}
                      >
                        移出列表
                      </button>
                    )}
                    {props.onDeleteProject && !isMissing && (
                      <button
                        type="button"
                        className="project-selector__action-btn project-selector__action-btn--danger"
                        aria-label={`删除${p.name}`}
                        title="删除项目（文件夹进废纸篓）"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingDeleteId(p.id);
                        }}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          ) : (
            <p className="project-selector__empty">还没有项目，点 + 新建</p>
          )}
        </div>

        <ConfirmDialog
          open={pendingRemoveProject !== null}
          title="确认移出列表"
          message={`确定要移出「${pendingRemoveProject?.name ?? ""}」吗？只从工作台列表移除，本地文件夹会保留。`}
          confirmLabel="确认移出"
          onCancel={() => setPendingRemoveId(null)}
          onConfirm={() => {
            if (pendingRemoveProject) {
              props.onRemoveProject?.(pendingRemoveProject.id);
            }
            setPendingRemoveId(null);
          }}
        />

        <ConfirmDialog
          open={pendingDeleteProject !== null}
          title="确认删除项目"
          message={`删除项目「${pendingDeleteProject?.name ?? ""}」？项目文件夹将移到废纸篓（可从废纸篓找回），工作台中的记录将移除。`}
          confirmLabel="删除项目"
          variant="danger"
          onCancel={() => setPendingDeleteId(null)}
          onConfirm={() => {
            if (pendingDeleteProject) {
              props.onDeleteProject?.(pendingDeleteProject.id);
            }
            setPendingDeleteId(null);
          }}
        />
      </>
    );
  }

  return (
    <>
      <div className="project-selector">
        <div className="project-selector__header">
          {!props.hideLabel && <span className="project-selector__label">当前项目</span>}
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
                      className="project-selector__action-btn"
                      aria-label={`移出列表${p.name}`}
                      title="移出列表（保留文件夹）"
                      onClick={(event) => {
                        event.stopPropagation();
                        setPendingRemoveId(p.id);
                      }}
                    >
                      移出列表
                    </button>
                  )}
                  {props.onDeleteProject && (
                    <button
                      type="button"
                      className="project-selector__action-btn project-selector__action-btn--danger"
                      aria-label={`删除${p.name}`}
                      title="删除项目（文件夹进废纸篓）"
                      onClick={(event) => {
                        event.stopPropagation();
                        setPendingDeleteId(p.id);
                      }}
                    >
                      删除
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
        title="确认移出列表"
        message={`确定要移出「${pendingRemoveProject?.name ?? ""}」吗？只从工作台列表移除，本地文件夹会保留。`}
        confirmLabel="确认移出"
        onCancel={() => setPendingRemoveId(null)}
        onConfirm={() => {
          if (pendingRemoveProject) {
            props.onRemoveProject?.(pendingRemoveProject.id);
          }
          setPendingRemoveId(null);
          setExpanded(false);
        }}
      />

      <ConfirmDialog
        open={pendingDeleteProject !== null}
        title="确认删除项目"
        message={`删除项目「${pendingDeleteProject?.name ?? ""}」？项目文件夹将移到废纸篓（可从废纸篓找回），工作台中的记录将移除。`}
        confirmLabel="删除项目"
        variant="danger"
        onCancel={() => setPendingDeleteId(null)}
        onConfirm={() => {
          if (pendingDeleteProject) {
            props.onDeleteProject?.(pendingDeleteProject.id);
          }
          setPendingDeleteId(null);
          setExpanded(false);
        }}
      />
    </>
  );
}
