import { useEffect, useRef, useState } from "react";
import { knowledgeApi } from "../lib/knowledge-api.js";
import { conversationApi, type KnowledgePreparationHandoff } from "../lib/conversation-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function KnowledgeCapturePanel({ directories, onPreparation, initialText = "", initialSource = "", initialCwd }: { directories: string[]; onPreparation: (value: KnowledgePreparationHandoff) => void; initialText?: string; initialSource?: string; initialCwd?: string }) {
  const [cwd, setCwd] = useState(initialCwd && directories.includes(initialCwd) ? initialCwd : directories[0] ?? "");
  const [text, setText] = useState(initialText); const [source, setSource] = useState(initialSource);
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const mounted = useRef(false); const lock = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function prepare() {
    if (lock.current || !text.trim() || !directories.includes(cwd)) return;
    lock.current = true; setBusy(true); setError("");
    try {
      const [status, rules] = await Promise.all([knowledgeApi.status(), knowledgeApi.workflowRules()]);
      if (!status.connection?.enabled || !status.connection.readonly || !status.health.ok) throw new Error(status.health.error || "请先在设置中连接只读知识库。");
      if (!rules.companion?.readable) throw new Error("写作规范不可读取，请检查知识库设置。");
      const rule = rules.rules.find(value => value.id === "obsidian-capture");
      if (!rule?.readable || !rule.sha256) throw new Error("记录信息规则不可读取，请检查知识库设置。");
      if (!mounted.current) return;
      const requestId = crypto.randomUUID();
      const result = await conversationApi.start({ cwd, mode: "knowledgePreparation", preparation: { requestId, workflowId: "obsidian-capture", connection: status.connection, rule: { sourcePath: rule.sourcePath, sha256: rule.sha256 } } });
      if (result.link?.preparation?.requestId !== requestId || result.link.preparation.workflowId !== "obsidian-capture" || result.link.threadId !== result.thread.id || result.link.cwd !== cwd) throw new Error("记录会话信息不一致，请核对已创建的会话。");
      if (mounted.current) onPreparation({ requestId, thread: result.thread, link: result.link, intent: `请将以下信息整理为可审阅的知识记录草稿。${source.trim() ? `\n来源：${source.trim()}` : ""}\n\n${text}` });
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  return <section className="settings-service-card" aria-label="记录信息准备">
    <p>先在只读会话中整理信息，审阅完成稿后选择项目保存，再确认知识库去向。</p>
    <WorkbenchSelect label="准备工作目录" value={cwd} options={directories.map(value => ({ value, label: value }))} disabled={busy} onChange={setCwd} />
    {!directories.length && <p role="alert">请先登记工作目录或选择可用项目。</p>}
    <label className="field-label">信息正文<textarea aria-label="信息正文" rows={6} value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <label className="field-label">来源（可选）<input aria-label="信息来源" value={source} disabled={busy} onChange={event => setSource(event.target.value)} /></label>
    <button className="primary-button" disabled={busy || !text.trim() || !directories.includes(cwd)} onClick={() => void prepare()}>{busy ? "正在准备…" : "进入整理会话"}</button>
    {error && <p role="alert">{error}</p>}
  </section>;
}
