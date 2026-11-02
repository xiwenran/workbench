import test from 'node:test';
import assert from 'node:assert/strict';
import {probePublicComments,probePublicProfile} from './public-comments.mjs';
const id='7692693299932548371',user='MS4wLjABsynthetic';
function fixture(rows){
 const calls=[];
 return {calls,request:{async get(url){calls.push(new URL(url));const data=rows.shift();
  if(!data)throw Error('Unexpected extra request');
  return {status:()=>data.httpStatus??200,body:async()=>Buffer.from(typeof data.body==='string'?data.body:JSON.stringify(data.body))};
 }}};
}
test('missing lists and unknown pagination do not prove completion',async()=>{
 const context=fixture([{body:{status_code:0}}]);
 const result=await probePublicProfile(context,user);
 assert.equal(result.paginationPassed,false);assert.equal(result.pages[0].state,'missing_success_list');
 assert.equal(result.pages[0].hasMore,undefined);assert.equal(context.calls.length,1);
});
test('profile paging requires new matching identities',async()=>{
 const context=fixture([
  {body:{status_code:0,aweme_list:[{aweme_id:id,author:{sec_uid:user}}],has_more:1,max_cursor:123}},
  {body:{status_code:0,aweme_list:[{aweme_id:id,author:{sec_uid:user}}],has_more:1,max_cursor:124}}
 ]);
 const result=await probePublicProfile(context,user);
 assert.equal(result.unique,1);assert.equal(result.paginationPassed,false);
 assert.equal(context.calls[1].searchParams.get('max_cursor'),'123');
});
test('wrong comment ownership stops before probing replies',async()=>{
 const context=fixture([{body:{status_code:0,comments:[{aweme_id:'0000000000',cid:'parent',text:'synthetic',reply_comment_total:1}]}}]);
 const [result]=await probePublicComments(context,[id]);
 assert.equal(result.pages[0].state,'identity_mismatch');assert.equal(context.calls.length,1);
});
test('reply denial remains failed evidence, not zero replies',async()=>{
 const context=fixture([
  {body:{status_code:0,comments:[{aweme_id:id,cid:'parent',text:'synthetic',reply_comment_total:2}]}},
  {httpStatus:403,body:'denied'}
 ]);
 const [result]=await probePublicComments(context,[id]);
 assert.equal(result.reply.httpStatus,403);assert.equal(result.reply.count,undefined);
 assert.equal(result.pages[0].hasMore,null);assert.equal(context.calls.length,2);
});
