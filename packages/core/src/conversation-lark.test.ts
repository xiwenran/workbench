import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {EventEmitter} from "node:events";
import {ConversationService} from "./conversation-service.js";
import type {CodexConversationClient} from "./codex-conversation-client.js";
import {execFile,execFileSync} from "node:child_process";
import {promisify} from "node:util";
import {LarkDocumentService} from "./lark-document-service.js";
import {createHash} from "node:crypto";

test("既有原生会话同轮协议完成后真实接飞书准备，无新增线程或热注册",async()=>{
  const cwd=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"lark-conversation-")));
  class Client extends EventEmitter {
    connectionNonce="fixture-nonce";calls:Array<{method:string;params:Record<string,unknown>}>=[];final=false;
    async request(method:string,params:Record<string,unknown>) {
      this.calls.push({method,params});
      if(method==="thread/start"||method==="thread/resume"||method==="thread/read")return {thread:{id:"existing",cwd,status:{type:"idle"},turns:this.final?[{id:"turn",status:"completed",items:[{id:"answer",type:"agentMessage",text:"正文<workbench-lark>private-nonce</workbench-lark>"}]}]:[]}};
      if(method==="thread/turns/list")return {data:this.final?[{id:"turn",status:"completed",items:[{id:"answer",type:"agentMessage",phase:"final_answer",text:"显示正文<workbench-lark>fixture</workbench-lark>"},{id:"own",type:"userMessage",content:[{type:"text",text:"本人正文"},{type:"text",text:"<workbench-lark-context>private-nonce</workbench-lark-context>"}]}]}]:[],nextCursor:null};
      if(method==="turn/start")return {turn:{id:"turn"}};
      throw new Error(`unexpected ${method}`);
    }
    dispose(){}
  }
  const client=new Client(),calls:unknown[]=[],events:Array<{method:string;params:Record<string,unknown>}>=[];const fullBody="完整原文".repeat(6000);
  const service=new ConversationService(path.join(cwd,"app"),client as unknown as CodexConversationClient,undefined,{larkDocuments:{
    suggestionContext:()=>"LARK_SAME_TURN_OPTIONAL_PROTOCOL",referenceContext:async()=>undefined,messages:async()=>[],respond:async()=>"fixture",
    completeSuggestion:async(scope,input,nonce,text,emit)=>{calls.push({scope,input,nonce,text});emit({kind:"source",message:"fixture source acquired",source:{kind:"feishu_document",originalUrl:"https://fixture.feishu.cn/docx/id",finalUrl:"https://fixture.feishu.cn/docx/id",documentId:"id",retrievedAt:"fixture",accountId:"account",title:"资料",body:fullBody,sha256:"fixture-sha",missingFields:[],trust:"external_reference"}});}
  }});
  service.onEvent("existing",event=>events.push(event));
  try{
    await service.start({cwd});
    const text="帮我读一下这篇飞书资料 https://fixture.feishu.cn/docx/document";
    await service.startTurn("existing",{text,composerSource:{text,userRanges:[{start:0,end:text.length}]}});
    assert.ok(JSON.stringify(client.calls.find(call=>call.method==="turn/start")?.params).includes("LARK_SAME_TURN_OPTIONAL_PROTOCOL"));
    client.final=true;
    client.emit("event",{method:"turn/completed",connectionNonce:"fixture-nonce",params:{threadId:"existing",turn:{id:"turn",status:"completed"}}});
    for(let i=0;i<100&&calls.length===0;i++)await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(calls.length,1);
    const acquired=events.find(event=>event.method === "conversation/larkDocument")?.params.message as {source?:{body:string}};assert.equal(acquired?.source?.body,fullBody);
    const history=JSON.stringify(await service.readPage("existing"));assert.ok(!history.includes("workbench-lark"));assert.ok(!history.includes("private-nonce"));assert.ok(history.includes("本人正文"));
    const detail=await service.readItemDetail("existing","turn","answer");assert.ok(!detail.text.includes("private-nonce"));
    assert.equal(client.calls.filter(call=>call.method==="thread/start").length,1);
    assert.ok(!client.calls.some(call=>/dynamic.*register/.test(call.method)));
  }finally{await service.dispose();}
});

