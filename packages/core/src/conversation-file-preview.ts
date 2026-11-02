import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
const blocked=/(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|\.aws|\.codex|\.claude|auth\.json|[^\\/]*(?:credentials|secrets)[^\\/]*|(?:access[_-]?|refresh[_-]?)?token(?:s)?(?:\.json)?)(?:[\\/]|$)|\.(?:key|pem)$/i;
function imageMime(bytes:Buffer) {
 if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
 if(['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6)))return 'image/gif';
 if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
 return undefined;
}
export async function conversationFilePreview(cwd:string,input:string){
 if(typeof input!=='string'||!path.isAbsolute(input)||input.length>8192||/[\x00-\x1f]/.test(input)||input.split(/[\\/]/).includes('..')||blocked.test(input))throw new Error('此文件路径不允许预览。');
 const root=await fs.realpath(cwd),actual=await fs.realpath(input),relative=path.relative(root,actual);
 if(!relative||relative.startsWith(`..${path.sep}`)||relative==='..'||path.isAbsolute(relative)||blocked.test(actual))throw new Error('只能预览当前会话项目中的文件。');
 const handle=await fs.open(actual,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const stat=await handle.stat();if(!stat.isFile()||stat.nlink!==1)throw new Error('只支持普通文件。');
  const header=Buffer.alloc(12);await handle.read(header,0,12,0);const mimeType=imageMime(header);
  const maximum=mimeType?50*1024*1024:512*1024;
  if(stat.size>maximum)throw new Error(mimeType?'图片超过 50 MB，请在本机查看。':'文本超过 512 KB，请在本机编辑器中查看。');
  const buffer=Buffer.alloc(stat.size+1);let size=0;
  while(size<buffer.length){const next=await handle.read(buffer,size,buffer.length-size,size);if(!next.bytesRead)break;size+=next.bytesRead;}
  if(size!==stat.size)throw new Error('文件读取期间发生变化，请重试。');
  const bytes=buffer.subarray(0,size);let content:string|undefined;
  if(!mimeType){try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(content.includes('\0'))throw new Error('binary');}catch{throw new Error('此文件不是支持的图片或 UTF-8 文本。');}}
  if(await fs.realpath(input)!==actual||await fs.realpath(cwd)!==root)throw new Error('文件位置已变化，请重新选择。');
  const after=await fs.stat(actual);if(after.ino!==stat.ino||after.dev!==stat.dev||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw new Error('文件读取期间发生变化，请重试。');
  return {path:input,content,language:path.extname(input).slice(1),truncated:false,image:mimeType?bytes:undefined,mimeType};
 }finally{await handle.close();}
}
