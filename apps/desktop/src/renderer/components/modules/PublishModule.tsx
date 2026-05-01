import type { BootstrapState } from "../../../shared/contracts.js";
import { toFileUrl } from "../../lib/helpers.js";
import { formatLanguageLabel } from "../../lib/studio-copy.js";

export function PublishModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  normalizedPreview: string;
  translationPreview: string;
  translationLanguage: string;
  visualImagePath: string;
  htmlExportPath: string;
  exportLanguage: string;
  autoPublish: boolean;
  onSelectProject: (id: string) => void;
  onExportLanguageChange: (value: string) => void;
  onExportHtml: () => void;
  onRevealPath: (path: string) => void;
  onCopyNormalized: () => void;
  onShowToast: (msg: string) => void;
  onPublishTo: (platform: "x" | "wechat" | "weibo") => void;
  onAutoPublishChange: (enabled: boolean) => void;
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const hasContent = Boolean(props.normalizedPreview.trim());
  const hasImage = Boolean(props.visualImagePath);
  const hasHtml = Boolean(props.htmlExportPath);
  const hasTranslation = Boolean(props.translationPreview);

  const project = props.bootstrap?.projects?.find((p) => p.id === props.selectedProjectId);
  const projectName = project?.name || "未选择内容";

  const STATUS_ITEMS = [
    { label: "正文", done: hasContent },
    { label: "翻译", done: hasTranslation },
    { label: "图片", done: hasImage },
    { label: "网页", done: hasHtml },
  ];

  function handleCopy() {
    props.onCopyNormalized();
    props.onShowToast("已复制正文到剪贴板");
  }

  function handleCopyPath() {
    if (!props.htmlExportPath) return;
    navigator.clipboard?.writeText(props.htmlExportPath).catch(() => {});
    props.onShowToast("已复制网页路径");
  }

  return (
    <div className="studio-publish-shell">
      {/* ── 顶部项目上下文卡 ── */}
      <div className="studio-publish-header">
        <div className="studio-publish-header__main">
          <p className="studio-publish-header__eyebrow">发布</p>
          <h2 className="studio-publish-header__title">{projectName}</h2>
          <div className="studio-publish-chips">
            {STATUS_ITEMS.map((s) => (
              <span
                key={s.label}
                className={`studio-publish-chip${s.done ? " is-done" : ""}`}
              >
                <span className="studio-publish-chip__dot" />
                {s.label}
              </span>
            ))}
          </div>
        </div>
        <div className="studio-publish-header__aside">
          <label className="studio-publish-lang">
            <span className="studio-publish-lang__label">导出语言</span>
            <select
              className="studio-publish-lang__select"
              value={props.exportLanguage}
              onChange={(e) => props.onExportLanguageChange(e.target.value)}
            >
              <option value="source">当前正文</option>
              {props.translationLanguage && (
                <option value={props.translationLanguage}>
                  {formatLanguageLabel(props.translationLanguage)}版本
                </option>
              )}
            </select>
          </label>
        </div>
      </div>

      {/* ── 动作卡片网格 ── */}
      <div className="studio-publish-grid">
        {/* 导出网页 — 主 CTA 大卡 */}
        <section className="studio-publish-card studio-publish-card--primary">
          <div className="studio-publish-card__head">
            <span className="studio-publish-card__icon">🌐</span>
            <div className="studio-publish-card__meta">
              <h3 className="studio-publish-card__title">导出网页结果</h3>
              <p className="studio-publish-card__desc">
                把整理好的正文与图片打包为本地网页，随时可预览或分享。
              </p>
            </div>
          </div>
          <div className="studio-publish-card__actions">
            <button
              type="button"
              className="studio-btn-primary-lg"
              disabled={!hasProject || !hasContent}
              onClick={props.onExportHtml}
            >
              {hasHtml ? "重新导出网页" : "导出网页"}
            </button>
            {hasHtml && (
              <>
                <button
                  type="button"
                  className="studio-btn-outline"
                  onClick={() => props.onRevealPath(props.htmlExportPath)}
                >
                  在访达中打开
                </button>
                <button
                  type="button"
                  className="studio-btn-outline"
                  onClick={handleCopyPath}
                >
                  复制路径
                </button>
              </>
            )}
          </div>
          {!hasContent && hasProject && (
              <p className="studio-publish-card__hint">先到「整理」生成正文，再回来导出。</p>
          )}
        </section>

        {/* 复制正文 */}
        <section className="studio-publish-card">
          <div className="studio-publish-card__head">
            <span className="studio-publish-card__icon">📋</span>
            <div className="studio-publish-card__meta">
              <h3 className="studio-publish-card__title">复制正文</h3>
              <p className="studio-publish-card__desc">
                一键复制整理后的纯文本，粘贴到任何编辑器。
              </p>
            </div>
          </div>
          <div className="studio-publish-card__actions">
            <button
              type="button"
              className="studio-btn-outline"
              disabled={!hasContent}
              onClick={handleCopy}
            >
              复制到剪贴板
            </button>
          </div>
          {!hasContent && (
            <p className="studio-publish-card__hint">需要先整理好正文内容。</p>
          )}
        </section>

        {/* 发布到 X */}
        <section className="studio-publish-card">
          <div className="studio-publish-card__head">
            <span className="studio-publish-card__icon">𝕏</span>
            <div className="studio-publish-card__meta">
              <h3 className="studio-publish-card__title">发布到 X</h3>
              <p className="studio-publish-card__desc">
                复制正文并打开 X 发布窗口，粘贴即可发送。
              </p>
            </div>
          </div>
          <div className="studio-publish-card__actions">
            <button
              type="button"
              className="studio-btn-outline"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("x")}
            >
              打开 X
            </button>
          </div>
          {!hasContent && (
            <p className="studio-publish-card__hint">需要先整理好正文内容。</p>
          )}
        </section>

        {/* 发布到微信公众号 */}
        <section className="studio-publish-card">
          <div className="studio-publish-card__head">
            <span className="studio-publish-card__icon">📗</span>
            <div className="studio-publish-card__meta">
              <h3 className="studio-publish-card__title">发布到微信公众号</h3>
              <p className="studio-publish-card__desc">
                复制正文并打开公众号后台编辑器。
              </p>
            </div>
          </div>
          <div className="studio-publish-card__actions">
            <button
              type="button"
              className="studio-btn-outline"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("wechat")}
            >
              打开公众号后台
            </button>
          </div>
          {!hasContent && (
            <p className="studio-publish-card__hint">需要先整理好正文内容。</p>
          )}
        </section>

        {/* 发布到微博 */}
        <section className="studio-publish-card">
          <div className="studio-publish-card__head">
            <span className="studio-publish-card__icon">📣</span>
            <div className="studio-publish-card__meta">
              <h3 className="studio-publish-card__title">发布到微博</h3>
              <p className="studio-publish-card__desc">
                复制正文并打开微博发帖页。
              </p>
            </div>
          </div>
          <div className="studio-publish-card__actions">
            <button
              type="button"
              className="studio-btn-outline"
              disabled={!hasContent}
              onClick={() => props.onPublishTo("weibo")}
            >
              打开微博
            </button>
          </div>
          {!hasContent && (
            <p className="studio-publish-card__hint">需要先整理好正文内容。</p>
          )}
        </section>
      </div>

      {/* ── 结果预览区 ── */}
      <div className="studio-publish-previews">
        <section className="studio-publish-preview">
          <div className="studio-publish-preview__head">
            <span className="studio-publish-preview__title">网页结果</span>
            {hasHtml && (
                <span className="studio-publish-preview__tag">
                {props.exportLanguage === "source"
                  ? "当前正文"
                  : `${formatLanguageLabel(props.translationLanguage)}版本`}
              </span>
            )}
          </div>
          {hasHtml ? (
            <div className="studio-publish-preview__body">
              <p className="studio-publish-preview__path" title={props.htmlExportPath}>
                {props.htmlExportPath}
              </p>
              <div className="studio-publish-preview__frame">
                <iframe
                  title="网页预览"
                  src={toFileUrl(props.htmlExportPath)}
                  className="studio-publish-preview__iframe"
                />
              </div>
            </div>
          ) : (
            <div className="studio-publish-preview__empty">
              <span className="studio-publish-preview__empty-icon">🌐</span>
              <p>还没有网页结果</p>
              <p className="studio-publish-preview__empty-hint">
                点击上方「导出网页」生成，这里会显示预览。
              </p>
            </div>
          )}
        </section>

        <section className="studio-publish-preview">
          <div className="studio-publish-preview__head">
            <span className="studio-publish-preview__title">封面图</span>
            {hasImage && (
              <button
                type="button"
                className="studio-publish-preview__link"
                onClick={() => props.onRevealPath(props.visualImagePath)}
              >
                在访达中打开
              </button>
            )}
          </div>
          {hasImage ? (
            <div className="studio-publish-preview__body">
              <div className="studio-publish-preview__image">
                <img src={toFileUrl(props.visualImagePath)} alt="封面图" />
              </div>
            </div>
          ) : (
            <div className="studio-publish-preview__empty">
              <span className="studio-publish-preview__empty-icon">🎨</span>
              <p>还没有生成图片</p>
              <p className="studio-publish-preview__empty-hint">
                先到「生成图片」产出封面图，这里会展示缩略。
              </p>
            </div>
          )}
        </section>
      </div>

      {/* ── 底部辅助工具条（自动填写开关，作为实验性能力收纳） ── */}
      <div className="studio-publish-footer">
        <label className="studio-publish-auto">
          <input
            type="checkbox"
            checked={props.autoPublish}
            onChange={(e) => props.onAutoPublishChange(e.target.checked)}
          />
          <span className="studio-publish-auto__label">实验性自动填写</span>
          {props.autoPublish && (
            <span className="studio-publish-auto__badge">浏览器连接</span>
          )}
        </label>
        <p className="studio-publish-footer__hint">
          {props.autoPublish
            ? "将尝试自动填充浏览器，填写后仍需手动点击发布。需提前登录对应平台。"
            : "默认复制正文并打开平台编辑器，手动粘贴后发送。"}
        </p>
      </div>
    </div>
  );
}
