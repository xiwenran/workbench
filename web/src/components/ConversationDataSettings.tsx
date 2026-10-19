import { useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../shared/contracts.js";
import type { CodexThread, SourceCodexSession } from "@core/conversation-types.js";
import { SourceConversationsPanel, SourceConversationViewer } from "./SourceConversationsPanel.js";
import { ArchivedConversationsPanel } from "./ArchivedConversationsPanel.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle } from "../lib/conversation-session-state.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
export function ConversationDataSettings({ bootstrap, directories, onImported }: {
  bootstrap: BootstrapState | null; directories: WorkspaceDirectory[]; onImported: (threadId: string, cwd: string) => void;
}) {
  const [source, setSource] = useState<SourceCodexSession | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanRecords, setScanRecords] = useState<CodexThread[]>([]);
  const [scanCursor, setScanCursor] = useState<string | null>(null);
  const [scanError, setScanError] = useState("");
  async function scan(cursor?: string) {
    if (scanBusy) return;
    setScanOpen(true); setScanBusy(true); setScanError("");
    try { const result = await conversationApi.list(undefined, cursor, true, { archived: false }); setScanRecords(records => cursor ? [...records, ...result.threads.filter(thread => !records.some(old => old.id === thread.id))] : result.threads); setScanCursor(result.nextCursor); }
    catch (cause) { setScanError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setScanBusy(false); }
  }
  const targets = [...new Map([
    ...directories.filter((directory) => directory.status === "available").map((directory) => [directory.cwd, { cwd: directory.cwd, name: directory.name }] as const),
    ...(bootstrap?.projects ?? []).filter((project) => project.status !== "missing").map((project) => [project.path, { cwd: project.path, name: project.name, projectId: project.id }] as const)
  ]).values()];
  return <div className="conversation-data-settings settings-page-stack"><ArchivedConversationsPanel onOpen={onImported} /><section className="settings-service-card"><h4>导入 Codex 会话</h4><p>工作台独立保存会话，不自动加载本机 Codex 记录。选择需要的记录后，在工作台副本中继续，原记录保留。</p>
    <button className="primary-button" onClick={() => setImportOpen(true)}>选择旧会话</button>
    {importOpen && <WorkbenchModal label="导入旧会话" onClose={() => { setImportOpen(false); setSource(null); }}><SourceConversationsPanel currentCwd="" directories={targets} nativeBusy={false} onView={setSource} onImported={(thread, cwd) => { setImportOpen(false); onImported(thread.id, cwd); }} />{source && <SourceConversationViewer source={source} onClose={() => setSource(null)} />}</WorkbenchModal>}
  </section><section className="settings-service-card"><h4>工作台旧会话</h4><p>按需补齐工作台原生历史记录，读取时间可能较长。</p><button className="ghost-button" disabled={scanBusy} onClick={() => void scan()}>补齐旧会话</button>
    {scanOpen && <WorkbenchModal label="工作台旧会话" onClose={() => setScanOpen(false)}>{scanBusy && <p role="status">正在读取旧会话…</p>}{scanError && <p role="alert">{scanError}</p>}{scanRecords.map(thread => <article key={thread.id}><div><strong title={sessionTitle(thread, "", false)}>{sessionTitle(thread, "", false)}</strong></div><button className="ghost-button" disabled={!thread.cwd} onClick={() => { setScanOpen(false); onImported(thread.id, thread.cwd!); }}>打开会话</button></article>)}{!scanBusy && !scanError && !scanRecords.length && <p>没有可显示的工作台旧会话。</p>}{scanCursor && <button className="ghost-button" disabled={scanBusy} onClick={() => void scan(scanCursor)}>读取更多旧会话</button>}</WorkbenchModal>}
  </section></div>;
}
