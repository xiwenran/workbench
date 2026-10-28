import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

/** Cache a verified, fixed runtime only while every file identity remains unchanged. */
export function feedbackStoragePreparation(root:string,prepare:()=>Promise<void>) {
  let verified:string|undefined,flight:Promise<void>|undefined;
  async function identity() {
    if(!path.isAbsolute(root)||await fs.realpath(root)!==root)throw Error('运营数据运行资源路径异常');
    const entries:string[]=[];
    async function visit(directory:string) {
      for(const name of (await fs.readdir(directory)).sort()){
        const file=path.join(directory,name),link=await fs.lstat(file),resolved=await fs.realpath(file);
        if(resolved!==root&&!resolved.startsWith(root+path.sep))throw Error('运营数据运行资源包含外部链接');
        const info=await fs.stat(resolved);
        entries.push(JSON.stringify([path.relative(root,file),resolved,link.dev,link.ino,link.mode,link.size,link.mtimeMs,link.ctimeMs,info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs]));
        if(entries.length>100_000)throw Error('运营数据运行资源超过检查范围');
        if(link.isDirectory())await visit(file);
        else if(!info.isFile())throw Error('运营数据运行资源类型异常');
      }
    }
    await visit(root);return createHash('sha256').update(entries.join('\n')).digest('hex');
  }
  return async()=>{
    if(flight)return flight;
    flight=(async()=>{
      let before:string|undefined;
      try{before=await identity();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      if(verified&&before===verified)return;
      verified=undefined;
      await prepare();
      const after=await identity();
      if(before===undefined){
        // A newly prepared runtime needs a complete verification bracketed by identities.
        await prepare();if(after!==await identity())throw Error('运营数据运行资源在校验期间变化，请重试');
      }else if(before!==after)throw Error('运营数据运行资源在校验期间变化，请重试');
      verified=after;
    })();
    try{await flight;}finally{flight=undefined;}
  };
}
