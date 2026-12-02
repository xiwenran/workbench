import { useEffect, useRef, useState } from "react";

const labels = { planned: "待确认", running: "上传中", needs_reconcile: "待回查", complete: "已核对" };
const itemLabels: Record<string, string> = {
  verified: "已核对",
  uploaded: "已上传",
  running: "上传中",
  uploading: "上传中",
  pending: "排队中",
  needs_reconcile: "待核对",
  unknown: "待核对",
  failed: "失败",
  skipped: "已跳过",
};

interface FileResult {
  status?: string;
  message?: string;
  error?: string;
}

interface Preview {
  projectId: string;
  batchId: string;
  manifestSha256: string;
  accountId: string;
  sourcePath: string;
  remoteDirectory: string;
  fileCount: number;
  status: keyof typeof labels;
  active?: boolean;
  confirmationAccepted?: boolean;
  results?: Record<string, FileResult>;
  error?: { message: string } | null;
}

export function ConversationDirectoryUpload({ threadId, turnId, projectId }: {
  threadId: string;
  turnId: string;
  projectId: string;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const pending = useRef(false);
  const url = `/api/xiaohongshu-products/drive/upload/preview/${encodeURIComponent(threadId)}/${encodeURIComponent(turnId)}`;

  async function request(method: "GET" | "POST" | "DELETE", batch?: Preview, signal?: AbortSignal): Promise<Preview | null> {
    const response = await fetch(url, {
      method, signal, credentials: "same-origin", cache: "no-store", redirect: "error",
      ...(method === "POST" && batch && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: batch.batchId, manifestSha256: batch.manifestSha256, confirmed: true }),
      }),
    });
    const result = await response.json().catch(() => null);
    if (method === "GET" && response.status === 404) return null;
    if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "未取得目录上传状态。");
    if (result === null && method !== "POST") return null;
    if (!result || result.projectId !== projectId || !/^[a-f0-9]{32}$/.test(result.batchId)
      || !/^[a-f0-9]{64}$/.test(result.manifestSha256) || !Object.hasOwn(labels, result.status)
      || (batch && (result.batchId !== batch.batchId || result.manifestSha256 !== batch.manifestSha256))) {
      throw new Error("目录清单与本次会话不一致。");
    }
    return result;
  }

  useEffect(() => {
    const controller = new AbortController();
    void request("GET", undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setPreview(value); setError(""); } })
      .catch(() => { if (!controller.signal.aborted) setPreview(null); });
    return () => controller.abort();
  }, [url, projectId]);

  const isPolling = Boolean(preview && (preview.status === "running" || preview.active));
  useEffect(() => {
    if (!isPolling) return;
    let active = true;
    const timer = setInterval(() => {
      if (pending.current) return;
      void request("GET")
        .then(value => { if (active && value) setPreview(value); })
        .catch(() => { /* 轮询瞬时失败不打断界面 */ });
    }, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [isPolling, url, projectId]);

  async function act(method: "GET" | "POST" | "DELETE") {
    if (pending.current) return;
    if (method === "POST" && (!preview || preview.status !== "planned" || preview.active || preview.confirmationAccepted || unconfirmed)) return;
    pending.current = true;
    setBusy(true);
    setError("");
    if (method === "POST") setUnconfirmed(true);
    try {
      const result = await request(method, method === "POST" ? preview! : undefined);
      setPreview(result);
      setUnconfirmed(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (!preview) return null;
  const canConfirm = preview.status === "planned" && !preview.active && !preview.confirmationAccepted && !unconfirmed;
  const needsNewConfirmation = preview.confirmationAccepted && preview.status === "planned";
  const statusLabel = needsNewConfirmation ? "待重新确认" : labels[preview.status];
  const entries = Object.entries(preview.results ?? {}).filter(([key]) => Boolean(key));
  const total = Math.max(preview.fileCount || 0, entries.length);
  const doneCount = entries.filter(([, row]) => row?.status === "verified" || row?.status === "uploaded").length;
  const reconcileCount = entries.filter(([, row]) => row?.status === "needs_reconcile" || row?.status === "unknown").length;
  const failedCount = entries.filter(([, row]) => row?.status === "failed").length;
  const showProgress = preview.status !== "planned" || entries.length > 0;
  const percent = total > 0 ? Math.min(100, Math.round(((doneCount + reconcileCount) / total) * 100)) : 0;
  return <section className="conversation__approval" aria-label="目录上传清单">
    <div className="conversation__approval-head">
      <strong>目录上传确认</strong>
      <span className={`conversation__approval-badge${preview.status === "running" || preview.active ? " is-running" : ""}`}>{statusLabel}</span>
    </div>
    <dl className="conversation__approval-meta">
      <div><dt>网盘账号</dt><dd>{preview.accountId} · 共 {preview.fileCount} 个文件</dd></div>
      <div><dt>本地目录</dt><dd>{preview.sourcePath}</dd></div>
      <div><dt>目标目录</dt><dd>{preview.remoteDirectory}</dd></div>
    </dl>
    {showProgress && total > 0 && <div className="conversation__approval-progress" role="status">
      <div className="conversation__approval-progress-head">
        <span>{preview.status === "running" || preview.active ? "正在上传并同步进度…" : preview.status === "complete" ? "全部文件已核对完成" : "批次进度"}</span>
        <span>已核对 {doneCount}/{total}{reconcileCount > 0 ? ` · 待核对 ${reconcileCount}` : ""}{failedCount > 0 ? ` · 失败 ${failedCount}` : ""}</span>
      </div>
      <div className="conversation__approval-bar" aria-hidden="true">
        <div className="conversation__approval-bar-fill" style={{ width: `${percent}%` }} />
      </div>
      {entries.length > 0 && <details className="conversation__approval-files">
        <summary>查看逐文件进度（{entries.length}）</summary>
        <ul>{entries.map(([name, row]) => <li key={name}>
          <span className="conversation__approval-file-name" title={name}>{name}</span>
          <span className={`conversation__approval-file-state is-${row?.status ?? "pending"}`}>{itemLabels[row?.status ?? ""] ?? row?.status ?? "处理中"}</span>
        </li>)}</ul>
      </details>}
    </div>}
    {preview.error && <p className="conversation__approval-note" role="status">{preview.error.message}</p>}
    {error && <p className="conversation__approval-error" role="alert">{error}</p>}
    {unconfirmed && <p className="conversation__approval-note" role="status">请先核对原批次状态。</p>}
    {needsNewConfirmation && <p className="conversation__approval-note" role="status">批次已回查，可在会话中重新准备续传确认。</p>}
    <div className="conversation__approval-actions">
      {canConfirm
        ? <>
          <button type="button" className="primary-button" disabled={busy} onClick={() => void act("POST")}>确认上传</button>
          <button type="button" className="ghost-button" disabled={busy} onClick={() => void act("DELETE")}>取消</button>
        </>
        : <button type="button" className="ghost-button" disabled={busy} onClick={() => void act("GET")}>{busy ? "核对中…" : "刷新 / 核对原批次"}</button>}
    </div>
  </section>;
}
