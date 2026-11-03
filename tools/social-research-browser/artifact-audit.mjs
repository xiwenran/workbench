import {readdir,lstat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import net from 'node:net';

export function sensitiveAddressValues(addresses){
 const forms=addresses.filter(value=>typeof value==='string'&&net.isIP(value)).flatMap(value=>net.isIP(value)===6?[value,new URL('http://['+value+']/').hostname.slice(1,-1)]:[value]);
 return [...new Set(forms.flatMap(value=>[value,createHash('sha256').update(value).digest('hex')]))];
}

export async function scanPlaintext(root,values,{minimumLength=16}={}){
 const needles=[...new Set(values.filter(v=>typeof v==='string'&&v.length>=Math.max(1,minimumLength)))].map(v=>Buffer.from(v));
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

export function containsVisitorValue(text,values,{minimumLength=16}={}){
 return values.some(v=>typeof v==='string'&&v.length>=Math.max(1,minimumLength)&&(text.includes(v)||text.includes(JSON.stringify(v).slice(1,-1))));
}
