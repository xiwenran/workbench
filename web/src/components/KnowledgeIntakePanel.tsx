import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeIntakeRun } from "../lib/knowledge-api.js";
import type { KnowledgePreparationHandoff } from "../lib/conversation-api.js";
import type { KnowledgeSaveHandoff } from "./KnowledgeSavePanel.js";

export interface KnowledgeIntakeHandoff { projectId: string; runId: string; threadId: string }
const sourceTypes = { webpage: "网页资料", wechat_article: "公众号文章", xhs_product: "小红书产品资料", pdf: "PDF 资料", docx: "Word 资料", pptx: "课件资料", github: "GitHub 资料", feishu_doc: "飞书文档", video_transcript: "视频逐字稿", ai_session: "AI 会话", manual: "手动提供", unknown: "类型待确认" };
const intentTypes = { external_source: "外部资料", ai_session: "AI 会话内容", project_fact: "项目事实", content_draft: "创作草稿", published: "已发布内容", one_off: "一次性用途", unknown: "用途待确认" };
const destinations = { obsidian: "本地知识库", feishu: "飞书收录建议", both: "本地知识库与飞书收录建议", none: "不入库", manual_review: "待人工判断" };
const layers = { raw: "原始资料", note: "整理笔记", compiled: "汇编资料", topic: "主题知识", published: "已发布内容", none: "暂不归档" };
const rawLevels = { "raw-lite": "保留必要原文", "raw-full": "保留完整原文", none: "无需另存原文" };
const dedupeStates = { not_checked: "未检查重复", none_in_selected: "所选参考页未发现重复", possible: "所选参考页中可能重复", duplicate: "所选参考页中已有相同内容" };
const runStates = { prepared: "资料已准备", suggesting: "等待会话建议", review: "资料分流报告", saved: "项目草稿已保存", stale: "准备资料已变化", unverified: "草稿保存结果未核实" };

