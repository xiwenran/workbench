export interface FeedbackTopicClassification {
  state: 'idle' | 'running' | 'success' | 'failed';
  pendingCount: number;
  message: string;
  updatedAt: string | null;
  retryBlocked?: boolean;
}
