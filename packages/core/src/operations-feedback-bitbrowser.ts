import {BitBrowserClient,type BitBrowserOptions} from './publishing-bitbrowser.js';
import {PublishingCdp,type PublishingPage} from './publishing-cdp.js';
import {PublishingLedger} from './publishing-ledger.js';
import {PublishingSafetyStop} from './publishing-safety.js';
import {creatorAccount} from './publishing-xiaohongshu.js';
import type {SourceBatch} from './operations-feedback.js';
import {timestamp} from './operations-feedback-import.js';

// Observed creator-center glyph identities. Unknown icons never inherit a positional meaning.
export const feedbackMetricIcons:Record<string,string>={
 bc96edddc9052d82c6f6f675b1e2f4a1832e84e21ad80805ab5bd34f5b7f3076:'views',
 bfa6b795e5d9adb4623fe90554ebb6f57586e7203aa3959db88e9290a845640e:'comments',
 fe89cf12713f3b4b22e7bed501ef0d0eaca5db4976bcf9a926caec78bd5a2421:'likes',
 '5b211983e130908f616684b6b23c1f243b71304d771b19c99e6a537b0af822a6':'saves',
 '780bcee11f33ac3dd75ba3f2b528631627e97f9ea7c952f5f618d6ce08c68398':'shares'
};
interface RawCard {postId:string;title:string;publishedAt:string;stats:{icon:string;text:string}[];status:string;visibility:string}
interface RawPage {accountId:string;total:number;rows:RawCard[]}
export function feedbackManagerExpression(accountId:string) {
 return `(async()=>{
  const accountId=(${creatorAccount});
  if(location.origin!=='https://creator.xiaohongshu.com'||location.pathname!=='/new/note-manager'||accountId!==${JSON.stringify(accountId)})throw Error('identity');
  const total=document.body.innerText.match(/(?:^|\\n)全部\\s*(\\d+)(?:\\n|$)/)?.[1];
  if(total===undefined)return null;
  if(Number(total)===0&&!/暂无笔记|还没有发布|暂无作品/.test(document.body.innerText))return null;
  const rows=await Promise.all([...document.querySelectorAll('.note-card')].map(async card=>{
    const impression=JSON.parse(card.getAttribute('data-impression')||'null');
    const postId=impression?.noteTarget?.type==='NoteTarget'?impression.noteTarget.value?.noteId:'';
    const title=card.querySelector('.note-card__title')?.textContent;
    const publishedAt=card.innerText.match(/(?:^|\\n)(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)(?:\\n|$)/)?.[1];
    const stats=await Promise.all([...card.querySelectorAll('.note-card__stat')].map(async item=>{
      const svg=item.querySelector('svg'),span=item.querySelector('span');if(!svg||!span)throw Error('metric structure');
      const signature=JSON.stringify([...svg.children].map(n=>[n.tagName,...['d','cx','cy','r','points'].map(k=>n.getAttribute(k))]));
      const icon=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(signature)))].map(b=>b.toString(16).padStart(2,'0')).join('');
      return {icon,text:span.textContent};
    }));
    return {postId,title,publishedAt,stats,status:/审核中/.test(card.innerText)?'审核中':/未通过/.test(card.innerText)?'未通过':'列表未标注',visibility:/仅自己可见/.test(card.innerText)?'仅自己可见':'列表未标注'};
  }));
  if(Number(total)>0&&!rows.length)return null;
  return {accountId,total:Number(total),rows};
 })()`;
}
export function parseBitbrowserFeedbackPage(raw:unknown,accountId:string):RawPage {
 const page=raw as RawPage;
 if(!page||page.accountId!==accountId||!Number.isSafeInteger(page.total)||page.total<0||page.total>1000||!Array.isArray(page.rows)||page.rows.length>1000||page.rows.length>page.total)throw Error('小红书列表账号、总数或结构无法核对，未保存');
 const ids=new Set<string>();
 for(const row of page.rows){
  if(!row||!(/^[a-f0-9]{24}$/.test(row.postId))||ids.has(row.postId)||typeof row.title!=='string'||!row.title.trim()||row.title.length>500||typeof row.publishedAt!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(row.publishedAt)||!Array.isArray(row.stats)||row.stats.length>20)throw Error('小红书作品编号、标题或时间结构变化，未保存');
  ids.add(row.postId);const metrics=new Set<string>();
  timestamp(row.publishedAt.replace(' ','T')+':00+08:00','发布时间');
  for(const item of row.stats){const key=feedbackMetricIcons[item?.icon];if(!key||metrics.has(key)||typeof item.text!=='string'||!(/^(?:--?|暂无|(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:万|亿|[kKmM])?)$/.test(item.text.trim())))throw Error('小红书指标图标或数字格式未能核对，未保存');metrics.add(key);}
  if(!metrics.size||!['审核中','未通过','列表未标注'].includes(row.status)||!['仅自己可见','列表未标注'].includes(row.visibility))throw Error('小红书指标或可见性信息无法核对，未保存');
 }
 return page;
}
export interface BitFeedbackBinding {profileId:string;bindingKey:string;connection?:Pick<BitBrowserOptions,'address'|'apiKey'>}
export class BitBrowserFeedbackClient {
 constructor(private options:{resolveBinding(projectId:string,accountId:string):Promise<BitFeedbackBinding>;ledger?:PublishingLedger;connect?:(binding:BitFeedbackBinding)=>Promise<PublishingCdp>}){}
 async fetchContents(input:{projectId:string;platform:'xhs';platformAccountId:string;expectedBindingKey?:string;signal?:AbortSignal}):Promise<SourceBatch> {
  if(input.platform!=='xhs'||!(/^[a-f0-9]{24}$/.test(input.platformAccountId)))throw Error('比特运营数据当前仅支持已绑定的小红书账号');
  const binding=await this.options.resolveBinding(input.projectId,input.platformAccountId);
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(binding.profileId)||!(/^[a-f0-9]{64}$/.test(binding.bindingKey)))throw Error('比特账号绑定无效');
  if(input.expectedBindingKey&&binding.bindingKey!==input.expectedBindingKey)throw Object.assign(Error('比特账号绑定已变化，请重新取数核对，原计划停止'),{code:'BINDING_CHANGED'});
  const check=()=>{if(input.signal?.aborted)throw Error('比特数据读取已取消');};check();
  const ledger=this.options.ledger??new PublishingLedger();
  return ledger.withAccount('xiaohongshu',input.platformAccountId,async()=>{
   check();const cdp=await (this.options.connect?.(binding)??PublishingCdp.connect(await new BitBrowserClient(binding.connection).open(binding.profileId)));
   let page:PublishingPage|undefined,preserve=false;
   const abort=()=>{void page?.closeOwnTab().catch(()=>undefined);cdp.close();};input.signal?.addEventListener('abort',abort,{once:true});
   try{
    check();page=await cdp.page();
    const readList=async()=>{
    await page!.navigate('https://creator.xiaohongshu.com/new/note-manager?source=official');
    const uid=await page!.wait<string>(creatorAccount);if(uid!==input.platformAccountId)throw new PublishingSafetyStop('identity');
    const expression=feedbackManagerExpression(input.platformAccountId),rows=new Map<string,RawCard>();let total:number|undefined,passes=0;
    while(passes++<101){
     check();const current=parseBitbrowserFeedbackPage(await page!.wait<RawPage>(expression),input.platformAccountId);
     if(total!==undefined&&total!==current.total)throw Error('读取期间作品总数变化，请重新核对，未保存部分结果');total=current.total;
     for(const row of current.rows)rows.set(row.postId,row);
     if(rows.size===total)break;
     if(rows.size>total)throw Error('作品列表数量异常，未保存');
     const signature=current.rows.map(r=>r.postId).join(',');
     await page!.assertSafe();
     const scrolled=await page!.evaluate<boolean>(`(()=>{const card=document.querySelector('.note-card');for(let p=card?.parentElement;p;p=p.parentElement){if(/auto|scroll/.test(getComputedStyle(p).overflowY)&&p.scrollHeight>p.clientHeight){p.scrollTo({top:p.scrollHeight,behavior:'instant'});return true;}}return false;})()`);
     if(!scrolled)throw Error('列表尚未读全且找不到正常滚动区域，未保存部分结果');
     await page!.wait(`(${expression}).then(p=>p&&p.rows.map(r=>r.postId).join(',')!==${JSON.stringify(signature)})`,8000);
    }
    check();if(total===undefined||rows.size!==total)throw Error('已达到读取范围，未保存部分结果');
    return {rows,passes};
    };
    const first=await readList(),second=await readList();
    const stable=(rows:Map<string,RawCard>)=>JSON.stringify([...rows.values()].map(r=>[r.postId,r.title,r.publishedAt,r.status,r.visibility]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    if(stable(first.rows)!==stable(second.rows))throw Error('作品集合在读取期间变化，未保存部分结果');
    const rows=second.rows,passes=first.passes+second.passes;
    await page.assertSafe();if(await page.evaluate(creatorAccount)!==input.platformAccountId)throw new PublishingSafetyStop('identity');
    if((await this.options.resolveBinding(input.projectId,input.platformAccountId)).bindingKey!==binding.bindingKey)throw Object.assign(Error('比特绑定在读取期间变化，未保存'),{code:'BINDING_CHANGED'});
    const output=[...rows.values()].map(row=>{const metrics:Record<string,string|null>={views:null,comments:null,likes:null,saves:null,shares:null};for(const item of row.stats)metrics[feedbackMetricIcons[item.icon]!]=/^--?$|^暂无$/.test(item.text.trim())?null:item.text.trim();return {postId:row.postId,title:row.title,url:`https://www.xiaohongshu.com/explore/${row.postId}`,published_at:timestamp(row.publishedAt.replace(' ','T')+':00+08:00','发布时间'),...metrics,platformStatus:row.status,visibility:row.visibility};});
    const text=JSON.stringify(output);if(Buffer.byteLength(text)>2_000_000)throw Error('比特数据超过单次大小限制，未保存');
    return {text,observedAt:new Date().toISOString(),fileName:'比特-小红书作品累计.json',coverage:`创作者中心全部列表当前 ${rows.size} 篇，${passes} 次列表读取；包含私密及待审核等列表作品，不代表全部公开或完整历史。仅保存页面已显示的累计指标，未取得项保持缺失。`,bindingKey:binding.bindingKey};
   }catch(error){if(error instanceof PublishingSafetyStop){preserve=true;await ledger.pause('xiaohongshu',input.platformAccountId,error.message);}if(input.signal?.aborted)throw Error('比特数据读取已取消');if(error instanceof PublishingSafetyStop||error instanceof Error&&'code' in error&&error.code==='BINDING_CHANGED')throw error;throw Error('比特作品数据未能完整读取，请检查账号、页面或连接；原数据保留');}
   finally{input.signal?.removeEventListener('abort',abort);if(page&&!preserve&&!input.signal?.aborted)await page.closeOwnTab().catch(()=>undefined);cdp.close();}
  });
 }
}
