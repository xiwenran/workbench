import { useEffect, useRef, useState } from "react";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { accountPreference, codexAccountApi, remainingPercent, resetTime, validPreference } from "../lib/codex-account-api.js";
import { workbenchApi } from "../lib/workbench-api.js";

const STATE_LABEL = {
  unavailable: "内置引擎不可用", disconnected: "引擎连接中断", "signed-out": "尚未登录",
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
  return <section className="studio-settings-ai-block" aria-label="内置 Codex 账号">
    <div className="studio-settings-ai-block__head"><h4>内置 Codex · ChatGPT 账号</h4>
      <p className="muted">在系统浏览器登录个人账号。本地导入、格式转换与历史记录可继续使用。</p></div>
    <p className="muted">内置引擎版本：{status?.engine.runtimeVersion ?? "暂不可用"}</p>
    <p role="status">{disconnected ? "账户连接中断，请刷新状态。" : status ? STATE_LABEL[status.state] : "正在读取账号状态…"}</p>
    {status?.account?.email && <p>{status.account.email}{status.account.planType ? ` · ${status.account.planType}` : ""}</p>}
    <div className="artifact-list">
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
    <details><summary>使用自己的 OpenAI API key</summary><p className="muted">此方式使用 API 账户计费，与 ChatGPT／Codex 套餐额度分开。认证由内置引擎保存在图言独立目录。</p>
      <input type="password" autoComplete="off" aria-label="OpenAI API key" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
      <button disabled={!apiKey.trim() || Boolean(pending)} onClick={() => void act("API 登录", async () => { try { await codexAccountApi.loginApiKey(apiKey); } finally { setApiKey(""); } })}>连接 API 账户</button>
    </details>
    {connected && <>
      <div className="provider-form-grid">
        <label className="field-label">模型<select value={selected ? model : ""} disabled={Boolean(pending)} onChange={(event) => { setModel(event.target.value); setEffort(""); }}>
          <option value="">请选择模型</option>{status.models.map((item) => <option key={item.id} value={item.model}>{item.displayName}</option>)}
        </select></label>
        <label className="field-label">思考强度<select value={selected?.supportedReasoningEfforts.includes(effort) ? effort : ""} disabled={Boolean(pending) || !selected} onChange={(event) => setEffort(event.target.value)}>
          <option value="">请选择强度</option>{selected?.supportedReasoningEfforts.map((item) => <option key={item} value={item}>{item}</option>)}
        </select></label>
      </div>
      {!validPreference(status) && <p role="alert">当前没有有效模型选择，请选择模型和支持的思考强度。</p>}
      <button className="ghost-button" disabled={Boolean(pending) || !validPreference(status, { model, effort })} onClick={() => void act("保存模型", () => codexAccountApi.preferences({ model, effort }))}>保存模型选择</button>
      <h4>账号额度</h4>
      {status.account?.type === "apiKey" ? <p className="muted">API 用量与费用请查看 OpenAI 账户账单。</p> : status.rateLimits.length ? status.rateLimits.map((bucket) => <article key={bucket.limitId} className="provider-card">
        <strong>{bucket.limitName ?? bucket.limitId}</strong><span className="muted"> · {bucket.limitId}</span>
        {([bucket.primary, bucket.secondary] as const).map((window, index) => <p key={index}>{window
          ? `${window.windowDurationMins === null ? "时间窗未知" : `${window.windowDurationMins} 分钟`} · 剩余 ${remainingPercent(window)} · ${resetTime(window)}`
          : `${index === 0 ? "主要" : "次要"}额度暂不可用`}</p>)}
      </article>) : <p className="muted">当前额度暂不可用。</p>}
    </>}
    <p className="muted">出图能力：{status?.imageGeneration === "available" ? "后台已验证支持" : status?.imageGeneration === "failed" ? "最近验证失败" : "尚未验证"}</p>
  </section>;
}
