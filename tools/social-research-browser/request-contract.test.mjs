import test from 'node:test';
import assert from 'node:assert/strict';
import {collectorRequest,persistedObservation,platformPageFailure,xhsProfilePageState,xhsProfileSnapshot,collectXhsProfile as rawCollectXhsProfile,sessionMarkerSummary,xhsVisitorState,checkXhsVisitor} from './request-contract.mjs';
const request={version:1,platform:'douyin',operation:'detail',url:'https://www.douyin.com/video/7692693299932548371',maxPages:1};
test('runtime rejects crossed targets and excessive reads before creating a browser',()=>{
 assert.equal(collectorRequest(request).url,request.url);
 for(const value of [{...request,maxPages:4},{...request,platform:'xhs'},{...request,url:'https://example.com/video/7692693299932548371'},{...request,url:'https://www.douyin.com:9443/video/7692693299932548371'},{...request,operation:'profile'}])assert.throws(()=>collectorRequest(value));
});
test('runtime evidence retains counts without signed media addresses',()=>{
 const record={kind:'note',data:{id:'synthetic',images:['https://media.example/image?temporary=1'],video:{streams:[{url:'https://media.example/video?temporary=2'}]}}};
 const safe=persistedObservation(record);
 assert.equal(safe.data.imageCount,1);assert.equal(JSON.stringify(safe).includes('temporary='),false);
 assert.equal(record.data.images.length,1);
});
test('实际安全限制页保留平台错误码，普通笔记提及该提示时不误判',()=>{
 const text='安全限制\nIP存在风险，请切换可靠网络环境后重试\n300012\n我要反馈\n返回首页';
 assert.deepEqual(platformPageFailure('xhs','https://www.xiaohongshu.com/website-login/error',text),{code:'platform_network_restricted',siteCode:'300012'});
 for(const address of ['https://www.xiaohongshu.com/explore/6a9d189b000000002502cb8f','https://www.xiaohongshu.com/website-login/error/other','https://www.xiaohongshu.com.example.org/website-login/error','https://www.xiaohongshu.com:9443/website-login/error'])assert.equal(platformPageFailure('xhs',address,text),null);
 assert.equal(platformPageFailure('douyin','https://www.xiaohongshu.com/website-login/error',text),null);
 assert.equal(platformPageFailure('xhs','https://www.xiaohongshu.com/website-login/error','安全限制\n其他原因\n300012'),null);
});

