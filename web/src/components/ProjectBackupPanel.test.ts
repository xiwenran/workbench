import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { projectBackupApi, type ProjectBackupPreview } from "../lib/github-api.js";
import { ProjectBackupPanel } from "./ProjectBackupPanel.js";

test("本人先预览全文件集，敏感阻断不能上传，重开读取真实回执",async()=>{
  const original={...projectBackupApi};let uploads=0;
  const preview:ProjectBackupPreview={id:"run",repositoryId:1,visibility:"private",projectId:"fixture",projectName:"项目",repository:"owner/repo",head:"a",branch:"main",prefix:"snapshot",digest:"hash",files:[{path:"notes.md",bytes:4,sha256:"a".repeat(64)}],totalBytes:4,excluded:[".env"],blocked:["password.txt"],requestEstimate:{newBlobs:1,reusedBlobs:0,writes:5,readbacks:2},budget:{maxFiles:5000,maxTotalBytes:512*1024*1024,maxFileBytes:50*1024*1024}};
  projectBackupApi.receipts=async()=>[{id:"old",repository:"owner/repo",prefix:"previous",state:"partial",message:"上次恢复未完成"}];
  projectBackupApi.preview=async()=>preview;projectBackupApi.confirm=async()=>{uploads++;return{id:"run",repository:"owner/repo",prefix:"snapshot",state:"uploading",message:"进行中"};};
  const {window}=parseHTML("<html><body></body></html>");
  Object.defineProperty(window,"innerWidth",{value:1024,configurable:true});Object.defineProperty(window,"innerHeight",{value:768,configurable:true});
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  globalThis.window=window as typeof globalThis.window;globalThis.document=window.document;globalThis.HTMLElement=window.HTMLElement;globalThis.Node=window.Node;globalThis.Event=window.Event;globalThis.React=React;
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});Object.defineProperty(globalThis,"IS_REACT_ACT_ENVIRONMENT",{configurable:true,value:true});
  const {createRoot}=await import("react-dom/client");const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  const button=(label:string)=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent===label)!;
  try{
    await act(async()=>root.render(React.createElement(ProjectBackupPanel,{data:{localProjects:[{id:"fixture",name:"项目",path:"/source",kind:"content"}],mappings:[{localProjectId:"fixture",repositoryId:1,fullName:"owner/repo",url:"https://github.com/owner/repo",updatedAt:"2026-10-25"}]}})));
    assert.match(host.textContent!,/上次恢复未完成/);assert.equal(button("预览备份文件").disabled,true);
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="备份项目"]')!.click());
    await act(async()=>document.querySelector<HTMLButtonElement>('[role="option"][data-value="fixture"]')!.click());
    await act(async()=>button("预览备份文件").click());
    assert.match(host.textContent!,/notes.md/);assert.match(host.textContent!,/SHA-256/);assert.match(host.textContent!,/password.txt/);assert.equal(button("确认上传至私有仓库 owner/repo").disabled,true);assert.equal(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled,true);assert.equal(uploads,0);
  }finally{await act(async()=>root.unmount());Object.assign(projectBackupApi,original);}
});
