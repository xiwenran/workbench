/**
 * 历史记录 模块（P4-6 第二单）
 *
 * 把「内容做图」工具页原来的「历史产物」横条 + 「生成记录」文字条
 * 合并成独立的统一历史页：列出当前项目全部生成产物，按时间倒序，
 * 支持单条删除（移入废纸篓，非真删除）。
 *
 * 数据源：packages/core/src/artifact-store.ts 直接扫描
 * `{project.path}/visuals/` 目录（内容做图实际落盘的产物），
 * 不新造存储体系。
 */
import { useEffect, useState } from "react";

import type { BootstrapState } from "../../shared/contracts.js";
import type { VisualArtifactGroup } from "../../lib/workbench-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { CONTENT_CREATION_TOOLS } from "./ContentCreationModule.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

function toolFor(skillName: string) {
  return CONTENT_CREATION_TOOLS.find((tool) => tool.skillName === skillName);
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
}

export function HistoryModule(props: HistoryModuleProps) {
  const [items, setItems] = useState<VisualArtifactGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingDelete, setPendingDelete] = useState<VisualArtifactGroup | null>(null);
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
      const result = await getWorkbenchApi().trashProjectArtifact({
        projectId: props.selectedProjectId,
        paths: [...pendingDelete.imagePaths, ...pendingDelete.promptPaths]
      });
      const trashedSet = new Set(result.trashed);
      setItems((current) =>
        current
          .map((item) => {
            if (item.id !== pendingDelete.id) return item;
            return {
              ...item,
              imagePaths: item.imagePaths.filter((p) => !trashedSet.has(p)),
              promptPaths: item.promptPaths.filter((p) => !trashedSet.has(p))
            };
          })
          .filter((item) => item.imagePaths.length > 0 || item.promptPaths.length > 0)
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
            const tool = toolFor(item.skillName);
            const thumbPath = item.imagePaths[0];
            const failed = item.imagePaths.length === 0;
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
