import test from "node:test";
import assert from "node:assert/strict";
import React, {act} from "react";
import {createRoot} from "react-dom/client";
import {parseHTML} from "linkedom";
import {workbenchApi} from "../../lib/workbench-api.js";
import {useZhifaRemoteWorkspace} from "./ZhifaRemoteWorkspace.js";
import {createZhifaWorkspace,useZhifaWorkspaceState} from "./zhifa-workspace-types.js";
import type {ZhifaIntegrationStatus} from "@core/zhifa-integration-types.js";

test("立即补发内完成核验和单条确认，取消不会重新发送",async()=>{
 const {window}=parseHTML("<html><body><div id='root'></div></body></html>");
 Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,React,IS_REACT_ACT_ENVIRONMENT:true});
 window.HTMLElement.prototype.getBoundingClientRect=()=>({left:20,top:20,bottom:40,right:200,height:20,width:180,x:20,y:20,toJSON:()=>({})});
 const methods=["getZhifaStatus","getZhifaWorkspaceState","publishZhifaRecord"] as const;
 const originals=Object.fromEntries(methods.map(name=>[name,workbenchApi[name]]));
 const status:ZhifaIntegrationStatus={capabilities:{sourceScan:true,remoteAccounts:true,remoteRecords:true,import:true,publisherControl:true,musicValidation:true,schedulerPlatforms:["xiaohongshu"]},configured:{feishu:true,yixiaoer:true},scheduler:{running:false,activePlatforms:[],nextCheck:null,scheduledCount:0,schedule:{},recentLogs:[],currentProgress:null},imports:[]};
 workbenchApi.getZhifaStatus=async()=>status;
 workbenchApi.getZhifaWorkspaceState=async()=>({revision:1,state:createZhifaWorkspace()});
 const calls:{recordId?:string;recovery?:unknown}[]=[];
 workbenchApi.publishZhifaRecord=async(_project,recordId,recovery)=>{
  calls.push({recordId,recovery});
  return {...status.scheduler,recoveryRequired:calls.length===1?[{recordId:"unknown-record",title:"待核验笔记",account:"测试账号",reason:"读取超时",token:"12345678-1234-1234-1234-123456789abc",canConfirmUnpublished:true,candidates:[]}]:[]};
 };
 function Harness(){const workspace=useZhifaWorkspaceState("p1");const remote=useZhifaRemoteWorkspace({projectId:"p1",tab:"overview",workspace,onOpenSettings(){},onSelectRemote(){}});return <>{remote.controls}{remote.feedback}</>}
 const root=createRoot(document.getElementById("root")!);
 const button=(label:string)=>{const b=[...document.querySelectorAll("button")].find(b=>b.textContent===label);assert.ok(b,label);return b as HTMLButtonElement};
 try{
  await act(async()=>root.render(<Harness/>));
  await act(async()=>button("立即补发").click());assert.equal(calls.length,0);
  await act(async()=>button("取消").click());assert.equal(calls.length,0);
  await act(async()=>button("立即补发").click());
  await act(async()=>(document.querySelector('[role="dialog"] .workbench-modal__actions button:last-child') as HTMLButtonElement).click());
  assert.equal(calls.length,1);assert.match(document.body.textContent!,/补发核验/);
  assert.equal([...document.querySelectorAll("button")].filter(b=>b.textContent==="立即补发").length,1);
  await act(async()=>button("确认未发布并重发").click());
  assert.equal(calls[1].recordId,"unknown-record");assert.deepEqual(calls[1].recovery,{token:"12345678-1234-1234-1234-123456789abc",confirmUnpublished:true});
  assert.doesNotMatch(document.body.textContent!,/补发核验/);
 }finally{await act(async()=>root.unmount());for(const name of methods)Object.assign(workbenchApi,{[name]:originals[name]});}
});

test("单条发布确认携带飞书记录平台，回显原任务状态与排队数量", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "listZhifaRecords", "publishZhifaRecord"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  const status: ZhifaIntegrationStatus = {
    capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: true, musicValidation: true, schedulerPlatforms: ["xiaohongshu", "douyin"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: { running: true, activePlatforms: ["xiaohongshu", "douyin"], nextCheck: null, scheduledCount: 2, schedule: {}, recentLogs: [], currentProgress: null },
    imports: [],
  };
  workbenchApi.getZhifaStatus = async () => status;
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 1, state: createZhifaWorkspace() });
  workbenchApi.listZhifaRecords = async () => ({
    records: [{ recordId: "same-record", platform: "抖音", title: "抖音原记录", description: "", tags: [], contentType: "图文", attachments: [], xiaohongshuAccount: "小红书账号", douyinAccount: "抖音账号", xiaohongshuStatus: "已发布", douyinStatus: "待发布", publishTime: null, published: false, note: "", topic: "" }],
    nextCursor: null,
    hasMore: false,
  });
  const calls: unknown[][] = [];
  workbenchApi.publishZhifaRecord = async (...args) => {
    calls.push(args);
    return { ...status.scheduler, scheduledCount: 1, currentProgress: { stage: "review", detail: "请核对原发布回执", platform: "douyin", recordId: "same-record" } };
  };
  function Harness() {
    const workspace = useZhifaWorkspaceState("p1");
    const remote = useZhifaRemoteWorkspace({ projectId: "p1", tab: "publish", workspace, onOpenSettings() {}, onSelectRemote() {} });
    return <>{remote.controls}{remote.recordsMain}{remote.recordsPreview}{remote.feedback}</>;
  }
  const root = createRoot(document.getElementById("root")!);
  const click = (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    button.click();
  };
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => click(".zf-nav-list button"));
    await act(async () => click(".zf-preview-block button"));
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /即将发布抖音笔记/);
    assert.deepEqual(calls, []);
    await act(async () => click('[role="dialog"] .workbench-modal__actions button:last-child'));
    assert.deepEqual(calls, [["p1", "same-record", undefined, "douyin"]]);
    assert.match(document.querySelector(".zf-toolbar-status")!.textContent!, /自动发布 运行中.*待发布 1/);
    assert.match(document.querySelector(".zf-feedback")!.textContent!, /请核对原发布回执/);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
