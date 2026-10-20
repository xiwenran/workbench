import test from 'node:test';
import assert from 'node:assert/strict';
import { compareNativeSamples } from './native-compare.js';

const record = (time: number, ids: string[], status = 'partial') => ({
  source: 'native-douyin', target: 'https://www.douyin.com/user/example',
  observedAt: new Date(time).toISOString(), status,
  data: { items: ids.map(id => ({ id, identity: 'official_copy_link' })) }
});
test('受限采集不能解释成无更新', () => {
  assert.equal(compareNativeSamples(record(1, ['1']), record(2, [], 'blocked')).status, 'access_failed');
});
test('样本去重只使用核验编号，新见不冒充新发布或删除', () => {
  const result = compareNativeSamples(record(1, ['1', '2']), record(2, ['2', '3', '3']));
  assert.deepEqual(result.newlyObservedIds, ['3']);
  assert.equal(result.afterIdentifiedCount, 2);
  assert.equal(result.coverage, 'partial');
  assert.equal(compareNativeSamples(record(1, ['1']), record(2, ['1'])).status, 'no_new_id_in_sample');
});
test('缺稳定编号或跨目标时不做更新判断', () => {
  const unknown = record(2, ['1']);
  unknown.data.items[0]!.identity = 'unverified_ui_card';
  assert.equal(compareNativeSamples(record(1, ['1']), unknown).status, 'insufficient_identity');
  assert.throws(() => compareNativeSamples(record(2, ['1']), record(1, ['1'])), /时间递增/);
  assert.throws(() => compareNativeSamples(record(1, ['1']), { ...record(2, ['1']), target: 'other' }), /同主页/);
});
