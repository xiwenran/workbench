import { useRef, useState } from "react";
import type { ZhifaBackupPreview } from "@core/zhifa-backup.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchFileField } from "./WorkbenchFileField.js";
import { SettingsRow } from "./SettingsKit.js";

export function ZhifaBackupPanel({ projectId, onRestored, slot }: { projectId?: string | null; onRestored(): Promise<void>; slot?: "export" | "import" }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [plan, setPlan] = useState<{ projectId: string; view: ZhifaBackupPreview }>();
  const [closed, setClosed] = useState(false);
  const current = useRef(projectId); current.current = projectId;
  async function act(work: () => Promise<void>) { setBusy(true); setError(""); setNotice(""); try { await work(); } catch (error) { setError(error instanceof Error ? error.message : "备份操作失败，请重试。"); } finally { setBusy(false); } }
  async function exportBackup() {
    if (!projectId) return; const target = projectId;
    await act(async () => {
      const backup = await getWorkbenchApi().exportZhifaBackup(target);
      if (current.current !== target) throw new Error("项目已切换，请在对应项目重新导出。");
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `tuyan-zhifa-${target.replace(/[^\w-]/g, "_")}-${Date.now()}.json`; document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000); setNotice("已交给下载器保存迁移备份，请确认文件已保存。");
    });
  }
  async function preview(file: File) {
    if (!projectId) return; const target = projectId; setPlan(undefined); setClosed(false);
    await act(async () => {
      if (file.size > 128 * 1024 * 1024) throw new Error("迁移备份最多 128 MB。");
      let value: unknown; try { value = JSON.parse(await file.text()); } catch { throw new Error("请选择有效的 JSON 迁移备份。"); }
      const view = await getWorkbenchApi().previewZhifaBackup(target, value);
      if (current.current !== target) throw new Error("项目已切换，请重新选择备份。");
      setPlan({ projectId: target, view });
    });
  }
  async function restore() {
    if (!plan || !closed || plan.projectId !== projectId) return; const frozen = plan;
    await act(async () => {
      try {
        const result = await getWorkbenchApi().restoreZhifaBackup(frozen.projectId, frozen.view.previewId);
        if (current.current !== frozen.projectId) throw new Error("原项目已恢复，请切回该项目查看。");
        let refreshFailed = false; try { await onRestored(); } catch { refreshFailed = true; }
        window.dispatchEvent(new window.CustomEvent("tuyan:zhifa-workspace-restored", { detail: { projectId: frozen.projectId } }));
        setNotice(`迁移备份已恢复，发布主机已关闭，账号需重新授权。${refreshFailed ? "设置显示刷新失败，请重新打开设置页。" : ""}恢复副本：${result.recoveryPath}`);
      } finally { setPlan(undefined); setClosed(false); }
    });
  }
  // The native snapshot does not implement the migration backup contract.
  if (isTauriRuntime()) return slot
    ? <SettingsRow label="发布排期"><span className="sc__hint">当前桌面版暂不支持排期迁移备份</span></SettingsRow>
    : <div className="settings-card zf-settings-card"><h3>发布排期备份</h3><p className="sc__hint">当前桌面版暂不支持排期迁移备份</p></div>;
  if (slot) return <>
    <SettingsRow label="发布排期">{slot === "export" ? <button type="button" className="ghost-button" disabled={busy || !projectId} onClick={() => void exportBackup()}>导出</button> : <WorkbenchFileField compact ariaLabel="导入发布排期备份" buttonText="选择备份" selection="" accept=".json,application/json" disabled={busy || !projectId} onFiles={files => { const file = files[0]; if (file) void preview(file); }} />}</SettingsRow>
    {busy && <p className="sc__hint" role="status">正在处理备份，请勿关闭…</p>}{error && <p className="sc__alert" role="alert">{error}</p>}{notice && <p className="sc__hint" role="status">{notice}</p>}
    {plan && <WorkbenchModal label="恢复知发迁移备份" onClose={() => { if (!busy) setPlan(undefined); }}>
      <p>项目文件 {plan.view.files} 份，其中素材 {plan.view.media} 份；共享发布事实 {plan.view.facts} 份。</p>
      {plan.view.warnings.map(warning => <p key={warning}>{warning}</p>)}
      <label className="zf-check"><input type="checkbox" checked={closed} disabled={busy} onChange={event => setClosed(event.target.checked)} />已退出其他工作台版本</label>
      <button type="button" className="zf-primary" disabled={busy || !closed || plan.projectId !== projectId || plan.view.expiresAt <= Date.now()} onClick={() => void restore()}>确认恢复知发迁移备份</button>
    </WorkbenchModal>}
  </>;
  return <section className="settings-card zf-settings-card"><h3>发布排期备份</h3>
    
    
    <div className="zf-actions"><button type="button" disabled={busy || !projectId} onClick={() => void exportBackup()}>导出备份</button><WorkbenchFileField compact ariaLabel="导入发布排期备份" buttonText="导入备份" selection="" accept=".json,application/json" disabled={busy || !projectId} onFiles={files => { const file = files[0]; if (file) void preview(file); }} /></div>
    {busy && <p role="status">正在处理备份，请勿关闭…</p>}{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {plan && <WorkbenchModal label="恢复知发迁移备份" onClose={() => { if (!busy) setPlan(undefined); }}>
      <p>项目文件 {plan.view.files} 份，其中素材 {plan.view.media} 份；共享发布事实 {plan.view.facts} 份。</p>
      {plan.view.warnings.map(warning => <p key={warning}>{warning}</p>)}
      <label className="zf-check"><input type="checkbox" checked={closed} disabled={busy} onChange={event => setClosed(event.target.checked)} />已退出其他工作台版本</label>
      <button type="button" className="zf-primary" disabled={busy || !closed || plan.projectId !== projectId || plan.view.expiresAt <= Date.now()} onClick={() => void restore()}>确认恢复知发迁移备份</button>
    </WorkbenchModal>}
  </section>;
}
