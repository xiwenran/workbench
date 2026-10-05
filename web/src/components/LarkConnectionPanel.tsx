import { useEffect, useRef, useState } from "react";
import { larkApi, type LarkStatus } from "../lib/lark-api.js";

function authText(status: LarkStatus): string {
  if (!status.toolAvailable) return "未连接：未找到飞书连接工具。";
  switch (status.userAuthState) {
    case "ready": return "本机登录可用，具体文档访问与操作尚未验证。";
    case "needsRefresh": return "登录需刷新，请稍后在本机重新授权。";
    case "needsAuthorization": return "需重新授权：飞书尚未连接或原授权已失效。";
    default: return "登录状态尚未确认，请刷新本地状态。";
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
      if (id === sequence.current) setError(cause instanceof Error ? cause.message : "读取飞书连接失败，请刷新重试。");
    } finally { if (id === sequence.current) setBusy(false); }
  }
  useEffect(() => { void load(); return () => { ++sequence.current; }; }, []);
  return <section className="lark-connection-panel" aria-label="飞书连接设置">
    <p>查看本机飞书账号的认证状态与权限，按需完成授权。</p>
    <p role="status">{status ? authText(status) : busy ? "正在读取本地状态…" : "连接状态未读取。"}</p>
    {status?.toolAvailable && <p className="muted">连接工具已找到{status.version ? `，版本 ${status.version}` : "，版本未知"}。</p>}
    {status?.error && <p role="alert">{status.error}</p>}
    <button className="ghost-button" type="button" disabled={busy} onClick={() => void load()}>刷新本地状态</button>
    {error && <p role="alert">{error}</p>}
    <p className="muted">上传、排版和检索继续使用已有飞书技能；认证更新后，再验证真实调用。</p>
    <details className="lark-connection-panel__help"><summary>重新授权步骤</summary>
      <p>稍后在本机终端手动执行，再刷新本地状态。此处不会自动发起登录。</p>
      <pre><code>{'lark-cli auth login --scope "search:docs:read docs:document.content:read docx:document:readonly"'}</code></pre>
      <p className="muted">登录权限会累积，这条命令不会撤回已有权限。</p>
    </details>
    {status && <details className="lark-connection-panel__help"><summary>权限详情（{status.scopes.length} 项）</summary>
      <p className="muted">本机已记录的权限：{status.scopes.length ? status.scopes.join("、") : "暂无记录"}。权限记录不代表具体文档已验证可读。</p>
    </details>}
  </section>;
}
