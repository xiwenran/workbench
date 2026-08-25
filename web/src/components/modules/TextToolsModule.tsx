/**
 * 文字工具组模块（P4-3）
 *
 * 六个独立工具：翻译 / 整理排版 / 转网页 HTML / 网页转 Markdown / YouTube 字幕 / 图片压缩。
 * 布局对齐「内容做图」的节奏：左列 = 参数/输入区，右侧主区 = 结果展示 + 底部操作栏。
 * 产物统一写入当前项目文件夹 `text-tools/<tool>/` 子目录。
 */
import { useState, type ReactNode } from "react";

import type { BootstrapState } from "../../shared/contracts.js";
import {
  defaultProviderLabel,
  isProjectMissing,
  MISSING_PROJECT_HINT,
  providerKindLabel,
  toFileUrl
} from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";

export type TextToolKind = "translate" | "format" | "html" | "url2md" | "youtube" | "compress";

export const TEXT_TOOLS: {
  kind: TextToolKind;
  icon: string;
  name: string;
  desc: string;
}[] = [
  { kind: "translate", icon: "🌐", name: "翻译", desc: "多语言翻译，AI 引擎处理" },
  { kind: "format", icon: "📝", name: "整理排版", desc: "杂乱文本转干净 Markdown" },
  { kind: "html", icon: "🖥️", name: "转网页 HTML", desc: "Markdown 转 HTML 预览" },
  { kind: "url2md", icon: "🔗", name: "网页转 Markdown", desc: "URL 正文抓取转 MD" },
  { kind: "youtube", icon: "▶️", name: "YouTube 字幕", desc: "视频字幕提取存项目" },
  { kind: "compress", icon: "🗜️", name: "图片压缩", desc: "本地图片压缩存项目" }
];

const TARGET_LANGUAGES = [
  { value: "zh-CN", label: "中文" },
  { value: "zh-TW", label: "繁体中文" },
  { value: "en-US", label: "英文" },
  { value: "ja-JP", label: "日语 (日本語)" },
  { value: "ko-KR", label: "韩语 (한국어)" },
  { value: "fr-FR", label: "法语 (Français)" },
  { value: "de-DE", label: "德语 (Deutsch)" },
  { value: "es-ES", label: "西班牙语 (Español)" },
  { value: "pt-BR", label: "葡萄牙语 (Português)" },
  { value: "ar", label: "阿拉伯语 (العربية)" }
];

function buildProviderOptions(bootstrap: BootstrapState | null) {
  const configured = bootstrap?.settings.providers ?? [];
  const builtins = [
    { id: "claude-cli", label: "Claude 本机订阅（claude-cli）" },
    { id: "codex-cli", label: "Codex 本机订阅（codex-cli）" }
  ].filter((builtin) => !configured.some((p) => p.id === builtin.id));
  const configuredOptions = configured.map((p, i) => ({
    id: p.id,
    label: `${defaultProviderLabel(p, i)} / ${providerKindLabel(p.kind)}`
  }));
  return [...builtins, ...configuredOptions];
}

async function copyToClipboard(text: string, onCopied: () => void) {
  if (!text) return;
  await navigator.clipboard.writeText(text);
  onCopied();
}

export interface TextToolsModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  activeKind: TextToolKind;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onBusyChange: (label: string) => void;
}

export function TextToolsModule(props: TextToolsModuleProps) {
  const hasProject = Boolean(props.selectedProjectId) && !isProjectMissing(props.bootstrap, props.selectedProjectId);
  const providerOptions = buildProviderOptions(props.bootstrap);

  switch (props.activeKind) {
    case "translate":
      return <TranslateTool {...props} providerOptions={providerOptions} hasProject={hasProject} />;
    case "format":
      return <FormatTool {...props} providerOptions={providerOptions} hasProject={hasProject} />;
    case "html":
      return <HtmlTool {...props} hasProject={hasProject} />;
    case "url2md":
      return <UrlToMarkdownTool {...props} hasProject={hasProject} />;
    case "youtube":
      return <YoutubeTool {...props} hasProject={hasProject} />;
    case "compress":
      return <CompressTool {...props} hasProject={hasProject} />;
  }
}

