import { useEffect, useRef, useState } from "react";

const labels = { planned: "待确认", running: "上传中", needs_reconcile: "待回查", complete: "已核对" };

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
  return <section className="conversation__approval" aria-label="目录上传清单">
    <div className="conversation__approval-head">
      <strong>目录上传确认</strong>
      <span className="conversation__approval-badge">{statusLabel}</span>
    </div>
    <dl className="conversation__approval-meta">
      <div><dt>网盘账号</dt><dd>{preview.accountId} · 共 {preview.fileCount} 个文件</dd></div>
      <div><dt>本地目录</dt><dd>{preview.sourcePath}</dd></div>
      <div><dt>目标目录</dt><dd>{preview.remoteDirectory}</dd></div>
    </dl>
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
        : <button type="button" className="ghost-button" disabled={busy} onClick={() => void act("GET")}>核对原批次</button>}
    </div>
  </section>;
}
