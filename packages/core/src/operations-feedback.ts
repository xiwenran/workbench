import type { FeedbackMapping, MetricKey, Metrics, ParsedFeedbackImport } from './operations-feedback-import.js';
import type { FeedbackTopicClassification } from './operations-feedback-topics.js';

export type FeedbackPlatform = 'xhs' | 'douyin' | 'x';

export interface FeedbackAccount {
  id: string;
  name: string;
  platform: FeedbackPlatform;
  platformAccountId: string;
  createdAt: string;
}

export interface FeedbackPublication {
  id: string;
  accountId: string;
  platformPostId: string;
  title: string;
  url: string | null;
  publishedAt: string | null;
  topic: string;
  topicSource?: 'manual' | 'ai';
  topicInputHash?: string;
  createdAt: string;
}

export interface FeedbackSnapshot {
  id: string;
  publicationId: string;
  observedAt: string;
  importedAt: string;
  basis: 'lifetime' | 'period';
  periodStart: string | null;
  periodEnd: string | null;
  metrics: Metrics;
  source: {
    kind: 'file' | 'yixiaoer' | 'bitbrowser';
    fileName: string;
    digest: string;
    coverage?: string;
    updatedAt?: string | null;
    metricColumns?: Partial<Record<MetricKey, string>>;
  };
}

export interface FeedbackPreview extends ParsedFeedbackImport {
  token: string;
  accountId: string;
  expiresAt: string;
  duplicate: boolean;
}

export interface FeedbackCollectionPlan {
  accountId: string;
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  mapping: FeedbackMapping;
  nextRunAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  state: 'idle' | 'running' | 'success' | 'failed';
  message: string;
  runId?: string;
  source?: 'yixiaoer' | 'bitbrowser';
  bindingKey?: string;
}

export interface FeedbackPublicationView extends FeedbackPublication {
  history: FeedbackSnapshot[];
  latest: FeedbackSnapshot | null;
}

export interface FeedbackAccountMetricSummary {
  value: number | null;
  known: number;
  total: number;
  exact: boolean;
}

export interface FeedbackAccountSummary {
  account: FeedbackAccount;
  publicationCount: number;
  latestObservedAt: string | null;
  metrics: Record<Exclude<MetricKey, 'avgWatchSeconds'>, FeedbackAccountMetricSummary>;
}

export interface FeedbackStorageStatus {
  snapshotCount: number;
  snapshotLimit: number;
  nearLimit: boolean;
}

export interface FeedbackView {
  accounts: FeedbackAccount[];
  publications: FeedbackPublicationView[];
  summaries: FeedbackAccountSummary[];
  snapshotCount: number;
  collectionPlans: FeedbackCollectionPlan[];
  storage?: FeedbackStorageStatus;
  topicClassification?: FeedbackTopicClassification;
}
