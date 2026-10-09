import { useEffect, useState } from "react";
import { codexAccountApi, accountPreference } from "../lib/codex-account-api.js";
import { conversationApi } from "../lib/conversation-api.js";
import { contextLabel, type ConversationControls, type RuntimeState } from "../lib/conversation-controls.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { ConversationVoice } from "./ConversationVoice.js";

export function ConversationControlBar({ value, onChange, runtime, busy, locked, onCompact, onManage }: {
  value: ConversationControls; onChange: (value: ConversationControls) => void; runtime: RuntimeState;
  busy: boolean; locked: boolean; onCompact: () => void; onManage: () => void;
}) {
  const [account, setAccount] = useState<CodexAccountStatus | null>(null);
  const [modes, setModes] = useState<Array<{ name: string; mode?: "default" | "plan" | null }>>([]);
  const [profiles, setProfiles] = useState<Array<{ id: string; allowed: boolean; description?: string }>>([]);
  const [error, setError] = useState("");
  const [modeError, setModeError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void codexAccountApi.status().then((status) => { if (active) { setAccount(status); setError(status.error ?? ""); } })
      .catch((cause) => { if (active) setError(`模型目录读取失败：${String(cause)}`); });
    void conversationApi.modes().then((result) => { if (active) { setModes(result.data); setModeError(""); } })
      .catch((cause) => { if (active) setModeError(`模式目录读取失败：${String(cause)}`); });
    void conversationApi.native("global", "permissions").then((result) => { if (active && Array.isArray(result.data)) setProfiles(result.data as typeof profiles); })
      .catch((cause) => { if (active) setModeError((old) => [old, `权限目录不可用：${String(cause)}`].filter(Boolean).join("；")); });
    const unsubscribe = codexAccountApi.subscribe((status) => { if (active) { setAccount(status); setError(status.error ?? ""); } }, () => { if (active) setError("账号连接中断，可刷新目录重试。"); });
    return () => { active = false; unsubscribe(); };
  }, [revision]);
  const chosen = value.model ? value : { ...accountPreference(account), ...value };
  const model = account?.models.find((entry) => entry.model === chosen.model);
  useEffect(() => {
    if (value.model && !value.effort && model?.defaultReasoningEffort) onChange({ ...value, effort: model.defaultReasoningEffort });
  }, [value.model, value.effort, model?.defaultReasoningEffort]);
  return <div className="conversation__controls" aria-label="会话控制">
    <select aria-label="会话模型" value={chosen.model ?? ""} disabled={!account?.models.length} onChange={(event) => {
      const next = account?.models.find((entry) => entry.model === event.target.value);
      if (next) onChange({ ...value, model: next.model, effort: next.defaultReasoningEffort ?? next.supportedReasoningEfforts[0], serviceTier: undefined });
    }}><option value="">模型：原生默认</option>{account?.models.map((entry) => <option key={entry.id} value={entry.model}>{entry.displayName}</option>)}</select>
    <select aria-label="思考等级" value={chosen.effort ?? ""} disabled={!model?.supportedReasoningEfforts.length} onChange={(event) => onChange({ ...value, model: chosen.model, effort: event.target.value })}>
      <option value="">思考：原生默认</option>{model?.supportedReasoningEfforts.map((effort) => <option key={effort} value={effort}>{({ minimal: "极简", low: "轻量", medium: "标准", high: "深入", xhigh: "更深入", max: "最高", ultra: "Ultra" } as Record<string, string>)[effort] ?? effort}</option>)}
    </select>
    <select aria-label="会话模式" value={value.mode ?? ""} disabled={locked || !modes.length} onChange={(event) => onChange({ ...value, mode: event.target.value as ConversationControls["mode"] || undefined })}>
      <option value="">模式：原生默认</option>{modes.filter((entry) => entry.mode === "plan" || entry.mode === "default").map((entry, i) => <option key={i} value={entry.mode!}>{entry.mode === "plan" ? "计划模式" : "执行模式"}</option>)}
    </select>
    <details className="conversation__context"><summary>{contextLabel(runtime.usage)}</summary>
      <p>{runtime.compaction === "running" || runtime.compaction === "requested" ? "正在压缩上下文…" : runtime.compaction === "completed" ? "压缩已完成，等待新用量更新。" : runtime.compaction === "failed" ? "压缩未完成，可在空闲后重试。" : "压缩整理后续工作所需上下文，聊天记录仍由原生日志保存。"}</p>
      <button disabled={!runtime.threadId || busy || runtime.compaction === "requested" || runtime.compaction === "running"} onClick={onCompact}>压缩上下文</button>
      {runtime.usage?.total && <small>累计用量：{runtime.usage.total.totalTokens.toLocaleString()} tokens</small>}
    </details>
    <button onClick={onManage} title="会话管理与连接">会话管理</button>
    <details className="conversation__advanced-controls"><summary>更多</summary><div>
    {!!model?.serviceTiers?.length && <select aria-label="运行速度" value={value.serviceTier ?? ""} onChange={(event) => onChange({ ...value, serviceTier: event.target.value || undefined })}><option value="">速度：原生默认</option>{model.serviceTiers.map((tier) => <option key={tier.id} value={tier.id}>{tier.name}</option>)}</select>}
    {!!profiles.length && <select aria-label="会话权限" value={value.permissions ?? ""} disabled={locked} onChange={(event) => {
      const id = event.target.value, profile = profiles.find((entry) => entry.id === id);
      if (!id || profile?.allowed && window.confirm(`下轮使用权限配置「${profile.id}」：${profile.description ?? "按该原生配置执行。"}`)) onChange({ ...value, permissions: id || undefined });
    }}><option value="">权限：原生默认</option>{profiles.map((profile) => <option key={profile.id} value={profile.id} disabled={!profile.allowed}>{profile.id}{profile.allowed ? "" : " · 不允许"}</option>)}</select>}
    <select aria-label="公开思考摘要" value={value.summary ?? "auto"} onChange={(event) => onChange({ ...value, summary: event.target.value as ConversationControls["summary"] })}><option value="auto">摘要：自动</option><option value="concise">摘要：简洁</option><option value="detailed">摘要：详细</option><option value="none">不请求摘要</option></select>
    <ConversationVoice threadId={runtime.threadId} disabled={locked} />
    </div></details>
    {busy && <small>模型、等级与模式选择用于下一轮</small>}
    {runtime.rerouted && <small role="status">本轮已重路由到 {runtime.rerouted.to}</small>}
    {(error || modeError) && <small role="alert">{[error, modeError].filter(Boolean).join("；")}<button onClick={() => setRevision((n) => n + 1)}>刷新目录</button></small>}
  </div>;
}
