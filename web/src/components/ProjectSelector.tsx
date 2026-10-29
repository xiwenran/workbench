import { ProjectInitializationPanel } from "./ProjectInitializationPanel.js";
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
  selectedCwd?: string;
  onSelectWorkspaceDirectory?: (cwd: string) => void;
  onManageWorkspaceDirectory?: (cwd: string) => void;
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
  const [initializingProjectId, setInitializingProjectId] = useState<string | null>(null);
  const isFlat = props.variant === "flat";
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [pendingRemoveId, setPendingRemoveId] = useState<string | null>(null);
  const [pendingRemoveDirectoryCwd, setPendingRemoveDirectoryCwd] = useState<string | null>(null);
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
  const pendingRemoveDirectory = otherDirectories.find((directory) => directory.cwd === pendingRemoveDirectoryCwd);
  const currentCwd = props.selectedCwd || selected?.path || "";
  const folders: Array<{ path: string; name: string; project: typeof projects[number] | null; directory: WorkspaceDirectory | null }> = [
    ...projects.map((project) => ({ path: project.path, name: project.name, project, directory: null })),
    ...otherDirectories.map((directory) => ({ path: directory.cwd, name: directory.name, project: null, directory })),
  ];
  folders.sort((a, b) => Number(b.path === currentCwd) - Number(a.path === currentCwd)
    || a.name.localeCompare(b.name, "zh-CN", { numeric: true }) || a.path.localeCompare(b.path));

  if (isFlat) {
    return (
      <>
        <div className="project-selector project-selector--flat">
          <div className="project-selector__header">
            <span className="project-selector__group-label">项目文件夹</span>
            <div className="project-selector__flat-actions">
              <button type="button" className="primary-button" onClick={() => setShowCreate((v) => !v)}>新建项目</button>
              {props.onAddWorkspaceDirectory && <button type="button" className="ghost-button" onClick={props.onAddWorkspaceDirectory}>登记已有文件夹</button>}
            </div>
          </div>
          <p className="project-selector__hint">一个文件夹对应一个项目。移出列表会保留本机文件；只有工作台新建的项目可在这里删除文件夹。</p>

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

          {folders.length ? <div className="project-selector__list" aria-label="项目文件夹">
            {folders.map(({ path, name, project, directory }) => {
              const isMissing = project ? project.status === "missing" : directory?.status !== "available";
              const isCurrent = path === currentCwd && !isMissing;
              return <div key={path} className={`project-selector__item${isCurrent ? " is-active" : ""}${isMissing ? " is-missing" : ""}`}>
                <button type="button" className="project-selector__item-main" title={path}
                  disabled={isMissing || (!project && !props.onSelectWorkspaceDirectory)}
                  onClick={() => project ? props.onSelectProject(project.id) : props.onSelectWorkspaceDirectory?.(path)}>
                  <span className="project-selector__item-info"><span className="project-selector__item-name">{name}</span><small className="project-selector__item-path">{path}</small></span>
                  {isMissing && <span className="project-selector__missing-note">{project ? "文件夹已不存在，可移出列表" : directory?.error || "文件夹不可用，可移出列表"}</span>}
                  {isCurrent && <span className="project-selector__item-badge">当前</span>}
                </button>
                <div className="project-selector__item-actions">
                  {project && !isMissing && <button type="button" className="project-selector__action-btn" onClick={() => setInitializingProjectId(project.id)}>初始化项目规范</button>}
                  {!isMissing && (project ? props.onManageProject : props.onManageWorkspaceDirectory) && <button type="button" className="project-selector__action-btn"
                    onClick={() => project ? props.onManageProject?.(project.id) : props.onManageWorkspaceDirectory?.(path)}>打开文件夹</button>}
                  {(project ? props.onRemoveProject : props.onRemoveWorkspaceDirectory) && <button type="button" className="project-selector__action-btn"
                    aria-label={`移出列表${name}`} title="移出列表（保留本机文件夹和会话记录）"
                    onClick={() => project ? setPendingRemoveId(project.id) : setPendingRemoveDirectoryCwd(path)}>移出列表</button>}
                  {project && props.onDeleteProject && !isMissing && <button type="button" className="project-selector__action-btn project-selector__action-btn--danger"
                    aria-label={`删除${name}`} title="删除项目（文件夹进废纸篓）" onClick={() => setPendingDeleteId(project.id)}>删除</button>}
                </div>
              </div>;
            })}
          </div> : <p className="project-selector__empty">还没有项目，点上方新建或登记已有文件夹。</p>}
          {props.directoryError && <p role="alert">目录读取失败：{props.directoryError}</p>}
        </div>

        {initializingProjectId && <ProjectInitializationPanel key={initializingProjectId} projectId={initializingProjectId} onClose={() => setInitializingProjectId(null)} />}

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
          open={Boolean(pendingRemoveDirectory)}
          title="确认移出列表"
          message={`确定要移出「${pendingRemoveDirectory?.name ?? ""}」吗？只从工作台列表移除，本机文件夹和会话记录会保留。`}
          confirmLabel="确认移出"
          onCancel={() => setPendingRemoveDirectoryCwd(null)}
          onConfirm={() => {
            if (pendingRemoveDirectory) props.onRemoveWorkspaceDirectory?.(pendingRemoveDirectory.cwd);
            setPendingRemoveDirectoryCwd(null);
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