test("既有聊天本轮固定只读桥实际运行并返回正文供同轮总结，不创建额外回合",{skip:process.platform === "win32" ? "此fixture使用本机Python可执行脚本，Windows真实CLI另验" : false},async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"lark-same-turn-"))),python=execFileSync("python3",["-I","-B","-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim();
  const cli=path.join(root,"fixture-cli.py"),account=path.join(root,"account.json"),body="同轮取得的真实fixture正文，随后才能总结。";
  await fs.writeFile(account,JSON.stringify({account:"fixture-account"}));
  await fs.writeFile(cli,`#!${python}\nimport json,sys,pathlib\nargs=sys.argv[1:]\naccount=json.loads(pathlib.Path(${JSON.stringify(account)}).read_text())["account"]\nif args[:2]==["contact","+get-user"]:\n print(json.dumps({"data":{"user":{"open_id":account}}}))\nelif args[:2]==["docs","+fetch"] and args[args.index("--doc")+1]=="current":\n print(json.dumps({"data":{"title":"资料","markdown":${JSON.stringify(body)},"has_more":False}},ensure_ascii=False))\nelse:\n sys.exit(98)\n`,{mode:0o700});
  const docs=new LarkDocumentService(path.join(root,"app"),{cliExecutable:cli,getTargets:async()=>({targets:[]}),documentCommand:async()=>JSON.stringify({data:{user:{open_id:"fixture-account"}}})},{python});
  let suppliedBody="",bridgeArgs:string[]=[];const invoke=promisify(execFile);
  class Client extends EventEmitter {
    connectionNonce="fixture-nonce";calls:string[]=[];
    async request(method:string,params:Record<string,unknown>){
      this.calls.push(method);
      if(["thread/start","thread/read","thread/resume"].includes(method))return {thread:{id:"existing",cwd:root,status:{type:"idle"},turns:[]}};
      if(method==="thread/turns/list")return {data:[],nextCursor:null};
      if(method==="turn/interrupt")return {};
      if(method==="turn/start"){
        const input=params.input as Array<{type:string;text?:string}>;
        const context=input.find(value=>value.text?.includes("本轮飞书固定只读入口"))?.text;
        assert.ok(context);const command=context.split("\n").slice(-1)[0]!.replace(/<\/workbench-lark-context>$/,"");
        bridgeArgs=[...command.matchAll(/'([^']*)'/g)].map(match=>match[1]!);assert.equal(bridgeArgs.length,7);
        const result=JSON.parse((await invoke(bridgeArgs[0]!,bridgeArgs.slice(1),{cwd:root})).stdout);
        assert.equal(result.writes,false);suppliedBody=result.sources[0].body;assert.equal(result.sources[0].sha256,createHash("sha256").update(body).digest("hex"));
        return {turn:{id:"same-turn"}};
      }
      throw new Error(`unexpected ${method}`);
    }
    dispose(){}
  }
  const client=new Client(),service=new ConversationService(path.join(root,"conversation"),client as unknown as CodexConversationClient,undefined,{larkDocuments:docs});
  try{
    await service.start({cwd:root});const text="读这篇飞书并总结：https://fixture.feishu.cn/docx/current";
    await service.startTurn("existing",{text,composerSource:{text,userRanges:[{start:0,end:text.length}]}});
    assert.equal(suppliedBody,body);assert.equal(client.calls.filter(value=>value==="turn/start").length,1);assert.equal(client.calls.filter(value=>value==="thread/start").length,1);
    await assert.rejects(invoke(bridgeArgs[0]!,[...bridgeArgs.slice(1),"--write"]));
    await fs.writeFile(account,JSON.stringify({account:"changed-account"}));await assert.rejects(invoke(bridgeArgs[0]!,bridgeArgs.slice(1)));
  }finally{await service.dispose();}
});
