/** 两条发布渠道共用；调用方负责把各自事实记录映射到同一状态。 */
export interface PublicationAttemptFact {
  state: string;
  snapshot?: { accountId?: string; accountName?: string; contentHash?: string };
}
export function publicationClaimConflict(input: {
  current: PublicationAttemptFact[];
  others: PublicationAttemptFact[];
  snapshot: { accountId: string; accountName: string; contentHash: string };
  newRoundAuthorized?: boolean;
}): { code: 'OLD_UNRESOLVED' | 'SNAPSHOT_CHANGED'; message: string } | undefined {
  if (input.current.some(a => !['published', 'failed_confirmed'].includes(a.state))) {
    return { code: 'OLD_UNRESOLVED', message: '原任务结果尚未明确，禁止重新提交，请核验原任务' };
  }
  if (input.current.some(a => a.state === 'published' && (a.snapshot?.accountName !== input.snapshot.accountName || a.snapshot?.accountId !== input.snapshot.accountId))) {
    return { code: 'SNAPSHOT_CHANGED', message: '原任务已确认发布到其他账号，禁止跨账号新轮' };
  }
  if (input.current.some(a => a.state === 'published')) return { code: 'OLD_UNRESOLVED', message: '原任务已有发布成功事实，禁止再次提交' };
  if (input.current.length && !input.newRoundAuthorized) return { code: 'OLD_UNRESOLVED', message: '原任务已有发布尝试，缺少新轮许可，请核验原任务' };
  if (input.others.some(a => a.state !== 'failed_confirmed' && a.snapshot?.contentHash === input.snapshot.contentHash)) {
    return { code: 'OLD_UNRESOLVED', message: '相同内容已由其他任务占用或发布，禁止重复提交，请核验原任务' };
  }
}
