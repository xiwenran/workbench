import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAccountUrl } from './native.js';

test('抖音账号保存和采集保留原生路由标识，移除设备跟踪参数', async () => {
  const id = 'MS4wLjABfixture_123';
  const expected = `https://www.iesdouyin.com/share/user/${id}?sec_uid=${id}`;
  assert.equal(await resolveAccountUrl('douyin', `https://www.douyin.com/user/${id}`), expected);
  assert.equal(await resolveAccountUrl('douyin', `https://www.iesdouyin.com/share/user/${id}?sec_uid=${id}&did=tracking&timestamp=1`), expected);
  await assert.rejects(resolveAccountUrl('douyin', `https://www.iesdouyin.com/share/user/${id}?sec_uid=MS4wLjABother`), /不一致/);
  assert.equal(await resolveAccountUrl('xhs', 'https://www.xiaohongshu.com/user/profile/' + 'a'.repeat(24)), 'https://www.xiaohongshu.com/user/profile/' + 'a'.repeat(24));
});
