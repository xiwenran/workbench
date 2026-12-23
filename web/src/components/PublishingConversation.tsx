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
  const placeholder = purpose === 'account' ? '说明需要登记的发布账号，将整理为待核对草稿…' : purpose === 'settings' ? '描述需要调整的设置，将整理建议供核对…' : '说明发布内容、目标账号与排期时间…';
  return <div className="publishing-conversation"><ConversationModule {...props} embedded composerPlaceholder={placeholder} /></div>;
}
