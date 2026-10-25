import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {KnowledgeLibrary} from './knowledge-library.js';
import {KnowledgeReaderStore} from './knowledge-reader-store.js';
import {KnowledgePageEditor} from './knowledge-page-editor.js';
import {KnowledgeRelationsService} from './knowledge-relations-service.js';
const python=process.env.ECHO_PIPELINE_TEST_PYTHON;
const resources=await fs.realpath(fileURLToPath(new URL('../../../resources/echo-pipeline-sources', import.meta.url)));
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
async function fixture(){
 const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'knowledge-relations-'))), vault=path.join(base,'vault'),app=path.join(base,'app');await fs.mkdir(path.join(vault,'资料'),{recursive:true});
 const pages:Record<string,string>={
  '资料/草稿.md':'---\nasset_shape: draft\nrelated:\n  topics:\n    - "[[资料/选题.md]]"\n---\n\n# 草稿正文\n',
  '资料/选题.md':'---\nobsidian_layer: topic\n---\n\n# 选题原文\n',
  '资料/引用页.md':'# 引用页\n\n[[资料/草稿.md]]\n',
  '资料/索引.md':'# 自选索引\n',
  '资料/判断.md':'# 未声明层级的已有判断\n\n<!-- sync:start section="规则" -->\n原同步内容\n<!-- sync:end -->\n'};
 for(const [name,text]of Object.entries(pages))await fs.writeFile(path.join(vault,name),text);
 const library=new KnowledgeLibrary(app);await library.register({root:vault,allowedDirectories:['资料'],enabled:true,readonly:true});const reader=new KnowledgeReaderStore(library,app);
 const make=()=>new KnowledgeRelationsService(library,reader,app,resources,python??null), input={path:'资料/草稿.md',expectedSourceSha256:hash(pages['资料/草稿.md']!),relatedPaths:['资料/选题.md','资料/引用页.md'],indexPath:'资料/索引.md'};
 return {vault,app,library,reader,make,input,pages};
}
test('真实固定Python：显式链L1、引用L2、本人选择索引、未知层L3，全部只生成候选',{skip:!process.env.ECHO_PIPELINE_TEST_PYTHON},async()=>{
 const f=await fixture(), review=await f.make().prepare({...f.input,l3Candidates:[{targetPath:'资料/判断.md',suggestedSection:'风险的适用范围',reason:'本人要求核对现有判断与本次资料',risk:'资料只有单个场景，不能推广到所有情况'}]});
 assert.deepEqual(new Set(review.suggestions.map(s=>s.level)),new Set(['L1','L2','L3','index']));
 assert.equal(review.suggestions.find(s=>s.level==='L1')?.targetPath,'资料/选题.md');assert.equal(review.suggestions.find(s=>s.level==='index')?.targetPath,'资料/索引.md');
 for(const [name,text]of Object.entries(f.pages))assert.equal(await fs.readFile(path.join(f.vault,name),'utf8'),text);
 const l3=review.suggestions.find(s=>s.level==='L3')!;assert.ok(l3.content.startsWith(f.pages[l3.targetPath]!));assert.match(l3.content,/风险: 资料只有单个场景/);
 assert.equal((await f.reader.snapshot(l3.targetPath)).state.draft,undefined);
 await f.make().stage({reviewId:review.id,suggestionId:l3.id});const loaded=await f.reader.snapshot(l3.targetPath),editor=new KnowledgePageEditor(f.library,f.reader,f.app,python);const preview=await editor.preview({path:l3.targetPath,expectedSourceSha256:l3.sourceSha256,expectedDocumentId:loaded.state.documentId,expectedLibraryId:loaded.state.libraryId});await editor.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true});assert.equal(await fs.readFile(path.join(f.vault,l3.targetPath),'utf8'),l3.content);
 await assert.rejects(f.make().prepare({...f.input,l3Candidates:[{targetPath:'资料/判断.md',suggestedSection:'',reason:'理由',risk:'风险'}]}),/L3 需要/);
});
test('逐条stage→实际PageEditor预览确认→读回；持久票据重开、重复不覆盖，其他条目仍待选',{skip:!process.env.ECHO_PIPELINE_TEST_PYTHON},async()=>{
 const f=await fixture(), service=f.make(), review=await service.prepare(f.input), row=review.suggestions.find(s=>s.level==='L1')!;
 assert.equal((await service.stage({reviewId:review.id,suggestionId:row.id})).status,'staged');
 assert.equal((await f.make().status({reviewId:review.id})).suggestions.filter(s=>s.status==='staged').length,1);
 assert.equal((await f.make().stage({reviewId:review.id,suggestionId:row.id})).status,'staged');
 assert.equal(await fs.readFile(path.join(f.vault,row.targetPath),'utf8'),row.originalContent);
 const snapshot=await f.reader.snapshot(row.targetPath), editor=new KnowledgePageEditor(f.library,f.reader,f.app,python);
 const preview=await editor.preview({path:row.targetPath,expectedSourceSha256:row.sourceSha256,expectedDocumentId:snapshot.state.documentId,expectedLibraryId:snapshot.state.libraryId});
 assert.equal(preview.content,row.content);assert.equal(await fs.readFile(path.join(f.vault,row.targetPath),'utf8'),row.originalContent);
 const saved=await editor.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true});assert.equal(saved.status,'saved');
 assert.equal(await fs.readFile(path.join(f.vault,row.targetPath),'utf8'),row.content);assert.equal((await f.make().status({reviewId:review.id})).suggestions.find(s=>s.id===row.id)?.status,'saved');
 const other=review.suggestions.find(s=>s.level==='L2')!;await assert.rejects(service.stage({reviewId:review.id,suggestionId:other.id}),/来源正文已变化/);
});
test('来源变化、已有草稿、撤权、额外字段拒绝；L1绝不从普通引用推断',{skip:!process.env.ECHO_PIPELINE_TEST_PYTHON},async()=>{
 const f=await fixture(); const review=await f.make().prepare({...f.input,relatedPaths:['资料/引用页.md']});assert.equal(review.suggestions.some(s=>s.level==='L1'),false);
 const row=review.suggestions.find(s=>s.level==='L2')!;await fs.appendFile(path.join(f.vault,f.input.path),'新正文');
 await assert.rejects(f.make().stage({reviewId:review.id,suggestionId:row.id}),/来源正文已变化/);
 await assert.rejects(f.make().prepare({...f.input,apply:true}),/只接受本人选定/);
 await f.library.remove();await assert.rejects(f.make().status({reviewId:review.id}),/授权已变化/);
 const g=await fixture(), r=await g.make().prepare(g.input), s=r.suggestions[0]!;
 await g.reader.stagePipelineDraft(s.targetPath,s.sourceSha256,'本人已有草稿',(await g.library.status()).connection!);
 await assert.rejects(g.make().stage({reviewId:r.id,suggestionId:s.id}),/已有工作台草稿/);assert.equal((await g.reader.snapshot(s.targetPath)).state.draft?.content,'本人已有草稿');
 assert.equal((await g.make().status({reviewId:r.id})).suggestions.find(x=>x.id===s.id)?.status,'unknown');
});

