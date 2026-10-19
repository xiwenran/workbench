import { useState } from "react";
import type { ConversationApprovalInput } from "@core/conversation-types.js";

export type ApprovalRequest = { requestId: string; connectionNonce: string; method: string; params: Record<string, unknown> };
type Reply = ConversationApprovalInput & { action?: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
const commandMethods = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval"]);
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asText = (value: unknown): string => typeof value === "string" ? value : "";

export function ConversationApproval({ approval, onRespond }: { approval: ApprovalRequest; onRespond: (reply: Reply) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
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
  if (approval.method === "item/tool/requestUserInput") {
    const questions = Array.isArray(params.questions) ? params.questions.map(asRecord) : [];
    const valid = questions.length > 0 && questions.every((q) => asText(q.id) && asText(q.question));
    return <div className="conversation__approval" role="group" aria-label="需要回答">
      {header}
      {valid ? questions.map((question) => {
        const id = asText(question.id);
        const options = Array.isArray(question.options) ? question.options.map(asRecord).filter((option) => asText(option.label)) : [];
        return <fieldset key={id}><legend>{asText(question.header) || asText(question.question)}</legend><p>{asText(question.question)}</p>
          {options.map((option) => <label key={asText(option.label)}><input type="radio" name={`${approval.requestId}:${id}`} checked={answers[id] === option.label} onChange={() => setAnswers((current) => ({ ...current, [id]: asText(option.label) }))} />{asText(option.label)}<small>{asText(option.description)}</small></label>)}
          {(options.length === 0 || question.isOther === true) && <input type={question.isSecret === true ? "password" : "text"} aria-label={`${asText(question.header) || id}的回答`} value={answers[id] ?? ""} onChange={(event) => setAnswers((current) => ({ ...current, [id]: event.target.value }))} />}
        </fieldset>;
      }) : <p>问题格式无法识别。可停止当前回合，再在原生客户端重新执行相关任务。</p>}
      <button disabled={busy || !valid || questions.some((q) => !answers[asText(q.id)]?.trim())} onClick={() => void submit({ answers: Object.fromEntries(questions.map((q) => [asText(q.id), { answers: [answers[asText(q.id)].trim()] }])) })}>提交回答</button>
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
          : Array.isArray(field.enum) ? <select value={asText(form[name])} onChange={(event) => setForm((current) => ({ ...current, [name]: event.target.value }))}><option value="">请选择</option>{field.enum.map((choice) => <option key={choice as string} value={choice as string}>{choice as string}</option>)}</select>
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
