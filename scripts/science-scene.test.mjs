import test from 'node:test';
import assert from 'node:assert/strict';
import {createCanvas} from '@napi-rs/canvas';
import {validateScienceScene,scienceState,scienceProjection,drawScienceScene} from './video/science-scene.mjs';

const box={type:'box',x:-12,y:-5,z:31,w:24,d:10,h:2.5,keys:[{t:0,z:31},{t:1,z:24},{t:2,z:24},{t:3,z:31}]};
test('contact gap, spring and lamp follow one closed/released interval',()=>{
  const spring={type:'coil',x:0,y:0,z:64.6,radius:4.6,turns:6,h:10.8,keys:[{t:0,h:10.8},{t:1,h:3.8},{t:2,h:3.8},{t:3,h:10.8}]};
  const bulb={type:'globe',x:35,y:20,z:24,radius:10,keys:[{t:0,glow:0},{t:1,glow:1},{t:2,glow:1},{t:3,glow:0}]};
  const scene={parts:[box,spring,bulb],links:[{from:0,to:2,start:1,end:2,mode:'flow',points:[[0,0,24],[35,0,24],[35,20,24]]}]};
  validateScienceScene(scene,4);
  assert.equal(scienceState(box,0).z-24,7);assert.equal(scienceState(box,1.5).z-24,0);assert.equal(scienceState(box,3).z-24,7);
  assert.equal(scienceState(spring,1.5).h,3.8);assert.equal(scienceState(spring,3).h,10.8);
  const canvas=createCanvas(800,500),ctx=canvas.getContext('2d'),projection=scienceProjection(scene,800,500);
  const frame=t=>{ctx.clearRect(0,0,800,500);const result=drawScienceScene(ctx,scene,t,projection,800);return {pixels:Buffer.from(ctx.getImageData(0,0,800,500).data),result};};
  const open=frame(0),closed=frame(1.5),rest=frame(3);
  assert.notDeepEqual(open.pixels,closed.pixels);assert.deepEqual(open.pixels,rest.pixels);
  assert.equal(closed.result.parts[2].glow,1);assert.equal(rest.result.parts[2].glow,0);
});
test('flow advances repeatedly, then disappears at its exact lifecycle boundary',()=>{
  const scene={parts:[{...box,keys:[]}],links:[{from:0,to:0,start:1,end:2,mode:'flow',speed:.3,points:[[-20,-10,20],[20,-10,20],[20,20,20],[-20,20,20],[-20,-10,20]]}]};
  validateScienceScene(scene,3);const canvas=createCanvas(600,400),ctx=canvas.getContext('2d'),p=scienceProjection(scene,600,400);
  const frame=t=>{ctx.clearRect(0,0,600,400);drawScienceScene(ctx,scene,t,p,600);return Buffer.from(ctx.getImageData(0,0,600,400).data);};
  assert.notDeepEqual(frame(1.1),frame(1.4));assert.deepEqual(frame(0),frame(2));
});
test('bounded numeric geometry rejects code, injected paths, overflow and malformed animation',()=>{
  const validate=p=>validateScienceScene({parts:[p]},4);
  for(const bad of [{...box,svg:'<script/>'},{...box,type:'html'},{...box,w:Infinity},{...box,keys:[{t:1,z:0},{t:1,z:3}]},{...box,keys:[{t:1,script:'run()'}]},{type:'tube',points:[[0,0,0],[1,2,'M1 2']]},{type:'coil',radius:4,h:9,turns:100000},{type:'extrude',h:1,points:[[0,0],[10,10],[0,10],[10,0]]}])assert.throws(()=>validate(bad));
  assert.throws(()=>validateScienceScene({parts:[box],links:[{from:0,to:1,start:0,end:1}]},4));
  assert.throws(()=>validateScienceScene({parts:[box],links:[{from:0,to:0,start:0,end:1,points:[[0,0,0],[2000,0,0]]}]},4));
});
test('concave extrusion and rotated local tube remain inside a stable projection',()=>{
  const scene={parts:[{type:'extrude',x:0,y:0,z:0,h:8,points:[[0,0],[30,0],[30,10],[10,10],[10,30],[0,30]],keys:[{t:0,angle:0},{t:3,angle:90}]},{type:'tube',points:[[0,0,0],[10,10,10],[0,20,20]],angle:45}]};
  validateScienceScene(scene,4);const canvas=createCanvas(800,500),p=scienceProjection(scene,800,500);
  assert.ok(Number.isFinite(p.scale)&&p.scale>0);assert.equal(drawScienceScene(canvas.getContext('2d'),scene,1,p,800).parts.length,2);
});
test('an authored visibility change removes the actual part pixels',()=>{
  const scene={parts:[{...box,keys:[{t:0,alpha:1},{t:1,alpha:0}]}]};
  validateScienceScene(scene,2);const canvas=createCanvas(400,300),ctx=canvas.getContext('2d'),p=scienceProjection(scene,400,300);
  drawScienceScene(ctx,scene,0,p,400);assert.ok(ctx.getImageData(0,0,400,300).data.some(n=>n>0));
  ctx.clearRect(0,0,400,300);drawScienceScene(ctx,scene,1,p,400);assert.ok(ctx.getImageData(0,0,400,300).data.every(n=>n===0));
});
