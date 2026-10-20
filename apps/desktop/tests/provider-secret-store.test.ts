import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv,createDecipheriv,randomBytes } from 'node:crypto';
import { IntegrationSecretStore, ProviderSecretStore } from '../src/provider-secret-store.js';
test('凭据仅加密持久化，失败不回显；明文后端拒绝',async()=>{
 const dir=await fs.mkdtemp(path.resolve('.tmp/provider-vault-test-'));const key=randomBytes(32);const encryption={isEncryptionAvailable:()=>true,encryptString:(s:string)=>{const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,c.update(s),c.final(),c.getAuthTag()]);},decryptString:(b:Buffer)=>{const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAuthTag(b.subarray(-16));return Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString();}};
 const store=new ProviderSecretStore(dir,encryption);assert.equal(await store.read(),null);await store.write('synthetic-private-key');assert.equal(await store.read(),'synthetic-private-key');assert.equal((await fs.readFile(path.join(dir,'ai-provider-vault.bin'))).includes('synthetic-private-key'),false);await store.write(null);assert.equal(await store.has(),false);
 const workbuddy=new ProviderSecretStore(dir,encryption,'workbuddySession');await workbuddy.write(JSON.stringify({auth:{accessToken:'synthetic-workbuddy-session'}}));assert.equal(await store.read(),null);assert.equal(await workbuddy.has(),true);assert.equal((await fs.readFile(path.join(dir,'integration-workbuddySession.bin'))).includes('synthetic-workbuddy-session'),false);await workbuddy.write(null);assert.equal(await workbuddy.read(),null);
 const unsafe=new ProviderSecretStore(dir,{...encryption,getSelectedStorageBackend:()=> 'basic_text'});await assert.rejects(unsafe.write('sample'),/安全存储/);
 await fs.writeFile(path.join(dir,'ai-provider-vault.bin'),'broken');await assert.rejects(store.read(),/凭据读取失败/);
});
test('融景知发凭据固定槽位加密且彼此隔离，不接受任意名称或明文后端', async () => {
 const dir = await fs.mkdtemp(path.resolve('.tmp/integration-vault-test-'));
 const key = randomBytes(32);
 const encryption = { isEncryptionAvailable: () => true, encryptString: (s: string) => { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, c.update(s), c.final(), c.getAuthTag()]); }, decryptString: (b: Buffer) => { const d = createDecipheriv('aes-256-gcm', key, b.subarray(0,12)); d.setAuthTag(b.subarray(-16)); return Buffer.concat([d.update(b.subarray(12,-16)), d.final()]).toString(); } };
 const vault = new IntegrationSecretStore(dir, encryption);
 assert.equal(vault.available(), true);
 await vault.write('aiApiKey', 'synthetic-rongjing-private');
 await vault.write('feishuAppToken', 'synthetic-feishu-private');
 assert.equal(await vault.has('aiApiKey'), true);
 assert.equal(await vault.has('feishuAppSecret'), false);
 const reopened = new IntegrationSecretStore(dir, encryption);
 assert.equal(await reopened.has('feishuAppToken'), true);
 for (const name of await fs.readdir(dir)) { const bytes = await fs.readFile(path.join(dir, name)); assert.equal(bytes.includes('synthetic-'), false); }
 assert.throws(() => vault.has('../outside'), /凭据名称/);
 assert.throws(() => new ProviderSecretStore(dir, encryption, '../outside' as never), /凭据名称/);
 assert.equal(new IntegrationSecretStore(dir, { ...encryption, getSelectedStorageBackend: () => 'basic_text' }).available(), false);
 await assert.rejects(new IntegrationSecretStore(dir, { ...encryption, isEncryptionAvailable: () => false }).write('aiApiKey', 'synthetic'), /安全存储/);
 await vault.write('aiApiKey', null); assert.equal(await vault.has('aiApiKey'), false); assert.equal(await vault.has('feishuAppToken'), true);
});

test('固定业务用途读取只返回对应凭据，新蚁小二槽不混用既有槽', async () => {
 const dir = await fs.mkdtemp(path.resolve('.tmp/integration-runtime-vault-test-'));
 const key = randomBytes(32);
 const encryption = { isEncryptionAvailable: () => true, encryptString: (s: string) => { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, c.update(s), c.final(), c.getAuthTag()]); }, decryptString: (b: Buffer) => { const d = createDecipheriv('aes-256-gcm', key, b.subarray(0,12)); d.setAuthTag(b.subarray(-16)); return Buffer.concat([d.update(b.subarray(12,-16)), d.final()]).toString(); } };
 const vault = new IntegrationSecretStore(dir, encryption);
 await vault.write('aiApiKey', 'synthetic-image-secret'); await vault.write('yixiaoerApiKey', 'synthetic-publisher-secret');
 assert.deepEqual(await vault.readRuntime('rongjingImage'), { apiKey: 'synthetic-image-secret' });
 assert.deepEqual(await vault.readRuntime('zhifaYixiaoer'), { apiKey: 'synthetic-publisher-secret' });
 assert.deepEqual(await vault.readRuntime('zhifaWriting'), { apiKey: null });
 assert.deepEqual(await vault.readRuntime('zhifaFeishu'), { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null });
 await assert.rejects(vault.readRuntime('aiApiKey' as never), /凭据用途无效/);
 await assert.rejects(vault.readRuntime('../outside' as never), /凭据用途无效/);
 assert.equal((await fs.readFile(path.join(dir, 'integration-yixiaoerApiKey.bin'))).includes('synthetic-publisher-secret'), false);
});
