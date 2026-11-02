import {readdir,lstat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';

export async function scanPlaintext(root,values){
 const needles=[...new Set(values.filter(v=>typeof v==='string'&&v.length>=16))].map(v=>Buffer.from(v));
 if(needles.some(n=>n.length>65536))throw Error('Visitor value exceeds audit limit');
 const keep=Math.max(1,...needles.map(n=>n.length))-1;
 const result={filesScanned:0,matchedPaths:[],skippedSymlinks:0,forbiddenMaterialPaths:[]};
 async function walk(directory){
  for(const name of await readdir(directory)){
   const file=path.join(directory,name),info=await lstat(file);
   if(info.isSymbolicLink()){result.skippedSymlinks++;continue}
   if(info.isDirectory()){await walk(file);continue}
   if(!info.isFile())continue;
   const relative=path.relative(root,file);
   if(/^\.env(?:\.|$)/.test(name)||/\.(?:key|pem)$/.test(name)){result.forbiddenMaterialPaths.push(relative);continue}
   result.filesScanned++;
   let tail=Buffer.alloc(0),found=false;
   for await(const chunk of createReadStream(file,{highWaterMark:65536})){
    const block=Buffer.concat([tail,chunk]);
    if(needles.some(n=>block.includes(n))){found=true;break}
    tail=keep?block.subarray(Math.max(0,block.length-keep)):Buffer.alloc(0);
   }
   if(found)result.matchedPaths.push(relative);
  }
 }
 await walk(root);return result;
}

export function containsVisitorValue(text,values){
 return values.some(v=>typeof v==='string'&&v.length>=16&&(text.includes(v)||text.includes(JSON.stringify(v).slice(1,-1))));
}
