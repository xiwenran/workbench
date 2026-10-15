import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv,createDecipheriv,randomBytes } from 'node:crypto';
import { ProviderSecretStore } from '../src/provider-secret-store.js';
test('凭据仅加密持久化，失败不回显；明文后端拒绝',async()=>{
 const dir=await fs.mkdtemp(path.resolve('.tmp/provider-vault-test-'));const key=randomBytes(32);const encryption={isEncryptionAvailable:()=>true,encryptString:(s:string)=>{const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,c.update(s),c.final(),c.getAuthTag()]);},decryptString:(b:Buffer)=>{const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAuthTag(b.subarray(-16));return Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString();}};
 const store=new ProviderSecretStore(dir,encryption);assert.equal(await store.read(),null);await store.write('synthetic-private-key');assert.equal(await store.read(),'synthetic-private-key');assert.equal((await fs.readFile(path.join(dir,'ai-provider-vault.bin'))).includes('synthetic-private-key'),false);await store.write(null);assert.equal(await store.has(),false);
 const unsafe=new ProviderSecretStore(dir,{...encryption,getSelectedStorageBackend:()=> 'basic_text'});await assert.rejects(unsafe.write('sample'),/安全存储/);
 await fs.writeFile(path.join(dir,'ai-provider-vault.bin'),'broken');await assert.rejects(store.read(),/凭据读取失败/);
});
