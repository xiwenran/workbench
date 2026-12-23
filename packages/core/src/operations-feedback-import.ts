export const METRIC_KEYS = [
  'views',
  'impressions',
  'likes',
  'comments',
  'shares',
  'saves',
  'followersGained',
  'profileClicks',
  'linkClicks',
  'avgWatchSeconds',
] as const;

export type MetricKey = typeof METRIC_KEYS[number];

export interface MetricValue {
  value: number | null;
  raw: string | null;
  exact: boolean;
  status: 'available' | 'not_provided';
}

export type Metrics = Record<MetricKey, MetricValue>;

export type FeedbackMapping = Partial<
  Record<MetricKey | 'postId' | 'title' | 'url' | 'publishedAt', string>
>;

export interface FeedbackImportInput {
  fileName: string;
  text: string;
  format: 'csv' | 'json';
  mapping: FeedbackMapping;
  observedAt: string;
  basis: 'lifetime' | 'period';
  periodStart?: string;
  periodEnd?: string;
}

export interface ImportedFeedbackRow {
  platformPostId: string;
  title: string;
  url: string | null;
  publishedAt: string | null;
  metrics: Metrics;
}

export interface ParsedFeedbackImport {
  fileName: string;
  digest: string;
  observedAt: string;
  basis: 'lifetime' | 'period';
  periodStart: string | null;
  periodEnd: string | null;
  rows: ImportedFeedbackRow[];
  columns: string[];
  mapping: FeedbackMapping;
}
