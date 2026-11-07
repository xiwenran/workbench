/* Parameterised Canvas scenes. Classic browser script and Node side-effect import. */
(function (root) {
  'use strict';
  const W = 1920, H = 1080;
  const palette = { black: '#06070b', white: '#f5f5f7', ink: '#1d1d1f', blue: '#48a9ff', purple: '#8470ff', pink: '#e479cc', grey: '#86868b' };
  const implementations = ['opening', 'appfan', 'materials', 'input', 'desktop', 'journey', 'compare', 'difference', 'three', 'typography', 'exploded', 'states', 'closing'];
  const style = { fontFamily: 'PingFang SC', weight: 600, bodyWeight: 500, sourceWeight: 400, lineHeight: 1.25,
    reference: 'assets/narrative-reference/compositions.html', title: 128, label: 35, body: 62 };
  const registry = { version: 1, implementations, palette, style, viewport: { width: W, height: H }, parameterStatus: 'reference-derived; new topic variants require actual preview' };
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
    const dark = shot.theme !== 'light' && (shot.theme === 'dark' || ['opening', 'difference', 'typography', 'exploded', 'desktop'].includes(shot.implementation));
    const fg = dark ? palette.white : palette.ink, bg = dark ? palette.black : palette.white;
    const used = new Set();
    const fail = (layer, issue) => { throw Error(`shot ${shot.id || '?'} layer ${layer.id}: ${issue}`); };
    const matching = (kind, target) => {const scoped=events.filter(e=>e.kind===kind&&target!=null&&e.target===target);return scoped.length?scoped:events.filter(e=>e.kind===kind&&e.target==null);};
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
      let alpha = enter * (1-exit), dx = (1-enter)*(opts.enterX??0), dy = (1-enter)*(opts.enterY??70), scale = 1, rotation = opts.rotation || 0;
      for (const a of animations.filter(a => a.target === layer.id && a.property !== 'camera')) {
        const v = valueAt(a, absoluteFrame);
        if (a.property === 'opacity') alpha *= v;
        if (a.property === 'x') dx += v*W;
        if (a.property === 'y') dy += v*H;
        if (a.property === 'scale') scale *= v;
        if (a.property === 'rotation') rotation += v;
      }
      ctx.save(); try { ctx.globalAlpha *= alpha; ctx.translate(x+w/2+dx, y+h/2+dy); ctx.rotate(rotation); ctx.scale(scale, scale); ctx.translate(-w/2, -h/2);
      if (opts.panel) box(0, 0, w, h, opts.panel, opts.radius??24, high > 0 ? palette.blue : undefined);
      if (layer.assetId) {
        const im = assets[layer.assetId]; if (!im) fail(layer, 'missing asset ' + layer.assetId);
        const iw = im.naturalWidth || im.videoWidth || im.width, ih = im.naturalHeight || im.videoHeight || im.height;
        if (!(iw > 0 && ih > 0)) fail(layer, 'asset has no decoded dimensions ' + layer.assetId);
        const crop = layer.crop || { x:0, y:0, w:1, h:1 };
        if (![crop.x,crop.y,crop.w,crop.h].every(Number.isFinite) || crop.w<=0 || crop.h<=0 || crop.x<0 || crop.y<0 || crop.x+crop.w>1.000001 || crop.y+crop.h>1.000001) fail(layer, 'crop outside asset');
        const sw=iw*crop.w, sh=ih*crop.h, ratio = layer.fit === 'cover' ? Math.max(w/sw,h/sh) : Math.min(w/sw,h/sh);
        const dw=sw*ratio, dh=sh*ratio;
        ctx.save();if(opts.paper){ctx.shadowColor='rgba(35,40,65,.14)';ctx.shadowBlur=45;ctx.shadowOffsetY=22;box(0,0,w,h,'#fff',38);ctx.shadowColor='transparent';}ctx.beginPath();if(opts.paper)ctx.roundRect(0,0,w,h,38);else ctx.rect(0,0,w,h);ctx.clip();ctx.drawImage(im,iw*crop.x,ih*crop.y,sw,sh,(w-dw)/2,(h-dh)/2,dw,dh);ctx.restore();
        if(high>0){ctx.save();ctx.globalAlpha*=high;box((w-dw)/2,(h-dh)/2,dw,dh,null,10,palette.blue);ctx.restore();}
      }
      if (layer.text != null && layer.text !== '') {
        const size = layer.fontPx ?? opts.font ?? style.body, rows = String(layer.text).split('\n'), gap=size*style.lineHeight;
        const weight=layer.fontWeight??opts.weight??style.weight;
        if(!Number.isFinite(weight)||weight<100||weight>900)fail(layer,'invalid real font weight');
        if(layer.fontFamily&&layer.fontFamily!==style.fontFamily)fail(layer,'font family differs from the shared reference style');
        ctx.font = `${weight} ${size}px "${style.fontFamily}", -apple-system, sans-serif`; ctx.textBaseline='middle';
        const pad = opts.panel ? 28 : 0, available = w-pad*2;
        if (size+(rows.length-1)*gap > h+1 || rows.some(row=>ctx.measureText(row).width>available+1)) fail(layer, `text overflow in ${Math.round(w)}x${Math.round(h)} at ${size}px; split lines or change rect`);
        ctx.textAlign=layer.align || opts.align || 'center';
        const color=layer.color??opts.color;
        if(typeof color==='string'&&color.startsWith('linear-gradient'))fail(layer,'Canvas text uses color: accent for the shared gradient');
        const accent=color==='accent'||(!color&&opts.gradient)||high>0;
        ctx.fillStyle=accent?g(pad,layer.gradientWidth??available):(color??fg);
        const tx=ctx.textAlign==='left'?pad:ctx.textAlign==='right'?w-pad:w/2;
        rows.forEach((row,i)=>ctx.fillText(row,tx,(h-(rows.length-1)*gap)/2+i*gap));
      }
      } finally { ctx.restore(); }
    }
    const group = (...roles) => layers.filter(l => roles.includes(l.role));
    const titles=group('title'), subs=group('subtitle'), items=group('item','body'), pics=group('hero','side','detail'), labels=group('label'), results=group('result');
    function heading() { titles.forEach((l,i)=>draw(l,[140,95+i*95,1640,90],{font:58,align:'left'})); subs.forEach((l,i)=>draw(l,[140,885+i*40,1640,42],{font:22,weight:style.sourceWeight,color:palette.grey,align:'right',enterY:0})); }
    function footer() { results.forEach((l,i)=>draw(l,[300,810+i*80,1320,90],{font:58,gradient:true})); }
    function beam(){ctx.save();for(let j=0;j<7;j++){ctx.globalAlpha=.08+j*.035;ctx.strokeStyle=g();ctx.lineWidth=2;ctx.beginPath();for(let x=0;x<=W;x+=12){const y=850+Math.sin(x*.004+(absoluteFrame-shot.startFrame)/fps*1.3+j*.22)*20*(1+Math.sin(x/W*Math.PI));x?ctx.lineTo(x,y):ctx.moveTo(x,y);}ctx.stroke();}ctx.restore();}
    ctx.save();
    try {
      ctx.fillStyle=bg;ctx.fillRect(0,0,W,H);if(shot.referenceTemplate==='opening')glow(1390,560,650,.24);else glow(1370,450,650,dark?.18:.07);
      for (const a of animations.filter(a=>a.property==='camera')) { const v=valueAt(a,absoluteFrame); ctx.translate(W/2,H/2);ctx.scale(v.scale,v.scale);ctx.translate(-v.focus[0]*W,-v.focus[1]*H); }
      switch(shot.implementation) {
        case 'opening': {
          const t=(absoluteFrame-shot.startFrame)/fps;
          ctx.save(); ctx.translate(1320,570);ctx.rotate(-.12+.11*Math.sin(t*.7));
          for(let j=0;j<40;j++){const v=j/39;ctx.beginPath();for(let i=0;i<=160;i++){const a=i/160*Math.PI*2,rad=1+.065*Math.sin(j*.23+t*2),x=(535+90*v)*Math.cos(a)*rad,y=(180+110*v)*Math.sin(a*2+t*.7)+80*Math.sin(a+t)*(v-.5);i?ctx.lineTo(x,y):ctx.moveTo(x,y);}ctx.strokeStyle=g(-620,1240);ctx.globalAlpha=.2+.6*Math.sin(Math.PI*v);ctx.lineWidth=j%7?1.5:3;ctx.stroke();}ctx.restore();
          const mask=ctx.createLinearGradient(0,0,shot.referenceTemplate==='opening'?1150:1300,0);mask.addColorStop(0,bg);mask.addColorStop(1,'#06070b00');ctx.fillStyle=mask;ctx.fillRect(0,0,W,H);
          [...titles,...items].forEach((l,i)=>draw(l,[150,260+i*178,1500,180],{font:146,align:'left',gradient:i>0}));if(shot.referenceTemplate==='opening'){ctx.save();ctx.globalAlpha*=ease(clamp((t-.9)/.2));box(150,665,280,3,g(150,850),1);ctx.restore();}subs.forEach((l,i)=>draw(l,[155,760+i*60,1450,65],{font:35,weight:500,align:'left'}));pics.forEach(l=>draw(l,[1260,340,490,540]));footer();break;
        }
        case 'appfan': {
          heading();
          if(shot.referenceTemplate==='appfan'){
            const p=phase('enter')??1,slots={side:[mix(-360,305,p),380,326,-.14],detail:[mix(1960,1310,p),320,326,.13],hero:[735,mix(1100,290,p),450,0]};
            for(const l of pics){const slot=slots[l.role];if(!slot)fail(l,'reference page role missing');const [x,y,w,rotation]=slot,im=assets[l.assetId],iw=im?.naturalWidth||im?.videoWidth||im?.width,ih=im?.naturalHeight||im?.videoHeight||im?.height;draw(l,[x,y,w,w*ih/iw],{rotation,enterY:0,paper:true});}
            footer();break;
          }
          const order=pics.length?pics:items,n=order.length;
          order.forEach((l,i)=>{const c=i-(n-1)/2,center=i===Math.floor(n/2),w=center?460:350;draw(l,[W/2+c*530-w/2,center?215:290,w,center?740:650],{rotation:c*.12,enterX:center?0:c*650,enterY:center?810:0});});footer();break;
        }
        case 'materials': {
          const scene=group('hero')[0];if(scene){draw(scene,[0,0,W,H]);ctx.fillStyle='#06070b88';ctx.fillRect(0,0,W,H);}titles.forEach((l,i)=>draw(l,[140,100+i*120,1640,130],{font:98}));subs.forEach(l=>draw(l,[140,885,1640,42],{font:22,weight:400,color:palette.grey,align:'right'}));
          const objects=[...items,...group('side','detail')],n=objects.length;
          objects.forEach((l,i)=>{const p=phase('gather',l.id)??0,c=i-(n-1)/2;draw(l,[mix(960+c*530,960+c*280,p)-155,mix(470+(i%2)*125,490+(i%2)*45,p),310,320],{rotation:c*.2*(1-p),panel:'#fafafa',color:palette.ink});});footer();break;
        }
        case 'input': {
          heading();const hero=group('hero')[0],detail=group('detail'),side=group('side');if(hero)draw(hero,[145,280,435,700]);
          line([[560,800],[720,800],[720,545],[810,545]],dark?'#bfc7df':'#8792b0',3);
          detail.forEach((l,i)=>draw(l,[810,390+i*210,980,190],{panel:l.assetId?(dark?'#ffffff12':'#fff'):undefined,weight:500}));side.forEach((l,i)=>draw(l,[810,300+i*260,980,230]));items.forEach((l,i)=>draw(l,[840,690+i*90,900,90],{font:58,weight:500,align:'left'}));footer();break;
        }
        case 'desktop': {
          const hero=group('hero')[0];if(hero)draw(hero,[80,60,1760,940]);
          const detail=group('detail');detail.forEach((l,i)=>draw(l,[990,410+i*250,800,430],{panel:l.assetId?'#ffffff':undefined}));heading();items.forEach((l,i)=>draw(l,[160,700+i*100,1580,100],{font:62,align:'left'}));footer();break;
        }
        case 'journey': {
          heading();const ps=pics.length?pics:items,n=ps.length;
          ps.forEach((l,i)=>{const x=100+i*1720/n;draw(l,[x,300,1720/n-100,620],{font:62,weight:500});if(i<n-1)line([[x+1720/n-85,600],[x+1720/n-35,600],[x+1720/n-50,585]],palette.purple,3);});labels.forEach((l,i)=>draw(l,[100+i*1720/Math.max(1,labels.length),220,1720/Math.max(1,labels.length)-80,75],{font:35,weight:500,color:palette.grey}));footer();break;
        }
        case 'compare': {
          const p=phase('advance')??1,b=mix(800,405,p);ctx.fillStyle=dark?'#222439':'#e9eafb';ctx.fillRect(0,b,W,H-b);line([[0,b],[W,b]],dark?'#ffffff33':'#fff',5);
          titles.forEach((l,i)=>draw(l,[130,90+i*100,1660,110],{font:70}));const list=items.length?items:pics;
          list.forEach((l,i)=>draw(l,i===0?[180,200,1560,160]:[180,470+(i-1)*250,1560,250],{font:86,weight:i===0?600:500}));subs.forEach(l=>draw(l,[140,885,1640,42],{font:22,weight:400,color:palette.grey,align:'right'}));footer();break;
        }
        case 'difference': {
          heading();if(dark)beam();line([[960,255],[960,760]],'#86868b66',2);const list=[...items,...pics];list.forEach((l,i)=>draw(l,[120+(i%2)*960,365+Math.floor(i/2)*210,720,195],{font:i<2?94:62,weight:i<2?600:500,gradient:i===1&&!labels.length}));labels.forEach((l,i)=>draw(l,[120+(i%2)*960,255,720,120],{font:96,weight:600,color:i%2===0?palette.grey:'accent'}));footer();break;
        }
        case 'three': {
          heading();const list=[...items,...pics],n=list.length,advance=events.filter(e=>e.kind==='advance').sort((a,b)=>a.startFrame-b.startFrame);let shown=n;
          if(advance.length){shown=1;advance.forEach((e,i)=>{shown=Math.max(shown,Math.min(n,1+i+progress(e,absoluteFrame)));});}
          const width=1720/Math.max(1,shown);list.forEach((l,i)=>{ctx.save();ctx.beginPath();ctx.rect(100,270,1720,590);ctx.clip();draw(l,[100+i*width,270,width-6,590],{font:54,weight:500,color:palette.ink,panel:['#e8f1ff','#efebff','#f4e8f2'][i%3],radius:0});ctx.restore();});labels.forEach((l,i)=>draw(l,[110+i*width,300,width-20,125],{font:95,gradient:true}));footer();break;
        }
        case 'typography': {
          if(dark)beam();const words=[...titles,...items],top=words.length===1?400:words.length===2?280:210;words.forEach((l,i)=>draw(l,[140,top+i*174,1640,170],{font:i===words.length-1?128:104,gradient:i===words.length-1}));subs.forEach((l,i)=>draw(l,[180,830+i*55,1560,65],{font:35,weight:500,color:palette.grey}));footer();break;
        }
        case 'exploded': {
          heading();const list=[...items,...pics],n=list.length;
          list.forEach((l,i)=>{const p=phase('gather',l.id)??1,y=330+i*(Math.min(140,530/Math.max(1,n-1)))*p;ctx.save();ctx.translate(400,y);ctx.transform(1,-.12,.65,.48,0,0);box(0,0,650,180,i%2?'#8470ff70':'#48a9ff70',18,'#a8a1ee');ctx.restore();ctx.save();ctx.globalAlpha*=clamp((p-.1)/.3);line([[1020,y+15],[1180,y+15]],palette.purple);draw(l,[1220,y-36,560,120],{font:46,weight:500});ctx.restore();});footer();break;
        }
        case 'states': {
          heading();const states=labels.length?labels:items,n=states.length;const advances=events.filter(e=>e.kind==='advance').sort((a,b)=>a.startFrame-b.startFrame);
          let position=0;for(let i=0;i<advances.length;i++)position=Math.max(position,Math.min(n-1,i+progress(advances[i],absoluteFrame)));
          const cell=1600/Math.max(1,n);line([[160,480],[1760,480]],'#8470ff70',5);
          states.forEach((l,i)=>{const x=160+i*cell;box(x,420,cell-35,120,i<=position?'#8470ff44':'#ffffff0c',24,i===Math.round(position)?palette.blue:undefined);draw(l,[x+10,435,cell-55,90],{font:40});});
          const object=group('hero')[0]||(!labels.length?results[0]:items[0]);if(object){draw(object,[160+position*cell,610,Math.min(500,cell+180),210],{font:48,panel:'#ffffff15'});}pics.filter(l=>l!==object).forEach((l,i)=>draw(l,[1260,650+i*130,500,130]));footer();break;
        }
        case 'closing': {
          heading();if(dark)beam();const returnProgress=pics.length?(phase('reveal')??(items.length?0:1)):0;
          const n=items.length,step=1420/Math.max(1,n);ctx.save();ctx.globalAlpha*=1-returnProgress;items.forEach((l,i)=>{const x=140+i*step,y=700-i*150;if(i<n-1)line([[x+step-40,y+30],[x+step+20,y-100]],dark?'#8470ff80':'#c6bfdc',2);draw(l,[x,y-35,step-35,140],{font:52,gradient:i===n-1,panel:dark?'#ffffff12':'#ffffff'});});ctx.restore();
          ctx.save();ctx.globalAlpha*=returnProgress;pics.forEach((l,i)=>draw(l,pics.length===1?[695,100,530,850]:[170+i*550,160,480,780]));ctx.restore();footer();break;
        }
      }
      // Every declared layer has a visible default, including extra labels/auxiliary evidence.
      const rest=layers.filter(l=>!used.has(l.id));rest.forEach((l,i)=>draw(l,[140,270+i*125,1640,120],{font:42}));
    } finally { ctx.restore(); }
    return { shotId: shot.id, frame: absoluteFrame, implementation: shot.implementation };
  }
  function referenceShot(id) {
    const base={id:id+'-sample',startFrame:0,endFrame:180,voiceText:'填写本镜定稿原句',purpose:'填写本镜理解目的',implementation:id,referenceTemplate:id,referenceIds:['R01'],animations:[],transitionOut:{type:'cut',durationFrames:0}};
    if(id==='opening')return {...base,theme:'dark',layers:[{id:'first',role:'title',text:'好点子，别停在',fontPx:146,fontWeight:600,align:'left',rect:{x:150/W,y:265/H,w:1500/W,h:180/H}},{id:'second',role:'item',text:'“我不会编程”',fontPx:146,fontWeight:600,align:'left',color:'accent',gradientWidth:850,rect:{x:150/W,y:443/H,w:1500/W,h:180/H}}],events:[{id:'first-enter',kind:'enter',target:'first',startFrame:6,endFrame:21},{id:'second-enter',kind:'enter',target:'second',startFrame:10,endFrame:26}]};
    if(id==='appfan')return {...base,theme:'light',referenceIds:['R03'],layers:[{id:'left',role:'side',assetId:'current_left'},{id:'right',role:'detail',assetId:'current_right'},{id:'main',role:'hero',assetId:'current_main'}],events:[{id:'pages-enter',kind:'enter',startFrame:0,endFrame:20}]};
    throw Error('没有已绑定的可编辑母版：'+id);
  }
  root.IPSceneLibrary = { render, registry, referenceShot };
})(typeof window !== 'undefined' ? window : globalThis);
