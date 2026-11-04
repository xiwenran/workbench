export function collectorRequest(value){
 if(!value||value.version!==1||!['xhs','douyin'].includes(value.platform)||!['detail','profile'].includes(value.operation)||typeof value.url!=='string'||value.url.length>8000||![1,2,3].includes(value.maxPages))throw Error('invalid_request');
 const url=new URL(value.url);
 if(url.username||url.password||url.port||!['http:','https:'].includes(url.protocol))throw Error('invalid_target');
 const xhs=['www.xiaohongshu.com','xiaohongshu.com','xhslink.cn','xhslink.com'];
 const dy=['www.douyin.com','www.iesdouyin.com','v.douyin.com'];
 if(!(value.platform==='xhs'?xhs:dy).includes(url.hostname))throw Error('platform_target_mismatch');
 if(value.operation==='profile'){
  const valid=value.platform==='xhs'?/^\/user\/profile\/[a-f0-9]{24}\/?$/:/^\/(?:share\/)?user\/MS4wLjAB[A-Za-z0-9_-]+\/?$/;
  if(!valid.test(url.pathname))throw Error('invalid_profile');
 }else if(!['xhslink.cn','xhslink.com','v.douyin.com'].includes(url.hostname)){
  const valid=value.platform==='xhs'?/^\/(?:explore|discovery\/item)\/[a-f0-9]{24}\/?$/:/^\/(?:share\/)?(?:video|note|slides)\/\d{10,25}\/?$/;
  if(!valid.test(url.pathname))throw Error('invalid_detail');
 }
 url.protocol='https:';url.hash='';
 return {version:1,platform:value.platform,operation:value.operation,url:url.href,maxPages:value.maxPages};
}

export function persistedObservation(record){
 const data=structuredClone(record.data);
 if(record.kind==='note'){
  data.imageCount=Array.isArray(data.images)?data.images.length:0;
  data.images=[];
  if(data.video)data.video={available:true};
 }
 return {...record,data};
}

/** 平台自己的错误页与普通作品正文分别处理。 */
export function platformPageFailure(platform,address,text){
 if(platform!=='xhs'||typeof text!=='string')return null;
 const url=new URL(address);
 if(url.protocol!=='https:'||url.port||!['www.xiaohongshu.com','www.rednote.com'].includes(url.hostname)||url.pathname!=='/website-login/error')return null;
 if(/(?:^|\n)300012(?:\n|$)/.test(text)&&text.includes('IP存在风险'))return {code:'platform_network_restricted',siteCode:'300012'};
 return null;
}

// Session marker names trigger verification; they do not prove personal authentication.
export function sessionMarkerSummary(cookies,platform){
 const roots=platform==='xhs'?['xiaohongshu.com','rednote.com']:platform==='douyin'?['douyin.com','iesdouyin.com']:null;
 if(!roots||!Array.isArray(cookies))throw Error('invalid_session_check');
 const markers=cookies.filter(cookie=>['sessionid','sessionid_ss','sid_guard','web_session'].includes(cookie?.name));
 const belongs=cookie=>typeof cookie.domain==='string'&&roots.some(root=>cookie.domain.replace(/^\./,'')===root||cookie.domain.endsWith('.'+root));
 return {detected:markers.length>0,markerCount:markers.length,recognizedNames:[...new Set(markers.map(cookie=>cookie.name))],targetPlatformMarkerPresent:markers.some(belongs),otherDomainMarkerPresent:markers.some(cookie=>typeof cookie.domain==='string'&&!belongs(cookie)),unknownDomainMarkerPresent:markers.some(cookie=>typeof cookie.domain!=='string'),personalLoginStatus:'not_verified'};
}

// Project one explicit status field; never copy the page's user object.
export function xhsVisitorState(){
 const unwrap=value=>{
  for(let depth=0;depth<4;depth++){
   if(!value||typeof value!=='object'||!('dep' in value||value.__v_isRef===true))return value;
   if('_rawValue' in value)value=value._rawValue;
   else if('_value' in value)value=value._value;
   else if('value' in value)value=value.value;
   else return undefined;
  }
  return undefined;
 };
 try{
  const user=unwrap(window.__INITIAL_STATE__?.user),info=unwrap(user?.userInfo),guest=unwrap(info?.guest);
  return {available:typeof guest==='boolean',guest:typeof guest==='boolean'?guest:null};
 }catch{return {available:false,guest:null}}
}

