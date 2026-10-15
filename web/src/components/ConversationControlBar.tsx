import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { codexAccountApi, accountPreference, remainingPercent, resetTime } from "../lib/codex-account-api.js";
import { rateLimitPeriodLabel } from "../lib/codex-rate-limit-format.js";
import { conversationApi } from "../lib/conversation-api.js";
import { contextLabel, type ConversationControls, type RuntimeState } from "../lib/conversation-controls.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { WorkbenchSelect, requestShortPopup, SHORT_POPUP_EVENT, type ShortPopupRequest } from "./WorkbenchSelect.js";
import { ConversationVoice } from "./ConversationVoice.js";
import { allowedApprovalMode, approvalPresets, type ApprovalMode, type ApprovalRequirements } from "@core/conversation-permissions.js";
import { aiProviderApi, providerPreference } from "../lib/ai-provider-client.js";
import type { AiProviderId, AiProvidersSnapshot } from "@core/ai-provider-types.js";

export function ConversationControlBar({ value, onChange, runtime, busy, locked, onCompact, providerLocked=false, addActions, sendAction }: {
  value: ConversationControls; onChange: (value: ConversationControls) => void; runtime: RuntimeState;
  busy: boolean; locked: boolean; onCompact: () => void; onManage: () => void;
  providerLocked?: boolean;
  addActions?: ReactNode; sendAction?: ReactNode;
}) {
  const [account, setAccount] = useState<CodexAccountStatus | null>(null);
  const [providers, setProviders] = useState<AiProvidersSnapshot | null>(null);
  const [modes, setModes] = useState<Array<{ name: string; mode?: "default" | "plan" | null }>>([]);
  const [profiles, setProfiles] = useState<Array<{ id: string; allowed: boolean; description?: string }>>([]);
  const [requirements, setRequirements] = useState<ApprovalRequirements | null>(null);
  const [approvalError, setApprovalError] = useState("");
  const [error, setError] = useState("");
  const [modeError, setModeError] = useState("");
  const [revision, setRevision] = useState(0);
  const context = useRef<HTMLDetailsElement>(null);
  const more = useRef<HTMLDetailsElement>(null);
  const add = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const coordinate = (event: Event) => {
      const next = (event as CustomEvent<ShortPopupRequest>).detail;
      for (const panel of [more.current, context.current, add.current]) {
        const summary = panel?.querySelector<HTMLElement>("summary");
        if (!panel?.open || summary === next.trigger) continue;
        panel.open = false;
        if (!next.trigger && next.restoreFocus) summary?.focus();
      }
    };
    const outside = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const opened = [more.current, context.current, add.current].filter(panel => panel?.open);
      if (!opened.length || opened.some(panel => panel?.contains(target))) return;
      requestShortPopup(null, !target?.closest?.("button,input,textarea,select,summary,a,[tabindex]"));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && (more.current?.open || context.current?.open || add.current?.open)) { event.preventDefault(); requestShortPopup(null); }
    };
    document.addEventListener(SHORT_POPUP_EVENT, coordinate); document.addEventListener("mousedown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener(SHORT_POPUP_EVENT, coordinate); document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape); };
  }, []);
  function toggleDetails(panel: HTMLDetailsElement | null) {
    if (!panel) return;
    if (panel.open) requestShortPopup(null);
    else { requestShortPopup(panel.querySelector<HTMLElement>("summary"), false); panel.open = true; }
  }
  useEffect(() => {
    let active = true;
    void aiProviderApi.status().then(snapshot => { if (active) setProviders(snapshot); }).catch(() => { if (active) setError("AI 服务状态读取失败。"); });
    const unsubscribeProviders = typeof EventSource === "undefined" ? () => {} : aiProviderApi.subscribe(snapshot => { if (active) setProviders(snapshot); }, () => { if (active) setError("AI 服务连接中断，请刷新状态。"); });
    setRequirements(null);
    void codexAccountApi.status().then((status) => { if (active) { setAccount(status); setError(status.error ?? ""); } })
      .catch((cause) => { if (active) setError(`模型目录读取失败：${String(cause)}`); });
    void conversationApi.modes().then((result) => { if (active) { setModes(result.data); setModeError(""); } })
      .catch((cause) => { if (active) setModeError(`模式目录读取失败：${String(cause)}`); });
    void conversationApi.native("global", "permissions").then((result) => { if (active && Array.isArray(result.data)) setProfiles(result.data as typeof profiles); })
      .catch((cause) => { if (active) setModeError((old) => [old, `权限目录不可用：${String(cause)}`].filter(Boolean).join("；")); });
    void conversationApi.approvalRequirements().then((result) => { if (active) { setRequirements(result); setApprovalError(""); } })
      .catch((cause) => { if (active) { setRequirements(null); setApprovalError(`审批方式不可用：${String(cause)}`); } });
    const unsubscribe = codexAccountApi.subscribe((status) => { if (active) { setAccount(status); setError(status.error ?? ""); } }, () => { if (active) setError("账号连接中断，可刷新目录重试。"); });
    return () => { active = false; unsubscribe(); unsubscribeProviders(); };
  }, [revision]);
  const provider = value.provider ?? "openai";
  const providerStatus = providers?.providers.find(entry => entry.id === provider);
  const models = provider === "openai" ? account?.models : providerStatus?.models ?? [];
  const preferred=provider === 'openai' ? accountPreference(account) : providerPreference(providerStatus);
  const chosen = {...value,model:value.model??preferred?.model,effort:value.effort??preferred?.effort};
  const model = models?.find((entry) => entry.model === chosen.model);
  useEffect(() => {
    if (value.model && !value.effort && model?.defaultReasoningEffort) onChange({ ...value, effort: model.defaultReasoningEffort });
  }, [value.model, value.effort, model?.defaultReasoningEffort]);
  const permissionLabel = (id: string) => ({ ":read-only": "只读", ":workspace": "当前项目", ":danger-full-access": "完全访问" } as Record<string, string>)[id] ?? id;
  const buckets = account?.rateLimits ?? [];
  const bucket = buckets.find((entry) => entry.limitId === "codex") ?? buckets[0];
  const windows = [bucket?.primary, bucket?.secondary].filter((window): window is NonNullable<typeof window> => Boolean(window));
  const effortNames: Record<string,string> = { minimal:'极简',low:'轻量',medium:'标准',high:'深入',xhigh:'更深入',max:'最高',ultra:'Ultra' };
  const modelChoices = (['openai','deepseek'] as const).flatMap(id => {
    const state = providers?.providers.find(entry => entry.id === id);
    const entries = id === 'openai' ? account?.models ?? [] : state?.models ?? [];
    return entries.map(entry => ({value:`${id}:${entry.model}`,label:entry.displayName,group:id==='openai'?'ChatGPT':'DeepSeek',disabled:(id!==provider && (providerLocked||locked||Boolean(runtime.threadId))) || id==='deepseek'&&!state?.configured,description:id!==provider&&(providerLocked||runtime.threadId)?'切换服务请新建聊天':id==='deepseek'&&!state?.configured?'请先在设置中连接':undefined}));
  });
  return <div className="conversation__controls" aria-label="会话控制">
    <details ref={add} className="conversation__input-menu"><summary aria-label="添加内容与操作" title="添加内容与操作" onClick={event=>{event.preventDefault();toggleDetails(add.current);}}>＋</summary><div onClick={event=>{if((event.target as HTMLElement).closest('button:not(:disabled)'))requestShortPopup(null);}}>
      {addActions}
      <button disabled={locked || !modes.some(entry=>entry.mode==='plan')} aria-pressed={value.mode==='plan'} onClick={()=>onChange({...value,mode:value.mode==='plan'?'default':'plan'})}>计划模式{value.mode==='plan'?' · 已开启':''}</button>
    </div></details>
    <WorkbenchSelect label="审批方式" value={value.approvalMode ?? ""} disabled={locked || !requirements || !profiles.length} options={[{ value: "", label: "审批方式", disabled: true }, ...(Object.keys(approvalPresets) as ApprovalMode[]).map((mode) => ({ value: mode, label: approvalPresets[mode].label + (value.approvalMode === mode && value.permissions && value.permissions !== approvalPresets[mode].permissions ? " · 自定义范围" : ""), description: approvalPresets[mode].description, disabled: !requirements || !allowedApprovalMode(mode, requirements) || !profiles.some((profile) => profile.id === approvalPresets[mode].permissions && profile.allowed) }))]} onChange={(id) => {
      const mode = id as ApprovalMode, preset = approvalPresets[mode];
      if (!preset || !requirements || !allowedApprovalMode(mode, requirements) || !profiles.some((profile) => profile.id === preset.permissions && profile.allowed)) return;
      if (window.confirm(`下轮使用「${preset.label}」：${preset.description}`)) onChange({ ...value, approvalMode: mode, permissions: preset.permissions });
    }} title="审批与访问范围从下一轮生效。帮我批准不扩大当前项目范围。" />
    {value.mode==='plan'&&<small className="conversation__plan-badge">计划</small>}
    <details ref={more} className="conversation__advanced-controls"><summary aria-label="更多会话设置" title="更多会话设置" onClick={event => { event.preventDefault(); toggleDetails(more.current); }}>⋯</summary><div>
      {!!model?.serviceTiers?.length && <WorkbenchSelect label="运行速度" value={value.serviceTier ?? ""} options={[{ value: "", label: "默认速度" }, ...model.serviceTiers.map((tier) => ({ value: tier.id, label: tier.name }))]} onChange={(serviceTier) => onChange({ ...value, serviceTier: serviceTier || undefined })} />}
      {!!profiles.length && <WorkbenchSelect label="会话权限" value={value.permissions ?? ""} disabled={locked} options={[{ value: "", label: "当前访问范围", disabled: Boolean(value.approvalMode) }, ...profiles.map((profile) => ({ value: profile.id, label: permissionLabel(profile.id), disabled: !profile.allowed, description: profile.description }))]} onChange={(id) => {
        const profile = profiles.find((entry) => entry.id === id);
        if (!id && !value.approvalMode) onChange({ ...value, permissions: undefined });
        else if (profile?.allowed && window.confirm(`下轮使用访问范围「${permissionLabel(profile.id)}」：${profile.description ?? "按当前配置执行。"}`)) onChange({ ...value, permissions: id, approvalMode: value.approvalMode === "full" && id !== ":danger-full-access" ? "request" : value.approvalMode });
      }} />}
      {provider==='openai'&&<WorkbenchSelect label="公开思考摘要" value={value.summary ?? "auto"} options={[{ value: "auto", label: "自动" }, { value: "concise", label: "简洁" }, { value: "detailed", label: "详细" }, { value: "none", label: "不请求摘要" }]} onChange={(summary) => onChange({ ...value, summary: summary as ConversationControls["summary"] })} />}
    </div></details>
    <div className="conversation__status-group" aria-label="额度、上下文与语音">
      <details ref={context} className="conversation__context">
        <summary aria-label="额度与上下文" title={contextLabel(runtime.usage)} onClick={event => { event.preventDefault(); toggleDetails(context.current); }}>◌</summary>
        <div className="conversation__context-content">
        <div className="conversation__quota" aria-label="账号额度" title={bucket ? [bucket.limitName ?? bucket.limitId, ...windows.map(resetTime)].join(" · ") : "尚未取得账户额度"}>
          {provider==='deepseek'?<span>DeepSeek API · 按量计费</span>:<><span>额度</span>{windows.length ? windows.map((period, index) => <span key={index}>{rateLimitPeriodLabel(period)}剩余 <strong>{remainingPercent(period)}</strong></span>) : <span>暂不可用</span>}</>}
        </div>
        <p>{contextLabel(runtime.usage)}</p>
        {runtime.usage?.total && <p>会话累计 {runtime.usage.total.totalTokens.toLocaleString()} tokens。取自图言原生会话记录，与账号套餐额度分别统计。</p>}
        {typeof runtime.usage?.last.inputTokens === "number" && typeof runtime.usage.last.outputTokens === "number" && <p>最近回合输入 {runtime.usage.last.inputTokens.toLocaleString()}{typeof runtime.usage.last.cachedInputTokens === "number" && `（其中缓存 ${runtime.usage.last.cachedInputTokens.toLocaleString()}）`} · 输出 {runtime.usage.last.outputTokens.toLocaleString()} tokens</p>}
        {runtime.usageError && <p role="status">本地用量：{runtime.usageError}</p>}
        <p>{runtime.compaction === "running" || runtime.compaction === "requested" ? "正在压缩上下文…" : runtime.compaction === "failed" ? "压缩未完成，可稍后重试。" : "整理后续任务所需的上下文，聊天记录保留。"}</p>
        <button aria-label="压缩上下文" className="ghost-button" disabled={!runtime.threadId || busy || runtime.compaction === "requested" || runtime.compaction === "running"} onClick={onCompact}>压缩上下文</button>
        </div>
      </details>
      <WorkbenchSelect label="会话模型" title={model?`${model.displayName} · ${effortNames[chosen.effort??'']??chosen.effort??'默认'}${busy?' · 下轮生效':''}`:'选择模型'} value={`${provider}:${chosen.model??''}`} displayLabel={model ? `${model.displayName} · ${effortNames[chosen.effort??'']??chosen.effort??'默认'}` : '选择模型'} disabled={!modelChoices.length} options={modelChoices} onChange={id=>{
        const divider=id.indexOf(':'), nextProvider=id.slice(0,divider) as AiProviderId, nextId=id.slice(divider+1);
        if(nextProvider!==provider&&(providerLocked||locked||runtime.threadId))return;
        const next=(nextProvider==='openai'?account?.models:providers?.providers.find(entry=>entry.id===nextProvider)?.models)?.find(entry=>entry.model===nextId);
        if(next)onChange({...value,provider:nextProvider,model:next.model,effort:next.defaultReasoningEffort??next.supportedReasoningEfforts[0],serviceTier:undefined});
      }} footer={model&&<div className="conversation__efforts" role="group" aria-label="思考等级"><small>思考等级</small><div>{model.supportedReasoningEfforts.map(effort=><button type="button" key={effort} aria-pressed={chosen.effort===effort} onClick={()=>{onChange({...value,model:chosen.model,effort});requestShortPopup(null);}}>{effortNames[effort]??effort}</button>)}</div></div>} />
    {(provider === "openai" || providerStatus?.capabilities.realtime) && <ConversationVoice threadId={runtime.threadId} disabled={locked} />}
    {sendAction}
    </div>
    {runtime.rerouted && <small role="status">本轮已切换到 {runtime.rerouted.to}</small>}
    {(error || modeError || approvalError) && <small role="alert">{[error, modeError, approvalError].filter(Boolean).join("；")}<button onClick={() => setRevision((n) => n + 1)}>刷新状态</button></small>}
  </div>;
}
