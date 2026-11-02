import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { conversationFilePreview } from './conversation-file-preview.js';
test('文件预览限制真实项目、敏感命名、硬链接、二进制和大小',async()=>{
 const parent=await fs.mkdtemp(path.resolve('.tmp/file-preview-test-'));const root=path.join(parent,'project');await fs.mkdir(root);const good=path.join(root,'note.md');await fs.writeFile(good,'# 完整资料');assert.equal((await conversationFilePreview(root,good)).content,'# 完整资料');
 const outside=path.join(parent,'outside.md');await fs.writeFile(outside,'outside');await assert.rejects(conversationFilePreview(root,outside));await fs.symlink(outside,path.join(root,'escape.md'));await assert.rejects(conversationFilePreview(root,path.join(root,'escape.md')));
 await assert.rejects(conversationFilePreview(root,root+'/x/../note.md'));await assert.rejects(conversationFilePreview(root,root+'/.env'));await assert.rejects(conversationFilePreview(root,root+'/credentials.json'));
 await fs.link(outside,path.join(root,'hard.md'));await assert.rejects(conversationFilePreview(root,path.join(root,'hard.md')));
 const binary=path.join(root,'image.bin');await fs.writeFile(binary,Buffer.from([0,255,1]));await assert.rejects(conversationFilePreview(root,binary));const large=path.join(root,'large.txt');await fs.writeFile(large,Buffer.alloc(512*1024+1));await assert.rejects(conversationFilePreview(root,large),/512/);
});

test('图片按真实格式读取，超过文本上限仍可预览；主动内容不作为图片执行',async()=>{
 const parent=await fs.mkdtemp(path.resolve('.tmp/image-preview-test-'));const file=path.join(parent,'example.jpg');
 const png=Buffer.alloc(700*1024);Buffer.from([137,80,78,71,13,10,26,10]).copy(png);
 await fs.writeFile(file,png);const result=await conversationFilePreview(parent,file);assert.equal(result.mimeType,'image/png');assert.deepEqual(result.image,png);assert.equal(result.content,undefined);
 await fs.writeFile(file,'<svg onload="alert(1)"></svg>');const text=await conversationFilePreview(parent,file);assert.equal(text.image,undefined);assert.match(text.content!,/svg/);
 const large=path.join(parent,'large.png');const handle=await fs.open(large,'w');await handle.write(Buffer.from([137,80,78,71,13,10,26,10]));await handle.truncate(50*1024*1024+1);await handle.close();await assert.rejects(conversationFilePreview(parent,large),/图片超过 50 MB/);
 for(const [name,header,mime] of [['gif',Buffer.from('GIF89a'),'image/gif'],['webp',Buffer.from('RIFF0000WEBP'),'image/webp'],['jpeg',Buffer.from([255,216,255,224]),'image/jpeg']] as const){const target=path.join(parent,name);await fs.writeFile(target,header);assert.equal((await conversationFilePreview(parent,target)).mimeType,mime);}
});