export async function checkXhsVisitor(page,{freshContextInitiallyEmpty=false,networkVerified=false,onCheck=()=>{}}={}){
 const cookies=await page.context().cookies(),markers=sessionMarkerSummary(cookies,'xhs');
 const report={...markers,freshContextInitiallyEmpty:freshContextInitiallyEmpty===true,networkVerified:networkVerified===true,targetSessionOriginVerified:false,guestStateChecked:false,guestStateAvailable:false,guest:null,guestEvaluationFailed:false,pageChangedDuringCheck:false};
 const stop=(code,stage)=>{report.stopStage=stage;onCheck(report);throw Error(code)};
 const ownSession=cookies.filter(cookie=>cookie?.name==='web_session');
 if(markers.otherDomainMarkerPresent||markers.unknownDomainMarkerPresent||markers.recognizedNames.some(name=>name!=='web_session'))stop('authenticated_marker_found','session_marker');
 const location=new URL(page.url());
 const root=['www.xiaohongshu.com','xiaohongshu.com'].includes(location.hostname)?'xiaohongshu.com':location.hostname==='www.rednote.com'?'rednote.com':null;
 report.pageOriginFamily=root==='xiaohongshu.com'?'main':root==='rednote.com'?'international':'other';
 report.pageRouteKind=location.pathname.startsWith('/website-login/')?'login_or_error':/^\/(?:explore|discovery\/item)\//.test(location.pathname)?'detail':location.pathname.startsWith('/user/profile/')?'profile':location.pathname==='/'?'home':'other';
 if(location.protocol!=='https:'||location.port||!root||location.pathname.startsWith('/website-login/'))stop('visitor_identity_unverified','page_origin_or_route');
 report.targetSessionOriginVerified=ownSession.length>0&&ownSession.every(cookie=>{const domain=cookie.domain.replace(/^\./,'');return domain===root||domain.endsWith('.'+root)});
 if(ownSession.length&&!report.targetSessionOriginVerified)stop('visitor_session_origin_unverified','session_origin');
 if(!report.freshContextInitiallyEmpty||!report.networkVerified)stop('visitor_identity_unverified','environment_evidence');
 if(!markers.detected)stop('visitor_identity_unverified','session_missing');
 let state;
 report.guestStateChecked=true;
 try{state=await page.evaluate(xhsVisitorState)}catch{report.guestEvaluationFailed=true;stop('visitor_identity_unverified','guest_read_failed')}
 if(page.url()!==location.href){report.pageChangedDuringCheck=true;stop('visitor_identity_unverified','page_changed')}
 report.guestStateAvailable=state?.available===true&&typeof state.guest==='boolean';
 report.guest=report.guestStateAvailable?state.guest:null;
 if(report.guest===false)stop('authenticated_context_detected','non_guest');
 if(report.guest!==true)stop('visitor_identity_unverified','guest_unknown');
 onCheck(report);return report;
}

export async function dismissXhsLoginPrompt(page){
 const location=new URL(page.url());
 if(location.protocol!=='https:'||location.port||!['www.xiaohongshu.com','xiaohongshu.com','www.rednote.com'].includes(location.hostname))throw Error('unexpected_page_origin');
 const title=page.getByText('手机号登录',{exact:true});
 if(await title.count()!==1||!await title.isVisible())return {clicked:false};
 const close=page.locator('.icon-btn-wrapper.close-button');
 if(await close.count()!==1||!await close.isVisible())throw Error('login_prompt_not_dismissed');
 await close.click({timeout:5000});
 await title.waitFor({state:'hidden',timeout:5000});
 if(page.url()!==location.href)throw Error('page_changed');
 return {clicked:true};
}

// Pinned XHS-Downloader static/XHS-Downloader.js: extractNotesInfo(0).
// Project its public card fields, without copying share tokens or cover URLs.
export function xhsProfilePageState(){
 const rows=window.__INITIAL_STATE__?.user?.notes?._rawValue?.[0];
 return {available:Array.isArray(rows),cards:Array.isArray(rows)?rows.filter(row=>row?.noteCard).map(row=>({id:row.id,title:row.noteCard.displayTitle,author:row.noteCard.user?.nickName})):[]};
}

