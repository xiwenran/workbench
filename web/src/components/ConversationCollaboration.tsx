import { useCallback, useEffect, useRef, useState } from "react";
import type { CollaborationContract, CollaborationPreview, CollaborationQuestion, CollaborationSnapshot, CollaborationTask } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { ConversationOutcomePanel, ConversationOutcomeHistory } from "./ConversationOutcome.js";

export const emptyCollaboration = (): CollaborationSnapshot => ({ tasks: [], messages: [], questions: [] });
export function collaborationExecutor(tasks: CollaborationTask[], threadId: string) {
  return tasks.find(task => task.executorThreadId === threadId);
}
export function collaborationState(task: CollaborationTask): string {
  if (task.executionState === "ended") return task.reviewState === "accepted" ? "已核对完成" : task.reviewState === "rejected" ? "核对未通过" : "待核对";
  return ({ queued: "等待执行", starting: "正在创建", running: "执行中", waiting_confirmation: "等待回答", stopping: "正在停止", stopped: "已停止", blocked: "受阻", unknown: "结果待核实" })[task.executionState];
}
type Operation = { operationId: string; state: "pending" | "done" | "unknown" | "rejected"; error?: string; stopTarget?: { taskId: string; generation: number; turnId: string } };
type Journal = Record<string, Operation>;
const journals = new Map<string, Journal>();
const drafts = new Map<string, string>();
const preparedPreviews = new Map<string, CollaborationPreview>();
const storageKey = (threadId: string) => `workbench.collaboration:${threadId}`;
function readJournal(threadId: string): Journal {
  if (journals.has(threadId)) return journals.get(threadId)!;
  const raw = window.localStorage.getItem(storageKey(threadId));
  const value: Journal = raw ? JSON.parse(raw) : {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("协作操作记录无法读取，请先核对本地记录。");
  for (const entry of Object.values(value)) {
    if (!entry || typeof entry.operationId !== "string" || !["pending", "done", "unknown", "rejected"].includes(entry.state)) throw new Error("协作操作记录格式错误，请先核对本地记录。");
    if (entry.state === "pending") entry.state = "unknown";
  }
  journals.set(threadId, value);
  return value;
}
function saveJournal(threadId: string, journal: Journal) {
  window.localStorage.setItem(storageKey(threadId), JSON.stringify(journal));
}
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const lines = (value: string) => value.split("\n").map(line => line.trim()).filter(Boolean);
const blankContract = (): CollaborationContract => ({ name: "", goal: "", references: [], writableFiles: [], completionCriteria: [], resultLocations: [] });
const submittedContract = (contract: CollaborationContract): CollaborationContract => ({ ...contract,
  references: lines(contract.references.join("\n")), writableFiles: lines(contract.writableFiles.join("\n")),
  completionCriteria: lines(contract.completionCriteria.join("\n")), resultLocations: lines(contract.resultLocations.join("\n")) });
type HandoffDraft = { action: "executor-handoff" | "controller-handoff"; taskId?: string; expectedRevision?: number; summary: string; nextStep: string; unresolved: string };
export function validCollaborationContract(contract: CollaborationContract) {
  return Boolean(contract.name.trim() && contract.goal.trim() && contract.completionCriteria.some(value => value.trim()));
}
export function useCollaboration(threadId: string, enabled: boolean, revision: number) {
  const [state, setState] = useState<{ threadId: string; snapshot: CollaborationSnapshot; error: string; loading: boolean }>({ threadId: "", snapshot: emptyCollaboration(), error: "", loading: false });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!threadId || !enabled) return;
    let current = true;
    const abort = new AbortController();
    setState(old => ({ threadId, snapshot: old.threadId === threadId ? old.snapshot : emptyCollaboration(), error: "", loading: true }));
    void conversationApi.readCollaboration(threadId, abort.signal).then(snapshot => {
      if (current) setState({ threadId, snapshot, error: "", loading: false });
    }).catch(cause => { if (current) setState(old => ({ ...old, error: errorText(cause), loading: false })); });
    return () => { current = false; abort.abort(); };
  }, [threadId, enabled, revision, reload]);
  return { snapshot: state.threadId === threadId && enabled ? state.snapshot : emptyCollaboration(), error: state.threadId === threadId ? state.error : "", loading: state.threadId !== threadId || state.loading, refresh: () => setReload(value => value + 1) };
}

