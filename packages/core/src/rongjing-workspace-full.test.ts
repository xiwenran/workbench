import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {WorkbenchService} from './workbench-service.js';
import {imageDimensions} from './rongjing-worker.js';
import type {RongjingJob,RongjingCollageTemplate} from './rongjing-workspace.js';

const worker=process.env.TUYAN_TEST_RONGJING_WORKER??path.resolve('../rongjing/agent_tools/tuyan_worker.py');
test('新增六页桥：本地处理实物、AI模拟、软移除与重开历史',{skip:!existsSync(worker),timeout:120000},async()=>{
  const base=path.resolve('.tmp/ui-migration-20261017/rongjing-bridge/full');await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'run-'));
  const python=process.env.TUYAN_TEST_PYTHON??(await promisify(execFile)('which',['python3'])).stdout.trim();
  await promisify(execFile)(python,['-c',`from PIL import Image,ImageDraw
import av,numpy as np,sys,wave
from pathlib import Path
p=Path(sys.argv[1]); bg=Image.new('RGB',(320,240),'#555555'); d=ImageDraw.Draw(bg); d.rectangle((30,30,290,210),fill=(0,255,0)); bg.save(p/'bg.png')
im=Image.new('RGB',(160,100),'#ececec'); ImageDraw.Draw(im).text((20,20),'Tuyan fixture',fill='blue'); im.save(p/'page.png')
with av.open(str(p/'clip.mp4'),'w') as c:
 s=c.add_stream('libx264',rate=5); s.width=64; s.height=48; s.pix_fmt='yuv420p'
 for i in range(3):
  frame=av.VideoFrame.from_ndarray(np.full((48,64,3),i*60,dtype=np.uint8),format='rgb24')
  for packet in s.encode(frame): c.mux(packet)
 for packet in s.encode(): c.mux(packet)
with wave.open(str(p/'tone.wav'),'wb') as w:
 w.setnchannels(1);w.setsampwidth(2);w.setframerate(48000);w.writeframes(np.zeros(48000,dtype=np.int16).tobytes())
`,root]);
  const fileData=async(name:string)=>`data:image/png;base64,${(await fs.readFile(path.join(root,name))).toString('base64')}`;
  const options={appDataDir:path.join(root,'app'),projectsRoot:path.join(root,'projects'),rongjing:{python,worker,dataRoot:path.join(root,'data')}};
  let service=new WorkbenchService(options);
  let requests=0;
  const server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;assert.equal(req.url,'/v1/images/generations');assert.equal(JSON.parse(body).n,1);requests++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{b64_json:(await fs.readFile(path.join(root,'page.png'))).toString('base64')}]}));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  try {
    const ws=service.rongjingWorkspace;
    const project=await service.createProject({name:'六页桥本地验收',primaryLanguage:'zh'});
    const bg=await ws.uploadBackground(await fileData('bg.png')),page=await ws.uploadBackground(await fileData('page.png'));
    const {template}=await ws.saveTemplate({backgroundId:bg.backgroundId,name:'屏幕fixture',category:'教室场景',templateType:'screen',points:[[30,30],[290,30],[290,210],[30,210]],outputWidth:160,outputHeight:120});
    const detected=await ws.detectTemplate({templateKey:template.key,templateType:'screen'});assert.equal(detected.points.length,4);
    await assert.rejects(ws.detectTemplate({backgroundId:bg.backgroundId,templateKey:template.key,templateType:'screen'} as never),/单个/);
    const preview=await ws.previewTemplate({templateKey:template.key,sourceBackgroundId:page.backgroundId,points:template.points,templateType:'screen',fit:'contain'});
    assert.equal(imageDimensions(await fs.readFile(await ws.previewFile(preview.previewId))).width,320);
    const source=await ws.uploadSource(project.id,await fileData('page.png')),refs=[{sourceId:source.sourceId}];
    const completed:RongjingJob[]=[];
    const finish=async(start:RongjingJob)=>{
      let job=start;
      for(let i=0;i<2000&&job.status==='running';i++){await new Promise(r=>setTimeout(r,25));job=await ws.readJob(project.id,job.id);}
      assert.equal(job.status,'completed',job.error);assert.ok(job.results.length);completed.push(job);return job;
    };
    const collage:RongjingCollageTemplate={name:'双图',layout:'grid',rows:1,cols:2,gap:4,padding:2,backgroundColor:'#FFFFFF',cellAspectRatio:1.6,outputWidth:320,outputHeight:120,outputCount:1};
    await ws.saveCollageTemplate(collage.name,collage);assert.equal((await ws.collageTemplates()).templates[0]!.name,collage.name);
    await finish(await ws.operation(project.id,{kind:'collage',sources:[...refs,...refs],template:collage,format:'PNG',diversify:'low'}));
    await finish(await ws.operation(project.id,{kind:'dewatermark',sources:refs,strength:'medium',format:'PNG'}));
    const divergent=await finish(await ws.start(project.id,{groups:[{id:'g',name:'组',sources:refs,templateKeys:[template.key]}],format:'JPEG',fit:'cover',maxWidth:0,realismEnabled:false,realismStrength:0,diversify:'medium'}));
    assert.equal(imageDimensions(await fs.readFile(await ws.resultFile(project.id,divergent.id,0))).extension,'jpg');
    const asset=async(file:string,kind:'video'|'audio'|'office')=>ws.uploadAsset(project.id,new Blob([await fs.readFile(path.join(root,file))]).stream(),kind,file);
    const video=await asset('clip.mp4','video'),audio=await asset('tone.wav','audio');
    const music=await ws.importMusic(project.id,audio.assetId);assert.equal(music.tracks.length,1);assert.match(music.tracks[0]!.previewUrl,/\/music\//);
    await assert.rejects(ws.musicFile('../outside'),/标识/);
    await finish(await ws.operation(project.id,{kind:'video',assetIds:[video.assetId],templateKeys:[template.key],maxWidth:0,realismEnabled:false,realismStrength:0}));
    const pages=await finish(await ws.operation(project.id,{kind:'page-video',groups:[{id:'pages',name:'页面',sources:[...refs,...refs],templateKeys:[template.key]}],holdSeconds:0.4,turnSeconds:0.2,fps:5,direction:'right_to_left',musicMode:'fixed',musicIds:[music.tracks[0]!.id],musicVolume:35,maxWidth:0,realismEnabled:false,realismStrength:0}));
    const pageVideo=await ws.resultFile(project.id,pages.id,0);
    const probe=await promisify(execFile)(python,['-c',"import av,sys,json; c=av.open(sys.argv[1]); print(json.dumps({'video':len(c.streams.video),'audio':len(c.streams.audio)}))",pageVideo]);
    assert.deepEqual(JSON.parse(probe.stdout),{video:1,audio:1});
    const backends=await ws.officeBackends();
    if(backends.backends.includes('libreoffice')&&process.env.TUYAN_TEST_OFFICE==='1') {
      const PptxGenJS=((await import('pptxgenjs')) as any).default;const deck=new PptxGenJS();deck.addSlide().addText('Office fixture',{x:1,y:1,w:4,h:1});await deck.writeFile({fileName:path.join(root,'one.pptx')});
      const document=await asset('one.pptx','office');
      await finish(await ws.operation(project.id,{kind:'office',assetIds:[document.assetId],documentType:'ppt',maxPages:1,backend:'libreoffice'}));
    }
    ws.setImageCredentialsReader(async()=>({apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${port}/v1`,model:'gpt-image-2'}));
    const ai=await finish(await ws.operation(project.id,{kind:'ai-background',target:'屏幕',device:'教室大屏',scene:'教室',greenscreen:true,decor:'',light:'',angle:'',extra:'fixture',aspectRatio:'4:3',count:1}));
    assert.equal(requests,1);assert.equal(JSON.stringify(ai).includes('fixture-only'),false);
    const derived=await ws.useResultAsBackground(project.id,ai.id,0);assert.equal(derived.width,160);
    await assert.rejects(ws.trashTemplate(template.key,{confirm:false,expectedKey:template.key}),/确认/);
    await ws.trashCollageTemplate(collage.name,{confirm:true,expectedKey:collage.name});
    await ws.trashTemplate(template.key,{confirm:true,expectedKey:template.key});
    assert.equal((await ws.listTemplates()).templates.length,0);assert.ok((await fs.readdir(path.join(root,'data','trash'))).length>=2);
    await service.dispose();service=new WorkbenchService(options);
    assert.equal((await service.rongjingWorkspace.history(project.id)).jobs.length,completed.length);
    assert.equal((await service.rongjingWorkspace.aiHistory(project.id)).jobs.length,1);
    assert.ok((await fs.stat(await service.rongjingWorkspace.resultFile(project.id,pages.id,0))).size>0);
    await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({completed,officeBackends:backends,aiRequests:requests,historyAfterReopen:completed.length,videoAudioProbe:JSON.parse(probe.stdout)},null,2));
    console.log(`FULL_BRIDGE_EVIDENCE=${root}`);
  } finally {await service.dispose();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
