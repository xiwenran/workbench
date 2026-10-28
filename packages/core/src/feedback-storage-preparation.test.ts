import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {feedbackStoragePreparation} from './feedback-storage-preparation.js';
test('concurrent reads share preparation, unchanged runtime is reused, mutation revalidates',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'feedback-runtime-test-'));await writeFile(path.join(root,'python'),'fixture');
 let calls=0;const prepare=feedbackStoragePreparation(await import('node:fs/promises').then(fs=>fs.realpath(root)),async()=>{calls++;});
 await Promise.all([prepare(),prepare(),prepare()]);assert.equal(calls,1);await prepare();assert.equal(calls,1);
 await writeFile(path.join(root,'python'),'changed');await prepare();assert.equal(calls,2);
 await writeFile(path.join(root,'extra'),'new');await prepare();assert.equal(calls,3);
});
test('failed preparation retries and a runtime external link is refused',async()=>{
 const root=await import('node:fs/promises').then(async fs=>fs.realpath(await mkdtemp(path.join(tmpdir(),'feedback-runtime-test-'))));
 let calls=0;const prepare=feedbackStoragePreparation(root,async()=>{if(++calls===1)throw Error('unavailable');});
 await assert.rejects(prepare(),/unavailable/);await prepare();assert.equal(calls,2);
 await symlink(tmpdir(),path.join(root,'outside'));await assert.rejects(prepare(),/外部链接/);
});
test('a change after full verification cannot become the cached verified identity',async()=>{
 const fs=await import('node:fs/promises'),root=await fs.realpath(await mkdtemp(path.join(tmpdir(),'feedback-runtime-test-'))),file=path.join(root,'python');await writeFile(file,'before');
 let calls=0;const prepare=feedbackStoragePreparation(root,async()=>{if(++calls===1)await writeFile(file,'after verification');});
 await assert.rejects(prepare(),/校验期间变化/);await prepare();assert.equal(calls,2);
});
