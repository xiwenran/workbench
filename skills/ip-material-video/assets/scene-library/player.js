/* One browser adapter for preview and offline per-frame export. */
const timeline = window.TIMELINE, media = Object.create(null);
window.readyPromise = Promise.all([window.IPSceneLibrary.loadFonts(timeline).then(proof=>{window.fontProof=proof;}),...Object.entries(timeline.assets).map(async ([id,a]) => {
  if(a.kind === 'image') { const im=new Image();im.src=a.path;await im.decode();media[id]=im; }
  else { const v=document.createElement('video');v.muted=true;v.preload='auto';await new Promise((resolve,reject)=>{v.onloadeddata=resolve;v.onerror=()=>reject(Error('录像无法载入：'+id));v.src=a.path;v.load();});media[id]=v; }
})]);
window.renderScene = async (id, localSeconds) => {
  await window.readyPromise;
  const shot=timeline.shots.find(s=>s.id===id);if(!shot)throw Error('未知镜头：'+id);
  const used=new Set(shot.layers.map(l=>l.assetId).filter(Boolean));
  for(const key of used) if(timeline.assets[key].kind==='video') {
    const v=media[key], time=(timeline.assets[key].start||0)+localSeconds;
    if(time>=v.duration)throw Error('录像超出实际时长：'+key);
    if(Math.abs(v.currentTime-time)>.00001)await new Promise((resolve,reject)=>{v.onseeked=()=>{clearTimeout(timer);resolve();};v.onerror=()=>{clearTimeout(timer);reject(Error('录像定位失败：'+key));};const timer=setTimeout(()=>reject(Error('录像定位超时：'+key)),15000);v.currentTime=time;});
  }
  return window.IPSceneLibrary.render(document.querySelector('canvas').getContext('2d'),shot,shot.startFrame+Math.round(localSeconds*timeline.frame.fps),media,timeline.frame.fps);
};

// The offline exporter calls renderScene directly. Interactive preview reads the same shots.
const seek=document.querySelector('#seek'),button=document.querySelector('#play'),clock=document.querySelector('#clock');
if(seek&&button){
 let playing=false,frame=0,lastTime=0;
 const draw=async()=>{const shot=timeline.shots.find(s=>frame>=s.startFrame&&frame<s.endFrame)||timeline.shots.at(-1);await window.renderScene(shot.id,(frame-shot.startFrame)/timeline.frame.fps);seek.value=frame;clock.value=(frame/timeline.frame.fps).toFixed(2)+' s';};
 const stop=()=>{playing=false;button.textContent='播放画面';};
 seek.addEventListener('input',async()=>{stop();frame=Math.min(+seek.value,timeline.durationFrames-1);await draw();});
 button.addEventListener('click',async()=>{
  if(playing){stop();return;}if(frame>=timeline.durationFrames-1)frame=0;
  playing=true;button.textContent='暂停';lastTime=performance.now()-frame/timeline.frame.fps*1000;
  const tick=async now=>{if(!playing)return;frame=Math.min(timeline.durationFrames-1,Math.floor((now-lastTime)/1000*timeline.frame.fps));try{await draw();}catch(e){stop();clock.value=e.message;return;}if(frame>=timeline.durationFrames-1){stop();return;}requestAnimationFrame(tick);};
  requestAnimationFrame(tick);
 });
 window.readyPromise.then(draw);
}
