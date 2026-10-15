import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export interface Encryption { isEncryptionAvailable():boolean; getSelectedStorageBackend?:()=>string; encryptString(value:string):Buffer; decryptString(value:Buffer):string }
/** One fixed application-owned encrypted file; no caller-supplied path or key name. */
export class ProviderSecretStore {
  #queue:Promise<unknown>=Promise.resolve();
  constructor(readonly directory:string,readonly encryption:Encryption){}
  #available(){if(!this.encryption.isEncryptionAvailable()||this.encryption.getSelectedStorageBackend?.()==='basic_text')throw new Error('系统安全存储不可用。');}
  async #file(){await fs.mkdir(this.directory,{recursive:true,mode:0o700});const root=await fs.realpath(this.directory);return path.join(root,'ai-provider-vault.bin');}
  async read(){this.#available();const file=await this.#file();try{const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await handle.stat();if(!stat.isFile()||stat.nlink!==1||stat.size>32768)throw new Error('invalid vault');const bytes=Buffer.alloc(32769),read=await handle.read(bytes,0,bytes.length,0);if(read.bytesRead>32768)throw new Error('invalid vault size');const data=JSON.parse(this.encryption.decryptString(bytes.subarray(0,read.bytesRead)));if(data.key!==null&&(typeof data.key!=='string'||!data.key||data.key.length>8192))throw new Error('invalid key');return data.key as string|null;}finally{await handle.close();}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw new Error('安全凭据读取失败，请重新配置。');}}
  async has(){return Boolean(await this.read());}
  write(key:string|null){const action=this.#queue.then(async()=>{this.#available();if(key!==null&&(typeof key!=='string'||!key.trim()||key.length>8192))throw new Error('密钥格式无效。');const file=await this.#file();const temp=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temp,this.encryption.encryptString(JSON.stringify({key})),{flag:'wx',mode:0o600});await fs.rename(temp,file);});this.#queue=action.catch(()=>undefined);return action;}
}
