import { readDefaultApproval, readUiPreference, readUiTheme, writeDefaultApproval, writeUiPreference, writeUiTheme, type DefaultApproval, type UiTheme } from "../lib/ui-preferences.js";
import { useEffect, useRef, useState } from "react";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { accountPreference, codexAccountApi, remainingPercent, resetTime, validPreference } from "../lib/codex-account-api.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { rateLimitPeriodLabel } from "../lib/codex-rate-limit-format.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import { aiProviderApi, providerPreference, providerStateLabel } from "../lib/ai-provider-client.js";
import type { AiProvidersSnapshot } from "@core/ai-provider-types.js";
import { SettingsActions, SettingsCard, SettingsFold, SettingsRow, SettingsStatus, SettingsSwitch, type SettingsTone } from "./SettingsKit.js";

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
  const [loginChoice, setLoginChoice] = useState<"chatgpt" | "apiKey" | null>(null);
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
    finally {
      try { await refresh(); }
      catch { setError("账号状态刷新失败，请重试。"); }
      finally { locked.current = false; setPending(""); }
    }
  }
  const [account, setAccount] = useState<"openai" | "deepseek" | "gemini">("openai");
  const selected = status?.models.find((item) => item.model === model);
  const connected = !disconnected && status?.state === "ready";
  const waiting = status?.state === "logging-in";
  const activeLogin = status?.account?.type === "apiKey" ? "apiKey" : "chatgpt";
  const loginChoiceShown = waiting ? "chatgpt" : loginChoice ?? activeLogin;
  const loginDisabled = Boolean(pending) || waiting || !status || status.state === "unavailable" || disconnected;
  const retained = new Set(status?.retainedLogins ?? []);
  const switching = connected && activeLogin !== loginChoiceShown;
  useEffect(() => { setLoginChoice(null); }, [status?.account?.type]);
  return <><div className="settings-account-switch" role="tablist" aria-label="选择要设置的账号">
    {([["openai", "ChatGPT"], ["deepseek", "DeepSeek"], ["gemini", "Google Gemini"]] as const).map(([id, name]) => <button key={id} type="button" role="tab" aria-selected={account === id} className={account === id ? "is-active" : ""} onClick={() => { setAccount(id); if (id !== "openai") setApiKey(""); }}>{name}</button>)}
  </div>
  <AiProviderPanel section="default" />
  {account === "deepseek" && <AiProviderPanel section="deepseek" />}
  {account === "gemini" && <AiProviderPanel section="gemini" />}
  {account === "openai" && <SettingsCard title="OpenAI 连接">
    <SettingsStatus tone={disconnected || status?.state === "unavailable" || status?.state === "unsupported-account" ? "warn" : connected ? "ok" : "off"}>{connected ? activeLogin === "apiKey" ? "当前使用 OpenAI API" : "当前使用 ChatGPT 账号" : disconnected ? "账户连接中断，请刷新状态。" : status ? STATE_LABEL[status.state] : "正在读取账号状态…"}</SettingsStatus>
    {status?.account?.email && <SettingsRow label="登录账号"><span className="sc-row__value">{status.account.email}{status.account.planType ? ` · ${status.account.planType}` : ""}</span></SettingsRow>}
    <SettingsRow label="连接方式">
      <WorkbenchSelect label="连接方式" value={loginChoiceShown} disabled={loginDisabled} options={[{ value: "chatgpt", label: "ChatGPT 账号" }, { value: "apiKey", label: "OpenAI API 密钥" }]} onChange={(value) => {
        setLoginChoice(value === "apiKey" ? "apiKey" : "chatgpt"); setApiKey(""); setError("");
      }} />
    </SettingsRow>
    {loginChoiceShown === "apiKey" && <>
      <p className="sc__hint">API 用量由 OpenAI 平台单独计费，不占用 ChatGPT 套餐额度。</p>
      <SettingsRow label="API 密钥"><input type="password" autoComplete="off" aria-label="OpenAI API 密钥" placeholder={connected && activeLogin === "apiKey" ? "输入新密钥以更换" : "输入 OpenAI API 密钥"} disabled={loginDisabled} value={apiKey} onChange={(event) => setApiKey(event.target.value)} /></SettingsRow>
    </>}
    {(retained.size > 0 || switching) && <p className="sc__hint">{retained.size > 0 ? `已保留：${[retained.has("chatgpt") ? "ChatGPT 账号" : "", retained.has("apiKey") ? "API 密钥" : ""].filter(Boolean).join("和")}。切换只更换当前使用的一种，退出只移除当前这一种。` : "当前连接会留下。这一种还没有保存，完成连接后才会保留。"}</p>}
    <SettingsActions>
      {loginChoiceShown === "chatgpt" && (!connected || switching) && retained.has("chatgpt") && <button className="primary-button" disabled={loginDisabled}
        onClick={() => void act("切换", () => codexAccountApi.activate("chatgpt"))}>{pending === "切换" ? "正在切换…" : "使用已保存的 ChatGPT 账号"}</button>}
      {loginChoiceShown === "chatgpt" && (!connected || switching) && <button className={retained.has("chatgpt") ? "ghost-button" : "primary-button"} disabled={loginDisabled}
        onClick={() => void act("登录", async () => {
          const result = await codexAccountApi.login(); loginId.current = result.loginId;
          if (result.authUrl) {
            try { await workbenchApi.openExternal(result.authUrl); }
            catch { throw new Error("系统浏览器未能打开，请取消本次登录后重试。"); }
          }
        })}>{pending === "登录" ? "正在打开浏览器…" : retained.has("chatgpt") ? "重新登录" : "登录 ChatGPT"}</button>}
      {loginChoiceShown === "apiKey" && (!connected || switching) && retained.has("apiKey") && <button className="primary-button" disabled={loginDisabled}
        onClick={() => void act("切换", () => codexAccountApi.activate("apiKey"))}>{pending === "切换" ? "正在切换…" : "使用已保存的 API 密钥"}</button>}
      {loginChoiceShown === "apiKey" && <button className="primary-button" disabled={!apiKey.trim() || loginDisabled} onClick={() => void act("API 登录", async () => {
        try { await codexAccountApi.loginApiKey(apiKey); } finally { setApiKey(""); }
      })}>{pending === "API 登录" ? "正在连接…" : connected && !switching ? "更换密钥" : "连接 OpenAI API"}</button>}
      {waiting && <button className="ghost-button" disabled={Boolean(pending) || !loginId.current}
        onClick={() => void act("取消", () => codexAccountApi.cancel(loginId.current!))}>{pending === "取消" ? "正在取消…" : "取消登录"}</button>}
      <button className="ghost-button" disabled={Boolean(pending)} onClick={() => void act("刷新", refresh)}>刷新状态</button>
      {connected && !switching && <button className="ghost-button sc__danger" disabled={Boolean(pending)} onClick={() => void act("退出", () => codexAccountApi.logout())}>{activeLogin === "apiKey" ? "断开 API 连接" : "退出账号"}</button>}
    </SettingsActions>
    {waiting && !loginId.current && <p className="sc__hint">这次登录由此前窗口发起，无法在此取消。请完成浏览器登录，或等待请求结束后刷新。</p>}
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {connected && activeLogin === "chatgpt" && <>
      <hr className="sc__divider" />
      <h5 className="sc__subtitle">账号额度</h5>
      {status.rateLimits.length ? status.rateLimits.map((bucket) => <article key={bucket.limitId} className="sc-quota">
        <strong>{bucket.limitName ?? "账号额度"}</strong>
        {([bucket.primary, bucket.secondary] as const).map((window, index) => <p key={index}>{window?.usedPercent != null && <span className="sc-quota__bar" aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(100, 100 - window.usedPercent))}%` }} /></span>}{window
          ? `${rateLimitPeriodLabel(window)}${rateLimitPeriodLabel(window) === "额度窗口" ? "" : "额度"} · 剩余 ${remainingPercent(window)} · ${window.resetsAt === null ? resetTime(window) : `${resetTime(window)} 重置`}`
          : `${index === 0 ? "主要" : "次要"}额度暂不可用`}</p>)}
      </article>) : <p className="sc__hint">当前额度暂不可用。</p>}
    </>}
    
    {connected && status?.imageGeneration === "failed" && <p className="sc__alert" role="alert">最近一次图片生成未成功，请在生成任务中查看原因并重试。</p>}
  </SettingsCard>}
  <SettingsCard title="默认值">
  {account === "openai" && connected && <>
      <SettingsRow label="模型"><WorkbenchSelect label="默认模型" value={selected ? model : ""} disabled={Boolean(pending)} onChange={(value) => { setModel(value); setEffort(status.models.find(item => item.model === value)?.defaultReasoningEffort ?? ""); }} options={[{ value: "", label: "请选择模型" }, ...status.models.map(item => ({ value: item.model, label: item.displayName }))]} /></SettingsRow>
      <SettingsRow label="思考强度"><WorkbenchSelect label="默认思考强度" value={selected?.supportedReasoningEfforts.includes(effort) ? effort : ""} disabled={Boolean(pending) || !selected} onChange={setEffort} options={[{ value: "", label: "请选择强度" }, ...(selected?.supportedReasoningEfforts ?? []).map(value => ({ value, label: ({ none: "无", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "更高" } as Record<string, string>)[value] ?? value }))]} /></SettingsRow>
      {!validPreference(status) && <p className="sc__alert" role="alert">当前没有有效模型选择，请选择模型和支持的思考强度。</p>}
      <SettingsActions><button className="ghost-button" disabled={Boolean(pending) || !validPreference(status, { model, effort })} onClick={() => void act("保存模型", () => codexAccountApi.preferences({ model, effort }))}>保存模型选择</button></SettingsActions>
  </>}
  <DefaultApprovalRow />
  </SettingsCard>
  <UiFeedbackCard /></>;
}

function AiProviderPanel({ section }: { section: "default" | "deepseek" | "gemini" }) {
  const [snapshot, setSnapshot] = useState<AiProvidersSnapshot | null>(null);
  const [key, setKey] = useState("");
  const [remember, setRemember] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const lock = useRef(false);
  const targetId = section === "gemini" ? "gemini" : "deepseek";
  const status = snapshot?.providers.find(entry => entry.id === targetId);
  const preference = providerPreference(status);
  useEffect(() => { setModel(preference?.model ?? ""); setEffort(preference?.effort ?? ""); }, [targetId, preference?.model, preference?.effort]);
  useEffect(() => { setKey(""); setError(""); }, [targetId]);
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
  const tone: SettingsTone = status?.state === "ready" ? "ok" : status?.state === "error" || status?.state === "unavailable" ? "warn" : "off";
  const isGemini = section === "gemini";
  const title = isGemini ? "Google Gemini" : "DeepSeek";
  const desc = isGemini
    ? "直连 Google AI Studio 官方 API，按官方额度或用量计费。"
    : "按 API 用量计费，与 ChatGPT 套餐额度分开。";
  const keyLabel = isGemini ? "Google Gemini API 密钥" : "DeepSeek API 密钥";
  const consoleUrl = isGemini ? "https://aistudio.google.com/apikey" : "https://platform.deepseek.com/api_keys";
  const consoleName = isGemini ? "Google AI Studio" : "DeepSeek 官方平台";
  return <>
    {section === "default" && <SettingsCard title="新聊天默认服务" label="AI 服务" description="已有会话继续使用原服务。生成图片统一使用 GPT 内置出图。">
      <SettingsRow label="默认服务"><WorkbenchSelect label="新聊天默认服务" value={snapshot?.defaultProvider ?? "openai"} disabled={pending || !snapshot} options={[{ value: "openai", label: "ChatGPT" }, { value: "deepseek", label: "DeepSeek" }, { value: "gemini", label: "Google Gemini" }]} onChange={value => void act(() => aiProviderApi.setDefault(value as "openai" | "deepseek" | "gemini"))} /></SettingsRow>
    </SettingsCard>}
    {(section === "deepseek" || section === "gemini") && <SettingsCard title={title} description={desc}>
      <SettingsStatus tone={tone}>{providerStateLabel(status)}</SettingsStatus>
      <SettingsFold summary="如何获取密钥"><ol className="deepseek-setup-steps"><li>前往 <a href={consoleUrl} target="_blank" rel="noreferrer">{consoleName}</a> 创建官方 API 密钥。</li><li>在下方保存密钥，再点击「测试连接」验证并同步可用模型。</li><li>选择模型与思考强度，保存后新建聊天即可使用。</li></ol></SettingsFold>
      <SettingsRow label={keyLabel}><input type="password" autoComplete="off" spellCheck={false} aria-label={keyLabel} placeholder={status?.configured ? "已保存，输入新密钥可替换" : "粘贴 API 密钥"} value={key} onChange={event => setKey(event.target.value)} /></SettingsRow>
      <SettingsSwitch label="在这台电脑记住密钥" checked={remember} onChange={setRemember} />
      <SettingsActions>
        <button className="primary-button" disabled={pending || !key.trim()} onClick={() => { const submitted = key.trim(); setKey(""); void act(() => isGemini ? aiProviderApi.saveProviderKey("gemini", submitted, remember) : aiProviderApi.saveKey(submitted, remember)); }}>保存密钥</button>
        <button className="ghost-button" disabled={pending || !status?.configured && !status?.errorCode} onClick={() => void act(() => isGemini ? aiProviderApi.testProvider("gemini") : aiProviderApi.test())}>{status?.errorCode ? '重试验证连接' : '测试连接'}</button>
        <button className="ghost-button sc__danger" disabled={pending || !status?.configured} onClick={() => { setKey(""); void act(() => isGemini ? aiProviderApi.disconnectProvider("gemini") : aiProviderApi.disconnect()); }}>断开 {title}</button>
      </SettingsActions>
      <hr className="sc__divider" />
      <SettingsRow label="模型"><WorkbenchSelect label={`${title} 默认模型`} value={model} disabled={pending || !status?.models.length} options={status?.models.map(entry => ({ value: entry.model, label: entry.displayName })) ?? []} onChange={value => { const entry = status?.models.find(item => item.model === value); setModel(value); setEffort(entry?.defaultReasoningEffort ?? entry?.supportedReasoningEfforts[0] ?? ""); }} /></SettingsRow>
      <SettingsRow label="思考强度"><WorkbenchSelect label={`${title} 思考强度`} value={effort} disabled={pending || !selected} options={selected?.supportedReasoningEfforts.map(value => ({ value, label: ({none:'关闭',low:'轻量',medium:'标准',high:'深入',max:'最高'} as Record<string,string>)[value]??value })) ?? []} onChange={setEffort} /></SettingsRow>
      <SettingsActions><button className="ghost-button" disabled={pending || !selected?.supportedReasoningEfforts.includes(effort)} onClick={() => void act(() => aiProviderApi.preference(targetId, model, effort))}>保存 {title} 模型选择</button></SettingsActions>
      {error && <p className="sc__alert" role="alert">{error}</p>}
    </SettingsCard>}
  </>;
}

function UiFeedbackCard() {
  const [theme, setTheme] = useState<UiTheme>(() => readUiTheme());
  const [notify, setNotify] = useState(() => readUiPreference("notify"));
  const [reduceMotion, setReduceMotion] = useState(() => readUiPreference("reduceMotion"));
  return <SettingsCard title="提示与反馈">
    <SettingsRow label="界面皮肤">
      <WorkbenchSelect
        label="界面皮肤"
        value={theme}
        options={[
          { value: "paper-teal", label: "白纸印刷（默认）" },
          { value: "classic", label: "经典中性" },
        ]}
        onChange={(next) => {
          const picked: UiTheme = next === "classic" ? "classic" : "paper-teal";
          setTheme(picked);
          writeUiTheme(picked);
        }}
      />
    </SettingsRow>
    <SettingsSwitch label="完成时提醒" checked={notify} onChange={(on) => { setNotify(on); writeUiPreference("notify", on); }} />
    <SettingsSwitch label="减少动态效果" checked={reduceMotion} onChange={(on) => { setReduceMotion(on); writeUiPreference("reduceMotion", on); }} />
  </SettingsCard>;
}

function DefaultApprovalRow() {
  const [value, setValue] = useState<DefaultApproval>(() => readDefaultApproval());
  const desktop = isTauriRuntime();
  const options = desktop
    ? [
        { value: "auto", label: "帮我批准" },
        { value: "request", label: "请求批准" },
        { value: "custom", label: "自定义（config.toml）" },
      ]
    : [
        { value: "request", label: "请求批准" },
        { value: "auto", label: "帮我批准" },
        { value: "full", label: "完全访问权限" },
      ];
  const current = desktop && value === "full" ? "auto" : !desktop && value === "custom" ? "auto" : value;
  return <SettingsRow label="审批方式"><WorkbenchSelect label="默认审批方式" value={current}
    options={options}
    onChange={(next) => { setValue(next as DefaultApproval); writeDefaultApproval(next as DefaultApproval); }} /></SettingsRow>;
}
