import assert from "node:assert/strict";
import test from "node:test";
import React,{act} from "react";
import {parseHTML} from "linkedom";
import {AuxWorkerTaskPanel} from "./AuxWorkerConnectionPanel.js";
import {conversationApi} from "../lib/conversation-api.js";
import type {AuxJob} from "@core/aux-worker-types.js";

test("普通聊天无常驻派单表单，临时预览准确展示输入/执行器/输出并逐次确认",async()=>{
  const original={...conversationApi};const calls:string[]=[];let offered=false;let handoff="";
  const job={runId:"fixture",threadId:"thread",projectId:"project",worker:"ark",mode:"receipt",sourceKey:"source",executorPath:"/executor/run.sh",executorSha256:"hash",input:"公开输入",outputDir:"/private/task/fixture",state:"prepared",createdAt:"now",notice:"订阅计费，材料待审"} as AuxJob;
  conversationApi.auxWorkerJobs=async()=>({jobs:[],request:offered?{turnId:"turn"}:null});
  conversationApi.prepareAuxWorker=async()=>{calls.push("prepare");return job;};
  conversationApi.confirmAuxWorker=async()=>{calls.push("confirm");return {...job,state:"succeeded",result:"待审输出"};};
  const {window}=parseHTML("<html><body></body></html>");
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  globalThis.window=window as typeof globalThis.window;globalThis.document=window.document;
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
  globalThis.HTMLElement=window.HTMLElement;globalThis.Event=window.Event;globalThis.Node=window.Node;globalThis.React=React;
  Object.defineProperty(globalThis,"IS_REACT_ACT_ENVIRONMENT",{configurable:true,value:true});
  const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
  try {
    await act(async()=>root.render(<AuxWorkerTaskPanel threadId="thread" turnId="turn"/>));
    assert.equal(host.querySelector("button"),null);assert.equal(host.querySelector("form"),null);
    offered=true;
    await act(async()=>root.render(<AuxWorkerTaskPanel threadId="thread" turnId="turn" turnStatus="completed" onHandoff={text=>{handoff=text;}}/>));
    await act(async()=>host.querySelector("button")!.click());assert.deepEqual(calls,["prepare"]);
    assert.match(host.textContent!,/公开输入/);assert.match(host.textContent!,/\/executor\/run.sh/);assert.match(host.textContent!,/\/private\/task\/fixture/);
    const confirm=[...host.querySelectorAll("button")].find(button=>button.textContent!.startsWith("确认向"))!;
    await act(async()=>confirm.click());assert.deepEqual(calls,["prepare","confirm"]);assert.match(host.textContent!,/待审输出/);
    const handoffButton=[...host.querySelectorAll("button")].find(button=>button.textContent==="将待审结果带入输入框")!;
    await act(async()=>handoffButton.click());assert.match(handoff,/待审材料/);assert.match(handoff,/待审输出/);assert.deepEqual(calls,["prepare","confirm"]);
  } finally {await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});
