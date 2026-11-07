import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import './runtime.js';

const { render, registry } = globalThis.IPSceneLibrary;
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
