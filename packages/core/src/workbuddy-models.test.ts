import test from 'node:test';
import assert from 'node:assert/strict';
import {workbuddyModels} from './workbuddy-models.js';
test('聊天目录移除辅助与媒体模型，Auto 去重，保留新聊天模型与真实请求标识',()=>{
 const result=workbuddyModels([null,{id:'default-model',name:'Auto',credits:'x0.79 credits'},
  {id:'auto',name:'auto'},{id:'completion-1.0'},{id:'nes-1.1'},{id:'Enhance-1.0'},
  {id:'codewise-jump'},{id:'GPT-Image-2.5-Sunburst'},{id:'Seedance-2.5'},
  {id:'hy4-preview',name:'Hy4 preview',credits:'x0.00'},
  {id:'gpt-5.6-sol',name:'GPT-5.6-Sol',credits:'x3.47 credits'},
  {id:'future-chat-1',name:'未来聊天模型',credits:''},{id:'future-chat-1'},
  {id:'bad/id'},{id:'unknown-rate',credits:'private-text'}]);
 assert.deepEqual(result.map(m=>m.model),['default-model','hy4-preview','gpt-5.6-sol','future-chat-1','unknown-rate']);
 assert.equal(result[0]!.displayName,'Auto · 0.79x');
 assert.equal(result[1]!.displayName,'Hy4 preview · 0.00x');
 assert.equal(result[2]!.displayName,'GPT-5.6-Sol · 3.47x');
 assert.equal(result[3]!.displayName,'未来聊天模型');
 assert.equal(result[4]!.displayName,'unknown-rate');
 assert.equal(result.filter(m=>m.isDefault).length,1);
 assert.equal(workbuddyModels([{id:'auto',name:'Auto'}])[0]!.model,'auto');
});
