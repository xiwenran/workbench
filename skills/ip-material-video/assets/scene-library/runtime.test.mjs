import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import './runtime.js';

const { render, registry } = globalThis.IPSceneLibrary;
const {layoutSlots}=globalThis.IPSceneLibrary;
const image = createCanvas(300,650);
const imctx=image.getContext('2d');imctx.fillStyle='#fafafa';imctx.fillRect(0,0,300,650);imctx.fillStyle='#5a7cff';imctx.fillRect(30,80,240,55);imctx.fillStyle='#111';imctx.fillRect(30,220,180,18);
const assets={page:image};
const hash=c=>createHash('sha256').update(c.toBuffer('image/png')).digest('hex');
function frame(shot,f=150){const c=createCanvas(1920,1080);render(c.getContext('2d'),shot,f,assets,30);return c;}
function shot(implementation,extra={}){return {id:implementation,startFrame:100,endFrame:300,implementation,layers:[{id:'t',role:'title',text:'从想法到作品',fontPx:78},{id:'a',role:'item',text:'材料',fontPx:46},{id:'b',role:'item',text:'核对',fontPx:46},{id:'c',role:'item',text:'结果',fontPx:46}],events:[],animations:[],...extra};}

test('13 implementations draw genuinely distinct organisations',()=>{const hashes=registry.implementations.map(mode=>hash(frame(shot(mode))));assert.equal(new Set(hashes).size,13);});
test('classic browser script exposes the same API',async()=>{const context={window:{}};vm.runInNewContext(await readFile(new URL('./runtime.js',import.meta.url),'utf8'),context);assert.equal(typeof context.window.IPSceneLibrary.render,'function');assert.equal(context.window.IPSceneLibrary.registry.implementations.length,13);});
test('event frames are absolute, with no implicit local beat',()=>{const s=shot('materials',{events:[{id:'g',kind:'gather',startFrame:180,endFrame:220}]});assert.equal(hash(frame(s,110)),hash(frame(s,170)));assert.notEqual(hash(frame(s,180)),hash(frame(s,220)));});
test('each scene responds to explicit events; absent events remain static',()=>{for(const mode of registry.implementations){const s=shot(mode);assert.equal(hash(frame(s,110)),hash(frame(s,270)),mode+' must not invent timing');s.events=[{id:'in',kind:'enter',startFrame:130,endFrame:170}];assert.notEqual(hash(frame(s,130)),hash(frame(s,170)),mode);}});
test('states preserve one record while advancing through named stages',()=>{const s=shot('states',{layers:[{id:'a',role:'label',text:'候选'},{id:'b',role:'label',text:'核对'},{id:'c',role:'label',text:'确认'},{id:'record',role:'item',text:'午餐 32 元'}],events:[{id:'advance',kind:'advance',startFrame:160,endFrame:190}]});assert.notEqual(hash(frame(s,150)),hash(frame(s,200)));});
test('new exploded and closing have material movement and result return',()=>{const exploded=shot('exploded',{events:[{id:'g',kind:'gather',startFrame:130,endFrame:180}]});assert.notEqual(hash(frame(exploded,130)),hash(frame(exploded,180)));const closing=shot('closing',{layers:[{id:'step',role:'item',text:'推进'},{id:'hero',role:'hero',assetId:'page'}],events:[{id:'r',kind:'reveal',target:'hero',startFrame:180,endFrame:220}]});assert.notEqual(hash(frame(closing,180)),hash(frame(closing,220)));});
test('real image keeps aspect ratio in contain and crop selects source',()=>{const s=shot('desktop',{theme:'light',layers:[{id:'hero',role:'hero',assetId:'page',rect:{x:.1,y:.1,w:.8,h:.8}}]});const c=frame(s),p=c.getContext('2d');const left=p.getImageData(210,540,1,1).data;const center=p.getImageData(960,540,1,1).data;assert.notDeepEqual([...left],[...center]);s.layers[0].crop={x:0,y:0,w:1,h:.3};assert.notEqual(hash(c),hash(frame(s)));});
test('text, opacity, translation, scale, rotation and camera use the supplied frames',()=>{const s=shot('typography',{animations:[...['opacity','x','y','scale','rotation'].map(property=>({target:'a',property,keyframes:[{frame:160,value:property==='opacity'||property==='scale'?1:0},{frame:200,value:property==='opacity'?.2:property==='scale'?1.3:.15}]})),{target:'scene',property:'camera',keyframes:[{frame:160,scale:1,focus:[.5,.5]},{frame:200,scale:1.1,focus:[.6,.5]}]}]});assert.notEqual(hash(frame(s,160)),hash(frame(s,200)));const first=hash(frame(s,160));s.layers[1].text='输入';assert.notEqual(first,hash(frame(s,160)));});
test('missing media and overflowing text report the exact layer',()=>{assert.throws(()=>frame(shot('appfan',{layers:[{id:'missing',role:'hero',assetId:'nope'}]})),/shot appfan layer missing: missing asset nope/);assert.throws(()=>frame(shot('typography',{layers:[{id:'long',role:'title',text:'很长的文字'.repeat(20)}]})),/layer long: text overflow/);});
test('canvas state is restored on a layer failure',()=>{const c=createCanvas(1920,1080),ctx=c.getContext('2d');assert.throws(()=>render(ctx,shot('input',{layers:[{id:'bad',role:'hero',assetId:'missing'}]}),150,{}));assert.equal(ctx.globalAlpha,1);assert.equal(ctx.getTransform().a,1);});

