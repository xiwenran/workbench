import { useEffect, useState } from "react";
import { echoApi } from "../lib/echo-api.js";

/** 只显示需要处理的异常；规则绑定和操作检查仍由现有后台管理。 */
export function EchoRulePanel() {
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    void Promise.all([echoApi.status(), echoApi.hookStatus()]).then(([rules, hooks]) => {
      if (active) setMessage(rules.error || !rules.enabled || !rules.snapshot || !hooks.available || !hooks.enabled ? "任务规则状态需要核对，请联系维护人员。当前会话保留原有配置。" : "");
    }).catch(() => { if (active) setMessage("任务规则状态无法确认，请重新打开工作台后重试。"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return <section className="settings-service-card" aria-label="任务规则状态"><h4>任务规则</h4><p>创作约定与操作检查由工作台在后台加载。</p>{loading ? <p role="status">正在检查…</p> : message ? <p role="alert">{message}</p> : <details><summary>查看状态</summary><p>当前已接入的规则与检查可用。</p></details>}</section>;
}