function SharedQuestion({ question, pending, onAnswer }: { question: CollaborationQuestion; pending: boolean; onAnswer: (answers: Record<string, { answers: string[] }>) => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => JSON.parse(drafts.get(`question:${question.questionId}`) || "{}"));
  const answer = (id: string, value: string) => { const next = { ...answers, [id]: value }; setAnswers(next); drafts.set(`question:${question.questionId}`, JSON.stringify(next)); };
  const questions = question.questions.map(value => value && typeof value === "object" ? value as Record<string, unknown> : {});
  const valid = questions.length > 0 && questions.every(value => typeof value.id === "string" && typeof value.question === "string");
  return <section className="conversation__collaboration-question" aria-label="协作共同问题" data-question-id={question.questionId}>
    <strong>需要回答</strong>
    {valid ? questions.map(value => {
      const id = value.id as string;
      const options = Array.isArray(value.options) ? value.options.filter(option => option && typeof option.label === "string") as { label: string; description?: string }[] : [];
      return <fieldset key={id}><legend>{String(value.question)}</legend>
        {options.length > 0 && <WorkbenchSelect label={String(value.header || value.question)} value={answers[id] ?? ""} options={[{ value: "", label: "请选择" }, ...options.map(option => ({ value: option.label, label: option.label }))]} onChange={value => answer(id, value)} disabled={pending || question.state !== "open"} />}
        {(options.length === 0 || value.isOther === true) && <input type={value.isSecret === true ? "password" : "text"} aria-label={`${String(value.header || id)}的回答`} disabled={pending || question.state !== "open"} value={answers[id] ?? ""} onChange={event => answer(id, event.target.value)} />}
      </fieldset>;
    }) : <p role="alert">问题格式无法识别，请核对原会话。</p>}
    {question.state === "open" ? <button disabled={pending || !valid || questions.some(value => !answers[String(value.id)]?.trim())} onClick={() => onAnswer(Object.fromEntries(questions.map(value => [String(value.id), { answers: [answers[String(value.id)].trim()] }])))}>提交回答</button> : <p>{question.state === "answered" ? "已回答" : question.state === "stale" ? "问题已失效" : question.state === "unknown" ? "回答结果待核实" : "回答已记录，等待送达"}</p>}
  </section>;
}

