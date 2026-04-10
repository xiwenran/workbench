import { ComingSoonBadge } from "./shared/ComingSoonBadge.js";

type ImportMode = "text" | "markdown" | "url" | "youtube" | "x";

const METHODS = [
  { id: "text" as const, label: "粘贴文字", icon: "📝", desc: "直接粘贴文章内容", available: true },
  { id: "markdown" as const, label: "本地文件", icon: "📂", desc: "从本地选择 Markdown 文件", available: true },
  { id: "url" as const, label: "网页链接", icon: "🔗", desc: "输入网址自动抓取正文", available: true },
  { id: "youtube" as const, label: "YouTube", icon: "🎬", desc: "提取视频字幕内容", available: true },
  { id: "x" as const, label: "X 帖子", icon: "𝕏", desc: "转换 X 帖子为正文", available: true },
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
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const charCount = props.sourceText.replace(/\s/g, "").length;
  const noProjectHint = !hasProject ? (
    <p className="settings-hint">请先在「内容库」新建一条内容，再回来导入。</p>
  ) : null;

  return (
    <div className="import-layout">
      <div className="import-header">
        <h2 className="module-title">导入</h2>
        <p className="module-subtitle">选择一种方式将内容导入工作台</p>
      </div>

      {/* 方式选择卡片行 */}
      <div className="skill-row">
        {METHODS.map((method) => (
          <button
            key={method.id}
            className={[
              "skill-card",
              method.available && props.sourceMode === method.id ? "active" : "",
              !method.available ? "coming" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            onClick={() => {
              if (method.available) props.onSourceModeChange(method.id as ImportMode);
            }}
            disabled={!method.available}
            title={method.desc}
          >
            <span className="skill-icon">{method.icon}</span>
            <span className="skill-name">{method.label}</span>
            {!method.available && <ComingSoonBadge />}
          </button>
        ))}
      </div>

      {/* 操作面板 */}
      <div className="skill-panel">
        {props.sourceMode === "x" ? (
          <div className="form-stack">
            <label className="field-label">
              X 帖子链接
              <input
                value={props.sourceUrl}
                onChange={(event) => props.onSourceUrlChange(event.target.value)}
                placeholder="https://x.com/user/status/..."
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hasProject && props.sourceUrl.trim()) {
                    props.onIngestX(props.sourceUrl);
                  }
                }}
              />
            </label>
            {props.sourceUrl.trim() && !isXPostUrl(props.sourceUrl) && (
              <p className="settings-hint warn">请粘贴完整的 X 帖子链接（包含 /status/）</p>
            )}
            <p className="muted" style={{ fontSize: "12px" }}>
              通过公开 API 提取帖子正文，无需登录。仅支持单条公开帖子，不支持私密账号内容。
            </p>
            <button
              className="primary-button"
              disabled={!hasProject || !props.sourceUrl.trim() || !isXPostUrl(props.sourceUrl)}
              onClick={() => props.onIngestX(props.sourceUrl)}
            >
              提取帖子并整理
            </button>
            {noProjectHint}
          </div>
        ) : props.sourceMode === "youtube" ? (
          <div className="form-stack">
            <label className="field-label">
              YouTube 视频链接
              <input
                value={props.sourceUrl}
                onChange={(event) => props.onSourceUrlChange(event.target.value)}
                placeholder="https://www.youtube.com/watch?v=..."
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hasProject && props.sourceUrl.trim()) {
                    props.onIngestYoutube(props.sourceUrl);
                  }
                }}
              />
            </label>
            {props.sourceUrl.trim() && !isYoutubeUrl(props.sourceUrl) && (
              <p className="settings-hint warn">请输入有效的 YouTube 视频链接</p>
            )}
            <p className="muted" style={{ fontSize: "12px" }}>
              提取视频字幕作为正文导入。需要视频有可用字幕，优先使用中文或英文字幕。
            </p>
            <button
              className="primary-button"
              disabled={!hasProject || !props.sourceUrl.trim() || !isYoutubeUrl(props.sourceUrl)}
              onClick={() => props.onIngestYoutube(props.sourceUrl)}
            >
              提取字幕并整理
            </button>
            {noProjectHint}
          </div>
        ) : props.sourceMode === "url" ? (
          <div className="form-stack">
            <label className="field-label">
              网页链接
              <input
                value={props.sourceUrl}
                onChange={(event) => props.onSourceUrlChange(event.target.value)}
                placeholder="https://example.com/post"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hasProject && props.sourceUrl.trim()) {
                    props.onIngestSource();
                  }
                }}
              />
            </label>
            {props.sourceUrl.trim() && !props.sourceUrl.startsWith("http") && (
              <p className="settings-hint warn">链接需要以 https:// 开头</p>
            )}
            <button
              className="primary-button"
              disabled={!hasProject || !props.sourceUrl.trim()}
              onClick={props.onIngestSource}
            >
              抓取并整理
            </button>
            {noProjectHint}
          </div>
        ) : props.sourceMode === "markdown" ? (
          <div className="form-stack">
            <div className="file-pick-row">
              <button className="ghost-button" onClick={props.onPickMarkdown}>
                选择本地文件
              </button>
              <button
                className="primary-button"
                disabled={!hasProject}
                onClick={props.onPickMarkdownAndIngest}
              >
                选择并立即导入
              </button>
            </div>
            {props.pickedFilePath ? (
              <p className="picked-file-path">📄 {props.pickedFilePath}</p>
            ) : (
              <p className="muted" style={{ fontSize: "12px" }}>还没有选择文件</p>
            )}
            {props.sourceText && (
              <>
                <div className="section-label-row" style={{ marginTop: "8px" }}>
                  <span className="section-label">文件预览</span>
                  <span className="section-stats">{charCount} 字</span>
                </div>
                <div className="preview-area" style={{ maxHeight: "200px" }}>
                  <pre className="content-preview">
                    {props.sourceText.slice(0, 600)}
                    {props.sourceText.length > 600 ? "…" : ""}
                  </pre>
                </div>
                <button
                  className="primary-button"
                  disabled={!hasProject}
                  onClick={props.onIngestSource}
                >
                  导入并整理
                </button>
              </>
            )}
            {noProjectHint}
          </div>
        ) : (
          <div className="form-stack">
            <div className="section-label-row">
              <label className="field-label" style={{ margin: 0 }}>粘贴内容</label>
              {charCount > 0 && <span className="section-stats">{charCount} 字</span>}
            </div>
            <textarea
              className="import-textarea"
              rows={12}
              value={props.sourceText}
              onChange={(event) => props.onSourceTextChange(event.target.value)}
              placeholder="在这里粘贴文章、提纲或文稿内容…"
            />
            <button
              className="primary-button"
              disabled={!hasProject || !props.sourceText.trim()}
              onClick={props.onIngestSource}
            >
              开始整理内容
            </button>
            {noProjectHint}
          </div>
        )}
      </div>
    </div>
  );
}