const profileRequest={version:1,platform:'xhs',operation:'profile',url:'https://www.xiaohongshu.com/user/profile/'+'a'.repeat(24),maxPages:3};
const visitorEvidence={freshContextInitiallyEmpty:true,networkVerified:true};
test('国际站访客会话须匹配当前页面域族，跨域族或混合会话仍拒绝',async()=>{
 const international=profileRequest.url.replace('www.xiaohongshu.com','www.rednote.com');
 const cookie=domain=>({name:'web_session',domain,value:'synthetic-private-session'});
 const same=profilePage([],{location:international,cookies:[cookie('.rednote.com')],guest:true});
 assert.equal((await checkXhsVisitor(same,visitorEvidence)).guest,true);
 for(const [location,cookies] of [[international,[cookie('.xiaohongshu.com')]],[profileRequest.url,[cookie('.rednote.com')]],[international,[cookie('.rednote.com'),cookie('.xiaohongshu.com')]]]){
  await assert.rejects(checkXhsVisitor(profilePage([],{location,cookies}),visitorEvidence),/visitor_session_origin_unverified/);
 }
 await assert.rejects(checkXhsVisitor(profilePage([],{location:international,cookies:[cookie('.rednote.com')],guest:false}),visitorEvidence),/authenticated_context_detected/);
 await assert.rejects(checkXhsVisitor(profilePage([],{location:international,cookies:[cookie('.rednote.com')],guest:null}),visitorEvidence),/visitor_identity_unverified/);
});
const collectXhsProfile=(page,input,options={})=>rawCollectXhsProfile(page,input,{visitorEvidence,...options});
test('缺会话标记与页面来源阻断分开报告，不读取尚未放行的guest字段或输出地址',async()=>{
 for(const [location,stage,family,kind] of [[profileRequest.url,'session_missing','main','profile'],['https://www.rednote.com/explore/'+'a'.repeat(24)+'?xsec_token=synthetic-private-query','session_missing','international','detail'],['about:blank','page_origin_or_route','other','other']]){
  const page=profilePage([],{location,cookies:[]}),reports=[];
  await assert.rejects(checkXhsVisitor(page,{...visitorEvidence,onCheck:r=>reports.push(r)}),/visitor_identity_unverified/);
  assert.equal(reports[0].stopStage,stage);assert.equal(reports[0].pageOriginFamily,family);assert.equal(reports[0].pageRouteKind,kind);
  assert.equal(reports[0].guestStateChecked,false);assert.equal(page.seen.identityEvaluations,0);
  assert.equal(JSON.stringify(reports).includes('synthetic-private-query'),false);
 }
});
const card=(id='b'.repeat(24))=>({id,title:'合成标题',author:'合成作者',xsecToken:'not-for-records'});
function profilePage(states,{location=profileRequest.url,cookies=[{name:'web_session',domain:'.xiaohongshu.com',value:'synthetic-guest-session'}],guest=true}={}){
 let index=0;const seen={evaluations:0,identityEvaluations:0,scrolls:0,waits:[]};
 return {seen,context:()=>({cookies:async()=>cookies}),url:()=>location,evaluate:async fn=>{if(fn===xhsVisitorState){seen.identityEvaluations++;const value=Array.isArray(guest)?guest[Math.min(index,guest.length-1)]:guest;return {available:typeof value==='boolean',guest:typeof value==='boolean'?value:null}}seen.evaluations++;return states[Math.min(index,states.length-1)]},viewportSize:()=>({height:800}),mouse:{wheel:async()=>{seen.scrolls++;index++}},waitForTimeout:async ms=>seen.waits.push(ms),locator:()=>({innerText:async()=> '安全限制\nIP存在风险\n300012'})};
}
test('小红书主页沿上游原字段投影，不复制签名、封面或整个状态',()=>{
 const previous=globalThis.window;
 try{
  globalThis.window={__INITIAL_STATE__:{user:{notes:{_rawValue:[[{id:'b'.repeat(24),xsecToken:'not-for-records',noteCard:{displayTitle:'标题',cover:{urlDefault:'not-for-records'},user:{nickName:'作者'}}}]]}}}};
  const snapshot=xhsProfileSnapshot(xhsProfilePageState());assert.equal(snapshot.items[0].title,'标题');assert.equal(snapshot.items[0].identity,'platform_response');
  assert.equal(snapshot.items[0].url,null);assert.equal(JSON.stringify(snapshot).includes('not-for-records'),false);
 }finally{if(previous===undefined)delete globalThis.window;else globalThis.window=previous}
});
test('空编号不能用标题、嵌套字段或有效的其他卡片补齐',()=>{
 for(const id of ['',null,123,'invalid']){
  const result=xhsProfileSnapshot({available:true,cards:[card(),{...card(id),noteCard:{noteId:'c'.repeat(24)}}]});
  assert.equal(result.reason,'missing_identity');assert.equal(result.items.length,0);assert.equal(result.unidentified,1);assert.equal(result.observed,2);
 }
 assert.equal(xhsProfileSnapshot({available:false,cards:[]}).reason,'state_unavailable');
 assert.equal(xhsProfileSnapshot({available:true,cards:[]}).reason,'empty_snapshot');
 assert.throws(()=>xhsProfileSnapshot({available:true,cards:{}}),/profile_structure_invalid/);
});
test('普通滚动逐页合并编号，无新增时停止，始终保持有限样本',async()=>{
 const page=profilePage([{available:true,cards:[card()]},{available:true,cards:[card(),card('c'.repeat(24))]},{available:true,cards:[card(),card('c'.repeat(24))]}]);
 const value=await collectXhsProfile(page,profileRequest);
 assert.equal(value.status,'partial');assert.equal(value.data.items.length,2);assert.equal(value.data.pagination.stopReason,'no_new_items');
 assert.equal(page.seen.scrolls,2);assert.equal(value.data.pagination.pages[1].added,1);assert.match(value.warnings[0],/完整主页与真实分页尚未通过/);
});
test('缺编号首屏不滚动，后续失效保留已取得编号，范围一页时不滚动',async()=>{
 const invalid={available:true,cards:[card('')]},valid={available:true,cards:[card()]};
 const page=profilePage([invalid,valid]),blocked=await collectXhsProfile(page,profileRequest);
 assert.equal(blocked.status,'blocked');assert.equal(page.seen.scrolls,0);
 const next=await collectXhsProfile(profilePage([valid,invalid]),profileRequest);assert.equal(next.status,'partial');assert.equal(next.data.items.length,1);assert.equal(next.data.pagination.stopReason,'missing_identity');
 const one=profilePage([valid]);assert.equal((await collectXhsProfile(one,{...profileRequest,maxPages:1})).data.pagination.stopReason,'page_limit');assert.equal(one.seen.scrolls,0);
});
test('错误页、离开主页、认证与停止在提取或滚动前中止',async()=>{
 const page=profilePage([],{location:'https://www.xiaohongshu.com/website-login/error'});
 assert.equal((await collectXhsProfile(page,profileRequest)).data.pagination.stopReason,'platform_network_restricted');assert.equal(page.seen.evaluations,0);
 const other=profilePage([],{location:'https://www.xiaohongshu.com/user/profile/'+'d'.repeat(24)});
 assert.equal((await collectXhsProfile(other,profileRequest)).data.pagination.stopReason,'page_changed');assert.equal(other.seen.scrolls,0);
 const authenticated=profilePage([],{cookies:[{name:'web_session',value:'not-for-records'}]});
 await assert.rejects(collectXhsProfile(authenticated,profileRequest),/authenticated_marker_found/);assert.equal(authenticated.seen.evaluations,0);
 await assert.rejects(collectXhsProfile(profilePage([]),profileRequest,{isAborted:()=>true}),/aborted/);
});

