/**
 * 轻发布组模块（P4-4）
 *
 * 口径钉死：轻发布 = 内容整理复制 + 一键打开平台编辑器。
 * 不做平台 API 自动发布、不做账号登录、不做定时发布。
 *
 * 四个平台：小红书 / 公众号 / 微博 / X。
 * 每个平台页：标题+正文输入 → 复制标题/复制正文/复制全部 → 打开对应平台编辑器（window.open）。
 *
 */
import { useEffect, useState } from "react";
import type { TextToolArtifactItem } from "@core/artifact-store.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { isProjectMissing, MISSING_PROJECT_HINT } from "../../lib/helpers.js";
import { workbenchApi } from "../../lib/workbench-api.js";

export type PublishPlatform = "xiaohongshu" | "wechat" | "weibo" | "x";

export const PUBLISH_TOOLS: {
  kind: PublishPlatform;
  icon: string;
  name: string;
  desc: string;
  editorUrl: string;
  editorLabel: string;
  titleLimit?: number;
  bodyLimit?: number;
}[] = [
  {
    kind: "xiaohongshu",
    icon: "📕",
    name: "小红书",
    desc: "标题≤20字，正文≤1000字",
    editorUrl: "https://creator.xiaohongshu.com/publish/publish",
    editorLabel: "打开小红书创作平台",
    titleLimit: 20,
    bodyLimit: 1000
  },
  {
    kind: "wechat",
    icon: "💬",
    name: "公众号",
    desc: "标题+正文，字数不限",
    editorUrl: "https://mp.weixin.qq.com/",
    editorLabel: "打开公众号编辑器"
  },
  {
    kind: "weibo",
    icon: "🔴",
    name: "微博",
    desc: "标题+正文，字数不限",
    editorUrl: "https://weibo.com/",
    editorLabel: "打开微博"
  },
  {
    kind: "x",
    icon: "✖️",
    name: "X",
    desc: "正文≤280字符",
    editorUrl: "https://x.com/compose/post",
    editorLabel: "打开 X 编辑器",
    bodyLimit: 280
  }
];

async function copyToClipboard(text: string, onCopied: () => void) {
  if (!text) return;
  await navigator.clipboard.writeText(text);
  onCopied();
}

export interface PublishToolsModuleProps {
  bootstrap: BootstrapState | null;
  activeKind: PublishPlatform;
  selectedProjectId: string;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
}

export function PublishToolsModule(props: PublishToolsModuleProps) {
  const tool = PUBLISH_TOOLS.find((t) => t.kind === props.activeKind) ?? PUBLISH_TOOLS[0]!;
  const projectMissing = isProjectMissing(props.bootstrap, props.selectedProjectId);
  return (
    <PlatformTool
      key={tool.kind}
      tool={tool}
      selectedProjectId={props.selectedProjectId}
      projectMissing={projectMissing}
      onShowToast={props.onShowToast}
      onError={props.onError}
    />
  );
}

function countLabel(current: number, limit: number | undefined, unit: string) {
  if (!limit) return `${current} ${unit}`;
  const over = current > limit;
  return `${current} / ${limit} ${unit}${over ? "（超出限制）" : ""}`;
}

