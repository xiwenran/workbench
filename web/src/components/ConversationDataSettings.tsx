import { useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../shared/contracts.js";
import type { SourceCodexSession } from "@core/conversation-types.js";
import { SourceConversationsPanel, SourceConversationViewer } from "./SourceConversationsPanel.js";
import { ArchivedConversationsPanel } from "./ArchivedConversationsPanel.js";
export function ConversationDataSettings({ bootstrap, directories, onImported }: {
  bootstrap: BootstrapState | null; directories: WorkspaceDirectory[]; onImported: (threadId: string, cwd: string) => void;
}) {
  const [source, setSource] = useState<SourceCodexSession | null>(null);
  const targets = [...new Map([
    ...directories.filter((directory) => directory.status === "available").map((directory) => [directory.cwd, { cwd: directory.cwd, name: directory.name }] as const),
    ...(bootstrap?.projects ?? []).filter((project) => project.status !== "missing").map((project) => [project.path, { cwd: project.path, name: project.name, projectId: project.id }] as const)
  ]).values()];
  return <div className="conversation-data-settings settings-page-stack"><ArchivedConversationsPanel onOpen={onImported} /><section className="settings-service-card"><h4>导入 Codex 会话</h4><p>图言独立保存会话，不自动加载本机 Codex 记录。选择需要的记录后，在图言副本中继续，原记录保留。</p>
    <SourceConversationsPanel currentCwd="" directories={targets} nativeBusy={false} onView={setSource} onImported={(thread, cwd) => onImported(thread.id, cwd)} />
    {source && <SourceConversationViewer source={source} onClose={() => setSource(null)} />}
  </section></div>;
}
