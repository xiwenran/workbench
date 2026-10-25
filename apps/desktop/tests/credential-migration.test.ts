import test from 'node:test';
import assert from 'node:assert/strict';
import { CredentialMigration, type MigrationTarget } from '../src/credential-migration.js';

test('原生取消和重复请求不迁移，确认后只处理原范围', async () => {
  let calls = 0, state = 'legacy-plaintext';
  const target: MigrationTarget = { id: 'fixture', label: '测试连接', status: async () => state, migrate: async () => { calls++; return 'encrypted'; } };
  const service = new CredentialMigration([target]);
  assert.equal((await service.confirm(async () => false)).cancelled, true);
  assert.equal(calls, 0);
  const result = await service.confirm(async () => {
    await assert.rejects(service.confirm(async () => true), /正在处理/);
    state = 'encrypted'; return true;
  });
  assert.deepEqual(result.skipped, ['测试连接']);
  assert.equal(calls, 0);
});

test('部分迁移失败保留逐项结果，系统异常不泄漏到界面', async () => {
  let state = 'legacy-plaintext';
  const service = new CredentialMigration([
    { id: 'first', label: '连接一', status: async () => state, migrate: async () => { state = 'encrypted'; return state; } },
    { id: 'second', label: '连接二', status: async () => 'legacy-plaintext', migrate: async () => { throw new Error('PRIVATE-NATIVE-DETAIL'); } },
  ]);
  const result = await service.confirm(async () => true);
  assert.deepEqual(result.migrated, ['连接一']);
  assert.equal(result.failed.length, 1);
  assert.ok(!JSON.stringify(result).includes('PRIVATE-NATIVE-DETAIL'));
  assert.deepEqual((await service.status()).pending, [{ id: 'second', label: '连接二' }]);
});
