export interface PublishingSnapshotCleanupPlan {
  digest: string;
  taskId: string;
  taskDigest: string;
  directory: string;
  files: { path: string; bytes: number; sha256: string }[];
  totalBytes: number;
  destination: 'trash';
}

export interface PublishingSnapshotCleanupReceipt {
  status: 'trashed' | 'unknown';
  at: string;
  planDigest: string;
  bytes: number;
  originalDirectory: string;
  quarantineDirectory?: string;
  code?: 'cleanup-started' | 'plan-changed' | 'quarantine-failed' | 'quarantine-mismatch' | 'trash-failed' | 'trash-not-confirmed';
}