test('带相机动画时图层报错仍恢复原始 Canvas 变换',()=>{
 const c=createCanvas(1920,1080),ctx=c.getContext('2d');const s=shot('desktop',{layers:[{id:'bad',role:'hero',assetId:'missing'}],animations:[{target:'scene',property:'camera',keyframes:[{frame:100,scale:2,focus:[.8,.4]}]}]});
 assert.throws(()=>render(ctx,s,150,{}));assert.equal(ctx.getTransform().a,1);assert.equal(ctx.getTransform().e,0);assert.equal(ctx.getTransform().f,0);
});

test('两种风格共用相同布局，成像不同；换字体后重新适配',()=>{
 for(const implementation of registry.sharedLayouts){
  const base=shot(implementation,{layers:implementation==='input'?[{id:'title',role:'title',text:'先把需求讲清楚'},{id:'hero',role:'hero',assetId:'page'},{id:'detail',role:'detail',assetId:'page'}]:[{id:'title',role:'title',text:'先把需求讲清楚'},{id:'a',role:'item',text:'提供资料\n说明用途'},{id:'b',role:'item',text:'确认方案\n再开始搭建'}]});
  const apple={...base,stylePreset:'apple'},handdraw={...base,stylePreset:'handdraw'};
  assert.deepEqual(layoutSlots(apple),layoutSlots(handdraw));
  assert.notEqual(hash(frame(apple,270)),hash(frame(handdraw,270)));
 }
});
test('手绘线条按明确事件逐笔出现且同帧确定',()=>{
 const s=shot('difference',{stylePreset:'handdraw',layers:[{id:'a',role:'item',text:'说明用途'},{id:'b',role:'item',text:'确认再做'}],events:[{id:'trace',kind:'advance',startFrame:110,endFrame:170}]});
 assert.notEqual(hash(frame(s,115)),hash(frame(s,150)));assert.equal(hash(frame(s,150)),hash(frame(s,150)));assert.equal(hash(frame(s,180)),hash(frame(s,270)));
});
test('未知风格与超范围版式明确报错',()=>{
 assert.throws(()=>frame(shot('input',{stylePreset:'unknown'})),/未知视觉风格/);
 assert.throws(()=>frame(shot('opening',{stylePreset:'apple'})),/尚未适配/);
});
test('长文不能靠无限缩字塞进共用槽位',()=>{
 assert.throws(()=>frame(shot('difference',{stylePreset:'apple',layers:[{id:'long',role:'item',text:'过长内容'.repeat(150)}]})),/text overflow after style fitting/);
});

