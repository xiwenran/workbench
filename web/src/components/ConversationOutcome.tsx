import { useEffect, useRef, useState } from "react";
import type { ConversationOutcome, OutcomeNotes, OutcomePreview } from "@core/conversation-outcome.js";
import { outcomeReport } from "@core/conversation-outcome-format.js";

const blankNotes = (): OutcomeNotes => ({ summary: "", solved: "", lessons: "", limitations: "" });
export function ConversationOutcomePanel({ prepare, save, onCapture, onSaved, canSave = true }: {
  prepare: (operationId: string, notes: OutcomeNotes) => Promise<OutcomePreview>;
  save: (preview: OutcomePreview) => Promise<ConversationOutcome>;
  onCapture?: (record: ConversationOutcome) => void; onSaved?: (record: ConversationOutcome) => void;
  canSave?: boolean;
}) {
  const [notes, setNotes] = useState(blankNotes), [preview, setPreview] = useState<OutcomePreview | null>(null);
  const [saved, setSaved] = useState<ConversationOutcome | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const operation = useRef(crypto.randomUUID()), lock = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function run(work: () => Promise<void>) {
    if (lock.current) return; lock.current = true; setBusy(true); setError("");
    try { await work(); } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  function change(key: keyof OutcomeNotes, value: string) {
    setNotes(old => ({ ...old, [key]: value })); setPreview(null); setSaved(null); operation.current = crypto.randomUUID();
  }
  function download() {
    if (!preview) return;
    const url = URL.createObjectURL(new Blob([preview.outcome.markdown], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `${preview.outcome.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")}-成果记录.md`; link.click(); URL.revokeObjectURL(url);
  }
  return <details className="conversation__collaboration-outcome"><summary>记录本次成果</summary>
    <p>依据已核对的任务与文件生成记录，保存到当前项目。交付、上传和公开发布另行登记。</p>
    {([['summary', '成果说明（可选）'], ['solved', '解决的问题（可选）'], ['lessons', '可复用经验（可选）'], ['limitations', '待验证与下一步（可选）']] as const).map(([key, label]) => <label key={key}>{label}<textarea aria-label={label} value={notes[key]} disabled={busy || Boolean(saved)} onChange={event => change(key, event.target.value)} /></label>)}
    {!saved && <button disabled={busy} onClick={() => void run(async () => { const value = await prepare(operation.current, notes); if (mounted.current) setPreview(value); })}>{busy ? "正在处理…" : "生成成果记录预览"}</button>}
    {preview && <>
      <section aria-label="成果记录完整预览"><h4>完整预览</h4><pre style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{preview.outcome.markdown}</pre></section>
      <details><summary>简短进度候选</summary><p>{preview.outcome.roadmapLine}</p></details>
      {preview.outcome.evidence.some(item => item.status !== "verified") && <p role="status">部分证据尚未核实，原因已列入记录。</p>}
      <button disabled={busy} onClick={download}>导出 Markdown</button>
      {!canSave && <p>登记当前项目后可以保存；当前可导出 Markdown。</p>}
      {!saved && <button disabled={busy || !canSave} onClick={() => void run(async () => { const value = await save(preview); if (mounted.current) { setSaved(value); onSaved?.(value); } })}>{error ? "核对保存结果" : "确认保存到项目"}</button>}
    </>}
    {saved && <><p role="status">成果记录已保存到项目。</p>{onCapture && <button disabled={busy} onClick={() => onCapture(saved)}>准备写入知识库</button>}</>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

const localDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
export function ConversationOutcomeHistory({ load, revision, onCapture }: { load: () => Promise<ConversationOutcome[]>; revision: number; onCapture?: (record: ConversationOutcome) => void }) {
  const [records, setRecords] = useState<ConversationOutcome[]>([]), [error, setError] = useState("");
  const [from, setFrom] = useState(() => localDay(new Date(new Date().getFullYear(), new Date().getMonth(), 1)));
  const [until, setUntil] = useState(() => localDay(new Date())), [text, setText] = useState("");
  useEffect(() => { let current = true; void load().then(value => { if (current) { setRecords(value); setError(""); } }).catch(cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); }); return () => { current = false; }; }, [load, revision]);
  if (!records.length && !error) return null;
  function generate(kind: "report" | "social") {
    try {
      const start = new Date(`${from}T00:00:00`), end = new Date(`${until}T00:00:00`); end.setDate(end.getDate() + 1);
      setText(outcomeReport(records, start.toISOString(), end.toISOString(), kind)); setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <details><summary>成果记录与汇总</summary>
    {records.filter(record => record.status === "saved").slice(-20).reverse().map(record => <details key={record.id}><summary>{record.title} · 第 {record.generation} 轮</summary><pre style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{record.markdown}</pre>{onCapture && <button onClick={() => onCapture(record)}>准备写入知识库</button>}</details>)}
    <p>按成果核对日期汇总已保存记录，同一执行轮次只计一次。</p>
    <label>开始日期<input aria-label="成果汇总开始日期" type="date" value={from} onChange={event => { setFrom(event.target.value); setText(""); }} /></label>
    <label>截止日期<input aria-label="成果汇总截止日期" type="date" value={until} onChange={event => { setUntil(event.target.value); setText(""); }} /></label>
    <button onClick={() => generate("report")}>生成成果汇总</button><button onClick={() => generate("social")}>整理自媒体素材</button>
    {text && <pre aria-label="成果汇总预览" style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</pre>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
