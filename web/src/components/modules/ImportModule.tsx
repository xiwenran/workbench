/**
 * 内容导入模块（补齐 P4-5 误删的入口）
 *
 * 内容做图 / 文字工具的五个工具都读项目里的 `content/normalized.md`，
 * 但界面上一直没有「把内容放进项目」的入口。本模块补上这一步。
 *
 * 四种来源，对齐 core 已支持的 ingestSource：
 *   粘贴文本 / 本地 Markdown 文件 → { type: "text" | "markdown", content }
 *   网页链接                     → { type: "url", url }
 *   YouTube / X 链接             → { type: "youtube" | "x", url }
 *
 * 布局对齐既有工具页节奏：左列输入/参数，右侧结果预览，底部操作栏。
 */
import { useRef, useState } from "react";

import type { BootstrapState } from "../../shared/contracts.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { isProjectMissing, MISSING_PROJECT_HINT } from "../../lib/helpers.js";

type SourceKind = "text" | "markdown" | "url" | "social";
type SocialPlatform = "youtube" | "x";

const SOURCE_TABS: { kind: SourceKind; icon: string; label: string; desc: string }[] = [
  { kind: "text", icon: "📋", label: "粘贴文本", desc: "直接粘贴一段文字或 Markdown" },
  { kind: "markdown", icon: "📄", label: "本地文件", desc: "上传本地 .md / .markdown / .txt 文件" },
  { kind: "url", icon: "🔗", label: "网页链接", desc: "抓取网页正文转 Markdown" },
  { kind: "social", icon: "▶️", label: "YouTube / X 链接", desc: "提取视频字幕或推文正文" }
];

export interface ImportModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onBusyChange: (label: string) => void;
  onImported: () => void;
}

interface ImportResult {
  sourcePath: string;
  normalizedPath: string;
  sourceMarkdown: string;
}

