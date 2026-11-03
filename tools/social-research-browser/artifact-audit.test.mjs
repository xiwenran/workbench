import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {sensitiveAddressValues,scanPlaintext,containsVisitorValue} from './artifact-audit.mjs';

test('短 IPv4 与固定摘要都纳入敏感材料检查，值不进入检查报告',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-address-audit-'));
 const values=sensitiveAddressValues(['192.0.2.1']);assert.equal(values.length,2);
 await writeFile(path.join(root,'address.txt'),values[0]);await writeFile(path.join(root,'digest.txt'),values[1]);
 const result=await scanPlaintext(root,values,{minimumLength:1});
 assert.deepEqual(result.matchedPaths.sort(),['address.txt','digest.txt']);
 assert.equal(values.some(value=>JSON.stringify(result).includes(value)),false);
 assert.equal(containsVisitorValue(JSON.stringify({nested:{value:values[0]}}),values,{minimumLength:1}),true);
});
test('跨读取块的地址与摘要不会漏检，干净结论可输出',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-address-boundary-')),values=sensitiveAddressValues(['2001:db8::1']);
 for(const [index,value] of values.entries())await writeFile(path.join(root,`${index}.txt`),Buffer.concat([Buffer.alloc(65530,65),Buffer.from(value)]));
 assert.equal((await scanPlaintext(root,values,{minimumLength:1})).matchedPaths.length,2);
 assert.equal(containsVisitorValue(JSON.stringify({differentFromDaily:true}),values,{minimumLength:1}),false);
});
