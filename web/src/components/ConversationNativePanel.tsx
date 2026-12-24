import { useEffect, useRef, useState } from "react";
import type { NativeAction } from "@core/conversation-native-actions.js";
import { conversationApi } from "../lib/conversation-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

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
const actionLabels: Record<string, string> = { mcp: "工具服务", "mcp-login": "登录工具账号", "mcp-configure": "添加工具服务", "mcp-disable": "停用工具服务", apps: "可连接应用", "apps-installed": "已连接应用", "apps-read": "查看应用说明", plugins: "本地插件", "plugins-refresh": "刷新插件", "plugins-installed": "已安装插件" };
const fieldLabels: Record<string, string> = { url: "服务地址（与本机程序二选一）", command: "本机工具程序（可选）", args: "启动参数（每行一个）" };
function connectionError(error: string): string {
  if (/401|登录|认证|auth/i.test(error)) return "登录状态已失效，请重新登录后重试。";
  if (/403|权限|permission/i.test(error)) return "当前账号没有访问权限，请检查授权后重试。";
  if (/timeout|超时/i.test(error)) return "连接超时，请检查网络后重试。";
  if (/network|fetch|连接|断开/i.test(error)) return "无法连接服务，请刷新状态后重试。";
  return "操作未完成，请检查所选项目和填写内容后重试。";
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
    void conversationApi.nativeCapabilities().then((value) => {
      const list = Array.isArray(value?.actions) ? value.actions : [];
      if (active) setActions(list.filter((action) => (!onlyActions || onlyActions.includes(action.id)) && (!groups || groups.includes(action.group)) && (!embedded || !action.thread || Boolean(threadId))));
    }).catch((cause) => { if (active) setError(String(cause)); });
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
  const resultRows = result ? rows(result) : [];
  const listing = ["mcp", "apps", "apps-installed", "plugins", "plugins-refresh", "plugins-installed"].includes(selected);
  const pluginPanel = groups?.includes("插件");
  return <aside className={`conversation__preview conversation__native-panel${embedded ? " conversation__native-panel--embedded" : ""}`} aria-label={embedded ? pluginPanel ? "插件管理" : "工具与应用连接" : "会话操作"}>
    {!embedded && !onlyActions && <header><strong>管理操作</strong><button onClick={onClose}>关闭</button></header>}
    {!reviewOnly && <section>{!onlyActions && <div className="settings-service-field"><span>{embedded ? "查看或管理" : "操作"}</span><WorkbenchSelect label={embedded ? pluginPanel ? "插件操作" : "连接操作" : "会话操作"} value={selected} disabled={busy} onChange={value => { setSelected(value); setFields({}); setResult(null); setError(""); }} options={actions.map(entry => ({ value: entry.id, label: actionLabels[entry.id] ?? entry.label }))} /></div>}
    {action?.fields?.filter((field) => field.key !== "cursor").map((field) => <label className="field-label" key={field.key}>{fieldLabels[field.key] ?? field.label}{field.type === "list" || field.key === "objective" ? <textarea disabled={busy} required={field.required} aria-label={fieldLabels[field.key] ?? field.label} placeholder={`输入${fieldLabels[field.key] ?? field.label}…`} rows={field.key === "objective" ? 4 : 3} value={fields[field.key] ?? ""} onChange={(event) => setFields((old) => ({ ...old, [field.key]: event.target.value }))} /> : <input disabled={busy} required={field.required} aria-label={fieldLabels[field.key] ?? field.label} placeholder={`输入${fieldLabels[field.key] ?? field.label}…`} type={field.type === "number" ? "number" : "text"} value={fields[field.key] ?? ""} onChange={(event) => setFields((old) => ({ ...old, [field.key]: event.target.value }))} />}</label>)}
    <button className={embedded ? listing ? "ghost-button" : "primary-button" : "conversation__artifact"} disabled={busy || !action || missingRequired || (action.thread && !threadId)} onClick={() => void run()}>{busy ? "正在处理…" : embedded ? listing ? "查看列表" : actionLabels[action?.id ?? ""] ?? action?.label ?? "正在读取…" : action?.label ?? "正在读取…"}</button>
    {!threadId && action?.thread && <small>先选择一个会话，再管理该会话的记录或连接。</small>}
    {error && <p role="alert">{embedded ? connectionError(error) : error}</p>}
    {result && <div role="status"><p>{listing ? resultRows.length ? `已读取 ${resultRows.length} 项。` : "暂无可显示的项目。" : "操作已完成。"}</p>
      {selected === "goal-read" && Boolean(result.goal) && typeof result.goal === "object" && <p>{String((result.goal as Record<string, unknown>).objective ?? "暂无持续目标。")}</p>}
      {resultRows.map((row, i) => <article key={i} className="conversation__native-row"><strong>{String(row.displayName ?? row.name ?? row.title ?? (embedded ? `项目 ${i + 1}` : row.id ?? row.processId ?? `项目 ${i + 1}`))}</strong>
        {typeof row.description === "string" && <p>{row.description}</p>}
        {typeof row.runtimeStatus === "string" && <p>{({ connected: "已连接", connecting: "正在连接", disconnected: "未连接", failed: "连接失败" } as Record<string, string>)[row.runtimeStatus] ?? "连接状态待确认"}</p>}
        {Boolean(row.toolsError) && <p role="alert">工具读取失败，请刷新或检查连接设置。</p>}
        {typeof row.enabled === "boolean" && !(action?.group === "插件" && pluginFields(row)) && <p>{row.enabled ? "已启用" : "已停用"}</p>}
        {action?.group === "插件" && pluginFields(row) ? <><p className="native-skills-panel__tags"><span className="native-skills-panel__tag">{row.installed === true ? row.enabled === false ? "已安装 · 已停用" : "已安装" : "未安装"}</span><span className="native-skills-panel__tag">工作台内置</span></p>
          <button disabled={busy} onClick={() => selectPlugin(row, "plugin-read")}>查看插件说明</button>
          {row.installed === true ? <button disabled={busy} onClick={() => { setSelected("plugin-uninstall"); setFields({ pluginId: String(row.id) }); setResult(null); setError(""); }}>卸载</button> : <button disabled={busy} onClick={() => selectPlugin(row, "plugin-install")}>安装此插件</button>}</>
          : action?.group === "插件" && row.source && typeof row.source === "object" && typeof row.id === "string" && typeof row.name === "string"
            ? <small>仅支持工作台本地插件，请从本地目录选择。</small>
            : action?.fields?.some(field => field.key !== "cursor") && <button disabled={busy} onClick={() => setFields((old) => ({ ...old, ...Object.fromEntries(Object.entries(row).filter(([, value]) => typeof value === "string")), ...(typeof row.name === "string" ? { pluginName: row.name } : {}), ...(typeof row.id === "string" ? { sectionId: row.id, pluginId: row.id, appIds: row.id } : {}) }))}>选择</button>}
        {typeof row.installUrl === "string" && /^https:\/\//.test(row.installUrl) && <a href={row.installUrl} target="_blank" rel="noreferrer">连接此应用</a>}
      </article>)}
      {typeof result.authorizationUrl === "string" && /^https?:\/\//.test(result.authorizationUrl) && <a href={result.authorizationUrl} target="_blank" rel="noreferrer">打开官方授权页面</a>}
      {typeof result.nextCursor === "string" && action?.fields?.some((field) => field.key === "cursor") && <button disabled={busy} onClick={() => void run({ ...fields, cursor: String(result.nextCursor) })}>读取下一页</button>}
    </div>}
    </section>}
    {(!groups && !onlyActions || reviewOnly) && <section><h3>代码审查</h3><WorkbenchSelect label="审查范围" value={reviewType} onChange={setReviewType} options={[{ value: "uncommittedChanges", label: "未提交改动" }, { value: "baseBranch", label: "相对分支" }, { value: "commit", label: "指定提交" }, { value: "custom", label: "自定义审查要求" }]} />
      {reviewType !== "uncommittedChanges" && <input aria-label="审查对象" placeholder={reviewType === "baseBranch" ? "分支名称" : reviewType === "commit" ? "提交编号" : "审查要求"} value={reviewScope} onChange={(event) => setReviewScope(event.target.value)} />}
      <button disabled={!threadId || busy} onClick={() => { setBusy(true); setError(""); void onReview({ type: reviewType, ...(reviewType === "uncommittedChanges" ? {} : { [reviewType === "baseBranch" ? "branch" : reviewType === "commit" ? "sha" : "instructions"]: reviewScope }) }).then(onClose).catch((cause) => setError(String(cause))).finally(() => setBusy(false)); }}>开始审查</button>
    </section>}
  </aside>;
}
