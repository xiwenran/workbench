import { useEffect, useRef, useState } from "react";

import type { ProjectRecord } from "../../../../../../packages/core/src/types.js";
import type { BootstrapState, ProjectGroup } from "../../../shared/contracts.js";
import { toFileUrl } from "../../lib/helpers.js";

const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  draft: "草稿",
  missing: "缺失",
};

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

export function LibraryModule(props: {
  bootstrap: BootstrapState | null;
  groups: ProjectGroup[];
  selectedProjectId: string;
  search: string;
  newProjectName: string;
  normalizedPreview: string;
  visualImagePath: string;
  htmlExportPath: string;
  onSearchChange: (value: string) => void;
  onNewProjectNameChange: (value: string) => void;
  onCreateProject: () => void;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (id: string, name: string) => void;
  onDeleteGroup: (id: string) => void;
  onMoveToGroup: (projectId: string, groupId: string | null) => void;
  onSelectProject: (id: string) => void;
  onRevealProject: (path: string) => void;
  onGoImport: () => void;
  onGoNormalize: () => void;
  onGoVisual: () => void;
  onGoPublish: () => void;
}) {
  const projects = props.bootstrap?.projects ?? [];
  const query = props.search.trim().toLowerCase();
  const filtered = query
    ? projects.filter(
        (project) =>
          project.name.toLowerCase().includes(query) ||
          project.primaryLanguage.toLowerCase().includes(query)
      )
    : projects;

  return (
    <div className="library-layout">
      <div className="content-list-panel">
        <div className="module-toolbar">
          <input
            className="search-input"
            value={props.search}
            onChange={(event) => props.onSearchChange(event.target.value)}
            placeholder="搜索内容…"
          />
        </div>

        <NewGroupComposer onCreateGroup={props.onCreateGroup} />

        {filtered.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon">📄</span>
            <p className="empty-title">还没有内容</p>
            <p className="empty-desc">在下方新建第一条内容，或去「导入」模块添加</p>
          </div>
        ) : query ? (
          <div className="content-rows">
            {filtered.map((project) => (
              <ProjectRow
                key={project.id}
                project={project}
                selected={project.id === props.selectedProjectId}
                groups={props.groups}
                onSelectProject={props.onSelectProject}
                onMoveToGroup={props.onMoveToGroup}
              />
            ))}
          </div>
        ) : (
          <GroupedProjectList
            groups={props.groups}
            projects={projects}
            selectedProjectId={props.selectedProjectId}
            onSelectProject={props.onSelectProject}
            onRenameGroup={props.onRenameGroup}
            onDeleteGroup={props.onDeleteGroup}
            onMoveToGroup={props.onMoveToGroup}
          />
        )}

        <div className="library-new-section">
          <p className="section-label">新建内容</p>
          <div className="new-project-row">
            <input
              className="new-project-input"
              value={props.newProjectName}
              onChange={(event) => props.onNewProjectNameChange(event.target.value)}
              placeholder="输入标题，按 Enter 新建"
              onKeyDown={(event) => {
                if (event.key === "Enter") props.onCreateProject();
              }}
            />
            <button className="primary-button" onClick={props.onCreateProject}>
              新建
            </button>
          </div>
        </div>
      </div>

      <div className="content-artifacts">
        {props.selectedProjectId ? (
          <ContentArtifactSummary
            project={projects.find((project) => project.id === props.selectedProjectId) ?? null}
            normalizedPreview={props.normalizedPreview}
            visualImagePath={props.visualImagePath}
            htmlExportPath={props.htmlExportPath}
            onReveal={props.onRevealProject}
            onGoImport={props.onGoImport}
            onGoNormalize={props.onGoNormalize}
            onGoVisual={props.onGoVisual}
            onGoPublish={props.onGoPublish}
          />
        ) : (
          <div className="module-empty-center">
            <span className="empty-icon">📄</span>
            <p className="empty-title">选择一条内容</p>
            <p className="empty-desc">从左侧点击一条内容，这里将展示所有整理产物。</p>
          </div>
        )}
      </div>
    </div>
  );
}

function NewGroupComposer(props: { onCreateGroup: (name: string) => void }) {
  const [isCreating, setIsCreating] = useState(false);
  const [name, setName] = useState("");

  function submit() {
    const nextName = name.trim();
    if (!nextName) {
      return;
    }

    props.onCreateGroup(nextName);
    setName("");
    setIsCreating(false);
  }

  return isCreating ? (
    <div className="library-new-group-row">
      <input
        autoFocus
        className="library-new-group-input"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") submit();
          if (event.key === "Escape") {
            setIsCreating(false);
            setName("");
          }
        }}
        placeholder="输入分类名"
      />
      <button className="secondary-button" onClick={submit}>
        确认
      </button>
    </div>
  ) : (
    <button className="secondary-button library-create-group-btn" onClick={() => setIsCreating(true)}>
      ＋ 新建分类
    </button>
  );
}

