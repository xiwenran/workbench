import test from 'node:test';
import assert from 'node:assert/strict';
import {PublishingPage, PublishingCdp} from './publishing-cdp.js';
import {BitBrowserClient,findExistingMacBitBrowserWindow} from './publishing-bitbrowser.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {matchesPublishingCreateRequest,publishingCreateReceipt,XiaohongshuPublishingAdapter} from './publishing-xiaohongshu.js';
import type {PublishingTask} from './browser-publishing.js';
import {runInNewContext} from 'node:vm';

class IsolatedBitBrowserClient extends BitBrowserClient {
  protected override async existingWindow() { return undefined; }
}

test('真实执行输入回读表达式，保留内容并正确处理换行',async()=>{
  const element={value:'',contains:()=>false};
  const document={querySelector:()=>element,activeElement:element};
  const page=new PublishingPage({send:async(method:string,params:any)=>{
    if(method==='Input.insertText'){element.value=params.text.replace(/\r\n/g,'\n').replace(/\n/g,'\r\n');return {};}
    if(method==='Runtime.evaluate')return {result:{value:runInNewContext(params.expression,{document})}};
    return {};
  }} as unknown as PublishingCdp,'target','session');
  page.click=async()=>{};page.assertSafe=async()=>{};
  await page.type('document.querySelector("input")','第一行\r\n第二行');
});

test('输入后未取得焦点或实际文字不符时停止，不误报完成',async()=>{
  for(const failure of ['focus','readback']){
    let inserted=0;
    const page=new PublishingPage({send:async(method:string,params:any)=>{
      if(method==='Input.insertText'){inserted++;return {};}
      if(method!=='Runtime.evaluate')return {};
      const e=params.expression as string;
      if(e.includes('const visible'))return {result:{value:null}};
      if(e.includes('const element'))return {result:{value:{x:10,y:20}}};
      if(e.includes('const empty')||e.includes('!(e.value'))return {result:{value:true}};
      return {result:{value:failure==='focus'?false:inserted===0}};
    }} as unknown as PublishingCdp,'target','session');
    await assert.rejects(page.type('document.querySelector("input")','目标文字'),/焦点|输入|不符/);
    assert.equal(inserted,failure==='focus'?0:1);
  }
});

test('仅临时恢复自建最小化窗口，异常后还原，不激活或调整用户原窗口',async()=>{
  const calls:string[]=[];
  const cdp={send:async(method:string,params:any)=>{
    calls.push(method+(params?.bounds?':'+params.bounds.windowState:''));
    if(method==='Target.getTargets')return {targetInfos:[{type:'page',targetId:'own'}]};
    return method==='Browser.getWindowForTarget'?{windowId:7,bounds:{windowState:'minimized'}}:{};
  }} as unknown as PublishingCdp;
  const own=new PublishingPage(cdp,'own','session',true);
  await assert.rejects(own.withInputWindow(async()=>{throw Error('内容不符');}),/内容不符/);
  assert.deepEqual(calls,['Browser.getWindowForTarget','Target.getTargets','Browser.setWindowBounds:normal','Browser.setWindowBounds:minimized']);
  calls.length=0;
  await new PublishingPage(cdp,'existing','session').withInputWindow(async()=>{});
  assert.deepEqual(calls,[]);
});

test('共享最小化窗口不恢复，恢复响应异常也尝试还原，均不输入',async()=>{
  for(const shared of [true,false]){
    const states:string[]=[];let actions=0;
    const cdp={send:async(method:string,params:any)=>{
      if(method==='Browser.getWindowForTarget')return {windowId:7,bounds:{windowState:'minimized'}};
      if(method==='Target.getTargets')return {targetInfos:[{type:'page',targetId:'own'},...(shared?[{type:'page',targetId:'user-tab'}]:[])]};
      if(method==='Browser.setWindowBounds'){
        states.push(params.bounds.windowState);
        if(params.bounds.windowState==='normal')throw Error('恢复响应超时');
      }
      return {};
    }} as unknown as PublishingCdp;
    await assert.rejects(new PublishingPage(cdp,'own','session',true).withInputWindow(async()=>{actions++;}),shared?/共用/:/响应超时/);
    assert.equal(actions,0);assert.deepEqual(states,shared?[]:['normal','minimized']);
  }
});

