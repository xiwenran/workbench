import type { BootstrapState, WorkspaceDirectory } from "../shared/contracts.js";
import { ArchivedConversationsPanel } from "./ArchivedConversationsPanel.js";

export function ConversationDataSettings({
  onImported,
}: {
  bootstrap?: BootstrapState | null;
  directories?: WorkspaceDirectory[];
  onImported: (threadId: string, cwd: string) => void;
}) {
  return (
    <div className="conversation-data-settings settings-page-stack">
      <ArchivedConversationsPanel onOpen={onImported} />
    </div>
  );
}
