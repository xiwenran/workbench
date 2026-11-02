import { useEffect, useRef, useState } from "react";
import type { CodexThread } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle } from "../lib/conversation-session-state.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function ModuleConversationHistory({ cwd, threadId, active, onSelect, onNew }: {
  cwd: string; threadId: string; active: boolean;
  onSelect: (id: string) => void; onNew: () => void;
}) {
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  async function load(next?: string) {
    const request = ++epoch.current;
    setLoading(true); setError("");
    if (!next) { setThreads([]); setCursor(null); }
    try {
      const result = await conversationApi.list(cwd, next, false, { archived: false });
      if (request !== epoch.current) return;
      const scoped = result.threads.filter(thread => thread.cwd === cwd);
      setThreads(previous => next ? [...previous, ...scoped.filter(thread => !previous.some(old => old.id === thread.id))] : scoped);
      setCursor(result.nextCursor);
    } catch (reason) {
      if (request === epoch.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (request === epoch.current) setLoading(false); }
  }
  useEffect(() => {
    setThreads([]); setCursor(null); setError(""); setLoading(false);
    return () => { ++epoch.current; };
  }, [cwd, active]);
  return <div className="module-conversation-actions" role="group" aria-label="模块会话">
    <button type="button" className="ghost-button" onClick={onNew}>新会话</button>
    <WorkbenchSelect label="会话记录" displayLabel="会话记录" value={threadId}
      disabled={!active || !cwd} onOpen={() => void load()}
      options={threads.length ? threads.map(thread => ({ value: thread.id, label: sessionTitle(thread) })) : [{ value: "", label: loading ? "正在读取会话…" : error ? "会话读取失败" : "还没有会话记录", disabled: true }]}
      onChange={id => { if (threads.some(thread => thread.id === id && thread.cwd === cwd)) onSelect(id); }}
      footer={error || cursor ? <>{error && <p role="alert">{error}</p>}{error ? <button type="button" className="ghost-button" disabled={loading} onClick={() => void load()}>重试</button> : cursor && <button type="button" className="ghost-button" disabled={loading} onClick={() => void load(cursor)}>{loading ? "正在读取…" : "更多会话"}</button>}</> : undefined} />
  </div>;
}
