import { useEffect, useState } from "react";
import type { ProjectInitializationPreview, ProjectInitializationReceipt } from "@core/project-initializer.js";
import { workbenchApi } from "../lib/workbench-api.js";

export function ProjectInitializationPanel({ projectId, onClose }: { projectId: string; onClose(): void }) {
  const [preview, setPreview] = useState<ProjectInitializationPreview | null>(null);
  const [receipt, setReceipt] = useState<ProjectInitializationReceipt | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setBusy(true); setPreview(null); setReceipt(null); setError("");
    Promise.all([workbenchApi.previewProjectInitialization(projectId), workbenchApi.getProjectInitializationReceipt(projectId)])
      .then(([next, previous]) => { if (active) { setPreview(next); setReceipt(previous); } })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [projectId]);
  async function confirm() {
    if (!preview || busy) return;
    setBusy(true); setError("");
    const id = preview.id;
    setPreview(null);
    try {
      const result = await workbenchApi.confirmProjectInitialization(projectId, id);
      setReceipt(result);
      const reopened = await workbenchApi.getProjectInitializationReceipt(projectId);
      if (reopened) setReceipt(reopened);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  return <section role="dialog" aria-modal="true" aria-label="初始化项目规范" className="card">
    <h3>初始化项目规范{preview ? `：${preview.projectName}` : ""}</h3>
    <p>为项目创建 Claude Code 和 Codex 可读取的项目说明与固定入口，项目已登记在工作台中。外部 Echo 登记和知识库由项目所有者独立维护。</p>
    {busy && <p role="status">正在读取项目状态……</p>}
    {error && <p role="alert">{error} 请关闭后重新打开，核对实际结果再继续。</p>}
    {receipt && <div aria-label="上次初始化结果">
      <p>{receipt.status === "completed" ? "上次操作已结束。" : receipt.status === "partial" ? "上次仅完成部分文件，已保留实际结果。" : "上次操作遇到冲突。"}
        {receipt.verified === false && " 当前文件或项目身份与该次回执不一致，请审阅。"}</p>
      <p>该次新建：{receipt.created.map(f => f.name).join("、") || "无"}；保留原件：{receipt.preserved.join("、") || "无"}。</p>
      {receipt.error && <p role="alert">{receipt.error}</p>}
    </div>}
    {preview?.files.map(file => <details key={file.name} open={file.action === "create"}>
      <summary>{file.name}：{file.action === "create" ? "将新建" : "已有文件，保留并待审阅"}</summary>
      <pre style={{ whiteSpace: "pre-wrap" }}>{file.content}</pre>
    </details>)}
    {preview && !preview.files.some(f => f.action === "create") && <p>两个规范文件均已存在，本次没有需要新建的文件；文件内容需由项目所有者审阅。</p>}
    <div className="actions">
      <button type="button" onClick={onClose} disabled={busy}>关闭</button>
      {preview?.files.some(f => f.action === "create") && <button type="button" disabled={busy} onClick={() => void confirm()}>确认创建列出的规范</button>}
    </div>
  </section>;
}
