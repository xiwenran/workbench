import type { BootstrapState, WorkspaceDirectory } from '../shared/contracts.js';
import { ConversationModule } from './modules/ConversationModule.js';

export interface PublishingConversationProps {
  bootstrap: BootstrapState | null;
  workspaceDirectories: WorkspaceDirectory[];
  selectedProjectId: string;
  skillConfigurationRevision?: number;
  active?: boolean;
  onSelectProject: (id: string) => void;
  onAddWorkspaceDirectory?: () => Promise<string | null>;
  onTurnCompleted?: () => void;
  purpose?: 'task' | 'account' | 'settings';
}

export function PublishingConversation({ purpose = 'task', ...props }: PublishingConversationProps) {
  const placeholder = purpose === 'account' ? '告诉我需要登记哪个发布账号，我会整理为待核对草稿…' : purpose === 'settings' ? '描述需要调整的设置，我会整理建议供你核对…' : '告诉我发布哪些内容、使用哪个账号、安排在什么时间…';
  return <div className="publishing-conversation"><ConversationModule {...props} embedded composerPlaceholder={placeholder} /></div>;
}
