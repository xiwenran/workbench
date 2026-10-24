import { Path2D } from '@napi-rs/canvas';
import * as kit from '../../vendor/video/anatomy/kit/iso-kit.mjs';

// Only numeric geometry enters the trusted iso-kit. Paths and executable source
// are deliberately not part of this data contract.
const numeric = (v, lo, hi) => { if (!Number.isFinite(v) || v < lo || v > hi) throw new Error('科普几何数值无效'); return v; };
const fields = (v, allowed) => { if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !allowed.includes(k))) throw new Error('科普数据含未支持字段'); };
const color = v => { if (v !== undefined && (typeof v !== 'string' || !/^#[\da-f]{6}$/i.test(v))) throw new Error('科普颜色无效'); };
const label = (v, max) => { if (v !== undefined && (typeof v !== 'string' || v.length > max || /[<>]/.test(v))) throw new Error('科普标签无效'); };
const points = (v, dim, min = 2) => {
  if (!Array.isArray(v) || v.length < min || v.length > 256) throw new Error('科普轮廓点数无效');
  for (const p of v) { if (!Array.isArray(p) || p.length !== dim) throw new Error('科普轮廓维数无效'); p.forEach(n => numeric(n, -1000, 1000)); }
};
const animated = ['x', 'y', 'z', 'h', 'angle', 'alpha', 'glow'];
const ranges = { x: [-1000, 1000], y: [-1000, 1000], z: [-1000, 1000], h: [.1, 1000], angle: [-3600, 3600], alpha: [0, 1], glow: [0, 1] };
export function validateScienceScene(shot, seconds) {
  if (!Array.isArray(shot.parts) || !shot.parts.length || shot.parts.length > 100) throw new Error('科普构件数量无效');
  for (const p of shot.parts) {
    fields(p, ['type', ...animated, 'w', 'd', 'radius', 'r', 'points', 'turns', 'color', 'label', 'keys', 'drawOrder']);
    if (!['box', 'cylinder', 'extrude', 'tube', 'coil', 'globe'].includes(p.type)) throw new Error('科普构件类型无效');
    const geometry={box:['w','d','h','r'],cylinder:['radius','h'],extrude:['points','h'],tube:['points','r'],coil:['radius','h','turns'],globe:['radius']}[p.type];
    for(const f of ['w','d','h','radius','r','points','turns'])if(p[f]!==undefined&&!geometry.includes(f))throw new Error('科普部件含不适用的几何字段');
    if(p.drawOrder!==undefined)numeric(p.drawOrder,-1000,1000);
    for (const f of animated) if (p[f] !== undefined) numeric(p[f], ...ranges[f]);
    if (['box', 'cylinder', 'extrude', 'coil'].includes(p.type)) numeric(p.h, .1, 1000);
    if (p.type === 'box') { numeric(p.w, .1, 1000); numeric(p.d, .1, 1000); }
    if (['cylinder', 'coil', 'globe'].includes(p.type)) numeric(p.radius, .1, 1000);
    if (p.type === 'coil') { numeric(p.turns, 1, 24); if (!Number.isInteger(p.turns)) throw new Error('弹簧圈数须为整数'); }
    if (p.r !== undefined) numeric(p.r, 0, p.type === 'tube' ? 20 : 1000);
    if (p.type === 'extrude') {
      points(p.points, 2, 3);
      const area = p.points.reduce((a, v, i) => { const n = p.points[(i + 1) % p.points.length]; return a + v[0] * n[1] - v[1] * n[0]; }, 0);
      if (Math.abs(area) < .01) throw new Error('科普拉伸轮廓面积为零');
      // Reject crossings: the kit's extrusion requires a simple plan ring.
      const cross = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
      for(let i=0;i<p.points.length;i++)for(let j=i+2;j<p.points.length;j++) {
        if(i===0&&j===p.points.length-1)continue;
        const a=p.points[i],b=p.points[(i+1)%p.points.length],c=p.points[j],d=p.points[(j+1)%p.points.length];
        if(cross(a,b,c)*cross(a,b,d)<=0&&cross(c,d,a)*cross(c,d,b)<=0&&Math.max(Math.min(a[0],b[0]),Math.min(c[0],d[0]))<=Math.min(Math.max(a[0],b[0]),Math.max(c[0],d[0]))&&Math.max(Math.min(a[1],b[1]),Math.min(c[1],d[1]))<=Math.min(Math.max(a[1],b[1]),Math.max(c[1],d[1])))throw new Error('科普拉伸轮廓交叉');
      }
    }
    if (p.type === 'tube') points(p.points, 3);
    if (p.points !== undefined && !['extrude', 'tube'].includes(p.type)) throw new Error('该科普部件不接受轮廓');
    color(p.color); label(p.label, 80);
    if (p.keys !== undefined) {
      if (!Array.isArray(p.keys) || p.keys.length > 100) throw new Error('科普动作数量无效');
      let last = -1;
      for (const key of p.keys) {
        fields(key, ['t', ...animated]); numeric(key.t, 0, seconds);
        if (key.t <= last) throw new Error('科普动作时间必须递增'); last = key.t;
        for (const f of animated) if (key[f] !== undefined) { if(f==='h'&&!geometry.includes('h'))throw new Error('该科普部件不支持高度动作');numeric(key[f], ...ranges[f]); }
      }
    }
  }
  if (shot.links !== undefined && (!Array.isArray(shot.links) || shot.links.length > 100)) throw new Error('科普连线数量无效');
  for (const l of shot.links ?? []) {
    fields(l, ['from', 'to', 'start', 'end', 'color', 'label', 'points', 'mode', 'speed']);
    if (![l.from,l.to].every(i=>Number.isInteger(i)&&i>=0&&i<shot.parts.length)) throw new Error('科普连线端点无效');
    numeric(l.start,0,seconds); numeric(l.end,l.start+.01,seconds);
    if (l.mode !== undefined && !['reveal','flow'].includes(l.mode)) throw new Error('科普连线模式无效');
    if (l.speed !== undefined) numeric(l.speed,.1,5);
    if (l.points !== undefined) points(l.points,3);
    color(l.color); label(l.label,30);
  }
  return shot;
}

export function scienceState(part, time) {
  const state = { x:0, y:0, z:0, angle:0, alpha:1, glow:0, ...part };
  for (const f of animated) {
    const keys = (part.keys ?? []).filter(k=>k[f]!==undefined);
    if (!keys.length) continue;
    if (time <= keys[0].t) state[f] = keys[0][f];
    else if (time >= keys.at(-1).t) state[f] = keys.at(-1)[f];
    else { const i=keys.findIndex(k=>k.t>time),a=keys[i-1],b=keys[i],u=(time-a.t)/(b.t-a.t),e=u*u*(3-2*u); state[f]=a[f]+(b[f]-a[f])*e; }
  }
  return state;
}
const transform = (p, v) => { const a=(p.angle??0)*Math.PI/180; return [(p.x??0)+v[0]*Math.cos(a)-v[1]*Math.sin(a),(p.y??0)+v[0]*Math.sin(a)+v[1]*Math.cos(a),(p.z??0)+(v[2]??0)]; };
function cloud(p) {
  if(p.type==='tube')return p.points.map(v=>transform(p,v));
  if(p.type==='extrude')return p.points.flatMap(v=>[transform(p,[...v,0]),transform(p,[...v,p.h])]);
  const r=p.radius??0,w=p.w??r*2,d=p.d??r*2;
  return [0,w].flatMap(x=>[0,d].flatMap(y=>[-(p.type==='globe'?r:0),p.h??r].map(z=>transform(p,[x-r,y-r,z]))));
}
export function scienceProjection(shot,width,height) {
  const unit={origin:[0,0],scale:1,azimuth:42,elevation:30};
  const all=shot.parts.flatMap(p=>[scienceState(p,0),...(p.keys??[]).map(k=>scienceState(p,k.t))].flatMap(state=>{
    const vertices=cloud(state);
    if(!(p.keys??[]).some(k=>k.angle!==undefined))return vertices;
    const radius=Math.max(...vertices.map(v=>Math.hypot(v[0]-state.x,v[1]-state.y))),zs=vertices.map(v=>v[2]);
    return [-radius,radius].flatMap(x=>[-radius,radius].flatMap(y=>[Math.min(...zs),Math.max(...zs)].map(z=>[state.x+x,state.y+y,z])));
  }));
  for(const l of shot.links??[])if(l.points)all.push(...l.points);
  const flat=all.map(v=>kit.iso(v,unit)),xs=flat.map(v=>v[0]),ys=flat.map(v=>v[1]);
  const xmin=Math.min(...xs),xmax=Math.max(...xs),ymin=Math.min(...ys),ymax=Math.max(...ys);
  const left=width*(shot.layers?.length? .54:.08),right=width*.92,top=height*.25,bottom=height*.77;
  const scale=Math.min((right-left)/Math.max(1,xmax-xmin),(bottom-top)/Math.max(1,ymax-ymin));
  return {...unit,scale,origin:[(left+right)/2-(xmin+xmax)*scale/2,(top+bottom)/2-(ymin+ymax)*scale/2]};
}
function pathStroke(ctx,d,color,width,alpha=1) { if(!d)return;ctx.save();ctx.globalAlpha*=alpha;ctx.strokeStyle=color;ctx.lineWidth=width;ctx.lineJoin='round';ctx.lineCap='round';ctx.stroke(new Path2D(d));ctx.restore(); }
function solid(ctx,s,p,width) {
  ctx.fillStyle=p.color??'#ffffff';ctx.fill(new Path2D(s.fill));
  s.shades.forEach((d,i)=>{ctx.fillStyle=['#dcdcd9','#e5e5e2','#ededea','#f4f4f1'][i];ctx.fill(new Path2D(d));});
  pathStroke(ctx,s.outline,'#26262a',width);pathStroke(ctx,s.crease,'#8a8a8f',width*.65,.65);
}
function along(points,f) {
  const lens=points.slice(1).map((v,i)=>Math.hypot(v[0]-points[i][0],v[1]-points[i][1]));
  let distance=lens.reduce((a,b)=>a+b,0)*f;
  for(let i=0;i<lens.length;i++){if(distance<=lens[i]||i===lens.length-1){const u=lens[i]?distance/lens[i]:0;return [points[i][0]+(points[i+1][0]-points[i][0])*u,points[i][1]+(points[i+1][1]-points[i][1])*u];}distance-=lens[i];}
  return points[0];
}
function revealedRoute(points,f) {
  const lens=points.slice(1).map((v,i)=>Math.hypot(v[0]-points[i][0],v[1]-points[i][1]));
  let distance=lens.reduce((a,b)=>a+b,0)*f;const out=[points[0]];
  for(let i=0;i<lens.length;i++){if(distance<lens[i]){out.push(along([points[i],points[i+1]],lens[i]?distance/lens[i]:0));break;}out.push(points[i+1]);distance-=lens[i];}
  return out;
}
export function drawScienceScene(ctx,shot,time,projection,width) {
  const parts=shot.parts.map(p=>scienceState(p,time)),line=Math.max(1,width/1000),labels=[];
  // Stable depth ordering for solids, with explicit polyline depth sampled over its route.
  const order=parts.map((p,index)=>({p,index,depth:p.drawOrder??cloud(p).reduce((n,v)=>n+kit.depthOf(v,projection),0)/cloud(p).length})).sort((a,b)=>a.depth-b.depth||a.index-b.index);
  for(const {p} of order) {
    if(p.alpha<=0)continue;ctx.save();ctx.globalAlpha=p.alpha;
    if(p.type==='tube') {
      const d=kit.pathOf(p.points.map(v=>kit.iso(transform(p,v),projection)));
      pathStroke(ctx,d,'#4b5149',Math.max(line,(p.r??.65)*projection.scale*2));
      pathStroke(ctx,d,p.color??'#a3ad9a',Math.max(.5,(p.r??.65)*projection.scale*1.3));
    } else if(p.type==='coil') {
      // The upstream push-button uses stacked iso-kit rings for its vertical spring.
      for(let i=0;i<p.turns;i++)pathStroke(ctx,kit.ring(p.x,p.y,p.radius,p.z+p.h*(i+.5)/p.turns,projection,32),p.color??'#76816f',line*1.2);
    } else if(p.type==='globe') {
      const c=kit.iso([p.x,p.y,p.z],projection),r=p.radius*projection.scale;
      if(p.glow>0){const g=ctx.createRadialGradient(...c,0,...c,r*3.2);g.addColorStop(0,`rgba(255,195,80,${.65*p.glow})`);g.addColorStop(1,'rgba(255,180,50,0)');ctx.fillStyle=g;ctx.beginPath();ctx.arc(...c,r*3.2,0,Math.PI*2);ctx.fill();}
      ctx.fillStyle=p.glow>0?`rgba(255,214,121,${.15+.35*p.glow})`:'rgba(245,246,232,.5)';ctx.strokeStyle='#77816c';ctx.lineWidth=line;ctx.beginPath();ctx.arc(...c,r,0,Math.PI*2);ctx.fill();ctx.stroke();
      const neck=kit.iso([p.x,p.y,p.z-p.radius],projection),filament=Array.from({length:9},(_,i)=>[c[0]+r*(-.32+i*.08),c[1]+(i%2?-1:1)*r*.1]);
      pathStroke(ctx,kit.pathOf([[neck[0]-r*.15,neck[1]],filament[0]])+kit.pathOf([[neck[0]+r*.15,neck[1]],filament.at(-1)]),'#77816c',line);
      pathStroke(ctx,kit.pathOf(filament),p.glow>.1?'#d98a19':'#77816c',line*(1+p.glow));
    } else {
      const ring=p.type==='extrude'?p.points:p.type==='box'?kit.roundedPlan({x:0,y:0,w:p.w,d:p.d,r:p.r??1.5}):kit.circleRing(0,0,p.radius,40);
      const plan=ring.map(v=>transform(p,v).slice(0,2));
      solid(ctx,kit.extrude(plan,p.z,p.h,projection,{convex:p.type!=='extrude',bevel:.4}),p,line);
    }
    if(p.label&&p.alpha>.25)labels.push({text:p.label,at:kit.iso([p.x,p.y,p.z+(p.h??p.radius??0)],projection)});
    ctx.restore();
  }
  for(const l of shot.links??[]) {
    if(time<l.start||(l.mode==='flow'&&time>=l.end))continue;
    const a=parts[l.from],b=parts[l.to],route=(l.points??[[a.x,a.y,a.z+(a.h??0)/2],[b.x,b.y,b.z+(b.h??0)/2]]).map(v=>kit.iso(v,projection));
    const tint=l.color??'#7b8b59';
    if(l.mode==='flow'){
      pathStroke(ctx,kit.pathOf(route),tint,line*1.6,.55);
      for(let i=0;i<8;i++){const dot=along(route,((time-l.start)*(l.speed??.4)+i/8)%1);ctx.fillStyle=tint;ctx.beginPath();ctx.arc(...dot,line*2.3,0,Math.PI*2);ctx.fill();}
    } else {
      const progress=Math.min(1,(time-l.start)/(l.end-l.start));
      pathStroke(ctx,kit.pathOf(revealedRoute(route,progress)),tint,line*2);
      if(progress>=1){const a=route.at(-2),b=route.at(-1),angle=Math.atan2(b[1]-a[1],b[0]-a[0]);pathStroke(ctx,kit.pathOf([[b[0]-12*Math.cos(angle-.5),b[1]-12*Math.sin(angle-.5)],b,[b[0]-12*Math.cos(angle+.5),b[1]-12*Math.sin(angle+.5)]]),tint,line*2);}
    }
  }
  return {parts,labels,activeLabels:[...new Set((shot.links??[]).filter(l=>time>=l.start&&time<l.end&&l.label).map(l=>l.label))]};
}