export function ImportModule(props: ImportModuleProps) {
  const [sourceKind, setSourceKind] = useState<SourceKind>("text");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileContent, setFileContent] = useState("");
  const [url, setUrl] = useState("");
  const [socialPlatform, setSocialPlatform] = useState<SocialPlatform>("youtube");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const projectName =
    props.bootstrap?.projects.find((p) => p.id === props.selectedProjectId)?.name ?? "";
  const hasProject = Boolean(props.selectedProjectId);
  const projectMissing = isProjectMissing(props.bootstrap, props.selectedProjectId);

  const currentTab = SOURCE_TABS.find((t) => t.kind === sourceKind) ?? SOURCE_TABS[0]!;

  function handleFilePick(file: File) {
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      setFileContent(typeof reader.result === "string" ? reader.result : "");
    };
    reader.readAsText(file);
  }

  const canSubmit =
    hasProject &&
    !projectMissing &&
    !loading &&
    (sourceKind === "text"
      ? text.trim().length > 0
      : sourceKind === "markdown"
        ? fileContent.trim().length > 0
        : url.trim().length > 0);

  async function handleSubmit() {
    if (!canSubmit) return;
    setLoading(true);
    setResult(null);
    props.onBusyChange("正在导入内容...");
    try {
      const input: Parameters<ReturnType<typeof getWorkbenchApi>["ingestSource"]>[0] =
        sourceKind === "text"
          ? { projectId: props.selectedProjectId, type: "text" as const, content: text }
          : sourceKind === "markdown"
            ? { projectId: props.selectedProjectId, type: "markdown" as const, content: fileContent }
            : {
                projectId: props.selectedProjectId,
                type: sourceKind === "social" ? socialPlatform : "url",
                url: url.trim()
              };

      const res = await getWorkbenchApi().ingestSource(input);
      setResult(res);
      props.onShowToast("已存入当前项目，可以去内容做图了");
      props.onImported();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  function resetInputs() {
    setText("");
    setFileName("");
    setFileContent("");
    setUrl("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return (
    <div className="cc-shell">
      <aside className="cc-paramcol">
        <div className="cc-paramcol__settings">
          <div className="cc-stage__section-head">
            <div>
              <h3>内容导入</h3>
              <p>先把内容放进项目，再去做图 / 文字工具处理</p>
            </div>
          </div>

          <div className="cc-sidebar__tools" role="tablist" aria-label="导入来源">
            {SOURCE_TABS.map((tab) => (
              <button
                key={tab.kind}
                role="tab"
                aria-selected={sourceKind === tab.kind}
                className={`cc-tool-card${sourceKind === tab.kind ? " is-active" : ""}`}
                onClick={() => {
                  setSourceKind(tab.kind);
                  setResult(null);
                }}
              >
                <span className="cc-tool-card__icon">{tab.icon}</span>
                <span className="cc-tool-card__body">
                  <span className="cc-tool-card__name">{tab.label}</span>
                  <span className="cc-tool-card__desc">{tab.desc}</span>
                </span>
              </button>
            ))}
          </div>

          {sourceKind === "text" && (
            <label className="cc-params__field-label">
              文本内容
              <textarea
                className="cc-params__extra-input tt-input-textarea"
                rows={12}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="粘贴要导入的文字或 Markdown…"
              />
            </label>
          )}

          {sourceKind === "markdown" && (
            <label className="cc-params__field-label">
              本地文件
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,.markdown,.txt"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFilePick(file);
                }}
              />
              {fileName && (
                <p className="cc-params__hint">
                  已选择：{fileName}（{fileContent.length} 字符）
                </p>
              )}
            </label>
          )}

          {(sourceKind === "url" || sourceKind === "social") && (
            <label className="cc-params__field-label">
              {sourceKind === "url" ? "网页链接" : socialPlatform === "youtube" ? "YouTube 链接" : "X 链接"}
              {sourceKind === "social" && (
                <select
                  className="tt-select"
                  value={socialPlatform}
                  onChange={(e) => setSocialPlatform(e.target.value as SocialPlatform)}
                  aria-label="链接平台"
                >
                  <option value="youtube">YouTube</option>
                  <option value="x">X（推特）</option>
                </select>
              )}
              <input
                className="tt-select"
                type="text"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={
                  sourceKind === "url"
                    ? "https://example.com/article"
                    : socialPlatform === "youtube"
                      ? "https://www.youtube.com/watch?v=..."
                      : "https://x.com/user/status/..."
                }
              />
            </label>
          )}

        </div>
      </aside>

      <main className="cc-stage">
        <div className="cc-stage__header">
          <div className="cc-stage__header-main">
            <span className="cc-stage__tool-icon">{currentTab.icon}</span>
            <span className="cc-stage__tool-name">内容导入 · {currentTab.label}</span>
          </div>
          <span className="cc-stage__project">当前项目：{projectName || "未选择"}</span>
        </div>

        <div className="cc-stage__canvas">
          <div className="tt-result-panel">
            <div className="tt-result-panel__header">
              <span>导入结果</span>
            </div>
            {loading ? (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">⏳</span>
                <p>处理中…</p>
              </div>
            ) : result ? (
              <>
                <p className="tt-result-path">已存入当前项目，可以去内容做图了。</p>
                <p className="tt-result-path">
                  标题：{result.sourceMarkdown.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "") || "（无标题）"}
                  　字数：{result.sourceMarkdown.length}
                </p>
                <p className="tt-result-path">存入文件：{result.normalizedPath}</p>
                <pre className="studio-normalize-textarea tt-result-text" aria-label="导入结果预览">
                  {result.sourceMarkdown}
                </pre>
              </>
            ) : (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">✦</span>
                <p className="cc-preview-placeholder__desc">导入成功后，内容摘要会显示在这里</p>
              </div>
            )}
          </div>
        </div>

        <section className="cc-stage__action-bar">
          <div className="cc-stage__action-bar-main">
            <div className="cc-params__actions">
              <button
                className="studio-btn-primary-lg"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
              >
                {loading ? "导入中…" : "导入到当前项目"}
              </button>
              <div className="cc-params__secondary">
                <button className="studio-btn-ghost-sm" disabled={loading} onClick={resetInputs}>
                  清空输入
                </button>
              </div>
            </div>
            {!hasProject && <p className="cc-params__hint">需要先选择一个项目</p>}
            {hasProject && projectMissing && <p className="cc-params__hint">{MISSING_PROJECT_HINT}</p>}
          </div>
        </section>
      </main>
    </div>
  );
}
