import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ensurePublishAccountAuthorized,
  isPublishAccountAllowed,
  publishAuthorizationPath,
  readPublishAuthorization,
} from './publishing-authorization.js';

test('授权文件缺失或损坏时 fail-closed，登记时自动写入共用白名单', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'publish-auth-'));
  const missing = await isPublishAccountAllowed(root, 'xiaohongshu', '账号甲');
  assert.equal(missing.allowed, false);
  assert.match(missing.reason, /不存在/);

  const first = await ensurePublishAccountAuthorized(root, 'xiaohongshu', '账号甲');
  assert.equal(first.added, true);
  assert.deepEqual(first.accounts, ['账号甲']);
  const file = publishAuthorizationPath(root);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).xiaohongshu[0], '账号甲');

  const again = await ensurePublishAccountAuthorized(root, 'xiaohongshu', '账号甲');
  assert.equal(again.added, false);
  const second = await ensurePublishAccountAuthorized(root, 'xiaohongshu', '账号乙');
  assert.equal(second.added, true);
  assert.deepEqual(second.accounts, ['账号甲', '账号乙']);

  assert.equal((await isPublishAccountAllowed(root, 'xiaohongshu', '账号甲')).allowed, true);
  assert.equal((await isPublishAccountAllowed(root, 'xiaohongshu', '账号丙')).allowed, false);

  await writeFile(file, '{not-json', 'utf8');
  const corrupt = await isPublishAccountAllowed(root, 'xiaohongshu', '账号甲');
  assert.equal(corrupt.allowed, false);
  assert.match(corrupt.reason, /无法解析/);
  await assert.rejects(ensurePublishAccountAuthorized(root, 'xiaohongshu', '账号丁'), /无法更新账号白名单/);
});

test('空平台数组与重复项均拒绝自动发布', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'publish-auth-empty-'));
  const file = publishAuthorizationPath(root);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ xiaohongshu: [], douyin: ['抖音甲'] }), 'utf8');
  assert.equal((await isPublishAccountAllowed(root, 'xiaohongshu', '任意')).allowed, false);
  assert.equal((await isPublishAccountAllowed(root, 'douyin', '抖音甲')).allowed, true);

  await writeFile(file, JSON.stringify({ xiaohongshu: ['甲', '甲'] }), 'utf8');
  const read = await readPublishAuthorization(file);
  assert.equal(read.allowed, false);
  assert.match(read.reason, /重复账号/);
});
