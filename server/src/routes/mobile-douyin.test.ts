import { withLocalHttp } from "../test-http.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { createMobileDouyinRouter } from './mobile-douyin.js';
import { MobileDouyinError,type MobileDouyinWorkspaceService } from '../../../packages/core/src/mobile-douyin-workspace.js';
const origin='http://127.0.0.1:3722';
const headers={Host:'127.0.0.1:3722','x-tuyan-session':'synthetic-session','Content-Type':'application/json'};
function fixture(){
  const calls:string[]=[];
  const service={workspace:async(id:string)=>{calls.push(id);return {notes:[],music:[]};},updateMusic:async()=>{throw new MobileDouyinError('音乐不存在。');},addNote:async()=>{throw new Error('private backend information');}} as unknown as MobileDouyinWorkspaceService;
  const app=new Hono();app.route('/api',createMobileDouyinRouter(service,{port:3722,sessionToken:'synthetic-session'}));
  withLocalHttp(app, 3722);return{app,calls};
}
test('手机模块读写都检查本机会话和来源',async()=>{
  const {app,calls}=fixture();
  for(const [action,method] of [['workspace?projectId=p','GET'],['music','PATCH'],['notes','POST']]){
    assert.equal((await app.request(`${origin}/api/mobile-douyin/${action}`,{method})).status,401);
    assert.equal((await app.request(`${origin}/api/mobile-douyin/${action}`,{method,headers:{...headers,Origin:'https://outside.example'}})).status,403);
  }
  assert.equal(calls.length,0);
  assert.equal((await app.request(`${origin}/api/mobile-douyin/workspace?projectId=p`,{headers})).status,200);assert.deepEqual(calls,['p']);
});
test('业务错误可读，内部错误不外泄，拒绝超大请求',async()=>{
  const {app}=fixture();
  const music=await app.request(`${origin}/api/mobile-douyin/music`,{method:'PATCH',headers,body:'{}'});assert.equal(music.status,400);assert.match(await music.text(),/音乐不存在/);
  const note=await app.request(`${origin}/api/mobile-douyin/notes`,{method:'POST',headers,body:'{}'});assert.equal(note.status,500);assert.doesNotMatch(await note.text(),/private backend/);
  assert.equal((await app.request(`${origin}/api/mobile-douyin/notes`,{method:'POST',headers,body:JSON.stringify({name:'a'.repeat(40000)})})).status,413);
});