export function ConversationCollaboration({ threadId, snapshot, loading, error, executor, canCreate, onRefresh, onOpen, onCaptureOutcome }: {
  threadId: string; snapshot: CollaborationSnapshot; loading: boolean; error: string; executor: boolean; canCreate: boolean; onRefresh: () => void; onOpen: (threadId: string, cwd: string) => void;
  onCaptureOutcome?: (record: import("@core/conversation-outcome.js").ConversationOutcome) => void;
}) {
  const [contractOpen, setContractOpen] = useState(false);
  const [handoff, setHandoff] = useState<HandoffDraft | null>(null);
  const [handoffPreview, setHandoffPreview] = useState<CollaborationPreview | null>(null);
  const [contract, setContract] = useState<CollaborationContract>(() => {
    const saved = drafts.get(`${threadId}:contract`);
    return saved ? JSON.parse(saved) : blankContract();
  });
  const [preview, setPreview] = useState<CollaborationPreview | null>(() => JSON.parse(drafts.get(`${threadId}:preview`) || "null"));
  const [draftId, setDraftId] = useState(() => { const id = drafts.get(`${threadId}:draftId`) || crypto.randomUUID(); drafts.set(`${threadId}:draftId`, id); return id; });
  const [operationError, setOperationError] = useState("");
  const [operationRevision, setOperationRevision] = useState(0);
  const [outcomeRevision, setOutcomeRevision] = useState(0);
  const loadOutcomes = useCallback(() => conversationApi.listCollaborationOutcomes(threadId), [threadId]);
  const [supplements, setSupplements] = useState<Record<string, string>>(() => JSON.parse(drafts.get(`${threadId}:supplements`) || "{}"));
  const [reviewTask, setReviewTask] = useState<string | null>(null);
  const [evidenceRead, setEvidenceRead] = useState(false);
  const [evidence, setEvidence] = useState("");
  const live = useRef(true);
  const busy = useRef(new Set<string>());
  const journal = useRef<Journal>({});
  const journalError = useRef("");
  useEffect(() => { live.current = true; try { journal.current = readJournal(threadId); setOperationRevision(value => value + 1); } catch (cause) { journalError.current = errorText(cause); setOperationError(journalError.current); } return () => { live.current = false; }; }, [threadId]);
  const pending = (key: string) => Boolean(journalError.current || busy.current.has(key) || Object.values(journal.current).some(entry => entry.state === "unknown") || (["done", "pending"].includes(journal.current[key]?.state) || journal.current[key]?.state === "rejected" && !key.startsWith("prepare:") && !key.startsWith("handoff-prepare:")));
  async function run<T,>(key: string, action: (operationId: string) => Promise<T>, complete?: (value: T) => void, stopTarget?: Operation["stopTarget"]) {
    if (pending(key)) return;
    busy.current.add(key);
    const entry = journal.current[key] ?? { operationId: crypto.randomUUID(), state: "pending" as const };
    journal.current[key] = entry;
    if (stopTarget) entry.stopTarget = stopTarget;
    try { entry.state = "pending"; saveJournal(threadId, journal.current); }
    catch (cause) { busy.current.delete(key); journalError.current = errorText(cause); setOperationError(`操作记录保存失败：${journalError.current}`); return; }
    setOperationRevision(value => value + 1); setOperationError("");
    try {
      const result = await action(entry.operationId);
      entry.state = "done"; entry.error = undefined;
      saveJournal(threadId, journal.current);
      if (live.current) { complete?.(result); onRefresh(); }
    } catch (cause) {
      const message = errorText(cause);
      // 来源、输入与版本拒绝有明确结果；服务不可用和断线仍须核对副作用。
      const status = cause && typeof cause === "object" && "status" in cause ? Number(cause.status) : undefined;
      entry.state = key.startsWith("prepare:") || key.startsWith("handoff-prepare:") || status && [400, 403, 409].includes(status) ? "rejected" : "unknown";
      entry.error = message;
      try { saveJournal(threadId, journal.current); } catch (saveCause) { journalError.current = errorText(saveCause); }
      if (live.current) { setOperationError(`${entry.state === "unknown" ? "结果未知，请刷新核对。" : "操作失败："}${message}`); onRefresh(); }
    } finally { busy.current.delete(key); if (live.current) setOperationRevision(value => value + 1); }
  }
  const unknown = Object.values(journal.current).filter(entry => entry.state === "unknown");
  useEffect(() => {
    let changed = false;
    for (const [key, entry] of Object.entries(journal.current)) {
      if (entry.state !== "unknown") continue;
      const delivered = snapshot.messages.some(message => message.operationId === entry.operationId && message.status === "delivered");
      const answered = snapshot.questions.some(question => question.answerOperationId === entry.operationId && question.state === "answered");
      const created = key.startsWith("confirm:") && snapshot.tasks.some(task => key === `confirm:${task.previewId}` && task.creationOperationId === entry.operationId && task.executorThreadId && task.executionState !== "unknown");
      const stopped = entry.stopTarget && snapshot.tasks.some(task => task.taskId === entry.stopTarget!.taskId &&
        task.stopOperation?.operationId === entry.operationId && task.stopOperation.generation === entry.stopTarget!.generation &&
        task.stopOperation.turnId === entry.stopTarget!.turnId && task.stopOperation.settled);
      const transferred = snapshot.handoffs?.some(value => key === `confirm:${value.previewId}` && value.transfer?.operationId === entry.operationId && value.transfer.state === "completed");
      const failedTransfer = snapshot.handoffs?.some(value => key === `confirm:${value.previewId}` && value.transfer?.operationId === entry.operationId && value.transfer.state === "failed");
      if (failedTransfer) { entry.state = "rejected"; changed = true; }
      else if (delivered || answered || created || stopped || transferred) { entry.state = "done"; entry.error = undefined; changed = true; }
    }
    if (changed) {
      try { saveJournal(threadId, journal.current); setOperationError(""); setOperationRevision(value => value + 1); }
      catch (cause) { journalError.current = errorText(cause); setOperationError(`操作记录保存失败：${journalError.current}`); }
    }
  }, [snapshot, threadId]);
  const updateContract = (key: keyof CollaborationContract, value: string) => {
    const next = { ...contract, [key]: key === "name" || key === "goal" ? value : value.split("\n") };
    setContract(next); drafts.set(`${threadId}:contract`, JSON.stringify(next)); setPreview(null); drafts.set(`${threadId}:preview`, "null");
  };
  const supplement = (taskId: string, value: string) => { const next = { ...supplements, [taskId]: value }; setSupplements(next); drafts.set(`${threadId}:supplements`, JSON.stringify(next)); };
  const prepareKey = `prepare:${draftId}:${JSON.stringify(contract)}`;
  return <section className="conversation__collaboration" aria-label="独立协作" data-operation-revision={operationRevision}>
    {canCreate && <button className="ghost-button" onClick={() => setContractOpen(true)}>新建独立协作任务</button>}
    {canCreate && <button className="ghost-button" onClick={() => { setHandoff({ action: "controller-handoff", summary: "", nextStep: "", unresolved: "" }); setHandoffPreview(null); }}>移交主控</button>}
    {(loading || error) && <p role={error ? "alert" : "status"}>{error ? `协作记录读取失败：${error}` : "正在读取协作记录…"}</p>}
    {(error || operationError || unknown.length > 0) && <button onClick={onRefresh}>刷新核对状态</button>}
    {operationError && <p role="alert">{operationError}</p>}
    {unknown.map(entry => <p className="conversation__collaboration-unknown" key={entry.operationId}>操作结果待核实：{entry.operationId}{entry.error && ` · ${entry.error}`}</p>)}
    {snapshot.tasks.map(task => {
      const sendKey = `send:${task.taskId}:${task.revision}:${supplements[task.taskId] ?? ""}`;
      const stopKey = `stop:${task.taskId}:${task.revision}:${task.currentTurnId}`;
      const otherThread = task.executorThreadId === threadId ? task.controllerThreadId : task.executorThreadId;
      return <article className="conversation__collaboration-task" key={task.taskId} data-task-id={task.taskId}>
        <header><strong>{task.contract.name}</strong><span>{collaborationState(task)}</span></header>
        <p>{task.contract.goal}</p>
        <div className="conversation__collaboration-actions">
          {otherThread && <button onClick={() => onOpen(otherThread, task.cwd)}>{executor ? "打开主会话" : "打开执行会话"}</button>}
          {task.currentTurnId && ["running", "waiting_confirmation"].includes(task.executionState) && <button disabled={pending(stopKey)} onClick={() => void run(stopKey, operationId => conversationApi.stopCollaboration(threadId, task.taskId, { operationId, expectedRevision: task.revision, expectedTurnId: task.currentTurnId! }), undefined, { taskId: task.taskId, generation: task.generation, turnId: task.currentTurnId! })}>停止任务</button>}
          {task.reviewState === "needs_review" && !executor && <button onClick={() => { setReviewTask(task.taskId); setEvidence(task.evidenceRefs.join("\n")); setEvidenceRead(false); }}>查看证据并核对</button>}
          {!executor && ["ended", "stopped", "blocked"].includes(task.executionState) && <button onClick={() => { setHandoff({ action: "executor-handoff", taskId: task.taskId, expectedRevision: task.revision, summary: task.result ?? "", nextStep: "", unresolved: "" }); setHandoffPreview(null); }}>交给新会话继续</button>}
        </div>
        {task.error && <p role="alert">{task.error}</p>}
        <details><summary>任务范围与完成条件</summary><p>材料：{task.contract.references.join("、")}</p><p>可改文件：{task.contract.writableFiles.join("、") || "只读"}</p><p>完成条件：{task.contract.completionCriteria.join("；")}</p><p>结果位置：{task.contract.resultLocations.join("、")}</p></details>
        <label>{executor ? "补充本任务要求" : "向执行会话补充要求"}<textarea value={supplements[task.taskId] ?? ""} onChange={event => supplement(task.taskId, event.target.value)} /></label>
        <button disabled={pending(sendKey) || !supplements[task.taskId]?.trim() || ["starting", "stopping", "unknown"].includes(task.executionState)} onClick={() => { const text = supplements[task.taskId].trim(); void run(sendKey, operationId => conversationApi.sendCollaboration(threadId, task.taskId, { operationId, expectedRevision: task.revision, contractHash: task.contractHash, text }), () => supplement(task.taskId, "")); }}>发送补充</button>
        {!executor && task.reviewState === "accepted" && <ConversationOutcomePanel key={`${task.taskId}:${task.generation}:${task.revision}`} canSave={Boolean(task.projectId)} prepare={(operationId, notes) => conversationApi.prepareCollaborationOutcome(threadId, task.taskId, { operationId, notes, expectedRevision: task.revision })} save={preview => conversationApi.saveCollaborationOutcome(threadId, task.taskId, { expectedRevision: task.revision, outcomeId: preview.outcome.id, expectedHash: preview.outcome.contentSha256, confirmed: true })} onSaved={() => { setOutcomeRevision(value => value + 1); onRefresh(); }} onCapture={onCaptureOutcome} />}
      </article>;
    })}
    {snapshot.messages.map(message => {
      const task = snapshot.tasks.find(task => task.taskId === message.taskId);
      return <article className="conversation__collaboration-message" key={message.messageId}><button disabled={!task} onClick={() => task && onOpen(message.source.threadId, task.cwd)}>来自{message.source.actor === "user" ? "用户" : message.source.actor === "agent" ? message.source.threadId === task?.executorThreadId ? "执行者" : message.source.threadId === task?.controllerThreadId ? "主会话 AI" : "AI" : "系统"} · {message.source.threadId === threadId ? "当前会话" : "关联会话"}</button><p>{message.body}</p><small>{({ recorded: "已记录", sending: "正在投递", delivered: "已送达", unknown: "送达待核实", failed: "投递失败" })[message.status]}</small></article>;
    })}
    {snapshot.questions.map(question => { const key = `answer:${question.questionId}:${question.revision}`; return <SharedQuestion key={`${question.questionId}:${question.revision}`} question={question} pending={pending(key)} onAnswer={answers => void run(key, operationId => conversationApi.answerCollaboration(threadId, question.questionId, { operationId, expectedRevision: question.revision, answers }))} />; })}
    {snapshot.handoffs?.filter(value => value.transfer).map(value => <section key={value.previewId} aria-label="会话交接状态"><p>{value.action === "controller-handoff" ? "主控交接" : "执行交接"}：{value.transfer!.state === "completed" ? "已接收" : value.transfer!.state === "failed" ? "未完成" : value.transfer!.state === "unknown" ? "结果待核实" : "正在接收"}</p>{value.transfer!.state === "completed" && value.transfer!.candidateThreadId && <button onClick={() => onOpen(value.transfer!.candidateThreadId!, value.cwd)}>打开接续会话</button>}</section>)}
    {!executor && <ConversationOutcomeHistory load={loadOutcomes} revision={outcomeRevision} onCapture={onCaptureOutcome} />}
    {handoff && <WorkbenchModal label={handoff.action === "controller-handoff" ? "移交主控" : "交给新会话继续"} onClose={() => setHandoff(null)}><div className="conversation__collaboration">
      <p>{handoff.action === "controller-handoff" ? "原主控须先结束当前回合。新主控接管现有任务，权限收窄到当前项目，网络和外部服务关闭。" : "原执行者须先结束或停止。接续会话保持同一任务和原文件范围，原结果继续保留。"}</p>
      {([['summary', '当前进度与必要现场'], ['nextStep', '下一步'], ['unresolved', '结果未确定的操作（每行一项，可留空）']] as const).map(([key, label]) => <label key={key}>{label}<textarea aria-label={label} value={handoff[key]} disabled={Boolean(handoffPreview)} onChange={event => { setHandoff({ ...handoff, [key]: event.target.value }); setHandoffPreview(null); }} /></label>)}
      {handoffPreview ? <><p>接续目录：{handoffPreview.cwd}。将重新核对材料指纹与原执行状态。</p>
        <button onClick={() => setHandoffPreview(null)}>返回修改接续信息</button>
        <button disabled={pending(`confirm:${handoffPreview.previewId}`) || Date.now() >= handoffPreview.expiresAt} onClick={() => void run(`confirm:${handoffPreview.previewId}`, operationId => conversationApi.confirmCollaboration(threadId, { operationId, previewId: handoffPreview.previewId, expectedContractHash: handoffPreview.contractHash, confirmed: true }), result => { setHandoff(null); const id = result.kind === "controller-handoff" ? result.controllerThreadId : result.executorThreadId; if (id) onOpen(id, handoffPreview.cwd); })}>确认创建并接续</button>
      </> : <button disabled={!handoff.summary.trim() || !handoff.nextStep.trim() || pending(`handoff-prepare:${JSON.stringify(handoff)}`)} onClick={() => void run(`handoff-prepare:${JSON.stringify(handoff)}`, operationId => conversationApi.prepareCollaboration(threadId, { action: handoff.action, operationId, ...(handoff.taskId ? { taskId: handoff.taskId, expectedRevision: handoff.expectedRevision } : {}), summary: handoff.summary, nextStep: handoff.nextStep, unresolvedOperations: lines(handoff.unresolved) }), value => setHandoffPreview(value))}>核对接续范围</button>}
      {operationError && <p role="alert">{operationError}</p>}
    </div></WorkbenchModal>}
    {contractOpen && <WorkbenchModal label="创建并派发独立协作任务" onClose={() => setContractOpen(false)}><div className="conversation__collaboration">
      <p>确认后会在当前项目创建一个执行会话，并按以下范围派发任务。</p>
      <p>可改文件留空表示只读任务。</p>
      {([['name', '任务名称'], ['goal', '目标'], ['references', '材料（每行一项）'], ['writableFiles', '可改文件（每行一个）'], ['completionCriteria', '完成条件（每行一项）'], ['resultLocations', '结果位置（每行一个）']] as const).map(([key, label]) => <label key={key}>{label}<textarea aria-label={label} disabled={!!preview} value={Array.isArray(contract[key]) ? (contract[key] as string[]).join("\n") : contract[key] as string} onChange={event => updateContract(key, event.target.value)} /></label>)}
      {preview ? <><p>将创建并派发：{preview.contract.name}。执行目录：{preview.cwd}。</p><button onClick={() => { setPreview(null); drafts.set(`${threadId}:preview`, "null"); const next = crypto.randomUUID(); setDraftId(next); drafts.set(`${threadId}:draftId`, next); }}>返回修改</button><button disabled={Date.now() >= preview.expiresAt || pending(`confirm:${preview.previewId}`)} onClick={() => void run(`confirm:${preview.previewId}`, operationId => conversationApi.confirmCollaboration(threadId, { operationId, previewId: preview.previewId, expectedContractHash: preview.contractHash, confirmed: true }), () => { setContractOpen(false); setPreview(null); setContract(blankContract()); drafts.set(`${threadId}:preview`, "null"); drafts.set(`${threadId}:contract`, JSON.stringify(blankContract())); const next = crypto.randomUUID(); setDraftId(next); drafts.set(`${threadId}:draftId`, next); })}>确认创建并派发</button></> : <button disabled={!validCollaborationContract(contract) || (pending(prepareKey) && !preparedPreviews.has(`${threadId}:${prepareKey}`))} onClick={() => { const cached = preparedPreviews.get(`${threadId}:${prepareKey}`); if (cached) { setPreview(cached); drafts.set(`${threadId}:preview`, JSON.stringify(cached)); return; } void run(prepareKey, operationId => conversationApi.prepareCollaboration(threadId, { operationId, contract: submittedContract(contract) }), value => { preparedPreviews.set(`${threadId}:${prepareKey}`, value); setPreview(value); drafts.set(`${threadId}:preview`, JSON.stringify(value)); }); }}>核对任务范围</button>}
      {operationError && <p role="alert">{operationError}</p>}
    </div></WorkbenchModal>}
    {reviewTask && <WorkbenchModal label="核对执行结果" onClose={() => setReviewTask(null)}><div className="conversation__collaboration">
      <p>{snapshot.tasks.find(task => task.taskId === reviewTask)?.result || "请打开执行会话，查看实际产物与证据后核对。"}</p>
      {snapshot.tasks.find(task => task.taskId === reviewTask)?.executorThreadId && <button onClick={() => { const task = snapshot.tasks.find(task => task.taskId === reviewTask)!; onOpen(task.executorThreadId!, task.cwd); }}>打开执行会话查看证据</button>}
      <label>证据位置（每行一项）<textarea aria-label="证据位置" value={evidence} onChange={event => setEvidence(event.target.value)} /></label>
      <label><input type="checkbox" checked={evidenceRead} onChange={event => setEvidenceRead(event.target.checked)} />已打开并查看实际产物与证据</label>
      {[false, true].map(accepted => { const task = snapshot.tasks.find(task => task.taskId === reviewTask); const key = `verify:${reviewTask}:${task?.revision}`; return <button key={String(accepted)} disabled={!task || !evidenceRead || !lines(evidence).length || pending(key)} onClick={() => task && void run(key, operationId => conversationApi.verifyCollaboration(threadId, task.taskId, { operationId, expectedRevision: task.revision, accepted, evidenceRefs: lines(evidence) }), () => setReviewTask(null))}>{accepted ? "核对完成" : "核对未通过"}</button>; })}
    </div></WorkbenchModal>}
  </section>;
}
