import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publishingAcceptance} from './publishing-acceptance.js';
import type {PublishingRecord} from './browser-publishing.js';
import {publishingSubmissionCodes} from './publishing-submission.js';
const postId='a'.repeat(24),sha='b'.repeat(64);
function record():PublishingRecord{return {schemaVersion:1,task:{schemaVersion:1,taskId:'acceptance',platform:'xiaohongshu',channel:'bitbrowser',profileId:'profile',accountId:'account',title:'标题',content:'正文',images:['/fixture/image.png']},digest:'digest',imageHashes:[sha],status:'published',updatedAt:new Date().toISOString(),submissionReceipt:{source:'observed-create-response',postId,requestId:'request'},submissionLog:Object.entries(publishingSubmissionCodes).map(([stage,code])=>({stage,code,at:'2026-10-28T00:00:00.000Z'})) as PublishingRecord['submissionLog'],evidence:{status:'published',source:'public-note',postId,url:`https://www.xiaohongshu.com/explore/${postId}`,accountId:'account',title:'标题',content:'正文',imageCount:1,imageHashes:[sha]}};}
test('acceptance requires complete automatic evidence, never status alone',()=>{
 assert.equal(publishingAcceptance(record()).status,'automatic-evidence-complete');
 for(const key of ['submissionReceipt','submissionLog','evidence'] as const){const r=record();delete r[key];assert.equal(publishingAcceptance(r).status,'incomplete');}
});
test('manual success, old post, altered text and wrong image cannot count as automatic',()=>{
 const manual=record();manual.manualPublication={} as any;assert.equal(publishingAcceptance(manual).status,'incomplete');
 for(const change of [{postId:'c'.repeat(24)},{content:' 正文'},{imageHashes:['c'.repeat(64)]},{accountId:'other'}]){const r=record();Object.assign(r.evidence!,change);assert.equal(publishingAcceptance(r).status,'incomplete');}
});
test('missing pointer and malformed trace fail while request/release race order is accepted',()=>{
 const r=record();r.submissionLog!.splice(2,1);assert.equal(publishingAcceptance(r).checks.completeSubmissionTrace,false);
 const race=record();[race.submissionLog![2],race.submissionLog![3]]=[race.submissionLog![3]!,race.submissionLog![2]!];assert.equal(publishingAcceptance(race).status,'automatic-evidence-complete');
 const invalid=record();invalid.submissionLog![3]!.at='invalid';assert.equal(publishingAcceptance(invalid).status,'incomplete');
});
test('pixel evidence cannot hide missing images or malformed digests',()=>{
 const r=record();r.task.images.push('/fixture/second.png');Object.assign(r.evidence!,{imageCount:2,imageHashes:['c'.repeat(64)],imageIdentities:[{sha256:'c'.repeat(64),pixelSha256:'d'.repeat(64),width:1,height:1}]});
 r.preview={imageIdentities:[{sha256:sha,pixelSha256:'d'.repeat(64),width:1,height:1}]} as any;
 assert.equal(publishingAcceptance(r).checks.publicImages,false);
 const malformed=record();malformed.imageHashes=['bad'];Object.assign(malformed.evidence!,{imageHashes:['bad']});assert.equal(publishingAcceptance(malformed).checks.publicImages,false);
});
