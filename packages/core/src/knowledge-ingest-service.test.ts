import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeSaveService } from "./knowledge-save-service.js";
import { KnowledgeIngestService, parseKnowledgeInbox } from "./knowledge-ingest-service.js";
import { readProjectKnowledgeIngest, writeProjectKnowledgeIngest, saveProjectTextContent, listProjectContents } from "./project-content-store.js";
import type { KnowledgeIngestProvider, KnowledgeIngestRun, KnowledgeIngestSuggestion } from "./knowledge-ingest-types.js";
import type { CodexThread, ConversationLink } from "./conversation-types.js";

const sha=(text:string|Buffer)=>createHash("sha256").update(text).digest("hex");
async function fixture() {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tuyan-ingest-core-"))); const root=path.join(base,"vault");const project=path.join(base,"project");
  await fs.mkdir(path.join(root,"项目","样本"),{recursive:true});await fs.mkdir(path.join(root,"收件箱"));await fs.mkdir(project);
  await fs.writeFile(path.join(root,"收件箱/2026-10-09.md"),"- [x] 新建\nhttps://example.test/new\n- [x] 追加\n补充案例\n- [x] 关联\n两个已有页面关联\n- [x] 舍弃\n当下提醒\n- [x] 重复\nhttps://example.test/existing\n- [ ] 不选\nUNSELECTED_PRIVATE_MARKER\n");
  for(const [name,text]of Object.entries({"已有.md":"# 已有\nhttps://example.test/existing\n","另一页.md":"# 另一页\n","MOC.md":"# 导航\n"})) await fs.writeFile(path.join(root,"项目/样本",name),text);
  const library=new KnowledgeLibrary(path.join(base,"app"));await library.register({root,allowedDirectories:["收件箱","项目/样本"],readonly:true,enabled:true});
  const resolve=async()=>({path:project}); const saver=new KnowledgeSaveService(library,resolve);
  let text=""; const provider:KnowledgeIngestProvider={startPreparation:async()=>({thread:{id:"native-thread",cwd:project} as CodexThread,link:{threadId:"native-thread",cwd:project,createdAt:"2026-10-09"} as ConversationLink}),readFinalMessage:async()=>({threadId:"native-thread",turnId:"native-turn",itemId:"native-final",text})};
  const service=new KnowledgeIngestService(library,saver,resolve,provider);
  const run=await service.snapshot({projectId:"fixture",inboxPath:"收件箱/2026-10-09.md",referencePaths:["项目/样本/已有.md","项目/样本/另一页.md","项目/样本/MOC.md"]});
  await service.start({projectId:"fixture",runId:run.id,cwd:project});
  const plan=(mutate?:(values:KnowledgeIngestSuggestion[])=>void)=>{const decisions:KnowledgeIngestSuggestion[]=run.entries.map((e,n)=>({entryId:e.id,decision:(["create","append","link_only","discard","create"] as const)[n]!,targetPath:n===3?"":n===0?"项目/样本/新页.md":n===4?"项目/样本/重复.md":"项目/样本/已有.md",newContent:n===0?"# 新页\nhttps://example.test/new":n===1?"补充真实案例":n===4?"# 重复\nhttps://example.test/existing":"",linkToPath:n===2?"项目/样本/另一页.md":"",mocPath:n===0?"项目/样本/MOC.md":null,reason:"公开的简短分类说明"}));mutate?.(decisions);text=JSON.stringify({runId:run.id,inboxSha256:run.inboxSha256,decisions});};
  const review=async()=>{plan();return service.review({projectId:"fixture",runId:run.id,threadId:"native-thread"});};
  const entry=(n:number)=>({projectId:"fixture",runId:run.id,entryId:run.entries[n]!.id});
  const confirm=async(n:number)=>{const p=await service.preview(entry(n));const result=await service.confirm({...entry(n),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true});return{p,result};};
  return{base,root,project,library,saver,service,provider,run,plan,review,entry,confirm,setText:(value:string)=>{text=value;}};
}

