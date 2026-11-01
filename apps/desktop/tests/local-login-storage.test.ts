import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { UnifiedProviderSecretStore, IntegrationSecretStore } from '../src/provider-secret-store.js';
import { CredentialMigration } from '../src/credential-migration.js';

const root = async () => {
  const parent = path.resolve('.tmp/local-login-storage-20261101');
  await fs.mkdir(parent, { recursive: true });
  return fs.mkdtemp(path.join(parent, 'case-'));
};
const noKeychain = {
  isEncryptionAvailable: (): boolean => { throw new Error('unexpected keychain access'); },
  encryptString: (): Buffer => { throw new Error('unexpected keychain access'); },
  decryptString: (): string => { throw new Error('unexpected keychain access'); },
};
async function encryptedV2(dir: string, key: string | null, mode = 'remember', slot = 'deepseek') {
  const folder = path.join(dir, 'encrypted-credentials-v2');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, `${slot}.json`);
  const ciphertext = key && Buffer.from(JSON.stringify({ slot, key })).toString('base64');
  await fs.writeFile(file, JSON.stringify({ version: 2, revision: 'old', mode, present: key !== null, ciphertext, migrated: true, migrationSource: null }), { mode: 0o600 });
  return file;
}

test('本机保存、重开、全部业务读取不接触钥匙串，空值不恢复旧记录', async () => {
  const dir = await root();
  await encryptedV2(dir, 'synthetic-stale');
  const store = new UnifiedProviderSecretStore(dir, noKeychain);
  await store.write('synthetic-current', true);
  assert.equal(await store.migrationStatus(), 'local');
  assert.equal(await new UnifiedProviderSecretStore(dir, noKeychain).read(), 'synthetic-current');
  await store.write(null);
  assert.equal(await new UnifiedProviderSecretStore(dir, noKeychain).read(), null);
  assert.equal(await store.has(), false);
  const integrations = new IntegrationSecretStore(dir, noKeychain);
  assert.equal(integrations.available(), true);
  await integrations.write('aiApiKey', 'synthetic-image');
  assert.deepEqual(await new IntegrationSecretStore(dir, noKeychain).readRuntime('rongjingImage'), { apiKey: 'synthetic-image' });
  const file = path.join(dir, 'local-credentials-v3', 'aiApiKey.json');
  assert.equal((await fs.stat(file)).mode & 0o077, 0);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o077, 0);
});

test('旧 v2 只在明确确认后解密一次，之后重开与重复迁移不再解密，原记录保留', async () => {
  const dir = await root(), source = await encryptedV2(dir, 'synthetic-old');
  const original = await fs.readFile(source);
  let reads = 0;
  const encryption = { ...noKeychain, isEncryptionAvailable: () => true, decryptString: (b: Buffer) => { reads++; return b.toString(); } };
  const store = new UnifiedProviderSecretStore(dir, encryption);
  const migration = new CredentialMigration([{ id: 'deepseek', label: 'DeepSeek', status: () => store.migrationStatus(), migrate: () => store.migrateLegacy() }]);
  assert.equal((await migration.status()).pending.length, 1);
  await assert.rejects(store.read(), { code: 'STORAGE_MIGRATION_REQUIRED' });
  assert.equal((await migration.confirm(async () => false)).cancelled, true);
  assert.equal(reads, 0);
  assert.deepEqual((await migration.confirm(async () => true)).migrated, ['DeepSeek']);
  assert.equal(reads, 1);
  const reopened = new UnifiedProviderSecretStore(dir, noKeychain);
  assert.equal(await reopened.read(), 'synthetic-old');
  assert.equal(await reopened.migrateLegacy(), 'local');
  assert.deepEqual(await fs.readFile(source), original);
});

test('旧 v2 拒绝授权后保持待迁移且无目标记录，可重试', async () => {
  const dir = await root();
  await encryptedV2(dir, 'synthetic-old');
  const store = new UnifiedProviderSecretStore(dir, { ...noKeychain, isEncryptionAvailable: () => true,
    decryptString: () => { throw Object.assign(new Error('sensitive-detail'), { code: -128 }); } });
  await assert.rejects(store.migrateLegacy(), { code: 'STORAGE_ACCESS_DENIED' });
  assert.equal(await store.migrationStatus(), 'legacy-encrypted');
  await assert.rejects(fs.stat(path.join(dir, 'local-credentials-v3', 'deepseek.json')), { code: 'ENOENT' });
});

test('v2 空值与仅本次标记优先于更早记录，迁移无需钥匙串', async () => {
  for (const mode of ['remember', 'session']) {
    const dir = await root();
    await encryptedV2(dir, null, mode);
    await fs.writeFile(path.join(dir, 'ai-provider-vault.bin'), 'synthetic-stale', { mode: 0o600 });
    const store = new UnifiedProviderSecretStore(dir, noKeychain);
    assert.equal(await store.migrateLegacy(), mode === 'session' ? 'session' : 'local');
    assert.equal(await new UnifiedProviderSecretStore(dir, noKeychain).read(), null);
  }
});

test('迁移确认期间的新登录不会被旧记录覆盖', async () => {
  const dir = await root();
  await encryptedV2(dir, 'synthetic-old');
  const store = new UnifiedProviderSecretStore(dir, noKeychain);
  const migration = new CredentialMigration([{ id: 'deepseek', label: 'DeepSeek', status: () => store.migrationStatus(), migrate: () => store.migrateLegacy() }]);
  const result = await migration.confirm(async () => { await store.write('synthetic-new'); return true; });
  assert.deepEqual(result.skipped, ['DeepSeek']);
  assert.equal(await store.read(), 'synthetic-new');
});