function GroupedProjectList(props: {
  groups: ProjectGroup[];
  projects: ProjectRecord[];
  selectedProjectId: string;
  onSelectProject: (id: string) => void;
  onRenameGroup: (id: string, name: string) => void;
  onDeleteGroup: (id: string) => void;
  onMoveToGroup: (projectId: string, groupId: string | null) => void;
}) {
  return (
    <div className="content-rows">
      {props.groups.map((group) => (
        <ProjectGroupSection
          key={group.id}
          group={group}
          projects={props.projects.filter((project) => project.groupId === group.id)}
          groups={props.groups}
          selectedProjectId={props.selectedProjectId}
          onSelectProject={props.onSelectProject}
          onRenameGroup={props.onRenameGroup}
          onDeleteGroup={props.onDeleteGroup}
          onMoveToGroup={props.onMoveToGroup}
        />
      ))}

      <ProjectGroupSection
        label="未分类"
        projects={props.projects.filter((project) => !project.groupId)}
        groups={props.groups}
        selectedProjectId={props.selectedProjectId}
        onSelectProject={props.onSelectProject}
        onMoveToGroup={props.onMoveToGroup}
      />
    </div>
  );
}

function ProjectGroupSection(props: {
  group?: ProjectGroup;
  label?: string;
  projects: ProjectRecord[];
  groups: ProjectGroup[];
  selectedProjectId: string;
  onSelectProject: (id: string) => void;
  onRenameGroup?: (id: string, name: string) => void;
  onDeleteGroup?: (id: string) => void;
  onMoveToGroup: (projectId: string, groupId: string | null) => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftName, setDraftName] = useState(props.group?.name ?? "");

  useEffect(() => {
    setDraftName(props.group?.name ?? "");
  }, [props.group?.id, props.group?.name]);

  function submitRename() {
    const nextName = draftName.trim();
    if (!props.group || !nextName) {
      setIsEditing(false);
      return;
    }

    props.onRenameGroup?.(props.group.id, nextName);
    setIsEditing(false);
  }

  return (
    <section className="library-group-section">
      <div className="library-group-header">
        {props.group && isEditing ? (
          <input
            autoFocus
            className="library-new-group-input"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitRename();
              if (event.key === "Escape") {
                setDraftName(props.group?.name ?? "");
                setIsEditing(false);
              }
            }}
          />
        ) : (
          <span>{props.group?.name ?? props.label}</span>
        )}

        {props.group ? (
          <div className="library-group-actions">
            {isEditing ? (
              <button className="library-group-btn" onClick={submitRename}>
                ✓
              </button>
            ) : (
              <button className="library-group-btn" onClick={() => setIsEditing(true)}>
                ✎
              </button>
            )}
            <button
              className="library-group-btn"
              onClick={() => {
                const confirmed = window.confirm(
                  "删除分类后，该分类内的项目将移到未分类，确认继续？"
                );
                if (confirmed) {
                  props.onDeleteGroup?.(props.group!.id);
                }
              }}
            >
              ×
            </button>
          </div>
        ) : null}
      </div>

      {props.projects.map((project) => (
        <ProjectRow
          key={project.id}
          project={project}
          selected={project.id === props.selectedProjectId}
          groups={props.groups}
          onSelectProject={props.onSelectProject}
          onMoveToGroup={props.onMoveToGroup}
        />
      ))}
    </section>
  );
}