function PlatformTool(props: {
  tool: (typeof PUBLISH_TOOLS)[number];
  selectedProjectId: string;
  projectMissing: boolean;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const { tool } = props;
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [artifacts, setArtifacts] = useState<TextToolArtifactItem[]>([]);
  const [selectedArtifactPath, setSelectedArtifactPath] = useState("");

  useEffect(() => {
    let active = true;
    setArtifacts([]);
    setSelectedArtifactPath("");
    if (!props.selectedProjectId || props.projectMissing) return () => {
      active = false;
    };

    void workbenchApi
      .listProjectTextToolArtifacts(props.selectedProjectId)
      .then((items) => {
        if (active) setArtifacts(items);
      })
      .catch((cause) => {
        if (active) props.onError(cause instanceof Error ? cause.message : String(cause));
      });

    return () => {
      active = false;
    };
  }, [props.selectedProjectId, props.projectMissing, props.onError]);

  async function handleArtifactSelect(filePath: string) {
    setSelectedArtifactPath(filePath);
    if (!filePath) return;
    try {
      const content = await workbenchApi.readProjectTextToolArtifact(props.selectedProjectId, filePath);
      setBody(content);
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const hasTitleField = tool.titleLimit !== undefined || tool.kind !== "x";
  const titleOverLimit = tool.titleLimit !== undefined && title.length > tool.titleLimit;
  const bodyOverLimit = tool.bodyLimit !== undefined && body.length > tool.bodyLimit;

  async function handleCopy(kind: "title" | "body" | "all") {
    try {
      if (kind === "title") {
        await copyToClipboard(title, () => props.onShowToast("标题已复制"));
      } else if (kind === "body") {
        await copyToClipboard(body, () => props.onShowToast("正文已复制"));
      } else {
        const combined = hasTitleField && title ? `${title}\n\n${body}` : body;
        await copyToClipboard(combined, () => props.onShowToast("已复制全部内容"));
      }
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function handleOpenEditor() {
    try { await workbenchApi.openExternal(tool.editorUrl); }
    catch (cause) { props.onError(cause instanceof Error ? cause.message : String(cause)); }
  }

  return (
    <div className="cc-shell">
      <aside className="cc-paramcol">
        <div className="cc-paramcol__settings">
          <div className="cc-stage__section-head">
            <div>
              <h3>{tool.name}</h3>
              <p>{tool.desc}</p>
            </div>
          </div>

          {hasTitleField && (
            <label className="cc-params__field-label">
              标题
              <input
                className="tt-select"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入标题…"
              />
              <span className={`pt-char-count${titleOverLimit ? " is-over" : ""}`}>
                {countLabel(title.length, tool.titleLimit, "字")}
              </span>
            </label>
          )}

          <label className="cc-params__field-label">
            文字产物
            <select
              className="tt-select"
              value={selectedArtifactPath}
              onChange={(event) => void handleArtifactSelect(event.target.value)}
              disabled={!props.selectedProjectId || props.projectMissing}
            >
              <option value="">选择当前项目的文字产物…</option>
              {artifacts.map((artifact) => (
                <option key={artifact.id} value={artifact.path}>
                  {artifact.toolDir} / {artifact.fileName}
                </option>
              ))}
            </select>
          </label>

          <label className="cc-params__field-label">
            正文
            <textarea
              className="cc-params__extra-input tt-input-textarea"
              rows={14}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="输入正文内容…"
            />
            <span className={`pt-char-count${bodyOverLimit ? " is-over" : ""}`}>
              {countLabel(body.length, tool.bodyLimit, tool.kind === "x" ? "字符" : "字")}
            </span>
          </label>
        </div>
      </aside>

      <main className="cc-stage">
        <div className="cc-stage__header">
          <div className="cc-stage__header-main">
            <span className="cc-stage__tool-icon">{tool.icon}</span>
            <span className="cc-stage__tool-name">{tool.name}</span>
          </div>
        </div>

        <div className="cc-stage__canvas">
          <div className="tt-result-panel">
            <div className="tt-result-panel__header">
              <span>内容预览</span>
            </div>
            {title || body ? (
              <pre className="studio-normalize-textarea tt-result-text" aria-label="内容预览">
                {hasTitleField && title ? `${title}\n\n${body}` : body}
              </pre>
            ) : (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">{tool.icon}</span>
                <p className="cc-preview-placeholder__desc">在左侧输入标题和正文，这里会显示预览</p>
              </div>
            )}
          </div>
        </div>

        <section className="cc-stage__action-bar">
          <div className="cc-stage__action-bar-main">
            <div className="cc-params__actions">
              <button
                className="studio-btn-primary-lg"
                disabled={!tool.editorUrl || (Boolean(props.selectedProjectId) && props.projectMissing)}
                onClick={handleOpenEditor}
              >
                {tool.editorLabel}
              </button>
              <div className="cc-params__secondary">
                <button
                  className="studio-btn-ghost-sm"
                  disabled={hasTitleField ? !title : true}
                  onClick={() => void handleCopy("title")}
                >
                  复制标题
                </button>
                <button className="studio-btn-ghost-sm" disabled={!body} onClick={() => void handleCopy("body")}>
                  复制正文
                </button>
                <button
                  className="studio-btn-ghost-sm"
                  disabled={!title && !body}
                  onClick={() => void handleCopy("all")}
                >
                  复制全部
                </button>
              </div>
            </div>
            <p className="cc-params__hint">
              内容整理复制 + 一键打开平台编辑器，粘贴发布需要手动完成，本工具不做自动发布。
            </p>
            {props.selectedProjectId && props.projectMissing && (
              <p className="cc-params__hint">{MISSING_PROJECT_HINT}</p>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
