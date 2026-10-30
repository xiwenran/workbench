import test from 'node:test';import assert from 'node:assert/strict';
import {webShots} from './render-web.mjs';
test('网页片段按实际镜头时长、离场转场与编码帧余量计算',()=>{
 const rows=webShots({scenes:[{id:'a',layout:'hero',start:0,end:3},{id:'b',layout:'media',fullBleed:true,asset:'page',start:3,end:5.207},{id:'c',layout:'media',fullBleed:true,asset:'next',start:5.207,end:9.1,transition:{duration:.8}}]});
 assert.equal(rows.length,2);assert.ok(rows[0].frames/30>2.607);assert.ok(rows[1].frames/30>3.893);
});
