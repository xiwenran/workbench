import {timelineItemText,type TimelineEntry} from './conversation-timeline.js';

/** Present production results; native source and execution details stay intact. */
export function videoConversationEntries(entries:TimelineEntry[]):TimelineEntry[]{
  return entries.map(entry=>{
    const original=timelineItemText(entry.item);let text=original;
    if(entry.item.type==='userMessage'){
      if(original.startsWith('为一条面向'))text='生成视频文稿与分镜';
      else if(original.startsWith('继续当前视频的创作讨论。'))text=original.split('\n本轮要求：\n').slice(1).join('\n本轮要求：\n');
    }else if(entry.item.type==='agentMessage'&&entry.item.phase!=='commentary'){
      try{const parsed=JSON.parse(original.replace(/^```(?:json)?\s*|\s*```$/g,''));
        if(Array.isArray(parsed.shots))text=parsed.shots.map((shot:any,index:number)=>`### 第 ${index+1} 段\n\n${typeof shot.narration==='string'?shot.narration:''}\n\n画面：${typeof shot.imagePrompt==='string'?shot.imagePrompt:''}`).join('\n\n');
      }catch{if(entry.live&&/^\s*(?:```json\s*)?\{\s*"shots"/.test(original))text='正在整理文稿与分镜…';}
    }
    return text===original?entry:{...entry,item:{...entry.item,text}};
  });
}