export function xhsProfileSnapshot(state){
 if(state?.available!==true)return {items:[],reason:'state_unavailable',unidentified:0,observed:0};
 if(!Array.isArray(state.cards))throw Error('profile_structure_invalid');
 if(!state.cards.length)return {items:[],reason:'empty_snapshot',unidentified:0,observed:0};
 const unidentified=state.cards.filter(row=>!row||typeof row.id!=='string'||!/^[a-f0-9]{24}$/.test(row.id)).length;
 if(unidentified)return {items:[],reason:'missing_identity',unidentified,observed:state.cards.length};
 const items=new Map();
 for(const row of state.cards)items.set(row.id,{id:row.id,identity:'platform_response',identitySource:'page_initial_state',title:typeof row.title==='string'?row.title.slice(0,400):'账号作品',author:typeof row.author==='string'?row.author.slice(0,120):'',text:'',url:null,comments:[]});
 return {items:[...items.values()],reason:null,unidentified:0,observed:state.cards.length};
}

export async function collectXhsProfile(page,input,{isAborted=()=>false,visitorEvidence,onVisitorCheck}={}){
 const request=collectorRequest(input);
 if(request.platform!=='xhs'||request.operation!=='profile')throw Error('invalid_profile');
 const identifier=new URL(request.url).pathname.split('/').filter(Boolean).at(-1),items=new Map(),pages=[];
 let stopReason='page_limit',scrolls=0;
 const guard=async()=>{
  if(isAborted())throw Error('aborted');
  await checkXhsVisitor(page,{...visitorEvidence,onCheck:onVisitorCheck});
 };
 for(let index=0;index<request.maxPages;index++){
  if(isAborted())throw Error('aborted');
  const location=new URL(page.url());
  if(location.pathname==='/website-login/error'){
   stopReason=platformPageFailure('xhs',page.url(),await page.locator('body').innerText({timeout:5000}))?.code??'page_changed';break;
  }
  if(location.protocol!=='https:'||location.port||!['www.xiaohongshu.com','xiaohongshu.com','www.rednote.com'].includes(location.hostname)||location.pathname.replace(/\/$/,'')!=='/user/profile/'+identifier){stopReason='page_changed';break}
  await guard();
  const snapshot=xhsProfileSnapshot(await page.evaluate(xhsProfilePageState));
  let added=0;
  for(const item of snapshot.items){if(!items.has(item.id))added++;items.set(item.id,item)}
  pages.push({observedItems:snapshot.observed,added,unidentified:snapshot.unidentified,accepted:snapshot.reason===null});
  if(snapshot.reason){stopReason=snapshot.reason;break}
  if(!added){stopReason='no_new_items';break}
  if(index+1<request.maxPages){
   await guard();await page.mouse.wheel(0,page.viewportSize()?.height??900);scrolls++;
   await page.waitForTimeout(1500);
  }
 }
 if(isAborted())throw Error('aborted');
 if(!['page_changed','platform_network_restricted'].includes(stopReason))await guard();
 const explanations={state_unavailable:'主页作品列表尚未取得。',empty_snapshot:'本次页面列表为空，不能判断账号没有作品。',missing_identity:'页面作品编号缺失或格式不匹配，未猜测编号。',no_new_items:'普通滚动后未取得新增编号，不能判断已经读完。',page_changed:'页面已离开目标主页，本次读取停止。',platform_network_restricted:'平台提示研究网络受限，本次读取停止。'};
 return {status:items.size?'partial':'blocked',kind:'profile',data:{items:[...items.values()],coverage:items.size?'partial':'unavailable',identitySource:'page_initial_state',pagination:{pages,scrolls,stopReason}},warnings:[`本次只保留公开页面提供的可核验作品编号，完整主页与真实分页尚未通过。${explanations[stopReason]??'已达到本次读取范围。'}`],diagnostics:[{xhsProfile:{pages,scrolls,stopReason}}]};
}
