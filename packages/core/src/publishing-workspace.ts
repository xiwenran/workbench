import type { PublishingSnapshotCleanupReceipt } from './publishing-snapshot-cleanup.js';

export interface PublishingReview {
  rightsConfirmed: boolean;
  factsConfirmed: boolean;
  platformRulesConfirmed: boolean;
  aiGenerated?: boolean;
  commercial?: boolean;
}

export interface PublishingTask {
  schemaVersion: 1;
  taskId: string;
  platform: 'xiaohongshu' | 'x';
  channel: 'bitbrowser' | 'yixiaoer';
  profileId: string;
  accountId: string;
  title: string;
  content: string;
  images: string[];
  review?: PublishingReview;
}

export interface PublishingImageIdentity {
  sha256: string;
  width: number;
  height: number;
  ahash?: string;
}

export interface PublishingPageState {
  visibility?: string;
  scheduleTime?: string;
  declaration?: string;
  [key: string]: unknown;
}

export interface PublishingPreview {
  accountId: string;
  title: string;
  content: string;
  imageCount: number;
  targetId: string;
  imageKeys: string[];
  media?: { key: string; size: number; width: number; height: number; format: string }[];
  topics?: { id: string; name: string }[];
  pageSettings?: PublishingPageState;
  imageIdentities?: PublishingImageIdentity[];
  uploadSnapshot?: { directory: string; files: string[] };
}

export type PublishingSubmissionReceipt =
  | { postId: string; requestId: string; source: 'observed-create-response' }
  | { taskId: string; source: 'yixiaoer-create-response' };

export type PublicationEvidence =
  | { status: 'published'; postId: string; url: string; accountId: string; title: string; content: string; imageCount: number; imageHashes: string[]; imageIdentities?: PublishingImageIdentity[]; source: 'public-note' }
  | { status: 'published'; taskId: string; accountId: string; source: 'yixiaoer-task'; providerStatus: 'allsuccessful' }
  | { status: 'published'; postId: string; accountId: string; source: 'creator-published-list'; checkedAt: string; publishedAt: string }
  | { status: 'published'; postId: string; url: string; source: 'manual-publication' | 'manual-user-confirmation'; accountId?: string; title?: string; content?: string; imageCount?: number; imagesConfirmedByUser?: boolean; visibilityConfirmedByUser?: boolean }
  | { status: 'pending'; taskId?: string; accountId?: string; source: string; providerStatus?: string }
  | { status: 'unknown' | 'failed'; reason: string };

export interface PublishingDiagnostic {
  at: string;
  code: string;
  phase?: string;
  detail?: string;
}

export interface CreatorPublicationObservation {
  status: 'published' | 'matched' | 'not-found' | 'ambiguous' | 'unavailable' | 'unresolved';
  source?: string;
  accountId?: string;
  checkedAt: string;
  postId?: string;
  publishedAt?: string;
  reason?: string;
}

export interface MobilePublicationObservation {
  status: 'visible' | 'blocked' | 'failed';
  source?: string;
  activity?: string;
  screens?: Array<{ xmlFile?: string; pngFile?: string }>;
  observedAt: string;
  requestedPostId: string;
  directory: string;
  visibleTexts: string[];
  reason?: string;
}

export interface ManualPublicationReceipt {
  postId: string;
  reference?: string;
  recordedAt?: string;
  confirmedAt?: string;
  confirmation?: { account?: boolean; content?: boolean; images?: boolean; visibility?: boolean };
  originalAutomatic?: { status?: string };
}

export interface PublishingRecord {
  schemaVersion: 1;
  task: PublishingTask;
  digest: string;
  imageHashes: string[];
  status: 'preparing' | 'prepared' | 'submitting' | 'unknown' | 'failed' | 'published';
  preview?: PublishingPreview;
  evidence?: PublicationEvidence;
  updatedAt: string;
  submissionReceipt?: PublishingSubmissionReceipt;
  submissionLog?: Array<{ at: string; step: string; detail?: string }>;
  submissionFailure?: { code?: string; message?: string; at?: string };
  submissionDiagnostics?: PublishingDiagnostic[];
  creatorVerification?: CreatorPublicationObservation;
  publicVerification?: { status: 'verified' | 'pending' | 'mismatch' | 'login-required'; checkedAt: string; postId: string };
  mobileVerification?: MobilePublicationObservation;
  manualPublication?: ManualPublicationReceipt;
  snapshotCleanup?: PublishingSnapshotCleanupReceipt;
  attemptId?: string;
  contentKey?: string;
  reviewReport?: { passed: boolean; warnings: string[]; blockers: string[] };
}

export interface FeishuPublicationLink {
  recordId: string;
  fingerprint: string;
  bindingId: string;
  expected: string;
  sourceId?: string;
}

export interface PublishingBinding {
  id: string;
  name: string;
  platform: 'xiaohongshu';
  channel: 'bitbrowser' | 'yixiaoer';
  accountId: string;
  connectionId: string;
  enabled: boolean;
  verifiedAt?: string;
}

export interface PublishingAttemptStats {
  since: string;
  coverage: 'complete' | 'partial';
  preparationBeforeTracking: number | null;
  submissionBeforeTracking: number | null;
  preparationAttempts: number;
  preparationFailures: number;
  submissionAttempts: number;
  submissionFailures: number;
  unconfirmedSubmissions: number;
  previousOutcome?: { status: WorkspacePublication['status']; at: string; reason?: string };
  lastFailure?: { phase: 'preparation' | 'submission'; at: string; reason?: string };
  last?: { phase: 'preparation' | 'submission' | 'preflight'; outcome: string; at: string; reason?: string };
}

export interface WorkspacePublication {
  attemptStats?: PublishingAttemptStats;
  feishu?: FeishuPublicationLink;
  feishuApprovalPending?: boolean;
  feishuReviewRequired?: boolean;
  nextFeishuOutcomeCheckAt?: number;
  id: string;
  bindingId: string;
  task: PublishingTask;
  digest: string;
  scheduledAt: string;
  status: 'draft' | 'preparing' | 'prepared' | 'queued' | 'submitting' | 'unknown' | 'published' | 'failed' | 'cancelled';
  approvedDigest?: string;
  record?: PublishingRecord;
  message?: string;
  requiredAction?: 'login';
  updatedAt: string;
}

export interface PublishingWorkspaceState {
  version: 1;
  projectId: string;
  projectRoot: string;
  revision: number;
  bindings: PublishingBinding[];
  tasks: WorkspacePublication[];
}
