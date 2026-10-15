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
