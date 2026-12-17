import { useState } from "react";
import type { ConversationApprovalInput } from "@core/conversation-types.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export type ApprovalRequest = { requestId: string; connectionNonce: string; method: string; params: Record<string, unknown> };
type Reply = ConversationApprovalInput & { action?: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
const commandMethods = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval"]);
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asText = (value: unknown): string => typeof value === "string" ? value : "";

export function ConversationApproval({ approval, onRespond }: { approval: ApprovalRequest; onRespond: (reply: Reply) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [localError, setLocalError] = useState("");
  const params = approval.params;
  async function submit(reply: Reply) {
    if (busy) return;
    setBusy(true);
    setLocalError("");
    try { await onRespond(reply); }
    catch (cause) { setLocalError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const header = <><strong>需要你确认</strong><p>{asText(params.reason) || asText(params.message) || approval.method}</p></>;
  const legacy = approval.method === "execCommandApproval" || approval.method === "applyPatchApproval";
  if (commandMethods.has(approval.method)) return <div className="conversation__approval" role="group" aria-label="需要确认">
    {header}<pre>{JSON.stringify(params, null, 2)}</pre>
    <button disabled={busy} onClick={() => void submit({ decision: legacy ? "abort" : "decline" })}>拒绝</button>
    <button disabled={busy} onClick={() => void submit({ decision: legacy ? "approved" : "accept" })}>批准本次</button>
    {localError && <p role="alert">提交失败：{localError}</p>}
  </div>;
  if (approval.method === "item/permissions/requestApproval") {
    const permissions = asRecord(params.permissions);
    return <div className="conversation__approval" role="group" aria-label="权限确认">
      {header}<p>请求工作目录：{asText(params.cwd) || "未提供"}</p><pre>{JSON.stringify(permissions, null, 2)}</pre>
      <button disabled={busy} onClick={() => void submit({ permissions: {}, scope: "turn" })}>拒绝</button>
      <button disabled={busy} onClick={() => void submit({ permissions, scope: "turn" })}>批准本次请求范围</button>
      {localError && <p role="alert">提交失败：{localError}</p>}
    </div>;
  }
  if (approval.method === "mcpServer/elicitation/request") {
    const mode = asText(params.mode);
    const schema = asRecord(params.requestedSchema);
    const properties = asRecord(schema.properties);
    const required = Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : [];
    const fields = Object.entries(properties).map(([name, raw]) => [name, asRecord(raw)] as const);
    const schemaKeys = new Set(["$schema", "type", "properties", "required"]);
    const fieldKeys = new Set(["type", "title", "description", "enum"]);
    const supported = mode === "form" && schema.type === "object" && fields.length > 0 &&
      Object.keys(schema).every((key) => schemaKeys.has(key)) && required.every((name) => name in properties) && fields.every(([, field]) =>
      ["string", "number", "integer", "boolean"].includes(asText(field.type)) &&
      Object.keys(field).every((key) => fieldKeys.has(key)) &&
      (field.enum === undefined || (field.type === "string" && Array.isArray(field.enum) && field.enum.every((value) => typeof value === "string"))));
    const url = asText(params.url);
    const safeUrl = /^https?:\/\//i.test(url) ? url : "";
    return <div className="conversation__approval" role="group" aria-label="工具请求填写信息">
      <strong>{asText(params.serverName) || "工具"} 请求信息</strong><p>{asText(params.message) || asText(params.description)}</p>
      {mode === "url" && safeUrl && <p><a href={safeUrl} target="_blank" rel="noopener noreferrer">打开工具提供的验证页面</a></p>}
      {supported && fields.map(([name, field]) => <label className="conversation__approval-field" key={name}>{asText(field.title) || name}{required.includes(name) ? "（必填）" : ""}
        {field.type === "boolean" ? <input type="checkbox" checked={form[name] === true} onChange={(event) => setForm((current) => ({ ...current, [name]: event.target.checked }))} />
          : Array.isArray(field.enum) ? <WorkbenchSelect label={asText(field.title) || name} value={asText(form[name])} options={[{ value: "", label: "请选择" }, ...field.enum.map((choice) => ({ value: choice as string, label: choice as string }))]} onChange={(value) => setForm((current) => ({ ...current, [name]: value }))} />
          : <input type={field.format === "password" ? "password" : field.type === "number" || field.type === "integer" ? "number" : "text"} value={asText(form[name])} onChange={(event) => setForm((current) => ({ ...current, [name]: event.target.value }))} />}
      </label>)}
      {!supported && <p>此类表单暂不支持在工作台填写。可取消本次请求后，在原生客户端重新执行相关任务。</p>}
      <button disabled={busy} onClick={() => void submit({ action: "cancel" })}>取消请求</button>
      {supported && <button disabled={busy || required.some((name) => !form[name] && form[name] !== false)} onClick={() => void submit({ action: "accept", content: Object.fromEntries(fields.filter(([name]) => form[name] !== undefined && form[name] !== "").map(([name, field]) => [name, field.type === "number" || field.type === "integer" ? Number(form[name]) : form[name]])) })}>提交信息</button>}
      {localError && <p role="alert">提交失败：{localError}</p>}
    </div>;
  }
  return <div className="conversation__approval" role="group" aria-label="暂不支持的请求">{header}<p>此请求类型暂不能在工作台中处理。可停止当前回合，再在原生客户端重新执行相关任务。</p></div>;
}

export function ConversationQuestion({ approval, active, onRespond }: {
  approval: ApprovalRequest;
  active: boolean;
  onRespond: (reply: ConversationApprovalInput) => Promise<void>;
}) {
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const questions = (Array.isArray(approval.params.questions) ? approval.params.questions.map(asRecord) : []).map((q) => ({
    id: asText(q.id),
    header: asText(q.header),
    question: asText(q.question),
    options: Array.isArray(q.options) ? q.options.map(asRecord).filter((option) => asText(option.label).trim()) : [],
    other: q.isOther === true,
    secret: q.isSecret === true,
  }));
  const valid = questions.length > 0 && questions.every((q) => q.id && q.question) && new Set(questions.map(q => q.id)).size === questions.length;
  const answer = (q: (typeof questions)[number]) => choices[q.id] === -1 || !q.options.length
    ? text[q.id]?.trim() : asText(q.options[choices[q.id]]?.label);
  const canSubmit = valid && questions.every((q) => answer(q));
  async function submit() {
    if (busy || !canSubmit) return;
    setBusy(true);
    setError("");
    try {
      await onRespond({ answers: Object.fromEntries(questions.map((q) => [q.id, { answers: [answer(q)!] }])) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const close = () => { if (!busy) setOpen(false); };
  return <div className="conversation__question-pending">
    <span role="status">当前会话有待回答的问题</span>
    <button type="button" className="ghost-button" onClick={() => setOpen(true)}>回答问题</button>
    {active && open && <WorkbenchModal compact label="回答问题" onClose={close}>
      <form className="conversation-question" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {valid ? questions.map((q) => <fieldset key={q.id} disabled={busy}>
          <legend>{q.header || q.question}</legend>
          {q.header && q.header !== q.question && <p className={q.id.startsWith("echo_write_") ? "conversation-question__write-preview" : undefined}>{q.question}</p>}
          {q.options.map((option, index) => <label className="conversation-question__option" key={index}>
            <input type="radio" name={q.id} checked={choices[q.id] === index} onChange={() => setChoices(current => ({ ...current, [q.id]: index }))} />
            <span>{asText(option.label)}{asText(option.description) && <small>{asText(option.description)}</small>}</span>
          </label>)}
          {q.options.length > 0 && q.other && <label className="conversation-question__option">
            <input type="radio" name={q.id} checked={choices[q.id] === -1} onChange={() => setChoices(current => ({ ...current, [q.id]: -1 }))} />
            <span>其他</span>
          </label>}
          {(!q.options.length || (q.other && choices[q.id] === -1)) && <input className="conversation-question__text"
            type={q.secret ? "password" : "text"} autoComplete="off" aria-label={`${q.header || q.question}的回答`} placeholder="输入回答"
            value={text[q.id] ?? ""} onChange={event => { const value = event.target.value; setText(current => ({ ...current, [q.id]: value })); }} />}
        </fieldset>) : <p>问题格式无法识别。可停止当前回合后重新执行任务。</p>}
        {error && <p role="alert">提交失败：{error}</p>}
        <footer className="workbench-modal__actions"><button type="button" className="ghost-button" disabled={busy} onClick={close}>稍后回答</button><button type="submit" className="primary-button" disabled={busy || !canSubmit}>{busy ? "正在提交…" : "提交回答"}</button></footer>
      </form>
    </WorkbenchModal>}
  </div>;
}
