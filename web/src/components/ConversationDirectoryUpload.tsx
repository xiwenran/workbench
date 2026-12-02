import { useEffect, useRef, useState } from "react";

const labels = { planned: "待确认", running: "上传中", needs_reconcile: "待回查", complete: "已核对" };
const itemLabels: Record<string, string> = {
  verified: "已核对",
  uploaded: "已上传",
  running: "上传中",
  uploading: "上传中",
  pending: "排队中",
  attempted: "中断待核对",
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

function summarizeBatch(batch: Preview) {
  const entries = Object.entries(batch.results ?? {}).filter(([key]) => Boolean(key));
  const total = Math.max(batch.fileCount || 0, entries.length);
  const doneCount = entries.filter(([, row]) => row?.status === "verified" || row?.status === "uploaded").length;
  const reconcileCount = entries.filter(([, row]) => row?.status === "needs_reconcile" || row?.status === "unknown" || row?.status === "attempted").length;
  const failedCount = entries.filter(([, row]) => row?.status === "failed").length;
  const isActivelyRunning = Boolean(batch.active);
  const isStalled = batch.status === "running" && !isActivelyRunning;
  const donePercent = total > 0 ? Math.min(100, Math.round((doneCount / total) * 100)) : 0;
  const pendingPercent = total > 0 ? Math.min(100 - donePercent, Math.round((reconcileCount / total) * 100)) : 0;
  return { entries, total, doneCount, reconcileCount, failedCount, isActivelyRunning, isStalled, donePercent, pendingPercent };
}

function shortRemoteName(remote: string): string {
  const parts = remote.split("/").filter(Boolean);
  if (parts.length <= 2) return parts.join("/") || remote;
  return parts.slice(-2).join(" / ");
}

async function triggerRecover(batch: Preview): Promise<Preview> {
  const response = await fetch("/api/xiaohongshu-products/drive/upload", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "directory",
      phase: "recover",
      projectId: batch.projectId,
      batchId: batch.batchId,
      manifestSha256: batch.manifestSha256,
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof result?.error === "string" ? result.error : "无法启动回查，请稍后重试。");
  }
  return result as Preview;
}

