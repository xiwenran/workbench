"""Build project-local main-contour masks and a bounded native manifest."""
from pathlib import Path
import json,os,sys
r=Path(sys.argv[1]).resolve();repo=Path(os.environ['VIDEO_RESOURCE_ROOT'])
sys.path[:0]=[os.environ['VIDEO_PYTHON_PACKAGES'],str(repo/'vendor/video/handdraw/scripts')]
import numpy as np
from scipy import ndimage as ndi
from PIL import Image
import stroke_assets
def owned(relative):
 p=r/relative
 if not isinstance(relative,str) or Path(relative).is_absolute() or '\\' in relative or any(x in ('','..','.') or x.startswith('.env') or x in ('.git','.ssh') or 'secret' in x.lower() or 'credential' in x.lower() for x in relative.split('/')):raise ValueError('素材路径无效')
 if not p.resolve().is_relative_to(r) or any(x.is_symlink() for x in [p,*list(p.parents)[:len(p.relative_to(r).parts)-1]]):raise ValueError('素材路径越界或为符号链接')
 return p
def keep(binary,minimum=24):
 labels,_=ndi.label(binary,structure=np.ones((3,3)));valid=np.bincount(labels.ravel())>=minimum;valid[0]=False;return valid[labels]
def boundary(binary):return binary&~ndi.binary_erosion(binary)
preset=json.loads(owned('preset.json').read_text(encoding='utf-8'));speech=json.loads(owned('speech.json').read_text(encoding='utf-8'));scenes=json.loads(owned('scenes.json').read_text(encoding='utf-8'));info=json.loads(owned('project-info.json').read_text(encoding='utf-8'))
if not isinstance(scenes,list) or not 1<=len(scenes)<=100:raise ValueError('scenes.json需要非空场景清单')
cache=r/'drawing-cache';cache.mkdir(exist_ok=True);masks=r/'assets/contours';masks.mkdir(parents=True,exist_ok=True)
if cache.is_symlink() or masks.is_symlink():raise ValueError('工作目录不能是符号链接')
stroke_assets.configure_assets(cache,str(owned('assets/font.ttf')),0,30);actions=[];labels=[];budget=[]
for i,scene in enumerate(scenes):
 start=float(scene['start']);end=float(scene['sceneEnd']);frame=scene['frame'];w=int(frame['w']);h=int(frame['h']);source=owned(scene['image']);identity=scene['id']
 if not isinstance(identity,str) or not identity.replace('-','').replace('_','').isalnum():raise ValueError('场景id只接受字母数字和短横线')
 if not 0<=start<end<=speech['duration'] or i and start<scenes[i-1]['sceneEnd'] or w<=0 or h<=0 or min(frame['x'],frame['y'])<0 or frame['x']+w>preset['width'] or frame['y']+h>preset['layout']['labelBottom']:raise ValueError('场景时间或尺寸越界')
 art=stroke_assets.prepare_artwork(source,w,h);pixels=art['pixels'];alpha=pixels[...,3:4]/255.;rgb=pixels[...,:3]*alpha+255*(1-alpha);lum=rgb@[.299,.587,.114]
 dark=keep(ndi.binary_opening(ndi.binary_closing(ndi.gaussian_filter(lum,2)<155,iterations=2),iterations=1));amber=(rgb[...,0]>150)&(rgb[...,1]>65)&(rgb[...,2]<150)&(rgb[...,0]>rgb[...,1]*1.1);amber=keep(ndi.gaussian_filter(amber.astype(float),1)>.4)
 contour=keep(boundary(dark)|boundary(amber)|boundary(ndi.binary_fill_holes(pixels[...,3]>96)))&(pixels[...,3]>0)
 mask=masks/(identity+'.png');Image.fromarray(contour.astype('uint8')*255).resize(Image.open(source).size,Image.Resampling.NEAREST).save(mask)
 parts=scene.get('parts',[{'id':'complete-scene','polygon':[[0,0],[1,0],[1,1],[0,1]]}]);speed=preset['drawing']['speed']
 meta=stroke_assets.build_illustration(identity,source,w,h,parts=parts,outline_mask_path=mask,seconds=120,drawing={'speed':speed})
 target=min(float(scene.get('drawingSeconds',5)),end-start-.3)
 if target<=0:raise ValueError('场景太短，没有可看清成图的时间')
 playback=max(1.,min(8.,meta['seconds']/target));seconds=meta['seconds']/playback
 if start+seconds+.01>end:raise ValueError('画面过于复杂；请简化内容或调整语义分镜，不能添加静默等画完')
 actions.append({'id':identity,'path':str(source.relative_to(r)).replace(os.sep,'/'),'outlineMask':str(mask.relative_to(r)).replace(os.sep,'/'),'x':frame['x'],'y':frame['y'],'w':w,'h':h,'start':start,'end':start+seconds+.01,'sceneEnd':end,'parts':parts,'drawingSpeed':speed,'drawingPlaybackRate':playback})
 t=preset['title'];labels.append({'text':scene['title'],'start':start,'end':end,'x':t['x'],'y':t['baseline'],'size':t['size'],'color':'#303432','anchor':'ls','bold':True})
 for label in scene.get('labels',[]):labels.append({**label,'start':label.get('start',start+seconds),'end':label.get('end',end),'size':preset['label']['size'],'color':label.get('color','#60635f'),'anchor':'ms'})
 budget.append({'id':identity,'sourceSeconds':meta['seconds'],'renderedSeconds':seconds,'playback':playback,'lineartGate':meta['drawability']['lineart_gate']})
manifest={'version':1,'style':'HANDDRAW','title':info['title'],'width':preset['width'],'height':preset['height'],'fps':30,'voice':{'path':'voice.wav','tail':0},'captionFont':'assets/font.ttf','captions':speech['captions'],'hand':{'path':'assets/ip-hand.png',**preset['hand']},'layout':preset['layout'],'actions':actions,'labels':labels}
(r/'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8');(r/'drawing-budget.json').write_text(json.dumps(budget,ensure_ascii=False,indent=2),encoding='utf-8');print(json.dumps({'scenes':len(actions),'duration':speech['duration'],'status':'prepared_not_quality_accepted'}))
