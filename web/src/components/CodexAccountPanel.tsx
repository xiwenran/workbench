import { WorkBuddyPanel } from "./WorkBuddyPanel.js";
import { useEffect, useRef, useState } from "react";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { accountPreference, codexAccountApi, remainingPercent, resetTime, validPreference } from "../lib/codex-account-api.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { rateLimitPeriodLabel } from "../lib/codex-rate-limit-format.js";
import { aiProviderApi, providerPreference, providerStateLabel } from "../lib/ai-provider-client.js";
import type { AiProvidersSnapshot } from "@core/ai-provider-types.js";

const STATE_LABEL = {
  unavailable: "AI 服务暂不可用，请重新打开工作台。", disconnected: "AI 连接中断，请刷新状态。", "signed-out": "尚未登录",
  "logging-in": "等待系统浏览器完成登录", ready: "已登录", "unsupported-account": "请使用 ChatGPT 账号登录"
};

export function CodexAccountPanel({ status, disconnected, refresh }: {
  status: CodexAccountStatus | null; disconnected: boolean; refresh: () => Promise<void>;
}) {
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const loginId = useRef<string | null>(null);
  const locked = useRef(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [apiKey, setApiKey] = useState("");
  const actualPreference = accountPreference(status);
  useEffect(() => {
    setModel(actualPreference?.model ?? ""); setEffort(actualPreference?.effort ?? "");
  }, [actualPreference?.model, actualPreference?.effort]);
  useEffect(() => { if (status && status.state !== "logging-in") loginId.current = null; }, [status?.state]);
  async function act(label: string, action: () => Promise<unknown>) {
    if (locked.current) return;
    locked.current = true; setPending(label); setError("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "账户操作失败，请重试。"); }
    finally { await refresh(); locked.current = false; setPending(""); }
  }
  const selected = status?.models.find((item) => item.model === model);
  const connected = !disconnected && status?.state === "ready";
  const waiting = status?.state === "logging-in";
  return <><AiProviderPanel /><WorkBuddyPanel /><section className="studio-settings-ai-block settings-service-card" aria-label="ChatGPT 账号">
    <div className="studio-settings-ai-block__head"><h4>ChatGPT 账号</h4>
      <p className="muted">在系统浏览器登录个人账号。本地导入、格式转换与历史记录可继续使用。</p></div>
    <p role="status">{disconnected ? "账户连接中断，请刷新状态。" : status ? STATE_LABEL[status.state] : "正在读取账号状态…"}</p>
    {status?.account?.email && <p>{status.account.email}{status.account.planType ? ` · ${status.account.planType}` : ""}</p>}
    <div className="settings-service-actions">
      {!connected && <button className="primary-button" disabled={Boolean(pending) || waiting || !status || status.state === "unavailable" || disconnected}
        onClick={() => void act("登录", async () => {
          const result = await codexAccountApi.login(); loginId.current = result.loginId;
          try { await workbenchApi.openExternal(result.authUrl); }
          catch { throw new Error("系统浏览器未能打开，请取消本次登录后重试。"); }
        })}>{pending === "登录" ? "正在打开浏览器…" : "登录 ChatGPT"}</button>}
      {waiting && <button className="ghost-button" disabled={Boolean(pending) || !loginId.current}
        onClick={() => void act("取消", () => codexAccountApi.cancel(loginId.current!))}>{pending === "取消" ? "正在取消…" : "取消登录"}</button>}
      {connected && <button className="ghost-button" disabled={Boolean(pending)} onClick={() => void act("退出", () => codexAccountApi.logout())}>退出账号</button>}
      <button className="ghost-button" disabled={Boolean(pending)} onClick={() => void act("刷新", refresh)}>刷新状态</button>
    </div>
    {waiting && !loginId.current && <p className="muted">这次登录由此前窗口发起，无法在此取消。请完成浏览器登录，或等待请求结束后刷新。</p>}
    {error && <p role="alert">{error}</p>}
    <details><summary>使用 OpenAI API 账户</summary><p className="muted">此方式按 OpenAI API 用量计费，与 ChatGPT 套餐额度分开。登录信息仅保存在工作台中。</p>
      <input type="password" autoComplete="off" aria-label="OpenAI API key" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
      <button disabled={!apiKey.trim() || Boolean(pending)} onClick={() => void act("API 登录", async () => { try { await codexAccountApi.loginApiKey(apiKey); } finally { setApiKey(""); } })}>连接 API 账户</button>
    </details>
    {connected && <>
      <div className="provider-form-grid">
        <label className="field-label">模型<WorkbenchSelect label="默认模型" value={selected ? model : ""} disabled={Boolean(pending)} onChange={(value) => { setModel(value); setEffort(""); }} options={[{ value: "", label: "请选择模型" }, ...status.models.map(item => ({ value: item.model, label: item.displayName }))]} /></label>
        <label className="field-label">思考强度<WorkbenchSelect label="默认思考强度" value={selected?.supportedReasoningEfforts.includes(effort) ? effort : ""} disabled={Boolean(pending) || !selected} onChange={setEffort} options={[{ value: "", label: "请选择强度" }, ...(selected?.supportedReasoningEfforts ?? []).map(value => ({ value, label: ({ none: "无", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "更高" } as Record<string, string>)[value] ?? value }))]} /></label>
      </div>
      {!validPreference(status) && <p role="alert">当前没有有效模型选择，请选择模型和支持的思考强度。</p>}
      <button className="ghost-button" disabled={Boolean(pending) || !validPreference(status, { model, effort })} onClick={() => void act("保存模型", () => codexAccountApi.preferences({ model, effort }))}>保存模型选择</button>
      <h4>账号额度</h4>
      {status.account?.type === "apiKey" ? <p className="muted">API 用量与费用请查看 OpenAI 账户账单。</p> : status.rateLimits.length ? status.rateLimits.map((bucket) => <article key={bucket.limitId} className="provider-card">
        <strong>{bucket.limitName ?? "账号额度"}</strong>
        {([bucket.primary, bucket.secondary] as const).map((window, index) => <p key={index}>{window
          ? `${rateLimitPeriodLabel(window)}${rateLimitPeriodLabel(window) === "额度窗口" ? "" : "额度"} · 剩余 ${remainingPercent(window)} · ${window.resetsAt === null ? resetTime(window) : `${resetTime(window)} 重置`}`
          : `${index === 0 ? "主要" : "次要"}额度暂不可用`}</p>)}
      </article>) : <p className="muted">当前额度暂不可用。</p>}
    </>}
    <p className="muted">生成图片：{status?.imageGeneration === "available" ? "可用" : status?.imageGeneration === "failed" ? "最近一次生成未成功" : "状态待确认"}</p>
  </section></>;
}

function AiProviderPanel() {
  const [snapshot, setSnapshot] = useState<AiProvidersSnapshot | null>(null);
  const [key, setKey] = useState("");
  const [remember, setRemember] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const lock = useRef(false);
  const status = snapshot?.providers.find(entry => entry.id === "deepseek");
  const preference = providerPreference(status);
  useEffect(() => { setModel(preference?.model ?? ""); setEffort(preference?.effort ?? ""); }, [preference?.model, preference?.effort]);
  useEffect(() => {
    let active = true;
    const receive = (next: AiProvidersSnapshot) => { if (active) setSnapshot(next); };
    void aiProviderApi.status().then(receive).catch(() => { if (active) setError("AI 服务状态读取失败，请刷新页面重试。"); });
    const unsubscribe = typeof EventSource === "undefined" ? () => {} : aiProviderApi.subscribe(receive, () => { if (active) setError("AI 服务连接中断，请刷新页面重试。"); });
    return () => { active = false; unsubscribe(); };
  }, []);
  async function act(action: () => Promise<AiProvidersSnapshot>) {
    if (lock.current) return;
    lock.current = true; setPending(true); setError("");
    try { setSnapshot(await action()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "AI 服务操作失败，请重试。"); }
    finally { lock.current = false; setPending(false); }
  }
  const selected = status?.models.find(entry => entry.model === model);
  return <section className="studio-settings-ai-block settings-service-card" aria-label="AI 服务">
    <div className="studio-settings-ai-block__head"><h4>新聊天默认服务</h4><p className="muted">已有会话继续使用原服务。生成图片使用 OpenAI。</p></div>
    <WorkbenchSelect label="新聊天默认服务" value={snapshot?.defaultProvider ?? "openai"} disabled={pending || !snapshot} options={[{ value: "openai", label: "ChatGPT" }, { value: "deepseek", label: "DeepSeek" }, { value: "workbuddy", label: "WorkBuddy" }]} onChange={value => void act(() => aiProviderApi.setDefault(value as "openai" | "deepseek" | "workbuddy"))} />
    <h4>DeepSeek</h4>
    <p className="muted">按 API 用量计费，与 ChatGPT 套餐额度分开。</p>
    <ol className="deepseek-setup-steps"><li>前往 <a href="https://platform.deepseek.com/api_keys" target="_blank" rel="noreferrer">DeepSeek 官方平台</a> 创建 API 密钥。</li><li>在下方保存密钥，再测试连接。</li><li>选择模型与思考强度，保存后新建聊天。</li></ol>
    <p role="status">{providerStateLabel(status)}</p>
    <label className="field-label">DeepSeek API 密钥<input type="password" autoComplete="off" spellCheck={false} aria-label="DeepSeek API 密钥" value={key} onChange={event => setKey(event.target.value)} /></label>
    <label className="credential-remember"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} /><span>在这台电脑记住密钥</span></label>
    <p className="muted">勾选后保存在当前系统账户的工作台私有目录；同一账户下的其他程序可能读取。不勾选则只在本次运行中使用。</p>
    <div className="settings-service-actions">
      <button className="primary-button" disabled={pending || !key.trim()} onClick={() => { const submitted = key.trim(); setKey(""); void act(() => aiProviderApi.saveKey(submitted, remember)); }}>保存密钥</button>
      {status?.errorCode && <button className="ghost-button" disabled={pending} onClick={() => void act(aiProviderApi.status)}>重试读取凭据</button>}
      <button className="ghost-button" disabled={pending || !status?.configured} onClick={() => void act(aiProviderApi.test)}>测试连接</button>
      <button className="ghost-button" disabled={pending || !status?.configured} onClick={() => { setKey(""); void act(aiProviderApi.disconnect); }}>断开 DeepSeek</button>
    </div>
    <div className="provider-form-grid">
      <label className="field-label">模型<WorkbenchSelect label="DeepSeek 默认模型" value={model} disabled={pending || !status?.models.length} options={status?.models.map(entry => ({ value: entry.model, label: entry.displayName })) ?? []} onChange={value => { const entry = status?.models.find(item => item.model === value); setModel(value); setEffort(entry?.defaultReasoningEffort ?? entry?.supportedReasoningEfforts[0] ?? ""); }} /></label>
      <label className="field-label">思考强度<WorkbenchSelect label="DeepSeek 思考强度" value={effort} disabled={pending || !selected} options={selected?.supportedReasoningEfforts.map(value => ({ value, label: ({none:'关闭',low:'轻量',high:'深入',max:'最高'} as Record<string,string>)[value]??value })) ?? []} onChange={setEffort} /></label>
    </div>
    <button className="ghost-button" disabled={pending || !selected?.supportedReasoningEfforts.includes(effort)} onClick={() => void act(() => aiProviderApi.preference("deepseek", model, effort))}>保存 DeepSeek 模型选择</button>
    {error && <p role="alert">{error}</p>}
  </section>;
}
