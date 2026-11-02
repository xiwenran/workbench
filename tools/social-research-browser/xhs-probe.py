"""Validate the complete XHS project inside the inherited research sandbox."""
import asyncio
import contextlib
import hashlib
import json
import os
from pathlib import Path
import sys
import traceback
payload=json.load(sys.stdin)
sys.path.insert(0,sys.argv[1])

async def run():
    from source import XHS
    cookie='; '.join(f"{c['name']}={c['value']}" for c in payload['cookies'] if c['domain'].lstrip('.')=='xiaohongshu.com' or c['domain'].lstrip('.').endswith('.xiaohongshu.com'))
    # Zero retries still performs the initial request, as verified in upstream's retry decorator.
    async with XHS(work_path=str(Path.cwd()),folder_name='media',cookie=cookie,proxy='http://127.0.0.1:17897',proxy_download=True,timeout=15,max_retry=0,avg_delay=0.1,image_format='AUTO',record_data=False,download_record=False,script_server=False,note_format='') as xhs:
        responses=[]
        def audit(client):
            original=client.get
            async def get(*args,**kwargs):
                try:r=await original(*args,**kwargs)
                except Exception as error:
                    responses.append({'transportError':type(error).__name__});raise
                detail={'httpStatus':r.status_code,'bytes':len(r.content)}
                if 'text/html' in r.headers.get('content-type',''):
                    import re
                    detail['initialStatePresent']='__INITIAL_STATE__' in r.text
                    from urllib.parse import urlsplit
                    note_id=urlsplit(str(r.url)).path.rstrip('/').split('/')[-1]
                    detail['resolvedNoteId']=note_id if len(note_id)==24 and all(c in '0123456789abcdef' for c in note_id) else None
                    detail['expectedIdPresent']=bool(detail['resolvedNoteId'] and detail['resolvedNoteId'] in r.text)
                    if title:=re.search(r'<title[^>]*>(.*?)</title>',r.text,re.S):detail['pageTitle']=title[1][:80]
                responses.append(detail)
                return r
            client.get=get
        audit(xhs.manager.request_client)
        audit(xhs.manager.download_client)
        results=await xhs.extract(payload['url'],download=not payload.get('metadataOnly',False),index=None,check_record=False)
        files=[{'name':str(p.resolve().relative_to(Path.cwd())),'bytes':p.stat().st_size} for p in Path('media').rglob('*') if p.is_file() and p.suffix.lower() in {'.jpg','.jpeg','.png','.webp','.heic','.avif','.mp4','.mov'}]
        notes=[]
        source_checks=[]
        for r in results:
            if not r:continue
            addresses=r.get('下载地址','').split() if isinstance(r.get('下载地址'),str) else r.get('下载地址') or []
            notes.append({'id':r.get('作品ID'),'title':r.get('作品标题'),'type':r.get('作品类型'),'expectedMedia':len(addresses),'addressDigests':[hashlib.sha256(u.encode()).hexdigest() for u in addresses]})
            if payload.get('metadataOnly') and r.get('作品ID')=='6ae58aed000000001200ebd6' and len(addresses)==6:
                # Verify the two identical output files against separate sequential source responses.
                for index in (2,4):
                    response=await xhs.manager.download_client.get(addresses[index-1])
                    response.raise_for_status()
                    source_checks.append({'index':index,'bytes':len(response.content),'sha256':hashlib.sha256(response.content).hexdigest()})
        return {'state':'media_saved' if files else 'data_returned' if notes else 'no_media','returnedRows':sum(bool(r) for r in results),'notes':notes,'sourceChecks':source_checks,'files':files,'responses':responses,'cookieSource':'isolated anonymous xhs context only','tlsVerification':True}

with open(os.devnull,'w') as sink,contextlib.redirect_stdout(sink),contextlib.redirect_stderr(sink):
    try: result=asyncio.run(run())
    except Exception as error: result={'state':'failed','errorClass':type(error).__name__,'filename':getattr(error,'filename',None),'frames':[{'file':f.filename,'line':f.lineno,'function':f.name} for f in traceback.extract_tb(error.__traceback__)[-4:]]}
sys.stdout.write(json.dumps(result))
