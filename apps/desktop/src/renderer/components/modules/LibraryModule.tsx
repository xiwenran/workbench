import { useEffect, useMemo, useRef, useState } from "react";

import type { ProjectRecord, TaskRecord } from "../../../../../../packages/core/src/types.js";
import type { BootstrapState, ProjectGroup, ProjectStage } from "../../../shared/contracts.js";
import type { NextStepModule } from "../../../shared/project-stage.js";
import { ResultStatusChips } from "../ResultStatusChips.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";

const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  draft: "草稿",
  missing: "缺失",
};

const STAGE_LABELS: Record<ProjectStage, string> = {
  empty: "新建",
  imported: "已导入",
  normalized: "已整理",
  translated: "已翻译",
  visualized: "已出图",
  published: "已发布"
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

interface ProjectPreviewSnapshot {
  summary: string;
  thumbPath: string;
  stage: ProjectStage;
  statusText: string;
}

const IMAGE_ARTIFACT_RE = /\.(png|svg|jpg|jpeg|webp)$/i;

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\n[\s\S]*?\n---\n?/m, "").trim();
}

function summarizeText(input: string, maxLength = 72): string {
  const normalized = stripFrontmatter(input)
    .replace(/^>\s*/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/!\[[^\]]*]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[`*_>#-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength).trimEnd()}…` : normalized;
}

function buildDraftStatus(project: ProjectRecord): string {
  if (project.status === "missing") return "内容缺失";
  if (project.status === "draft") return "草稿 · 未开始";
  return "待补充预览";
}

function collectProjectArtifacts(project: ProjectRecord, tasks: TaskRecord[]): string[] {
  return tasks
    .flatMap((task) => task.artifacts.map((artifact) => artifact.path))
    .filter((artifactPath) => artifactPath === project.path || artifactPath.startsWith(`${project.path}/`));
}

function inferStageFromArtifacts(project: ProjectRecord, artifactPaths: string[]): ProjectStage {
  if (artifactPaths.some((artifactPath) => artifactPath.includes("/exports/"))) return "published";
  if (artifactPaths.some((artifactPath) => artifactPath.includes("/visual/") && IMAGE_ARTIFACT_RE.test(artifactPath))) {
    return "visualized";
  }
  if (artifactPaths.some((artifactPath) => artifactPath.includes("/translations/") && artifactPath.endsWith(".md"))) {
    return "translated";
  }
  if (artifactPaths.some((artifactPath) => artifactPath.endsWith("/content/normalized.md"))) {
    return "normalized";
  }
  if (artifactPaths.some((artifactPath) => artifactPath.endsWith("/sources/source.md") || artifactPath.endsWith("/sources/source.url"))) {
    return "imported";
  }
  if (project.status === "missing" || project.status === "draft") return "empty";
  return "empty";
}

function findThumbPath(artifactPaths: string[]): string {
  const visualArtifacts = [...artifactPaths].reverse().filter((artifactPath) => {
    return artifactPath.includes("/visual/") && IMAGE_ARTIFACT_RE.test(artifactPath);
  });
  const generated = visualArtifacts.find((artifactPath) => !artifactPath.endsWith("/preview.svg"));
  return generated ?? visualArtifacts[0] ?? "";
}

async function loadProjectSummary(project: ProjectRecord, artifactPaths: string[]): Promise<string> {
  const translationPath = [...artifactPaths]
    .reverse()
    .find((artifactPath) => artifactPath.includes("/translations/") && artifactPath.endsWith(".md"));
  const candidates = [
    translationPath,
    `${project.path}/content/normalized.md`,
    `${project.path}/sources/source.md`
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      const text = await getWorkbenchApi().readTextFile(candidate);
      const summary = summarizeText(text);
      if (summary) return summary;
    } catch {
      continue;
    }
  }

  return "";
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
  projectStages?: Record<string, ProjectStage>;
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
  onGotoModule?: (m: NextStepModule) => void;
}) {
  const projects = props.bootstrap?.projects ?? [];
  const tasks = props.bootstrap?.tasks ?? [];
  const query = props.search.trim().toLowerCase();
  const filtered = query
    ? projects.filter(
        (project) =>
          project.name.toLowerCase().includes(query) ||
          project.primaryLanguage.toLowerCase().includes(query)
      )
    : projects;

  const [projectSnapshots, setProjectSnapshots] = useState<Record<string, ProjectPreviewSnapshot>>({});

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const entries = await Promise.all(
        projects.map(async (project) => {
          const artifactPaths = collectProjectArtifacts(project, tasks);
          const derivedStage = inferStageFromArtifacts(project, artifactPaths);
          const summary = await loadProjectSummary(project, artifactPaths);
          const thumbPath = findThumbPath(artifactPaths);
          const stage = props.projectStages?.[project.id] ?? derivedStage;
          const statusText =
            stage === "empty" && !summary && !thumbPath ? buildDraftStatus(project) : STAGE_LABELS[stage];

          return [
            project.id,
            {
              summary,
              thumbPath,
              stage,
              statusText
            }
          ] as const;
        })
      );

      if (!cancelled) {
        setProjectSnapshots(Object.fromEntries(entries));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [projects, tasks, props.projectStages]);

  const selectedProjectSnapshot = useMemo(() => {
    if (!props.selectedProjectId) return null;
    const current = projectSnapshots[props.selectedProjectId];
    if (!current) return null;
    return {
      ...current,
      summary: props.normalizedPreview.trim() ? summarizeText(props.normalizedPreview) : current.summary,
      thumbPath: props.visualImagePath || current.thumbPath
    };
  }, [projectSnapshots, props.normalizedPreview, props.selectedProjectId, props.visualImagePath]);

  return (
    <div className="studio-library-shell">
      <aside className="studio-library-rail">
        <div className="studio-library-rail__section">
          <input
            className="studio-library-search"
            value={props.search}
            onChange={(event) => props.onSearchChange(event.target.value)}
            placeholder="搜索内容…"
          />
        </div>

        <div className="studio-library-rail__section">
          <p className="studio-library-rail__label">新建内容</p>
          <div className="studio-library-new-row">
            <input
              className="studio-library-new-input"
              value={props.newProjectName}
              onChange={(event) => props.onNewProjectNameChange(event.target.value)}
              placeholder="输入标题，Enter 新建"
              onKeyDown={(event) => {
                if (event.key === "Enter") props.onCreateProject();
              }}
            />
            <button className="studio-library-new-btn" onClick={props.onCreateProject}>
              新建
            </button>
          </div>
        </div>

        <div className="studio-library-rail__section studio-library-rail__section--grow">
          <div className="studio-library-rail__label-row">
            <p className="studio-library-rail__label">分类</p>
            <NewGroupComposer onCreateGroup={props.onCreateGroup} />
          </div>
          <GroupCollapseList
            groups={props.groups}
            projects={projects}
            onRenameGroup={props.onRenameGroup}
            onDeleteGroup={props.onDeleteGroup}
          />
        </div>
      </aside>

      <section className="studio-library-main">
        {filtered.length === 0 ? (
          <div className="studio-library-empty">
            <span className="studio-library-empty__icon">📄</span>
            <p className="studio-library-empty__title">还没有内容</p>
            <p className="studio-library-empty__desc">
              在左侧输入标题新建一条，或去「导入」模块添加内容
            </p>
          </div>
        ) : (
          <div className="studio-library-grid">
            {filtered.map((project) => (
              <ProjectCard
                key={project.id}
                project={project}
                snapshot={
                  project.id === props.selectedProjectId && selectedProjectSnapshot
                    ? selectedProjectSnapshot
                    : projectSnapshots[project.id] ?? {
                        summary: "",
                        thumbPath: "",
                        stage: props.projectStages?.[project.id] ?? "empty",
                        statusText: buildDraftStatus(project)
                      }
                }
                selected={project.id === props.selectedProjectId}
                groups={props.groups}
                onSelectProject={props.onSelectProject}
                onMoveToGroup={props.onMoveToGroup}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function NewGroupComposer(props: { onCreateGroup: (name: string) => void }) {
  const [isCreating, setIsCreating] = useState(false);
  const [name, setName] = useState("");

  function submit() {
    const nextName = name.trim();
    if (!nextName) return;
    props.onCreateGroup(nextName);
    setName("");
    setIsCreating(false);
  }

  return isCreating ? (
    <div className="studio-library-new-group">
      <input
        autoFocus
        className="studio-library-new-group__input"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") submit();
          if (event.key === "Escape") {
            setIsCreating(false);
            setName("");
          }
        }}
        placeholder="分类名"
      />
      <button className="studio-library-new-group__btn" onClick={submit}>
        ✓
      </button>
    </div>
  ) : (
    <button className="studio-library-add-group" onClick={() => setIsCreating(true)}>
      ＋
    </button>
  );
}

function GroupCollapseList(props: {
  groups: ProjectGroup[];
  projects: ProjectRecord[];
  onRenameGroup: (id: string, name: string) => void;
  onDeleteGroup: (id: string) => void;
}) {
  return (
    <div className="studio-library-group-list">
      {props.groups.map((group) => (
        <GroupRow
          key={group.id}
          group={group}
          count={props.projects.filter((p) => p.groupId === group.id).length}
          onRenameGroup={props.onRenameGroup}
          onDeleteGroup={props.onDeleteGroup}
        />
      ))}
      <div className="studio-library-group-row studio-library-group-row--static">
        <span className="studio-library-group-row__name">未分类</span>
        <span className="studio-library-group-row__count">
          {props.projects.filter((p) => !p.groupId).length}
        </span>
      </div>
    </div>
  );
}

function GroupRow(props: {
  group: ProjectGroup;
  count: number;
  onRenameGroup: (id: string, name: string) => void;
  onDeleteGroup: (id: string) => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftName, setDraftName] = useState(props.group.name);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    setDraftName(props.group.name);
  }, [props.group.id, props.group.name]);

  function submitRename() {
    const nextName = draftName.trim();
    if (!nextName) {
      setIsEditing(false);
      return;
    }
    props.onRenameGroup(props.group.id, nextName);
    setIsEditing(false);
  }

  return (
    <>
      <div className="studio-library-group-row">
        {isEditing ? (
          <input
            autoFocus
            className="studio-library-group-row__input"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitRename();
              if (event.key === "Escape") {
                setDraftName(props.group.name);
                setIsEditing(false);
              }
            }}
          />
        ) : (
          <span className="studio-library-group-row__name">{props.group.name}</span>
        )}
        <span className="studio-library-group-row__count">{props.count}</span>
        <div className="studio-library-group-row__actions">
          {isEditing ? (
            <button className="studio-library-group-row__btn" onClick={submitRename}>
              ✓
            </button>
          ) : (
            <button className="studio-library-group-row__btn" onClick={() => setIsEditing(true)}>
              ✎
            </button>
          )}
          <button className="studio-library-group-row__btn" onClick={() => setConfirmDeleteOpen(true)}>
            ×
          </button>
        </div>
      </div>
      <ConfirmDialog
        open={confirmDeleteOpen}
        title="删除分类"
        message="删除后，该分类内的项目会自动移到未分类。确认继续吗？"
        confirmLabel="删除分类"
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => {
          setConfirmDeleteOpen(false);
          props.onDeleteGroup(props.group.id);
        }}
      />
    </>
  );
}

