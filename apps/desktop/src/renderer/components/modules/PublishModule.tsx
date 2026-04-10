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
  onSelectProject: (id: string) => void;
  onExportLanguageChange: (value: string) => void;
  onExportHtml: () => void;
  onExportPptx: () => void;
  onRevealPath: (path: string) => void;
  onCopyNormalized: () => void;
  onShowToast: (msg: string) => void;
  onPublishTo: (platform: "x" | "wechat" | "weibo") => void;
}) {
  async function handleCopy() {
    props.onCopyNormalized();
    props.onShowToast("已复制正文到剪贴板 ✓");
  }

  const hasProject = Boolean(props.selectedProjectId);
  const hasContent = Boolean(props.normalizedPreview.trim());
  const hasImage = Boolean(props.visualImagePath);
  const hasHtml = Boolean(props.htmlExportPath);
  const hasPptx = Boolean(props.pptxExportPath);

  return (
    <div className="publish-layout">
      <div className="publish-sidebar">
        <ContentSourcePicker
          bootstrap={props.bootstrap}
          selectedProjectId={props.selectedProjectId}
          onSelectProject={props.onSelectProject}
        />

        {props.selectedProjectId && (
          <div className="publish-artifact-list">
            <p className="section-label">产物状态</p>
            <div className="publish-checklist">
              <div className={`publish-check-item ${hasContent ? "done" : ""}`}>
                <span className="publish-check-dot">{hasContent ? "✓" : "○"}</span>
                整理好的正文
              </div>
              <div className={`publish-check-item ${props.translationPreview ? "done" : ""}`}>
                <span className="publish-check-dot">{props.translationPreview ? "✓" : "○"}</span>
                翻译版本
              </div>
              <div className={`publish-check-item ${hasImage ? "done" : ""}`}>
                <span className="publish-check-dot">{hasImage ? "✓" : "○"}</span>
                生成图片
              </div>
              <div className={`publish-check-item ${hasHtml ? "done" : ""}`}>
                <span className="publish-check-dot">{hasHtml ? "✓" : "○"}</span>
                网页结果
              </div>
              <div className={`publish-check-item ${hasPptx ? "done" : ""}`}>
                <span className="publish-check-dot">{hasPptx ? "✓" : "○"}</span>
                幻灯片
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="publish-main">
        {/* 导出语言选择 */}
        <div className="platform-section">
          <label className="field-label">
            导出语言版本
            <select
              value={props.exportLanguage}
              onChange={(event) => props.onExportLanguageChange(event.target.value)}
            >
              <option value="source">当前正文</option>
              {props.translationLanguage && (
                <option value={props.translationLanguage}>
                  {props.translationLanguage} 版本
                </option>
              )}
            </select>
          </label>
        </div>

        {/* 导出操作区 */}
        <div className="platform-section">
          <p className="section-label">导出到本地</p>
          <div className="publish-export-grid">
            {/* 网页结果 */}
            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">🌐</span>
                <span className="publish-export-label">网页结果</span>
                {hasHtml && <span className="publish-export-done">已导出</span>}
              </div>
              <button
                className="primary-button"
                disabled={!hasProject}
                onClick={props.onExportHtml}
              >
                {hasHtml ? "重新导出" : "导出网页"}
              </button>
              {hasHtml && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.htmlExportPath)}>
                  在 Finder 打开
                </button>
              )}
            </div>

            {/* 幻灯片 */}
            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">📑</span>
                <span className="publish-export-label">幻灯片 PPT</span>
                {hasPptx && <span className="publish-export-done">已导出</span>}
              </div>
              <button
                className="primary-button"
                disabled={!hasProject || !hasContent}
                onClick={props.onExportPptx}
              >
                {hasPptx ? "重新导出" : "导出 PPT"}
              </button>
              {hasPptx && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.pptxExportPath)}>
                  在 Finder 打开
                </button>
              )}
              {!hasContent && <p className="settings-hint">需要先整理正文</p>}
            </div>

            {/* 复制正文 */}
            <div className="publish-export-card">
              <div className="publish-export-card-top">
                <span className="publish-export-icon">📋</span>
                <span className="publish-export-label">复制正文</span>
              </div>
              <button
                className="ghost-button"
                disabled={!hasContent}
                onClick={() => void handleCopy()}
              >
                复制到剪贴板
              </button>
              {hasImage && (
                <button className="ghost-button small" onClick={() => props.onRevealPath(props.visualImagePath)}>
                  打开图片文件
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 网页预览 */}
        {hasHtml && (
          <div className="platform-section">
            <p className="section-label">网页预览</p>
            <div className="publish-preview">
              <iframe
                title="html preview"
                src={toFileUrl(props.htmlExportPath)}
                className="html-frame"
              />
            </div>
          </div>
        )}

        {/* 发布到平台 */}
        <div className="platform-section">
          <p className="section-label">发布到平台</p>
          <p className="muted" style={{ fontSize: "12px", margin: "0 0 10px" }}>
            一键复制内容并打开平台编辑器，粘贴即可发布。
          </p>
          <div className="platform-buttons">
            <button
              className="platform-btn"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("x")}
            >
              𝕏 发布到 X
            </button>
            <button
              className="platform-btn"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("wechat")}
            >
              📗 发布到微信公众号
            </button>
            <button
              className="platform-btn"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("weibo")}
            >
              📣 发布到微博
            </button>
          </div>
          {!hasContent && (
            <p className="settings-hint">需要先整理好正文内容。</p>
          )}
        </div>
      </div>
    </div>
  );
}
