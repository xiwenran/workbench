import { useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../shared/contracts.js";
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
  workspaceDirectories?: WorkspaceDirectory[];
  recentDirectories?: string[];
  onAddWorkspaceDirectory?: () => void;
  onRemoveWorkspaceDirectory?: (cwd: string) => void;
  directoryError?: string;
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
  const projectPaths = new Set(projects.map((project) => project.path));
  const directoryMap = new Map<string, WorkspaceDirectory>();
  for (const cwd of props.recentDirectories ?? []) directoryMap.set(cwd, { cwd, name: cwd.split("/").filter(Boolean).slice(-1)[0] ?? cwd, status: "available" });
  for (const directory of props.workspaceDirectories ?? []) directoryMap.set(directory.cwd, directory);
  const otherDirectories = [...directoryMap.values()].filter((directory) => !projectPaths.has(directory.cwd));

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
              <p className="project-selector__group-label">内容项目</p>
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
          {(props.onAddWorkspaceDirectory || otherDirectories.length > 0) && <div className="project-selector__list">
            <div className="project-selector__header"><span className="project-selector__group-label">其他工作目录</span>{props.onAddWorkspaceDirectory && <button type="button" className="ghost-button" onClick={props.onAddWorkspaceDirectory}>添加已有文件夹</button>}</div>
            {otherDirectories.map((directory) => <div className={`project-selector__item${directory.status !== "available" ? " is-missing" : ""}`} key={directory.cwd}>
              <div className="project-selector__item-main" title={directory.cwd} style={{ flexDirection: "column", alignItems: "flex-start", cursor: "default" }}>
                <span className="project-selector__item-name">{directory.name}</span>
                <span className="muted" style={{ overflowWrap: "anywhere" }}>{directory.cwd}</span>
                {directory.error && <span className="project-selector__missing-note">{directory.error}</span>}
              </div>
              {props.onRemoveWorkspaceDirectory && <div className="project-selector__item-actions"><button type="button" className="project-selector__action-btn" title="只移出工作台列表，保留文件夹和会话记录" onClick={() => props.onRemoveWorkspaceDirectory?.(directory.cwd)}>移出列表</button></div>}
            </div>)}
            {!otherDirectories.length && <p className="project-selector__empty">尚无其他工作目录</p>}
            {props.directoryError && <p role="alert">目录读取失败：{props.directoryError}</p>}
          </div>}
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
          confirmText={pendingDeleteProject?.name}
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
        confirmText={pendingDeleteProject?.name}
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
