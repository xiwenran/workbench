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
