import { useEffect, useRef, useState } from "react";
import { larkApi, type LarkStatus, type LarkTargets } from "../lib/lark-api.js";

const kindLabels = { docx: "新版文档", docs: "文档", wiki: "知识库页面", folder: "文件夹" };
export function safeLarkUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const host = url.hostname;
    const allowedHost = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*(?:feishu\.cn|larksuite\.com)$/.test(host);
    return url.protocol === "https:" && allowedHost && !url.username && !url.password && !url.port &&
      /^\/(?:docx|docs|wiki|drive\/folder)\/[A-Za-z0-9_-]{1,200}\/?$/.test(url.pathname) ? url.href : undefined;
  } catch { return undefined; }
}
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
  const [data, setData] = useState<LarkTargets | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  async function load() {
    const id = ++sequence.current;
    setBusy(true); setError(""); setNotice(""); setStatus(null); setData(null);
    const [statusResult, targetsResult] = await Promise.allSettled([larkApi.status(), larkApi.targets()]);
    if (id !== sequence.current) return;
    if (statusResult.status === "fulfilled") setStatus(statusResult.value);
    if (targetsResult.status === "fulfilled") setData(targetsResult.value);
    const failed = [statusResult, targetsResult].find((result) => result.status === "rejected");
    if (failed?.status === "rejected") setError(failed.reason instanceof Error ? failed.reason.message : "读取飞书连接失败，请刷新重试。");
    setBusy(false);
  }
  useEffect(() => { void load(); return () => { ++sequence.current; }; }, []);
  async function save() {
    if (busy || !data || !name.trim() || !safeLarkUrl(url.trim())) return;
    const id = ++sequence.current;
    setBusy(true); setError(""); setNotice("");
    try {
      const nextData = await larkApi.saveTarget({ name: name.trim(), url: url.trim() });
      if (id !== sequence.current) return;
      setData(nextData); setName(""); setUrl(""); setNotice("已保存常用入口，仅记录本地名称和链接。");
    } catch (cause) {
      if (id === sequence.current) setError(cause instanceof Error ? cause.message : "保存常用入口失败，请重试。");
    } finally { if (id === sequence.current) setBusy(false); }
  }
  return <section className="lark-connection-panel" aria-label="飞书连接设置">
    <p>查看本机飞书连接，保存常用文档与文件夹入口。</p>
    <p role="status">{status ? authText(status) : busy ? "正在读取本地状态…" : "连接状态未读取。"}</p>
    {status?.toolAvailable && <p className="muted">连接工具已找到{status.version ? `，版本 ${status.version}` : "，版本未知"}。</p>}
    {status?.error && <p role="alert">{status.error}</p>}
    <button className="ghost-button" type="button" disabled={busy} onClick={() => void load()}>刷新本地状态</button>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <p className="muted">上传、排版和检索继续使用已有飞书技能；认证更新后，再验证真实调用。</p>
    <details className="lark-connection-panel__help"><summary>重新授权步骤</summary>
      <p>稍后在本机终端手动执行，再刷新本地状态。此处不会自动发起登录。</p>
      <pre><code>{'lark-cli auth login --scope "search:docs:read docs:document.content:read docx:document:readonly"'}</code></pre>
      <p className="muted">登录权限会累积，这条命令不会撤回已有权限。</p>
      {status && <p className="muted">本机已记录的权限：{status.scopes.length ? status.scopes.join("、") : "暂无记录"}。权限记录不代表常用入口已验证可读。</p>}
    </details>
    <form className="lark-connection-panel__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className="field-label">入口名称<input aria-label="入口名称" value={name} maxLength={100} disabled={busy || !data} onChange={(event) => setName(event.target.value)} placeholder="例如：资料归档" required /></label>
      <label className="field-label">飞书内容链接<input aria-label="飞书内容链接" type="url" value={url} disabled={busy || !data} onChange={(event) => setUrl(event.target.value)} placeholder="粘贴飞书文档、知识库页面或文件夹链接" required /></label>
      {url.trim() && !safeLarkUrl(url.trim()) && <p role="alert">请填写 feishu.cn 或 larksuite.com 的 HTTPS 内容链接。</p>}
      <button className="ghost-button" disabled={busy || !data || !name.trim() || !safeLarkUrl(url.trim())}>保存常用入口</button>
    </form>
    <section className="lark-connection-panel__list" aria-label="飞书常用入口"><h4>常用入口</h4>
      {data?.targets.map((target) => <article className="lark-connection-panel__card" key={target.id}>
        <strong>{target.name}</strong><span className="muted">{kindLabels[target.kind]}</span>
        {safeLarkUrl(target.url) ? <a href={safeLarkUrl(target.url)} target="_blank" rel="noopener noreferrer">打开入口</a> : <span className="muted">链接格式有误，暂不能打开。</span>}
      </article>)}
      {data && !data.targets.length && <p className="muted">尚未保存常用入口。</p>}
      <p className="muted">登记只保存入口信息，不读取正文或更改分享权限。入口列表不限制飞书访问范围，实际云端权限由飞书决定。</p>
    </section>
  </section>;
}
