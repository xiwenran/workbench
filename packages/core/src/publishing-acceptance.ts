import type {PublishingRecord} from './browser-publishing.js';
import {samePublishingImages} from './publishing-image-evidence.js';
import {publishingContentsEqual} from './publishing-text-evidence.js';
import {normalizeSubmissionProgress,type PublishingSubmissionStage} from './publishing-submission.js';

/** Read-only evidence assessment. This function never connects to a browser or submits content. */
export function publishingAcceptance(record:PublishingRecord) {
  const receipt=record.submissionReceipt,evidence=record.evidence;
  const automatic=record.task.channel==='bitbrowser'&&!record.manualPublication;
  const received=automatic&&receipt?.source==='observed-create-response'&&/^[a-f0-9]{24}$/.test(receipt.postId)&&!!receipt.requestId;
  let trace=false;
  const log=record.submissionLog||[],start=log.findLastIndex(e=>e.stage==='validated');
  if(start>=0)try{
    const stages=new Set<PublishingSubmissionStage>();let lastTime=-Infinity;
    for(const event of log.slice(start)){
      const time=Date.parse(event.at);if(!Number.isFinite(time)||time<lastTime)throw Error('invalid chronology');
      normalizeSubmissionProgress(event,stages,'bitbrowser');stages.add(event.stage);lastTime=time;
    }
    trace=stages.size===5;
  }catch{trace=false;}
  let metadata=false,images=false;
  if(received&&evidence?.status==='published'&&evidence.source==='public-note'){
    metadata=evidence.postId===receipt.postId&&evidence.url===`https://www.xiaohongshu.com/explore/${receipt.postId}`&&evidence.accountId===record.task.accountId&&evidence.title===record.task.title&&evidence.imageCount===record.task.images.length&&publishingContentsEqual(record.task.content,evidence.content);
    const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
    const count=record.task.images.length,validHashes=(value:unknown):value is string[]=>Array.isArray(value)&&value.length===count&&value.every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h));
    images=validHashes(record.imageHashes)&&validHashes(evidence.imageHashes)&&(same(evidence.imageHashes,record.imageHashes)
      || !!(record.preview?.imageIdentities?.length===count&&evidence.imageIdentities?.length===count&&same(record.preview.imageIdentities.map(i=>i.sha256),record.imageHashes)&&same(evidence.imageIdentities.map(i=>i.sha256),evidence.imageHashes)&&samePublishingImages(record.preview.imageIdentities,evidence.imageIdentities)));
  }
  const checks={automatic,createReceipt:!!received,completeSubmissionTrace:trace,publicMetadata:metadata,publicImages:images,published:record.status==='published'};
  return {taskId:record.task.taskId,status:Object.values(checks).every(Boolean)?'automatic-evidence-complete' as const:'incomplete' as const,checks,
    missing:Object.entries(checks).filter(([,passed])=>!passed).map(([name])=>name),browserConnected:false,filesUploaded:false,contentSubmitted:false};
}