function ProjectCard(props: {
  project: ProjectRecord;
  snapshot: ProjectPreviewSnapshot;
  selected: boolean;
  groups: ProjectGroup[];
  onSelectProject: (id: string) => void;
  onMoveToGroup: (projectId: string, groupId: string | null) => void;
}) {
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moveMenuOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (!dropdownRef.current?.contains(event.target as Node)) {
        setMoveMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [moveMenuOpen]);

  const showThumb = Boolean(props.snapshot.thumbPath);
  const showSummary = Boolean(props.snapshot.summary);

  return (
    <div
      className={
        "studio-library-card" +
        (props.selected ? " is-selected" : "")
      }
      onClick={() => props.onSelectProject(props.project.id)}
    >
      <div className="studio-library-card__thumb">
        {showThumb ? (
          <img src={toFileUrl(props.snapshot.thumbPath)} alt={props.project.name} />
        ) : showSummary ? (
          <div className="studio-library-card__thumb-text">
            <span className="studio-library-card__thumb-label">{props.snapshot.statusText}</span>
            <p>{props.snapshot.summary}</p>
          </div>
        ) : (
          <div className="studio-library-card__thumb-empty">
            <span className="studio-library-card__state-badge">{props.snapshot.statusText}</span>
          </div>
        )}
      </div>

      <div className="studio-library-card__body">
        <div className="studio-library-card__top">
          <span className="studio-library-card__name">{props.project.name}</span>
          <span className={`studio-library-card__status studio-library-card__status--${props.project.status}`}>
            {STATUS_LABELS[props.project.status] ?? props.project.status}
          </span>
        </div>

        <div className="studio-library-card__meta">
          <span>{props.snapshot.statusText}</span>
          <span className="studio-library-card__meta-sep">·</span>
          <span>{relativeTime(props.project.updatedAt)}</span>
        </div>

        {showSummary ? <p className="studio-library-card__summary">{props.snapshot.summary}</p> : null}

        <ResultStatusChips stage={props.snapshot.stage} />

        <div className="studio-library-card__actions" ref={dropdownRef}>
          <button
            className="studio-library-card__action"
            onClick={(event) => {
              event.stopPropagation();
              setMoveMenuOpen((current) => !current);
            }}
          >
            移动到…
          </button>
          {moveMenuOpen ? (
            <div className="studio-library-card__dropdown">
              {props.groups.map((group) => (
                <button
                  key={group.id}
                  className="studio-library-card__dropdown-option"
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onMoveToGroup(props.project.id, group.id);
                    setMoveMenuOpen(false);
                  }}
                >
                  {group.name}
                </button>
              ))}
              <button
                className="studio-library-card__dropdown-option"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onMoveToGroup(props.project.id, null);
                  setMoveMenuOpen(false);
                }}
              >
                未分类
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
