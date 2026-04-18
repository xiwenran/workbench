import type { BootstrapState } from "../../../shared/contracts.js";
import { toFileUrl } from "../../lib/helpers.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

export function PublishModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  normalizedPreview: string;
  translationPreview: string;
  translationLanguage: string;
  visualImagePath: string;
  htmlExportPath: string;
  pptxExportPath: string;
  exportLanguage: string;
  autoPublish: boolean;
  onSelectProject: (id: string) => void;
  onExportLanguageChange: (value: string) => void;
  onExportHtml: () => void;
  onExportPptx: () => void;
  onRevealPath: (path: string) => void;
  onCopyNormalized: () => void;
  onShowToast: (msg: string) => void;
  onPublishTo: (platform: "x" | "wechat" | "weibo") => void;
  onAutoPublishChange: (enabled: boolean) => void;
}) {
  function handleCopy() {
    props.onCopyNormalized();
    props.onShowToast("已复制正文到剪贴板 ✓");
  }

  const hasProject = Boolean(props.selectedProjectId);
  const hasContent = Boolean(props.normalizedPreview.trim());
  const hasImage = Boolean(props.visualImagePath);
  const hasHtml = Boolean(props.htmlExportPath);
  const hasPptx = Boolean(props.pptxExportPath);

  const STATUS_ITEMS = [
    { label: "正文", done: hasContent },
    { label: "翻译", done: Boolean(props.translationPreview) },
    { label: "图片", done: hasImage },
    { label: "网页", done: hasHtml },
    { label: "幻灯片", done: hasPptx },
  ];

  return (
    <div className="publish-root">
      {/* ── 顶部信息栏 ── */}
      <div className="publish-topbar">
        <div className="publish-topbar-left">
          <ContentSourcePicker
            bootstrap={props.bootstrap}
            selectedProjectId={props.selectedProjectId}
            onSelectProject={props.onSelectProject}
          />
        </div>

        <div className="publish-topbar-center">
          <label className="publish-lang-label">
            <span>导出版本</span>
            <select
              value={props.exportLanguage}
              onChange={(e) => props.onExportLanguageChange(e.target.value)}
            >
              <option value="source">当前正文</option>
              {props.translationLanguage && (
                <option value={props.translationLanguage}>
                  {props.translationLanguage} 翻译版
                </option>
              )}
            </select>
          </label>
        </div>

        {hasProject && (
          <div className="publish-topbar-status">
            {STATUS_ITEMS.map((s) => (
              <span key={s.label} className={`publish-status-chip ${s.done ? "done" : ""}`}>
                {s.done ? "✓" : "○"} {s.label}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ── 内容区 ── */}
      <div className="publish-content">
        {/* 导出到本地 */}
        <section className="publish-section">
          <p className="section-label">导出到本地</p>
          <div className="publish-export-grid">
            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">🌐</span>
                <span className="publish-export-label">网页结果</span>
                {hasHtml && <span className="publish-export-done">已导出</span>}
              </div>
              <button className="primary-button" disabled={!hasProject} onClick={props.onExportHtml}>
                {hasHtml ? "重新导出" : "导出网页"}
              </button>
              {hasHtml && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.htmlExportPath)}>
                  在 Finder 打开
                </button>
              )}
            </div>

            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">📑</span>
                <span className="publish-export-label">幻灯片 PPT</span>
                {hasPptx && <span className="publish-export-done">已导出</span>}
              </div>
              <button className="primary-button" disabled={!hasProject || !hasContent} onClick={props.onExportPptx}>
                {hasPptx ? "重新导出" : "导出 PPT"}
              </button>
              {hasPptx && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.pptxExportPath)}>
                  在 Finder 打开
                </button>
              )}
              {!hasContent && <p className="settings-hint">需要先整理正文</p>}
            </div>

            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">📋</span>
                <span className="publish-export-label">复制正文</span>
              </div>
              <button className="ghost-button" disabled={!hasContent} onClick={handleCopy}>
                复制到剪贴板
              </button>
              {hasImage && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.visualImagePath)}>
                  打开图片文件
                </button>
              )}
            </div>
          </div>
        </section>

        {/* 发布到平台 */}
        <section className="publish-section">
          <div className="publish-section-header">
            <p className="section-label" style={{ margin: 0 }}>发布到平台</p>
            <label className="publish-auto-toggle">
              <input
                type="checkbox"
                checked={props.autoPublish}
                onChange={(e) => props.onAutoPublishChange(e.target.checked)}
              />
              <span className="publish-auto-label">实验性自动填写</span>
              {props.autoPublish && (
                <span className="publish-auto-badge">Chrome CDP</span>
              )}
            </label>
          </div>
          <p className="muted" style={{ fontSize: "12px", marginTop: 6, marginBottom: 12 }}>
            {props.autoPublish
              ? "将用 Chrome 自动填写内容，填写后需手动点击发布。需提前在 Chrome 登录对应平台。"
              : "一键复制内容并打开平台编辑器，粘贴即可发布。"}
          </p>
          <div className="platform-buttons">
            <button className="platform-btn" disabled={!hasContent} onClick={() => props.onPublishTo("x")}>
              𝕏 发布到 X
            </button>
            <button className="platform-btn" disabled={!hasContent} onClick={() => props.onPublishTo("wechat")}>
              📗 发布到微信公众号
            </button>
            <button className="platform-btn" disabled={!hasContent} onClick={() => props.onPublishTo("weibo")}>
              📣 发布到微博
            </button>
          </div>
          {!hasContent && <p className="settings-hint">需要先整理好正文内容。</p>}
        </section>

        {/* 网页预览 */}
        {hasHtml && (
          <section className="publish-section">
            <p className="section-label">网页预览</p>
            <div className="publish-preview">
              <iframe title="html preview" src={toFileUrl(props.htmlExportPath)} className="html-frame" />
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