test('L3每日上限保留，未知层可受控追加；同步区不完整时拒绝生成',{skip:!python},async()=>{
 const f=await fixture();for(let i=0;i<4;i++)await fs.writeFile(path.join(f.vault,`资料/判断${i}.md`),'# 已有判断\n');
 const candidate=(i:number)=>({targetPath:`资料/判断${i}.md`,suggestedSection:'待核对段落',reason:'本人明确指定核对',risk:'保留旧判断并核对适用边界'});
 const review=await f.make().prepare({...f.input,l3Candidates:[candidate(0),candidate(1),candidate(2)]});
 for(const row of review.suggestions.filter(s=>s.level==='L3'))await f.make().stage({reviewId:review.id,suggestionId:row.id});
 const next=await f.make().prepare({...f.input,l3Candidates:[candidate(3)]}), fourth=next.suggestions.find(s=>s.level==='L3')!;
 await assert.rejects(f.make().stage({reviewId:next.id,suggestionId:fourth.id}),/每日最多三条/);
 assert.equal((await f.reader.snapshot(fourth.targetPath)).state.draft,undefined);
 await fs.writeFile(path.join(f.vault,'资料/不完整.md'),'# 原文\n<!-- sync:start section="规则" -->\n原生成区\n');
 await assert.rejects(f.make().prepare({...f.input,l3Candidates:[{...candidate(3),targetPath:'资料/不完整.md'}]}),/同步区域边界不明确/);
});
