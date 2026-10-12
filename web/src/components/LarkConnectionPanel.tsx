import { useEffect, useRef, useState } from "react";
import { LarkApiError, larkApi, type LarkStatus } from "../lib/lark-api.js";

function authText(status: LarkStatus): string {
  if (!status.toolAvailable) return "尚未准备飞书连接。";
  switch (status.userAuthState) {
    case "ready": return "已登录飞书。";
    case "needsRefresh": return "登录需要更新，请重新授权。";
    case "needsAuthorization": return "尚未登录或授权已失效，请重新授权。";
    default: return "登录状态暂不可用，请刷新状态。";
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
      if (id !== sequence.current) return;
      setStatus(nextStatus);
    } catch (cause) {
      if (id === sequence.current) setError(cause instanceof LarkApiError ? cause.message : "读取飞书连接失败，请刷新重试。");
    } finally { if (id === sequence.current) setBusy(false); }
  }
  useEffect(() => { void load(); return () => { ++sequence.current; }; }, []);
  return <section className="lark-connection-panel studio-settings-ai-block settings-service-card" aria-label="飞书连接设置">
    <div className="studio-settings-ai-block__head"><h4>飞书</h4><p className="muted">查看电脑上现有的飞书登录和授权状态。</p></div>
    <p role="status">{status ? authText(status) : busy ? "正在读取本地状态…" : "连接状态未读取。"}</p>
    {(status?.error || error) && <p role="alert">{error || "飞书连接状态未能读取，请刷新后重试。"}</p>}
    <div className="settings-service-actions"><button className="ghost-button" type="button" disabled={busy} onClick={() => void load()}>刷新状态</button></div>
    <p className="muted">具体内容的访问权限由飞书授权决定。此处不会修改授权。</p>
    <details className="lark-connection-panel__help"><summary>连接帮助</summary>
      <p>目前不能在图言中发起飞书登录。请先在电脑上的飞书连接工具完成登录，再回到此处刷新状态。</p>
    </details>
    {status && <details className="lark-connection-panel__help"><summary>授权信息</summary>
      <p className="muted">{status.scopes.length ? `已记录 ${status.scopes.length} 项授权，具体权限可在飞书账号中查看。` : "暂未取得授权记录。"}</p>
    </details>}
  </section>;
}
