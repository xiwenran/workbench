// Read-only alternate public-share route. State stays in the isolated context.
export async function probePublicComments(context, ids) {
 const reports=[];
 for(const id of ids){
  const report={id,pages:[]};
  let cursor=0;
  for(let index=0;index<2;index++){
   const url=new URL('https://www.iesdouyin.com/web/api/v2/comment/list/');
   url.search=new URLSearchParams({aweme_id:id,cursor:String(cursor),count:'20'}).toString();
   const row={route:'share-comments',page:index+1};report.pages.push(row);
   try{
    const response=await context.request.get(url.href,{timeout:15000});
    const body=await response.body();row.httpStatus=response.status();row.bytes=body.length;
    let data;try{data=JSON.parse(body.toString())}catch{row.state='invalid_json';break}
    const status=typeof data.status_code==='object'?data.status_code?.StatusCode:data.status_code;
    row.responseHasList=Array.isArray(data.comments);
    if(status!==0||!row.responseHasList){row.state='missing_success_list';break}
    if(data.comments.some(c=>c.aweme_id!==id||typeof c.cid!=='string'||typeof c.text!=='string')){row.state='identity_mismatch';break}
    row.comments=data.comments.map(c=>({id:c.cid,text:c.text,repliesCount:c.reply_comment_total??null}));
    row.replyFields=[...new Set(data.comments.flatMap(c=>Object.keys(c).filter(k=>/reply/i.test(k))))];
    row.embeddedReplies=data.comments.flatMap(c=>(Array.isArray(c.reply_comment)?c.reply_comment:[]).map(r=>({parentId:c.cid,id:r.cid,text:r.text,postId:r.aweme_id,replyId:r.reply_id})));
    row.hasMore=[0,1,false,true].includes(data.has_more)?Boolean(data.has_more):null;
    row.cursorAdvanced=typeof data.cursor==='number'&&data.cursor!==cursor;
    const parent=data.comments.find(c=>c.reply_comment_total>0);
    if(parent&&!report.reply){
     // Path and parameters match the pinned upstream Reply implementation;
     // use the public share host rather than repeating its failed web host.
     const replyUrl=new URL('https://www.iesdouyin.com/aweme/v1/web/comment/list/reply/');
     replyUrl.search=new URLSearchParams({item_id:id,comment_id:parent.cid,cursor:'0',count:'3',item_type:'0'}).toString();
     const r=await context.request.get(replyUrl.href,{timeout:15000});
     const bytes=await r.body();report.reply={parentId:parent.cid,httpStatus:r.status(),bytes:bytes.length};
     try{const d=JSON.parse(bytes.toString());report.reply.responseHasList=Array.isArray(d.comments);report.reply.count=Array.isArray(d.comments)?d.comments.length:null;
      report.reply.identityMatched=Array.isArray(d.comments)&&d.comments.every(c=>c.aweme_id===id&&c.reply_id===parent.cid);
      if(report.reply.identityMatched)report.reply.comments=d.comments.map(c=>({id:c.cid,text:c.text}));
     }catch{report.reply.state='invalid_json'}
    }
    if(row.hasMore!==true||!row.cursorAdvanced||!data.comments.length)break;
    cursor=data.cursor;
   }catch(error){row.state='transport_error';row.errorClass=error.name;break}
  }
  reports.push(report);
 }
 return reports;
}

export async function probePublicProfile(context, userId) {
 if(!/^MS4wLjAB[A-Za-z0-9_-]+$/.test(userId))throw Error('Invalid public author identifier');
 const pages=[],seen=new Set();let cursor=0;
 for(let index=0;index<2;index++){
  const url=new URL('https://www.iesdouyin.com/web/api/v2/aweme/post/');
  url.search=new URLSearchParams({sec_uid:userId,count:'20',max_cursor:String(cursor),aid:'1128'}).toString();
  const row={page:index+1};pages.push(row);
  try{
   const response=await context.request.get(url.href,{timeout:15000}),body=await response.body();
   row.httpStatus=response.status();row.bytes=body.length;
   let data;try{data=JSON.parse(body.toString())}catch{row.state='invalid_json';break}
   row.responseHasList=Array.isArray(data.aweme_list);
   if(data.status_code!==0||!row.responseHasList){row.state='missing_success_list';break}
   if(data.aweme_list.some(r=>r.author?.sec_uid!==userId||!/^\d{10,25}$/.test(r.aweme_id))){row.state='identity_mismatch';break}
   row.ids=data.aweme_list.map(r=>r.aweme_id);row.added=row.ids.filter(id=>!seen.has(id)).length;
   row.ids.forEach(id=>seen.add(id));
   row.hasMore=[0,1,false,true].includes(data.has_more)?Boolean(data.has_more):null;
   row.cursorAdvanced=typeof data.max_cursor==='number'&&data.max_cursor!==cursor;
   if(row.hasMore!==true||!row.cursorAdvanced||!row.added)break;
   cursor=data.max_cursor;
  }catch(error){row.state='transport_error';row.errorClass=error.name;break}
 }
 return {pages,unique:seen.size,paginationPassed:pages.length>1&&pages[1].added>0};
}