test("勾选解析忽略代码围栏和引用示例、重复标题以字节身份区分",()=>{
 const raw=Buffer.from("```md\n- [x] 示例\n```\n> - [x] 引用\n- [x] 同题\nA\n## 内部标题\n- [ ] 不选\nSECRET\n- [X] 同题\nB\n");const entries=parseKnowledgeInbox(raw,sha(raw));assert.equal(entries.length,2);assert.notEqual(entries[0]!.id,entries[1]!.id);assert.ok(entries[0]!.body.includes("## 内部标题"));assert.ok(!JSON.stringify(entries).includes("SECRET"));
 assert.throws(()=>parseKnowledgeInbox(Buffer.from("- [z] 畸形\n"),"s"),/格式不支持/);assert.throws(()=>parseKnowledgeInbox(Buffer.from("```\n- [x] 示例\n"),"s"),/未闭合/);
});
test("收件箱标记独立确认，原文和备份完整、只标成功条目、重开不重复写入", async () => {
  const f = await fixture(); await f.review(); const input = { projectId: "fixture", runId: f.run.id };
  await assert.rejects(f.service.previewInbox(input), /已结束/);
  for (let n = 0; n < 5; n++) await f.confirm(n);
  const file = path.join(f.root, "收件箱/2026-10-09.md"); const original = await fs.readFile(file, "utf8");
  const preview = await f.service.previewInbox(input); assert.equal(await fs.readFile(file, "utf8"), original);
  assert.equal(preview.addedMarkers.length, 3);
  await assert.rejects(f.service.confirmInbox({ ...input, previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: false }), /明确确认/);
  const result = await f.service.confirmInbox({ ...input, previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
  assert.equal(result.inboxMark?.state, "saved"); assert.equal(await fs.readFile(file, "utf8"), preview.content);
  assert.equal(await fs.readFile(preview.backupPath, "utf8"), original);
  assert.equal(preview.content.split(/✅ 已 ingest → \[\[[^\]\n]+\]\]\n/).join(""), original);
  const remaining = parseKnowledgeInbox(Buffer.from(preview.content), sha(preview.content)); assert.deepEqual(remaining.map(entry => entry.title), ["舍弃", "重复"]);
  await assert.rejects(f.service.confirmInbox({ ...input, previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true }), /不存在/);
  const reopened = new KnowledgeIngestService(f.library, f.saver, async () => ({ path: f.project }), f.provider);
  assert.equal((await reopened.get(input)).inboxMark?.state, "saved"); await assert.rejects(reopened.previewInbox(input), /尚未回写/);
});
test("预览后收件箱或已保存页变化拒绝回写，失败条目及围栏内标记不伪装完成", async () => {
  const f = await fixture(); await f.review(); for (let n = 0; n < 5; n++) await f.confirm(n);
  const input = { projectId: "fixture", runId: f.run.id }; const preview = await f.service.previewInbox(input);
  const file = path.join(f.root, "收件箱/2026-10-09.md"); await fs.appendFile(file, "用户新增\n");
  await assert.rejects(f.service.confirmInbox({ ...input, previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true }), /来源已变化/);
  assert.ok((await fs.readFile(file, "utf8")).endsWith("用户新增\n")); await assert.rejects(fs.stat(preview.backupPath));
  const g = await fixture(); await g.review(); for (let n = 0; n < 5; n++) await g.confirm(n);
  await fs.appendFile(path.join(g.root, "项目/样本/新页.md"), "外部变更\n");
  await assert.rejects(g.service.previewInbox({ projectId: "fixture", runId: g.run.id }), /知识页变化/);
  const raw = Buffer.from("- [x] 示例\n```\n✅ 已 ingest → [[页]]\n```\n"); assert.equal(parseKnowledgeInbox(raw, sha(raw)).length, 1);
});
test("仅勾选来源及显式参考送入context，收件箱不能作为参考",async()=>{const f=await fixture();const c=await f.service.context({projectId:"fixture",runId:f.run.id});assert.equal(c.entries.length,5);assert.ok(!JSON.stringify(c).includes("UNSELECTED_PRIVATE_MARKER"));await assert.rejects(f.service.snapshot({projectId:"fixture",inboxPath:f.run.inboxPath,referencePaths:[f.run.inboxPath]}),/不能作为参考/);});
test("四类确认、精确URL去重、独立MOC及重开结果；源哈希不变",async()=>{
 const f=await fixture();const source=await fs.readFile(path.join(f.root,f.run.inboxPath));await f.review();const created=await f.confirm(0);assert.equal(created.result.outcomes[f.run.entries[0]!.id]!.state,"saved");assert.match(await fs.readFile(path.join(f.root,"项目/样本/新页.md"),"utf8"),/来源: \[收件箱\/2026-10-09.md#新建\]/);
 await f.confirm(1);await f.confirm(2);assert.match(await fs.readFile(path.join(f.root,"项目/样本/已有.md"),"utf8"),/\[\[项目\/样本\/另一页\]\]/);await f.confirm(3);const dup=await f.confirm(4);assert.equal(dup.p.status,"already_present");assert.equal(dup.result.state,"completed");await assert.rejects(fs.stat(path.join(f.root,"项目/样本/重复.md")));
 const p=await f.service.previewMoc(f.entry(0));await f.service.confirmMoc({...f.entry(0),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true});assert.match(await fs.readFile(path.join(f.root,"项目/样本/MOC.md"),"utf8"),/\[\[项目\/样本\/新页\]\]/);
 const reopened=new KnowledgeIngestService(f.library,f.saver,async()=>({path:f.project}),f.provider);const runs=await reopened.list({projectId:"fixture"});assert.equal(runs.length,1);assert.equal(runs[0]!.outcomes[f.run.entries[0]!.id]!.moc!.state,"saved");assert.equal(sha(await fs.readFile(path.join(f.root,f.run.inboxPath))),sha(source));
});
test("模型计划未知字段、重复条目、非法四类正文及客户端正文拒绝",async()=>{const f=await fixture();f.plan(d=>{d[1]!.entryId=d[0]!.entryId;});await assert.rejects(f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"}),/条目/);f.plan(d=>{d[2]!.newContent="伪造link正文";});await assert.rejects(f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"}),/字段/);f.setText('{"runId":"bad","inboxSha256":"bad","decisions":[],"toolOutput":true}');await assert.rejects(f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"}),/字段/);await assert.rejects(f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread",text:"客户端计划"}),/字段/);});
test("源变更阻断确认，保留此前真实成功及部分完成",async()=>{const f=await fixture();await f.review();await f.confirm(0);const p=await f.service.preview(f.entry(1));await fs.appendFile(path.join(f.root,f.run.inboxPath),"\n外部修改\n");await assert.rejects(f.service.confirm({...f.entry(1),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true}),/来源已变化/);const run=await f.service.get({projectId:"fixture",runId:f.run.id});assert.equal(run.outcomes[f.run.entries[0]!.id]!.state,"saved");assert.ok(!(await fs.readFile(path.join(f.root,"项目/样本/已有.md"),"utf8")).includes("补充真实案例"));});
test("连接变化及参考外部编辑拒绝旧计划；取消不删已成功知识页",async()=>{const f=await fixture();await f.review();await f.confirm(0);await f.service.cancel({projectId:"fixture",runId:f.run.id});await assert.rejects(f.service.preview(f.entry(1)),/不可继续/);assert.ok(await fs.stat(path.join(f.root,"项目/样本/新页.md")));const g=await fixture();await g.review();await fs.appendFile(path.join(g.root,"项目/样本/已有.md"),"外部变化");await assert.rejects(g.service.preview(g.entry(1)),/参考页已变化/);const h=await fixture();await h.library.remove();await assert.rejects(h.service.context({projectId:"fixture",runId:h.run.id}),/连接已切换/);});
test("重启遗留saving标未核实不重试，普通正文API不能植入业务状态",async()=>{const f=await fixture();await f.review();const record=await readProjectKnowledgeIngest(f.project,f.run.id);record.run.outcomes[f.run.entries[0]!.id]!.state="saving";await writeProjectKnowledgeIngest(f.project,f.run.id,record);const run=await f.service.get({projectId:"fixture",runId:f.run.id});assert.equal(run.outcomes[f.run.entries[0]!.id]!.state,"unverified");await assert.rejects(f.service.preview(f.entry(0)),/待核实/);await assert.rejects(saveProjectTextContent(f.project,{title:"伪造",text:"bad",knowledgeIngest:record} as never),/额外字段/);});
test("目标确认前替换失败不吞掉先前成功，重复确认不再写",async()=>{const f=await fixture();await f.review();const first=await f.confirm(0);await assert.rejects(f.service.confirm({...f.entry(0),previewId:first.p.previewId,expectedPreviewHash:first.p.previewHash,confirmed:true}),/已消费/);const p=await f.service.preview(f.entry(1));await fs.appendFile(path.join(f.root,"项目/样本/已有.md"),"\n外部修改");await assert.rejects(f.service.confirm({...f.entry(1),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true}));assert.equal((await f.service.get({projectId:"fixture",runId:f.run.id})).outcomes[f.run.entries[0]!.id]!.state,"saved");});
test("重复审阅原生final幂等，执行后新AI回复不能重置结果",async()=>{const f=await fixture();await f.review();const count=(await listProjectContents(f.project)).length;await f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"});assert.equal((await listProjectContents(f.project)).length,count);await f.confirm(0);const result=await f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"});assert.equal(result.outcomes[f.run.entries[0]!.id]!.state,"saved");f.plan(d=>{d[0]!.reason="修改后的另一个建议";});await assert.rejects(f.service.review({projectId:"fixture",runId:f.run.id,threadId:"native-thread"}),/不能覆盖/);assert.equal((await f.service.get({projectId:"fixture",runId:f.run.id})).outcomes[f.run.entries[0]!.id]!.state,"saved");});
test("源guard在写入器实际检查点触发，变化后拒绝目标写入",async()=>{const f=await fixture();await f.review();const p=await f.service.preview(f.entry(0));const original=(f.saver as unknown as {assertLocation: (...args:unknown[])=>Promise<void>}).assertLocation.bind(f.saver);let first=true;(f.saver as unknown as {assertLocation: (...args:unknown[])=>Promise<void>}).assertLocation=async(...args)=>{await original(...args);if(first){first=false;await fs.appendFile(path.join(f.root,f.run.inboxPath),"外部变化");}};await assert.rejects(f.service.confirm({...f.entry(0),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true}));const result=await f.service.get({projectId:"fixture",runId:f.run.id});assert.notEqual(result.outcomes[f.run.entries[0]!.id]!.state,"saved");assert.equal((await fs.readFile(path.join(f.root,"项目/样本/新页.md"))).length,0);});
test("link_only忽略围栏示例链接，真实既有正文链接才去重",async()=>{const f=await fixture();await fs.appendFile(path.join(f.root,"项目/样本/已有.md"),"\n```md\n[[项目/样本/另一页]]\n```\n");await assert.rejects(f.service.context({projectId:"fixture",runId:f.run.id}),/参考页已变化/);const g=await fixture();await g.review();const p=await g.service.preview(g.entry(2));assert.equal(p.status,"preview");await g.service.confirm({...g.entry(2),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true});assert.match(await fs.readFile(path.join(g.root,"项目/样本/已有.md"),"utf8"),/\[\[项目\/样本\/另一页\]\]/);});
test("沉淀entry和MOC预览不能走普通确认，错误owner也拒绝，专用确认留真实结果",async()=>{const f=await fixture();await f.review();const p=await f.service.preview(f.entry(0));const request={previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true};await assert.rejects(f.saver.confirm(request),/普通保存入口不可执行/);await assert.rejects(f.saver.confirmBound(request,{authority:{},runId:f.run.id,entryId:f.run.entries[0]!.id,action:"entry"}),/普通保存入口不可执行/);assert.equal((await f.service.get({projectId:"fixture",runId:f.run.id})).outcomes[f.run.entries[0]!.id]!.state,"previewed");await assert.rejects(fs.stat(path.join(f.root,"项目/样本/新页.md")));await f.service.confirm({...f.entry(0),...request});const m=await f.service.previewMoc(f.entry(0));const mr={previewId:m.previewId,expectedPreviewHash:m.previewHash,confirmed:true};await assert.rejects(f.saver.confirmMoc(mr),/普通保存入口不可执行/);assert.ok(!(await fs.readFile(path.join(f.root,"项目/样本/MOC.md"),"utf8")).includes("新页"));const run=await f.service.confirmMoc({...f.entry(0),...mr});assert.equal(run.outcomes[f.run.entries[0]!.id]!.moc!.state,"saved");});
test("MOC写入成功后结果首次持久化失败，补记unverified并保留实际目标和原条成功",async()=>{const f=await fixture();await f.review();await f.confirm(0);const p=await f.service.previewMoc(f.entry(0));const internal=f.service as unknown as {persist:(record:unknown)=>Promise<void>};const original=internal.persist.bind(f.service);let calls=0;internal.persist=async r=>{if(++calls===2)throw new Error("MOC metadata write failed once");await original(r);};await assert.rejects(f.service.confirmMoc({...f.entry(0),previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true}),/metadata write failed/);const run=await f.service.get({projectId:"fixture",runId:f.run.id});const o=run.outcomes[f.run.entries[0]!.id]!;assert.equal(o.state,"saved");assert.equal(o.moc!.state,"unverified");assert.equal(o.moc!.result!.path,"项目/样本/MOC.md");assert.match(await fs.readFile(path.join(f.root,"项目/样本/MOC.md"),"utf8"),/\[\[项目\/样本\/新页\]\]/);await assert.rejects(f.service.previewMoc(f.entry(0)),/没有可确认/);});
