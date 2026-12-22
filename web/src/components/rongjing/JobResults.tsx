import { useEffect, useRef, useState } from "react";
import type { RongjingJob, RongjingOperationInput } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { getNativeBridge, type RongjingOutputScope } from "../../lib/native-bridge.js";

function joinPath(base: string, rel: string) {
  const cleanBase = base.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "");
  return cleanBase && cleanRel ? `${cleanBase}/${cleanRel}` : cleanBase || cleanRel;
}

export function resolveJobOutputDirectory(job?: RongjingJob, projectPath?: string): string {
  if (!job || job.status !== "completed" || !job.results.length) return "";
  if (job.outputDirectory) return job.outputDirectory;
  if (!projectPath) return "";
  const firstRel = job.results[0]?.imagePath ?? "";
  const folderRel = firstRel.includes("/") ? firstRel.slice(0, firstRel.lastIndexOf("/")) : "visuals";
  return joinPath(projectPath, folderRel || "visuals");
}

export async function openRongjingOutputFolder(directory: string, projectId?: string | null, slot?: RongjingOutputScope) {
  if (!directory) return;
  const bridge = getNativeBridge();
  if (bridge?.revealRongjingOutput) {
    await bridge.revealRongjingOutput({ projectId, slot, directory });
    return;
  }
  await getWorkbenchApi().revealPath(directory);
}

export function useRongjingOperation(projectId: string | null) {
  const [job, setJob] = useState<RongjingJob>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const stopped = useRef(false), activeProject = useRef(projectId), currentJob = useRef<RongjingJob | undefined>(undefined), sequencing = useRef(false);
  useEffect(() => { activeProject.current = projectId; stopped.current = true; setJob(undefined); setError(""); }, [projectId]);
  useEffect(() => { currentJob.current = job; }, [job]);
  useEffect(() => {
    if (job?.status !== "running" || sequencing.current) return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { const next = await getWorkbenchApi().getRongjingJob(job!.projectId, job!.id); if (active) { setJob(next); if (next.status === "running") timer = setTimeout(() => void poll(), 700); } }
      catch (reason) { if (active) setError(reason instanceof Error ? reason.message : String(reason)); }
    }
    timer = setTimeout(() => void poll(), 700);
    return () => { active = false; clearTimeout(timer); };
  }, [job?.id, job?.status]);
  async function act<T>(action: () => Promise<T>): Promise<T | undefined> {
    setError(""); setBusy(true);
    try { return await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return undefined; } finally { setBusy(false); }
  }
  async function start(input: RongjingOperationInput, desktopSlot?: RongjingOutputScope) {
    if (!projectId) { setError("请先选择项目"); return; }
    const owner = projectId; stopped.current = false;
    await act(async () => { const created = await getWorkbenchApi().runRongjingOperation(owner, input, desktopSlot); if (activeProject.current === owner) setJob(created); });
  }
  async function sequence(inputs: RongjingOperationInput[], desktopSlot?: RongjingOutputScope) {
    if (!projectId) return;
    const owner = projectId; stopped.current = false; sequencing.current = true;
    await act(async () => {
      for (const input of inputs) {
        if (stopped.current || activeProject.current !== owner) break;
        let next = await getWorkbenchApi().runRongjingOperation(owner, input, desktopSlot); currentJob.current = next; setJob(next);
        while (next.status === "running" && activeProject.current === owner) {
          await new Promise(resolve => setTimeout(resolve, 700));
          next = await getWorkbenchApi().getRongjingJob(owner, next.id); currentJob.current = next; setJob(next);
        }
        if (next.status !== "completed") break;
      }
    }); sequencing.current = false;
  }
  async function cancel() { stopped.current = true; const active = currentJob.current; if (active) await act(async () => setJob(await getWorkbenchApi().cancelRongjingJob(active.projectId, active.id))); }
  return { job, setJob, error, setError, busy, act, start, sequence, running: job?.status === "running", cancel };
}
export function JobResults({ job, error, onCancel, onUseBackground, projectId, projectPath, outputSlot }: { job?: RongjingJob; error?: string; onCancel?: () => void; onUseBackground?: (jobId: string, index: number) => void; projectId?: string | null; projectPath?: string; outputSlot?: RongjingOutputScope }) {
  const [openError, setOpenError] = useState("");
  const resolvedDirectory = resolveJobOutputDirectory(job, projectPath);
  const canReveal = Boolean(resolvedDirectory && (getNativeBridge()?.revealRongjingOutput || getNativeBridge()?.revealPath));
  return <>{error && <p role="alert" className="rj-error">{error}</p>}{openError && <p role="alert" className="rj-error">{openError}</p>}{job && <section className="rj-job-results">
    <progress max={job.total || 1} value={job.completed} /><p role="status">{({ running: "处理中", completed: "已完成", cancelled: "已停止", failed: "处理失败" })[job.status]} · {job.completed} / {job.total}</p>
    {job.error && <p role="alert">{job.error}</p>}{job.cleanupWarning && <p role="alert">{job.cleanupWarning}</p>}{job.status === "running" && onCancel && <button type="button" onClick={onCancel}>停止</button>}
    {resolvedDirectory && <div className="rj-output-saved">
      <span className="rj-hint" title={resolvedDirectory}>保存位置：{resolvedDirectory}</span>
      {canReveal && <button type="button" onClick={() => { setOpenError(""); void openRongjingOutputFolder(resolvedDirectory, projectId ?? job.projectId, outputSlot).catch(reason => setOpenError(reason instanceof Error ? reason.message : "未能打开导出文件夹")); }}>打开文件夹</button>}
    </div>}
    {job.results.some(result => result.previewUrl) && <div className="rj-results">{job.results.filter(result => result.previewUrl).map((result, index) => <figure key={result.id ?? result.artifactId}>{/\.(mp4|mov|m4v|webm)$/i.test(result.imagePath) ? <video controls src={result.previewUrl} /> : <a href={result.previewUrl} target="_blank" rel="noreferrer"><img src={result.previewUrl} alt={`结果 ${index + 1}`} /></a>}<figcaption>{result.imagePath}</figcaption>{onUseBackground && <button type="button" onClick={() => onUseBackground(job.id, index)}>保存为背景并标注角点</button>}</figure>)}</div>}
  </section>}</>;
}
