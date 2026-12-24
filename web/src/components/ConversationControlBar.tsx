import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { codexAccountApi, accountPreference, remainingPercent, resetTime } from "../lib/codex-account-api.js";
import { rateLimitPeriodLabel } from "../lib/codex-rate-limit-format.js";
import { conversationApi } from "../lib/conversation-api.js";
import { contextLabel, type ConversationControls, type RuntimeState } from "../lib/conversation-controls.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { WorkbenchSelect, requestShortPopup, SHORT_POPUP_EVENT, type ShortPopupRequest, type SelectChoice } from "./WorkbenchSelect.js";
import { ConversationVoice } from "./ConversationVoice.js";
import { allowedApprovalMode, approvalPresets, type ApprovalMode, type ApprovalRequirements, type DesktopApprovalMode } from "@core/conversation-permissions.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import {
  LOCAL_CLI_EXECUTION_MODE_LABEL,
  LOCAL_CLI_STATUS_LABEL,
  type LocalCliExecutionMode,
  type LocalCliId,
  type LocalCliStatusSnapshot,
} from "../lib/local-cli-api.js";

export interface LocalCliControlProps {
  snapshot: LocalCliStatusSnapshot | null;
  refreshing?: boolean;
  onSelectCli: (cli: LocalCliId) => void;
  onSelectMode: (mode: LocalCliExecutionMode) => void;
  onRefresh: () => void;
}

function reasoningEffortLabel(effort?: string): string {
  const labels: Record<string, string> = {
    minimal: "极简",
    low: "轻度",
    medium: "均衡",
    high: "深入",
    xhigh: "极深",
  };
  return effort ? (labels[effort] ?? effort) : "";
}

const desktopApprovalChoices = [
  { value: "request", label: "请求批准", description: "超出当前项目或需要联网时，等待人工确认。" },
  { value: "auto", label: "工作区自动执行", description: "自动审批当前项目目录内的常规请求。" },
  { value: "custom", label: "自定义（config.toml）", description: "使用 config.toml 中的权限设置。" }
] as const;

const localCliModeChoices: ReadonlyArray<SelectChoice> = [
  { value: "auto", label: LOCAL_CLI_EXECUTION_MODE_LABEL.auto, description: "在当前项目目录内自动执行常规操作。" },
  { value: "plan", label: LOCAL_CLI_EXECUTION_MODE_LABEL.plan, description: "仅阅读分析与制定计划，不修改文件。" },
];