function ProjectRow(props: {
  project: ProjectRecord;
  selected: boolean;
  groups: ProjectGroup[];
  onSelectProject: (id: string) => void;
  onMoveToGroup: (projectId: string, groupId: string | null) => void;
}) {
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moveMenuOpen) {
      return;
    }

    function handlePointerDown(event: MouseEvent) {
      if (!dropdownRef.current?.contains(event.target as Node)) {
        setMoveMenuOpen(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [moveMenuOpen]);

  return (
    <div className={`content-row ${props.selected ? "active" : ""}`}>
      <button className="content-row-select" onClick={() => props.onSelectProject(props.project.id)}>
        <div className="content-row-top">
          <span className="content-row-name">{props.project.name}</span>
          <span className={`content-row-status ${props.project.status}`}>
            {STATUS_LABELS[props.project.status] ?? props.project.status}
          </span>
        </div>
        <div className="content-row-bottom">
          <span className="content-row-lang">{props.project.primaryLanguage}</span>
          <span className="content-row-time">{relativeTime(props.project.updatedAt)}</span>
        </div>
      </button>

      <div className="library-move-wrap" ref={dropdownRef}>
        <button className="library-move-btn" onClick={() => setMoveMenuOpen((current) => !current)}>
          移动
        </button>
        {moveMenuOpen ? (
          <div className="library-move-dropdown">
            {props.groups.map((group) => (
              <button
                key={group.id}
                className="library-move-option"
                onClick={() => {
                  props.onMoveToGroup(props.project.id, group.id);
                  setMoveMenuOpen(false);
                }}
              >
                {group.name}
              </button>
            ))}
            <button
              className="library-move-option"
              onClick={() => {
                props.onMoveToGroup(props.project.id, null);
                setMoveMenuOpen(false);
              }}
            >
              移到未分类
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ContentArtifactSummary(props: {
  project: ProjectRecord | null;
  normalizedPreview: string;
  visualImagePath: string;
  htmlExportPath: string;
  onReveal: (path: string) => void;
  onGoImport: () => void;
  onGoNormalize: () => void;
  onGoVisual: () => void;
  onGoPublish: () => void;
}) {
  if (!props.project) {
    return (
      <div className="empty-state centered">
        <p className="empty-title">未找到内容</p>
      </div>
    );
  }

  const hasContent = Boolean(props.normalizedPreview.trim());
  const hasImage = Boolean(props.visualImagePath);
  const hasHtml = Boolean(props.htmlExportPath);
  const doneCount = [hasContent, hasImage, hasHtml].filter(Boolean).length;

  return (
    <div className="artifact-summary">
      <div className="artifact-summary-header">
        <div className="artifact-summary-title-group">
          <h3 className="artifact-summary-title">{props.project.name}</h3>
          <span className={`status-badge ${props.project.status}`}>
            {STATUS_LABELS[props.project.status] ?? props.project.status}
          </span>
        </div>
        <div className="artifact-summary-actions">
          <span className="artifact-summary-progress">{doneCount}/3 完成</span>
          <button
            className="icon-button"
            onClick={() => props.onReveal(props.project!.path)}
            title="在 Finder 中打开"
          >
            ↗
          </button>
        </div>
      </div>
      <p className="artifact-summary-meta">
        <span>{props.project.primaryLanguage}</span>
        <span className="artifact-meta-sep">·</span>
        <span>创建于 {relativeTime(props.project.createdAt)}</span>
        <span className="artifact-meta-sep">·</span>
        <span>更新于 {relativeTime(props.project.updatedAt)}</span>
      </p>

      <div className="workflow-steps">
        {[
          { label: "导入", done: hasContent, onClick: props.onGoImport },
          { label: "整理", done: hasContent, onClick: props.onGoNormalize },
          { label: "视觉", done: hasImage, onClick: props.onGoVisual },
          { label: "发布", done: hasHtml, onClick: props.onGoPublish },
        ].map((step, index) => (
          <button key={step.label} className={`workflow-step ${step.done ? "done" : ""}`} onClick={step.onClick}>
            <span className="workflow-step-dot">{step.done ? "✓" : index + 1}</span>
            <span className="workflow-step-label">{step.label}</span>
          </button>
        ))}
      </div>

      <div className="artifact-cards-grid">
        <div className={`artifact-preview-card ${hasContent ? "has-content" : ""}`}>
          <div className="artifact-preview-header">
            <span className="artifact-preview-icon">📝</span>
            <span className="artifact-preview-label">整理好的正文</span>
            {hasContent ? <span className="artifact-dot done" /> : <span className="artifact-dot" />}
          </div>
          {hasContent ? (
            <pre className="artifact-text-preview">
              {props.normalizedPreview.slice(0, 200)}
              {props.normalizedPreview.length > 200 ? "…" : ""}
            </pre>
          ) : (
            <p className="artifact-empty-hint">还没有正文，去整理吧</p>
          )}
          <button className="artifact-action-btn" onClick={props.onGoNormalize}>
            {hasContent ? "查看整理" : "去整理"}
          </button>
        </div>

        <div className={`artifact-preview-card ${hasImage ? "has-content" : ""}`}>
          <div className="artifact-preview-header">
            <span className="artifact-preview-icon">🎨</span>
            <span className="artifact-preview-label">生成图片</span>
            {hasImage ? <span className="artifact-dot done" /> : <span className="artifact-dot" />}
          </div>
          {hasImage ? (
            <div className="artifact-img-thumb">
              <img src={toFileUrl(props.visualImagePath)} alt="generated" />
            </div>
          ) : (
            <p className="artifact-empty-hint">还没有图片，去视觉模块生成</p>
          )}
          <button className="artifact-action-btn" onClick={props.onGoVisual}>
            {hasImage ? "去视觉" : "生成图片"}
          </button>
        </div>

        <div className={`artifact-preview-card ${hasHtml ? "has-content" : ""}`}>
          <div className="artifact-preview-header">
            <span className="artifact-preview-icon">🌐</span>
            <span className="artifact-preview-label">网页结果</span>
            {hasHtml ? <span className="artifact-dot done" /> : <span className="artifact-dot" />}
          </div>
          {hasHtml ? (
            <iframe title="html preview" src={toFileUrl(props.htmlExportPath)} className="artifact-html-frame" />
          ) : (
            <p className="artifact-empty-hint">还没有网页，去发布模块导出</p>
          )}
          <button className="artifact-action-btn" onClick={props.onGoPublish}>
            {hasHtml ? "去发布" : "导出网页"}
          </button>
        </div>
      </div>

      <p className="artifact-summary-path">{props.project.path}</p>
    </div>
  );
}
