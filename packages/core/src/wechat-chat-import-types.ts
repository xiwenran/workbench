export type WechatChatTaskState = 'received' | 'importing' | 'waiting' | 'submitting' | 'analysing' | 'needs_answer' | 'replied' | 'failed' | 'uncertain' | 'duplicate';
export interface WechatChatTask {
  id: string; receivedAt: string; state: WechatChatTaskState; files: number;
  digest?: string; threadId?: string; cwd?: string; turnId?: string; error?: string; duplicateOf?: string;
  seenState?: WechatChatTaskState;
  participants?: string[]; identity?: string;
}
export interface WechatChatImportStatus {
  supported: boolean; enabled: boolean; inbox: string; error?: string;
  shareName?: string;
  tasks: WechatChatTask[];
}
