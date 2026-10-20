import { useEffect, useState } from "react";
import { echoApi } from "../lib/echo-api.js";

/** 只显示需要处理的异常；规则绑定和操作检查仍由现有后台管理。 */
export function EchoRulePanel() {
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [sourceCheckError, setSourceCheckError] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([echoApi.status(), echoApi.hookStatus(), echoApi.checkSource().catch(() => null)]).then(([rules, hooks, source]) => {
      if (!active) return;
      setUpdateAvailable(source?.changed ?? false);
      setSourceCheckError(source === null);
      setMessage(rules.error || !rules.enabled || !rules.snapshot || !hooks.available || !hooks.enabled ? "任务规则状态需要核对，请联系维护人员。当前会话保留原有配置。" : "");
    }).catch(() => { if (active) setMessage("任务规则状态无法确认，请重新打开工作台后重试。"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return <section className="settings-service-card" aria-label="任务规则状态"><h4>任务规则</h4><p>创作约定与操作检查由工作台加载。规则更新只用于之后新建的会话。</p>{loading ? <p role="status">正在检查…</p> : <>
    {message && <p role="alert">{message}</p>}
    {sourceCheckError && <p role="alert">暂无法检查 Echo 规则更新，已保存版本仍可供新会话使用。</p>}
    {updateAvailable ? <><p role="status">Echo 规则已有新版本。</p><button type="button" className="ghost-button" disabled={updating} onClick={() => { setUpdating(true); void echoApi.readSource().then(() => { setUpdateAvailable(false); setMessage(""); }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : "更新规则失败" )).finally(() => setUpdating(false)); }}>{updating ? "正在更新…" : "更新新会话规则"}</button></> : !message && <details><summary>查看状态</summary><p>当前已接入的规则与检查可用。</p></details>}
  </>}</section>;
}
