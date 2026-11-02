import { useEffect, useRef, useState } from "react";
import { BROWSER_EXTENSION_URL, type BrowserAutomationControl, type BrowserAutomationStatus } from "@core/browser-automation-types.js";
import { browserAutomationApi } from "../lib/browser-automation-api.js";
import { SettingsActions, SettingsCard, SettingsFold, SettingsRow, SettingsStatus, SettingsSwitch } from "./SettingsKit.js";

const stateLabels: Record<BrowserAutomationStatus["state"], string> = {
  unavailable: "浏览器操作暂不可用", off: "未连接", waiting_page: "已允许连接，等待在 Chrome 中选择页面",
  connecting: "正在连接页面", connected: "页面已连接", running: "正在操作页面", paused: "已暂停", error: "浏览器操作出现异常",
};

export function BrowserAutomationSettings() {
  const [status, setStatus] = useState<BrowserAutomationStatus | null>(null);
  const [profile, setProfile] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const generation = useRef(0);

  async function run(operation?: () => Promise<BrowserAutomationStatus>, syncProfile = false) {
    if (pending.current) return;
    pending.current = true;
    const current = ++generation.current;
    setBusy(true);
    setError("");
    try {
      const value = await (operation ? operation() : browserAutomationApi.status());
      if (current !== generation.current) return;
      setStatus(value);
      if (syncProfile) setProfile(value.profileDirectory ?? "");
    } catch {
      if (operation) {
        try {
          const value = await browserAutomationApi.status();
          if (current === generation.current) setStatus(value);
        } catch { /* 保留最后已知状态，下面明确提示读取失败。 */ }
      }
      if (current === generation.current) setError("浏览器操作状态未能确认，请刷新状态后重试。");
    } finally {
      if (current === generation.current) { pending.current = false; setBusy(false); }
    }
  }

  useEffect(() => {
    void run(undefined, true);
    return () => { generation.current++; pending.current = false; };
  }, []);

  function control(action: BrowserAutomationControl) {
    void run(() => browserAutomationApi.control(action));
  }

  return <SettingsCard title="浏览器操作">
    <p className="muted">允许 AI 在 Chrome 中读取和操作选定的网页，沿用当前会话。</p>
    <SettingsStatus tone={status?.available && (status.state === "connected" || status.state === "running") ? "ok" : error || status?.state === "error" || status?.state === "unavailable" ? "warn" : "off"}>
      {status ? stateLabels[status.state] : busy ? "正在读取状态…" : "状态待确认"}
    </SettingsStatus>
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {status?.message && <p className="muted">{status.message}</p>}
    <SettingsSwitch label="允许浏览器操作" checked={status?.enabled ?? false} disabled={busy || !status?.available} onChange={enabled => void run(() => browserAutomationApi.configure({ enabled, profileDirectory: status?.profileDirectory }))} />
    <SettingsActions>
      {status?.available && <>
        <button type="button" className="primary-button" disabled={busy || status.occupied || !["off", "error"].includes(status.state)} onClick={() => control("connect")}>连接浏览器</button>
        {status.state === "paused"
          ? <button type="button" className="ghost-button" disabled={busy || status.occupied} onClick={() => control("resume")}>恢复</button>
          : <button type="button" className="ghost-button" disabled={busy || !status.enabled || status.state === "off"} onClick={() => control("pause")}>暂停</button>}
        <button type="button" className="ghost-button" disabled={busy || !status.enabled && status.state === "off"} onClick={() => control("disconnect")}>断开</button>
      </>}
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run()}>刷新状态</button>
    </SettingsActions>
    <SettingsFold summary="安装与使用说明">
      <p>在日常使用的 Chrome 个人资料中安装扩展。点击连接后，在 Chrome 的扩展提示中选择页面并允许接管；允许连接不代表页面已连接。</p>
      <p>连接后，在新建的 AI 会话中使用浏览器操作；已有会话记录保留。</p>
      <p><a href={BROWSER_EXTENSION_URL} target="_blank" rel="noreferrer">安装官方 Playwright 扩展</a></p>
      <p>选定网页的内容、截图和操作结果会提供给 AI 处理。请按本次任务选择允许操作的页面。</p>
      <SettingsRow label="Chrome 个人资料目录">
        <input aria-label="Chrome 个人资料目录" placeholder="留空使用默认个人资料" value={profile} disabled={busy || !status?.available} onChange={event => setProfile(event.target.value)} />
      </SettingsRow>
      <p className="muted">使用 Chrome 的个人资料目录名，例如 Default 或 Profile 1。保存后重新连接生效。</p>
      <SettingsActions><button type="button" className="ghost-button" disabled={busy || !status?.available || profile.trim() === (status.profileDirectory ?? "")} onClick={() => void run(() => browserAutomationApi.configure({ enabled: status!.enabled, profileDirectory: profile.trim() || undefined }), true)}>保存个人资料</button></SettingsActions>
    </SettingsFold>
  </SettingsCard>;
}
