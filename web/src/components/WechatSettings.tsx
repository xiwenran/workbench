import { useEffect, useRef, useState } from "react";
import type { WechatStatus } from "@core/wechat-types.js";
import type { CodexThread } from "@core/conversation-types.js";
import { wechatApi } from "../lib/wechat-api.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle } from "../lib/conversation-session-state.js";

const loginLabels: Record<string, string> = { wait: "请用另一个微信扫码", scaned: "请在微信中确认绑定", confirmed: "微信已绑定", expired: "二维码已过期，请重新获取" };
export function WechatSettings() {
  const [status, setStatus] = useState<WechatStatus | null>(null);
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [threadId, setThreadId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false); const locked = useRef(false);
  const operationEpoch = useRef(0);
  useEffect(() => {
    mounted.current = true;
    Promise.all([wechatApi.status(), conversationApi.list()]).then(([next, list]) => {
      if (!mounted.current) return;
      setStatus(next); setThreads(list.threads); setThreadId(next.threadId ?? "");
    }).catch(reason => { if (mounted.current) setError(reason instanceof Error ? reason.message : "微信状态读取失败"); });
    return () => { mounted.current = false; };
  }, []);

  const qrImage = status?.qrImage;
  useEffect(() => {
    if (!qrImage) return;
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const next = await wechatApi.loginPoll(controller.signal);
          if (controller.signal.aborted) return;
          setStatus(next);
          if (next.loginStatus === "confirmed" || next.loginStatus === "expired") return;
          await new Promise(resolve => setTimeout(resolve, 1000));
        } catch (reason) {
          if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "扫码状态读取失败");
          return;
        }
      }
    })();
    return () => controller.abort();
  }, [qrImage]);

  const observeConnection = !!(status?.connected || status?.connecting || status?.busy || status?.queued);
  useEffect(() => {
    if (!observeConnection) return;
    let active = true; let reading = false;
    const timer = setInterval(() => {
      if (reading || locked.current) return;
      const epoch = operationEpoch.current; reading = true;
      wechatApi.status().then(next => {
        if (active && epoch === operationEpoch.current) setStatus(next);
      }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "微信状态读取失败"); })
        .finally(() => { reading = false; });
    }, 1000);
    return () => { active = false; clearInterval(timer); };
  }, [observeConnection]);

  async function run(operation: () => Promise<WechatStatus>) {
    if (locked.current) return;
    ++operationEpoch.current;
    locked.current = true; setBusy(true); setError("");
    try { const next = await operation(); if (mounted.current) setStatus(next); }
    catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : "微信操作失败"); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  const available = status?.available === true;
  return <section aria-label="微信会话连接">
    <h3>微信</h3>
    <p>绑定另一个微信，继续图言中的会话。现有一号、二号微信桥保持独立。</p>
    {error && <p role="alert">{error}</p>}
    {status?.error && <p role="alert">{status.error}</p>}
    <dl className="echo-rule-panel__metadata">
      <dt>账号绑定</dt><dd>{status?.loggedIn ? "已绑定" : "尚未绑定"}</dd>
      <dt>会话连接</dt><dd>{status?.connected ? "已连接" : status?.connecting ? "正在连接" : "未连接"}</dd>
      <dt>任务状态</dt><dd>{status?.awaitingApproval ? "等待确认" : status?.busy ? "正在处理" : "空闲"}</dd>
      <dt>待发送消息</dt><dd>{status?.queued ?? 0} 条</dd>
    </dl>
    {!available && <p className="muted">{status ? "需要图言桌面版的内置通信服务。" : "正在读取微信状态…"}</p>}
    <div className="echo-rule-panel__actions">
      <button type="button" className="ghost-button" disabled={!available || busy || status?.connected || status?.connecting} onClick={() => void run(wechatApi.login)}>{status?.loggedIn ? "重新绑定微信" : "扫码绑定微信"}</button>
      <button type="button" className="ghost-button" disabled={!available || busy} onClick={() => void run(async () => {
        const [next, list] = await Promise.all([wechatApi.refresh(), conversationApi.list()]);
        if (mounted.current) setThreads(list.threads);
        return next;
      })}>刷新状态</button>
    </div>
    {qrImage && <div style={{ textAlign: "center", padding: "16px 0" }}>
      <img src={qrImage} alt="图言微信绑定二维码" width="240" height="240" />
      <p role="status">{loginLabels[status?.loginStatus ?? "wait"] ?? "等待扫码状态"}</p>
    </div>}
    {!qrImage && status?.loginStatus === "expired" && <p role="status">{loginLabels.expired}</p>}
    <label className="field-label">图言会话
      <select aria-label="微信使用的图言会话" value={threadId} disabled={busy || status?.connected || status?.connecting} onChange={event => setThreadId(event.target.value)}>
        <option value="">选择图言会话</option>
        {threads.map(thread => <option key={thread.id} value={thread.id}>{sessionTitle(thread)}</option>)}
      </select>
    </label>
    <div className="echo-rule-panel__actions">
      <button type="button" className="primary-button" disabled={!available || busy || !status?.loggedIn || !threadId || status.connected || status.connecting} onClick={() => void run(() => wechatApi.connect(threadId))}>连接图言会话</button>
      <button type="button" className="ghost-button" disabled={busy || !(status?.connected || status?.connecting)} onClick={() => void run(wechatApi.disconnect)}>断开连接</button>
      {!!status?.queued && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(wechatApi.cancelPending)}>取消待发送消息</button>}
    </div>
    <p className="muted">连接后，先在微信发一条消息。文字、图片和文件进入所选会话，操作确认与回复从微信返回。</p>
    <details><summary>查看会话指令</summary><p>/new 新建会话；/sessions 查看会话；/use 数字 切换会话；/compact 压缩会话；/stop 停止任务；/confirm 允许本次操作；/deny 拒绝；/answer 问题编号 回答。</p></details>
  </section>;
}
