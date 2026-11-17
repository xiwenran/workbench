import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor, validateOrdinaryKnowledgeEdit } from './knowledge-page-editor.js';

async function fixture() {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'knowledge-page-edit-')));const vault=path.join(base,'vault'),app=path.join(base,'app');await fs.mkdir(path.join(vault,'允许'),{recursive:true});
  const original='\uFEFF# 页面\r\n<!-- sync:start section="current" -->\r\n状态不变\r\n<!-- sync:end -->\r\n普通正文\r\n';const target=path.join(vault,'允许/页.md');await fs.writeFile(target,original);
  const library=new KnowledgeLibrary(app);await library.register({root:vault,allowedDirectories:['允许'],enabled:true,readonly:true});const store=new KnowledgeReaderStore(library,app);const editor=new KnowledgePageEditor(library,store,app,'/usr/bin/python3');
  const snapshot=await store.snapshot('允许/页.md');return {base,vault,app,target,original,library,store,editor,snapshot};
}
test('普通正文编辑消费已存草稿，原CLI区域保持，原文BOM与CRLF保留，确认不可重复',async()=>{
  const f=await fixture();const {document,state}=f.snapshot;
  await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'draft',value:{content:f.original.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').replace('普通正文','已经修改的正文'),baseSha256:document.sha256}});
  const preview=await f.editor.preview({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:document.sha256});assert.equal(await fs.readFile(f.target,'utf8'),f.original);
  const confirmation={previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true};const result=await f.editor.confirm(confirmation);
  const actual=await fs.readFile(f.target,'utf8');assert.equal(actual,f.original.replace('普通正文','已经修改的正文'));assert.equal(result.status,'saved');
  assert.equal(await fs.readFile(path.join(f.app,'knowledge-edits',result.recoveryId+'.before.md'),'utf8'),f.original);
  await assert.rejects(f.editor.confirm(confirmation),/预览失效/);
});
test('普通保存拒绝修改同步区，草稿和原文保留；外部修改使预览过期',async()=>{
  const f=await fixture();const {document,state}=f.snapshot;
  await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'draft',value:{content:f.original.replace('状态不变','不走协议修改'),baseSha256:document.sha256}});
  await assert.rejects(f.editor.preview({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:document.sha256}),/同步生成区/);
  const next=await f.store.snapshot(document.path);await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:next.state.revision,action:'draft',value:{content:f.original.replace('普通正文','新正文'),baseSha256:document.sha256}});
  const preview=await f.editor.preview({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:document.sha256});await fs.writeFile(f.target,f.original+'外部修改');
  await assert.rejects(f.editor.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true}),/已变/);assert.match(await fs.readFile(f.target,'utf8'),/外部修改$/);
});
test('超过旧 1 MiB 阈值的原文和草稿可预览、保存、回读', async () => {
  const f = await fixture();
  const large = f.original + '原正文。\r\n'.repeat(85_000);
  await fs.writeFile(f.target, large);
  const { document, state } = await f.store.snapshot('允许/页.md');
  const content = large.replace('普通正文', '新正文') + '末尾\r\n';
  assert.ok(Buffer.byteLength(large) > 1024 ** 2);
  const identity = { path: document.path, expectedDocumentId: state.documentId, expectedLibraryId: state.libraryId };
  await f.store.mutate({ ...identity, expectedRevision: state.revision, action: 'draft', value: { content, baseSha256: document.sha256 } });
  const preview = await f.editor.preview({ ...identity, expectedSourceSha256: document.sha256 });
  const saved = await f.editor.confirm({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
  assert.equal((await f.store.snapshot(document.path)).document.content, content);
  assert.equal(await fs.readFile(f.target, 'utf8'), content);
  assert.equal(await fs.readFile(path.join(f.app, 'knowledge-edits', saved.recoveryId + '.before.md'), 'utf8'), large);
});
test('同步边界重复、缺失、嵌套和删除均拒绝，不把整篇覆盖当来源同步',()=>{
  const zone='<!-- sync:start section="current" -->\n状态\n<!-- sync:end -->';
  validateOrdinaryKnowledgeEdit(zone+'\n正文',zone+'\n新正文');
  for(const value of [zone.replace('状态','改变'),zone.replace('<!-- sync:end -->',''),zone+'\n'+zone,'']) assert.throws(()=>validateOrdinaryKnowledgeEdit(zone,value));
});
test('同正文的新草稿或基准变更使旧预览失效，不能清除后来保存的草稿',async()=>{
  for (const changeBase of [true,false]) {
    const f=await fixture();const {document,state}=f.snapshot;const content=f.original.replace('普通正文','新正文');
    const input={path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'draft',value:{content,baseSha256:document.sha256}};
    const saved=await f.store.mutate(input);
    const preview=await f.editor.preview({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:document.sha256});
    const newer=await f.store.mutate({...input,expectedRevision:saved.revision,value:{content,baseSha256:changeBase?'a'.repeat(64):document.sha256}});
    await assert.rejects(f.editor.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true}),/草稿已变/);
    assert.equal(await fs.readFile(f.target,'utf8'),f.original);
    assert.deepEqual((await f.store.snapshot(document.path)).state.draft,newer.draft);
    await f.store.clearSavedDraft(document.path,state.documentId,state.libraryId,'0'.repeat(64),document.sha256);
    assert.deepEqual((await f.store.snapshot(document.path)).state.draft,newer.draft);
  }
});
test('预览后撤销连接或切换到同路径的新库，旧确认不会写入任何知识页',async()=>{
  for(const switchLibrary of [false,true]){
    const f=await fixture();const {document,state}=f.snapshot;
    await f.store.mutate({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedRevision:state.revision,action:'draft',value:{content:f.original.replace('普通正文','新正文'),baseSha256:document.sha256}});
    const preview=await f.editor.preview({path:document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:document.sha256});
    const other=path.join(f.base,'另一个库');await fs.mkdir(path.join(other,'允许'),{recursive:true});const otherTarget=path.join(other,'允许/页.md');await fs.writeFile(otherTarget,f.original);
    if(switchLibrary)await f.library.register({root:other,allowedDirectories:['允许'],enabled:true,readonly:true});else await f.library.remove();
    await assert.rejects(f.editor.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true}));
    assert.equal(await fs.readFile(f.target,'utf8'),f.original);assert.equal(await fs.readFile(otherTarget,'utf8'),f.original);
    await assert.rejects(fs.stat(path.join(f.app,'knowledge-edits',preview.previewId+'.before.md')), {code:'ENOENT'});
  }
});
