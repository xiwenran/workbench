import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationClaimConflict, type PublicationAttemptFact } from './publishing-attempt-policy.js';

const snapshot = { accountId: 'author', accountName: '账号', contentHash: 'same' };
test('原篇未知拒绝重试，另一篇不同内容可继续，相同内容仍冻结', () => {
  const unknown: PublicationAttemptFact = { state: 'unknown', snapshot };
  assert.equal(publicationClaimConflict({ current: [unknown], others: [], snapshot })?.code, 'OLD_UNRESOLVED');
  assert.equal(publicationClaimConflict({ current: [], others: [unknown], snapshot: { ...snapshot, contentHash: 'new' } }), undefined);
  assert.equal(publicationClaimConflict({ current: [], others: [unknown], snapshot })?.code, 'OLD_UNRESOLVED');
});
test('明确失败可新轮，已发布不能串账号，已受理与待提交不能当成失败', () => {
  assert.equal(publicationClaimConflict({ current: [{ state: 'failed_confirmed', snapshot }], others: [], snapshot, newRoundAuthorized: true }), undefined);
  assert.ok(publicationClaimConflict({ current: [{ state: 'published', snapshot }], others: [], snapshot }));
  assert.equal(publicationClaimConflict({ current: [{ state: 'published', snapshot }], others: [], snapshot: { ...snapshot, accountId: 'wrong' } })?.code, 'SNAPSHOT_CHANGED');
  for (const state of ['claimed', 'submitting', 'accepted', 'unknown']) {
    assert.ok(publicationClaimConflict({ current: [{ state, snapshot }], others: [], snapshot }));
    assert.ok(publicationClaimConflict({ current: [], others: [{ state, snapshot }], snapshot }));
  }
  assert.equal(publicationClaimConflict({ current: [], others: [{ state: 'failed_confirmed', snapshot }], snapshot }), undefined);
});
