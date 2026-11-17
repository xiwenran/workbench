import { useEffect, useRef, useState } from "react";
import type { RongjingJob, RongjingOperationInput } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { WorkbenchModal } from "../WorkbenchModal.js";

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
  async function start(input: RongjingOperationInput) {
    if (!projectId) { setError("请先选择项目"); return; }
    const owner = projectId; stopped.current = false;
    await act(async () => { const created = await getWorkbenchApi().runRongjingOperation(owner, input); if (activeProject.current === owner) setJob(created); });
  }
  async function sequence(inputs: RongjingOperationInput[]) {
    if (!projectId) return;
    const owner = projectId; stopped.current = false; sequencing.current = true;
    await act(async () => {
      for (const input of inputs) {
        if (stopped.current || activeProject.current !== owner) break;
        let next = await getWorkbenchApi().runRongjingOperation(owner, input); currentJob.current = next; setJob(next);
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
/** 处理历史入口：放在各页底部输出栏，点开后在弹窗里查看本项目的处理记录。 */
export function RongjingHistoryLink({ projectId }: { projectId?: string | null }) {
  const [history, setHistory] = useState<{ jobs: RongjingJob[]; unreadableIds?: string[] } | null>(null);
  const [historyError, setHistoryError] = useState("");
  if (!projectId) return null;
  return <>
    <button type="button" className="rj-link rj-history" onClick={() => {
      setHistoryError("");
      void getWorkbenchApi().getRongjingHistory(projectId).then(setHistory).catch(reason => setHistoryError(reason instanceof Error ? reason.message : String(reason)));
    }}>历史记录</button>
    {historyError && <p role="alert">{historyError}</p>}
    {history && <WorkbenchModal label="融景处理历史" onClose={() => setHistory(null)}>
      {!!history.unreadableIds?.length && <p role="status">{history.unreadableIds.length} 条记录暂时无法读取，原文件已保留。</p>}
      {history.jobs.length ? history.jobs.map(value => <JobResults key={value.id} job={value} />) : <p>暂无可读取的处理历史</p>}
    </WorkbenchModal>}
  </>;
}
export function JobResults({ job, error, onCancel, onUseBackground, projectId }: { job?: RongjingJob; error?: string; onCancel?: () => void; onUseBackground?: (jobId: string, index: number) => void; projectId?: string | null }) {
  return <>{projectId && <RongjingHistoryLink projectId={projectId} />}{error && <p role="alert" className="rj-error">{error}</p>}{job && <section className="rj-job-results">
    <progress max={job.total || 1} value={job.completed} /><p role="status">{({ running: "处理中", completed: "已完成", cancelled: "已停止", failed: "处理失败" })[job.status]} · {job.completed} / {job.total}</p>
    {job.error && <p role="alert">{job.error}</p>}{job.cleanupWarning && <p role="alert">{job.cleanupWarning}</p>}{job.status === "running" && onCancel && <button type="button" onClick={onCancel}>停止</button>}
    {job.outputDirectory && job.results.length > 0 && <p>保存位置 {job.outputDirectory}</p>}
    {job.results.some(result => result.previewUrl) && <div className="rj-results">{job.results.filter(result => result.previewUrl).map((result, index) => <figure key={result.id ?? result.artifactId}>{/\.(mp4|mov|m4v|webm)$/i.test(result.imagePath) ? <video controls src={result.previewUrl} /> : <a href={result.previewUrl} target="_blank" rel="noreferrer"><img src={result.previewUrl} alt={`结果 ${index + 1}`} /></a>}<figcaption>{result.imagePath}</figcaption>{onUseBackground && <button type="button" onClick={() => onUseBackground(job.id, index)}>保存为背景并标注角点</button>}</figure>)}</div>}
  </section>}</>;
}
