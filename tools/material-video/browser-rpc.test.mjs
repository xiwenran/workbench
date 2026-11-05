import test from 'node:test';
import assert from 'node:assert/strict';
import {browserRpc} from './browser-rpc.mjs';

function socket() {
  return {readyState:1, sent:[], send(value){this.sent.push(JSON.parse(value));}};
}
test('浏览器请求按编号处理乱序响应', async()=>{
  const ws=socket(),call=browserRpc(ws),first=call('first'),second=call('second');
  ws.onmessage({data:JSON.stringify({id:2,result:'two'})});
  ws.onmessage({data:JSON.stringify({id:1,result:'one'})});
  assert.deepEqual(await Promise.all([first,second]),['one','two']);
});
test('浏览器退出时终止正在等待和后续请求', async()=>{
  const ws=socket(),call=browserRpc(ws),request=call('render');
  const rejected=assert.rejects(request,/连接已断开/);
  ws.readyState=3;ws.onclose();await rejected;
  await assert.rejects(call('next'),/连接已断开/);
});
test('超时会结束请求，迟到响应不再访问已移除的等待者', async()=>{
  const ws=socket(),call=browserRpc(ws,10);
  await assert.rejects(call('stalled'),/响应超时/);
  assert.doesNotThrow(()=>ws.onmessage({data:JSON.stringify({id:1,result:'late'})}));
});
test('远端错误只显示可操作提示', async()=>{
  const ws=socket(),call=browserRpc(ws),request=call('render');
  const rejected=assert.rejects(request,error=>/执行失败/.test(error.message)&&!error.message.includes('private'));
  ws.onmessage({data:JSON.stringify({id:1,error:{message:'private'}})});await rejected;
});
