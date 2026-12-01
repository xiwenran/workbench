/* Parameterised Canvas scenes. Classic browser script and Node side-effect import. */
(function (root) {
  'use strict';
  const W = 1920, H = 1080;
  const palette = { black: '#06070b', white: '#f5f5f7', ink: '#1d1d1f', blue: '#48a9ff', purple: '#8470ff', pink: '#e479cc', grey: '#86868b' };
  const implementations = ['opening', 'appfan', 'materials', 'input', 'desktop', 'journey', 'compare', 'difference', 'three', 'typography', 'exploded', 'states', 'closing'];
  const style = { fontFamily: 'PingFang SC', weight: 600, bodyWeight: 500, sourceWeight: 400, lineHeight: 1.25,
    reference: 'assets/narrative-reference/compositions.html', title: 128, label: 35, body: 62 };
  const registry = { version: 1, implementations, palette, style, viewport: { width: W, height: H }, parameterStatus: 'reference-derived; new topic variants require actual preview' };
  // Geometry belongs to the layout. Presets contain paint and type choices only.
  const presets = {
    apple: {fontFamily:'Video PingFang',weight:500,bodyWeight:400,sourceWeight:400,lineHeight:1.3,
      palette:{white:'#f5f5f7',ink:'#1d1d1f',blue:'#327cf4',purple:'#7566dc',pink:'#a48bdf',grey:'#6e6e73'},paper:'#ffffff',radius:22,
      gradientStops:[[0,'#327cf4'],[1,'#7566dc']],
      emphasis:{text:'#327cf4',image:'underline',stroke:'#327cf4',width:2},
      steps:{idle:{color:'#6e6e73',weight:400},active:{color:'#1d1d1f',weight:500,marker:'#327cf4',fill:null}},
      surface:{fill:'#ffffff',radius:12,shadow:{color:'rgba(29,29,31,.10)',blur:16,y:4}},
      modes:{light:{},dark:{paper:'#202023',palette:{white:'#f5f5f7',ink:'#f5f5f7',grey:'#b5b5bd'},
        gradientStops:[[0,'#a8c7ff'],[1,'#c6adff']],
        emphasis:{text:'#a8c7ff',image:'underline',stroke:'#a8c7ff',width:2},
        steps:{idle:{color:'#b5b5bd',weight:400},active:{color:'#f5f5f7',weight:500,marker:'#a8c7ff',fill:null}},
        surface:{fill:'#202023',radius:12,shadow:null}}}},
    handdraw: {fontFamily:'Video WenKai',weight:400,bodyWeight:400,sourceWeight:400,lineHeight:1.32,
      palette:{white:'#fcfaf5',ink:'#283849',blue:'#3f708e',purple:'#ae6951',pink:'#c7926a',grey:'#74756d'},paper:'#fffefb',radius:3,sketch:true,
      gradientStops:null,
      emphasis:{text:'#3f708e',image:'outline',stroke:'#3f708e',width:2},
      steps:{idle:{color:'#74756d',weight:400},active:{color:'#283849',weight:400,marker:'#3f708e',fill:null}},
      surface:{fill:null,radius:0,shadow:null},
      modes:{light:{}}}
  };
  // Resolve appearance independently of layout geometry and timeline events.
  // Custom compositions use this same API rather than copying preset values.
  function resolveStyle(name, theme='light') {
    if(!Object.hasOwn(presets,name))throw Error('未知视觉风格：'+name);
    const base=presets[name];
    if(!Object.hasOwn(base.modes,theme))throw Error('该风格未定义明暗配置：'+name+'/'+theme);
    const mode=base.modes[theme];
    return {...base,...mode,theme,palette:{...registry.palette,...base.palette,...mode.palette}};
  }
  const sharedLayouts = ['difference','journey','input'];
  function layoutSlots(shot) {
    if(!sharedLayouts.includes(shot.implementation))throw Error('该版式尚未适配可切换风格：'+shot.implementation);
    const layers=shot.layers||[],slots=[],counts={};
    const items=layers.filter(l=>['item','body'].includes(l.role)),labels=layers.filter(l=>l.role==='label'),content=layers.filter(l=>['item','body','hero','side','detail'].includes(l.role));
    for(const l of layers){
      const i=counts[l.role]??0;counts[l.role]=i+1;
      let r,font=44,align='left',weight='bodyWeight',panel=false;
      if(l.role==='title'){r=[120,105+i*100,1680,105];font=76;weight='weight';}
      else if(l.role==='subtitle'){r=[124,51+i*38,1672,38];font=26;weight='sourceWeight';}
      else if(l.role==='result'){r=[120,866+i*70,1680,70];font=42;}
      else if(shot.implementation==='difference'){
        const j=l.role==='label'?i:content.indexOf(l);
        if(j>1)throw Error('双栏对照每组最多两个对象：'+l.id);
        r=l.role==='label'?[154+j*850,290,728,70]:[154+j*850,395,728,350];
        font=l.role==='label'?32:58;
      } else if(shot.implementation==='journey'){
        const n=Math.max(content.length,labels.length);
        if(n<2||n>4)throw Error('步骤流程需 2 至 4 个对象');
        const j=l.role==='label'?i:content.indexOf(l);
        const step=1680/n;r=l.role==='label'?[145+j*step,332,step-90,65]:[145+j*step,450,step-90,260];font=l.role==='label'?30:48;
      } else {
        if(l.role==='hero')r=[120,292,790,475];
        else if(l.role==='detail')r=[1015,388,785,340];
        else if(l.role==='label'){r=[1015,300+i*70,785,65];font=36;}
        else if(['item','body','side'].includes(l.role)){r=[1015,755+i*60,785,60];font=32;}
      }
      if(!r)throw Error('共用版式不支持图层角色：'+l.role);
      if(l.rect)r=[l.rect.x*W,l.rect.y*H,l.rect.w*W,l.rect.h*H];
      slots.push({layer:l,rect:r,font,align,weight,panel});
    }
    return slots;
  }
  registry.presets=presets;registry.sharedLayouts=sharedLayouts;
  async function loadFonts(timeline) {
    const selected=new Set(timeline.shots.map(s=>s.stylePreset).filter(Boolean)),fonts=[...(timeline.fonts||[])];
    if(selected.has('apple'))fonts.push({family:'Video PingFang',local:'PingFangSC-Regular',weight:'400'},{family:'Video PingFang',local:'PingFangSC-Medium',weight:'500'});
    if(selected.has('handdraw')&&!fonts.some(f=>f.family==='Video WenKai'&&String(f.weight??400)==='400'))throw Error('手绘风格缺少实际文楷字体文件');
    const proof=[];
    for(const f of fonts){
      if(!/^[\w -]+$/.test(f.family)||!/^\d{3}$/.test(String(f.weight??400)))throw Error('字体声明无效');
      const face=new FontFace(f.family,f.local?'local('+JSON.stringify(f.local)+')':'url('+JSON.stringify(f.path)+')',{weight:String(f.weight??400)});
      await face.load();document.fonts.add(face);proof.push({family:f.family,weight:f.weight??400,source:f.local??f.path,status:face.status});
    }
    await document.fonts.ready;return proof;
  }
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
    const preset=shot.stylePreset?resolveStyle(shot.stylePreset,shot.theme??'light'):null;
    if(shot.stylePreset&&!preset)throw Error('未知视觉风格：'+shot.stylePreset);
    const style={...registry.style,...preset},palette={...registry.palette,...preset?.palette};
    const slots=preset?layoutSlots(shot):null;
    const layers = shot.layers || [], events = shot.events || [], animations = shot.animations || [];
    const dark = preset ? preset.theme === 'dark' : shot.theme !== 'light' && (shot.theme === 'dark' || ['opening', 'difference', 'typography', 'exploded', 'desktop'].includes(shot.implementation));
    const fg = dark ? palette.white : palette.ink, bg = dark ? palette.black : palette.white;
    const used = new Set();
    const fail = (layer, issue) => { throw Error(`shot ${shot.id || '?'} layer ${layer.id}: ${issue}`); };
    const matching = (kind, target) => {const scoped=events.filter(e=>e.kind===kind&&target!=null&&e.target===target);return scoped.length?scoped:events.filter(e=>e.kind===kind&&e.target==null);};
    const phase = (kind, target) => { const es = matching(kind, target); return es.length ? Math.max(...es.map(e => ease(progress(e, absoluteFrame)))) : null; };
    const g = (x = 0, w = W) => {
      if(preset && !preset.gradientStops)return preset.emphasis.text;
      const a = ctx.createLinearGradient(x, 0, x + w, 0);
      for(const [at,color] of preset?.gradientStops??[[0,palette.blue],[.58,palette.purple],[1,palette.pink]])a.addColorStop(at,color);
      return a;
    };
    function box(x, y, w, h, fill, radius = 24, stroke) { ctx.beginPath(); ctx.roundRect(x, y, w, h, preset?.radius??radius); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke(); } }
    function line(points, color = palette.purple, width = 3, amount=1) {
      if(!preset){ctx.beginPath();points.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();return;}
      // Deterministic progressive polylines: no frame-to-frame random jitter.
      const pts=preset?.sketch?points.flatMap((p,i)=>i===0?[p]:Array.from({length:16},(_,j)=>{const a=points[i-1],t=(j+1)/16;return [mix(a[0],p[0],t)+Math.sin(t*Math.PI*4+i)*1.1,mix(a[1],p[1],t)+Math.sin(t*Math.PI*3+i)*1.1];})):points;
      const lengths=pts.slice(1).map((p,i)=>Math.hypot(p[0]-pts[i][0],p[1]-pts[i][1]));let remaining=lengths.reduce((a,b)=>a+b,0)*clamp(amount);
      ctx.beginPath();ctx.moveTo(...pts[0]);
      for(let i=1;i<pts.length&&remaining>0;i++){const p=Math.min(1,remaining/lengths[i-1]);ctx.lineTo(mix(pts[i-1][0],pts[i][0],p),mix(pts[i-1][1],pts[i][1],p));remaining-=lengths[i-1];}
      ctx.strokeStyle=color;ctx.lineWidth=width;ctx.lineCap='round';ctx.lineJoin='round';ctx.stroke();
    }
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
        if(preset){
          const surface=preset.surface,ix=(w-dw)/2,iy=(h-dh)/2;
          ctx.save();
          // Paint follows the actual visible image, not the empty layout slot.
          ctx.beginPath();ctx.rect(0,0,w,h);ctx.clip();
          if(surface.fill){
            ctx.save();
            if(surface.shadow){ctx.shadowColor=surface.shadow.color;ctx.shadowBlur=surface.shadow.blur;ctx.shadowOffsetY=surface.shadow.y;}
            ctx.beginPath();ctx.roundRect(ix,iy,dw,dh,surface.radius);ctx.fillStyle=surface.fill;ctx.fill();ctx.restore();
          }
          ctx.beginPath();ctx.roundRect(ix,iy,dw,dh,surface.radius);ctx.clip();
          ctx.drawImage(im,iw*crop.x,ih*crop.y,sw,sh,ix,iy,dw,dh);ctx.restore();
          if(high>0){
            ctx.save();ctx.globalAlpha*=high;
            const e=preset.emphasis;
            if(e.image==='underline')line([[Math.max(0,ix),Math.min(h,iy+dh)],[Math.min(w,ix+dw),Math.min(h,iy+dh)]],e.stroke,e.width);
            else if(e.image==='outline')line([[ix,iy],[ix+dw,iy],[ix+dw,iy+dh],[ix,iy+dh],[ix,iy]],e.stroke,e.width);
            ctx.restore();
          }
        }else{
          ctx.save();if(opts.paper){ctx.shadowColor='rgba(35,40,65,.14)';ctx.shadowBlur=45;ctx.shadowOffsetY=22;box(0,0,w,h,'#fff',38);ctx.shadowColor='transparent';}ctx.beginPath();if(opts.paper)ctx.roundRect(0,0,w,h,38);else ctx.rect(0,0,w,h);ctx.clip();ctx.drawImage(im,iw*crop.x,ih*crop.y,sw,sh,(w-dw)/2,(h-dh)/2,dw,dh);ctx.restore();
          if(high>0){ctx.save();ctx.globalAlpha*=high;box((w-dw)/2,(h-dh)/2,dw,dh,null,10,palette.blue);ctx.restore();}
        }
      }
      if (layer.text != null && layer.text !== '') {
        let size = layer.fontPx ?? opts.font ?? style.body, rows = String(layer.text).split('\n'), gap=size*style.lineHeight;
        const weight=layer.fontWeight??opts.weight??style.weight;
        if(!Number.isFinite(weight)||weight<100||weight>900)fail(layer,'invalid real font weight');
        if(preset&&!(preset.sketch?[400]:[400,500]).includes(weight))fail(layer,'preset has no loaded font at weight '+weight);
        if(layer.fontFamily&&layer.fontFamily!==style.fontFamily)fail(layer,'font family differs from the shared reference style');
        const pad = opts.panel ? 28 : 0, available = w-pad*2;
        const setFont=()=>{ctx.font=`${weight} ${size}px "${style.fontFamily}", -apple-system, sans-serif`;};setFont();ctx.textBaseline='middle';
        if(preset){
          const wrap=()=>String(layer.text).split('\n').flatMap(row=>{const out=[];let current='';for(const token of row.match(/[A-Za-z0-9_./-]+|[^A-Za-z0-9_./-]/gu)||['']){if(current&&ctx.measureText(current+token).width>available){out.push(current.trim());current=token;}else current+=token;}out.push(current.trim());return out;});
          const min=layer.role==='title'?54:layer.role==='subtitle'?24:30;
          do{setFont();rows=wrap();gap=size*style.lineHeight;if(size+(rows.length-1)*gap<=h+1&&rows.every(row=>ctx.measureText(row).width<=available+1))break;size-=2;}while(size>=min);
          if(size<min)fail(layer,'text overflow after style fitting; shorten content or enlarge its slot');
        }
        if (size+(rows.length-1)*gap > h+1 || rows.some(row=>ctx.measureText(row).width>available+1)) fail(layer, `text overflow in ${Math.round(w)}x${Math.round(h)} at ${size}px; split lines or change rect`);
        ctx.textAlign=layer.align || opts.align || 'center';
        const color=layer.color??opts.color;
        if(typeof color==='string'&&color.startsWith('linear-gradient'))fail(layer,'Canvas text uses color: accent for the shared gradient');
        const accent=color==='accent'||(!color&&opts.gradient)||(!preset&&high>0);
        ctx.fillStyle=accent?g(pad,layer.gradientWidth??available):(preset&&high>0?preset.emphasis.text:(color??fg));
        const tx=ctx.textAlign==='left'?pad:ctx.textAlign==='right'?w-pad:w/2;
        rows.forEach((row,i)=>ctx.fillText(row,tx,(h-(rows.length-1)*gap)/2+i*gap));
      }
      } finally { ctx.restore(); }
    }
    const group = (...roles) => layers.filter(l => roles.includes(l.role));
    const titles=group('title'), subs=group('subtitle'), items=group('item','body'), pics=group('hero','side','detail'), labels=group('label'), results=group('result');
    function heading() { titles.forEach((l,i)=>draw(l,[140,95+i*95,1640,90],{font:58,align:'left'})); subs.forEach((l,i)=>draw(l,[140,885+i*40,1640,42],{font:22,weight:style.sourceWeight,color:palette.grey,align:'right',enterY:0})); }
    function footer() { results.forEach((l,i)=>draw(l,[300,810+i*80,1320,90],{font:58,gradient:true})); }
    const backgroundPhase = phase('advance') ?? phase('enter') ?? 0;
    function beam(){ctx.save();for(let j=0;j<7;j++){ctx.globalAlpha=.08+j*.035;ctx.strokeStyle=g();ctx.lineWidth=2;ctx.beginPath();for(let x=0;x<=W;x+=12){const y=850+Math.sin(x*.004+backgroundPhase*1.3+j*.22)*20*(1+Math.sin(x/W*Math.PI));x?ctx.lineTo(x,y):ctx.moveTo(x,y);}ctx.stroke();}ctx.restore();}
    ctx.save();
    try {
      ctx.fillStyle=bg;ctx.fillRect(0,0,W,H);if(!preset){if(shot.referenceTemplate==='opening')glow(1390,560,650,.24);else glow(1370,450,650,dark?.18:.07);}
      for (const a of animations.filter(a=>a.property==='camera')) { const v=valueAt(a,absoluteFrame); ctx.translate(W/2,H/2);ctx.scale(v.scale,v.scale);ctx.translate(-v.focus[0]*W,-v.focus[1]*H); }
      if(preset){
        const sketch=preset.sketch,trace=phase('advance')??phase('reveal')??1;
        if(shot.implementation==='difference'){
          for(let i=0;i<2;i++){
            box(120+i*850,265,790,540,preset.paper);
            if(sketch)line([[120+i*850,265],[910+i*850,267],[908+i*850,805],[120+i*850,803],[120+i*850,265]],palette.grey,2,trace);
          }
        }else if(shot.implementation==='journey'){
          const n=Math.max(items.length+pics.length,labels.length),step=1680/n;
          for(let i=0;i<n;i++){
            box(120+i*step,300,step-50,490,preset.paper);
            if(sketch)line([[120+i*step,300],[step+70+i*step,302],[step+70+i*step,790],[120+i*step,788]],palette.grey,2,trace);
            if(i<n-1)line([[step+82+i*step,560],[step+108+i*step,560],[step+100+i*step,550]],palette.blue,3,trace);
          }
        }
        for(const slot of slots)draw(slot.layer,slot.rect,{font:slot.font,align:slot.align,weight:style[slot.weight],enterY:20,color:slot.layer.role==='subtitle'||slot.layer.role==='label'?palette.grey:undefined});
        if(shot.implementation==='input'){
          const hero=slots.find(s=>s.layer.role==='hero'),detail=slots.find(s=>s.layer.role==='detail');
          if(hero&&detail){const [x,y,w,h]=hero.rect,[dx,dy,dw,dh]=detail.rect;const visible=(phase('enter',detail.layer.id)??phase('reveal',detail.layer.id)??1)*(1-(phase('exit',detail.layer.id)??0));ctx.save();ctx.globalAlpha*=visible;
            let anchor=[x+w+12,y+h*.55];
            if(hero.layer.assetId===detail.layer.assetId&&detail.layer.crop&&!hero.layer.crop){
              const im=assets[hero.layer.assetId],iw=im.naturalWidth||im.videoWidth||im.width,ih=im.naturalHeight||im.videoHeight||im.height,ratio=Math.min(w/iw,h/ih),c=detail.layer.crop;
              const rx=x+(w-iw*ratio)/2+c.x*iw*ratio,ry=y+(h-ih*ratio)/2+c.y*ih*ratio,rw=c.w*iw*ratio,rh=c.h*ih*ratio;
              line([[rx-3,ry-3],[rx+rw+3,ry-3],[rx+rw+3,ry+rh+3],[rx-3,ry+rh+3],[rx-3,ry-3]],palette.blue,2,trace);anchor=[rx+rw+6,ry+rh/2];
            }
            line([anchor,[dx-55,anchor[1]],[dx-55,dy+dh*.5],[dx-12,dy+dh*.5]],palette.blue,3,trace);
            if(sketch)line([[dx-8,dy-8],[dx+dw+8,dy-7],[dx+dw+7,dy+dh+8],[dx-8,dy+dh+7],[dx-8,dy-8]],palette.grey,2,trace);ctx.restore();}
        }
        // A focus beat draws the underline; the base image is retained as evidence.
        for(const slot of slots.filter(s=>s.layer.role==='result')){const p=phase('highlight',slot.layer.id)??0;if(p>0)line([[slot.rect[0],slot.rect[1]+slot.rect[3]],[slot.rect[0]+Math.min(slot.rect[2],620),slot.rect[1]+slot.rect[3]+(sketch?3:0)]],palette.purple,sketch?4:3,p);}
      } else switch(shot.implementation) {
        case 'opening': {
          const t=backgroundPhase;
          ctx.save(); ctx.translate(1320,570);ctx.rotate(-.12+.11*Math.sin(t*.7));
          for(let j=0;j<40;j++){const v=j/39;ctx.beginPath();for(let i=0;i<=160;i++){const a=i/160*Math.PI*2,rad=1+.065*Math.sin(j*.23+t*2),x=(535+90*v)*Math.cos(a)*rad,y=(180+110*v)*Math.sin(a*2+t*.7)+80*Math.sin(a+t)*(v-.5);i?ctx.lineTo(x,y):ctx.moveTo(x,y);}ctx.strokeStyle=g(-620,1240);ctx.globalAlpha=.2+.6*Math.sin(Math.PI*v);ctx.lineWidth=j%7?1.5:3;ctx.stroke();}ctx.restore();
          const mask=ctx.createLinearGradient(0,0,shot.referenceTemplate==='opening'?1150:1300,0);mask.addColorStop(0,bg);mask.addColorStop(1,'#06070b00');ctx.fillStyle=mask;ctx.fillRect(0,0,W,H);
          [...titles,...items].forEach((l,i)=>draw(l,[150,260+i*178,1500,180],{font:146,align:'left',gradient:i>0}));if(shot.referenceTemplate==='opening'){ctx.save();ctx.globalAlpha*=phase('highlight')??1;box(150,665,280,3,g(150,850),1);ctx.restore();}subs.forEach((l,i)=>draw(l,[155,760+i*60,1450,65],{font:35,weight:500,align:'left'}));pics.forEach(l=>draw(l,[1260,340,490,540]));footer();break;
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
          heading();if(dark)beam();const returnProgress=pics.length?Math.max(...pics.map(l=>phase('reveal',l.id)??(items.length?0:1))):0;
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
  root.IPSceneLibrary = { render, registry, referenceShot, layoutSlots, loadFonts, resolveStyle };
})(typeof window !== 'undefined' ? window : globalThis);
