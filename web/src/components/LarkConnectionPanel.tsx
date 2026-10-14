import { useEffect, useRef, useState } from "react";
import { LarkApiError, larkApi, type LarkStatus } from "../lib/lark-api.js";
import { ConnectionGuide } from "./ConnectionGuide.js";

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
      if (id !== sequence.current) return false;
      setStatus(nextStatus);
      return nextStatus.toolAvailable && nextStatus.userAuthState === "ready" && !nextStatus.error;
    } catch (cause) {
      if (id === sequence.current) setError(cause instanceof LarkApiError ? cause.message : "读取飞书连接失败，请刷新重试。");
      return false;
    } finally { if (id === sequence.current) setBusy(false); }
  }
  useEffect(() => { void load(); return () => { ++sequence.current; }; }, []);
  return <section className="lark-connection-panel studio-settings-ai-block settings-service-card" aria-label="飞书连接设置">
    <div className="studio-settings-ai-block__head"><h4>飞书</h4><p className="muted">连接飞书账号，检查文档只读授权状态。</p></div>
    <p role="status">{status ? authText(status) : busy ? "正在读取本地状态…" : "连接状态未读取。"}</p>
    {(status?.error || error) && <p role="alert">{error || "飞书连接状态未能读取，请刷新后重试。"}</p>}
    <div className="settings-service-actions"><ConnectionGuide service="飞书" available={Boolean(status?.toolAvailable)} onCheck={load} /><button className="ghost-button" type="button" disabled={busy} onClick={() => void load()}>刷新状态</button></div>
    <p className="muted">具体内容的访问权限由飞书授权决定。此处不会修改授权。</p>
    <details className="lark-connection-panel__help"><summary>连接帮助</summary>
      <p>点击「开始连接」，按步骤准备应用、复制登录命令并在授权后检查结果。登录由飞书官方工具处理。</p>
    </details>
    {status && <details className="lark-connection-panel__help"><summary>授权信息</summary>
      <p className="muted">{status.scopes.length ? `已记录 ${status.scopes.length} 项授权，具体权限可在飞书账号中查看。` : "暂未取得授权记录。"}</p>
    </details>}
  </section>;
}
