import test from 'node:test';
import assert from 'node:assert/strict';
import { messageWithKnowledgeReference } from './knowledge-reference.js';
test('实际发送文本包含阅读时选文与库内来源，不带本机库根路径',()=>{
  const result=messageWithKnowledgeReference('总结一下',{id:'one',title:'知识页',path:'项目/页.md',text:'第一段\n第二段',libraryRoot:'/private/library',sourceSha256:'a'.repeat(64)});
  assert.match(result,/^总结一下\n\n引用《知识页》（阅读时选文）/);
  assert.match(result,/来源：项目\/页.md\n> 第一段\n> 第二段$/);
  assert.doesNotMatch(result,/private\/library/);
  assert.equal(messageWithKnowledgeReference('普通消息',null),'普通消息');
});
