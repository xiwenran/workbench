import { useEffect, useState } from "react";
import { echoApi } from "../lib/echo-api.js";

/** 只显示需要处理的异常；规则绑定和操作检查仍由现有后台管理。 */
export function EchoRulePanel() {
  const [sourceLabel, setSourceLabel] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [hookUpdateAvailable, setHookUpdateAvailable] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [hookUpdating, setHookUpdating] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const [sourceCheckError, setSourceCheckError] = useState(false);
  const [hookSourceCheckError, setHookSourceCheckError] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([echoApi.status(), echoApi.hookStatus(), echoApi.checkSource().catch(() => null), echoApi.checkHookSource().catch(() => null)]).then(([rules, hooks, source, hookSource]) => {
      if (!active) return;
      setSourceLabel(source ? source.sourcePath.startsWith("echo-workflow:") ? "随包默认规则" : "已连接来源" : "");
      setUpdateAvailable(source?.changed ?? false);
      setHookUpdateAvailable(Boolean(hookSource?.changed || hooks.upgradePending));
      setSourceCheckError(source === null);
      setHookSourceCheckError(hookSource === null);
      setMessage(rules.error || hooks.unavailableReason ||
        (!rules.enabled || !rules.snapshot || !hooks.available || !hooks.enabled ? "任务规则状态需要核对，请联系维护人员。当前会话保留原有配置。" : ""));
    }).catch(() => { if (active) setMessage("任务规则状态无法确认，请重新打开工作台后重试。"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return <section className="settings-service-card" aria-label="任务规则状态"><h4>任务规则</h4>{loading ? <p role="status">正在检查…</p> : <>
    {sourceLabel && <p>更新来源：{sourceLabel}。</p>}
    {message && <p role="alert">{message}</p>}
    {sourceCheckError && <p role="alert">暂无法检查 Echo 规则更新，已保存版本仍可供新会话使用。</p>}
    {hookSourceCheckError && <p role="alert">暂无法检查操作检查更新，已保存版本保持不变。</p>}
    {updateAvailable ? <><p role="status">Echo 规则已有新版本。</p><button type="button" className="ghost-button" disabled={updating} onClick={() => { setUpdating(true); void echoApi.readSource().then(() => { setUpdateAvailable(false); setMessage(""); }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : "更新规则失败" )).finally(() => setUpdating(false)); }}>{updating ? "正在更新…" : "更新新会话规则"}</button></> : !message && <details><summary>查看状态</summary><p>当前已接入的规则与检查可用。</p></details>}
    {hookUpdateAvailable && <><p role="status">操作检查有更新。</p><button type="button" className="ghost-button" disabled={hookUpdating} onClick={() => { setHookUpdating(true); void echoApi.importHooks().then((result) => { setHookUpdateAvailable(false); setRestartRequired(true); if (!result.enabled) setMessage("操作检查版本已更新，但当前仍处于关闭状态。"); }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : "更新操作检查失败")).finally(() => setHookUpdating(false)); }}>{hookUpdating ? "正在更新…" : "更新操作检查"}</button></>}
    {restartRequired && <p role="status">操作检查已更新。请重开工作台后新建会话；已有会话继续使用原版本。</p>}
  </>}</section>;
}