test('会话诊断区分目标平台和其他来源，仅投影名称及结论，不保存凭据字段',()=>{
 const secret='synthetic-private-session-value';
 const result=sessionMarkerSummary([{name:'web_session',domain:'.xiaohongshu.com',value:secret,path:'/private-path'},{name:'sessionid',domain:'xiaohongshu.com.example.org',value:secret},{name:'sid_guard',value:secret},{name:'a1',domain:'.xiaohongshu.com',value:secret}],'xhs');
 assert.equal(result.detected,true);assert.equal(result.markerCount,3);
 assert.equal(result.targetPlatformMarkerPresent,true);assert.equal(result.otherDomainMarkerPresent,true);assert.equal(result.unknownDomainMarkerPresent,true);
 assert.equal(result.personalLoginStatus,'not_verified');assert.deepEqual(result.recognizedNames,['web_session','sessionid','sid_guard']);
 for(const value of [secret,'private-path','xiaohongshu.com.example.org'])assert.equal(JSON.stringify(result).includes(value),false);
 assert.equal(sessionMarkerSummary([],'xhs').detected,false);
});
test('其他来源或缺域名的标记仍会阻止提取，不因诊断细化放行',async()=>{
 for(const domain of ['unrelated.example',undefined]){
  const page=profilePage([],{cookies:[{name:'web_session',domain,value:'synthetic-private-session-value'}]});
  await assert.rejects(collectXhsProfile(page,profileRequest),/authenticated_marker_found/);assert.equal(page.seen.evaluations,0);assert.equal(page.seen.scrolls,0);
 }
});

