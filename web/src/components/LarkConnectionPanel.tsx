import { useEffect, useRef, useState } from "react";
import { LarkApiError, larkApi, type LarkStatus } from "../lib/lark-api.js";
import { ConnectionGuide } from "./ConnectionGuide.js";
import { SettingsActions, SettingsCard, SettingsRow } from "./SettingsKit.js";

function authText(status: LarkStatus): string {
  if (!status.toolAvailable) return "未准备";
  switch (status.userAuthState) {
    case "ready": return "已登录";
    case "needsRefresh": return "需要重新授权";
    case "needsAuthorization": return "未登录";
    default: return "状态不可用";
  }
}
export function LarkConnectionPanel() {
  const [status, setStatus] = useState<LarkStatus | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  async function load() {
    const id = ++sequence.current;
    setBusy(true); setError(""); setStatus(null);
    try {
      const nextStatus = await larkApi.status();
      if (id !== sequence.current) return false;
      setStatus(nextStatus);
      return nextStatus.toolAvailable && nextStatus.userAuthState === "ready" && !nextStatus.error;
    } catch (cause) {
      if (id === sequence.current) setError(cause instanceof LarkApiError ? cause.message : "读取飞书连接失败，请刷新重试。");
      return false;
    } finally { if (id === sequence.current) setBusy(false); }
  }
  useEffect(() => { void load(); return () => { ++sequence.current; }; }, []);
  const ready = Boolean(status?.toolAvailable && status.userAuthState === "ready" && !status.error);
  return <SettingsCard title="飞书" label="飞书连接设置">
    <SettingsRow label="连接状态"><span className={`zf-tag ${ready ? "is-ok" : status ? "is-warn" : ""}`} role="status">{status ? authText(status) : busy ? "读取中" : "未读取"}</span></SettingsRow>
    {status && <SettingsRow label="授权"><span className="sc-row__value">{status.scopes.length ? `${status.scopes.length} 项` : "暂无记录"}</span></SettingsRow>}
    {(status?.error || error) && <p className="sc__alert" role="alert">{error || "飞书连接状态未能读取，请刷新后重试。"}</p>}
    <SettingsActions>{!ready && <ConnectionGuide service="飞书" available={Boolean(status?.toolAvailable)} onCheck={load} />}<button className="ghost-button" type="button" disabled={busy} onClick={() => void load()}>刷新状态</button></SettingsActions>
  </SettingsCard>;
}
