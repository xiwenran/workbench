import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProviderStorageError } from '../../../packages/core/src/provider-storage-error.js';
import type { IntegrationRuntimePurpose, IntegrationRuntimeSecrets } from '../../../packages/core/src/integration-settings.js';
export interface Encryption { isEncryptionAvailable():boolean; getSelectedStorageBackend?:()=>string; encryptString(value:string):Buffer; decryptString(value:Buffer):string }
/** One fixed application-owned encrypted file; no caller-supplied path or key name. */
export class ProviderSecretStore {
  #queue:Promise<unknown>=Promise.resolve();
  constructor(readonly directory:string,readonly encryption:Encryption, private slot?: "workbuddySession" | "aiApiKey" | "feishuAppSecret" | "feishuAppToken" | "xiaohongshuAppToken" | "douyinAppToken" | "aiWritingApiKey" | "yixiaoerApiKey"){
    if (slot !== undefined && !["workbuddySession", "aiApiKey", "feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey", "yixiaoerApiKey"].includes(slot)) throw new Error("凭据名称无效。");
  }
  #available(){if(!this.encryption.isEncryptionAvailable()||this.encryption.getSelectedStorageBackend?.()==='basic_text')throw new ProviderStorageError('STORAGE_UNAVAILABLE');}
  async #file(){await fs.mkdir(this.directory,{recursive:true,mode:0o700});const root=await fs.realpath(this.directory);return path.join(root,this.slot ? `integration-${this.slot}.bin` : 'ai-provider-vault.bin');}
  async read(){
    this.#available();
    try {
      const file=await this.#file();
      const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        const stat=await handle.stat();
        if(!stat.isFile()||stat.nlink!==1||stat.size>32768)throw new ProviderStorageError('STORAGE_INVALID_DATA');
        const bytes=Buffer.alloc(32769),read=await handle.read(bytes,0,bytes.length,0);
        if(read.bytesRead>32768)throw new ProviderStorageError('STORAGE_INVALID_DATA');
        let plain:string;
        try { plain=this.encryption.decryptString(bytes.subarray(0,read.bytesRead)); }
        catch(error) {
          // Only explicit OS codes support an access-denied diagnosis; generic decrypt errors do not.
          const code=(error as {code?:unknown})?.code;
          throw new ProviderStorageError([-128,-25293,-25308,'-128','-25293','-25308'].some(value=>value===code)?'STORAGE_ACCESS_DENIED':'STORAGE_DECRYPT_FAILED');
        }
        try {
          const data=JSON.parse(plain);
          if(!data||typeof data!=='object'||Array.isArray(data)||!Object.hasOwn(data,'key')||data.key!==null&&(typeof data.key!=='string'||!data.key||data.key.length>8192))throw new Error('invalid key');
          return data.key as string|null;
        }catch{throw new ProviderStorageError('STORAGE_INVALID_DATA');}
      } finally { await handle.close(); }
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
      if(error instanceof ProviderStorageError)throw error;
      throw new ProviderStorageError('STORAGE_READ_FAILED');
    }
  }
  async has(){return Boolean(await this.read());}
  write(key:string|null){const action=this.#queue.then(async()=>{this.#available();if(key!==null&&(typeof key!=='string'||!key.trim()||key.length>8192))throw new Error('密钥格式无效。');try{const file=await this.#file();const temp=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temp,this.encryption.encryptString(JSON.stringify({key})),{flag:'wx',mode:0o600});await fs.rename(temp,file);}catch{throw new ProviderStorageError('STORAGE_WRITE_FAILED');}});this.#queue=action.catch(()=>undefined);return action;}
}

const integrationNames = ["aiApiKey", "feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey", "yixiaoerApiKey"] as const;
/** Fixed app-owned slots, encrypted with the same OS primitive as provider credentials. */
export class IntegrationSecretStore {
  #stores = new Map<string, ProviderSecretStore>();
  constructor(private directory: string, private encryption: Encryption) {}
  available() { return this.encryption.isEncryptionAvailable() && this.encryption.getSelectedStorageBackend?.() !== "basic_text"; }
  #slot(name: unknown) {
    if (typeof name !== "string" || !integrationNames.some(value => value === name)) throw new Error("凭据名称无效。");
    let store = this.#stores.get(name);
    if (!store) { store = new ProviderSecretStore(this.directory, this.encryption, name as typeof integrationNames[number]); this.#stores.set(name, store); }
    return store;
  }
  has(name: unknown) { return this.#slot(name).has(); }
  write(name: unknown, value: string | null) { return this.#slot(name).write(value); }
  async readRuntime<P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> {
    let result: IntegrationRuntimeSecrets[IntegrationRuntimePurpose];
    switch (purpose) {
      case "rongjingImage": result = { apiKey: await this.#slot("aiApiKey").read() }; break;
      case "zhifaWriting": result = { apiKey: await this.#slot("aiWritingApiKey").read() }; break;
      case "zhifaYixiaoer": result = { apiKey: await this.#slot("yixiaoerApiKey").read() }; break;
      case "zhifaFeishu": result = { appSecret: await this.#slot("feishuAppSecret").read(), appToken: await this.#slot("feishuAppToken").read(), xiaohongshuAppToken: await this.#slot("xiaohongshuAppToken").read(), douyinAppToken: await this.#slot("douyinAppToken").read() }; break;
      default: throw new Error("凭据用途无效。");
    }
    return result as IntegrationRuntimeSecrets[P];
  }
}
