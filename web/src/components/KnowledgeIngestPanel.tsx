import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeIngestPreview, type KnowledgeIngestRun } from "../lib/knowledge-api.js";
import type { KnowledgePreparationHandoff } from "../lib/conversation-api.js";

export interface KnowledgeIngestHandoff { projectId: string; runId: string; threadId: string }
const decisions = { create: "新建知识页", append: "追加到已有页", link_only: "只补链接", discard: "不入库" };
const states = { pending: "待审阅", previewed: "已预览，待确认", saving: "写入结果待核实", saved: "已保存并核对", already_present: "内容已存在", discarded: "已确认不入库", failed: "未完成", unverified: "结果未核实" };
const runStates = { prepared: "已选定条目", suggesting: "等待会话建议", review: "待逐条确认", partial: "部分处理完成", completed: "处理完成", cancelled: "已取消", stale: "来源已变化，需重新选择" };
export function KnowledgeIngestPanel({ projectId, cwd, onPreparation, handoff, onHandoffConsumed }: {
  projectId: string; cwd: string; onPreparation?: (value: KnowledgePreparationHandoff) => void;
  handoff?: KnowledgeIngestHandoff | null; onHandoffConsumed?: () => void;
}) {
  const [directories, setDirectories] = useState<string[]>([]);
  const [directory, setDirectory] = useState(""); const [children, setChildren] = useState<string[]>([]); const [files, setFiles] = useState<string[]>([]);
  const [inbox, setInbox] = useState(""); const [references, setReferences] = useState<string[]>([]);
  const [run, setRun] = useState<KnowledgeIngestRun | null>(null); const [history, setHistory] = useState<KnowledgeIngestRun[]>([]);
  const [preview, setPreview] = useState<KnowledgeIngestPreview | null>(null);
  const [mocPreview, setMocPreview] = useState<KnowledgeIngestPreview | null>(null);
  const [inboxPreview, setInboxPreview] = useState<import("@core/knowledge-ingest-types.js").KnowledgeInboxMarkPreview | null>(null);
  const [notice, setNotice] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const epoch = useRef(0); const mounted = useRef(false); const lock = useRef(false);
  const handoffKey = useRef("");
  if (handoff) handoffKey.current = `${handoff.projectId}:${handoff.runId}:${handoff.threadId}`;
  const current = (id: number) => mounted.current && epoch.current === id;
  async function action(operation: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = epoch.current; setBusy(true); setError("");
    try { await operation(id); } catch (cause) { if (current(id)) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current(id)) { lock.current = false; setBusy(false); } }
  }
  async function folder(path: string, id: number) {
    const value = await knowledgeApi.list(path); if (!current(id)) return;
    if (value.truncated) throw new Error("目录清单已截断，请授权更具体的目录再选择。");
    setDirectory(path); setChildren(value.entries.filter((item) => item.type === "directory").map((item) => item.path));
    setFiles(value.entries.filter((item) => item.type === "file" && item.path.endsWith(".md")).map((item) => item.path));
  }
  function accept(value: KnowledgeIngestRun, id: number) {
    if (!current(id)) return;
    if (value.projectId !== projectId) throw new Error("返回记录与当前项目不一致，请重新打开。");
    setRun(value); setHistory((items) => [value, ...items.filter((item) => item.id !== value.id)]);
  }
  async function confirm(chosen: KnowledgeIngestPreview, id: number, moc = false) {
    const input = { projectId, runId: chosen.runId, entryId: chosen.entryId, previewId: chosen.previewId, expectedPreviewHash: chosen.previewHash, confirmed: true as const };
    try { accept(await (moc ? knowledgeApi.ingestMocConfirm(input) : knowledgeApi.ingestConfirm(input)), id); }
    catch (cause) {
      // 写入接口失败后读取持久化结果，不能把客户端旧状态当作未写入。
      if (current(id)) {
        try { accept(await knowledgeApi.ingestRun({ projectId, runId: chosen.runId }), id); }
        catch { throw new Error(`${cause instanceof Error ? cause.message : String(cause)}；处理记录未核实，请重新打开记录并核对目标。`); }
      }
      throw cause;
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = true; const id = ++epoch.current; lock.current = false; setRun(null); setPreview(null); setMocPreview(null); setInboxPreview(null); setHistory([]); setDirectories([]); setDirectory(""); setFiles([]); setChildren([]); setInbox(""); setReferences([]); setError(""); setNotice(""); setBusy(false);
    if (projectId) void action(async () => {
      const status = await knowledgeApi.status(controller.signal); if (!current(id)) return;
      if (!status.connection?.enabled || !status.health.ok) { setNotice(status.health.error || "请先连接知识库，再选择收件箱。"); return; }
      setDirectories(status.connection.allowedDirectories);
      const value = await knowledgeApi.ingestList(projectId, controller.signal); if (current(id)) setHistory(value);
      if (handoff && current(id)) {
        if (handoff.projectId !== projectId) throw new Error("项目已切换，请回到原项目审阅建议。");
        const reviewed = await knowledgeApi.ingestReview(handoff);
        if (reviewed.id !== handoff.runId || reviewed.threadId !== handoff.threadId) throw new Error("建议记录与准备会话不一致，请重新打开。");
        accept(reviewed, id); if (current(id)) onHandoffConsumed?.();
      }
    });
    return () => { mounted.current = false; ++epoch.current; controller.abort(); };
  }, [projectId, handoffKey.current]);
  const binding = run ? { projectId, runId: run.id } : null;
  const parent = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ".";
  const canGoUp = directory && parent !== directory && directories.some((path) => path === "." || path === parent || parent.startsWith(path + "/"));
  return <section className="knowledge-library-panel" aria-label="收件箱沉淀">
    <h4>收件箱沉淀</h4><p>选择收件箱与参考页，仅把已勾选条目送入只读准备会话；审阅建议后逐条确认。</p>
    <p className="muted">知识页保存后，可另行预览并确认收件箱完成标记，原文与备份保留。</p>
    {!projectId ? <p>请先选择一个图言项目。</p> : <>
      {notice && <p role="status">{notice}</p>}
      {!!directories.length && <>
        <label className="field-label">授权目录<select aria-label="收件箱授权目录" disabled={busy} value={directories.includes(directory) ? directory : ""} onChange={(event) => void action((id) => folder(event.target.value, id))}><option value="">选择目录</option>{directories.map((path) => <option key={path} value={path}>{path}</option>)}</select></label>
        {directory && <div><p>当前目录：{directory}</p>{canGoUp && <button className="ghost-button" disabled={busy} onClick={() => void action((id) => folder(parent, id))}>返回收件箱上级目录</button>}{children.map((path) => <button className="ghost-button" disabled={busy} key={path} onClick={() => void action((id) => folder(path, id))}>打开目录 {path.split("/").at(-1)}</button>)}</div>}
        <label className="field-label">收件箱文件<select aria-label="收件箱文件" value={inbox} disabled={busy} onChange={(event) => setInbox(event.target.value)}><option value="">选择一份收件箱 Markdown</option>{files.map((path) => <option key={path} value={path}>{path}</option>)}</select></label>
        <fieldset disabled={busy}><legend>明确选择参考页（最多 12 页）</legend>{files.filter((path) => path !== inbox).map((path) => <label key={path} style={{ display: "block" }}><input type="checkbox" checked={references.includes(path)} disabled={!references.includes(path) && references.length >= 12} onChange={(event) => setReferences((items) => event.target.checked ? [...items, path] : items.filter((item) => item !== path))} />{path}</label>)}{references.filter((path) => !files.includes(path)).map((path) => <button className="ghost-button" key={path} onClick={() => setReferences((items) => items.filter((item) => item !== path))}>移除参考页 {path}</button>)}</fieldset>
        <button className="ghost-button" disabled={busy || !inbox} onClick={() => void action(async (id) => { setPreview(null); setMocPreview(null); setInboxPreview(null); accept(await knowledgeApi.ingestSnapshot({ projectId, inboxPath: inbox, referencePaths: references.filter((path) => path !== inbox) }), id); })}>查看已勾选条目</button>
      </>}
      {!!history.length && <details><summary>重开本项目的处理记录</summary>{history.map((item) => <button className="ghost-button" disabled={busy} key={item.id} onClick={() => void action(async (id) => { setPreview(null); setMocPreview(null); setInboxPreview(null); accept(await knowledgeApi.ingestRun({ projectId, runId: item.id }), id); })}>{item.inboxPath} · {runStates[item.state]} · {item.createdAt}</button>)}</details>}
    </>}
    {busy && <p role="status">正在处理收件箱…</p>}{error && <p role="alert">{error}</p>}
    {run && binding && <section aria-label="收件箱处理记录"><h4>{runStates[run.state]}</h4><p>来源：{run.inboxPath} · 已勾选 {run.entries.length} 条</p>
      {run.state === "prepared" && <button className="ghost-button" disabled={busy || !cwd || !onPreparation} onClick={() => void action(async (id) => { const value = await knowledgeApi.ingestStart({ ...binding, cwd }); if (current(id)) { if (value.link.preparation?.ingest?.projectId !== projectId || value.link.preparation.ingest.runId !== run.id || value.link.threadId !== value.thread.id) throw new Error("准备会话与当前收件箱记录不一致，请重试。"); onPreparation?.(value); setRun((item) => item && ({ ...item, state: "suggesting", threadId: value.thread.id })); } })}>进入沉淀准备会话</button>}
      {run.entries.map((entry) => { const suggestion = run.suggestions?.find((item) => item.entryId === entry.id); const outcome = run.outcomes[entry.id]; return <article className="native-skills-panel__card" key={entry.id} aria-label={`沉淀条目 ${entry.title}`}><h4>{entry.title}</h4><p>{outcome ? states[outcome.state] : "尚未取得建议"}</p><details><summary>查看原条目与来源</summary><p>{run.inboxPath}，第 {entry.startLine}～{entry.endLine} 行</p><pre><code>{entry.body}</code></pre>{entry.url && <p>{entry.url}</p>}</details>
        {suggestion && <><p>{decisions[suggestion.decision]}{suggestion.targetPath && `：${suggestion.targetPath}`}{suggestion.linkToPath && ` → ${suggestion.linkToPath}`}</p><p>理由：{suggestion.reason}</p><details><summary>查看建议新增内容</summary><pre><code>{suggestion.newContent}</code></pre></details>{(!outcome || ["pending", "previewed", "failed"].includes(outcome.state)) && !["cancelled", "stale"].includes(run.state) && <button className="ghost-button" disabled={busy} onClick={() => void action(async (id) => { setPreview(null); const value = await knowledgeApi.ingestPreview({ ...binding, entryId: entry.id }); if (current(id) && value.runId === run.id && value.entryId === entry.id) setPreview(value); })}>预览这一条：{entry.title}</button>}</>}
        {outcome?.reason && <p role={outcome.state === "failed" || outcome.state === "unverified" ? "alert" : "status"}>{outcome.reason}</p>}{outcome?.result && <details><summary>查看已保存正文</summary><p>{outcome.result.target}</p><pre><code>{outcome.result.content}</code></pre></details>}
        {suggestion?.mocPath && outcome?.state === "saved" && !outcome.moc && <button className="ghost-button" disabled={busy} onClick={() => void action(async (id) => { setMocPreview(null); const value = await knowledgeApi.ingestMocPreview({ ...binding, entryId: entry.id }); if (current(id) && value.runId === run.id && value.entryId === entry.id) setMocPreview(value); })}>另行预览导航补链：{entry.title}</button>}
        {outcome?.moc && <p role={outcome.moc.state === "failed" || outcome.moc.state === "unverified" ? "alert" : "status"}>导航补链：{states[outcome.moc.state]}。{outcome.moc.reason} 原条目保存结果保留。</p>}
      </article>; })}
      {run.state === "completed" && !run.inboxMark && Object.values(run.outcomes).some(outcome => outcome.state === "saved") && <button className="ghost-button" disabled={busy} onClick={() => void action(async id => { setInboxPreview(null); const value = await knowledgeApi.ingestInboxPreview(binding); if (current(id) && value.runId === run.id) setInboxPreview(value); })}>预览收件箱完成标记</button>}
      {run.inboxMark && <p role={run.inboxMark.state === "unverified" ? "alert" : "status"}>{run.inboxMark.state === "saved" ? "收件箱完成标记已写入，原文件备份保留。" : run.inboxMark.reason || "收件箱回写尚未核实。"}</p>}
      {inboxPreview?.runId === run.id && <section className="knowledge-library-panel__preview" aria-label="收件箱完成标记预览"><h4>确认收件箱完成标记</h4><p>仅给核验成功的写入条目追加完成标记，原文与未处理条目保持，确认时保留原文件备份。</p><p>{inboxPreview.target}</p><pre><code>{inboxPreview.addedMarkers.join("\n")}</code></pre><details><summary>查看回写后的完整收件箱</summary><pre><code>{inboxPreview.content}</code></pre></details><button className="ghost-button" disabled={busy || Date.now() >= inboxPreview.expiresAt} onClick={() => void action(async id => { const chosen = inboxPreview; setInboxPreview(null); try { accept(await knowledgeApi.ingestInboxConfirm({ ...binding, previewId: chosen.previewId, expectedPreviewHash: chosen.previewHash, confirmed: true }), id); } catch (cause) { accept(await knowledgeApi.ingestRun(binding), id); throw cause; } })}>确认回写完成标记</button><button className="ghost-button" disabled={busy} onClick={() => setInboxPreview(null)}>取消回写</button></section>}
      {preview && preview.runId === run.id && <section className="knowledge-library-panel__preview" aria-label="单条沉淀实际预览"><h4>确认这一条</h4>{preview.reason && <p>{preview.reason}</p>}{preview.status === "discard" && <p>此条不写入知识库；只记录确认结果。</p>}{preview.status === "already_present" && <p>内容已存在；不会重复写入。</p>}{preview.save && <><p>实际目标：{preview.save.target}</p><p>已有原文：</p><pre><code>{preview.save.originalContent}</code></pre><p>本次新增内容：</p><pre><code>{preview.save.addedContent}</code></pre><details><summary>查看完整结果与差异</summary><pre><code>{preview.save.content}</code></pre><pre><code>{preview.save.diff}</code></pre></details></>}
        <button className="ghost-button" disabled={busy || Date.now() >= preview.expiresAt} onClick={() => void action(async (id) => { const chosen = preview; setPreview(null); await confirm(chosen, id); })}>确认只处理这一条</button><button className="ghost-button" disabled={busy} onClick={() => setPreview(null)}>取消这一条预览</button>
      </section>}
      {mocPreview && mocPreview.runId === run.id && <section className="knowledge-library-panel__preview" aria-label="沉淀导航补链预览"><h4>另行确认导航补链</h4><p>原条目已保存。本次仅补导航链接。</p>{mocPreview.reason && <p>{mocPreview.reason}</p>}{mocPreview.save && <><p>{mocPreview.save.target}</p><pre><code>{mocPreview.save.originalContent}</code></pre><p>新增链接：</p><pre><code>{mocPreview.save.addedContent}</code></pre><details><summary>查看导航完整正文</summary><pre><code>{mocPreview.save.content}</code></pre></details></>}<button className="ghost-button" disabled={busy || Date.now() >= mocPreview.expiresAt} onClick={() => void action(async (id) => { const chosen = mocPreview; setMocPreview(null); await confirm(chosen, id, true); })}>确认只补这一条导航链接</button><button className="ghost-button" disabled={busy} onClick={() => setMocPreview(null)}>跳过导航补链</button></section>}
      {!["completed", "cancelled", "stale"].includes(run.state) && <button className="ghost-button" disabled={busy} onClick={() => void action(async (id) => { setPreview(null); setMocPreview(null); accept(await knowledgeApi.ingestCancel(binding), id); })}>取消剩余处理</button>}
      <details><summary>查看记录原文</summary><pre><code>{JSON.stringify(run, null, 2)}</code></pre></details>
    </section>}
  </section>;
}
