import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import {createLarkRouter} from "./lark.js";
import {withLocalHttp} from "../test-http.js";
import type {LarkConnectionService} from "../../../packages/core/src/lark-connection-service.js";
import type {LarkDocumentService} from "../../../packages/core/src/lark-document-service.js";

test("飞书确认 API 受本机会话/同源保护，只消费指定聊天与请求",async()=>{
  const calls:unknown[]=[];
  const docs={messages:async()=>[],respond:async(threadId:string,id:string,action:string,emit:(message:unknown)=>void)=>{calls.push([threadId,id,action]);emit({kind:"result",message:"fixture readback"});}};
  const app=new Hono();app.route("/api",createLarkRouter({} as LarkConnectionService,{port:1234,sessionToken:"fixture"},docs as unknown as LarkDocumentService));withLocalHttp(app,1234);
  const url="http://localhost/api/lark/documents/current/request/confirm";
  assert.equal((await app.request(url,{method:"POST"})).status,401);
  const headers={cookie:"tuyan_session_1234=fixture",origin:"http://localhost:1234"};
  assert.equal((await app.request(url,{method:"POST",headers:{...headers,origin:"https://evil.invalid"}})).status,403);
  assert.equal(calls.length,0);
  assert.equal((await app.request(url,{method:"POST",headers})).status,200);
  assert.deepEqual(calls,[["current","request","confirm"]]);
  assert.equal((await app.request(url.replace("confirm","overwrite"),{method:"POST",headers})).status,400);
});
