import { useEffect, useRef, useState } from "react";
import type { NativeAction } from "@core/conversation-native-actions.js";
import { conversationApi } from "../lib/conversation-api.js";

function rows(value: Record<string, unknown>): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  function collect(input: unknown, parent: Record<string, unknown> = {}, depth = 0) {
    if (depth > 5) return;
    if (Array.isArray(input)) { for (const item of input) collect(item, parent, depth + 1); return; }
    if (!input || typeof input !== "object") return;
    const row = input as Record<string, unknown>;
    let context = parent;
    if (typeof row.marketplaceName === "string") context = typeof row.marketplacePath === "string"
      ? { marketplacePath: row.marketplacePath } : { remoteMarketplaceName: row.marketplaceName };
    else if (Array.isArray(row.plugins) && typeof row.name === "string") context = typeof row.path === "string"
      ? { marketplacePath: row.path } : { remoteMarketplaceName: row.name };
    if (["id", "name", "processId", "identityKey"].some((key) => typeof row[key] === "string")) result.push({ ...context, ...row });
    for (const key of ["data", "terminals", "attachments", "plugins", "plugin", "summary", "apps", "sections", "marketplaces", "tools", "resources"])
      if (row[key]) collect(row[key], context, depth + 1);
  }
  collect(value);
  return result;
}
function pluginFields(row: Record<string, unknown>): Record<string, string> | null {
  if (typeof row.id !== "string" || typeof row.name !== "string" || !row.source || typeof row.source !== "object") return null;
  const local = typeof row.marketplacePath === "string" && Boolean(row.marketplacePath);
  if (!local || row.remoteMarketplaceName || row.remotePluginId) return null;
  return { pluginName: row.name, marketplacePath: String(row.marketplacePath) };
}
export function ConversationNativePanel({ threadId, initialAction = "rename", onClose, onThread, onRefresh, onReview, onlyActions, groups, reviewOnly = false, embedded = false }: {
  threadId: string; onClose: () => void; onThread: (id: string) => void; onRefresh: (action: string) => void;
  initialAction?: string;
  onlyActions?: string[];
  groups?: string[];
  reviewOnly?: boolean;
  embedded?: boolean;
  onReview: (target: Record<string, unknown>) => Promise<void>;
}) {
  const [actions, setActions] = useState<NativeAction[]>([]);
  const [selected, setSelected] = useState(initialAction);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviewType, setReviewType] = useState("uncommittedChanges");
  const [reviewScope, setReviewScope] = useState("");
  const mounted = useRef(true);
  const requestPending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    void conversationApi.nativeCapabilities().then((value) => { if (active) setActions(value.actions.filter((action) => (!onlyActions || onlyActions.includes(action.id)) && (!groups || groups.includes(action.group)))); }).catch((cause) => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, []);
  const action = actions.find((entry) => entry.id === selected);
  const missingRequired = action?.fields?.some((field) => field.required && !fields[field.key]?.trim()) ?? false;
  function selectPlugin(row: Record<string, unknown>, id: "plugin-read" | "plugin-install") {
    const values = pluginFields(row); if (!values) return;
    setSelected(id); setFields(values); setResult(null); setError("");
  }
  async function run(values = fields) {
    if (!action || requestPending.current) return;
    if (action.confirm && !window.confirm(action.confirm)) return;
    requestPending.current = true;
    setBusy(true); setError(""); setResult(null);
    try {
      const input: Record<string, unknown> = action.confirm ? { confirmed: true } : {};
      for (const field of action.fields ?? []) if (values[field.key]?.trim()) input[field.key] = field.type === "number" ? Number(values[field.key]) : field.type === "list" ? values[field.key].split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : values[field.key];
      const response = await conversationApi.native(threadId || "global", action.id, input);
      if (!mounted.current) return;
      setResult(response);
      const thread = response.thread as { id?: string } | undefined;
      if (action.id === "fork" && thread?.id) onThread(thread.id);
      if (["rename", "archive", "restore", "delete", "revert"].includes(action.id)) onRefresh(action.id);
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { requestPending.current = false; if (mounted.current) setBusy(false); }
  }
  return <aside className="conversation__preview conversation__native-panel" aria-label="原生会话管理">
    {!embedded && !onlyActions && <header><strong>管理操作</strong><button onClick={onClose}>关闭</button></header>}
    {!reviewOnly && <section>{!onlyActions && <label>操作<select value={selected} disabled={busy} onChange={(event) => { setSelected(event.target.value); setFields({}); setResult(null); setError(""); }}>
      {[...new Set(actions.map((entry) => entry.group))].map((group) => <optgroup key={group} label={group}>{actions.filter((entry) => entry.group === group).map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</optgroup>)}
    </select></label>}
    {action?.fields?.filter((field) => field.key !== "cursor").map((field) => <label key={field.key}>{field.label}{field.type === "list" || field.key === "objective" ? <textarea disabled={busy} required={field.required} aria-label={field.label} placeholder={`输入${field.label}…`} rows={field.key === "objective" ? 4 : 3} value={fields[field.key] ?? ""} onChange={(event) => setFields((old) => ({ ...old, [field.key]: event.target.value }))} /> : <input disabled={busy} required={field.required} aria-label={field.label} placeholder={`输入${field.label}…`} type={field.type === "number" ? "number" : "text"} value={fields[field.key] ?? ""} onChange={(event) => setFields((old) => ({ ...old, [field.key]: event.target.value }))} />}</label>)}
    <button className="conversation__artifact" disabled={busy || !action || missingRequired || (action.thread && !threadId)} onClick={() => void run()}>{busy ? "正在处理…" : action?.label ?? "正在读取操作目录…"}</button>
    {!threadId && action?.thread && <small>先选择一个会话，再管理该会话的记录或连接。</small>}
    {error && <p role="alert">{error}</p>}
    {result && <div role="status"><p>收到操作结果。</p>
      {rows(result).map((row, i) => <article key={i} className="conversation__native-row"><strong>{String(row.displayName ?? row.name ?? row.title ?? row.id ?? row.processId ?? `项目 ${i + 1}`)}</strong>
        {typeof row.description === "string" && <p>{row.description}</p>}
        {action?.group === "插件" && pluginFields(row) ? <><p>{row.installed === true ? "已安装" : "未安装"} · 图言本地来源</p>
          <button disabled={busy} onClick={() => selectPlugin(row, "plugin-read")}>查看插件说明</button>
          {row.installed === true ? <button disabled={busy} onClick={() => { setSelected("plugin-uninstall"); setFields({ pluginId: String(row.id) }); setResult(null); setError(""); }}>卸载</button> : <button disabled={busy} onClick={() => selectPlugin(row, "plugin-install")}>安装此插件</button>}</>
          : action?.group === "插件" && row.source && typeof row.source === "object" && typeof row.id === "string" && typeof row.name === "string"
            ? <small>仅支持图言本地插件，请从本地目录选择。</small>
            : <button disabled={busy} onClick={() => setFields((old) => ({ ...old, ...Object.fromEntries(Object.entries(row).filter(([, value]) => typeof value === "string")), ...(typeof row.name === "string" ? { pluginName: row.name } : {}), ...(typeof row.id === "string" ? { sectionId: row.id, pluginId: row.id, appIds: row.id } : {}) }))}>选用此项</button>}
        {typeof row.installUrl === "string" && /^https:\/\//.test(row.installUrl) && <a href={row.installUrl} target="_blank" rel="noreferrer">连接此应用</a>}
      </article>)}
      {typeof result.authorizationUrl === "string" && /^https?:\/\//.test(result.authorizationUrl) && <a href={result.authorizationUrl} target="_blank" rel="noreferrer">打开官方授权页面</a>}
      <details><summary>查看原生返回详情</summary><pre>{JSON.stringify(result, null, 2)}</pre></details>
      {typeof result.nextCursor === "string" && action?.fields?.some((field) => field.key === "cursor") && <button disabled={busy} onClick={() => void run({ ...fields, cursor: String(result.nextCursor) })}>读取下一页</button>}
    </div>}
    </section>}
    {(!groups && !onlyActions || reviewOnly) && <section><h3>代码审查</h3><select aria-label="审查范围" value={reviewType} onChange={(event) => setReviewType(event.target.value)}><option value="uncommittedChanges">未提交改动</option><option value="baseBranch">相对分支</option><option value="commit">指定提交</option><option value="custom">自定义审查要求</option></select>
      {reviewType !== "uncommittedChanges" && <input aria-label="审查对象" placeholder={reviewType === "baseBranch" ? "分支名称" : reviewType === "commit" ? "提交编号" : "审查要求"} value={reviewScope} onChange={(event) => setReviewScope(event.target.value)} />}
      <button disabled={!threadId || busy} onClick={() => { setBusy(true); setError(""); void onReview({ type: reviewType, ...(reviewType === "uncommittedChanges" ? {} : { [reviewType === "baseBranch" ? "branch" : reviewType === "commit" ? "sha" : "instructions"]: reviewScope }) }).then(onClose).catch((cause) => setError(String(cause))).finally(() => setBusy(false)); }}>开始审查</button>
    </section>}
  </aside>;
}
