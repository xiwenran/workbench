import { useEffect, useRef, useState } from "react";
import type { WechatStatus } from "@core/wechat-types.js";
import type { CodexThread } from "@core/conversation-types.js";
import { wechatApi } from "../lib/wechat-api.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle } from "../lib/conversation-session-state.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { WechatChatImportSettings } from './WechatChatImportSettings.js';

const loginLabels: Record<string, string> = { wait: "使用微信扫码绑定", scaned: "请在微信中确认绑定", confirmed: "微信已绑定", expired: "二维码已过期，请重新获取" };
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
  return <div className="wechat-settings" aria-label="微信会话连接">
    <WechatChatImportSettings />
    {error && <p role="alert">{error}</p>}
    {status?.error && <p role="alert">{status.error}</p>}
    <section className="studio-settings-ai-block wechat-settings__card">
    <div className="studio-settings-ai-block__head"><h4>微信账号</h4><p className="muted">绑定微信，在微信中继续工作台会话。</p></div>
    <dl className="echo-rule-panel__metadata">
      <dt>账号绑定</dt><dd>{status?.loggedIn ? "已绑定" : "尚未绑定"}</dd>
      <dt>会话连接</dt><dd>{status?.connected ? "已连接" : status?.connecting ? "正在连接" : "未连接"}</dd>
      <dt>任务状态</dt><dd>{status?.awaitingApproval ? "等待确认" : status?.busy ? "正在处理" : "空闲"}</dd>
      <dt>待发送消息</dt><dd>{status?.queued ?? 0} 条</dd>
    </dl>
    {!available && <p className="muted">{status ? "需要工作台桌面版的内置通信服务。" : "正在读取微信状态…"}</p>}
    <div className="echo-rule-panel__actions wechat-settings__actions">
      <button type="button" className="primary-button" disabled={!available || busy || status?.connected || status?.connecting} onClick={() => void run(wechatApi.login)}>{status?.loggedIn ? "重新绑定微信" : "扫码绑定微信"}</button>
      <button type="button" className="ghost-button" disabled={!available || busy} onClick={() => void run(async () => {
        const [next, list] = await Promise.all([wechatApi.refresh(), conversationApi.list()]);
        if (mounted.current) setThreads(list.threads);
        return next;
      })}>刷新状态</button>
    </div>
    {qrImage && <div className="wechat-settings__qr">
      <img src={qrImage} alt="工作台微信绑定二维码" width="240" height="240" />
      <p role="status">{loginLabels[status?.loginStatus ?? "wait"] ?? "等待扫码状态"}</p>
    </div>}
    {!qrImage && status?.loginStatus === "expired" && <p role="status">{loginLabels.expired}</p>}
    </section>
    <section className="studio-settings-ai-block wechat-settings__card">
    <div className="studio-settings-ai-block__head"><h4>工作台会话</h4><p className="muted">选择会话，连接后发送消息即可继续任务。</p></div>
    <div className="wechat-settings__conversation-field"><span>连接会话</span>
      <WorkbenchSelect label="微信使用的工作台会话" value={threadId} disabled={busy || status?.connected || status?.connecting} onChange={setThreadId}
        options={[{ value: "", label: "选择工作台会话" }, ...threads.map(thread => ({ value: thread.id, label: sessionTitle(thread) }))]} />
    </div>
    <div className="echo-rule-panel__actions wechat-settings__actions">
      <button type="button" className="primary-button" disabled={!available || busy || !status?.loggedIn || !threadId || status.connected || status.connecting} onClick={() => void run(() => wechatApi.connect(threadId))}>连接工作台会话</button>
      <button type="button" className="ghost-button" disabled={busy || !(status?.connected || status?.connecting)} onClick={() => void run(wechatApi.disconnect)}>断开连接</button>
      {!!status?.queued && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(wechatApi.cancelPending)}>取消待发送消息</button>}
    </div>
    <p className="muted">支持文字、图片和文件，操作确认与结果在微信中返回。</p>
    <details><summary>查看会话指令</summary><p>/new 新建会话；/sessions 查看会话；/use 数字 切换会话；/compact 压缩会话；/stop 停止任务；/confirm 允许本次操作；/deny 拒绝；/answer 问题编号 回答。</p></details>
    </section>
  </div>;
}
