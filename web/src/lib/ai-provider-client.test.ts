import assert from 'node:assert/strict';
import test from 'node:test';
import { aiProviderApi } from './ai-provider-client.js';

test('多面板共用一条服务状态连接，逐个退订且最后关闭', context => {
  const sources: Source[] = [];
  class Source {
    closed = false;
    listener?: (event: {data:string}) => void;
    onerror?: () => void;
    constructor(readonly url:string) { sources.push(this); }
    addEventListener(_name:string, listener:Source['listener']) { this.listener=listener; }
    close() { this.closed=true; }
  }
  if (!('EventSource' in globalThis)) Object.defineProperty(globalThis,'EventSource',{configurable:true,writable:true,value:undefined});
  context.mock.property(globalThis,'EventSource',Source as any);
  let first=0,second=0,errors=0;
  const a=aiProviderApi.subscribe(()=>first++,()=>errors++), b=aiProviderApi.subscribe(()=>second++,()=>errors++);
  try {
    assert.equal(sources.length,1);
    sources[0]!.listener!({data:'{"providers":[],"defaultProvider":"openai"}'});
    assert.equal(first,1); assert.equal(second,1);
    a(); assert.equal(sources[0]!.closed,false);
    sources[0]!.listener!({data:'{"providers":[],"defaultProvider":"openai"}'});
    assert.equal(first,1); assert.equal(second,2);
    sources[0]!.onerror!(); assert.equal(errors,1);
    b(); assert.equal(sources[0]!.closed,true);
    const c=aiProviderApi.subscribe(()=>{},()=>{}); assert.equal(sources.length,2); c();
  } finally {a();b();}
});

test('服务端只允许固定错误码进入提示，不显示任意错误文本',async context=>{
 let body:unknown={code:'STORAGE_ACCESS_DENIED',error:'synthetic-private'};
 context.mock.method(globalThis,'fetch',async()=>Response.json(body,{status:503}));
 await assert.rejects(aiProviderApi.test(),error=>error instanceof Error&&/系统未允许访问钥匙串/.test(error.message)&&!error.message.includes('synthetic-private'));
 body={code:'DEEPSEEK_KEY_REJECTED',error:'synthetic-private'};
 await assert.rejects(aiProviderApi.test(),error=>error instanceof Error&&/DeepSeek 拒绝了已保存/.test(error.message)&&!error.message.includes('synthetic-private'));
 body={code:'PROVIDER_SETTINGS_DISK_FULL',error:'synthetic-private'};
 await assert.rejects(aiProviderApi.preference('deepseek','deepseek-flash','high'),/磁盘空间不足/);
 body={code:'PRIVATE_CODE',error:'synthetic-private'};
 await assert.rejects(aiProviderApi.test(),error=>error instanceof Error&&!error.message.includes('synthetic-private'));
});
