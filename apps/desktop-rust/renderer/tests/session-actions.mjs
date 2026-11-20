import { readFile } from 'node:fs/promises';
import { strict as assert } from 'node:assert';
const reads=[], writes=[], deletes=[], patches=[], subscriptions=[], backupConfirmations=[], restoreConfirmations=[], gitConfirmations=[], markup=new Map(), textByElement=new Map();
let composer;
let wasm;
const read=(ptr,len)=>new TextDecoder().decode(new Uint8Array(wasm.memory.buffer,ptr,len));
const upload=(value,callback)=>{
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  const ptr=wasm.allocate(bytes.length);
  new Uint8Array(wasm.memory.buffer,ptr,bytes.length).set(bytes);
  callback(ptr,bytes.length);
};
wasm=(await WebAssembly.instantiate(await readFile(process.argv[2]),{workbench_dom:{
  set_text(k,p,l){textByElement.set(k,read(p,l));}, pick_directory(){},
  set_markup(k,p,l){markup.set(k,read(p,l));},
  get(p,l,id){reads.push([read(p,l),id]);},
  subscribe_events(p,l,generation){subscriptions.push([read(p,l),generation]);},
  set_composer(p,l){composer=JSON.parse(read(p,l));},
  post(p,l,b,s,id){writes.push([read(p,l),JSON.parse(read(b,s)),id]);},
  confirm_github_backup(p,l,id){backupConfirmations.push([JSON.parse(read(p,l)),id]);},
  restore_github_backup(p,l,id){restoreConfirmations.push([JSON.parse(read(p,l)),id]);},
  workspace_git_action(p,l,id){gitConfirmations.push([JSON.parse(read(p,l)),id]);},
  put(){},
  patch(p,l,b,s,id){patches.push([read(p,l),JSON.parse(read(b,s)),id]);},
  delete_request(p,l,id){deletes.push([read(p,l),id]);},
}})).instance.exports;
const thread='00000000-0000-4000-8000-000000000001';
wasm.start();
const recovery = reads.find(([url])=>url==='/api/conversations/recovery')[1];
upload([{id:'legacy-review',threadId:thread,title:'<旧会话>',reason:'核对上次进度'}],(p,l)=>wasm.receive(recovery,200,p,l));
assert.match(markup.get(12), /查看待恢复会话（1）/);
assert.match(markup.get(12), /data-thread="00000000-0000-4000-8000-000000000001">&lt;旧会话&gt;/);
assert.match(markup.get(12), /data-dismiss-recovery="legacy-review"/);
upload(['legacy-review'],(p,l)=>wasm.dismiss_recovery(p,l));
upload(['legacy-review'],(p,l)=>wasm.dismiss_recovery(p,l));
assert.equal(writes.length, 1);
assert.deepEqual(writes[0].slice(0,2), ['/api/conversations/recovery/dismiss',{ids:['legacy-review'],confirmed:true}]);
upload({dismissed:['legacy-review']},(p,l)=>wasm.receive(writes[0][2],200,p,l));
assert.equal(reads.at(-1)[0], '/api/conversations/recovery');
writes.length = 0;
upload([],(p,l)=>wasm.receive(recovery,200,p,l));
assert.equal(markup.get(12), '');
upload({},(p,l)=>wasm.receive(recovery,503,p,l));
assert.match(markup.get(12), /data-recheck-recovery/);
wasm.load_recovery();
assert.equal(reads.at(-1)[0], '/api/conversations/recovery');
upload({threads:[{id:thread,name:'<课堂样本>'}]},(p,l)=>wasm.receive(reads.find(([url])=>url==='/api/conversations')[1],200,p,l));
assert.match(markup.get(3),/&lt;课堂样本&gt;/);
assert.match(markup.get(3),/data-action="archive"/);
wasm.load_archived_threads();
upload({threads:[{id:thread,name:'归档样本'}]},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(8),/data-action="restore"/);
upload({id:thread,action:'archive',confirmed:true},(p,l)=>wasm.manage_thread(p,l));
assert.deepEqual(writes[0].slice(0,2),[`/api/conversations/${thread}/native/archive`,{confirmed:true}]);
upload({},(p,l)=>wasm.receive(writes[0][2],200,p,l));
assert.deepEqual(reads.slice(-2).map(([url])=>url),['/api/conversations?scan=1','/api/conversations?archived=1&scan=1']);
assert.equal(subscriptions.length, 1, 'refresh must keep the active event stream');
const [eventUrl, generation] = subscriptions[0];
assert.equal(eventUrl, `/api/conversations/${thread}/events?recent=1`);
const receiveHistory = (id, turns, link = null, state = {}) => {
  const request = reads.findLast(([url]) => url === `/api/conversations/${id}?recent=1`)[1];
  upload({thread:{id,status:state.status},turns,link,ownedTurn:state.ownedTurn,turnQueue:state.turnQueue,compacting:state.compacting,
    legacySendPolicy:state.legacySendPolicy,legacySendUnavailable:state.legacySendUnavailable,
    legacyWechatTextOnly:state.legacyWechatTextOnly,nextCursor:state.nextCursor}, (ptr, len) => wasm.receive(request, 200, ptr, len));
};
receiveHistory(thread, []);
const emit = (generation, method, sequence, params) => upload({method, sequence, epoch:'test', params},
  (ptr, len) => wasm.receive_event(generation, ptr, len));
const delta = {threadId:thread,turnId:'one',itemId:'answer',delta:'连续'};
emit(generation, 'item/agentMessage/delta', 1, delta);
emit(generation, 'item/agentMessage/delta', 1, delta);
emit(generation, 'item/agentMessage/delta', 2, {...delta, delta:'回复'});
assert.match(markup.get(10), /连续回复/);
assert.doesNotMatch(markup.get(10), /连续连续/);
emit(generation, 'turn/completed', 3, {threadId:thread, turn:{id:'one'}});
receiveHistory(thread, [{id:'one',status:'completed',items:[{id:'answer',type:'agentMessage',text:'连续回复<workbench-lark>private</workbench-lark>'}]}]);
assert.equal(markup.get(10), '');
assert.match(markup.get(4), /连续回复/);
assert.doesNotMatch(markup.get(4), /private/);
const next = '00000000-0000-4000-8000-000000000002';
const nextBytes = new TextEncoder().encode(next);
const nextPtr = wasm.allocate(nextBytes.length);
new Uint8Array(wasm.memory.buffer,nextPtr,nextBytes.length).set(nextBytes);
wasm.open_thread(nextPtr, nextBytes.length);
receiveHistory(next, []);
emit(generation, 'item/agentMessage/delta', 4, {...delta,threadId:next,delta:'旧连接'});
assert.equal(markup.get(10), '');
const [,current] = subscriptions.at(-1);
emit(current, 'item/agentMessage/delta', 1, {...delta,threadId:next,delta:'新连接'});
assert.match(markup.get(10), /新连接/);
const beforeGap = reads.length;
emit(current, 'conversation/eventsGap', 8, {threadId:next,reloadRecent:true});
assert.equal(markup.get(10), '');
assert.equal(reads.length, beforeGap + 1);
assert.equal(reads.at(-1)[0], `/api/conversations/${next}?recent=1`);
const approval = {requestId:'session/fixture',connectionNonce:'test',method:'item/commandExecution/requestApproval',
  params:{threadId:next,command:'echo <quoted>',availableDecisions:['decline','accept']}};
