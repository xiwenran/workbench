/* Parameterised Canvas scenes. Classic browser script and Node side-effect import. */
(function (root) {
  'use strict';
  const W = 1920, H = 1080;
  const palette = { black: '#06070b', white: '#f5f5f7', ink: '#1d1d1f', blue: '#48a9ff', purple: '#8470ff', pink: '#e479cc', grey: '#86868b' };
  const implementations = ['opening', 'appfan', 'materials', 'input', 'desktop', 'journey', 'compare', 'difference', 'three', 'typography', 'exploded', 'states', 'closing'];
  const registry = { version: 1, implementations, palette, viewport: { width: W, height: H }, parameterStatus: 'reference-derived; new topic variants require actual preview' };
  const clamp = x => Math.max(0, Math.min(1, x));
  const mix = (a, b, p) => a + (b - a) * p;
  const ease = (p, name) => name === 'linear' ? p : name === 'ease-in-out' ? p * p * (3 - 2 * p) : 1 - (1 - p) ** 3;
  function progress(event, frame) { return clamp((frame - event.startFrame) / Math.max(1, event.endFrame - event.startFrame)); }
  function valueAt(a, frame) {
    const ks = a.keyframes;
    if (!ks?.length) throw Error('animation has no keyframes: ' + a.target);
    let left = ks[0], right = ks[0];
    for (const k of ks) { if (k.frame <= frame) left = k; if (k.frame >= frame) { right = k; break; } right = k; }
    if (frame >= ks.at(-1).frame) left = right = ks.at(-1);
    const p = left === right ? 0 : ease(clamp((frame - left.frame) / (right.frame - left.frame)), a.easing);
    if (a.property === 'camera') return { scale: mix(left.scale ?? 1, right.scale ?? 1, p), focus: [0, 1].map(i => mix(left.focus?.[i] ?? .5, right.focus?.[i] ?? .5, p)) };
    return mix(left.value ?? 0, right.value ?? 0, p);
  }
  function render(ctx, shot, absoluteFrame, assets = {}, fps = 30) {
    if (!implementations.includes(shot.implementation)) throw Error('unknown implementation: ' + shot.implementation);
    if (!(fps > 0) || !Number.isFinite(absoluteFrame)) throw Error('invalid render frame/fps');
    const layers = shot.layers || [], events = shot.events || [], animations = shot.animations || [];
    const dark = shot.theme !== 'light' && (shot.theme === 'dark' || ['opening', 'difference', 'typography', 'exploded', 'states', 'closing', 'desktop'].includes(shot.implementation));
    const fg = dark ? palette.white : palette.ink, bg = dark ? palette.black : palette.white;
    const used = new Set();
    const fail = (layer, issue) => { throw Error(`shot ${shot.id || '?'} layer ${layer.id}: ${issue}`); };
    const matching = (kind, target) => events.filter(e => e.kind === kind && (e.target == null || e.target === target));
    const phase = (kind, target) => { const es = matching(kind, target); return es.length ? Math.max(...es.map(e => ease(progress(e, absoluteFrame)))) : null; };
    const g = (x = 0, w = W) => { const a = ctx.createLinearGradient(x, 0, x + w, 0); a.addColorStop(0, palette.blue); a.addColorStop(.58, palette.purple); a.addColorStop(1, palette.pink); return a; };
    function box(x, y, w, h, fill, radius = 24, stroke) { ctx.beginPath(); ctx.roundRect(x, y, w, h, radius); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke(); } }
    function line(points, color = palette.purple, width = 3) { ctx.beginPath(); points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(); }
    function glow(x, y, r, a) { const z = ctx.createRadialGradient(x, y, 0, x, y, r); z.addColorStop(0, `rgba(132,112,255,${a})`); z.addColorStop(1, 'rgba(132,112,255,0)'); ctx.fillStyle = z; ctx.fillRect(x-r, y-r, r*2, r*2); }
    function draw(layer, defaultRect, opts = {}) {
      used.add(layer.id);
      const rr = layer.rect ? [layer.rect.x*W, layer.rect.y*H, layer.rect.w*W, layer.rect.h*H] : defaultRect;
      if (!rr || !rr.every(Number.isFinite) || rr[2] <= 0 || rr[3] <= 0) fail(layer, 'invalid rect');
      let [x, y, w, h] = rr;
      const enter = phase('enter', layer.id) ?? phase('reveal', layer.id) ?? 1;
      const exit = phase('exit', layer.id) ?? 0;
      const high = phase('highlight', layer.id) ?? phase('focus', layer.id) ?? 0;
      let alpha = enter * (1-exit), dx = 0, dy = (1-enter)*90, scale = 1, rotation = opts.rotation || 0;
      for (const a of animations.filter(a => a.target === layer.id && a.property !== 'camera')) {
        const v = valueAt(a, absoluteFrame);
        if (a.property === 'opacity') alpha *= v;
        if (a.property === 'x') dx += v*W;
        if (a.property === 'y') dy += v*H;
        if (a.property === 'scale') scale *= v;
        if (a.property === 'rotation') rotation += v;
      }
      ctx.save(); try { ctx.globalAlpha *= alpha; ctx.translate(x+w/2+dx, y+h/2+dy); ctx.rotate(rotation); ctx.scale(scale, scale); ctx.translate(-w/2, -h/2);
      if (opts.panel) box(0, 0, w, h, opts.panel, 24, high > 0 ? palette.blue : undefined);
      if (layer.assetId) {
        const im = assets[layer.assetId]; if (!im) fail(layer, 'missing asset ' + layer.assetId);
        const iw = im.naturalWidth || im.videoWidth || im.width, ih = im.naturalHeight || im.videoHeight || im.height;
        if (!(iw > 0 && ih > 0)) fail(layer, 'asset has no decoded dimensions ' + layer.assetId);
        const crop = layer.crop || { x:0, y:0, w:1, h:1 };
        if (![crop.x,crop.y,crop.w,crop.h].every(Number.isFinite) || crop.w<=0 || crop.h<=0 || crop.x<0 || crop.y<0 || crop.x+crop.w>1.000001 || crop.y+crop.h>1.000001) fail(layer, 'crop outside asset');
        const sw=iw*crop.w, sh=ih*crop.h, ratio = layer.fit === 'cover' ? Math.max(w/sw,h/sh) : Math.min(w/sw,h/sh);
        const dw=sw*ratio, dh=sh*ratio;
        ctx.save(); ctx.beginPath(); ctx.rect(0,0,w,h); ctx.clip(); ctx.drawImage(im,iw*crop.x,ih*crop.y,sw,sh,(w-dw)/2,(h-dh)/2,dw,dh); ctx.restore();
      }
      if (layer.text != null && layer.text !== '') {
        const size = layer.fontPx ?? opts.font ?? 58, rows = String(layer.text).split('\n'), gap=size*1.32;
        ctx.font = `${opts.weight ?? 600} ${size}px "PingFang SC", "Microsoft YaHei", sans-serif`; ctx.textBaseline='middle';
        const pad = opts.panel ? 28 : 0, available = w-pad*2;
        if (rows.length*gap > h+1 || rows.some(row=>ctx.measureText(row).width>available+1)) fail(layer, `text overflow in ${Math.round(w)}x${Math.round(h)} at ${size}px; split lines or change rect`);
        ctx.textAlign=layer.align || opts.align || 'center'; ctx.fillStyle=layer.color || opts.color || (opts.gradient ? g(-x,w) : fg);
        const tx=ctx.textAlign==='left'?pad:ctx.textAlign==='right'?w-pad:w/2;
        rows.forEach((row,i)=>ctx.fillText(row,tx,(h-(rows.length-1)*gap)/2+i*gap));
      }
      } finally { ctx.restore(); }
    }
    const group = (...roles) => layers.filter(l => roles.includes(l.role));
    const titles=group('title'), subs=group('subtitle'), items=group('item','body'), pics=group('hero','side','detail'), labels=group('label'), results=group('result');
    function heading() { titles.forEach((l,i)=>draw(l,[140,70+i*110,1640,115],{font:88})); subs.forEach((l,i)=>draw(l,[180,190+i*70,1560,80],{font:42})); }
    function panels(list, y=330, height=510, colors) { const n=list.length; list.forEach((l,i)=>draw(l,[110+i*1720/n,y,1720/n-28,height],{font:54,color:colors?palette.ink:fg,panel:colors?.[i%colors.length] || (dark?'#ffffff0d':'#ffffff')})); }
    function footer() { results.forEach((l,i)=>draw(l,[300,860+i*80,1320,90],{font:54,gradient:true})); }
    ctx.save();
    try {
      ctx.fillStyle=bg; ctx.fillRect(0,0,W,H); glow(1370,450,650,dark?.18:.07);
      for (const a of animations.filter(a=>a.property==='camera')) { const v=valueAt(a,absoluteFrame); ctx.translate(W/2,H/2);ctx.scale(v.scale,v.scale);ctx.translate(-v.focus[0]*W,-v.focus[1]*H); }
      switch(shot.implementation) {
        case 'opening': {
          const motion = phase('advance') ?? phase('enter') ?? 0;
          ctx.save(); ctx.translate(1380,540);ctx.rotate(-.12+motion*.15);
          for(let j=0;j<40;j++){ctx.beginPath();for(let i=0;i<=120;i++){const a=i/120*Math.PI*2,x=(460+j*3)*Math.cos(a),y=(170+j*2)*Math.sin(a*2+motion*2)+50*Math.sin(a+motion)*(j/40-.5);i?ctx.lineTo(x,y):ctx.moveTo(x,y);}ctx.strokeStyle=g(-600,1200);ctx.globalAlpha=.15+.5*Math.sin(Math.PI*j/40);ctx.lineWidth=j%7?1.4:3;ctx.stroke();}ctx.restore();
          const mask=ctx.createLinearGradient(0,0,1300,0);mask.addColorStop(0,bg);mask.addColorStop(1,'#06070b00');ctx.fillStyle=mask;ctx.fillRect(0,0,W,H);
          [...titles,...items].forEach((l,i)=>draw(l,[150,285+i*175,1500,170],{font:136,align:'left',gradient:i>0}));subs.forEach((l,i)=>draw(l,[155,760+i*75,1450,80],{font:40,align:'left'}));pics.forEach(l=>draw(l,[1260,340,490,540]));footer();break;
        }
        case 'appfan': {
          heading();const order=pics.length?pics:items,n=order.length;
          order.forEach((l,i)=>{const center=i===Math.floor(n/2),w=center?460:350;draw(l,[W/2+(i-(n-1)/2)*530-w/2,center?270:340,w,center?690:590],{rotation:(i-(n-1)/2)*.12});});footer();break;
        }
        case 'materials': {
          const scene=group('hero')[0];if(scene){draw(scene,[0,0,W,H]);ctx.fillStyle='#06070b88';ctx.fillRect(0,0,W,H);}heading();
          const objects=[...items,...group('side','detail')],n=objects.length;
          objects.forEach((l,i)=>{const p=phase('gather',l.id)??0,c=i-(n-1)/2;draw(l,[mix(960+c*530,960+c*280,p)-155,mix(470+(i%2)*125,490+(i%2)*45,p),310,320],{rotation:c*.2*(1-p),panel:'#fafafa',color:palette.ink});});footer();break;
        }
        case 'input': {
          heading();const hero=group('hero')[0],detail=group('detail'),side=group('side');if(hero)draw(hero,[145,280,435,700]);
          line([[560,800],[720,800],[720,545],[810,545]],dark?'#bfc7df':'#8792b0',3);
          detail.forEach((l,i)=>draw(l,[810,390+i*210,980,190],{panel:dark?'#ffffff12':'#fff'}));side.forEach((l,i)=>draw(l,[810,300+i*260,980,230]));items.forEach((l,i)=>draw(l,[840,690+i*90,900,90],{font:48}));footer();break;
        }
        case 'desktop': {
          const hero=group('hero')[0];if(hero)draw(hero,[80,60,1760,940]);
          const detail=group('detail');detail.forEach((l,i)=>draw(l,[990,410+i*250,800,430],{panel:'#ffffff'}));heading();panels(items,770,150);footer();break;
        }
        case 'journey': {
          heading();const ps=pics.length?pics:items,n=ps.length;
          ps.forEach((l,i)=>{const x=100+i*1720/n;draw(l,[x,330,1720/n-100,570],{font:52,panel:l.assetId?undefined:(dark?'#ffffff10':'#fff')});if(i<n-1)line([[x+1720/n-85,600],[x+1720/n-35,600],[x+1720/n-50,585]],palette.purple,5);});labels.forEach((l,i)=>draw(l,[100+i*1720/Math.max(1,labels.length),260,1720/Math.max(1,labels.length)-80,75],{font:38}));footer();break;
        }
        case 'compare': {
          const p=phase('advance')??1,b=mix(800,405,p);ctx.fillStyle=dark?'#222439':'#e9eafb';ctx.fillRect(0,b,W,H-b);line([[0,b],[W,b]],dark?'#ffffff33':'#fff',5);
          titles.forEach((l,i)=>draw(l,[130,90+i*100,1660,110],{font:70}));const list=items.length?items:pics;
          list.forEach((l,i)=>draw(l,i===0?[180,245,1560,140]:[180,470+(i-1)*190,1560,180],{font:i===0?76:70}));subs.forEach(l=>draw(l,[200,875,1520,90],{font:38}));footer();break;
        }
        case 'difference': {
          heading();line([[960,300],[960,840]],'#86868b66',3);const list=[...items,...pics];list.forEach((l,i)=>draw(l,[120+(i%2)*960,350+Math.floor(i/2)*230,720,210],{font:i<2?84:54,gradient:i%2===1}));labels.forEach((l,i)=>draw(l,[120+(i%2)*960,255,720,80],{font:44}));footer();break;
        }
        case 'three': {
          heading();const list=[...items,...pics],n=list.length,advance=events.filter(e=>e.kind==='advance').sort((a,b)=>a.startFrame-b.startFrame);let shown=n;
          if(advance.length){shown=1;advance.forEach((e,i)=>{shown=Math.max(shown,Math.min(n,1+i+progress(e,absoluteFrame)));});}
          const width=1720/Math.max(1,shown);list.forEach((l,i)=>{ctx.save();ctx.beginPath();ctx.rect(100,300,1720,570);ctx.clip();draw(l,[110+i*width,300,width-28,570],{font:54,color:palette.ink,panel:['#e8f1ff','#efebff','#f4e8f2'][i%3]});ctx.restore();});footer();break;
        }
        case 'typography': {
          const words=[...titles,...items];words.forEach((l,i)=>draw(l,[140,230+i*180,1640,175],{font:i===words.length-1?128:104,gradient:i===words.length-1}));subs.forEach((l,i)=>draw(l,[180,810+i*80,1560,90],{font:42}));footer();break;
        }
        case 'exploded': {
          heading();const list=[...items,...pics],n=list.length;
          list.forEach((l,i)=>{const p=phase('gather',l.id)??1,y=330+i*(Math.min(140,530/Math.max(1,n-1)))*p;ctx.save();ctx.translate(400,y);ctx.transform(1,-.12,.65,.48,0,0);box(0,0,650,180,i%2?'#8470ff70':'#48a9ff70',18,'#a8a1ee');ctx.restore();line([[1020,y+15],[1180,y+15]],palette.purple);draw(l,[1220,y-36,560,120],{font:46});});footer();break;
        }
        case 'states': {
          heading();const states=labels.length?labels:items,n=states.length;const advances=events.filter(e=>e.kind==='advance').sort((a,b)=>a.startFrame-b.startFrame);
          let position=0;for(let i=0;i<advances.length;i++)position=Math.max(position,Math.min(n-1,i+progress(advances[i],absoluteFrame)));
          const cell=1600/Math.max(1,n);line([[160,480],[1760,480]],'#8470ff70',5);
          states.forEach((l,i)=>{const x=160+i*cell;box(x,420,cell-35,120,i<=position?'#8470ff44':'#ffffff0c',24,i===Math.round(position)?palette.blue:undefined);draw(l,[x+10,435,cell-55,90],{font:40});});
          const object=group('hero')[0]||(!labels.length?results[0]:items[0]);if(object){draw(object,[160+position*cell,610,Math.min(500,cell+180),210],{font:48,panel:'#ffffff15'});}pics.filter(l=>l!==object).forEach((l,i)=>draw(l,[1260,650+i*130,500,130]));footer();break;
        }
        case 'closing': {
          heading();const n=items.length,step=1420/Math.max(1,n);items.forEach((l,i)=>{const x=140+i*step,y=700-i*150;if(i<n-1)line([[x+step-40,y+30],[x+step+20,y-100]],dark?'#8470ff80':'#c6bfdc',2);draw(l,[x,y-35,step-35,140],{font:52,gradient:true,panel:dark?'#ffffff12':'#ffffff'});});
          const returnProgress=phase('reveal')??1;ctx.save();ctx.globalAlpha*=returnProgress;pics.forEach((l,i)=>draw(l,[1330+i*70,320,430,610]));ctx.restore();footer();break;
        }
      }
      // Every declared layer has a visible default, including extra labels/auxiliary evidence.
      const rest=layers.filter(l=>!used.has(l.id));rest.forEach((l,i)=>draw(l,[140,270+i*125,1640,120],{font:42}));
    } finally { ctx.restore(); }
    return { shotId: shot.id, frame: absoluteFrame, implementation: shot.implementation };
  }
  root.IPSceneLibrary = { render, registry };
})(typeof window !== 'undefined' ? window : globalThis);