function painted(s,f=270){
 const c=createCanvas(1920,1080),ctx=c.getContext('2d'),texts=[];
 const proxy=new Proxy(ctx,{get(target,key){
  if(key==='fillText')return (...args)=>{texts.push({text:args[0],paint:target.fillStyle,font:target.font});return target.fillText(...args);};
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 },set(target,key,value){Reflect.set(target,key,value,target);return true;}});
 render(proxy,s,f,assets,30);return {c,texts};
}
test('显式明暗独立于风格选择，未知组合直接报告',()=>{
 const base=shot('input',{stylePreset:'apple',layers:[{id:'title',role:'title',text:'核对记录'}]});
 const a=painted({...base,theme:'light'}),b=painted({...base,theme:'dark'});
 assert.notDeepEqual([...a.c.getContext('2d').getImageData(0,0,1,1).data],[...b.c.getContext('2d').getImageData(0,0,1,1).data]);
 assert.equal(b.texts[0].paint,'#f5f5f7');
 assert.throws(()=>frame({...base,theme:'missing'}),/未定义明暗配置/);
 assert.throws(()=>frame({...base,stylePreset:'handdraw',theme:'dark'}),/未定义明暗配置/);
});
test('普通高亮使用配置的纯色，显式 accent 才使用渐变',()=>{
 const base=shot('input',{stylePreset:'apple',layers:[{id:'title',role:'title',text:'当前步骤'}],events:[{id:'hi',kind:'highlight',target:'title',startFrame:110,endFrame:150}]});
 const old=registry.presets.apple.emphasis.text;
 try{
  registry.presets.apple.emphasis.text='#135724';
  assert.equal(painted(base).texts[0].paint,'#135724');
  const explicit={...base,layers:[{...base.layers[0],color:'accent'}]};
  assert.equal(typeof painted(explicit).texts[0].paint,'object');
  assert.equal(painted(base).texts[0].font,painted({...base,events:[]}).texts[0].font);
 }finally{registry.presets.apple.emphasis.text=old;}
});
test('图片承载样式改变生效但不铺满空槽位，素材和计时不变',()=>{
 const base=shot('input',{stylePreset:'apple',layers:[{id:'hero',role:'hero',assetId:'page'}]});
 const old=registry.presets.apple.surface,copy=structuredClone(base),a=frame(base);
 try{
  registry.presets.apple.surface={...old,radius:70,shadow:null};
  const b=frame(base);assert.notEqual(hash(a),hash(b));
  assert.deepEqual([...b.getContext('2d').getImageData(125,500,1,1).data],[245,245,247,255]);
  assert.deepEqual(base,copy);
 }finally{registry.presets.apple.surface=old;}
});
test('自定义构图取得同一配置，切风格不改共用槽位和语义事件',()=>{
 const {resolveStyle}=globalThis.IPSceneLibrary;
 assert.equal(resolveStyle('apple').steps.active.color,'#1d1d1f');
 assert.equal(resolveStyle('apple','dark').steps.active.color,'#f5f5f7');
 assert.equal(resolveStyle('handdraw').surface.shadow,null);
 const base=shot('journey',{layers:[{id:'a',role:'item',text:'输入'},{id:'b',role:'item',text:'结果'}],events:[{id:'active',kind:'highlight',target:'b',startFrame:140,endFrame:180}]});
 const unchanged=structuredClone(base);
 for(const stylePreset of ['apple','handdraw']){const s={...base,stylePreset};frame(s,190);assert.deepEqual(layoutSlots(s),layoutSlots({...base,stylePreset:'apple'}));}
 assert.deepEqual(base,unchanged);
});
