import { useState } from "react";
import type { BootstrapState } from "../../../shared/contracts.js";
import { toFileUrl } from "../../lib/helpers.js";
import { ComingSoonBadge } from "./shared/ComingSoonBadge.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

export function PublishModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  normalizedPreview: string;
  translationPreview: string;
  translationLanguage: string;
  visualImagePath: string;
  htmlExportPath: string;
  exportLanguage: string;
  onSelectProject: (id: string) => void;
  onExportLanguageChange: (value: string) => void;
  onExportHtml: () => void;
  onRevealPath: (path: string) => void;
  onCopyNormalized: () => void;
}) {
  const [toastMessage, setToastMessage] = useState("");

  function showToast(msg: string) {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(""), 2200);
  }

  async function handleCopy() {
    props.onCopyNormalized();
    showToast("已复制正文到剪贴板 ✓");
  }

  const hasProject = Boolean(props.selectedProjectId);
  const hasContent = Boolean(props.normalizedPreview.trim());
  const hasImage = Boolean(props.visualImagePath);
  const hasHtml = Boolean(props.htmlExportPath);

  return (
    <div className="publish-layout">
      {/* Toast */}
      {toastMessage && (
        <div className="toast-message">
          {toastMessage}
        </div>
      )}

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
            </div>
          </div>
        )}
      </div>

      <div className="publish-main">
        {/* 导出 / 本地操作 */}
        <div className="platform-section">
          <p className="section-label">导出 / 本地操作</p>
          <div className="form-stack">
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
            <button
              className="primary-button"
              disabled={!hasProject}
              onClick={props.onExportHtml}
            >
              导出网页结果
            </button>
            <div className="inline-actions">
              {hasHtml && (
                <button
                  className="ghost-button"
                  onClick={() => props.onRevealPath(props.htmlExportPath)}
                >
                  在 Finder 打开网页
                </button>
              )}
              {hasImage && (
                <button
                  className="ghost-button"
                  onClick={() => props.onRevealPath(props.visualImagePath)}
                >
                  在 Finder 打开图片
                </button>
              )}
              {hasContent && (
                <button className="ghost-button" onClick={() => void handleCopy()}>
                  复制正文
                </button>
              )}
            </div>
          </div>

          {hasHtml ? (
            <div className="publish-preview">
              <iframe
                title="html preview"
                src={toFileUrl(props.htmlExportPath)}
                className="html-frame"
              />
            </div>
          ) : (
            <div className="empty-state">
              <span className="empty-icon">🌐</span>
              <p className="empty-title">还没有网页结果</p>
              <p className="empty-desc">选好内容，点「导出网页结果」生成。</p>
            </div>
          )}
        </div>

        {/* 发布到平台 */}
        <div className="platform-section">
          <p className="section-label">发布到平台</p>
          <p className="muted" style={{ fontSize: "12px", margin: "0 0 10px" }}>
            平台发布功能将在 V2 版本上线，当前可通过上方「导出」获取文件手动发布。
          </p>
          <div className="platform-buttons">
            <button className="platform-btn coming" disabled>
              发布到 X <ComingSoonBadge />
            </button>
            <button className="platform-btn coming" disabled>
              发布到微信公众号 <ComingSoonBadge />
            </button>
            <button className="platform-btn coming" disabled>
              发布到微博 <ComingSoonBadge />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