test('提交页身份不符时，在任何窗口恢复和鼠标输入前停止',async()=>{
  let windowActions=0;
  const adapter=new XiaohongshuPublishingAdapter({} as BitBrowserClient);
  (adapter as any).connect=async()=>({page:async()=>({assertSafe:async()=>{},evaluate:async()=> 'wrong-account',
    withInputWindow:async()=>{windowActions++;throw Error('不应恢复');}})});
  await assert.rejects(adapter.submit({profileId:'fixture',accountId:'expected'} as PublishingTask,{targetId:'fixture'} as any),/账号身份/);
  assert.equal(windowActions,0);
});

test('端口缺失但进程存活时等待原窗口端口，绝不重复启动',async()=>{
  let ports=0,opens=0;
  const client=new IsolatedBitBrowserClient({fetch:async(url)=>{
    const path=new URL(String(url)).pathname;
    if(path==='/browser/ports')return Response.json({success:true,data:++ports===1?{}:{profile:12345}});
    if(path==='/browser/pids/alive')return Response.json({success:true,data:{profile:123}});
    if(path==='/json/version')return Response.json({webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/browser/fixture'});
    opens++;throw Error('不应启动');
  }});
  assert.equal(await client.open('profile'),'ws://127.0.0.1:12345/devtools/browser/fixture');
  assert.equal(opens,0);
});

test('启动拒绝后只补查一次现有端口，已启动则复用；未知错误不泄露原消息',async()=>{
  for(const raced of [true,false]){
    let ports=0,opens=0;
    const client=new IsolatedBitBrowserClient({fetch:async(url)=>{
      const path=new URL(String(url)).pathname;
      if(path==='/browser/ports')return Response.json({success:true,data:++ports>1&&raced?{profile:12345}:{}});
      if(path==='/browser/pids/alive')return Response.json({success:true,data:{}});
      if(path==='/browser/open'){opens++;return Response.json({success:false,msg:'打开窗口失败，请尝试降低接口请求频率重试'});}
      if(path==='/json/version')return Response.json({webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/browser/fixture'});
      throw Error('未知请求');
    }});
    if(raced)assert.match(await client.open('profile'),/^ws:/);
    else await assert.rejects(client.open('profile'),/频率|手动打开/);
    assert.equal(opens,1);
  }
  const bad=new BitBrowserClient({fetch:async()=>Response.json({success:false,msg:'sensitive-upstream-message'})});
  await assert.rejects(bad.health(),e=>e instanceof Error&&!e.message.includes('sensitive-upstream-message'));
});

test('官方空段落的制表符序列化可精确匹配，其他正文和空白差异拒绝',()=>{
  for(const content of ['正文\n\n#AI工具','正文\n\n说明\n\n#AI实操 #效率工具','第一行\n第二行\n\n#Codex']){
    const task={title:'测试标题',content} as PublishingTask;
    const desc=content.replace(/\n(?=\n)/g,'\n\t').replace(/#([^\s#]+)/g,'#$1[话题]#');
    const request={url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:task.title,desc}})};
    assert.equal(matchesPublishingCreateRequest(request,task),true);
    for(const wrong of [desc+' ',desc.replace('正文','更改正文'),desc.replace('\n\t\n','\n\n\n'),desc.replace('\t','  ')].filter(x=>x!==desc))
      assert.equal(matchesPublishingCreateRequest({...request,postData:JSON.stringify({common:{note_id:'',title:task.title,desc:wrong}})},task),false);
    assert.equal(matchesPublishingCreateRequest({...request,postData:JSON.stringify({common:{note_id:'a'.repeat(24),title:task.title,desc}})},task),false);
  }
});

test('当前官方成功处理支持三种编号字段，但冲突、无效编号或非成功响应拒绝',()=>{
  const id='a'.repeat(24);
  for(const key of ['id','noteId','note_id']){
    const receipt=publishingCreateReceipt(JSON.stringify({success:true,code:0,data:{[key]:id}}),'request');
    assert.ok(receipt?.source==='observed-create-response');assert.equal(receipt.postId,id);
  }
  for(const data of [{id,note_id:'b'.repeat(24)},{id:123},{id:'invalid'},{}])assert.equal(publishingCreateReceipt(JSON.stringify({success:true,code:0,data}),'request'),undefined);
  assert.equal(publishingCreateReceipt(JSON.stringify({success:false,code:0,data:{id}}),'request'),undefined);
});

test('比特接口漏报原窗口时复用端口，地址失配或失效均零开窗',async()=>{
  for(const result of ['valid','wrong-path','unreachable','ambiguous'] as const){
    let opens=0;
    class ExistingClient extends BitBrowserClient {
      protected override async existingWindow(){
        if(result==='ambiguous')throw Error('原窗口不唯一');
        return {port:'12345',targetPath:'/devtools/browser/original'};
      }
    }
    const client=new ExistingClient({fetch:async(input)=>{
      const url=new URL(String(input));
      if(['/browser/ports','/browser/pids/alive'].includes(url.pathname))return Response.json({success:true,data:{}});
      if(url.pathname==='/json/version'){
        if(result==='unreachable')throw Error('fixture');
        return Response.json({webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/browser/'+(result==='wrong-path'?'other':'original')});
      }
      opens++;throw Error('不应开窗');
    }});
    if(result==='valid')assert.equal(await client.open('profile'),'ws://127.0.0.1:12345/devtools/browser/original');
    else await assert.rejects(client.open('profile'),/原窗口|未就绪/);
    assert.equal(opens,0);
  }
});

test('原窗口恢复核对进程目录、唯一性、监听归属、端口文件和进程稳定性',async()=>{
  for(const failure of ['none','no-final-newline','profile','duplicate','listener','symlink','missing','changed','invalid-port'] as const){
    const home=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'bit-existing-')));
    const profile='a'.repeat(32),base=path.join(home,'Library/Application Support/BitBrowser');
    const root=path.join(base,'BrowserCache',profile),file=path.join(root,'DevToolsActivePort');
    await fs.mkdir(root,{recursive:true});
    const value=(failure==='invalid-port'?'65536':'12345')+'\n/devtools/browser/original'+(failure==='no-final-newline'?'':'\n');
    if(failure==='symlink'){await fs.writeFile(path.join(home,'port'),value);await fs.symlink(path.join(home,'port'),file);}
    else if(failure!=='missing')await fs.writeFile(file,value);
    const binary=path.join(base,'Chrome-bin/140/BitBrowser.app/Contents/MacOS/BitBrowser');
    let argsReads=0;
    const exec=async(command:string,args:string[])=>{
      if(command.endsWith('/lsof'))return 'p'+(failure==='listener'?'999':'123')+'\nn127.0.0.1:12345\n';
      if(args[0]==='-axo')return '123 '+binary+'\n'+(failure==='duplicate'?'124 '+binary+'\n':'');
      argsReads++;
      return binary+' --user-data-dir='+(failure==='profile'?root.replace('BrowserCache','OtherCache'):root)+' --remote-debugging-port=0'+(failure==='changed'&&argsReads>1?' --changed':'');
    };
    try {
      const operation=findExistingMacBitBrowserWindow(profile,{platform:'darwin',home,exec});
      if(failure==='none'||failure==='no-final-newline')assert.deepEqual(await operation,{port:'12345',targetPath:'/devtools/browser/original'});
      else await assert.rejects(operation,/原窗口|未重新启动/);
    }finally{await fs.rm(home,{recursive:true,force:true});}
  }
});

test('原窗口进程明确不存在才返回缺失，进程查询失败则停止',async()=>{
  assert.equal(await findExistingMacBitBrowserWindow('profile',{platform:'darwin',exec:async()=>''}),undefined);
  assert.equal(await findExistingMacBitBrowserWindow('profile',{platform:'win32',exec:async()=>{throw Error('不应查询');}}),undefined);
  await assert.rejects(findExistingMacBitBrowserWindow('profile',{platform:'darwin',exec:async()=>{throw Error('fixture-private');}}),error=>error instanceof Error&&/原窗口/.test(error.message)&&!error.message.includes('fixture-private'));
});

function browserLifecycleFixture(options:{running?:boolean;closeFailure?:'timeout'|'rejected'|'readback';changed?:boolean}={}) {
  let running=options.running??false,started=false,closes=0;
  const address='ws://127.0.0.1:12345/devtools/browser/owned';
  const client=new IsolatedBitBrowserClient({fetch:async(input,request)=>{
    const endpoint=new URL(String(input)).pathname;
    if(endpoint==='/browser/ports')return Response.json({success:true,data:running?{profile:12345}:{}});
    if(endpoint==='/browser/pids/alive'){
      if(options.closeFailure==='readback'&&closes)throw Error('fixture-private');
      return Response.json({success:true,data:running?{profile:123}:{}});
    }
    if(endpoint==='/browser/open'){assert.deepEqual(JSON.parse(String(request?.body)),{id:'profile'});running=true;started=true;return Response.json({success:true,data:{ws:address}});}
    if(endpoint==='/json/version')return Response.json({webSocketDebuggerUrl:options.changed&&started?address.replace('owned','other'):address});
    if(endpoint==='/browser/close'){
      assert.deepEqual(JSON.parse(String(request?.body)),{id:'profile'});closes++;
      if(options.closeFailure==='timeout')throw Error('fixture-private');
      if(options.closeFailure==='rejected')return Response.json({success:false});
      running=false;return Response.json({success:true});
    }
    throw Error('不应请求 '+endpoint);
  }});
  return {client,address,state:()=>({running,closes})};
}

test('复用环境不关闭，本次成功启动且身份一致的环境只释放一次并回查退出',async()=>{
  for(const running of [true,false]){
    const f=browserLifecycleFixture({running});
    assert.equal(await f.client.open('profile'),f.address);
    await Promise.all([f.client.release('profile'),f.client.release('profile')]);
    await f.client.release('profile');
    assert.deepEqual(f.state(),{running,closes:running?0:1});
  }
});

test('关闭前调试身份变化则保留环境，关闭请求失败或回查未知均不重试、不冒称成功',async()=>{
  const changed=browserLifecycleFixture({changed:true});await changed.client.open('profile');
  await assert.rejects(changed.client.release('profile'),/归属无法确认/);assert.equal(changed.state().closes,0);
  for(const closeFailure of ['timeout','rejected','readback'] as const){
    const f=browserLifecycleFixture({closeFailure});await f.client.open('profile');
    await assert.rejects(f.client.release('profile'),/未知|连接失败/);
    await assert.rejects(f.client.release('profile'),/未知|连接失败/);
    assert.equal(f.state().closes,1);
  }
});

function adapterLifecycleFixture(failure?:'attach'|'navigate'|'close'|'close-negative') {
  const created:string[]=[],closed:string[]=[],environments:string[]=[];
  const cdp={
    send:async(method:string,params:any)=>{
      if(method==='Target.createTarget'){
        assert.deepEqual(params,{url:'about:blank',background:true,newWindow:true,windowState:'minimized'});
        const targetId='own-'+(created.length+1);created.push(targetId);return {targetId};
      }
      assert.equal(method,'Target.closeTarget');assert.ok(created.includes(params.targetId));closed.push(params.targetId);
      if(failure==='close')throw Error('关闭响应未知');
      return {success:failure!=='close-negative'};
    },
    page:async(targetId?:string)=>{
      targetId ??= (await cdp.send('Target.createTarget',{url:'about:blank',background:true,newWindow:true,windowState:'minimized'})).targetId;
      if(failure==='attach')throw Error('页面连接失败');
      return {targetId,navigate:async()=>{if(failure==='navigate')throw Error('实际小红书登录页');},
        wait:async()=>({id:'account',name:''}),closeOwnTab:async()=>{await cdp.send('Target.closeTarget',{targetId});}};
    },
  };
  const browser={release:async(profileId:string)=>{environments.push(profileId);}} as unknown as BitBrowserClient;
  const adapter=new XiaohongshuPublishingAdapter(browser);
  (adapter as any).connect=async()=>cdp;
  return {adapter,cdp,created,closed,environments};
}

test('账号临时页成功即关闭，失败无 preview 仍可释放；外来 preview 页面不在关闭清单',async()=>{
  const task={profileId:'profile'} as PublishingTask;
  for(const failure of [undefined,'attach','navigate'] as const){
    const f=adapterLifecycleFixture(failure);
    if(failure)await assert.rejects(f.adapter.account(task.profileId),/连接失败|登录页/);
    else assert.equal((await f.adapter.account(task.profileId)).id,'account');
    await f.adapter.release(task,{targetId:'user-douyin-or-xhs'} as any);
    await f.adapter.release(task,{targetId:'user-douyin-or-xhs'} as any);
    assert.deepEqual(f.closed,['own-1']);
    assert.ok(f.environments.every(profile=>profile===task.profileId));
  }
});

test('已追踪发布页释放不触及外来页或其他环境，关闭响应未知不重复关闭也不关环境',async()=>{
  const task={profileId:'profile'} as PublishingTask;
  const f=adapterLifecycleFixture();
  const page=await (f.adapter as any).createPage(task.profileId,f.cdp);
  await (f.adapter as any).createPage('other-profile',f.cdp);
  await f.adapter.release(task,{targetId:page.targetId} as any);
  await f.adapter.release(task,{targetId:page.targetId} as any);
  assert.deepEqual(f.closed,['own-1']);
  for(const failure of ['close','close-negative'] as const){
    const bad=adapterLifecycleFixture(failure);
    await (bad.adapter as any).createPage(task.profileId,bad.cdp);
    await assert.rejects(bad.adapter.release(task),/关闭结果未知/);
    await assert.rejects(bad.adapter.release(task),/关闭结果未知/);
    assert.deepEqual(bad.closed,['own-1']);assert.deepEqual(bad.environments,[]);
  }
});

test('原建页 helper 的真实创建和 attach 失败均可追踪，局部 send 包装始终恢复',async()=>{
  for(const failAttach of [false,true]){
    const closed:string[]=[];
    const send=async(method:string,params:any)=>{
      if(method==='Target.createTarget')return {targetId:'own-target'};
      if(method==='Target.attachToTarget'){
        if(failAttach)throw Error('fixture-attach');
        return {sessionId:'own-session'};
      }
      assert.equal(method,'Target.closeTarget');closed.push(params.targetId);return {success:true};
    };
    const cdp=Object.assign(Object.create(PublishingCdp.prototype),{send}) as PublishingCdp;
    const adapter=new XiaohongshuPublishingAdapter({release:async()=>{}} as unknown as BitBrowserClient);
    const create=(adapter as any).createPage('profile',cdp);
    if(failAttach)await assert.rejects(create,/fixture-attach/);
    else assert.equal((await create).targetId,'own-target');
    assert.equal(cdp.send,send);
    await adapter.release({profileId:'profile'} as PublishingTask);
    assert.equal(cdp.send,send);assert.deepEqual(closed,['own-target']);
  }
});
