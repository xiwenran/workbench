/**
 * 历史记录 模块（P4-6 第二单，P4-9 扩展文字工具产物）
 *
 * 把「内容做图」工具页原来的「历史产物」横条 + 「生成记录」文字条
 * 合并成独立的统一历史页：列出当前项目全部生成产物，按时间倒序，
 * 支持单条删除（移入废纸篓，非真删除）。
 *
 * 数据源：packages/core/src/artifact-store.ts 合并扫描
 * `{project.path}/visuals/`（内容做图产物）与
 * `{project.path}/text-tools/<tool>/`（文字工具产物），不新造存储体系。
 * 图片类（含文字工具里的图片压缩产物）显示缩略图，其余文字类
 * （.md/.html/.txt 等）显示文件图标 + 文件名 + 工具名 + 时间。
 */
import { useEffect, useState } from "react";

import type { BootstrapState } from "../../shared/contracts.js";
import type { ProjectArtifactEntry } from "../../lib/workbench-api.js";
import type { VisualArtifactGroup } from "@core/artifact-store.js";
import { toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { CONTENT_CREATION_TOOLS } from "./ContentCreationModule.js";
import { TEXT_TOOLS } from "./TextToolsModule.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

function toolFor(skillName: string) {
  return CONTENT_CREATION_TOOLS.find((tool) => tool.skillName === skillName);
}

// text-tools/<toolDir> 与 TEXT_TOOLS 展示信息（icon/name）的映射
// （磁盘目录名见 workbench-service.ts 的 *Standalone 方法：translate/format/html/url-to-markdown/youtube/images）
const TEXT_TOOL_DIR_KIND: Record<string, (typeof TEXT_TOOLS)[number]["kind"]> = {
  translate: "translate",
  format: "format",
  html: "html",
  "url-to-markdown": "url2md",
  youtube: "youtube",
  images: "compress"
};

function textToolFor(toolDir: string) {
  const kind = TEXT_TOOL_DIR_KIND[toolDir];
  return TEXT_TOOLS.find((tool) => tool.kind === kind);
}

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export interface HistoryModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onContinueEditing?: (item: VisualArtifactGroup) => void;
}

export function HistoryModule(props: HistoryModuleProps) {
  const [items, setItems] = useState<ProjectArtifactEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingDelete, setPendingDelete] = useState<ProjectArtifactEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";

  useEffect(() => {
    let active = true;
    if (!props.selectedProjectId) {
      setItems([]);
      setLoading(false);
      return;
    }
    void (async () => {
      try {
        setLoading(true);
        const list = await getWorkbenchApi().listProjectArtifacts(props.selectedProjectId);
        if (active) setItems(list);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        props.onError(message);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [props.selectedProjectId]);

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      const paths =
        pendingDelete.kind === "visual"
          ? [...pendingDelete.imagePaths, ...pendingDelete.promptPaths, ...pendingDelete.pptxPaths, ...(pendingDelete.editPath ? [pendingDelete.editPath] : [])]
          : [pendingDelete.path];
      const result = await getWorkbenchApi().trashProjectArtifact({
        projectId: props.selectedProjectId,
        paths
      });
      const trashedSet = new Set(result.trashed);
      setItems((current) =>
        current
          .map((item) => {
            if (item.id !== pendingDelete.id) return item;
            if (item.kind === "text-tool") return item;
            return {
              ...item,
              imagePaths: item.imagePaths.filter((p) => !trashedSet.has(p)),
              promptPaths: item.promptPaths.filter((p) => !trashedSet.has(p)),
              pptxPaths: item.pptxPaths.filter((p) => !trashedSet.has(p))
            };
          })
          .filter((item) => {
            if (item.id !== pendingDelete.id) return true;
            if (item.kind === "text-tool") return !trashedSet.has(item.path);
            return item.imagePaths.length > 0 || item.promptPaths.length > 0 || item.pptxPaths.length > 0;
          })
      );
      if (result.failed.length > 0) {
        props.onError(
          `部分文件删除失败，已保留在列表中：${result.failed.map((f) => f.message).join("；")}`
        );
      } else {
        props.onShowToast("已删除，文件已移到废纸篓");
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      props.onError(message);
    } finally {
      setDeleting(false);
      setPendingDelete(null);
    }
  }

  if (!props.selectedProjectId) {
    return (
      <div className="history-shell">
        <div className="history-empty">
          <span className="history-empty__icon">🗂</span>
          <p>请先选择一个项目</p>
        </div>
      </div>
    );
  }

  return (
    <div className="history-shell">
      <div className="history-header">
        <div>
          <h2>历史记录</h2>
          <p>当前项目「{currentProjectName || "未选择"}」的全部生成产物，按时间倒序。</p>
        </div>
      </div>

      {loading ? (
        <div className="history-empty">
          <span className="history-empty__icon">⏳</span>
          <p>正在加载…</p>
        </div>
      ) : items.length === 0 ? (
        <div className="history-empty">
          <span className="history-empty__icon">🗂</span>
          <p>还没有生成记录，去「内容做图」生成一张试试。</p>
        </div>
      ) : (
        <ul className="history-list">
          {items.map((item) => {
            if (item.kind === "text-tool") {
              const tool = textToolFor(item.toolDir);
              return (
                <li key={item.id} className="history-row">
                  <div className="history-row__thumb">
                    {item.isImage ? (
                      <img src={toFileUrl(item.path)} alt={item.fileName} />
                    ) : (
                      <span className="history-row__thumb-icon">📄</span>
                    )}
                  </div>
                  <div className="history-row__body">
                    <span className="history-row__tool">
                      {tool?.icon ?? "📄"} {tool?.name ?? item.toolDir} · {item.fileName}
                    </span>
                    <span className="history-row__time">{formatTime(item.timestamp)}</span>
                  </div>
                  <span className="history-row__status">已完成</span>
                  <button
                    type="button"
                    className="studio-btn-ghost-sm history-row__delete"
                    onClick={() => setPendingDelete(item)}
                  >
                    删除
                  </button>
                </li>
              );
            }

            const tool = toolFor(item.skillName);
            const thumbPath = item.imagePaths[0];
            const failed = item.imagePaths.length === 0 && item.pptxPaths.length === 0;
            return (
              <li key={item.id} className="history-row">
                <div className="history-row__thumb">
                  {thumbPath ? (
                    <img src={toFileUrl(thumbPath)} alt={tool?.name ?? item.skillName} />
                  ) : (
                    <span className="history-row__thumb-icon">{tool?.icon ?? "🖼"}</span>
                  )}
                  {item.imagePaths.length > 1 && (
                    <span className="history-row__count">×{item.imagePaths.length}</span>
                  )}
                </div>
                <div className="history-row__body">
                  <span className="history-row__tool">
                    {tool?.icon ?? "🖼"} {tool?.name ?? item.skillName}
                  </span>
                  <span className="history-row__time">{formatTime(item.timestamp)}</span>
                </div>
                <span className={`history-row__status${failed ? " is-failed" : ""}`}>
                  {failed ? "未生成完成" : "已完成"}
                </span>
                {tool && <button type="button" className="studio-btn-ghost-sm" onClick={() => props.onContinueEditing?.(item)}>继续编辑</button>}
                <button
                  type="button"
                  className="studio-btn-ghost-sm history-row__delete"
                  onClick={() => setPendingDelete(item)}
                >
                  删除
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="确认删除这条生成记录"
        message="产物文件会移到废纸篓（可在废纸篓手动恢复），不是永久删除，继续吗？"
        confirmLabel={deleting ? "删除中…" : "移到废纸篓"}
        variant="danger"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
