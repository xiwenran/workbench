import type { KnowledgeUrlSource } from './knowledge-intake-types.js';
export interface KnowledgeRadarConfig { subscriptions: string[]; publicKeywords: string[]; relatedPaths: string[]; searchProvider: 'bing_rss' | null }
export interface KnowledgeRadarReport { layer: 'L1' | 'L2' | 'L3'; source: string; status: 'success' | 'failed' | 'rate_limited'; retrievedAt: string; updatedAt: string | null; missingFields: string[]; discovered: number; error?: string; truncated: boolean }
export interface KnowledgeRadarItem { id: string; layer: 'L1' | 'L2' | 'L3'; discoveredFrom: string; publishedAt: string | null; source?: KnowledgeUrlSource; url: string; error?: string }
export interface KnowledgeRadarRun { id: string; scope: string; createdAt: string; config: KnowledgeRadarConfig; reports: KnowledgeRadarReport[]; items: KnowledgeRadarItem[]; limits: { perSource: number; articles: number }; truncated: boolean }
