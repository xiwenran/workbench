import { createHash } from 'node:crypto';
import type { FeedbackPublication } from './operations-feedback.js';

export interface FeedbackTopicClassification {
  state: 'idle' | 'running' | 'success' | 'failed';
  pendingCount: number;
  message: string;
  updatedAt: string | null;
  retryBlocked?: boolean;
}
export type FeedbackTopicClassifier = (input: {
  items: Array<{ id: string; title: string }>;
  existingTopics: string[];
  signal: AbortSignal;
}) => Promise<Array<{ id: string; topic: string }>>;

export const topicInputHash = (title: string) => createHash('sha256').update(title).digest('hex');

export function needsFeedbackTopic(publication: FeedbackPublication) {
  return publication.topicSource !== 'manual' && (publication.topicSource === 'ai' || !publication.topic.trim()) &&
    publication.topicInputHash !== topicInputHash(publication.title);
}

export function validateFeedbackTopics(items: Array<{ id: string }>, output: unknown): Map<string, string> {
  const expected = new Set(items.map(item => item.id));
  if (!Array.isArray(output) || output.length !== expected.size) throw new Error('AI 选题结果缺少作品或数量不符');
  const topics = new Map<string, string>();
  for (const item of output) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !expected.delete(item.id)) {
      throw new Error('AI 选题结果包含未知或重复的作品编号');
    }
    if (typeof item.topic !== 'string' || item.topic.length > 100 || /[\x00-\x1f\x7f]/.test(item.topic) || item.topic.trim() === '__untagged__') {
      throw new Error('AI 选题结果包含无效的标签');
    }
    topics.set(item.id, item.topic.trim());
  }
  return topics;
}
