import test from 'node:test';import assert from 'node:assert/strict';
import {videoConversationEntries} from './video-conversation-display.js';
import type {TimelineEntry} from './conversation-timeline.js';
test('视频会话呈现文稿和用户要求，保留原生执行记录及原对象',()=>{
  const entries:TimelineEntry[]=[{key:'a',turnId:'1',item:{type:'userMessage',text:'为一条面向普通读者的视频写稿。资料：私有节选'}},{key:'b',turnId:'1',item:{type:'agentMessage',text:'{"shots":[{"narration":"先找资料","imagePrompt":"图书馆"}]}'}},{key:'c',turnId:'2',item:{type:'userMessage',text:'继续当前视频的创作讨论。内部状态\n本轮要求：\n改得简短一些'}},{key:'d',turnId:'2',item:{type:'hookRun',status:'completed',entries:[]}}];
  const result=videoConversationEntries(entries);assert.equal(result[0].item.text,'生成视频文稿与分镜');assert.match(String(result[1].item.text),/先找资料/);assert.equal(result[2].item.text,'改得简短一些');assert.equal(result[3],entries[3]);assert.match(String(entries[0].item.text),/私有节选/);
});
