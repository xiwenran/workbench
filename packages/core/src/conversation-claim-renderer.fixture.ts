/** 隔离 renderer 进程，只用测试宿主确认桩，不创建原生会话。 */
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { ConversationCollaboration } from "../../../web/src/components/ConversationCollaboration.js";
import { conversationApi } from "../../../web/src/lib/conversation-api.js";
import type { CollaborationSnapshot } from "./conversation-types.js";

const origin=process.env.CLAIM_TEST_ORIGIN!,mode=process.env.CLAIM_TEST_MODE!;
assert.ok(origin && mode);
const headers={"X-Tuyan-Session":"claim-fixture-token","Content-Type":"application/json"};
const request=async(suffix:string,body?:unknown)=>{
 const response=await fetch(`${origin}/conversations/parent/collaboration${suffix}`,{method:body?"POST":"GET",headers,...(body?{body:JSON.stringify(body)}:{})});
 const value=await response.json();if(!response.ok)throw Object.assign(new Error(value.error),{status:response.status});return value;
};
const snapshot=await request("") as CollaborationSnapshot;
const {window}=parseHTML("<html><body></body></html>");const storage=new Map<string,string>();
Object.defineProperty(window,"location",{configurable:true,value:new URL(origin)});
Object.defineProperty(window,"localStorage",{configurable:true,value:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value)}});
Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
let claims=0,confirms=0,cancels=0;
conversationApi.listCollaborationOutcomes=async()=>[];
conversationApi.claimCollaborationPreview=async(_id,input)=>{claims++;await request("/claim-preview",input);if(mode==="claim-ack-lost")throw new Error("领取回执丢失");return {claimed:true};};
conversationApi.confirmCollaboration=async()=>{confirms++;throw Object.assign(new Error("已取消本次创建与派发"),{status:403});};
conversationApi.cancelCollaborationPreview=async()=>{cancels++;throw new Error("取消记录网络中断");};
const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
try{
 await act(async()=>root.render(React.createElement(ConversationCollaboration,{threadId:"parent",snapshot,loading:false,error:"",executor:false,onRefresh:()=>{},onOpen:()=>{}})));
 for(let n=0;n<200&&snapshot.pendingPreviews?.length;n++){
  await act(async()=>new Promise<void>(resolve=>setTimeout(resolve,10)));
  if(mode==="cancel-ack-lost"&&cancels>0||mode==="claim-ack-lost"&&host.textContent?.includes("领取未核实"))break;
 }
 console.log("CLAIM_RENDERER="+JSON.stringify({origin,mode,initialStorageEntries:0,pending:snapshot.pendingPreviews?.length??0,claimed:snapshot.claimedPreviews?.length??0,claims,confirms,cancels}));
}finally{await act(async()=>root.unmount());}
