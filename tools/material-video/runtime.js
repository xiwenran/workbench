// Motion Prompt #005/#004/#017/#043 adaptations, MIT (c) 2026 Shohei Ohtaki.
// https://showheyohtaki.github.io/motion-prompt/ — geometry and subject adapted.
// All pictures, words, times and shot order come from MATERIAL_DATA.
(()=>{
const D=window.MATERIAL_DATA,W=1920,H=1080,font='-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
const cv=document.querySelector('canvas'),ctx=cv.getContext('2d'),layer=()=>{const c=document.createElement('canvas');c.width=W;c.height=H;return c};
const A=layer(),B=layer(),sample=layer(),sum=layer(),loaded={},videos={},p=(t,a,b)=>Math.max(0,Math.min(1,(t-a)/(b-a))),io=x=>x<.5?4*x*x*x:1-(-2*x+2)**3/2,out=x=>1-(1-x)**3,quad=x=>x<.5?2*x*x:1-(-2*x+2)**2/2,mix=(a,b,x)=>a+(b-a)*x;
cv.width=W;cv.height=H;
function wrap(k,text,size,width,weight=500){k.font=`${weight} ${size}px ${font}`;const lines=[];for(const paragraph of text.split('\n')){let line='';for(const c of paragraph){if(line&&k.measureText(line+c).width>width){lines.push(line);line=c}else line+=c}lines.push(line)}return lines}
function words(k,text,x,y,width,{size=80,min=28,maxLines=3,color='#1d1d1f',weight=500,align='left',leading=1.18}={}){min=Math.min(min,size);let lines;for(;size>=min;size-=2){lines=wrap(k,text,size,width,weight);if(lines.length<=maxLines)break}if(size<min)throw Error('文字超出画面，请缩短或拆分：'+text.slice(0,35));k.fillStyle=color;k.textAlign=align;k.textBaseline='top';lines.forEach((v,i)=>k.fillText(v,x,y+i*size*leading));return lines.length*size*leading}
function gradient(k,x=150,y=0,w=850){const g=k.createLinearGradient(x,y,x+w,y);g.addColorStop(0,'#48a9ff');g.addColorStop(.54,'#8470ff');g.addColorStop(1,'#e479cc');return g}
function energy(t){return Math.sqrt(D.peaks[Math.max(0,Math.min(D.peaks.length-1,Math.floor(t*50)))]||0)}
function ribbon(k,t,amplitude=1){const glow=k.createRadialGradient(1390,560,40,1390,560,650);glow.addColorStop(0,'#51469b45');glow.addColorStop(1,'#06070b00');k.fillStyle=glow;k.fillRect(0,0,W,H);k.save();k.translate(1320,570);k.rotate(-.12+.11*Math.sin(t*.7));for(let j=0;j<40;j++){const v=j/39;k.strokeStyle=gradient(k,-620,0,1240);k.globalAlpha=.2+.6*Math.sin(Math.PI*v);k.lineWidth=j%7===0?3:1.5;k.beginPath();for(let i=0;i<=160;i++){const a=i/160*Math.PI*2,rad=1+.065*Math.sin(j*.23+t*2),x=(535+90*v)*Math.cos(a)*rad,y=(180+110*v)*Math.sin(a*2+t*.7)+80*Math.sin(a+t)*(v-.5)+energy(t)*35*Math.sin(a*5+t*3)*amplitude;i?k.lineTo(x,y):k.moveTo(x,y)}k.stroke()}k.restore()}
function wave(k,t,y=670,w=1450){k.strokeStyle=gradient(k,180,0,w);k.lineWidth=4;k.lineCap='round';k.beginPath();for(let i=0;i<=300;i++){const x=(W-w)/2+i*w/300,idx=Math.floor((t-.8+i*.0045)*50),en=Math.sqrt(D.peaks[Math.max(0,Math.min(D.peaks.length-1,idx))]||0),yy=y+Math.sin(i*.28+t*3.6)*en*140*Math.sin(Math.PI*i/300)**1.2;i?k.lineTo(x,yy):k.moveTo(x,yy)}k.stroke()}
function media(k,key,rect,focus=null,progress=0,sceneId=''){const a=videos[sceneId+':'+key]||loaded[key],mw=a.videoWidth||a.naturalWidth,mh=a.videoHeight||a.naturalHeight;if(!mw||!mh)throw Error('素材未就绪：'+key);const [x,y,w,h]=rect,fit=Math.min(w/mw,h/mh),start={s:fit,x:x+(w-mw*fit)/2,y:y+(h-mh*fit)/2};let target=start;if(focus){const scale=Math.min(w/(focus.w*mw),h/(focus.h*mh));target={s:scale,x:x+w/2-(focus.x+focus.w/2)*mw*scale,y:y+h/2-(focus.y+focus.h/2)*mh*scale}}
 k.save();k.beginPath();k.roundRect(x,y,w,h,22);k.clip();k.fillStyle='#fff';k.fillRect(x,y,w,h);const z=mix(start.s,target.s,progress);k.drawImage(a,mix(start.x,target.x,progress),mix(start.y,target.y,progress),mw*z,mh*z);k.restore();
}
function scene(k,s,time,world){const u=Math.max(0,time),dark=s.theme==='dark'||(s.layout==='hero'&&s.theme!=='light'),ink=dark?'#f5f5f7':'#1d1d1f',sub=dark?'#a5a8b7':'#6e6e73';k.setTransform(1,0,0,1,0,0);k.globalAlpha=1;k.filter='none';k.fillStyle=dark?'#06070b':'#f5f5f7';k.fillRect(0,0,W,H);
 if(s.layout==='hero'){
  ribbon(k,world);k.fillStyle=(()=>{const g=k.createLinearGradient(0,0,1150,0);g.addColorStop(0,dark?'#06070b':'#f5f5f7');g.addColorStop(1,dark?'#06070b00':'#f5f5f700');return g})();k.fillRect(0,0,W,H);
  words(k,s.subtitle||'',150,168,1100,{size:25,color:sub,maxLines:2});const rows=s.title.includes('\n')?s.title.split('\n'):wrap(k,s.title,140,1080,600);if(rows.length>3)throw Error('开场标题过长，请分镜');let y=280;
  rows.forEach((r,i)=>{const start=.35+i*.2,enter=out(p(u,start,start+.65));k.save();k.beginPath();k.rect(145,y,1110,178);k.clip();k.translate(0,(i%2?-60:120)*(1-enter));words(k,r,150,y,1080,{size:146,min:70,maxLines:1,color:i?gradient(k):ink,weight:600});k.restore();y+=178});
  k.save();k.globalAlpha=io(p(u,.75,1.25));k.fillStyle=gradient(k);k.fillRect(150,Math.min(y+25,860),280,3);k.restore();
 }else if(s.layout==='media'&&s.fullBleed){
  const a=videos[s.id+':'+s.asset]||loaded[s.asset],mw=a.videoWidth||a.naturalWidth,mh=a.videoHeight||a.naturalHeight,scale=Math.min(W/mw,H/mh);k.drawImage(a,(W-mw*scale)/2,(H-mh*scale)/2,mw*scale,mh*scale);
 }else if((s.layout==='quote'||s.layout==='wave')&&s.asset){
  const enter=out(p(u,0,.8)),h=words(k,s.title,120,260,760,{size:106,min:68,maxLines:3,color:gradient(k),weight:600});
  if(s.body||s.subtitle)words(k,s.body||s.subtitle,125,Math.min(680,300+h),730,{size:32,maxLines:3,color:sub,leading:1.45});
  k.save();k.translate(80*(1-enter),0);k.globalAlpha=.3+.7*enter;media(k,s.asset,[960,135,800,800],{x:.035,y:.035,w:.93,h:.93},io(p(u,0,s.end-s.start)),s.id);k.restore();
  if(s.layout==='wave'){k.save();k.translate(-160,255);k.scale(.65,.65);wave(k,world,850,1050);k.restore()}
 }else if(s.layout==='wave'){
  words(k,s.subtitle||'',W/2,210,1500,{size:27,color:sub,align:'center'});const two=wrap(k,s.title,158,1550).length>1;words(k,s.title,W/2,300,1550,{size:two?142:158,maxLines:2,color:ink,align:'center'});const wy=two?760:670;k.save();k.beginPath();k.rect(0,wy-155,W*io(p(u,.15,1.7)),310);k.clip();wave(k,world,wy);k.restore();
 }else if(s.layout==='media'||s.layout==='focus'){
  words(k,s.title,120,55,1680,{size:66,maxLines:1,color:ink});media(k,s.asset,[120,180,1680,700],s.layout==='focus'?s.focus:null,io(p(u,.2,1.45)),s.id);if(s.body)words(k,s.body,120,900,1680,{size:25,maxLines:1,color:sub});
 }else if(s.layout==='compare'){
  words(k,s.title,120,70,1680,{size:70,maxLines:1,color:ink});media(k,s.assets[0],[120,240,810,600],null,0,s.id);media(k,s.assets[1],[990,240,810,600],null,0,s.id);if(s.body)words(k,s.body,120,875,1680,{size:28,maxLines:1,color:sub});
 }else{
  const body=s.body||s.subtitle||'',h=words(k,s.title,160,225,1600,{size:110,maxLines:3,color:gradient(k),weight:600});words(k,body,160,Math.min(650,260+h),1500,{size:38,maxLines:4,color:sub,leading:1.5});
 }
}
function transitionAt(t){for(let i=1;i<D.scenes.length;i++){const s=D.scenes[i],tr=s.transition,half=tr.duration/2;if(tr.type!=='cut'&&t>=s.start-half&&t<s.start+half)return {i,s,tr,x:p(t,s.start-half,s.start+half)}}return null}
function raw(k,t){const tr=transitionAt(t);if(!tr){const s=D.scenes.find(s=>t>=s.start&&t<s.end)||D.scenes.at(-1);scene(k,s,t-s.start,t);return}const {i,s,tr:effect,x}=tr,prev=D.scenes[i-1],ka=A.getContext('2d'),kb=B.getContext('2d');scene(ka,prev,t-prev.start,t);scene(kb,s,t-s.start,t);k.setTransform(1,0,0,1,0,0);k.globalAlpha=1;k.fillStyle='#f5f5f7';k.fillRect(0,0,W,H);
 if(effect.type==='whip'){const first=x<.5,v=first?quad(x*2):1-quad((x-.5)*2),sign=first?-1:1,yaw=-sign*.45*v;k.save();k.translate(sign*W*v,0);k.transform(Math.cos(yaw),0,Math.sin(yaw)*.12,1,(1-Math.cos(yaw))*W/2,0);k.drawImage(first?A:B,0,0);k.restore()}
 else if(effect.type==='iris'){k.drawImage(A,0,0);k.save();k.beginPath();const [cx,cy]=effect.origin||[.5,.58];k.arc(cx*W,cy*H,Math.hypot(W,H)*io(x),0,Math.PI*2);k.clip();k.drawImage(B,0,0);k.restore()}
 else if(effect.type==='wipe'){k.drawImage(A,0,0);const pos=-300+(W+600)*io(x);k.save();k.beginPath();k.moveTo(0,0);k.lineTo(pos+220,0);k.lineTo(pos,H);k.lineTo(0,H);k.closePath();k.clip();k.drawImage(B,0,0);k.restore();k.fillStyle=gradient(k);k.globalAlpha=Math.sin(Math.PI*x)*.65;k.beginPath();k.moveTo(pos,0);k.lineTo(pos+70,0);k.lineTo(pos-150,H);k.lineTo(pos-220,H);k.closePath();k.fill();k.globalAlpha=1}
 else if(effect.type==='zoom'){const first=x<.5,v=first?io(x*2):1-io((x-.5)*2),z=first?1+2.5*v:1+.28*v;k.save();k.translate(W/2,H/2);k.scale(z,z);k.globalAlpha=first?1-v*.7:1;k.drawImage(first?A:B,-W/2,-H/2);k.restore()}
 else if(effect.type==='match'){scene(k,s,Math.max(0,t-s.start),t)}
 else{k.drawImage(A,0,0);k.globalAlpha=io(x);k.drawImage(B,0,0);k.globalAlpha=1}
}
const captionSample=document.createElement('canvas');captionSample.width=24;captionSample.height=6;
const captionSampleContext=captionSample.getContext('2d',{willReadFrequently:true});
function captionLines(text){
 ctx.font=`500 40px ${font}`;
 return text.split('\n').flatMap(paragraph=>{
  const units=[];
  for(const char of paragraph){
   if(D.captionClosingMarks.includes(char)&&units.length){
    while(units.length>1&&!units.at(-1).trim())units.pop();
    units[units.length-1]+=char;
   }else units.push(char);
  }
  const lines=[];let line='';
  for(const unit of units){
   if(line&&ctx.measureText(line+unit).width>1660){lines.push(line.trimEnd());line='';}
   line+=line?unit:unit.trimStart();
  }
  if(line)lines.push(line.trimEnd());
  return lines;
 });
}
function darkCaptionRegion(x,y,w,h){
 captionSampleContext.drawImage(cv,x,y,w,h,0,0,24,6);
 const {data}=captionSampleContext.getImageData(0,0,24,6);
 let min=255,max=0;
 for(let i=0;i<data.length;i+=4){
  const luma=.2126*data[i]+.7152*data[i+1]+.0722*data[i+2];
  min=Math.min(min,luma);max=Math.max(max,luma);
 }
 return max<=104&&max-min<=36;
}
function caption(t){
 const c=D.subtitles.find(v=>t>=v.start&&t<v.end);if(!c)return;
 const lines=D.legacyCaptions?wrap(ctx,c.text,40,1660,500):captionLines(c.text);
 if(lines.length>2||lines.some(line=>ctx.measureText(line).width>1660))throw Error('字幕超过两行或宽度不足，请拆句');
 const w=Math.max(...lines.map(l=>ctx.measureText(l).width))+42,h=lines.length*49+20,x=(W-w)/2,y=H-62-h;
 if(!D.legacyCaptions&&darkCaptionRegion(x,y,w,h)){
  const top=y-38,fade=ctx.createLinearGradient(0,top,0,H);
  fade.addColorStop(0,'rgba(0,0,0,0)');fade.addColorStop(1,'rgba(0,0,0,.34)');
  ctx.fillStyle=fade;ctx.fillRect(0,top,W,H-top);
 }else{
  ctx.fillStyle=D.legacyCaptions?'#202027ef':'rgba(32,34,41,.66)';
  ctx.beginPath();ctx.roundRect(x,y,w,h,9);ctx.fill();
 }
 ctx.fillStyle='#fff';ctx.textAlign='center';ctx.textBaseline='top';
 lines.forEach((line,i)=>ctx.fillText(line,W/2,y+10+i*49));
}
async function videoAt(t){const tr=transitionAt(t),active=tr?[D.scenes[tr.i-1],tr.s]:[D.scenes.find(s=>t>=s.start&&t<s.end)||D.scenes.at(-1)];await Promise.all(active.flatMap(s=>Object.keys(D.assets).filter(id=>D.assets[id].kind==='video'&&(s.asset===id||s.assets?.includes(id))).map(async id=>{const v=videos[s.id+':'+id],at=Math.max(0,t-s.start)+(D.assets[id].start||0);if(at>v.duration+.001)throw Error('录屏素材不足：'+id);if(Math.abs(v.currentTime-at)<.0001&&v.readyState>=2)return;await new Promise((r,j)=>{const timer=setTimeout(()=>j(Error('视频定位超时：'+id)),10000);v.addEventListener('seeked',()=>{clearTimeout(timer);r()},{once:true});v.currentTime=Math.min(at,v.duration-.001)})}))) }
window.readyPromise=(async()=>{await document.fonts.ready;await Promise.all(Object.entries(D.assets).map(async([id,a])=>{if(a.kind==='video'){await Promise.all(D.scenes.filter(s=>s.asset===id||s.assets?.includes(id)).map(async s=>{const v=document.createElement('video');v.muted=true;v.preload='auto';const ready=new Promise((r,j)=>{v.onloadeddata=r;v.onerror=()=>j(Error('视频无法加载：'+id))});v.src=a.url;await ready;videos[s.id+':'+id]=v}))}else{const im=document.createElement('img');im.src=a.url;await im.decode();loaded[id]=im}}));await window.drawFrame(0,false);return true})();
window.drawFrame=async(t,blur=true)=>{t=Math.max(0,Math.min(D.duration-.00001,t));const tr=transitionAt(t);ctx.setTransform(1,0,0,1,0,0);ctx.globalAlpha=1;if(blur&&tr?.tr.type==='whip'){const sk=sum.getContext('2d');sk.clearRect(0,0,W,H);for(let j=0;j<9;j++){const st=Math.max(0,Math.min(D.duration-.00001,t+(j/8*3.2-1.6)/30));await videoAt(st);raw(sample.getContext('2d'),st);sk.globalAlpha=1/(j+1);sk.drawImage(sample,0,0)}ctx.drawImage(sum,0,0)}else{await videoAt(t);raw(ctx,t)}caption(t);return true};
const audio=document.querySelector('audio'),button=document.querySelector('button'),seek=document.querySelector('input'),clock=document.querySelector('output');let busy=false;audio.src=D.audio.url;seek.max=D.duration;
button.onclick=async()=>{await window.readyPromise;if(audio.paused){if(audio.currentTime>=D.duration-.05)audio.currentTime=0;await audio.play();button.textContent='暂停'}else{audio.pause();button.textContent='播放'}};
seek.oninput=async()=>{audio.pause();button.textContent='播放';audio.currentTime=+seek.value;await window.drawFrame(+seek.value)};
async function tick(){if(!audio.paused&&!busy){busy=true;try{if(audio.currentTime>=D.duration){audio.pause();button.textContent='重播'}await window.drawFrame(audio.currentTime);seek.value=audio.currentTime;clock.textContent=audio.currentTime.toFixed(2)+' / '+D.duration}catch(e){audio.pause();clock.textContent=e.message}finally{busy=false}}requestAnimationFrame(tick)}tick();
})();
