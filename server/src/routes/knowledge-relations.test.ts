import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createKnowledgeRouter} from './knowledge.js';
import {KnowledgeLibrary} from '../../../packages/core/src/knowledge-library.js';
import {KnowledgeReaderStore} from '../../../packages/core/src/knowledge-reader-store.js';
import {KnowledgeRelationsService} from '../../../packages/core/src/knowledge-relations-service.js';
import {withLocalHttp} from '../test-http.js';

test('关系HTTP保留本机认证，严格JSON输入，真实固定Python准备→票据stage→读回',{skip:!process.env.ECHO_PIPELINE_TEST_PYTHON},async()=>{
 const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'relations-http-'))),vault=path.join(base,'vault'),appData=path.join(base,'app');await fs.mkdir(path.join(vault,'notes'),{recursive:true});
 const text='---\nasset_shape: topic\n---\n# 选题\n';await fs.writeFile(path.join(vault,'notes/page.md'),text);await fs.writeFile(path.join(vault,'notes/index.md'),'# 索引\n');
 const library=new KnowledgeLibrary(appData);await library.register({root:vault,allowedDirectories:['notes'],enabled:true,readonly:true});const reader=new KnowledgeReaderStore(library,appData);
 const relations=new KnowledgeRelationsService(library,reader,appData,await fs.realpath(fileURLToPath(new URL('../../../resources/echo-pipeline-sources',import.meta.url))),process.env.ECHO_PIPELINE_TEST_PYTHON??null);
 const app=createKnowledgeRouter(library,{port:1234,sessionToken:'fixture'},undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,reader,undefined,undefined,undefined,undefined,undefined,relations);withLocalHttp(app,1234);
 const headers={cookie:'tuyan_session_1234=fixture','content-type':'application/json'},post=(action:string,body:unknown)=>app.request(`http://localhost/knowledge/relations/${action}`,{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal((await app.request('http://localhost/knowledge/relations/prepare',{method:'POST',body:'{}'})).status,401);
 const input={path:'notes/page.md',expectedSourceSha256:createHash('sha256').update(text).digest('hex'),relatedPaths:[],indexPath:'notes/index.md'};
 assert.equal((await post('prepare',{...input,apply:true})).status,400);
 const response=await post('prepare',input);assert.equal(response.status,200);const review=await response.json();assert.equal(review.suggestions.length,1);
 assert.equal((await post('stage',{reviewId:review.id,suggestionId:review.suggestions[0].id,content:'伪正文'})).status,400);
 assert.equal((await post('stage',{reviewId:review.id,suggestionId:review.suggestions[0].id})).status,200);
 assert.equal(await fs.readFile(path.join(vault,'notes/index.md'),'utf8'),'# 索引\n');assert.match((await reader.snapshot('notes/index.md')).state.draft!.content,/notes\/page.md/);
});