// ── 共用外壳：左列参数 + 右侧结果画布 ─────────────────────────────────

function ToolShell(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  toolKind: TextToolKind;
  paramColumn: ReactNode;
  resultTitle: string;
  resultContent: string;
  outputPath: string;
  loading?: boolean;
  emptyHint: string;
  onCopy: () => void;
  extra?: ReactNode;
}) {
  const currentTool = TEXT_TOOLS.find((t) => t.kind === props.toolKind) ?? TEXT_TOOLS[0]!;
  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";

  return (
    <div className="cc-shell">
      <aside className="cc-paramcol">
        <div className="cc-paramcol__settings">
          <div className="cc-stage__section-head">
            <div>
              <h3>{currentTool.name}</h3>
              <p>{currentTool.desc}</p>
            </div>
          </div>
          {props.paramColumn}
        </div>
      </aside>

      <main className="cc-stage">
        <div className="cc-stage__header">
          <div className="cc-stage__header-main">
            <span className="cc-stage__tool-icon">{currentTool.icon}</span>
            <span className="cc-stage__tool-name">{currentTool.name}</span>
          </div>
          <span className="cc-stage__project">当前项目：{currentProjectName || "未选择"}</span>
        </div>

        <div className="cc-stage__canvas">
          <div className="tt-result-panel">
            <div className="tt-result-panel__header">
              <span>{props.resultTitle}</span>
              {props.resultContent && (
                <button className="studio-btn-ghost-sm" onClick={props.onCopy}>
                  复制结果
                </button>
              )}
            </div>
            {props.loading ? (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">⏳</span>
                <p>处理中…</p>
              </div>
            ) : props.resultContent ? (
              <>
                {props.extra}
                <pre className="studio-normalize-textarea tt-result-text" aria-label={props.resultTitle}>
                  {props.resultContent}
                </pre>
                {props.outputPath && <p className="tt-result-path">已存入：{props.outputPath}</p>}
              </>
            ) : (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">✦</span>
                <p className="cc-preview-placeholder__desc">{props.emptyHint}</p>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

function ProviderSelect(props: {
  value: string;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
}) {
  return (
    <label className="cc-params__field-label">
      AI 服务
      <select className="tt-select" value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">选择 AI 引擎</option>
        {props.options.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

// ── 1. 翻译 ─────────────────────────────────────────────────────────

function TranslateTool(
  props: TextToolsModuleProps & { providerOptions: { id: string; label: string }[]; hasProject: boolean }
) {
  const [text, setText] = useState("");
  const [targetLanguage, setTargetLanguage] = useState("en-US");
  const [providerId, setProviderId] = useState(props.providerOptions[0]?.id ?? "");
  const [result, setResult] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !providerId || !text.trim()) return;
    setLoading(true);
    props.onBusyChange("正在翻译...");
    try {
      const res = await getWorkbenchApi().translateStandaloneText({
        projectId: props.selectedProjectId,
        text,
        targetLanguage,
        providerId
      });
      setResult(res.text);
      setOutputPath(res.outputPath);
      props.onShowToast("翻译完成");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="translate"
      resultTitle="翻译结果"
      resultContent={result}
      outputPath={outputPath}
      loading={loading}
      emptyHint="翻译结果会显示在这里"
      onCopy={() => void copyToClipboard(result, () => props.onShowToast("已复制"))}
      paramColumn={
        <>
          <textarea
            className="cc-params__extra-input tt-input-textarea"
            rows={10}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="粘贴要翻译的文本…"
          />
          <label className="cc-params__field-label">
            目标语言
            <select className="tt-select" value={targetLanguage} onChange={(e) => setTargetLanguage(e.target.value)}>
              {TARGET_LANGUAGES.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          <ProviderSelect value={providerId} options={props.providerOptions} onChange={setProviderId} />
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !providerId || !text.trim() || loading}
            onClick={() => void run()}
          >
            {loading ? "翻译中…" : "开始翻译"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}

// ── 2. 整理排版 ─────────────────────────────────────────────────────

function FormatTool(
  props: TextToolsModuleProps & { providerOptions: { id: string; label: string }[]; hasProject: boolean }
) {
  const [text, setText] = useState("");
  const [providerId, setProviderId] = useState(props.providerOptions[0]?.id ?? "");
  const [result, setResult] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !providerId || !text.trim()) return;
    setLoading(true);
    props.onBusyChange("正在整理排版...");
    try {
      const res = await getWorkbenchApi().formatStandaloneText({
        projectId: props.selectedProjectId,
        text,
        providerId
      });
      setResult(res.text);
      setOutputPath(res.outputPath);
      props.onShowToast("整理完成");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="format"
      resultTitle="整理结果"
      resultContent={result}
      outputPath={outputPath}
      loading={loading}
      emptyHint="整理后的 Markdown 会显示在这里"
      onCopy={() => void copyToClipboard(result, () => props.onShowToast("已复制"))}
      paramColumn={
        <>
          <textarea
            className="cc-params__extra-input tt-input-textarea"
            rows={12}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="粘贴要整理排版的杂乱文本…"
          />
          <ProviderSelect value={providerId} options={props.providerOptions} onChange={setProviderId} />
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !providerId || !text.trim() || loading}
            onClick={() => void run()}
          >
            {loading ? "整理中…" : "开始整理"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}

// ── 3. 转网页 HTML ───────────────────────────────────────────────────

function HtmlTool(props: TextToolsModuleProps & { hasProject: boolean }) {
  const [markdown, setMarkdown] = useState("");
  const [html, setHtml] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !markdown.trim()) return;
    setLoading(true);
    props.onBusyChange("正在转换为 HTML...");
    try {
      const res = await getWorkbenchApi().convertMarkdownToHtml({
        projectId: props.selectedProjectId,
        markdown
      });
      setHtml(res.html);
      setOutputPath(res.outputPath);
      props.onShowToast("HTML 已生成");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="html"
      resultTitle="HTML 预览"
      resultContent={html}
      outputPath={outputPath}
      loading={loading}
      emptyHint="转换结果会显示在这里"
      onCopy={() => void copyToClipboard(html, () => props.onShowToast("已复制 HTML 源码"))}
      extra={html ? <iframe title="HTML 预览" className="tt-html-preview" srcDoc={html} /> : undefined}
      paramColumn={
        <>
          <textarea
            className="cc-params__extra-input tt-input-textarea"
            rows={12}
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder="粘贴 Markdown 正文…"
          />
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !markdown.trim() || loading}
            onClick={() => void run()}
          >
            {loading ? "转换中…" : "转换为 HTML"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}

// ── 4. 网页转 Markdown ───────────────────────────────────────────────

function UrlToMarkdownTool(props: TextToolsModuleProps & { hasProject: boolean }) {
  const [url, setUrl] = useState("");
  const [result, setResult] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !url.trim()) return;
    setLoading(true);
    props.onBusyChange("正在抓取网页正文...");
    try {
      const res = await getWorkbenchApi().convertUrlToMarkdown({
        projectId: props.selectedProjectId,
        url: url.trim()
      });
      setResult(res.markdown);
      setOutputPath(res.outputPath);
      props.onShowToast("网页已转换为 Markdown");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="url2md"
      resultTitle="Markdown 正文"
      resultContent={result}
      outputPath={outputPath}
      loading={loading}
      emptyHint="抓取结果会显示在这里"
      onCopy={() => void copyToClipboard(result, () => props.onShowToast("已复制"))}
      paramColumn={
        <>
          <label className="cc-params__field-label">
            网页地址
            <input
              className="tt-select"
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://..."
            />
          </label>
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !url.trim() || loading}
            onClick={() => void run()}
          >
            {loading ? "抓取中…" : "抓取并转换"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}

// ── 5. YouTube 字幕 ──────────────────────────────────────────────────

function YoutubeTool(props: TextToolsModuleProps & { hasProject: boolean }) {
  const [url, setUrl] = useState("");
  const [result, setResult] = useState("");
  const [title, setTitle] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !url.trim()) return;
    setLoading(true);
    props.onBusyChange("正在提取字幕...");
    try {
      const res = await getWorkbenchApi().extractYoutubeSubtitle({
        projectId: props.selectedProjectId,
        url: url.trim()
      });
      setResult(res.text);
      setTitle(res.title);
      setOutputPath(res.outputPath);
      props.onShowToast("字幕提取完成");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="youtube"
      resultTitle={title ? `字幕：${title}` : "字幕文本"}
      resultContent={result}
      outputPath={outputPath}
      loading={loading}
      emptyHint="字幕内容会显示在这里（需要视频本身带字幕）"
      onCopy={() => void copyToClipboard(result, () => props.onShowToast("已复制"))}
      paramColumn={
        <>
          <label className="cc-params__field-label">
            YouTube 视频地址
            <input
              className="tt-select"
              type="text"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://www.youtube.com/watch?v=..."
            />
          </label>
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !url.trim() || loading}
            onClick={() => void run()}
          >
            {loading ? "提取中…" : "提取字幕"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}

// ── 6. 图片压缩 ──────────────────────────────────────────────────────

function CompressTool(props: TextToolsModuleProps & { hasProject: boolean }) {
  const [file, setFile] = useState<File | null>(null);
  const [outputPath, setOutputPath] = useState("");
  const [originalSize, setOriginalSize] = useState(0);
  const [compressedSize, setCompressedSize] = useState(0);
  const [loading, setLoading] = useState(false);

  async function run() {
    if (!props.hasProject || !file) return;
    setLoading(true);
    props.onBusyChange("正在压缩图片...");
    try {
      const res = await getWorkbenchApi().compressUploadedImage({
        projectId: props.selectedProjectId,
        file
      });
      setOutputPath(res.outputPath);
      setOriginalSize(res.originalSize);
      setCompressedSize(res.compressedSize);
      props.onShowToast("压缩完成");
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      props.onBusyChange("");
    }
  }

  const savedPercent = originalSize > 0 ? Math.round((1 - compressedSize / originalSize) * 100) : 0;
  const summary = outputPath
    ? `已压缩，节省 ${savedPercent}%（${originalSize} → ${compressedSize} 字节）`
    : "";

  return (
    <ToolShell
      bootstrap={props.bootstrap}
      selectedProjectId={props.selectedProjectId}
      toolKind="compress"
      resultTitle="压缩结果"
      resultContent={summary}
      outputPath={outputPath}
      loading={loading}
      emptyHint="压缩结果会显示在这里"
      onCopy={() => void copyToClipboard(outputPath, () => props.onShowToast("已复制路径"))}
      extra={
        outputPath ? (
          <div className="cc-art-frame tt-image-preview">
            <img src={toFileUrl(outputPath)} alt="压缩结果预览" />
          </div>
        ) : undefined
      }
      paramColumn={
        <>
          <label className="cc-params__field-label">
            选择本地图片
            <input
              type="file"
              accept="image/*"
              className="tt-select"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </label>
          {file && <p className="cc-params__hint">已选择：{file.name}</p>}
          <button
            className="studio-btn-primary-lg"
            disabled={!props.hasProject || !file || loading}
            onClick={() => void run()}
          >
            {loading ? "压缩中…" : "开始压缩"}
          </button>
          {!props.hasProject && (
            <p className="cc-params__hint">
              {props.selectedProjectId && isProjectMissing(props.bootstrap, props.selectedProjectId)
                ? MISSING_PROJECT_HINT
                : "需要先选择一个项目"}
            </p>
          )}
        </>
      }
    />
  );
}
