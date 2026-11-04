import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePlan} from './manifest.mjs';
const plan=()=>({version:1,title:'试片',duration:12,audio:{path:'voice.mp3',start:0},assets:{page:{path:'page.png',kind:'image',source:'本地截图'}},subtitles:[{start:0,end:2,text:'给内容加个声音'}],scenes:[{id:'a',start:0,end:3,layout:'hero',title:'让内容\n开口说话。'},{id:'b',start:3,end:7,layout:'wave',title:'试听',transition:{type:'whip',duration:.8}},{id:'c',start:7,end:12,layout:'media',title:'看看页面',asset:'page',transition:{type:'iris',duration:1}}]});
test('支持内容、分镜数量与任意实际时长',()=>{const p=plan();p.duration=17.4;p.scenes[2].end=17.4;p.scenes[0].title='另一个主题';assert.equal(validatePlan(p).duration,17.4)});
test('拒绝连续同类转场，包括只改方向',()=>{const p=plan();p.scenes[2].transition={type:'whip',duration:.6,direction:-1};assert.throws(()=>validatePlan(p),/连续.*whip/)});
test('拒绝镜头空洞、字幕越界、未知素材',()=>{for(const mutate of[p=>p.scenes[1].start=3.2,p=>p.subtitles[0].end=13,p=>p.scenes[2].asset='missing']){const p=plan();mutate(p);assert.throws(()=>validatePlan(p))}});
test('拒绝无共同素材的匹配剪辑',()=>{const p=plan();p.scenes[2].transition={type:'match',duration:.6};assert.throws(()=>validatePlan(p),/共同素材/)});
test('允许同素材由整体进入局部',()=>{const p=plan();p.scenes[1]={...p.scenes[1],layout:'media',asset:'page'};p.scenes[2]={...p.scenes[2],layout:'focus',focus:{x:.2,y:.2,w:.4,h:.3},transition:{type:'match',duration:.5}};assert.equal(validatePlan(p).scenes[2].layout,'focus')});
test('拒绝完整片结束时字幕被截断',()=>{const p=plan();p.duration=11;p.scenes[2].end=11;p.subtitles=[{start:10,end:11.2,text:'不能截断'}];assert.throws(()=>validatePlan(p),/字幕/)});
test('拒绝无效遮罩圆心',()=>{const p=plan();p.scenes[2].transition.origin=[1.2,0];assert.throws(()=>validatePlan(p),/origin/)});
test('视频匹配的时间连续性未实现时明确拒绝',()=>{const p=plan();p.assets.page.kind='video';p.scenes[1]={...p.scenes[1],layout:'media',asset:'page'};p.scenes[2].transition={type:'match',duration:.6};assert.throws(()=>validatePlan(p),/共同图片/)});
test('硬切不作为重复同类动效的绕过方式',()=>{const p=plan();p.duration=14;p.scenes[2].transition={type:'cut',duration:0};p.scenes.push({id:'d',start:12,end:14,layout:'wave',title:'继续',transition:{type:'whip',duration:.5}});assert.throws(()=>validatePlan(p),/连续.*whip/)});
test('带右侧图片的文字与配音镜头仍检查素材引用',()=>{for(const layout of['quote','wave']){const p=plan();p.scenes[1]={...p.scenes[1],layout,asset:'page'};assert.equal(validatePlan(p).scenes[1].asset,'page');p.scenes[1].asset='missing';assert.throws(()=>validatePlan(p),/素材缺失/)}});
test('网页整幅分镜可接入 media，其他布局不接收 fullBleed',()=>{const p=plan();p.scenes[2].fullBleed=true;assert.equal(validatePlan(p).scenes[2].fullBleed,true);p.scenes[0].fullBleed=true;assert.throws(()=>validatePlan(p),/fullBleed/)});

test('清理单条行首标点，断行标点回归上一行，保留引号、时间和原清单',()=>{
 const p=plan();p.subtitles[0].text=' ， 「先试一次」\n 。再决定';
 assert.deepEqual(validatePlan(p).subtitles,[{start:0,end:2,text:'「先试一次」。\n再决定'}]);
 assert.equal(validatePlan(p,{legacyCaptions:true}).subtitles[0].text,p.subtitles[0].text);
 p.subtitles[0].text='，。';assert.throws(()=>validatePlan(p),/字幕需要正文/);
});

test('独立 BGM 支持可选增益，拒绝错误路径和超限音量',()=>{
 const p=plan();p.music={path:'music.wav'};
 assert.deepEqual(validatePlan(p).music,{path:'music.wav',gain:.16});
 p.music.gain=1;assert.throws(()=>validatePlan(p),/music.gain/);
 p.music={gain:.1};assert.throws(()=>validatePlan(p),/music.path/);
});
