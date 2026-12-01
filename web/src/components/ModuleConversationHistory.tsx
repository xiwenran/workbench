import { useEffect, useRef, useState } from "react";
import type { CodexThread } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle, sortSessionThreads } from "../lib/conversation-session-state.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function ModuleConversationHistory({ cwd, projectId, threadId, active, onSelect, onNew }: {
  cwd: string; threadId: string; active: boolean;
  projectId?: string;
  onSelect: (thread: CodexThread) => void; onNew: () => void;
}) {
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [pinned, setPinned] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  async function load(next?: string) {
    const request = ++epoch.current;
    setLoading(true); setError("");
    if (!next) { setThreads([]); setCursor(null); }
    try {
      const [result, preferences] = await Promise.all([
        conversationApi.list(cwd, next, false, { archived: false, projectId, includePinned: !next }),
        next || isTauriRuntime() ? undefined : conversationApi.preferences().catch(() => undefined),
      ]);
      if (request !== epoch.current) return;
      const scoped = result.threads.filter(thread => projectId || thread.cwd === cwd);
      if (!next) setPinned((result.pinnedThreads ?? preferences?.pinnedThreads ?? []).map(thread => thread.id));
      setThreads(previous => [...new Map((next ? [...previous, ...scoped] : [...scoped, ...(result.pinnedThreads ?? [])])
        .map(thread => [thread.id, thread])).values()]);
      setCursor(result.nextCursor);
    } catch (reason) {
      if (request === epoch.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (request === epoch.current) setLoading(false); }
  }
  useEffect(() => {
    setThreads([]); setCursor(null); setError(""); setLoading(false);
    return () => { ++epoch.current; };
  }, [cwd, projectId, active]);
  const ordered = [...pinned.flatMap(id => threads.filter(thread => thread.id === id)),
    ...sortSessionThreads(threads.filter(thread => !pinned.includes(thread.id)))];
  return <div className="module-conversation-actions" role="group" aria-label="模块会话">
    <button type="button" className="ghost-button" onClick={onNew}>新会话</button>
    <WorkbenchSelect label="会话记录" displayLabel="会话记录" value={threadId}
      disabled={!active || !cwd} onOpen={() => void load()}
      options={ordered.length ? ordered.map(thread => ({ value: thread.id, label: sessionTitle(thread), group: pinned.includes(thread.id) ? "置顶" : undefined })) : [{ value: "", label: loading ? "正在读取会话…" : error ? "会话读取失败" : "还没有会话记录", disabled: true }]}
      onChange={id => { const thread = threads.find(thread => thread.id === id); if (thread) onSelect(thread); }}
      footer={error || cursor ? <>{error && <p role="alert">{error}</p>}{error ? <button type="button" className="ghost-button" disabled={loading} onClick={() => void load()}>重试</button> : cursor && <button type="button" className="ghost-button" disabled={loading} onClick={() => void load(cursor)}>{loading ? "正在读取…" : "更多会话"}</button>}</> : undefined} />
  </div>;
}