test('访客投影仅接受精确布尔值及已知Vue ref，不复制账号对象',()=>{
 const previous=globalThis.window,secret='synthetic-account-private-value';
 try{
  for(const [value,expected] of [[true,true],[false,false],['true',null],[1,null],[null,null]]){
   globalThis.window={__INITIAL_STATE__:{user:{userInfo:{guest:value,userId:secret,nickname:secret}}}};
   const state=xhsVisitorState();assert.deepEqual(state,{available:expected!==null,guest:expected});assert.equal(JSON.stringify(state).includes(secret),false);
  }
  globalThis.window={__INITIAL_STATE__:{user:{userInfo:{dep:{},_rawValue:{guest:true,userId:secret}}}}};assert.equal(xhsVisitorState().guest,true);
  globalThis.window={__INITIAL_STATE__:{user:{userInfo:{guest:{__v_isRef:true,value:false}}}}};assert.equal(xhsVisitorState().guest,false);
  globalThis.window={__INITIAL_STATE__:{user:{userInfo:{}}}};assert.deepEqual(xhsVisitorState(),{available:false,guest:null});
  globalThis.window={__INITIAL_STATE__:{user:{userInfo:{get guest(){throw Error(secret)}}}}};assert.deepEqual(xhsVisitorState(),{available:false,guest:null});
 }finally{if(previous===undefined)delete globalThis.window;else globalThis.window=previous}
});
test('仅明确访客且空白环境及出口证明齐全时允许本轮目标平台会话',async()=>{
 const page=profilePage([]),reports=[];
 const report=await checkXhsVisitor(page,{...visitorEvidence,onCheck:value=>reports.push(value)});
 assert.equal(report.guest,true);assert.equal(reports.length,1);assert.equal(JSON.stringify(report).includes('synthetic-guest-session'),false);
 for(const evidence of [{},{freshContextInitiallyEmpty:true},{networkVerified:true},{freshContextInitiallyEmpty:'true',networkVerified:true}]){
  const blocked=profilePage([]);await assert.rejects(checkXhsVisitor(blocked,evidence),/visitor_identity_unverified/);assert.equal(blocked.seen.identityEvaluations,0);
 }
 await assert.rejects(rawCollectXhsProfile(profilePage([{available:true,cards:[card()]}]),profileRequest),/visitor_identity_unverified/);
});
test('非访客、身份缺失、其他会话、无会话和来源异常均在提取前停止',async()=>{
 for(const [options,code] of [[{guest:false},'authenticated_context_detected'],[{guest:null},'visitor_identity_unverified'],[{guest:'true'},'visitor_identity_unverified'],[{cookies:[]},'visitor_identity_unverified'],[{cookies:[{name:'sessionid',domain:'.xiaohongshu.com',value:'synthetic-private-value'}]},'authenticated_marker_found'],[{cookies:[{name:'web_session',domain:'.rednote.com',value:'synthetic-private-value'}]},'visitor_session_origin_unverified']]){
  const page=profilePage([{available:true,cards:[card()]}],{...options,guest:Object.hasOwn(options,'guest')?options.guest:null});
  await assert.rejects(collectXhsProfile(page,profileRequest),new RegExp(code));assert.equal(page.seen.evaluations,0);assert.equal(page.seen.scrolls,0);
 }
 const page=profilePage([],{location:'https://www.xiaohongshu.com.example.org/'});await assert.rejects(checkXhsVisitor(page,visitorEvidence),/visitor_identity_unverified/);
});
test('同站Cookie域名前导点与子域按归属判定，外观相似域仍阻断',async()=>{
 for(const domain of ['xiaohongshu.com','.xiaohongshu.com','www.xiaohongshu.com','.www.xiaohongshu.com','edith.xiaohongshu.com']){
  const page=profilePage([],{cookies:[{name:'web_session',domain,value:'synthetic-private-value'}]});
  const result=await checkXhsVisitor(page,visitorEvidence);assert.equal(result.targetSessionOriginVerified,true);assert.equal(result.guestStateChecked,true);
 }
 const page=profilePage([],{cookies:[{name:'web_session',domain:'xiaohongshu.com.example.org',value:'synthetic-private-value'}]});
 await assert.rejects(checkXhsVisitor(page,visitorEvidence),/authenticated_marker_found/);assert.equal(page.seen.identityEvaluations,0);
});
test('每次滚动前后重核验，访客变为非访客后不提取下一页',async()=>{
 const page=profilePage([{available:true,cards:[card()]},{available:true,cards:[card('c'.repeat(24))]}],{guest:[true,false]});
 await assert.rejects(collectXhsProfile(page,profileRequest),/authenticated_context_detected/);assert.equal(page.seen.evaluations,1);assert.equal(page.seen.scrolls,1);
});
test('投影失败或核验期间页面离开原地址时明确停止，只保存失败结论',async()=>{
 for(const changed of [false,true]){
  const page=profilePage([]),reports=[];
  page.evaluate=async()=>{if(!changed)throw Error('synthetic-private-error');page.url=()=> 'https://www.xiaohongshu.com/explore/';return {available:true,guest:true}};
  await assert.rejects(checkXhsVisitor(page,{...visitorEvidence,onCheck:value=>reports.push(value)}),/visitor_identity_unverified/);
  assert.equal(reports.length,1);assert.equal(reports[0].guestEvaluationFailed,!changed);assert.equal(reports[0].pageChangedDuringCheck,changed);assert.equal(JSON.stringify(reports).includes('synthetic-private-error'),false);
 }
});
