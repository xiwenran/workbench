export interface RongjingBackupPreferences {
  cache: { autoCleanup: boolean; retentionDays: number };
  ai: { model: string };
}
export interface RongjingBackupCounts {
  templates: number;
  backgrounds: number;
  collages: number;
}
export interface RongjingBackupResult {
  backupId: string;
  downloadUrl: string;
  bytes: number;
  sha256: string;
  counts: RongjingBackupCounts;
  preferences: RongjingBackupPreferences;
}
export interface RongjingRestorePlan {
  planId: string;
  archiveSha256: string;
  targetSha256: string;
  expiresAt: number;
  mode: 'merge' | 'replace';
  changes: { added: string[]; skipped: string[]; replaced: string[]; removed: string[] };
  preferences: { before: RongjingBackupPreferences; after: RongjingBackupPreferences };
  warnings: string[];
}
export interface RongjingRestoreResult {
  transactionId: string;
  status: 'restored' | 'rolled_back' | 'recovery_required';
  recoveryId?: string;
  counts: RongjingBackupCounts;
  error?: string;
}
export interface RongjingRestoreCommitInput {
  planId: string;
  confirm: boolean;
  otherInstancesClosed: boolean;
}
export interface RongjingCacheStats {
  totalCount: number;
  totalBytes: number;
  expiredCount: number;
  expiredBytes: number;
  activeCount: number;
  rejectedCount: number;
}
export interface RongjingCachePlan {
  planId: string;
  expiresAt: number;
  days: number;
  stats: RongjingCacheStats;
  entries: { id: string; bytes: number }[];
}
export interface RongjingCacheResult {
  removedCount: number;
  removedBytes: number;
  retainedCount: number;
  errors: string[];
}
