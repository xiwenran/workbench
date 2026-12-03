import { KnowledgeLibraryBrowser } from "../KnowledgeLibraryBrowser.js";
import type { KnowledgeIngestHandoff } from "../KnowledgeIngestPanel.js";
import type { KnowledgeIntakeHandoff } from "../KnowledgeIntakePanel.js";
import type { KnowledgeSaveHandoff } from "../KnowledgeSavePanel.js";
import type { KnowledgePreparationHandoff } from "../../lib/conversation-api.js";

export function KnowledgeModule({ onOpenSettings }: {
  onOpenSettings?: () => void;
  cwd?: string;
  projectId?: string;
  onPreparation?: (value: KnowledgePreparationHandoff) => void;
  saveHandoff?: KnowledgeSaveHandoff | null;
  onSaveHandoffConsumed?: (requestId: string) => void;
  ingestHandoff?: KnowledgeIngestHandoff | null;
  onIngestHandoffConsumed?: () => void;
  intakeHandoff?: KnowledgeIntakeHandoff | null;
  onIntakeHandoffConsumed?: () => void;
}) {
  return <section aria-label="知识库" className="studio-settings-main" style={{ flex: 1, minHeight: 0 }}>
    <header className="studio-settings-main__header"><h3>知识库</h3></header>
    <div className="studio-settings-main__body">
      <KnowledgeLibraryBrowser onOpenSettings={onOpenSettings} />
    </div>
  </section>;
}
