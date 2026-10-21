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
  constructor(readonly directory:string,readonly encryption:Encryption, private slot?: CredentialSlot){
    if (slot !== undefined && !["workbuddySession", ...integrationNames].includes(slot)) throw new Error("凭据名称无效。");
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
  write(key:string|null,_remember?:boolean){const action=this.#queue.then(async()=>{this.#available();if(key!==null&&(typeof key!=='string'||!key.trim()||key.length>8192))throw new Error('密钥格式无效。');try{const file=await this.#file();const temp=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temp,this.encryption.encryptString(JSON.stringify({key})),{flag:'wx',mode:0o600});await fs.rename(temp,file);}catch{throw new ProviderStorageError('STORAGE_WRITE_FAILED');}});this.#queue=action.catch(()=>undefined);return action;}
}

type CredentialSlot = "workbuddySession" | typeof integrationNames[number];
type LocalRecord = { version: 1; mode: "remember" | "session"; key: string | null };

/** Per-user file storage. The optional legacy reader migrates an existing encrypted value once. */
export class LocalProviderSecretStore {
  #queue: Promise<unknown> = Promise.resolve();
  #loaded?: Promise<string | null>;
  #value: string | null = null;
  #mode: LocalRecord["mode"] = "remember";
  constructor(readonly directory: string, private legacy?: ProviderSecretStore, private slot?: CredentialSlot) {
    if (slot !== undefined && !integrationNames.includes(slot as typeof integrationNames[number]) && slot !== "workbuddySession") throw new Error("凭据名称无效。");
  }
  async #root() {
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const root = path.join(await fs.realpath(this.directory), "private-credentials");
      await fs.mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const stat = await fs.lstat(root);
      const uid = process.getuid?.();
      if (!stat.isDirectory() || stat.isSymbolicLink() || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_READ_FAILED");
      return root;
    } catch { throw new ProviderStorageError("STORAGE_READ_FAILED"); }
  }
  async #file() { return path.join(await this.#root(), `${this.slot ?? "deepseek"}.json`); }
  async #disk(): Promise<LocalRecord | null> {
    const file = await this.#file();
    let handle;
    try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new ProviderStorageError("STORAGE_READ_FAILED"); }
    try {
      const stat = await handle.stat();
      const uid = process.getuid?.();
      if (!stat.isFile() || stat.nlink !== 1 || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0 || stat.size > 32768) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      const data = JSON.parse(await handle.readFile({ encoding: "utf8" })) as LocalRecord;
      if (data?.version !== 1 || !["remember", "session"].includes(data.mode) || data.key !== null && (typeof data.key !== "string" || !data.key || data.key.length > 8192) || data.mode === "session" && data.key !== null) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      return data;
    } catch (error) { if (error instanceof ProviderStorageError) throw error; throw new ProviderStorageError("STORAGE_INVALID_DATA"); }
    finally { await handle.close(); }
  }
  async #writeDisk(record: LocalRecord) {
    const file = await this.#file();
    try {
      const existing = await fs.lstat(file);
      const uid = process.getuid?.();
      if (!existing.isFile() || existing.nlink !== 1 || uid !== undefined && existing.uid !== uid || process.platform !== "win32" && (existing.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_INVALID_DATA");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const temp = `${file}.${randomUUID()}.tmp`;
    try { await fs.writeFile(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 }); await fs.rename(temp, file); }
    catch { await fs.unlink(temp).catch(() => undefined); throw new ProviderStorageError("STORAGE_WRITE_FAILED"); }
  }
  async #migrateOnce(record: LocalRecord) {
    const file = await this.#file(), temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      try { await fs.link(temp, file); return record; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const current = await this.#disk();
        if (!current) throw new ProviderStorageError("STORAGE_READ_FAILED");
        return current;
      }
    } catch (error) { if (error instanceof ProviderStorageError) throw error; throw new ProviderStorageError("STORAGE_WRITE_FAILED"); }
    finally { await fs.unlink(temp).catch(() => undefined); }
  }
  async #load(): Promise<string | null> {
    if (!this.#loaded) this.#loaded = (async () => {
      const record = await this.#disk();
      if (record) { this.#mode = record.mode; this.#value = record.key; return record.key; }
      if (this.legacy) {
        const legacyFile = path.join(this.directory, this.slot ? `integration-${this.slot}.bin` : "ai-provider-vault.bin");
        try { await fs.lstat(legacyFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new ProviderStorageError("STORAGE_READ_FAILED"); }
        const value = await this.legacy.read();
        const migrated = await this.#migrateOnce({ version: 1, mode: "remember", key: value });
        this.#mode = migrated.mode; this.#value = migrated.key;
      }
      return this.#value;
    })().catch(error => { this.#loaded = undefined; throw error; });
    return this.#loaded;
  }
  read() { return this.#load(); }
  async has() { return Boolean(await this.read()); }
  async remembered() { await this.#load(); return this.#mode === "remember"; }
  write(key: string | null, remember?: boolean) {
    const previousLoad = this.#loaded;
    const action = this.#queue.then(async () => {
      if (key !== null && (typeof key !== "string" || !key.trim() || key.length > 8192)) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      if (previousLoad) await previousLoad.catch(() => undefined);
      else if (remember === undefined) { const record = await this.#disk(); if (record) this.#mode = record.mode; }
      const mode = remember === undefined ? this.#mode : remember ? "remember" : "session";
      await this.#writeDisk({ version: 1, mode, key: mode === "remember" ? key : null });
      this.#mode = mode; this.#value = key;
    });
    this.#queue = action.catch(() => undefined);
    const ready = action.then(() => key);
    this.#loaded = ready;
    void ready.catch(() => { if (this.#loaded === ready) this.#loaded = undefined; });
    return action;
  }
}

const integrationNames = ["aiApiKey", "feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey", "yixiaoerApiKey", "productMcpToken", "productBaiduAccessToken", "productFeishuAppSecret"] as const;
/** Fixed app-owned slots, encrypted with the same OS primitive as provider credentials. */
export class IntegrationSecretStore {
  #stores = new Map<string, ProviderSecretStore | LocalProviderSecretStore>();
  constructor(private directory: string, private encryption: Encryption, private local = false) {}
  available(purpose?: IntegrationRuntimePurpose) { return purpose !== "product" && this.local || this.encryption.isEncryptionAvailable() && this.encryption.getSelectedStorageBackend?.() !== "basic_text"; }
  #slot(name: unknown) {
    if (typeof name !== "string" || !integrationNames.some(value => value === name)) throw new Error("凭据名称无效。");
    let store = this.#stores.get(name);
    if (!store) {
      const legacy = new ProviderSecretStore(this.directory, this.encryption, name as typeof integrationNames[number]);
      store = this.local && !name.startsWith("product") ? new LocalProviderSecretStore(this.directory, legacy, name as CredentialSlot) : legacy;
      this.#stores.set(name, store);
    }
    return store;
  }
  has(name: unknown) { return this.#slot(name).has(); }
  write(name: unknown, value: string | null, remember?: boolean) { return this.#slot(name).write(value, remember); }
  async readRuntime<P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> {
    let result: IntegrationRuntimeSecrets[IntegrationRuntimePurpose];
    switch (purpose) {
      case "product": result = { mcpToken: await this.#slot("productMcpToken").read(), baiduAccessToken: await this.#slot("productBaiduAccessToken").read(), feishuAppSecret: await this.#slot("productFeishuAppSecret").read() }; break;
      case "rongjingImage": result = { apiKey: await this.#slot("aiApiKey").read() }; break;
      case "zhifaWriting": result = { apiKey: await this.#slot("aiWritingApiKey").read() }; break;
      case "zhifaYixiaoer": result = { apiKey: await this.#slot("yixiaoerApiKey").read() }; break;
      case "zhifaFeishu": result = { appSecret: await this.#slot("feishuAppSecret").read(), appToken: await this.#slot("feishuAppToken").read(), xiaohongshuAppToken: await this.#slot("xiaohongshuAppToken").read(), douyinAppToken: await this.#slot("douyinAppToken").read() }; break;
      default: throw new Error("凭据用途无效。");
    }
    return result as IntegrationRuntimeSecrets[P];
  }
}
