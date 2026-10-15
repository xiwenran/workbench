import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
const blocked=/(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|\.aws|\.codex|\.claude|auth\.json|[^\\/]*(?:credentials|secrets)[^\\/]*|(?:access[_-]?|refresh[_-]?)?token(?:s)?(?:\.json)?)(?:[\\/]|$)|\.(?:key|pem)$/i;
export async function conversationFilePreview(cwd:string,input:string){
 if(typeof input!=='string'||!path.isAbsolute(input)||input.length>8192||/[\x00-\x1f]/.test(input)||input.split(/[\\/]/).includes('..')||blocked.test(input))throw new Error('此文件路径不允许预览。');
 const root=await fs.realpath(cwd),actual=await fs.realpath(input),relative=path.relative(root,actual);
 if(!relative||relative.startsWith(`..${path.sep}`)||relative==='..'||path.isAbsolute(relative)||blocked.test(actual))throw new Error('只能预览当前会话项目中的普通文本文件。');
 const handle=await fs.open(actual,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const stat=await handle.stat();if(!stat.isFile()||stat.nlink!==1)throw new Error('只支持普通文本文件。');if(stat.size>512*1024)throw new Error('文件超过 512 KB，请在本机编辑器中查看。');
  const bytes=await handle.readFile();if(bytes.length>512*1024)throw new Error('文件读取期间变大，请在本机编辑器中查看。');
  let content:string;try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(content.includes('\0'))throw new Error('binary');}catch{throw new Error('此文件不是可预览的 UTF-8 文本。');}
  if(await fs.realpath(input)!==actual||await fs.realpath(cwd)!==root)throw new Error('文件位置已变化，请重新选择。');
  const after=await fs.stat(actual);if(after.ino!==stat.ino||after.dev!==stat.dev||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw new Error('文件读取期间发生变化，请重试。');
  return {path:input,content,language:path.extname(input).slice(1),truncated:false};
 }finally{await handle.close();}
}