export function KnowledgeIntakePanel({ projectId, cwd, onPreparation, handoff, onHandoffConsumed, onContinueSave }: {
  projectId: string; cwd: string; onPreparation?: (value: KnowledgePreparationHandoff) => void;
  handoff?: KnowledgeIntakeHandoff | null; onHandoffConsumed?: () => void;
  onContinueSave?: (value: KnowledgeSaveHandoff) => void;
}) {
  const [sourceText, setSourceText] = useState(""); const [sourceUrl, setSourceUrl] = useState(""); const [intent, setIntent] = useState("");
  const [requestFeishuSuggestion, setRequestFeishuSuggestion] = useState(false);
  const [directories, setDirectories] = useState<string[]>([]); const [directory, setDirectory] = useState("");
  const [children, setChildren] = useState<string[]>([]); const [files, setFiles] = useState<string[]>([]); const [references, setReferences] = useState<string[]>([]);
  const [connectionReady, setConnectionReady] = useState(false); const [notice, setNotice] = useState("");
  const [run, setRun] = useState<KnowledgeIntakeRun | null>(null); const [history, setHistory] = useState<KnowledgeIntakeRun[]>([]);
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const mounted = useRef(false); const epoch = useRef(0); const lock = useRef(false); const handoffKey = useRef("");
  if (handoff) handoffKey.current = `${handoff.projectId}:${handoff.runId}:${handoff.threadId}`;
  const current = (id: number) => mounted.current && id === epoch.current;
  async function action(operation: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = epoch.current; setBusy(true); setError("");
    try { await operation(id); }
    catch (cause) { if (current(id)) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current(id)) { lock.current = false; setBusy(false); } }
  }
  function accept(value: KnowledgeIntakeRun, id: number, expectedRunId?: string) {
    if (!current(id)) return;
    if (value.projectId !== projectId || (expectedRunId && value.id !== expectedRunId)) throw new Error("资料记录与当前项目不一致，请重新打开。");
    setRun(value); setHistory((items) => [value, ...items.filter((item) => item.id !== value.id)]);
  }
  async function folder(target: string, id: number) {
    const listed = await knowledgeApi.list(target); if (!current(id)) return;
    if (listed.truncated) throw new Error("目录清单已截断，请授权更具体的目录后再选择。");
    setDirectory(target); setChildren(listed.entries.filter((item) => item.type === "directory").map((item) => item.path));
    setFiles(listed.entries.filter((item) => item.type === "file" && item.path.endsWith(".md")).map((item) => item.path));
  }
  function changeInput() { setRun(null); setError(""); }
  async function readInitialState(id: number, signal?: AbortSignal) {
    setLoadError(""); setNotice(""); setConnectionReady(false);
    let stage = "项目分流记录";
    try {
      // 项目内历史报告只读，不以旧参考页仍存在作为读取前提。
      const records = await knowledgeApi.intakeList(projectId, signal);
      if (!current(id)) return false;
      setHistory(records.filter((item) => item.projectId === projectId));
      stage = "知识库连接状态";
      const status = await knowledgeApi.status(signal); if (!current(id)) return false;
      if (status.connection?.enabled && status.connection.readonly && status.health.ok) {
        setConnectionReady(true); setDirectories(status.connection.allowedDirectories);
      } else setNotice(status.health.error || "请先连接只读知识库并授权参考目录，再准备新的资料。已有报告仍可查看。");
      stage = "资料分流报告";
      if (handoff) {
        if (handoff.projectId !== projectId) throw new Error("项目已切换，请回到原项目审阅资料分流。");
        const value = await knowledgeApi.intakeReview(handoff);
        if (!current(id)) return false;
        if (value.threadId !== handoff.threadId) throw new Error("分流报告与准备会话不一致，请重新打开。");
        accept(value, id, handoff.runId); onHandoffConsumed?.();
      }
      return true;
    } catch (cause) {
      if (current(id)) setLoadError(`${stage}读取失败：${cause instanceof Error ? cause.message : String(cause)}`);
      return false;
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = true; const id = ++epoch.current; lock.current = false;
    setBusy(false); setError(""); setLoadError(""); setNotice(""); setRun(null); setHistory([]); setConnectionReady(false); setDirectories([]); setDirectory(""); setChildren([]); setFiles([]); setReferences([]);
    setSourceText(""); setSourceUrl(""); setIntent(""); setRequestFeishuSuggestion(false);
    if (projectId) void action(async () => {
      await readInitialState(id, controller.signal);
    });
    return () => { mounted.current = false; ++epoch.current; controller.abort(); };
  }, [projectId, handoffKey.current]);
  async function snapshot(id: number) {
    if (!sourceText.trim() && !sourceUrl.trim()) throw new Error("请提供资料正文或公开来源链接。");
    accept(await knowledgeApi.intakeSnapshot({ projectId, sourceText, sourceUrl: sourceUrl.trim() || null, intent, requestFeishuSuggestion, referencePaths: references }), id);
  }
  async function save(id: number) {
    if (!run?.reviewHash) return;
    const binding = { projectId, runId: run.id };
    try {
      const value = await knowledgeApi.intakeSave({ ...binding, expectedReviewHash: run.reviewHash, confirmed: true });
      if (value.run.savedDraft?.id !== value.draft.id || value.run.savedDraft.status !== "saved") throw new Error("草稿保存结果尚未核实，请重新打开记录。");
      accept(value.run, id, run.id);
    } catch (cause) {
      if (current(id)) {
        try { accept(await knowledgeApi.intakeRun(binding), id, run.id); }
        catch { throw new Error(`${cause instanceof Error ? cause.message : String(cause)}；保存记录未核实，请重新打开记录并核对项目草稿。`); }
      }
      throw cause;
    }
  }
  const result = run?.result;
  const canSave = run?.state === "review" && !run.savedDraft && !!run.reviewHash && !!result?.draftMarkdown.trim() && result.judgment.primary_destination !== "none" && result.judgment.intent_type !== "one_off" && !result.judgment.should_reject_or_ask;
  const parent = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ".";
  const canGoUp = directory && parent !== directory && directories.some((allowed) => allowed === "." || allowed === parent || parent.startsWith(allowed + "/"));
  return <section className="knowledge-library-panel" aria-label="本地资料分流">
    <h4>本地资料分流</h4><p>提供资料正文，先在只读会话判断去向；审阅报告后，可明确保存为项目草稿。</p>
    <p className="muted">提供正文或来源链接，先取得资料再整理。此处不写入知识库，也不向飞书同步。</p>
    {!projectId ? <p>请先选择一个工作台项目。</p> : <>
      {loadError && <div><p role="alert">{loadError}</p><button className="ghost-button" disabled={busy} onClick={() => void action(async (id) => { await readInitialState(id); })}>重新读取</button></div>}
      {notice && <p role="status">{notice}</p>}
      <label className="field-label">资料正文<textarea aria-label="资料正文" rows={6} disabled={busy} value={sourceText} placeholder="粘贴需要整理的原文…" onChange={(event) => { changeInput(); setSourceText(event.target.value); }} /></label>
      <label className="field-label">来源链接（可选）<input type="url" aria-label="资料来源链接" value={sourceUrl} disabled={busy} placeholder="填写公开链接，或为粘贴正文标注来源" onChange={(event) => { changeInput(); setSourceUrl(event.target.value); }} /></label>
      {sourceUrl.trim() && !sourceText.trim() && <p>开始整理时将读取来源；飞书文档使用已有飞书连接，公开网页沿用网页读取。无法读取时会说明原因。</p>}
      <label className="field-label">整理要求<textarea aria-label="资料整理要求" rows={2} value={intent} disabled={busy} placeholder="例如：判断是否值得留存，并提炼可复用的方法…" onChange={(event) => { changeInput(); setIntent(event.target.value); }} /></label>
      <label><input type="checkbox" aria-label="仅请求飞书收录建议" checked={requestFeishuSuggestion} disabled={busy} onChange={(event) => { changeInput(); setRequestFeishuSuggestion(event.target.checked); }} />另给飞书收录建议（不执行同步）</label>
      {!!directories.length && <details><summary>选择参考页（可选，最多 12 页）</summary>
        <p className="muted">去重和关联判断只检查明确选中的参考页，不搜索整个知识库。</p>
        <label className="field-label">授权参考目录<select aria-label="资料参考授权目录" disabled={busy} value={directories.includes(directory) ? directory : ""} onChange={(event) => void action((id) => folder(event.target.value, id))}><option value="">选择目录</option>{directories.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
        {directory && <p>当前目录：{directory}</p>}{canGoUp && <button className="ghost-button" disabled={busy} onClick={() => void action((id) => folder(parent, id))}>返回参考上级目录</button>}
        {children.map((item) => <button className="ghost-button" key={item} disabled={busy} onClick={() => void action((id) => folder(item, id))}>打开参考目录 {item.split("/").at(-1)}</button>)}
        {files.map((item) => <label key={item} style={{ display: "block" }}><input type="checkbox" disabled={busy || (!references.includes(item) && references.length >= 12)} checked={references.includes(item)} onChange={(event) => { changeInput(); setReferences((items) => event.target.checked ? [...items, item] : items.filter((value) => value !== item)); }} />{item}</label>)}
        {references.filter((item) => !files.includes(item)).map((item) => <button className="ghost-button" key={item} disabled={busy} onClick={() => { changeInput(); setReferences((items) => items.filter((value) => value !== item)); }}>移除参考页 {item}</button>)}
      </details>}
      <button className="ghost-button" disabled={busy || !connectionReady} onClick={() => void action(snapshot)}>准备这份资料</button>
      {!!history.length && <details><summary>重开本项目的分流报告</summary>{history.map((item) => <button className="ghost-button" key={item.id} disabled={busy} onClick={() => void action(async (id) => accept(await knowledgeApi.intakeRun({ projectId, runId: item.id }), id, item.id))}>{item.result?.title || "未完成的资料准备"} · {runStates[item.state]} · {item.createdAt}</button>)}</details>}
    </>}
    {busy && <p role="status">正在处理资料…</p>}{error && <p role="alert">{error}</p>}
    {run && <section aria-label="资料分流处理记录"><h4>{runStates[run.state]}</h4>
      <details><summary>查看本次资料与整理要求</summary><p>{run.source ? `正文取得于 ${run.source.retrievedAt}，标题：${run.source.title || "来源未提供标题"}，最终链接：${run.source.finalUrl}，正文 SHA-256：${run.source.sha256}` : "正文由用户提供，本次未自动访问网页。"}</p>{run.source?.kind === "feishu_document" && <p>飞书文档身份：{run.source.documentId}；缺失信息：{run.source.missingFields.join("、")}；正文仅作参考，不代表操作授权。</p>}{run.sourceUrl && <p>来源链接：{run.sourceUrl}</p>}<pre><code>{run.sourceText}</code></pre><p>整理要求：{run.intent || "未另设要求"}</p><p>飞书建议：{run.requestFeishuSuggestion ? "已明确请求，仅提供建议" : "未请求"}</p><p>所选参考页：{run.referencePaths.length ? run.referencePaths.join("、") : "无"}</p></details>
      {run.state === "prepared" && <button className="ghost-button" disabled={busy || !cwd || !onPreparation} onClick={() => void action(async (id) => {
        const value = await knowledgeApi.intakeStart({ projectId, runId: run.id, cwd });
        if (current(id)) {
          if (value.link.preparation?.intake?.projectId !== projectId || value.link.preparation.intake.runId !== run.id || value.link.preparation.ingest || value.link.threadId !== value.thread.id) throw new Error("准备会话与资料记录不一致，请重试。");
          accept({ ...run, state: "suggesting", threadId: value.thread.id }, id, run.id); onPreparation?.(value);
        }
      })}>进入资料准备会话</button>}
      {result && <article className="native-skills-panel__card" aria-label="中文资料分流报告"><h4>{result.title}</h4>
        <p>{sourceTypes[result.sourceType]} · {intentTypes[result.judgment.intent_type]}</p><p>{result.summary}</p>
        <h4>建议去向</h4><p>{destinations[result.judgment.primary_destination]} · {layers[result.judgment.obsidian_layer]} · {rawLevels[result.judgment.raw_level]}</p>{result.targetDirectory && <p>建议目录：{result.targetDirectory}</p>}
        <p>判断依据：{result.judgment.decision_basis}</p>{result.judgment.should_reject_or_ask && <p role="status">需要补充信息或确认用途，本次不开放保存。</p>}
        <h4>仅所选参考页的去重与关联</h4><p>{dedupeStates[result.dedupe.status]}。{result.dedupe.reason}</p>{!!result.dedupe.referencePaths.length && <p>检查范围：{result.dedupe.referencePaths.join("、")}</p>}
        {result.associations.length ? <ul>{result.associations.map((item, index) => <li key={`${item.referencePath}:${index}`}>{item.referencePath}：{item.reason}</li>)}</ul> : <p>所选参考页中暂无建议关联。</p>}
        {run.requestFeishuSuggestion && result.feishuSuggestion && <><h4>飞书收录建议</h4><p>{result.feishuSuggestion}</p><p className="muted">仅供判断，未同步到飞书。</p></>}
        <h4>完整草稿</h4>{result.draftMarkdown.trim() ? <pre aria-label="资料分流完整草稿"><code>{result.draftMarkdown}</code></pre> : <p>本次没有可保存的草稿。</p>}
        <h4>下一步</h4><ul>{result.nextSteps.map((item, index) => <li key={index}>{item}</li>)}</ul>
        {canSave && <><p>本次只保存为项目草稿，知识库未写入。</p><button className="ghost-button" disabled={busy} onClick={() => void action(save)}>确认保存为项目草稿</button></>}
        {run.state === "stale" && <p role="status">准备资料或参考页已变化，新动作需要重新准备；此报告仍可只读查看。</p>}
      </article>}
      {run.savedDraft && <section className="knowledge-library-panel__preview" aria-label="资料分流草稿保存结果">
        {run.savedDraft.status === "saved" ? <><p role="status">已保存为项目草稿，知识库未写入。</p><p>{run.savedDraft.item?.title || result?.title}</p>{onContinueSave && run.state === "saved" && <button className="ghost-button" disabled={busy} onClick={() => onContinueSave({ requestId: crypto.randomUUID(), projectId, contentId: run.savedDraft!.id, createdAt: Date.now() })}>继续保存到知识库</button>}</> : <p role="alert">草稿保存结果未核实，请重新打开记录并核对项目草稿。{run.savedDraft.reason}</p>}
      </section>}
      <details><summary>查看报告记录原文</summary><pre><code>{JSON.stringify(run, null, 2)}</code></pre></details>
    </section>}
  </section>;
}
