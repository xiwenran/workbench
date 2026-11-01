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

/** Legacy plaintext reader. New writes must use UnifiedProviderSecretStore. */
export class LocalProviderSecretStore {
  #loaded?: Promise<string | null>;
  #value: string | null = null;
  #mode: LocalRecord["mode"] = "remember";
  constructor(readonly directory: string, _legacy?: ProviderSecretStore, private slot?: CredentialSlot) {
    if (slot !== undefined && !integrationNames.includes(slot as typeof integrationNames[number]) && slot !== "workbuddySession") throw new Error("凭据名称无效。");
  }
  async #root() {
    try {
      const root = path.join(this.directory, "private-credentials");
      const stat = await fs.lstat(root);
      const uid = process.getuid?.();
      if (!stat.isDirectory() || stat.isSymbolicLink() || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_READ_FAILED");
      return root;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new ProviderStorageError("STORAGE_READ_FAILED"); }
  }
  async #file() { const root = await this.#root(); return root ? path.join(root, `${this.slot ?? "deepseek"}.json`) : null; }
  async #disk(): Promise<LocalRecord | null> {
    const file = await this.#file();
    if (!file) return null;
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
  async #load(): Promise<string | null> {
    if (!this.#loaded) this.#loaded = (async () => {
      const record = await this.#disk();
      if (record) { this.#mode = record.mode; this.#value = record.key; return record.key; }
      return this.#value;
    })().catch(error => { this.#loaded = undefined; throw error; });
    return this.#loaded;
  }
  read() { return this.#load(); }
  async has() { return Boolean(await this.read()); }
  async remembered() { await this.#load(); return this.#mode === "remember"; }
  write(_key: string | null, _remember?: boolean) {
    return Promise.reject(new ProviderStorageError("STORAGE_UNAVAILABLE"));
  }
}

const integrationNames = ["aiApiKey", "feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey", "yixiaoerApiKey", "productMcpToken", "productBaiduAccessToken", "productFeishuAppSecret"] as const;
type SecureRecord = { version: 2; revision: string; mode: "remember" | "session"; present: boolean; ciphertext: string | null; migrationSource: "plaintext" | "encrypted" | null; migrated: boolean };
type AccountRecord = { version: 3; slot: string; revision: string; mode: "remember" | "session"; key: string | null };
export type CredentialMigrationStatus = "absent" | "legacy-plaintext" | "local" | "session" | "legacy-encrypted";
const credentialQueues = new Map<string, Promise<unknown>>();

/** Account-private files are authoritative. OS encryption is used only for explicit legacy migration. */
export class UnifiedProviderSecretStore {
  #session: { record: AccountRecord; value: string | null } | undefined;
  readonly #name: string;
  constructor(readonly directory: string, readonly encryption: Encryption, private slot?: CredentialSlot) {
    if (slot !== undefined && slot !== "workbuddySession" && !integrationNames.includes(slot as typeof integrationNames[number])) throw new Error("凭据名称无效。");
    this.#name = slot ?? "deepseek";
  }
  #available() {
    if (!this.encryption.isEncryptionAvailable() || this.encryption.getSelectedStorageBackend?.() === "basic_text") throw new ProviderStorageError("STORAGE_UNAVAILABLE");
  }
  async #root(create = false, folder = "local-credentials-v3") {
    const root = path.join(this.directory, folder);
    try {
      if (create) {
        let existing = path.resolve(this.directory);
        for (;;) {
          try {
            const stat = await fs.lstat(existing);
            if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(existing) !== existing) throw new ProviderStorageError("STORAGE_INVALID_DATA");
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            existing = path.dirname(existing);
          }
        }
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      }
      const directoryStat = await fs.lstat(this.directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || await fs.realpath(this.directory) !== path.resolve(this.directory)) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      if (create) await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const stat = await fs.lstat(root), uid = process.getuid?.();
      if (!stat.isDirectory() || stat.isSymbolicLink() || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      return root;
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof ProviderStorageError) throw error;
      throw new ProviderStorageError("STORAGE_READ_FAILED");
    }
  }
  async #bytes(file: string): Promise<Buffer | null> {
    let handle;
    try {
      handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat(), uid = process.getuid?.();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      const bytes = Buffer.alloc(65537), read = await handle.read(bytes, 0, bytes.length, 0);
      if (read.bytesRead > 65536) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      return bytes.subarray(0, read.bytesRead);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof ProviderStorageError) throw error;
      throw new ProviderStorageError("STORAGE_READ_FAILED");
    } finally { await handle?.close(); }
  }
  async #disk(): Promise<AccountRecord | null> {
    const root = await this.#root();
    if (!root) return null;
    const bytes = await this.#bytes(path.join(root, `${this.#name}.json`));
    if (!bytes) return null;
    try {
      const data = JSON.parse(bytes.toString()) as AccountRecord;
      if (data?.version !== 3 || data.slot !== this.#name || typeof data.revision !== 'string' || !data.revision || !['remember', 'session'].includes(data.mode) || data.key !== null && (typeof data.key !== 'string' || !data.key.trim() || data.key.length > 8192) || data.mode === 'session' && data.key !== null) throw new Error('invalid');
      return data;
    } catch { throw new ProviderStorageError('STORAGE_INVALID_DATA'); }
  }
  async #encryptedDisk(): Promise<SecureRecord | null> {
    const root = await this.#root(false, "encrypted-credentials-v2");
    if (!root) return null;
    const bytes = await this.#bytes(path.join(root, `${this.#name}.json`));
    if (!bytes) return null;
    try {
      const data = JSON.parse(bytes.toString()) as SecureRecord;
      if (data?.version !== 2 || typeof data.revision !== "string" || !data.revision || !["remember", "session"].includes(data.mode) || ![null, "plaintext", "encrypted"].includes(data.migrationSource) || typeof data.present !== "boolean" || typeof data.migrated !== "boolean" || data.ciphertext !== null && (typeof data.ciphertext !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.ciphertext) || !data.ciphertext) || data.mode === "session" && (data.ciphertext !== null || data.present) || data.mode === "remember" && data.present !== (data.ciphertext !== null)) throw new Error("invalid");
      return data;
    } catch { throw new ProviderStorageError("STORAGE_INVALID_DATA"); }
  }
  #decrypt(record: SecureRecord) {
    if (!record.ciphertext) return null;
    this.#available();
    let plain;
    try { plain = this.encryption.decryptString(Buffer.from(record.ciphertext, "base64")); }
    catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new ProviderStorageError([-128, -25293, -25308, "-128", "-25293", "-25308"].includes(code as never) ? "STORAGE_ACCESS_DENIED" : "STORAGE_DECRYPT_FAILED");
    }
    try {
      const data = JSON.parse(plain);
      if (data?.slot !== this.#name || typeof data.key !== "string" || !data.key.trim() || data.key.length > 8192) throw new Error("invalid");
      return data.key as string;
    } catch { throw new ProviderStorageError("STORAGE_INVALID_DATA"); }
  }
  #record(key: string | null, remember: boolean): AccountRecord {
    if (key !== null && (typeof key !== "string" || !key.trim() || key.length > 8192)) throw new ProviderStorageError("STORAGE_INVALID_DATA");
    return { version: 3, slot: this.#name, revision: randomUUID(), mode: remember ? "remember" : "session", key: remember ? key : null };
  }
  #serialized<T>(action: () => Promise<T>): Promise<T> {
    const name = path.resolve(this.directory, this.#name), prior = credentialQueues.get(name) ?? Promise.resolve();
    const result = prior.catch(() => undefined).then(async () => {
      const root = await this.#root(true), lock = path.join(root!, `${this.#name}.lock`);
      let handle;
      try {
        // A competing process or an abandoned lock fails explicitly; no unknown lock is removed.
        handle = await fs.open(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        return await action();
      } catch (error) {
        if (error instanceof ProviderStorageError) throw error;
        throw new ProviderStorageError("STORAGE_WRITE_FAILED");
      } finally {
        if (handle) {
          try {
            const owned = await handle.stat(), current = await fs.lstat(lock);
            if (!current.isFile() || current.isSymbolicLink() || owned.ino !== current.ino || owned.dev !== current.dev) throw new ProviderStorageError("STORAGE_WRITE_FAILED");
            await fs.unlink(lock);
          } catch { throw new ProviderStorageError("STORAGE_WRITE_FAILED"); }
          finally { await handle.close().catch(() => { throw new ProviderStorageError("STORAGE_WRITE_FAILED"); }); }
        }
      }
    });
    const settled = result.catch(() => undefined);
    credentialQueues.set(name, settled);
    void settled.then(() => { if (credentialQueues.get(name) === settled) credentialQueues.delete(name); });
    return result;
  }
  async #write(record: AccountRecord, exclusive = false) {
    const root = await this.#root(true), file = path.join(root!, `${this.#name}.json`);
    await this.#exists(file); // Validate ownership and links; an explicit save can repair damaged JSON.
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      if (exclusive) {
        try { await fs.link(temp, file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
        // Unlinking the temporary name is necessary before the hard-link safety validation.
        await fs.unlink(temp);
      } else await fs.rename(temp, file);
      return true;
    } catch (error) {
      if (error instanceof ProviderStorageError) throw error;
      throw new ProviderStorageError("STORAGE_WRITE_FAILED");
    } finally { await fs.unlink(temp).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ProviderStorageError("STORAGE_WRITE_FAILED"); }); }
  }
  async #legacyFiles() {
    const plainRoot = path.join(this.directory, "private-credentials");
    try {
      const stat = await fs.lstat(plainRoot), uid = process.getuid?.();
      if (!stat.isDirectory() || stat.isSymbolicLink() || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_INVALID_DATA");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { if (error instanceof ProviderStorageError) throw error; throw new ProviderStorageError("STORAGE_READ_FAILED"); } }
    return { plain: path.join(plainRoot, `${this.#name}.json`), encrypted: path.join(this.directory, this.slot ? `integration-${this.slot}.bin` : "ai-provider-vault.bin") };
  }
  async #exists(file: string) {
    try {
      const stat = await fs.lstat(file), uid = process.getuid?.();
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536 || uid !== undefined && stat.uid !== uid || process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new ProviderStorageError("STORAGE_INVALID_DATA");
      return true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; if (error instanceof ProviderStorageError) throw error; throw new ProviderStorageError("STORAGE_READ_FAILED"); }
  }
  async read(): Promise<string | null> {
    const record = await this.#disk();
    if (record) {
      if (record.mode === "session") return this.#session && JSON.stringify(record) === JSON.stringify(this.#session.record) ? this.#session.value : null;
      return record.key;
    }
    if (await this.#encryptedDisk()) throw new ProviderStorageError("STORAGE_MIGRATION_REQUIRED");
    const files = await this.#legacyFiles();
    if (await this.#exists(files.plain) || await this.#exists(files.encrypted)) throw new ProviderStorageError("STORAGE_MIGRATION_REQUIRED");
    return null;
  }
  async has() {
    const record = await this.#disk();
    if (record) return record.mode === "session" ? Boolean(this.#session && JSON.stringify(record) === JSON.stringify(this.#session.record) && this.#session.value) : record.key !== null;
    const encrypted = await this.#encryptedDisk();
    if (encrypted) return encrypted.present;
    const files = await this.#legacyFiles();
    return await this.#exists(files.plain) || await this.#exists(files.encrypted);
  }
  async remembered() { return (await this.#disk() ?? await this.#encryptedDisk())?.mode !== "session"; }
  write(key: string | null, remember?: boolean) {
    return this.#serialized(async () => {
      const previous = remember === undefined ? await this.#disk() ?? await this.#encryptedDisk() : null;
      const record = this.#record(key, remember ?? previous?.mode !== "session");
      await this.#write(record);
      this.#session = record.mode === "session" ? { record, value: key } : undefined;
    });
  }
  async migrationStatus(): Promise<CredentialMigrationStatus> {
    const record = await this.#disk();
    if (record) return record.mode === "session" ? "session" : "local";
    if (await this.#encryptedDisk()) return "legacy-encrypted";
    const files = await this.#legacyFiles();
    if (await this.#exists(files.plain)) return "legacy-plaintext";
    return await this.#exists(files.encrypted) ? "legacy-encrypted" : "absent";
  }
  migrateLegacy(): Promise<CredentialMigrationStatus> {
    return this.#serialized(async () => {
      const status = await this.migrationStatus();
      if (status !== "legacy-plaintext" && status !== "legacy-encrypted") return status;
      let key: string | null, remember = true;
      const encrypted = await this.#encryptedDisk();
      if (encrypted) {
        key = this.#decrypt(encrypted);
        remember = encrypted.mode === 'remember';
      } else {
        const files = await this.#legacyFiles();
        const bytes = await this.#bytes(files.plain);
        if (bytes) {
          try {
            const data = JSON.parse(bytes.toString()) as LocalRecord;
            if (data?.version !== 1 || !["remember", "session"].includes(data.mode) || data.mode === "session" && data.key !== null || data.key !== null && (typeof data.key !== "string" || !data.key.trim() || data.key.length > 8192)) throw new Error("invalid");
            key = data.key; remember = data.mode === "remember";
          } catch { throw new ProviderStorageError("STORAGE_INVALID_DATA"); }
        } else key = await new ProviderSecretStore(this.directory, this.encryption, this.slot).read();
      }
      const record = this.#record(key, remember);
      if (!await this.#write(record, true)) return this.migrationStatus();
      const saved = await this.#disk();
      if (!saved || saved.revision !== record.revision || saved.key !== record.key) throw new ProviderStorageError("STORAGE_WRITE_FAILED");
      return saved.mode === "session" ? "session" : "local";
    });
  }
}
/** Fixed app-owned slots with the same account-local storage and migration rules. */
export class IntegrationSecretStore {
  #stores = new Map<string, UnifiedProviderSecretStore>();
  constructor(private directory: string, private encryption: Encryption, _local = false) {}
  available(_purpose?: IntegrationRuntimePurpose) { return true; }
  #slot(name: unknown) {
    if (typeof name !== "string" || !integrationNames.some(value => value === name)) throw new Error("凭据名称无效。");
    let store = this.#stores.get(name);
    if (!store) {
      store = new UnifiedProviderSecretStore(this.directory, this.encryption, name as CredentialSlot);
      this.#stores.set(name, store);
    }
    return store;
  }
  has(name: unknown) { return this.#slot(name).has(); }
  write(name: unknown, value: string | null, remember?: boolean) { return this.#slot(name).write(value, remember); }
  migrationStatus(name: unknown): Promise<CredentialMigrationStatus> { return this.#slot(name).migrationStatus(); }
  migrateLegacy(name: unknown): Promise<CredentialMigrationStatus> { return this.#slot(name).migrateLegacy(); }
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
