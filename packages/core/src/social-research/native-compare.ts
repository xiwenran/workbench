interface NativeRecord {
  source: string; target: string; observedAt: string; status: string;
  data: { items: Array<{ id?: string; identity?: string }> };
}

function validate(value: unknown): NativeRecord {
  const record = value as NativeRecord;
  if (!record || !['native-xhs', 'native-douyin', 'opensource-xhs', 'opensource-douyin'].includes(record.source) ||
    typeof record.target !== 'string' || !Number.isFinite(Date.parse(record.observedAt)) ||
    !['partial', 'ok', 'blocked', 'failed'].includes(record.status) || !Array.isArray(record.data?.items))
    throw new Error('需要有效的账号采集记录');
  if (record.data.items.some(item => !item || typeof item !== 'object')) throw new Error('作品记录结构无效');
  return record;
}

export function compareNativeSamples(beforeValue: unknown, afterValue: unknown) {
  const before = validate(beforeValue), after = validate(afterValue);
  if (before.source !== after.source || before.target !== after.target ||
      Date.parse(after.observedAt) <= Date.parse(before.observedAt))
    throw new Error('需要同来源、同主页且时间递增的两次采集');
  const usable = (r: NativeRecord) => !['blocked', 'failed'].includes(r.status);
  if (!usable(before) || !usable(after)) return {
    status: 'access_failed', newlyObservedIds: [], coverage: 'partial',
    explanation: '采集失败或受限，不能判断账号是否更新'
  };
  const identified = (r: NativeRecord, item: NativeRecord['data']['items'][number]) =>
    typeof item.id === 'string' && (r.source.startsWith('opensource-') ? item.identity === 'platform_response' &&
      (r.source === 'opensource-xhs' ? /^[a-f0-9]{24}$/.test(item.id) : /^\d{10,25}$/.test(item.id)) : item.identity === 'official_copy_link' && /^\d+$/.test(item.id));
  const ids = (r: NativeRecord) => new Set(r.data.items
    .filter(item => identified(r, item))
    .map(item => item.id!));
  const oldIds = ids(before), newIds = ids(after);
  const unidentified = (r: NativeRecord) => r.data.items.filter(item => !identified(r, item)).length;
  const firstSeen = [...newIds].filter(id => !oldIds.has(id));
  return {
    status: oldIds.size === 0 || newIds.size === 0 ? 'insufficient_identity' :
      firstSeen.length ? 'newly_observed' : 'no_new_id_in_sample',
    newlyObservedIds: oldIds.size ? firstSeen : [], beforeIdentifiedCount: oldIds.size, afterIdentifiedCount: newIds.size,
    beforeUnidentifiedItems: unidentified(before), afterUnidentifiedItems: unidentified(after),
    coverage: 'partial',
    explanation: '仅比较已核验编号；首次采到不等于新发布，未采到不等于删除，样本无新增不等于账号未更新'
  };
}
