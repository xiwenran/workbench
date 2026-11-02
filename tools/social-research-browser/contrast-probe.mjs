// Bounded anonymous profile comparison against a complete alternative checkout.
import {mkdtemp,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {isolationPolicy} from './isolation.mjs';
const root=await mkdtemp('/private/tmp/xhs-contrast-');
const upstream=path.resolve('.tmp/research-browser-isolation-20261103/upstream/douyin-wm-contrast');
const python=path.join(upstream,'.venv/bin/python');
const code=String.raw`import sys,json,time,requests
sys.path.insert(0,sys.argv[1])
sessions=[];responses=[]
OriginalSession=requests.Session
class ResearchSession(OriginalSession):
 def __init__(self):
  super().__init__();self.trust_env=False
  self.proxies={'http':'http://127.0.0.1:17897','https':'http://127.0.0.1:17897'}
  self.verify=True;sessions.append(self)
 def request(self,*args,**kwargs):
  kwargs['verify']=True
  response=super().request(*args,**kwargs)
  row={'status':response.status_code,'bytes':len(response.content)}
  try:
   data=response.json()
   if isinstance(data,dict):row.update({'keys':sorted(data.keys()),'works':len(data['aweme_list']) if isinstance(data.get('aweme_list'),list) else None})
  except ValueError:pass
  responses.append(row);return response
requests.Session=ResearchSession
import douyin_user
author='MS4wLjABAAAApKVCtCKft9iN2meGcPWZn7f70GSrdf0Qyb0wKvOY01M'
result={'source':'gdSHAY/douyin-wm-downloader','anonymousInitiallyEmpty':all(not list(s.cookies) for s in sessions),'pages':[]}
try:
 cursor='0';seen=set()
 for index in range(2):
  page=douyin_user.fetch_posts(author,cursor=cursor,use_cache=False)
  ids={str(p.get('aweme_id') or p.get('id')) for p in page['posts']}
  valid=responses[-1].get('works') is not None
  result['pages'].append({'count':len(page['posts']),'added':len(ids-seen),'responseHasList':valid,'cursorAdvanced':page['cursor']!=cursor if valid else None,'hasMore':page['has_more'] if valid else None})
  seen.update(ids)
  if not valid:break
  if not page['has_more'] or page['cursor']==cursor:break
  cursor=page['cursor'];time.sleep(3)
except Exception as error:result['errorClass']=type(error).__name__
result['responses']=responses
result['loggedInMarkerAbsent']=all(not any(k in s.cookies for k in ['sessionid','sessionid_ss','sid_guard']) for s in sessions)
result['paginationPassed']=len(result['pages'])==2 and result['pages'][1]['added']>0
for s in sessions:s.close()
print(json.dumps(result))`;
await writeFile(path.join(root,'sandbox.sb'),isolationPolicy({root,readPaths:[upstream]}));
const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),python,'-c',code,upstream],{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,PYTHONDONTWRITEBYTECODE:'1',WM_DL_DATA_DIR:root},stdio:['ignore','pipe','pipe']});
let output='',stderrBytes=0;child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>stderrBytes+=b.length);
let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM')},90000);
const exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)});clearTimeout(timer);
const result=exitCode===0?JSON.parse(output):{};
await writeFile(path.join(root,'receipt.json'),JSON.stringify({exitCode,timedOut,stderrBytes,result},null,2));
console.log(JSON.stringify({directory:root,exitCode,timedOut,stderrBytes,result}));
process.exitCode=exitCode===0&&result.paginationPassed?0:1;