emit(current, 'conversation/approvalSnapshot', 9, {threadId:next, requests:[approval]});
assert.match(markup.get(11), /echo &lt;quoted&gt;/);
assert.match(markup.get(11), /批准本次/);
const count = writes.length;
wasm.respond_to_approval(generation, 1, 1);
assert.equal(writes.length, count);
wasm.respond_to_approval(current, 1, 0);
assert.equal(writes.length, count + 1);
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${next}/approvals/session%2Ffixture`,{connectionNonce:'test',decision:'decline'}]);
assert.match(markup.get(11), / disabled/);
wasm.respond_to_approval(current, 1, 1);
assert.equal(writes.length, count + 1);
upload({error:'审批已失效'},(p,l)=>wasm.receive(writes.at(-1)[2],400,p,l));
assert.match(markup.get(11), /审批已失效/);
emit(current, 'conversation/approvalSnapshot', 10, {threadId:next, requests:[]});
assert.equal(markup.get(11), '');
emit(current, 'conversation/approvalSnapshot', 11, {threadId:next, requests:[{
  requestId:'limited',connectionNonce:'test',method:'item/fileChange/requestApproval',
  params:{threadId:next,availableDecisions:['decline']}
}]});
assert.doesNotMatch(markup.get(11), /批准本次/);
assert.match(markup.get(11), /拒绝/);
emit(current, 'conversation/approvalSnapshot', 12, {threadId:next, requests:[{
  requestId:'permissions',connectionNonce:'test',method:'item/permissions/requestApproval',
  params:{threadId:next,permissions:{network:{enabled:true}}}
}]});
const permissionKey = Number(markup.get(11).match(/data-approval="(\d+)"/)[1]);
wasm.respond_to_approval(current, permissionKey, 1);
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${next}/approvals/permissions`,{
  connectionNonce:'test',permissions:{network:{enabled:true}},scope:'turn'
}]);
upload({ok:true},(p,l)=>wasm.receive(writes.at(-1)[2],200,p,l));
assert.equal(markup.get(11), '');
const submitForm = fields => {
  const key = Number(markup.get(11).match(/data-approval-form="(\d+)"/)[1]);
  upload(fields, (p,l) => wasm.submit_approval_form(current, key, p, l));
};
emit(current, 'conversation/approvalSnapshot', 13, {threadId:next, requests:[{
  requestId:'question',connectionNonce:'test',method:'item/tool/requestUserInput',params:{threadId:next,questions:[
    {id:'plan',question:'方案 <哪一个>',options:[{label:'方案 A'}]},
    {id:'detail',question:'补充内容',isOther:true,isSecret:true,options:[{label:'默认'}]},
  ]}
}]});
assert.match(markup.get(11), /方案 &lt;哪一个&gt;/);
assert.match(markup.get(11), /type="password"/);
const incompleteQuestion = writes.length;
submitForm({choice0:'0',choice1:'other'});
assert.equal(writes.length, incompleteQuestion);
submitForm({choice0:'0',choice1:'other',answer1:'测试答复'});
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${next}/approvals/question`,{
  connectionNonce:'test',answers:{plan:{answers:['方案 A']},detail:{answers:['测试答复']}}
}]);
assert.doesNotMatch(markup.get(11), /测试答复/);
upload({ok:true},(p,l)=>wasm.receive(writes.at(-1)[2],200,p,l));
emit(current, 'conversation/approvalSnapshot', 14, {threadId:next, requests:[{
  requestId:'mcp-form',connectionNonce:'test',method:'mcpServer/elicitation/request',params:{threadId:next,mode:'form',
    requestedSchema:{type:'object',required:['count','enabled','region'],properties:{
      count:{type:'integer',minimum:1},enabled:{type:'boolean'},region:{type:'string',oneOf:[{const:'cn',title:'中国'}]}
    }}}
}]});
assert.match(markup.get(11), /中国/);
const invalidMcp = writes.length;
submitForm({field0:'0',field1:'false',field2:'0'});
assert.equal(writes.length, invalidMcp);
submitForm({field0:'2',field1:'false',field2:'0'});
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${next}/approvals/mcp-form`,{
  connectionNonce:'test',action:'accept',content:{count:2,enabled:false,region:'cn'}
}]);
const preview = `确认本次写入？\n${'补丁内容\n'.repeat(20000)}<完整结尾>`;
emit(current, 'conversation/approvalSnapshot', 15, {threadId:next, requests:[{
  requestId:'write-preview',connectionNonce:'test',method:'item/tool/requestUserInput',
  params:{threadId:next,questions:[{id:'echo_write_'+'a'.repeat(64),header:'写入审批',question:preview,
    options:[{label:'拒绝本次写入（推荐）'},{label:'批准本次写入'}]}]}
}]});
assert.match(markup.get(11), /<pre class="write-preview">确认本次写入？\n/);
assert.match(markup.get(11), /&lt;完整结尾&gt;<\/pre>/);
const transferText = (text, callback) => {
  const bytes = new TextEncoder().encode(text);
  const pointer = wasm.allocate(bytes.byteLength);
  new Uint8Array(wasm.memory.buffer,pointer,bytes.byteLength).set(bytes);
  callback(pointer, bytes.byteLength);
};
const directory = '/fixture/课堂';
upload({directories:[{cwd:directory,name:'课堂',status:'available'}]}, (p,l)=>wasm.receive(reads.find(([url])=>url==='/api/conversations/directories')[1],200,p,l));
assert.match(markup.get(6), /新建只读会话/);
const createCount = writes.length;
transferText(directory, (p,l)=>wasm.create_conversation(p,l));
transferText(directory, (p,l)=>wasm.create_conversation(p,l));
assert.equal(writes.length, createCount + 1);
assert.deepEqual(writes.at(-1).slice(0,2), ['/api/conversations',{cwd:directory}]);
const created = '00000000-0000-4000-8000-000000000010';
upload({thread:{id:created},link:{rustReadOnly:true}}, (p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
assert.equal(composer.enabled, true);
const send = submission => transferText(submission, (p,l)=>wasm.send_draft(p,l));
const submission = '00000000-0000-4000-8000-000000000011';
const retry = '00000000-0000-4000-8000-000000000012';
transferText('真实输入框内容', (p,l)=>wasm.set_draft(p,l));
const draftSnapshot = reads.find(([url])=>url==='/api/conversations/client-state')[1];
const recovered = '00000000-0000-4000-8000-000000000015';
const oldAttachment = {type:'localImage',name:'草稿图片.png',path:'/fixture/outside/草稿图片.png'};
upload({[created]:{draft:'原始内容',controls:{provider:'openai'},attachments:[]},[next]:{draft:'已保存的另一会话草稿'},
  [recovered]:{draft:'恢复的正文',attachments:[oldAttachment]}},
  (p,l)=>wasm.receive(draftSnapshot,200,p,l));
assert.equal(composer.text, '真实输入框内容');
assert.deepEqual(patches.at(-1).slice(0,2), ['/api/conversations/client-state',{
  key:created,previous:'原始内容',draft:'真实输入框内容'
}]);
const firstSave = patches.at(-1)[2];
transferText('最新文字',(p,l)=>wasm.set_draft(p,l));
wasm.flush_drafts();
assert.equal(patches.at(-1)[2], firstSave);
upload({saved:true},(p,l)=>wasm.receive(firstSave,200,p,l));
assert.deepEqual(patches.at(-1)[1],{key:created,previous:'真实输入框内容',draft:'最新文字'});
upload({saved:true},(p,l)=>wasm.receive(patches.at(-1)[2],200,p,l));
transferText('真实输入框内容',(p,l)=>wasm.set_draft(p,l));
send(submission);
const sent = writes.at(-1);
assert.deepEqual(sent.slice(0,2), [`/api/conversations/${created}/turns`,{text:'真实输入框内容',composerText:'真实输入框内容',submissionId:submission}]);
assert.equal(composer.disabled, true);
send(retry);
assert.equal(writes.at(-1)[2], sent[2]);
upload({error:'发送状态待核对'}, (p,l)=>wasm.receive(sent[2],400,p,l));
assert.equal(composer.text, '真实输入框内容');
assert.equal(composer.error, '发送状态待核对');
const pendingSave = patches.at(-1)[2];
send(retry);
assert.equal(writes.at(-1)[1].submissionId, submission);
const confirmed = writes.at(-1)[2];
transferText(next,(p,l)=>wasm.open_thread(p,l));
receiveHistory(next, [], {rustReadOnly:true});
assert.equal(composer.text, '已保存的另一会话草稿');
transferText('另一会话的草稿',(p,l)=>wasm.set_draft(p,l));
upload({turnId:'accepted-fixture'}, (p,l)=>wasm.receive(confirmed,201,p,l));
assert.ok(!patches.some(([,body])=>body.key===created && body.draft===''));
upload({saved:true},(p,l)=>wasm.receive(pendingSave,200,p,l));
assert.ok(patches.some(([,body])=>body.key===created && body.previous==='真实输入框内容' && body.draft===''));
transferText(created,(p,l)=>wasm.open_thread(p,l));
assert.equal(composer.text, '');
transferText(next,(p,l)=>wasm.open_thread(p,l));
assert.equal(composer.text, '另一会话的草稿');
const conflict = patches.findLast(([,body])=>body.key===next);
upload({saved:false,error:'草稿已在别处修改'}, (p,l)=>wasm.receive(conflict[2],409,p,l));
assert.equal(composer.text, '另一会话的草稿');
assert.equal(composer.error, '草稿已在别处修改');
receiveHistory(next, [], {rustReadOnly:true,cwd:'/fixture/project'});
const attachmentSelection = composer.selection;
const picture = {type:'localImage',path:'/fixture/project/课堂.png',name:'课堂.png'};
const updateAttachments = (selection, update) => upload(update,(p,l)=>wasm.change_attachments(selection,p,l));
updateAttachments(attachmentSelection,{files:[picture,picture]});
assert.equal(composer.attachments.length, 1);
assert.match(composer.attachments[0].preview, /file-preview\?path=/);
const outside = {type:'localImage',path:'/fixture/outside/照片.png',name:'照片.png'};
const previewToken = '00000000-0000-4000-8000-000000000016';
updateAttachments(attachmentSelection,{files:[{...outside,previewToken}]});
assert.equal(composer.attachments[1].preview, `/api/conversations/${next}/file-preview?selected=${previewToken}`);
updateAttachments(attachmentSelection,{remove:1});
transferText(created,(p,l)=>wasm.open_thread(p,l));
updateAttachments(attachmentSelection,{files:[picture]});
assert.equal(composer.attachments.length, 0);
transferText(next,(p,l)=>wasm.open_thread(p,l));
assert.equal(composer.attachments.length, 1);
transferText('', (p,l)=>wasm.set_draft(p,l));
send(retry);
const attachmentTurn = writes.at(-1);
assert.deepEqual(attachmentTurn[1].attachments,[picture]);
assert.equal(attachmentTurn[1].text,'');
upload({error:'附件提交未确认'},(p,l)=>wasm.receive(attachmentTurn[2],400,p,l));
assert.equal(composer.attachments.length, 1);
updateAttachments(composer.selection,{remove:0});
assert.equal(composer.attachments.length, 0);
transferText(recovered,(p,l)=>wasm.open_thread(p,l));
receiveHistory(recovered, [], {rustReadOnly:true,cwd:'/fixture/project'});
assert.equal(composer.text, '恢复的正文');
assert.equal(composer.attachments[0].name, oldAttachment.name);
assert.equal(composer.attachments[0].preview, `/api/conversations/${recovered}/file-preview?path=${encodeURIComponent(oldAttachment.path)}`);
updateAttachments(composer.selection,{remove:0});
assert.deepEqual(patches.at(-1)[1], {key:recovered,previous:'恢复的正文',draft:'恢复的正文',attachmentChange:{previous:[oldAttachment],next:[]}});
upload({saved:false,error:'附件已在别处修改'},(p,l)=>wasm.receive(patches.at(-1)[2],409,p,l));
assert.equal(composer.error, '附件已在别处修改');
assert.equal(composer.attachments.length, 0);
upload([{id:'reviewable',threadId:thread,title:'待核对',canReview:true},
  {id:'in-progress',threadId:next,title:'运行中',canReview:false}],(p,l)=>wasm.receive(recovery,200,p,l));
assert.match(markup.get(12), /data-review-recovery="reviewable"/);
assert.doesNotMatch(markup.get(12), /data-review-recovery="in-progress"/);
const beforeReview = writes.length;
transferText('reviewable',(p,l)=>wasm.review_recovery(p,l));
transferText('reviewable',(p,l)=>wasm.review_recovery(p,l));
assert.equal(writes.length, beforeReview + 1);
const review = writes.at(-1);
assert.deepEqual(review.slice(0,2), ['/api/conversations/recovery/reviewable',{confirmed:true,mode:'review'}]);
upload({threadId:thread,turnId:'review-turn'},(p,l)=>wasm.receive(review[2],201,p,l));
assert.deepEqual(reads.slice(-2).map(([url])=>url), [`/api/conversations/${thread}?recent=1`, '/api/conversations/recovery']);
const currentTurn = '00000000-0000-4000-8000-000000000071';
const otherTurn = '00000000-0000-4000-8000-000000000072';
const active = {status:{type:'active'},ownedTurn:{id:currentTurn,canSteer:true}};
receiveHistory(thread, [], {rustReadOnly:true}, active);
assert.equal(composer.canStop, true);
assert.equal(composer.steering, true);
transferText('补充原回合', (p,l)=>wasm.set_draft(p,l));
send('00000000-0000-4000-8000-000000000073');
const steering = writes.at(-1);
assert.equal(steering[0], `/api/conversations/${thread}/steer`);
assert.equal(steering[1].expectedTurnId, currentTurn);
upload({},(p,l)=>wasm.receive(steering[2],0,p,l));
receiveHistory(thread, [], {rustReadOnly:true}, {status:{type:'idle'}});
assert.equal(composer.retrying, true);
send('00000000-0000-4000-8000-000000000074');
const retriedSteer = writes.at(-1);
assert.deepEqual(retriedSteer.slice(0,2), steering.slice(0,2), 'an unclear steer stays bound to the original turn and receipt');
upload({turnId:currentTurn},(p,l)=>wasm.receive(retriedSteer[2],200,p,l));
assert.equal(composer.text, '');
receiveHistory(thread, [], {rustReadOnly:true}, active);
const beforeStop = writes.length;
wasm.stop_turn();
wasm.stop_turn();
assert.equal(writes.length, beforeStop + 1);
const stopping = writes.at(-1);
assert.deepEqual(stopping.slice(0,2), [`/api/conversations/${thread}/interrupt`, {expectedTurnId:currentTurn}]);
receiveHistory(thread, [], {rustReadOnly:true}, {...active,ownedTurn:{id:otherTurn,canSteer:true}});
upload({ok:true},(p,l)=>wasm.receive(stopping[2],200,p,l));
assert.equal(composer.canStop, true, 'an old stop receipt must not hide the next turn');
receiveHistory(thread, [], {rustReadOnly:true}, {status:{type:'active'}});
assert.equal(composer.canStop, false);
assert.equal(composer.steering, false);
receiveHistory(thread, [], {provider:'openai'}, {status:{type:'active'},ownedTurn:{id:otherTurn,canSteer:false}});
assert.equal(composer.enabled, false);
assert.equal(composer.steering, false);
assert.equal(composer.canStop, true);
wasm.stop_turn();
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${thread}/interrupt`, {expectedTurnId:otherTurn}]);
upload({ok:true},(p,l)=>wasm.receive(writes.at(-1)[2],200,p,l));
receiveHistory(thread, [], {rustReadOnly:true}, active);
const queueSubmission = '00000000-0000-4000-8000-000000000078';
transferText('排到下一轮', (p,l)=>wasm.set_draft(p,l));
transferText(queueSubmission,(p,l)=>wasm.queue_draft(p,l));
const queued = writes.at(-1);
assert.equal(queued[0], `/api/conversations/${thread}/queue`);
assert.deepEqual(queued[1], {expectedTurnId:currentTurn,input:{text:'排到下一轮',composerText:'排到下一轮',submissionId:queueSubmission}});
upload({queued:true,id:queueSubmission},(p,l)=>wasm.receive(queued[2],200,p,l));
assert.equal(composer.text, '');
const queuedRow = {id:queueSubmission,expectedTurnId:currentTurn,input:queued[1].input};
receiveHistory(thread, [], {rustReadOnly:true}, {...active,turnQueue:{queued:queuedRow}});
assert.equal(composer.canQueue, false);
transferText('输入框里还有另一份草稿', (p,l)=>wasm.set_draft(p,l));
wasm.cancel_queued_turn();
assert.equal(deletes.at(-1)[0], `/api/conversations/${thread}/queue?id=${queueSubmission}`);
upload({},(p,l)=>wasm.receive(deletes.at(-1)[1],0,p,l));
receiveHistory(thread, [], {rustReadOnly:true}, {...active,turnQueue:{queued:null}});
assert.equal(composer.queue.id, queueSubmission);
wasm.cancel_queued_turn();
assert.equal(deletes.at(-1)[0], `/api/conversations/${thread}/queue?id=${queueSubmission}`);
upload({cancelled:true,queued:{...queuedRow,unconfirmed:true}},(p,l)=>wasm.receive(deletes.at(-1)[1],200,p,l));
assert.equal(composer.text, '输入框里还有另一份草稿');
assert.equal(composer.cancelledQueue.id, queueSubmission);
assert.equal(composer.canRestoreQueue, false);
transferText('', (p,l)=>wasm.set_draft(p,l));
assert.equal(composer.canRestoreQueue, true);
wasm.cancel_queued_turn();
assert.equal(composer.text, '排到下一轮');
assert.equal(composer.queue, null);
receiveHistory(thread, [], {rustReadOnly:true}, {status:{type:'idle'}});
send('00000000-0000-4000-8000-000000000079');
assert.equal(writes.at(-1)[0], `/api/conversations/${thread}/turns`);
assert.equal(writes.at(-1)[1].submissionId, queueSubmission);
const restarted = '00000000-0000-4000-8000-000000000080';
const restartedSubmission = '00000000-0000-4000-8000-000000000081';
const restartedReceipt = {id:restartedSubmission,restorePending:true,unconfirmed:true,
  input:{text:'重开后保留原稿',submissionId:restartedSubmission}};
transferText(restarted,(p,l)=>wasm.open_thread(p,l));
receiveHistory(restarted, [], {rustReadOnly:true}, {status:{type:'idle'},turnQueue:{cancelled:restartedReceipt}});
assert.equal(composer.cancelledQueue.id, restartedSubmission);
const snapshot = reads.find(([url])=>url==='/api/conversations/client-state')[1];
upload({[restarted]:{draft:'重开后保留原稿'}},(p,l)=>wasm.receive(snapshot,200,p,l));
assert.equal(composer.cancelledQueue, null);
assert.equal(composer.retrying, true);
assert.ok(deletes.some(([url])=>url===`/api/conversations/${restarted}/queue?id=${restartedSubmission}&restored=1`));
send('00000000-0000-4000-8000-000000000082');
assert.equal(writes.at(-1)[1].submissionId, restartedSubmission);
upload({turnId:currentTurn},(p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
const olderTurn = {id:currentTurn,status:'completed',items:[{type:'agentMessage',text:'原有回合'}]};
receiveHistory(restarted, [olderTurn], {rustReadOnly:true}, {status:{type:'idle'}});
assert.equal(composer.canCompact, true);
const beforeCompact = writes.length;
wasm.compact_thread();
wasm.compact_thread();
assert.equal(writes.length, beforeCompact+1);
assert.deepEqual(writes.at(-1).slice(0,2), [`/api/conversations/${restarted}/compact`, {}]);
upload({ok:true},(p,l)=>wasm.receive(writes.at(-1)[2],200,p,l));
assert.equal(composer.compacting, true);
const compactReads = reads.length;
emit(subscriptions.at(-1)[1], 'turn/started', 1, {threadId:restarted,turn:{id:otherTurn}});
assert.equal(reads.length, compactReads+1);
receiveHistory(restarted, [olderTurn], {rustReadOnly:true}, {status:{type:'active'},compacting:true,ownedTurn:{id:otherTurn,canSteer:false}});
assert.equal(composer.canStop, true);
assert.equal(composer.steering, false);
receiveHistory(restarted, [olderTurn, {id:otherTurn,status:'completed',items:[{type:'contextCompaction'}]}], {rustReadOnly:true}, {status:{type:'idle'}});
assert.equal(composer.compacting, false);
assert.match(markup.get(4), /原有回合/);
assert.match(markup.get(4), /已压缩会话上下文/);
upload([{id:'ready-legacy',threadId:restarted,title:'原会话',state:'ready',canReview:true}],(p,l)=>wasm.receive(recovery,200,p,l));
assert.match(markup.get(12), /data-continue-recovery="ready-legacy">继续任务/);
assert.doesNotMatch(markup.get(12), /data-review-recovery="ready-legacy"/);
transferText('ready-legacy',(p,l)=>wasm.continue_recovery(p,l));
assert.deepEqual(writes.at(-1).slice(0,2), ['/api/conversations/recovery/ready-legacy',{confirmed:true,mode:'continue'}]);
const legacyInput = '00000000-0000-4000-8000-000000000083';
transferText(legacyInput,(p,l)=>wasm.open_thread(p,l));
receiveHistory(legacyInput, [olderTurn], {provider:'openai'}, {status:{type:'idle'},legacySendPolicy:{key:'policy-snapshot',permissions:':workspace'}});
assert.equal(composer.enabled,true);
assert.equal(composer.legacyPermissions,':workspace');
transferText('手动继续旧对话',(p,l)=>wasm.set_draft(p,l));
assert.equal(composer.canCompact,true);
const legacyCompactBefore = writes.length;
wasm.compact_thread();
wasm.compact_thread();
assert.equal(writes.length,legacyCompactBefore+1);
assert.deepEqual(writes.at(-1).slice(0,2),[`/api/conversations/${legacyInput}/compact`,{legacyPolicy:'policy-snapshot'}]);
upload({error:'旧会话权限已变化',code:'legacyPolicyChanged'},(p,l)=>wasm.receive(writes.at(-1)[2],409,p,l));
assert.equal(composer.text,'手动继续旧对话');
assert.equal(composer.canCompact,false);
receiveHistory(legacyInput, [olderTurn], {provider:'openai'}, {status:{type:'idle'},legacySendPolicy:{key:'policy-snapshot',permissions:':workspace'}});
send('00000000-0000-4000-8000-000000000084');
assert.equal(writes.at(-1)[0],`/api/conversations/${legacyInput}/turns`);
assert.equal(writes.at(-1)[1].legacyPolicy,'policy-snapshot');
upload({error:'旧会话权限已变化',code:'legacyPolicyChanged'},(p,l)=>wasm.receive(writes.at(-1)[2],409,p,l));
assert.equal(composer.text,'手动继续旧对话');
assert.equal(composer.disabled,true);
receiveHistory(legacyInput, [olderTurn], {provider:'openai'}, {status:{type:'idle'},legacySendPolicy:{key:'fresh-policy-snapshot',permissions:':read-only',approvalMode:'auto'}});
assert.equal(composer.legacyApprovalMode,'auto');
send('00000000-0000-4000-8000-000000000085');
assert.equal(writes.at(-1)[1].legacyPolicy,'fresh-policy-snapshot');
assert.equal(writes.at(-1)[1].submissionId,'00000000-0000-4000-8000-000000000085');
upload({turnId:otherTurn},(p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
receiveHistory(legacyInput, [olderTurn], {provider:'openai'}, {status:{type:'idle'},legacySendUnavailable:'这条会话尚未恢复原权限'});
assert.equal(composer.enabled,false);
assert.equal(composer.legacyNotice,'这条会话尚未恢复原权限');
const media = '00000000-0000-4000-8000-000000000090';
const mediaJob = '00000000-0000-4000-8000-000000000091';
const mediaSource = '00000000-0000-4000-8000-000000000092.png';
const jobsUrl = `/api/projects/${media}/rongjing/jobs`;
upload({businessWorkspaces:{rongjing:{id:media,status:'active'}}}, (p,l)=>wasm.receive(reads.find(([url])=>url==='/api/bootstrap')[1],200,p,l));
wasm.open_rongjing();
upload({jobs:[]},(p,l)=>wasm.receive(reads.findLast(([url])=>url===jobsUrl)[1],200,p,l));
const templateRequest = reads.findLast(([url])=>url==='/api/rongjing/templates')[1];
upload({templates:[{key:'屏幕',name:'<课堂模板>',category:'教室',templateType:'screen'},
  {key:'纸张',name:'纸张模板',templateType:'document_paper'}]},(p,l)=>wasm.receive(templateRequest,200,p,l));
assert.match(markup.get(15), /&lt;课堂模板&gt;/);
assert.match(markup.get(15), /纸张模板/);
assert.equal(wasm.begin_rongjing_import(),1);
upload({project:media,group:'课程组',files:[{sourceId:mediaSource,name:'课件.png'}]},(p,l)=>wasm.finish_rongjing_import(p,l));
assert.match(markup.get(16), /已导入 1 张图片/);
const beforeMedia = writes.length;
const submitMedia = () => upload({submissionId:mediaJob,templateKeys:['屏幕'],format:'PNG',fit:'cover',maxWidth:'0',batchDiversify:'none'},(p,l)=>wasm.submit_rongjing(p,l));
submitMedia();
submitMedia();
assert.equal(writes.length,beforeMedia+1);
assert.deepEqual(writes.at(-1).slice(0,2),[jobsUrl,{submissionId:mediaJob,groups:[{id:'rongjing',name:'课程组',sources:[{sourceId:mediaSource}],templateKeys:['屏幕']}],
  fit:'cover',format:'PNG',maxWidth:0,diversify:'none',realismEnabled:false,realismStrength:0}]);
const originalMedia = writes.at(-1);
upload({},(p,l)=>wasm.receive(originalMedia[2],0,p,l));
assert.match(markup.get(14), /重试提交/);
wasm.retry_rongjing();
assert.deepEqual(writes.at(-1).slice(0,2), originalMedia.slice(0,2));
upload({id:mediaJob,projectId:media,status:'running',total:1,completed:0},(p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
wasm.poll_rongjing();
wasm.poll_rongjing();
const readJob = reads.at(-1);
assert.equal(readJob[0],`${jobsUrl}/${mediaJob}`);
const mediaPreview = `${jobsUrl}/${mediaJob}/results/0`;
upload({id:mediaJob,projectId:media,status:'completed',total:1,completed:1,
  results:[{imagePath:'visuals/1.png',previewUrl:mediaPreview}]},(p,l)=>wasm.receive(readJob[1],200,p,l));
assert.match(markup.get(17), /已完成 · 1\/1 张/);
assert.ok(markup.get(17).includes(mediaPreview));
const subsequent = '00000000-0000-4000-8000-000000000093';
upload({submissionId:subsequent,templateKeys:['屏幕'],format:'PNG',fit:'cover',maxWidth:'0',batchDiversify:'medium',realismEnabled:'on',realismStrength:'70'},(p,l)=>wasm.submit_rongjing(p,l));
assert.equal(writes.at(-1)[1].submissionId,subsequent);
assert.equal(writes.at(-1)[1].realismEnabled,true);
assert.equal(writes.at(-1)[1].realismStrength,70);
assert.equal(writes.at(-1)[1].diversify,'medium');
upload({},(p,l)=>wasm.receive(writes.at(-1)[2],0,p,l));
wasm.retry_rongjing();
upload({error:'模板已移除'},(p,l)=>wasm.receive(writes.at(-1)[2],400,p,l));
assert.doesNotMatch(markup.get(14), /data-rongjing-retry/);
assert.match(markup.get(14), /模板已移除/);
console.log('Rust/WASM 会话和融景操作的渲染、请求与刷新契约通过');

const modelThread = '00000000-0000-4000-8000-000000000096';
const modelSubmission = '00000000-0000-4000-8000-000000000097';
const account = reads.find(([path]) => path === '/api/codex/account/status')[1];
upload({state:'ready',models:[
  {id:'sol',model:'gpt-6.2-sol',displayName:'GPT-6.2 Sol',defaultReasoningEffort:'high',supportedReasoningEfforts:['medium','high']},
  {id:'astra',model:'gpt-6.2-astra',displayName:'GPT-6.2 Astra',defaultReasoningEffort:'high',supportedReasoningEfforts:['high']},
  {id:'terra',model:'gpt-6.1-terra',displayName:'GPT-6.1 Terra',defaultReasoningEffort:'medium',supportedReasoningEfforts:['medium']},
]},(p,l)=>wasm.receive(account,200,p,l));
transferText(modelThread,(p,l)=>wasm.open_thread(p,l));
receiveHistory(modelThread, [], {rustReadOnly:true}, {});
assert.deepEqual(composer.execution.selected,{model:'gpt-6.2-sol',effort:'medium'});
assert.ok(composer.execution.models.some(model=>model.model==='gpt-6.1-terra'));
upload({selection:composer.selection,model:'gpt-6.2-astra'},(p,l)=>wasm.select_execution(p,l));
assert.deepEqual(composer.execution.selected,{model:'gpt-6.2-astra',effort:'high'});
assert.deepEqual(patches.at(-1)[1].executionChange,{previous:null,next:composer.execution.selected});
upload({saved:true},(p,l)=>wasm.receive(patches.at(-1)[2],200,p,l));
transferText('测试所选模型',(p,l)=>wasm.set_draft(p,l));
send(modelSubmission);
assert.deepEqual(writes.at(-1)[1].execution,{model:'gpt-6.2-astra',effort:'high'});
const initialModelSend = writes.at(-1);
upload({},(p,l)=>wasm.receive(initialModelSend[2],0,p,l));
send(retry);
assert.deepEqual(writes.at(-1).slice(0,2),initialModelSend.slice(0,2));
console.log('Rust/WASM 默认 Sol medium、Astra 选择、Terra 菜单、偏好保存和发送重试契约通过');

wasm.open_github_settings();
const githubAction=(kind,value='')=>upload({kind,value},wasm.github_settings_action);
const project='content:fixture';
const repository='sample/archive';
const reservation='00000000-0000-4000-8000-000000000098';
const backupDigest='ab'.repeat(32);
const githubReply=(path,data)=>upload(data,(p,l)=>wasm.receive(reads.findLast(row=>row[0]===path)[1],200,p,l));
githubReply('/api/github/backup/receipts',[]);
githubReply('/api/github/status',{available:true});
githubReply('/api/github/mappings',{localProjects:[{id:project,name:'样本'}],
  mappings:[{localProjectId:project,repositoryId:3,fullName:repository}]});
githubAction('backup-project',project);
githubAction('backup-preview');
const backupPreview=writes.at(-1);
assert.equal(backupPreview[0],'/api/github/backup/preview');
upload({projectId:project,repository,id:reservation,digest:backupDigest,
  files:[{path:'note.txt'}],excluded:[],blocked:[]},(p,l)=>wasm.receive(backupPreview[2],200,p,l));
githubAction('backup-confirm');
assert.equal(backupConfirmations.length,0);
githubAction('backup-approved','true');
githubAction('backup-confirm');
githubAction('backup-confirm');
assert.equal(backupConfirmations.length,1);
assert.deepEqual(backupConfirmations[0][0],{id:reservation,confirmation:`${repository}:${backupDigest}`});
assert.equal(writes.at(-1),backupPreview);
upload(null,(p,l)=>wasm.receive(backupConfirmations[0][1],204,p,l));
assert.equal(reads.at(-1)[0],'/api/github/backup/receipts');
const waitReceipt={id:reservation,repository,message:'待核对',state:'unknown',commit:'cd'.repeat(20)};
githubReply('/api/github/backup/receipts',[waitReceipt]);
assert.match(markup.get(90),/核对远端结果/);
const requestsBeforeReconcile=writes.length;
githubAction('backup-reconcile','unlisted');
githubAction('backup-reconcile',reservation);
githubAction('backup-reconcile',reservation);
assert.equal(writes.length,requestsBeforeReconcile+1);
assert.deepEqual(writes.at(-1).slice(0,2),['/api/github/backup/reconcile',{id:reservation}]);
upload({...waitReceipt,state:'complete',message:'已核对'},(p,l)=>wasm.receive(writes.at(-1)[2],200,p,l));
assert.match(markup.get(90),/已核对/);
assert.doesNotMatch(markup.get(90),/核对远端结果/);
githubAction('backup-snapshots');
const snapshotsRequest = writes.at(-1);
const restoreSnapshot={id:reservation,commit:'ef'.repeat(20),prefix:'workbench-snapshots/fixture'};
upload({snapshots:[restoreSnapshot]},(p,l)=>wasm.receive(snapshotsRequest[2],200,p,l));
assert.match(markup.get(90),/预览恢复/);
githubAction('backup-restore-preview',reservation);
const restorePreview = writes.at(-1);
assert.deepEqual(restorePreview.slice(0,2),['/api/github/backup/restore-preview',{projectId:project,commit:restoreSnapshot.commit,prefix:restoreSnapshot.prefix}]);
upload({id:reservation,projectId:project,destination:'/isolated/new-project',files:[{path:'note.txt'}]},
  (p,l)=>wasm.receive(restorePreview[2],200,p,l));
assert.match(markup.get(90),/\/isolated\/new-project/);
githubAction('backup-restore-confirm');
githubAction('backup-restore-confirm');
assert.equal(restoreConfirmations.length,1);
assert.deepEqual(restoreConfirmations[0][0],{id:reservation});
upload(null,(p,l)=>wasm.receive(restoreConfirmations[0][1],204,p,l));
assert.equal(reads.at(-1)[0],'/api/github/backup/receipts');
wasm.close_github_settings();
console.log('备份确认、取消与待核对回执交互通过');

const wechatStatus = '/api/wechat-chat-import/status';
wasm.load_wechat_import_status();
assert.equal(reads.at(-1)[0],wechatStatus);
const oldWechat = reads.at(-1)[1];
wasm.close_wechat_import_status();
wasm.load_wechat_import_status();
const currentWechat = reads.at(-1)[1];
upload({tasks:[{state:'replied',receivedAt:'2026-10-01T00:00:00Z'}]},(p,l)=>wasm.receive(oldWechat,200,p,l));
assert.doesNotMatch(markup.get(91),/已分析/);
upload({supported:true,previouslyEnabled:true,enabled:false,canScan:true,
  tasks:[{state:'uncertain',receivedAt:'2026-10-02T00:00:00Z',files:1,threadId:thread}]},
  (p,l)=>wasm.receive(currentWechat,200,p,l));
assert.match(markup.get(91),/旧版接收已开启/);
assert.match(markup.get(91),/待核对/);
assert.match(markup.get(91),/打开原会话/);
assert.ok(markup.get(91).includes(thread));
assert.match(markup.get(91),/检查接收目录/);
wasm.scan_wechat_import_directory();
wasm.scan_wechat_import_directory();
const wechatScan = writes.at(-1);
assert.deepEqual(wechatScan.slice(0,2),['/api/wechat-chat-import/scan',{}]);
upload({supported:true,canScan:true,tasks:[{state:'received',receivedAt:'2026-10-02T00:00:00Z',files:1,prepared:true}]},
  (p,l)=>wasm.receive(wechatScan[2],200,p,l));
assert.match(markup.get(91),/已整理/);
const wechatChange = wasm.begin_wechat_receiver_change();
assert.ok(wechatChange);
assert.equal(wasm.begin_wechat_receiver_change(),0);
upload(null,(p,l)=>wasm.receive(wechatChange,204,p,l));
assert.equal(reads.at(-1)[0],wechatStatus);
upload({supported:true,canConfigure:true,enabled:false,previouslyEnabled:false,tasks:[]},
  (p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(91),/开启接收/);
upload({supported:true,canConfigure:true,enabled:true,previouslyEnabled:true,tasks:[]},
  (p,l)=>wasm.receive(wasm.begin_wechat_receiver_change(),200,p,l));
assert.match(markup.get(91),/接收目录已开启/);
assert.match(markup.get(91),/关闭接收/);
wasm.close_wechat_import_status();
assert.equal(markup.get(91),'');
console.log('微信聊天旧回执状态与原会话入口通过');

const analysisThread = '00000000-0000-4000-8000-000000000099';
transferText(analysisThread,(p,l)=>wasm.open_thread(p,l));
receiveHistory(analysisThread, [], {rustReadOnly:true,rustWechatAnalysis:true}, {status:{type:'idle'}});
assert.equal(composer.textOnly,true);
assert.equal(composer.disabled,false);
assert.equal(composer.canCompact,false);
const sidebarBootstrap = reads.findLast(([url])=>url==='/api/bootstrap')[1];
upload({settings:{hiddenSidebarModules:['history']}},(p,l)=>wasm.receive(sidebarBootstrap,200,p,l));
assert.deepEqual(JSON.parse(textByElement.get(92)),['history']);
assert.match(markup.get(93),/创作记录/);
const changeSidebar=(module,visible)=>upload({module,visible},wasm.sidebar_visibility_action);
const beforeSidebar = patches.length;
changeSidebar('knowledge',false);
changeSidebar('skills',false);
assert.equal(patches.length,beforeSidebar+1);
assert.deepEqual(JSON.parse(textByElement.get(92)),['knowledge','history']);
assert.deepEqual(patches.at(-1).slice(0,2),['/api/settings/sidebar-navigation',{module:'knowledge',visible:false}]);
upload({error:'设置未保存'},(p,l)=>wasm.receive(patches.at(-1)[2],409,p,l));
assert.match(markup.get(93),/设置未保存/);
assert.deepEqual(JSON.parse(textByElement.get(92)),['history']);
changeSidebar('skills',false);
upload({hiddenSidebarModules:['history','skills']},(p,l)=>wasm.receive(patches.at(-1)[2],200,p,l));
assert.deepEqual(JSON.parse(textByElement.get(92)),['history','skills']);
assert.doesNotMatch(markup.get(93),/设置未保存/);
const legacyAnalysisThread = '00000000-0000-4000-8000-000000000100';
transferText(legacyAnalysisThread,(p,l)=>wasm.open_thread(p,l));
receiveHistory(legacyAnalysisThread, [], {chatAnalysis:{batchId:analysisThread}},
  {status:{type:'idle'},legacyWechatTextOnly:true});
assert.equal(composer.textOnly,true);
assert.equal(composer.disabled,false);
assert.equal(composer.canCompact,false);

const environmentThread = '00000000-0000-4000-8000-000000000101';
transferText(environmentThread,(p,l)=>wasm.open_thread(p,l));
assert.equal(Boolean(wasm.load_workspace_environment()),false);
const cwdFixture = '/fixture/工作目录';
receiveHistory(environmentThread, [], {cwd:cwdFixture,rustReadOnly:true}, {status:{type:'idle'}});
assert.equal(textByElement.get(94),'ready');
assert.equal(Boolean(wasm.load_workspace_environment()),true);
const envRequest = reads.at(-1);
assert.equal(envRequest[0],'/api/workspace/environment?cwd='+encodeURIComponent(cwdFixture));
const repoFixture={cwd:cwdFixture,git:true,branch:'测试<分支>',upstream:'origin/main',ahead:1,branches:['main','feature'],changedFiles:1,insertions:1,deletions:0,
  files:[{path:'有空格.txt',status:'M'}],primaryWorktree:cwdFixture,worktrees:[{path:cwdFixture,branch:'main',current:true},{path:'/fixture/关联',branch:'feature'}]};
upload(repoFixture,(p,l)=>wasm.receive(envRequest[1],200,p,l));
assert.match(markup.get(95),/测试&lt;分支&gt;/);
assert.match(markup.get(95),/有空格\.txt/);
assert.match(markup.get(95),/（当前）/);
assert.match(markup.get(95),/查看状态/);
assert.match(markup.get(95),/切换分支/);
assert.match(markup.get(95),/创建工作树/);
const gitAction=(action,branch)=>upload({action,branch},wasm.request_workspace_git_action);
gitAction('switch','feature');
gitAction('switch','feature');
assert.equal(gitConfirmations.length,1);
assert.deepEqual(gitConfirmations[0][0],{action:'switch',branch:'feature',cwd:cwdFixture});
upload(null,(p,l)=>wasm.receive(gitConfirmations[0][1],204,p,l));
assert.equal(reads.at(-1)[0],envRequest[0]);
upload(repoFixture,(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(95),/提交改动/);
upload({action:'commit',message:'提交样本'},wasm.request_workspace_git_action);
assert.deepEqual(gitConfirmations[1][0],{action:'commit',cwd:cwdFixture,message:'提交样本'});
upload({...repoFixture,workspaceNotice:'已提交 12345678'},(p,l)=>wasm.receive(gitConfirmations[1][1],200,p,l));
assert.match(markup.get(95),/已提交 12345678/);
assert.match(markup.get(95),/推送到上游/);
upload({action:'push'},wasm.request_workspace_git_action);
assert.deepEqual(gitConfirmations[2][0],{action:'push',cwd:cwdFixture});
upload({...repoFixture,ahead:0,workspaceNotice:'已推送到 origin 的 main'},(p,l)=>wasm.receive(gitConfirmations[2][1],200,p,l));
assert.match(markup.get(95),/已推送到 origin 的 main/);
assert.match(markup.get(95),/data-worktree-remove="\/fixture\/关联"/);
upload({action:'removeWorktree',target:cwdFixture},wasm.request_workspace_git_action);
assert.equal(gitConfirmations.length,3);
upload({action:'removeWorktree',target:'/fixture/关联'},wasm.request_workspace_git_action);
assert.deepEqual(gitConfirmations[3][0],{action:'removeWorktree',cwd:cwdFixture,target:'/fixture/关联',threadId:environmentThread});
upload({...repoFixture,workspaceNotice:'工作树已移入回收目录'},(p,l)=>wasm.receive(gitConfirmations[3][1],200,p,l));
assert.match(markup.get(95),/工作树已移入回收目录/);
const workspaceRequests = reads.length;
transferText('/unknown',(p,l)=>wasm.inspect_workspace_worktree(p,l));
assert.equal(reads.length,workspaceRequests);
transferText('/fixture/关联',(p,l)=>wasm.inspect_workspace_worktree(p,l));
assert.equal(reads.at(-1)[0],'/api/workspace/environment?cwd='+encodeURIComponent('/fixture/关联'));
upload({...repoFixture, cwd:'/fixture/关联',branch:'feature'},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(95),/返回会话目录/);
transferText('',(p,l)=>wasm.inspect_workspace_worktree(p,l));
assert.equal(reads.at(-1)[0],envRequest[0]);
const lateEnvironment = reads.at(-1)[1];
wasm.close_workspace_environment();
upload(repoFixture,(p,l)=>wasm.receive(lateEnvironment,200,p,l));
assert.equal(markup.get(95),'');
assert.equal(Boolean(wasm.load_workspace_environment()),true);
upload({cwd:cwdFixture,git:false,canOpenDirectory:true},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(95),/data-workspace-open="cursor"/);
assert.match(markup.get(95),/data-workspace-open="vscode"/);
assert.match(markup.get(95),/data-workspace-open="terminal"/);
assert.match(markup.get(95),/data-workspace-open="finder"/);
assert.match(markup.get(95),/暂无 Git 仓库/);
assert.equal(Boolean(wasm.load_workspace_environment()),true);
upload({cwd:cwdFixture,git:false,canOpenDirectory:true,directoryOpenPlatform:'windows'},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(95),/data-workspace-open="explorer">文件资源管理器/);
assert.doesNotMatch(markup.get(95),/data-workspace-open="finder"/);
assert.equal(Boolean(wasm.load_workspace_environment()),true);
upload({cwd:cwdFixture,git:false,canOpenDirectory:false},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.doesNotMatch(markup.get(95),/data-workspace-open=/);
wasm.close_workspace_environment();
assert.equal(Boolean(wasm.load_workspace_environment()),true);
upload(repoFixture,(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(95),/在此新建只读会话/);
assert.match(markup.get(95),/data-worktree-writable>在此新建会话（请求批准）/);
const writableStarts = writes.length;
transferText('/unknown',wasm.create_workspace_worktree_conversation);
assert.equal(writes.length,writableStarts);
transferText('/fixture/关联',wasm.create_workspace_worktree_conversation);
assert.deepEqual(writes.at(-1).slice(0,2),['/api/conversations',{
  cwd:'/fixture/关联',worktreeOf:cwdFixture,access:'workspace'
}]);
upload({error:'隔离回执'},(p,l)=>wasm.receive(writes.at(-1)[2],409,p,l));
const starts = writes.length;
transferText('/unknown',wasm.create_worktree_conversation);
transferText(cwdFixture,wasm.create_worktree_conversation);
assert.equal(writes.length,starts);
transferText('/fixture/关联',wasm.create_worktree_conversation);
transferText('/fixture/关联',wasm.create_worktree_conversation);
assert.equal(writes.length,starts+1);
const createInWorktree = writes.at(-1);
assert.deepEqual(createInWorktree.slice(0,2),['/api/conversations',{cwd:'/fixture/关联',worktreeOf:cwdFixture}]);
wasm.close_workspace_environment();
upload({error:'工作树关联已变化'},(p,l)=>wasm.receive(createInWorktree[2],409,p,l));
assert.equal(textByElement.get(9),'工作树关联已变化');
assert.equal(Boolean(wasm.load_workspace_environment()),true);
assert.equal(reads.at(-1)[0],envRequest[0]);
upload(repoFixture,(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
transferText('/fixture/关联',wasm.create_worktree_conversation);
const worktreeThread = '00000000-0000-4000-8000-000000000102';
upload({thread:{id:worktreeThread,cwd:'/fixture/关联'},link:{cwd:'/fixture/关联',rustReadOnly:true}},
  (p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
assert.equal(reads.at(-1)[0],'/api/conversations/'+worktreeThread+'?recent=1');
assert.equal(textByElement.get(9),'');
const historyTurn = (id,text) => ({id,status:'completed',items:[{type:'agentMessage',id:`${id}-message`,text}]});
const latestPage = [historyTurn('latest','最新记录')];
receiveHistory(worktreeThread,latestPage,null,{nextCursor:'cursor +/'});
assert.match(markup.get(4),/读取更早记录/);
const beforeOlder = reads.length;
wasm.load_older_conversation();
wasm.load_older_conversation();
assert.equal(reads.length,beforeOlder+1);
assert.equal(reads.at(-1)[0],`/api/conversations/${worktreeThread}?before=cursor%20%2B%2F`);
const clippedTurn = historyTurn('earlier','更早记录');
clippedTurn.items[0].hasFullText = true;
upload({threadId:worktreeThread,turns:[clippedTurn,...latestPage],nextCursor:'again'},
  (p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.match(markup.get(4),/更早记录.*最新记录/);
assert.equal(markup.get(4).match(/最新记录/g).length,1);
assert.match(markup.get(4),/data-message-full.*查看全文/);
assert.match(markup.get(4),/data-copy-reply.*复制回复/);
upload({turnId:'earlier',itemId:'earlier-message'},wasm.open_conversation_message);
const fullMessage=reads.at(-1);
assert.equal(fullMessage[0],`/api/conversations/${worktreeThread}/message-text?turnId=earlier&itemId=earlier-message&before=cursor%20%2B%2F`);
upload({threadId:worktreeThread,turnId:'earlier',itemId:'earlier-message',text:'<完整的旧正文>'},
  (p,l)=>wasm.receive(fullMessage[1],200,p,l));
assert.equal(textByElement.get(96),'<完整的旧正文>');
wasm.close_conversation_message();
assert.equal(textByElement.get(96),'');
upload({turnId:'earlier',itemId:'earlier-message',copy:true},wasm.open_conversation_message);
const copyReply = reads.at(-1);
assert.equal(copyReply[0],fullMessage[0]);
upload({threadId:worktreeThread,turnId:'earlier',itemId:'earlier-message',text:'<完整的旧正文>\n第二行'},
  (p,l)=>wasm.receive(copyReply[1],200,p,l));
assert.equal(textByElement.get(100),'<完整的旧正文>\n第二行');
assert.equal(textByElement.get(96),'');
upload({turnId:'earlier',itemId:'earlier-message',copy:true},wasm.open_conversation_message);
upload({threadId:environmentThread,turnId:'earlier',itemId:'earlier-message',text:'其他会话的回复'},
  (p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.equal(textByElement.get(100),'');
upload({turnId:'earlier',itemId:'earlier-message'},wasm.save_history_reply);
assert.deepEqual(writes.at(-1).slice(0,2),['/api/history/save-reply',{
  threadId:worktreeThread,turnId:'earlier',itemId:'earlier-message',before:'cursor +/'
}]);
upload({error:'隔离回执'},(p,l)=>wasm.receive(writes.at(-1)[2],400,p,l));
transferText(worktreeThread,wasm.open_thread);
receiveHistory(worktreeThread,[...latestPage,historyTurn('new','刷新后的记录')],null,{nextCursor:'new-latest'});
assert.match(markup.get(4),/更早记录.*最新记录.*刷新后的记录/);
wasm.load_older_conversation();
const inactive = reads.at(-1)[1];
assert.match(reads.at(-1)[0],/before=again$/);
transferText(environmentThread,wasm.open_thread);
upload({threadId:worktreeThread,turns:[historyTurn('late','其他会话的晚到记录')],nextCursor:null},
  (p,l)=>wasm.receive(inactive,200,p,l));
assert.doesNotMatch(markup.get(4),/其他会话的晚到记录/);
const mcpGeneration = subscriptions.at(-1)[1];
const verification = {requestId:'fixture-verification',connectionNonce:'native-fixture',method:'mcpServer/elicitation/request',
  params:{threadId:environmentThread,mode:'url',serverName:'Fixture',verificationHost:'example.invalid'}};
emit(mcpGeneration,'conversation/approvalSnapshot',100,{threadId:environmentThread,requests:[verification]});
assert.match(markup.get(11),/example\.invalid/);
assert.match(markup.get(11),/查看地址并打开/);
assert.doesNotMatch(markup.get(11),/href=/);
const verificationKey = Number(markup.get(11).match(/data-mcp-verification="(\d+)"/)[1]);
wasm.finish_mcp_verification(mcpGeneration-1,verificationKey);
assert.match(markup.get(11),/查看地址并打开/);
wasm.respond_to_approval(mcpGeneration,verificationKey,2);
assert.deepEqual(writes.at(-1).slice(0,2),[`/api/conversations/${environmentThread}/approvals/fixture-verification`,
  {connectionNonce:'native-fixture',action:'decline'}]);
transferText(cwdFixture,wasm.create_workspace_conversation);
assert.deepEqual(writes.at(-1).slice(0,2),['/api/conversations',{cwd:cwdFixture,access:'workspace'}]);
const writableThread = '00000000-0000-4000-8000-000000000103';
const currentDirectoryLink = {cwd:cwdFixture,rustWorkspaceWrite:{device:1,inode:3,links:1}};
upload({thread:{id:writableThread,cwd:cwdFixture},link:currentDirectoryLink},
  (p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
assert.equal(reads.at(-1)[0],`/api/conversations/${writableThread}?recent=1`);
receiveHistory(writableThread,[],currentDirectoryLink,{status:{type:'idle'}});
assert.equal(composer.enabled,true);
assert.equal(composer.legacyPermissions,':workspace');
transferText('写到项目目录',wasm.set_draft);
send('00000000-0000-4000-8000-000000000104');
assert.equal(writes.at(-1)[0],`/api/conversations/${writableThread}/turns`);
assert.equal(writes.at(-1)[1].text,'写到项目目录');
assert.equal(writes.at(-1)[1].legacyPolicy,undefined);
const autoStarts = writes.length;
transferText(cwdFixture,wasm.create_auto_review_conversation);
assert.equal(writes.length,autoStarts);
const requirements = reads.find(([url])=>url==='/api/conversations/approval-requirements')[1];
upload({canAutoReview:true},(p,l)=>wasm.receive(requirements,200,p,l));
assert.equal(textByElement.get(99),'true');
transferText(cwdFixture,wasm.create_auto_review_conversation);
assert.deepEqual(writes.at(-1).slice(0,2),['/api/conversations',{cwd:cwdFixture,access:'workspace',approvalMode:'auto'}]);
const autoThread = '00000000-0000-4000-8000-000000000105';
const autoLink = {...currentDirectoryLink,rustApprovalMode:'auto'};
upload({thread:{id:autoThread,cwd:cwdFixture},link:autoLink},(p,l)=>wasm.receive(writes.at(-1)[2],201,p,l));
receiveHistory(autoThread,[],autoLink,{status:{type:'idle'}});
assert.equal(composer.legacyApprovalMode,'auto');
wasm.refresh_auto_review_requirements();
assert.equal(textByElement.get(99),'false');
wasm.refresh_auto_review_requirements();
upload({canAutoReview:true},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
assert.equal(textByElement.get(99),'false');
upload({canAutoReview:false},(p,l)=>wasm.receive(reads.at(-1)[1],200,p,l));
const disabledAutoStarts = writes.length;
transferText(cwdFixture,wasm.create_auto_review_conversation);
assert.equal(writes.length,disabledAutoStarts);
receiveHistory(autoThread,[{id:'process/turn',status:'completed',hasExecutionDetails:true,items:[]}],autoLink,{status:{type:'idle'}});
assert.match(markup.get(4),/data-turn-process="process\/turn"/);
transferText('process/turn',wasm.open_conversation_process);
const initialProcess = reads.at(-1);
assert.equal(initialProcess[0],`/api/conversations/${autoThread}/process?turnId=process%2Fturn`);
upload({threadId:autoThread,turnId:'process/turn',items:[{id:'a',kind:'commandExecution',exitCode:1}],nextCursor:'next +'},
  (p,l)=>wasm.receive(initialProcess[1],200,p,l));
assert.match(markup.get(97),/运行命令.*退出码 1/);
wasm.load_conversation_process();
const moreProcess = reads.at(-1);
assert.match(moreProcess[0],/cursor=next%20%2B$/);
upload({threadId:autoThread,turnId:'process/turn',items:[{id:'b',kind:'mcpToolCall',name:'<fixture>'}],nextCursor:'last'},
  (p,l)=>wasm.receive(moreProcess[1],200,p,l));
assert.match(markup.get(97),/运行命令.*调用工具.*&lt;fixture&gt;/);
wasm.load_conversation_process();
const oldProcess = reads.at(-1)[1];
transferText(environmentThread,wasm.open_thread);
upload({threadId:autoThread,turnId:'process/turn',items:[{id:'c',kind:'fileChange'}],nextCursor:null},
  (p,l)=>wasm.receive(oldProcess,200,p,l));
assert.equal(markup.get(97),'');
