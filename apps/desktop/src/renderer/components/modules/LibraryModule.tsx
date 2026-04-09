import type { ProjectRecord } from "../../../../../../packages/core/src/types.js";
import type { BootstrapState } from "../../../shared/contracts.js";
import { toFileUrl } from "../../lib/helpers.js";

export function LibraryModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  search: string;
  newProjectName: string;
  newProjectLanguage: string;
  normalizedPreview: string;
  visualImagePath: string;
  htmlExportPath: string;
  onSearchChange: (value: string) => void;
  onNewProjectNameChange: (value: string) => void;
  onNewProjectLanguageChange: (value: string) => void;
  onCreateProject: () => void;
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
        (p) =>
          p.name.toLowerCase().includes(query) ||
          p.primaryLanguage.toLowerCase().includes(query)
      )
    : projects;

  return (
    <div className="library-layout">
      {/* 左侧内容列表 */}
      <div className="content-list-panel">
        <div className="module-toolbar">
          <input
            className="search-input"
            value={props.search}
            onChange={(event) => props.onSearchChange(event.target.value)}
            placeholder="搜索内容…"
          />
        </div>

        {filtered.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon">📄</span>
            <p className="empty-title">还没有内容</p>
            <p className="empty-desc">去「导入」模块添加第一条内容</p>
          </div>
        ) : (
          <div className="content-rows">
            {filtered.map((project) => (
              <button
                key={project.id}
                className={`content-row ${project.id === props.selectedProjectId ? "active" : ""}`}
                onClick={() => props.onSelectProject(project.id)}
              >
                <span className="content-row-name">{project.name}</span>
                <span className="content-row-meta">{project.primaryLanguage}</span>
              </button>
            ))}
          </div>
        )}

        <div className="library-new-section">
          <p className="section-label">新建内容</p>
          <div className="form-stack">
            <label className="field-label">
              标题
              <input
                value={props.newProjectName}
                onChange={(event) => props.onNewProjectNameChange(event.target.value)}
                placeholder="新内容项目"
              />
            </label>
            <label className="field-label">
              语言
              <input
                value={props.newProjectLanguage}
                onChange={(event) => props.onNewProjectLanguageChange(event.target.value)}
                placeholder="zh-CN"
              />
            </label>
            <button className="primary-button" onClick={props.onCreateProject}>
              新建
            </button>
          </div>
        </div>
      </div>

      {/* 右侧产物总览 */}
      <div className="content-artifacts">
        {props.selectedProjectId ? (
          <ContentArtifactSummary
            project={projects.find((p) => p.id === props.selectedProjectId) ?? null}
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
          <div className="empty-state centered">
            <span className="empty-icon">👈</span>
            <p className="empty-title">选择一条内容</p>
            <p className="empty-desc">从左侧列表选择后，这里显示该内容的所有产物。</p>
          </div>
        )}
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

  return (
    <div className="artifact-summary">
      {/* 标题行 */}
      <div className="artifact-summary-header">
        <h3 className="artifact-summary-title">{props.project.name}</h3>
        <button
          className="icon-button"
          onClick={() => props.onReveal(props.project!.path)}
          title="在 Finder 中打开"
        >
          ↗
        </button>
      </div>
      <p className="artifact-summary-meta">
        语言：{props.project.primaryLanguage}
        <span className={`status-badge ${props.project.status}`}>{props.project.status}</span>
      </p>

      {/* 流程进度条 */}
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

      {/* 产物卡片 */}
      <div className="artifact-cards-grid">
        {/* 正文卡片 */}
        <div className={`artifact-preview-card ${hasContent ? "has-content" : ""}`}>
          <div className="artifact-preview-header">
            <span className="artifact-preview-icon">📝</span>
            <span className="artifact-preview-label">整理好的正文</span>
            {hasContent ? <span className="artifact-dot done" /> : <span className="artifact-dot" />}
          </div>
          {hasContent ? (
            <pre className="artifact-text-preview">{props.normalizedPreview.slice(0, 200)}{props.normalizedPreview.length > 200 ? "…" : ""}</pre>
          ) : (
            <p className="artifact-empty-hint">还没有正文，去整理吧</p>
          )}
          <button className="artifact-action-btn" onClick={props.onGoNormalize}>
            {hasContent ? "查看整理" : "去整理"}
          </button>
        </div>

        {/* 图片卡片 */}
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

        {/* 网页卡片 */}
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
