import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { ProjectBackupService } from "./project-backup-service.js";
import type { ShellInvocation } from "./system-shell.js";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"project-backup-fixture-"));
  const source=path.join(root,"source"), destination=path.join(root,"restore"), app=path.join(root,"app");
  await fs.mkdir(source);await fs.mkdir(destination);await fs.writeFile(path.join(source,"notes.md"),"可恢复的真实文件\n");
  let head="1".repeat(40),push=true,unknown=false,truncated=false;const calls: {method:string;endpoint:string;body:any}[]=[];
  const metadata:Record<string,unknown>={id:1,visibility:"private",default_branch:"main"};
  const blobs=new Map<string,Buffer>();let tree: any[]=[];let registered="";let createdCommitTree="";
  const execute=async(input:ShellInvocation)=>{
    assert.equal(input.executable,"gh");assert.equal(input.cmd,"");assert.equal(input.env?.GH_DEBUG,"");
    const args=input.args!,method=args[args.indexOf("--method")+1]!,endpoint=args[args.indexOf("--method")+2]!;
    const body=args.includes("--input")?JSON.parse(await fs.readFile(args[args.indexOf("--input")+1]!,"utf8")):undefined;
    calls.push({method,endpoint,body});let result:any;
    if(endpoint==="repos/person/project")result={full_name:"person/project",html_url:"https://github.com/person/project",permissions:{push},...metadata};
    else if(endpoint.includes("/git/ref/heads/"))result={object:{sha:head}};
    else if(method==="POST"&&endpoint.endsWith("/git/blobs")){const bytes=Buffer.from(body.content,"base64"),id=createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");blobs.set(id,bytes);result={sha:id};}
    else if(method==="GET"&&endpoint.includes("/git/blobs/")){const bytes=blobs.get(endpoint.split("/").pop()!)!;result={encoding:"base64",size:bytes.length,content:bytes.toString("base64")};}
    else if(method==="GET"&&endpoint.includes("/git/commits/"))result=endpoint.endsWith("/"+"4".repeat(40))?{sha:"4".repeat(40),tree:{sha:createdCommitTree}}:{tree:{sha:"2".repeat(40)}};
    else if(method==="GET"&&endpoint.includes("/git/trees/"))result={tree,truncated};
    else if(method==="POST"&&endpoint.endsWith("/git/trees")){tree=[...tree,...body.tree];result={sha:"3".repeat(40)};}
    else if(method==="POST"&&endpoint.endsWith("/git/commits")){assert.deepEqual(body.parents,["1".repeat(40)]);createdCommitTree=body.tree;result={sha:"4".repeat(40)};}
    else if(method==="PATCH"){assert.equal(body.force,false);head=body.sha;if(unknown)throw new Error("connection lost after accepted");result={object:{sha:head}};}
    else throw new Error(`Unexpected ${method} ${endpoint}`);
    return {status:0,stdout:JSON.stringify(result),stderr:""};
  };
  const repository={getMappings:async()=>({localProjects:[{id:"content:fixture",name:"测试项目",path:source,kind:"content" as const}],mappings:[{localProjectId:"content:fixture",repositoryId:1,fullName:"person/project",url:"https://github.com/person/project",updatedAt:new Date().toISOString()}]})};
  const options={repositories:repository,execute,executable:"gh",restoreRoot:async()=>destination,registerRestored:async(directory:{cwd:string})=>{registered=directory.cwd;}};
  const service=new ProjectBackupService(app,options);
  const finish=async()=>{await service.dispose();return (await service.receipts())[0]!;};
  return {root,source,destination,app,calls,tree:()=>tree,blobs,options,service,finish,registered:()=>registered,setMetadata:(value:Record<string,unknown>)=>Object.assign(metadata,value),setPush:(v:boolean)=>{push=v;},setUnknown:()=>{unknown=true;},setHead:()=>{head="9".repeat(40);},setTruncated:()=>{truncated=true;},seedKnown:async()=>{const bytes=await fs.readFile(path.join(source,"notes.md"));const id=createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");blobs.set(id,bytes);tree.push({path:"existing-notes.md",type:"blob",mode:"100644",sha:id});}};
}
test("preview is read-only, manifest explicit, confirmation and isolated restore round trip",async()=>{
  const f=await fixture();await fs.writeFile(path.join(f.source,".env"),"ignored");
  const p=await f.service.preview("content:fixture");assert.equal(p.files.length,1);assert.deepEqual(p.excluded,[".env"]);assert.equal(p.files[0]?.bytes,Buffer.byteLength("可恢复的真实文件\n"));assert(f.calls.every(c=>c.method==="GET"));
  await assert.rejects(f.service.confirm(p.id,"confirmed:true"));
  await f.service.confirm(p.id,`${p.repository}:${p.digest}`);const r=await f.finish();assert.equal(r.state,"complete");assert(r.commit);assert(f.calls.some(c=>c.method==="PATCH"));
  const reopened=new ProjectBackupService(f.app,f.options);
  const list=await reopened.snapshots("content:fixture");assert.equal(list.snapshots.length,1);
  const restored=await reopened.restore("content:fixture",list.snapshots[0]!.commit,list.snapshots[0]!.prefix);await reopened.dispose();assert.equal((await reopened.receipts()).find(r=>r.id===restored.id)?.state,"restored");assert.equal(await fs.readFile(path.join(f.registered(),"notes.md"),"utf8"),"可恢复的真实文件\n");assert(f.registered().startsWith((await fs.realpath(f.destination))+path.sep));assert.notEqual(f.registered(),f.source);
  assert.equal(await fs.readFile(path.join(f.source,"notes.md"),"utf8"),"可恢复的真实文件\n");await reopened.dispose();
});
test("permission, secrets, source changes and remote changes reject before write",async()=>{
  const f=await fixture();f.setPush(false);await assert.rejects(f.service.preview("content:fixture"));assert(f.calls.every(c=>c.method==="GET"));f.setPush(true);
  await fs.writeFile(path.join(f.source,"private.txt"),["Bearer", "abcdefghijklmnopqrstuvwxyz"].join(" "));await fs.writeFile(path.join(f.source,"run.sh"),"echo yes");
  const blocked=await f.service.preview("content:fixture");assert.deepEqual(blocked.blocked,["private.txt"]);await assert.rejects(f.service.confirm(blocked.id,`${blocked.repository}:${blocked.digest}`));
  await fs.writeFile(path.join(f.source,"private.txt"),"safe");await fs.rename(path.join(f.source,"run.sh"),path.join(f.source,"run.txt"));
  const p=await f.service.preview("content:fixture");f.setHead();await assert.rejects(f.service.confirm(p.id,`${p.repository}:${p.digest}`));await f.service.dispose();assert(f.calls.every(c=>c.method==="GET"));
});
test("unknown ref result only reconciles exact commit, never pushes again",async()=>{
  const f=await fixture();f.setUnknown();const p=await f.service.preview("content:fixture");await f.service.confirm(p.id,`${p.repository}:${p.digest}`);const r=await f.finish();assert.equal(r.state,"unknown");
  const reopened=new ProjectBackupService(f.app,f.options);const before=f.calls.filter(c=>c.method!=="GET").length;assert.equal((await reopened.reconcile(r.id)).state,"complete");assert.equal(f.calls.filter(c=>c.method!=="GET").length,before);await reopened.dispose();
});
test("restore rejects traversal or linked/executable tree objects and preserves partial receipt",async()=>{
  const f=await fixture();const p=await f.service.preview("content:fixture");await f.service.confirm(p.id,`${p.repository}:${p.digest}`);await f.finish();
  const reopened=new ProjectBackupService(f.app,f.options),list=await reopened.snapshots("content:fixture"),snapshot=list.snapshots[0]!;
  const file=f.tree().find(e=>e.path.includes("/files/"));file.mode="120000";
  const r=await reopened.restore("content:fixture",snapshot.commit,snapshot.prefix);await reopened.dispose();assert.equal((await reopened.receipts()).find(v=>v.id===r.id)?.state,"partial");assert.equal(f.registered(),"");assert.deepEqual(await fs.readdir(f.destination),[]);
  await assert.rejects(reopened.restore("content:fixture",snapshot.commit,"../../escape"));await reopened.dispose();
});
test("connected knowledge root is rejected",async()=>{const f=await fixture();await f.service.dispose();const s=new ProjectBackupService(f.app,{...f.options,protectedRoots:async()=>[f.source]});await assert.rejects(s.preview("content:fixture"));assert.equal(f.calls.length,0);await s.dispose();});


test("known Git blob is reused, gitignore is explicit and unknown grammar blocks",async()=>{
  const f=await fixture();await f.seedKnown();await fs.mkdir(path.join(f.source,"dist"));await fs.writeFile(path.join(f.source,"dist","generated.txt"),"generated");await fs.writeFile(path.join(f.source,".gitignore"),"dist/\n*.log\n!keep.log\n");await fs.writeFile(path.join(f.source,"drop.log"),"drop");await fs.writeFile(path.join(f.source,"keep.log"),"keep");
  await fs.writeFile(path.join(f.source,"copy.md"),"可恢复的真实文件\n");
  const p=await f.service.preview("content:fixture");assert.equal(p.requestEstimate.reusedBlobs,2);assert(p.excluded.some(n=>n.startsWith("dist")));assert(p.excluded.some(n=>n.startsWith("drop.log")));assert(p.files.some(f=>f.path==="keep.log"));
  await f.service.confirm(p.id,`${p.repository}:${p.digest}`);assert.equal((await f.finish()).state,"complete");assert.equal(f.calls.filter(c=>c.method==="POST"&&c.endpoint.endsWith("/git/blobs")).length,p.requestEstimate.newBlobs+1);assert(f.tree().some(e=>e.path==="existing-notes.md"));
  const next=new ProjectBackupService(f.app,f.options);const selected=(await next.snapshots("content:fixture")).snapshots[0]!;const restored=await next.restore("content:fixture",selected.commit,selected.prefix);await next.dispose();assert.equal((await next.receipts()).find(r=>r.id===restored.id)?.state,"restored");assert.equal(await fs.readFile(path.join(f.registered(),"notes.md"),"utf8"),"可恢复的真实文件\n");await fs.writeFile(path.join(f.source,".gitignore"),"[ab].txt\n");const blocked=await next.preview("content:fixture");assert(blocked.blocked.some(n=>n.includes("规则语法暂不支持")));await assert.rejects(next.confirm(blocked.id,`${blocked.repository}:${blocked.digest}`));await next.dispose();
});
test("budget overflow keeps full safe manifest and truncated remote tree fails closed",async()=>{
  const f=await fixture();const large=path.join(f.source,"large.bin");await fs.writeFile(large,"");await fs.truncate(large,50*1024*1024+1);await fs.writeFile(path.join(f.source,"z-last.md"),"last");
  const p=await f.service.preview("content:fixture");assert.equal(p.files.length,3);assert.equal(p.files.find(f=>f.path==="large.bin")?.bytes,50*1024*1024+1);assert(p.files.some(f=>f.path==="z-last.md"));assert(p.blocked.some(n=>n.includes("单文件 50 MB")));assert.equal(p.budget.maxFiles,5000);assert.equal(p.budget.maxTotalBytes,512*1024*1024);await assert.rejects(f.service.confirm(p.id,`${p.repository}:${p.digest}`));assert(f.calls.every(c=>c.method==="GET"));
  f.setTruncated();await assert.rejects(f.service.preview("content:fixture"),/未完整读取/);await f.service.dispose();
});

test("source change invalidates the exact approved file set before remote writes",async()=>{const f=await fixture();const p=await f.service.preview("content:fixture");await fs.writeFile(path.join(f.source,"notes.md"),"changed after preview");await f.service.confirm(p.id,`${p.repository}:${p.digest}`);assert.equal((await f.finish()).state,"failed");assert(f.calls.every(c=>c.method==="GET"));});

test("quoted JSON credentials block the whole file set before any remote object write",async()=>{const f=await fixture();await fs.writeFile(path.join(f.source,"account.json"),JSON.stringify({access_token:"abcdefghijklmnopqrstuvwx"}));const p=await f.service.preview("content:fixture");assert(p.blocked.includes("account.json"));await assert.rejects(f.service.confirm(p.id,`${p.repository}:${p.digest}`));assert(f.calls.every(c=>c.method==="GET"));await f.service.dispose();});


test("private to public with unchanged HEAD rejects before any remote write; metadata and linked ID are required",async()=>{
  const f=await fixture(),p=await f.service.preview("content:fixture");
  assert.equal(p.repositoryId,1);assert.equal(p.visibility,"private");assert.equal(p.branch,"main");
  f.setMetadata({visibility:"public"});await assert.rejects(f.service.confirm(p.id,`${p.repository}:${p.digest}`),/可见范围/);
  assert(f.calls.every(c=>c.method==="GET"));assert.equal((await f.service.receipts()).length,0);
  for(const metadata of [{id:undefined,visibility:"private"},{id:2,visibility:"private"},{id:1,visibility:undefined},{id:1,visibility:"unknown"}]){
    f.setMetadata(metadata);await assert.rejects(f.service.preview("content:fixture"),/身份或写入权限/);
  }
  f.setMetadata({id:1,visibility:"private"});const renewed=await f.service.preview("content:fixture");
  f.setMetadata({default_branch:"other"});await assert.rejects(f.service.confirm(renewed.id,`${renewed.repository}:${renewed.digest}`),/分支/);
  assert(f.calls.every(c=>c.method==="GET"));assert(!f.calls.some(c=>c.endpoint.endsWith("/ref/heads/other")));await f.service.dispose();
});


test("backup read budget is constant and final visibility drift keeps objects unpublished",async()=>{
  const f=await fixture();await f.seedKnown();const p=await f.service.preview("content:fixture"),start=f.calls.length;
  assert.equal(p.requestEstimate.readbacks,13);await f.service.confirm(p.id,`${p.repository}:${p.digest}`);const receipt=await f.finish();assert.equal(receipt.state,"complete");
  const reads=f.calls.slice(start).filter(c=>c.method==="GET");assert.equal(reads.length,p.requestEstimate.readbacks);assert.equal(reads.filter(c=>c.endpoint.includes("/git/blobs/")).length,1);assert.match(receipt.message,/远端对象和清单已核对/);
  const reopened=new ProjectBackupService(f.app,f.options),before=f.calls.length;await reopened.reconcile(receipt.id);assert(f.calls.slice(before).every(c=>c.method==="GET"));assert.equal(f.calls.slice(before).filter(c=>c.endpoint.includes("/git/blobs/")).length,1);await reopened.dispose();
  const g=await fixture(),original=g.options.execute;g.options.execute=async input=>{const result=await original(input);const args=input.args!;if(args[args.indexOf("--method")+1]==="POST"&&args[args.indexOf("--method")+2]!.endsWith("/git/commits"))g.setMetadata({visibility:"public"});return result;};
  const approved=await g.service.preview("content:fixture");await g.service.confirm(approved.id,`${approved.repository}:${approved.digest}`);const unknown=await g.finish();assert.equal(unknown.state,"unknown");assert(unknown.commit);assert(unknown.tree);assert(g.calls.some(c=>c.method==="POST"&&c.endpoint.endsWith("/git/blobs")));assert(!g.calls.some(c=>c.method==="PATCH"));
});


test("executable shebang shell and Python source round trip as inert data without changing source permissions",async()=>{
  const f=await fixture();const scripts=[{name:"entry.sh",data:"#!/bin/sh\nprintf 'source data\\n'\n"},{name:"entry.py",data:"#!/usr/bin/env python3\nprint('source data')\n"}];
  const before=new Map<string,number>();
  for(const script of scripts){const name=path.join(f.source,script.name);await fs.writeFile(name,script.data,{mode:0o755});await fs.chmod(name,0o755);before.set(script.name,(await fs.stat(name)).mode&0o777);}
  const p=await f.service.preview("content:fixture");assert.deepEqual(p.blocked,[]);for(const script of scripts)assert(p.files.some(file=>file.path===script.name));
  await f.service.confirm(p.id,`${p.repository}:${p.digest}`);assert.equal((await f.finish()).state,"complete");
  const reopened=new ProjectBackupService(f.app,f.options),snapshot=(await reopened.snapshots("content:fixture")).snapshots[0]!;
  const restored=await reopened.restore("content:fixture",snapshot.commit,snapshot.prefix);await reopened.dispose();assert.equal((await reopened.receipts()).find(r=>r.id===restored.id)?.state,"restored");
  for(const script of scripts){const source=path.join(f.source,script.name),target=path.join(f.registered(),script.name);assert.equal(await fs.readFile(target,"utf8"),script.data);assert.equal((await fs.stat(target)).mode&0o111,0);assert.equal(await fs.readFile(source,"utf8"),script.data);assert.equal((await fs.stat(source)).mode&0o777,before.get(script.name));}
});
