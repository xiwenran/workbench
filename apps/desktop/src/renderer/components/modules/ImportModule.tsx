import type { NextStepModule } from "../../../shared/project-stage.js";

type ImportMode = "text" | "markdown" | "url" | "youtube" | "x";

const METHODS: { id: ImportMode; label: string; icon: string }[] = [
  { id: "text", label: "粘贴文字", icon: "📝" },
  { id: "markdown", label: "本地文件", icon: "📂" },
  { id: "url", label: "网页链接", icon: "🔗" },
  { id: "youtube", label: "YouTube", icon: "🎬" },
  { id: "x", label: "X", icon: "𝕏" },
];

function isYoutubeUrl(url: string) {
  return /youtube\.com\/watch|youtu\.be\/|youtube\.com\/shorts/.test(url);
}

function isXPostUrl(url: string) {
  return /^https?:\/\/(www\.)?(twitter|x)\.com\/.+\/status\/\d+/.test(url.trim());
}

export function ImportModule(props: {
  selectedProjectId: string;
  sourceMode: ImportMode;
  sourceText: string;
  sourceUrl: string;
  pickedFilePath: string;
  onSourceModeChange: (mode: ImportMode) => void;
  onSourceTextChange: (value: string) => void;
  onSourceUrlChange: (value: string) => void;
  onPickMarkdown: () => void;
  onPickMarkdownAndIngest: () => void;
  onIngestSource: () => void;
  onIngestYoutube: (url: string) => void;
  onIngestX: (url: string) => void;
  onGotoModule?: (module: NextStepModule) => void;
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const charCount = props.sourceText.replace(/\s/g, "").length;

  const mode = props.sourceMode;

  // 根据 mode 动态主按钮
  let primaryLabel = "开始整理内容";
  let primaryDisabled = !hasProject;
  let primaryOnClick: () => void = props.onIngestSource;

  if (mode === "text") {
    primaryLabel = "开始整理内容";
    primaryDisabled = !hasProject || !props.sourceText.trim();
    primaryOnClick = props.onIngestSource;
  } else if (mode === "markdown") {
    primaryLabel = "选择并立即导入";
    primaryDisabled = !hasProject;
    primaryOnClick = props.onPickMarkdownAndIngest;
  } else if (mode === "url") {
    primaryLabel = "抓取并整理";
    primaryDisabled = !hasProject || !props.sourceUrl.trim() || !props.sourceUrl.startsWith("http");
    primaryOnClick = props.onIngestSource;
  } else if (mode === "youtube") {
    primaryLabel = "提取字幕并整理";
    primaryDisabled =
      !hasProject || !props.sourceUrl.trim() || !isYoutubeUrl(props.sourceUrl);
    primaryOnClick = () => props.onIngestYoutube(props.sourceUrl);
  } else if (mode === "x") {
    primaryLabel = "提取帖子并整理";
    primaryDisabled = !hasProject || !props.sourceUrl.trim() || !isXPostUrl(props.sourceUrl);
    primaryOnClick = () => props.onIngestX(props.sourceUrl);
  }

  return (
    <div className="studio-import-shell">
      <div className="studio-import-header">
        <h2 className="module-title">导入</h2>
        <p className="module-subtitle">选择一种方式将内容导入工作台</p>
      </div>

      {/* 顶部项目上下文提示 */}
      {!hasProject && (
        <div className="studio-import-context">
          <span className="studio-import-context__icon">ℹ️</span>
          <span>请先在「内容库」新建或选择一条内容，再回到这里导入。</span>
        </div>
      )}

      {/* 导入方式切换 tabs */}
      <div className="studio-import-tabs" role="tablist">
        {METHODS.map((method) => (
          <button
            key={method.id}
            type="button"
            role="tab"
            aria-selected={mode === method.id}
            className={`studio-import-tab ${mode === method.id ? "is-active" : ""}`}
            onClick={() => props.onSourceModeChange(method.id)}
          >
            <span className="studio-import-tab__icon">{method.icon}</span>
            <span className="studio-import-tab__label">{method.label}</span>
          </button>
        ))}
      </div>

      {/* 操作区 */}
      <div className="studio-import-panel">
        {mode === "text" && (
          <div className="studio-import-field">
            <div className="studio-import-field__head">
              <span className="studio-import-field__label">粘贴内容</span>
              {charCount > 0 && (
                <span className="studio-import-field__count">{charCount} 字</span>
              )}
            </div>
            <textarea
              className="studio-import-textarea"
              rows={12}
              value={props.sourceText}
              onChange={(event) => props.onSourceTextChange(event.target.value)}
              maxLength={50000}
              placeholder="在这里粘贴文章、提纲或文稿内容…"
            />
          </div>
        )}

        {mode === "markdown" && (
          <div className="studio-import-field">
            <div className="studio-import-field__head">
              <span className="studio-import-field__label">本地文件</span>
            </div>
            <div className="studio-import-file-pick">
              <button
                type="button"
                className="studio-btn-outline"
                onClick={props.onPickMarkdown}
              >
                选择文件
              </button>
              <span className="studio-import-file-pick__path">
                {props.pickedFilePath || "还没有选择文件"}
              </span>
            </div>
            {props.sourceText && (
              <div className="studio-import-preview">
                <div className="studio-import-field__head">
                  <span className="studio-import-field__label">文件预览</span>
                  <span className="studio-import-field__count">{charCount} 字</span>
                </div>
                <pre className="studio-import-preview__body">
                  {props.sourceText.slice(0, 600)}
                  {props.sourceText.length > 600 ? "…" : ""}
                </pre>
              </div>
            )}
          </div>
        )}

        {mode === "url" && (
          <div className="studio-import-field">
            <div className="studio-import-field__head">
              <span className="studio-import-field__label">网页链接</span>
            </div>
            <input
              className="studio-import-input"
              value={props.sourceUrl}
              onChange={(event) => props.onSourceUrlChange(event.target.value)}
              placeholder="https://example.com/post"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !primaryDisabled) primaryOnClick();
              }}
            />
            {props.sourceUrl.trim() && !props.sourceUrl.startsWith("http") && (
              <p className="studio-import-hint is-warn">链接需要以 https:// 开头</p>
            )}
            <p className="studio-import-hint">
              会抓取网页正文并自动整理为可用文稿。
            </p>
          </div>
        )}

        {mode === "youtube" && (
          <div className="studio-import-field">
            <div className="studio-import-field__head">
              <span className="studio-import-field__label">YouTube 视频链接</span>
            </div>
            <input
              className="studio-import-input"
              value={props.sourceUrl}
              onChange={(event) => props.onSourceUrlChange(event.target.value)}
              placeholder="https://www.youtube.com/watch?v=..."
              onKeyDown={(event) => {
                if (event.key === "Enter" && !primaryDisabled) primaryOnClick();
              }}
            />
            {props.sourceUrl.trim() && !isYoutubeUrl(props.sourceUrl) && (
              <p className="studio-import-hint is-warn">请输入有效的 YouTube 视频链接</p>
            )}
            <p className="studio-import-hint">
              会抓取视频字幕作为正文，优先中文或英文字幕。
            </p>
          </div>
        )}

        {mode === "x" && (
          <div className="studio-import-field">
            <div className="studio-import-field__head">
              <span className="studio-import-field__label">X 帖子链接</span>
            </div>
            <input
              className="studio-import-input"
              value={props.sourceUrl}
              onChange={(event) => props.onSourceUrlChange(event.target.value)}
              placeholder="https://x.com/用户名/帖子编号"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !primaryDisabled) primaryOnClick();
              }}
            />
            {props.sourceUrl.trim() && !isXPostUrl(props.sourceUrl) && (
              <p className="studio-import-hint is-warn">
                请粘贴单条公开帖子的完整链接
              </p>
            )}
            <p className="studio-import-hint">
              会抓取单条公开帖子正文，不支持私密账号内容。
            </p>
          </div>
        )}
      </div>

      {/* 主按钮区 */}
      <div className="studio-import-footer">
        <button
          type="button"
          className="studio-btn-primary-lg"
          disabled={primaryDisabled}
          onClick={primaryOnClick}
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  );
}
