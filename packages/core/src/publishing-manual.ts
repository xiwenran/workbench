import type { PublishingRecord, PublicationEvidence } from './browser-publishing.js';

export type ManualPublicationObservation =
  | { status: 'available'; postId: string; accountId: string; title: string; content: string; imageCount: number; url: string }
  | { status: 'pending'; postId: string };
export interface ManualPublicationReceipt {
  postId: string;
  confirmedAt: string;
  confirmation: { account: true; content: true; images: true; visibility: true };
  originalAutomatic: Pick<PublishingRecord, 'status' | 'evidence' | 'submissionReceipt' | 'submissionLog' | 'submissionFailure'>;
}
export type ManualPublicationEvidence =
  | { status: 'pending'; taskId: string; source: 'manual-user-confirmation' }
  | { status: 'published'; postId: string; accountId: string; title: string; content: string; imageCount: number; url: string; source: 'manual-user-confirmation'; imagesConfirmedByUser: true; visibilityConfirmedByUser: true };

/** Return only the note ID. Query strings and fragments are never retained. */
export function normalizeManualPublicationReference(reference: unknown): string {
  if (typeof reference !== 'string' || reference.length > 4096 || /[\u0000-\u0020\u007f]/.test(reference)) throw new Error('请填写作品编号或官方作品链接');
  if (/^[a-f0-9]{24}$/i.test(reference)) return reference.toLowerCase();
  let url: URL; try { url = new URL(reference); } catch { throw new Error('作品链接格式无效'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.xiaohongshu.com' || url.port || url.username || url.password || /^https:\/\/[^/?#]*@/i.test(reference)) throw new Error('仅接受不含身份凭据的小红书官方 HTTPS 作品链接');
  const id = url.pathname.match(/^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/i)?.[1];
  if (!id) throw new Error('作品链接须指向明确的作品编号');
  return id.toLowerCase();
}

export function snapshotAutomaticPublication(record: PublishingRecord): ManualPublicationReceipt['originalAutomatic'] {
  return structuredClone({ status: record.status,
    ...(record.evidence !== undefined ? { evidence: record.evidence } : {}),
    ...(record.submissionReceipt !== undefined ? { submissionReceipt: record.submissionReceipt } : {}),
    ...(record.submissionLog !== undefined ? { submissionLog: record.submissionLog } : {}),
    ...(record.submissionFailure !== undefined ? { submissionFailure: record.submissionFailure } : {})
  });
}
export function automaticPublicationIds(record: PublishingRecord): string[] {
  const ids: string[] = [];
  if (record.submissionReceipt?.source === 'observed-create-response') ids.push(record.submissionReceipt.postId);
  const evidence: PublicationEvidence | undefined = record.evidence;
  if (evidence?.status === 'pending' && evidence.source === 'xiaohongshu-create-response') ids.push(evidence.taskId);
  return ids;
}
