import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';

async function fixture() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'knowledge-reader-state-')));
  const vault=path.join(base,'vault'),app=path.join(base,'app');await fs.mkdir(path.join(vault,'允许'),{recursive:true});
  const file=path.join(vault,'允许/页.md');const content='# 标题\n这段文字可以标注。\n';await fs.writeFile(file,content);
  const library=new KnowledgeLibrary(app);await library.register({root:vault,allowedDirectories:['允许'],enabled:true,readonly:true});
  return {base,vault,app,file,content,library,store:new KnowledgeReaderStore(library,app)};
}
test('标注、草稿、阅读位置与状态归档持久化，原知识页保持字节不变',async()=>{
  const f=await fixture();let {document,state}=await f.store.snapshot('允许/页.md');
  state=await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'annotation',value:{text:'这段文字',start:2,end:6,prefix:'',suffix:'',color:'yellow',note:'下次阅读的重点',sourceSha256:document.sha256}});
  state=await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'draft',value:{content:'修改草稿',baseSha256:document.sha256}});
  state=await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'archive',value:true});
  state=await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'location',value:320});
  const reopened=await new KnowledgeReaderStore(f.library,f.app).snapshot(document.path);
  assert.equal(reopened.state.documentId,state.documentId);assert.equal(reopened.state.draft?.content,'修改草稿');assert.equal(reopened.state.archived,true);assert.equal(reopened.state.readingOffset,320);assert.equal(reopened.state.annotations[0]?.note,'下次阅读的重点');
  assert.equal(await fs.readFile(f.file,'utf8'),f.content);
  await assert.rejects(f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:0,action:'archive',value:false}),/已更新/);
});
test('外部移动唯一识别原文档，同内容复制件保持独立身份',async()=>{
  const f=await fixture();const first=await f.store.snapshot('允许/页.md');
  await fs.rename(f.file,path.join(f.vault,'允许/移动后.md'));const moved=await f.store.snapshot('允许/移动后.md');assert.equal(moved.state.documentId,first.state.documentId);
  await fs.copyFile(path.join(f.vault,'允许/移动后.md'),f.file);const copy=await f.store.snapshot('允许/页.md');assert.notEqual(copy.state.documentId,first.state.documentId);
});
test('原文变化拒绝旧版本标注，撤销权限后不返回历史缓存，存储链接不能覆写外部文件',async()=>{
  const f=await fixture();const {document,state}=await f.store.snapshot('允许/页.md');await fs.writeFile(f.file,'changed');
  await assert.rejects(f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'annotation',value:{text:'这段文字',start:0,end:4,prefix:'',suffix:'',color:'yellow',note:'',sourceSha256:document.sha256}}),/原文已变/);
  const external=path.join(f.base,'external.json');await fs.writeFile(external,'{}');await fs.symlink(external,path.join(f.app,'knowledge-reader',state.documentId+'.json'));
  await assert.rejects(f.store.snapshot(document.path),/文件类型/);assert.equal(await fs.readFile(external,'utf8'),'{}');
  await f.library.remove();await assert.rejects(f.store.snapshot(document.path),/授权已关闭/);
});
test('库切换后的同路径同版本号不能让旧页面请求写入新库状态',async()=>{
  const f=await fixture();const old=await f.store.snapshot('允许/页.md');
  const other=path.join(f.base,'other');await fs.mkdir(path.join(other,'允许'),{recursive:true});await fs.writeFile(path.join(other,'允许/页.md'),f.content);
  await f.library.register({root:other,allowedDirectories:['允许'],enabled:true,readonly:true});
  await assert.rejects(f.store.mutate({path:'允许/页.md',expectedRevision:old.state.revision,expectedDocumentId:old.state.documentId,expectedLibraryId:old.state.libraryId,action:'archive',value:true}),/已切换/);
  assert.equal((await f.store.snapshot('允许/页.md')).state.archived,false);
});

test('同路径同正文的两库草稿隔离，重开保留，撤销重登记不继承旧库记录', async () => {
  const f = await fixture(); const first = await f.store.snapshot('允许/页.md');
  await f.store.mutate({ path: first.document.path, expectedDocumentId: first.state.documentId, expectedLibraryId: first.state.libraryId, expectedRevision: 0, action: 'draft', value: { content: 'A草稿', baseSha256: first.document.sha256 } });
  const activeA = (await f.library.status()).connection!;
  const rootB = path.join(f.base, 'vault-b'); await fs.mkdir(path.join(rootB, '允许'), { recursive: true }); await fs.writeFile(path.join(rootB, '允许/页.md'), f.content);
  await f.library.register({ root: rootB, allowedDirectories: ['允许'], enabled: true, readonly: true });
  const other = await f.store.snapshot('允许/页.md');
  assert.notEqual(other.state.libraryId, first.state.libraryId); assert.notEqual(other.state.documentId, first.state.documentId); assert.equal(other.state.draft, undefined);
  await assert.rejects(f.store.mutate({ path: first.document.path, expectedDocumentId: first.state.documentId, expectedLibraryId: first.state.libraryId, expectedRevision: 1, action: 'clear-draft' }), /知识库已切换/);
  await f.library.activateLibrary(activeA.id);
  const reopened = await new KnowledgeReaderStore(new KnowledgeLibrary(f.app), f.app).snapshot('允许/页.md');
  assert.equal(reopened.state.draft?.content, 'A草稿');
  await f.library.removeLibrary(activeA.id); await f.library.register({ root: f.vault, allowedDirectories: ['允许'], enabled: true, readonly: true });
  const reconnected = await f.store.snapshot('允许/页.md'); assert.notEqual(reconnected.state.libraryId, first.state.libraryId); assert.equal(reconnected.state.draft, undefined);
});