export function ConversationDirectoryUpload({ threadId, turnId, projectId, locked = false }: {
  threadId: string;
  turnId: string;
  projectId: string;
  locked?: boolean;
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

  const isPolling = Boolean(preview && preview.active);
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

  async function act(method: "GET" | "POST" | "DELETE" | "RECOVER") {
    if (pending.current) return;
    if (method === "POST" && (!preview || preview.status !== "planned" || preview.active || preview.confirmationAccepted || unconfirmed || locked)) return;
    if (method === "RECOVER" && !preview) return;
    pending.current = true;
    setBusy(true);
    setError("");
    if (method === "POST") setUnconfirmed(true);
    try {
      const result = method === "RECOVER"
        ? await triggerRecover(preview!)
        : await request(method, method === "POST" ? preview! : undefined);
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
  const { entries, total, doneCount, reconcileCount, failedCount, isActivelyRunning, isStalled, donePercent, pendingPercent } = summarizeBatch(preview);
  const canConfirm = preview.status === "planned" && !preview.active && !preview.confirmationAccepted && !unconfirmed && !locked;
  const needsNewConfirmation = preview.confirmationAccepted && preview.status === "planned";
  const canRecover = !isActivelyRunning && (isStalled || preview.status === "needs_reconcile");
  const statusLabel = isStalled ? "已中断" : needsNewConfirmation ? "待重新确认" : labels[preview.status];
  const showProgress = preview.status !== "planned" || entries.length > 0;
  return <section className="conversation__approval" aria-label="目录上传清单">
    <div className="conversation__approval-head">
      <strong>目录上传确认</strong>
      <span className={`conversation__approval-badge${isActivelyRunning ? " is-running" : isStalled || preview.status === "needs_reconcile" ? " is-stalled" : ""}`}>{statusLabel}</span>
    </div>
    <dl className="conversation__approval-meta">
      <div><dt>网盘账号</dt><dd>{preview.accountId} · 共 {preview.fileCount} 个文件</dd></div>
      <div><dt>本地目录</dt><dd>{preview.sourcePath}</dd></div>
      <div><dt>目标目录</dt><dd>{preview.remoteDirectory}</dd></div>
    </dl>
    {showProgress && total > 0 && <div className="conversation__approval-progress" role="status">
      <div className="conversation__approval-progress-head">
        <span>{isActivelyRunning ? "正在上传并同步进度…" : isStalled ? "后台上传已中断，点击回查核对网盘落盘" : preview.status === "complete" ? "全部文件已核对完成" : "上传进度"}</span>
        <span>已核对 {doneCount}/{total}{reconcileCount > 0 ? ` · 待核对 ${reconcileCount}` : ""}{failedCount > 0 ? ` · 失败 ${failedCount}` : ""}</span>
      </div>
      <div className="conversation__approval-bar" aria-hidden="true">
        {donePercent > 0 && <div className="conversation__approval-bar-fill" style={{ width: `${donePercent}%` }} />}
        {pendingPercent > 0 && <div className="conversation__approval-bar-pending" style={{ width: `${pendingPercent}%` }} />}
      </div>
      {entries.length > 0 && <details className="conversation__approval-files">
        <summary>查看逐文件明细（{entries.length}）</summary>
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
        : <>
          {canRecover && <button type="button" className="primary-button" disabled={busy} onClick={() => void act("RECOVER")}>{busy ? "回查中…" : "回查进度"}</button>}
          <button type="button" className="ghost-button" disabled={busy} onClick={() => void act("GET")}>{busy ? "刷新中…" : "刷新"}</button>
        </>}
    </div>
  </section>;
}

export function ProductDirectoryUploadDock({ projectId }: { projectId: string }) {
  const [batches, setBatches] = useState<Preview[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [openFilesId, setOpenFilesId] = useState("");
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const loadingRef = useRef(false);

  async function fetchBatches(signal?: AbortSignal) {
    if (loadingRef.current) return;
    loadingRef.current = true;
    try {
      const response = await fetch(`/api/xiaohongshu-products/drive/upload/batches?projectId=${encodeURIComponent(projectId)}`, {
        method: "GET",
        signal,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) return;
      const result = await response.json().catch(() => null);
      if (!signal?.aborted && Array.isArray(result?.batches)) {
        setBatches(result.batches as Preview[]);
        setError("");
      }
    } catch {
      // 静默忽略瞬时网络波动
    } finally {
      loadingRef.current = false;
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetchBatches(controller.signal);
    return () => controller.abort();
  }, [projectId]);

  const hasActive = batches.some(item => Boolean(item.active));
  useEffect(() => {
    const interval = hasActive ? 2000 : 12000;
    const timer = setInterval(() => {
      void fetchBatches();
    }, interval);
    return () => clearInterval(timer);
  }, [projectId, hasActive]);

  async function handleRecover(batch: Preview) {
    if (busyId) return;
    setBusyId(batch.batchId);
    setError("");
    try {
      const updated = await triggerRecover(batch);
      setBatches(current => current.map(item => item.batchId === batch.batchId ? updated : item));
      void fetchBatches();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId("");
    }
  }

  if (!batches.length) return null;

  const activeBatch = batches.find(item => Boolean(item.active));
  const lead = activeBatch ?? batches[0];
  const leadSummary = summarizeBatch(lead);
  const summaryText = activeBatch
    ? `正在上传「${shortRemoteName(activeBatch.remoteDirectory)}」 · ${leadSummary.doneCount}/${leadSummary.total}`
    : batches.length === 1
      ? `「${shortRemoteName(lead.remoteDirectory)}」${leadSummary.isStalled ? "已中断" : "待回查"} · 已核对 ${leadSummary.doneCount}/${leadSummary.total}`
      : `${batches.length} 个网盘目录上传待回查（最近：${shortRemoteName(lead.remoteDirectory)}）`;

  return <section className="conversation__upload-dock" aria-label="网盘目录上传状态">
    <div className="conversation__upload-dock-bar">
      <button type="button" className="conversation__upload-dock-toggle" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
        <span className={`conversation__upload-dock-dot${activeBatch ? " is-running" : ""}`} aria-hidden="true" />
        <span className="conversation__upload-dock-summary">{summaryText}</span>
      </button>
      <div className="conversation__upload-dock-bar-actions">
        {!activeBatch && batches.length === 1 && <button type="button" className="conversation__upload-dock-link is-accent" disabled={busyId === lead.batchId} onClick={() => void handleRecover(lead)}>{busyId === lead.batchId ? "回查中…" : "回查"}</button>}
        <button type="button" className="conversation__upload-dock-link" onClick={() => setExpanded(open => !open)}>{expanded ? "收起" : "详情"}</button>
      </div>
    </div>
    {expanded && <div className="conversation__upload-dock-panel">
      {batches.map(batch => {
        const { entries, total, doneCount, reconcileCount, failedCount, isActivelyRunning, isStalled, donePercent, pendingPercent } = summarizeBatch(batch);
        const badgeText = isActivelyRunning ? "上传中" : isStalled ? "已中断" : labels[batch.status];
        const canRecover = !isActivelyRunning && (isStalled || batch.status === "needs_reconcile");
        const filesOpen = openFilesId === batch.batchId;
        return <div className="conversation__upload-dock-row-card" key={batch.batchId}>
          <div className="conversation__upload-dock-row">
            <span className={`conversation__upload-dock-state${isActivelyRunning ? " is-running" : " is-stalled"}`}>{badgeText}</span>
            <span className="conversation__upload-dock-title" title={batch.remoteDirectory}>{shortRemoteName(batch.remoteDirectory)}</span>
            <span className="conversation__upload-dock-count">
              {doneCount}/{total}{reconcileCount > 0 ? ` · 待核 ${reconcileCount}` : ""}{failedCount > 0 ? ` · 失败 ${failedCount}` : ""}
            </span>
            <div className="conversation__upload-dock-actions">
              {canRecover && <button type="button" className="conversation__upload-dock-link is-accent" disabled={busyId === batch.batchId} onClick={() => void handleRecover(batch)}>{busyId === batch.batchId ? "回查中…" : "回查"}</button>}
              <button type="button" className="conversation__upload-dock-link" disabled={Boolean(busyId)} onClick={() => void fetchBatches()}>刷新</button>
              {entries.length > 0 && <button type="button" className="conversation__upload-dock-link" onClick={() => setOpenFilesId(current => current === batch.batchId ? "" : batch.batchId)}>{filesOpen ? "收起" : `${entries.length}项`}</button>}
            </div>
          </div>
          <div className="conversation__approval-bar is-thin" aria-hidden="true">
            {donePercent > 0 && <div className="conversation__approval-bar-fill" style={{ width: `${donePercent}%` }} />}
            {pendingPercent > 0 && <div className="conversation__approval-bar-pending" style={{ width: `${pendingPercent}%` }} />}
          </div>
          {filesOpen && entries.length > 0 && <ul className="conversation__upload-dock-files">
            {entries.map(([name, row]) => <li key={name}>
              <span className="conversation__approval-file-name" title={name}>{name}</span>
              <span className={`conversation__upload-dock-file-state is-${row?.status ?? "pending"}`}>{itemLabels[row?.status ?? ""] ?? row?.status ?? "处理中"}</span>
            </li>)}
          </ul>}
        </div>;
      })}
      {error && <p className="conversation__approval-error" role="alert">{error}</p>}
    </div>}
  </section>;
}