export function ConversationControlBar({ value, onChange, runtime, busy, locked, approvalLocked = false, onCompact, addActions, sendAction, localCli }: {
  value: ConversationControls; onChange: (value: ConversationControls) => void; runtime: RuntimeState;
  busy: boolean; locked: boolean; onCompact: () => void; onManage: () => void;
  providerLocked?: boolean;
  approvalLocked?: boolean;
  addActions?: ReactNode; sendAction?: ReactNode;
  localCli?: LocalCliControlProps;
}) {
  const [account, setAccount] = useState<CodexAccountStatus | null>(null);
  const [modes, setModes] = useState<Array<{ name: string; mode?: "default" | "plan" | null }>>([]);
  const [profiles, setProfiles] = useState<Array<{ id: string; allowed: boolean; description?: string }>>([]);
  const [requirements, setRequirements] = useState<ApprovalRequirements | null>(null);
  const [approvalError, setApprovalError] = useState("");
  const [error, setError] = useState("");
  const [modeError, setModeError] = useState("");
  const [revision, setRevision] = useState(0);
  const [enginePending, setEnginePending] = useState(false);
  const retriedPreparedEngine = useRef(false);
  useEffect(() => {
    if (account?.state !== "ready") { retriedPreparedEngine.current = false; return; }
    if (enginePending && !retriedPreparedEngine.current) { retriedPreparedEngine.current = true; setRevision(v => v + 1); }
  }, [account?.state, enginePending]);

  const context = useRef<HTMLDetailsElement>(null);
  const add = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const coordinate = (event: Event) => {
      const next = (event as CustomEvent<ShortPopupRequest>).detail;
      for (const panel of [context.current, add.current]) {
        const summary = panel?.querySelector<HTMLElement>("summary");
        if (!panel?.open || summary === next.trigger) continue;
        panel.open = false;
        if (!next.trigger && next.restoreFocus) summary?.focus();
      }
    };
    const outside = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const opened = [context.current, add.current].filter(panel => panel?.open);
      if (!opened.length || opened.some(panel => panel?.contains(target))) return;
      requestShortPopup(null, !target?.closest?.("button,input,textarea,select,summary,a,[tabindex]"));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && (context.current?.open || add.current?.open)) {
        event.preventDefault();
        requestShortPopup(null);
      }
    };
    document.addEventListener(SHORT_POPUP_EVENT, coordinate);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener(SHORT_POPUP_EVENT, coordinate);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);

  function toggleDetails(panel: HTMLDetailsElement | null) {
    if (!panel) return;
    if (panel.open) requestShortPopup(null);
    else { requestShortPopup(panel.querySelector<HTMLElement>("summary"), false); panel.open = true; }
  }

  useEffect(() => {
    let active = true;
    setRequirements(null);
    setEnginePending(false);
    const directoryError = (cause: unknown, prefix: string, report: (message: string) => void) => {
      if ((cause as { code?: string })?.code === "COMPONENT_NOT_PREPARED") { if (active) { setEnginePending(true); report(""); } }
      else if (active) report(`${prefix}：${String(cause)}`);
    };
    void codexAccountApi.status().then(status => { if (active) { setAccount(status); setError(status.error ?? ""); } })
      .catch(() => { /* 本机 CLI 模式下该旧接口可选 */ });
    void conversationApi.modes().then(result => { if (active) { setModes(Array.isArray(result?.data) ? result.data : []); setModeError(""); } })
      .catch(cause => directoryError(cause, "模式目录读取失败", setModeError));
    setProfiles([]);
    if (!isTauriRuntime()) {
      void conversationApi.native("global", "permissions").then(result => { if (active && Array.isArray(result.data)) setProfiles(result.data as typeof profiles); })
        .catch(cause => directoryError(cause, "权限目录不可用", setModeError));
    }
    void conversationApi.approvalRequirements().then(result => { if (active) { setRequirements(result); setApprovalError(""); } })
      .catch(cause => { if (active) setRequirements(null); directoryError(cause, "审批方式不可用", setApprovalError); });
    const unsubscribe = codexAccountApi.subscribe(status => { if (active) { setAccount(status); setError(status.error ?? ""); } }, () => {});
    return () => { active = false; unsubscribe(); };
  }, [revision]);

  const models = account?.models ?? [];
  const preferred = accountPreference(account);
  const chosen = { ...value, model: value.model ?? preferred?.model, effort: value.effort ?? preferred?.effort };
  const model = models.find(entry => entry.model === chosen.model);
  useEffect(() => {
    if (value.model && !value.effort && model?.defaultReasoningEffort) onChange({ ...value, effort: model.defaultReasoningEffort });
  }, [value.model, value.effort, model?.defaultReasoningEffort]);

  const permissionLabel = (id: string) => ({ ":read-only": "只读", ":workspace": "当前项目", ":danger-full-access": "完全访问" } as Record<string, string>)[id] ?? id;
  const customPermission = value.permissions && value.permissions !== approvalPresets[value.approvalMode ?? "request"].permissions ? value.permissions : undefined;
  const approvalChoices: SelectChoice[] = (Object.keys(approvalPresets) as ApprovalMode[]).map(mode => ({
    value: mode,
    label: approvalPresets[mode].label,
    description: approvalPresets[mode].description,
    disabled: !requirements || !allowedApprovalMode(mode, requirements) || !profiles.some(profile => profile.id === approvalPresets[mode].permissions && profile.allowed)
  }));
  approvalChoices.splice(2, 0, ...profiles.filter(profile => profile.id !== ":workspace" && profile.id !== ":danger-full-access").map(profile => ({
    value: `permission:${profile.id}`,
    label: permissionLabel(profile.id),
    description: profile.id === ":read-only" ? "只查看文件，不修改项目内容。" : profile.description ?? "使用已配置的访问范围。",
    disabled: !profile.allowed
  })));

  const buckets = account?.rateLimits ?? [];
  const bucket = buckets.find(entry => entry.limitId === "codex") ?? buckets[0];
  const windows = [bucket?.primary, bucket?.secondary].filter((window): window is NonNullable<typeof window> => Boolean(window));
  const usage = runtime.usage;
  const capacity = usage?.modelContextWindow;
  const contextRatio = usage && capacity && capacity > 0 ? Math.min(1, Math.max(0, usage.last.totalTokens / capacity)) : null;
  const percent = contextRatio === null ? null : Math.round(contextRatio * 100);
  const compacting = runtime.compaction === "running" || runtime.compaction === "requested";
  const modelChoices = models.map(entry => ({
    value: entry.model,
    label: entry.displayName,
  }));
  const localCliSnapshot = localCli?.snapshot ?? null;
  const hasLocalCli = Boolean(localCli && localCliSnapshot);
  const useLocalCliSelector = hasLocalCli && modelChoices.length === 0;
  const localCliClients = localCliSnapshot?.clients ?? [];
  const activeCliClient = localCliSnapshot?.activeCli
    ? localCliClients.find(client => client.id === localCliSnapshot.activeCli) ?? null
    : null;
  const localCliChoices: SelectChoice[] = localCliClients.map(client => ({
    value: client.id,
    label: client.label,
    description: [
      LOCAL_CLI_STATUS_LABEL[client.status],
      client.version ? `版本 ${client.version}` : "",
    ].filter(Boolean).join(" · "),
  }));

  return <div className="conversation__controls" aria-label="会话控制">
    <details ref={add} className="conversation__input-menu">
      <summary aria-label="添加内容与操作" title="添加内容与操作" onClick={event => { event.preventDefault(); toggleDetails(add.current); }}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 4v16M4 12h16" /></svg>
      </summary>
      <div onClick={event => { if ((event.target as HTMLElement).closest("button:not(:disabled)")) requestShortPopup(null); }}>
        <small className="conversation__input-menu-heading">添加</small>
        {addActions}
        <button type="button" aria-label="计划模式" disabled={locked || !modes.some(entry => entry.mode === "plan")} aria-pressed={value.mode === "plan"} onClick={() => onChange({ ...value, mode: value.mode === "plan" ? "default" : "plan" })}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 17c0-3-3-3-3-8a7 7 0 0 1 14 0c0 5-3 5-3 8M8 17h8M9 20h6M10 23h4" /></svg>
          <span>计划模式</span>
          <small>{value.mode === "plan" ? (isTauriRuntime() ? "仅本轮" : "已开启") : "先制定计划"}</small>
        </button>
      </div>
    </details>
    {hasLocalCli ? locked || approvalLocked
      ? <small className="conversation__plan-badge">按会话权限</small>
      : <WorkbenchSelect
          label="执行模式"
          variant="toolbar"
          icon={<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" /><path d="m9 12 2 2 4-4" /></svg>}
          displayLabel={LOCAL_CLI_EXECUTION_MODE_LABEL[localCliSnapshot!.executionMode]}
          value={localCliSnapshot!.executionMode}
          disabled={Boolean(localCli!.refreshing)}
          title="切换本机 CLI 执行权限模式"
          options={[...localCliModeChoices]}
          onChange={nextMode => {
            if (nextMode === "plan" || nextMode === "auto") {
              localCli!.onSelectMode(nextMode);
            }
          }}
        />
      : isTauriRuntime() ? locked || approvalLocked
      ? <small className="conversation__plan-badge">按会话权限</small>
      : <WorkbenchSelect
          label="审批方式"
          displayLabel={desktopApprovalChoices.find(choice => choice.value === value.desktopApprovalMode)?.label}
          variant="toolbar"
          value={value.desktopApprovalMode ?? "auto"}
          title="切换后从下一轮消息生效"
          options={desktopApprovalChoices.map(choice => ({
            ...choice,
            disabled: choice.value !== "custom" && (!requirements || !allowedApprovalMode(choice.value, requirements)),
          }))}
          onChange={id => onChange({ ...value, desktopApprovalMode: id as DesktopApprovalMode })}
        />
      : <WorkbenchSelect
          label="审批方式"
          variant="toolbar"
          icon={<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" /><path d="m9 12 2 2 4-4" /></svg>}
          displayLabel={customPermission ? permissionLabel(customPermission) : value.approvalMode ? approvalPresets[value.approvalMode].label : "默认权限"}
          value={customPermission ? `permission:${customPermission}` : value.approvalMode ?? ""}
          disabled={locked || !requirements || !profiles.length}
          options={approvalChoices}
          onChange={id => {
            if (id.startsWith("permission:")) {
              const profile = profiles.find(entry => entry.id === id.slice(11));
              if (profile?.allowed && window.confirm(`下轮使用访问范围「${permissionLabel(profile.id)}」：${profile.description ?? "按当前配置执行。"}`)) {
                onChange({ ...value, permissions: profile.id, approvalMode: value.approvalMode === "full" ? "request" : value.approvalMode });
              }
              return;
            }
            const mode = id as ApprovalMode;
            const preset = approvalPresets[mode];
            if (!preset || !requirements || !allowedApprovalMode(mode, requirements) || !profiles.some(profile => profile.id === preset.permissions && profile.allowed)) return;
            if (window.confirm(`下轮使用「${preset.label}」：${preset.description}`)) onChange({ ...value, approvalMode: mode, permissions: preset.permissions });
          }}
          title="审批与访问范围从下一轮生效。"
        />}
    {value.mode === "plan" && <small className="conversation__plan-badge">{isTauriRuntime() ? "本轮拟计划" : "计划"}</small>}
    <div className="conversation__status-group" aria-label="额度、上下文与语音">
      <details ref={context} className="conversation__context">
        <summary aria-label="额度与上下文" title={contextLabel(usage)} onClick={event => { event.preventDefault(); toggleDetails(context.current); }}>
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" strokeWidth="2" aria-hidden="true">
            <circle cx="10" cy="10" r="6" stroke="currentColor" opacity=".25" />
            {contextRatio !== null && <circle cx="10" cy="10" r="6" stroke="currentColor" strokeLinecap="round" strokeDasharray="37.7" strokeDashoffset={37.7 * (1 - contextRatio)} transform="rotate(-90 10 10)" />}
          </svg>
        </summary>
        <div className="conversation__context-content">
          <section aria-label="上下文用量">
            <div className="conversation__usage-row"><strong>上下文用量</strong>{percent !== null && <strong>约 {percent}%</strong>}</div>
            {percent !== null ? <>
              <div className="conversation__usage-meter" role="meter" aria-label="当前会话占模型容量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                <span style={{ width: `${percent}%` }} />
              </div>
              <p>AI 处理这段对话已使用的上下文空间。</p>
            </> : <p>{usage ? "模型容量未知，无法估算占比。" : "暂未取得用量。"}</p>}
            {usage && <dl className="conversation__usage-numbers">
              <dt>最近一轮</dt><dd>{usage.last.totalTokens.toLocaleString()}{capacity ? ` / ${capacity.toLocaleString()}` : ""} tokens</dd>
              {usage.total && <><dt>会话累计</dt><dd>{usage.total.totalTokens.toLocaleString()} tokens</dd></>}
              {typeof usage.last.inputTokens === "number" && <><dt>最近输入</dt><dd>{usage.last.inputTokens.toLocaleString()}</dd></>}
              {typeof usage.last.cachedInputTokens === "number" && <><dt>其中缓存</dt><dd>{usage.last.cachedInputTokens.toLocaleString()}</dd></>}
              {typeof usage.last.outputTokens === "number" && <><dt>最近输出</dt><dd>{usage.last.outputTokens.toLocaleString()}</dd></>}
            </dl>}
            {runtime.usageError && <p role="status">读取用量失败：{runtime.usageError}</p>}
          </section>
          {windows.length > 0 && (
            <section aria-label="套餐额度">
              <strong>套餐剩余额度</strong>
              {windows.map((period, index) => <div className="conversation__usage-row" key={index} title={resetTime(period)}><span>{rateLimitPeriodLabel(period)}</span><strong>{remainingPercent(period)}</strong></div>)}
            </section>
          )}
          <div className="conversation__usage-row conversation__usage-footer">
            <p role="status">{compacting ? "正在压缩…" : runtime.compaction === "failed" ? "压缩未完成，可重试。" : runtime.compaction === "completed" ? "上下文已压缩。" : busy ? "当前回复结束后可压缩。" : "压缩会保留聊天记录。"}</p>
            <button type="button" className="ghost-button" disabled={!runtime.threadId || busy || compacting} onClick={onCompact}>压缩上下文</button>
          </div>
        </div>
      </details>
      {useLocalCliSelector ? (
        <WorkbenchSelect
          label="AI 引擎"
          variant="toolbar"
          icon={<svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor"><path d="M11.5 1.8 3.8 11h5l-.3 7.2 7.7-9.4h-5l.3-7Z" /></svg>}
          title={activeCliClient ? `${activeCliClient.label} · ${LOCAL_CLI_STATUS_LABEL[activeCliClient.status]}` : "选择本机 AI 引擎"}
          value={localCliSnapshot?.activeCli ?? ""}
          displayLabel={activeCliClient ? activeCliClient.label : "选择 AI 引擎"}
          disabled={Boolean(localCli?.refreshing) || !localCliChoices.length}
          options={localCliChoices}
          onChange={nextId => {
            if (nextId === "codex" || nextId === "agy" || nextId === "grok") {
              localCli?.onSelectCli(nextId);
            }
          }}
          footer={(
            <div className="local-cli-select-footer">
              <button
                type="button"
                className="ghost-button"
                disabled={Boolean(localCli?.refreshing)}
                onClick={() => localCli?.onRefresh()}
              >
                {localCli?.refreshing ? "正在检查…" : "重新检查状态"}
              </button>
            </div>
          )}
        />
      ) : (
        <WorkbenchSelect
          label="会话模型"
          variant="toolbar"
          icon={<svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor"><path d="M11.5 1.8 3.8 11h5l-.3 7.2 7.7-9.4h-5l.3-7Z" /></svg>}
          title={model ? `${model.displayName} · ${reasoningEffortLabel(chosen.effort) || "默认"}${busy ? " · 下轮生效" : ""}` : "选择模型"}
          value={chosen.model ?? ""}
          displayLabel={model ? `${model.displayName} · ${reasoningEffortLabel(chosen.effort) || "默认"}` : "选择模型"}
          disabled={!modelChoices.length}
          options={modelChoices}
          onChange={nextId => {
            const next = models.find(entry => entry.model === nextId);
            if (next) onChange({ ...value, model: next.model, effort: next.defaultReasoningEffort ?? next.supportedReasoningEfforts[0], serviceTier: undefined });
          }}
          footer={<>
            {model && <div className="conversation__efforts" role="group" aria-label="思考等级"><small>思考等级</small><div>{model.supportedReasoningEfforts.map(effort => <button type="button" key={effort} aria-pressed={chosen.effort === effort} onClick={() => { onChange({ ...value, model: chosen.model, effort }); requestShortPopup(null); }}>{reasoningEffortLabel(effort)}</button>)}</div></div>}
            {!!model?.serviceTiers?.length && <div className="conversation__efforts" role="group" aria-label="运行速度"><small>运行速度</small><div>{[{ id: "", name: "默认" }, ...model.serviceTiers].map(tier => <button type="button" key={tier.id} aria-pressed={(value.serviceTier ?? "") === tier.id} onClick={() => { onChange({ ...value, serviceTier: tier.id || undefined }); requestShortPopup(null); }}>{tier.name}</button>)}</div></div>}
            {model && <div className="conversation__efforts" role="group" aria-label="公开摘要"><small>公开摘要</small><div>{[{ id: "", name: "默认" }, { id: "concise", name: "简洁" }, { id: "detailed", name: "详细" }].map(item => <button type="button" key={item.id} aria-pressed={(value.summary ?? "") === item.id} onClick={() => { onChange({ ...value, summary: (item.id || undefined) as ConversationControls["summary"] }); requestShortPopup(null); }}>{item.name}</button>)}</div></div>}
          </>}
        />
      )}
      <ConversationVoice threadId={runtime.threadId} disabled={locked} />
      {sendAction}
    </div>
    {runtime.rerouted && <small role="status">本轮已切换到 {runtime.rerouted.to}</small>}
    {enginePending && <small role="status">AI 引擎尚未连接，开始会话时将自动准备。<button type="button" onClick={() => setRevision(n => n + 1)}>刷新状态</button></small>}
    {(error || modeError || approvalError) && <small role="alert">{[error, modeError, approvalError].filter(Boolean).join("；")}<button type="button" onClick={() => setRevision(n => n + 1)}>刷新状态</button></small>}
  </div>;
}
