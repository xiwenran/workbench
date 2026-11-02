"""Call the complete pinned upstream through its API; input cookies exist only on stdin."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sys
import traceback
from types import SimpleNamespace

payload = json.load(sys.stdin)
upstream = Path(sys.argv[1])
sys.path.insert(0, str(upstream))

class Quiet:
    def __getattr__(self, name):
        return lambda *args, **kwargs: None

async def run():
    from curl_cffi.requests import AsyncSession
    from src.encrypt import DouYinParams
    from src.interface.account import Account
    from src.custom import DATA_HEADERS, USERAGENT, IMPERSONATE
    responses=[]
    class AuditedSession(AsyncSession):
        async def request(self,*args,**kwargs):
            try:
                r=await super().request(*args,**kwargs)
            except Exception as error:
                responses.append({'transportError':type(error).__name__})
                raise
            detail={'httpStatus':r.status_code,'bytes':len(r.content)}
            try:
                data=r.json()
                if isinstance(data,dict):
                    detail['statusCode']=data.get('status_code') if isinstance(data.get('status_code'),int) else None
                    detail['workCount']=len(data['aweme_list']) if isinstance(data.get('aweme_list'),list) else None
            except ValueError:
                detail['json']=False
            responses.append(detail)
            return r
    cookie = '; '.join(f"{c['name']}={c['value']}" for c in payload['cookies'] if c['domain'].lstrip('.').endswith('douyin.com'))
    async with AuditedSession(proxy='http://127.0.0.1:17897', verify=True, timeout=15, impersonate=IMPERSONATE) as client:
        params = SimpleNamespace(headers=DATA_HEADERS, logger=Quiet(), douyin_params=DouYinParams(), console=Quiet(), max_retry=0, timeout=15, client=client, impersonate=IMPERSONATE, user_agent=USERAGENT, max_pages=1)
        # Choose upstream's async client path. Its separate sync proxy branch disables TLS verification.
        # The supplied client still forces the research proxy; the OS also forbids direct connections.
        account = Account(params, cookie=cookie, proxy=None, sec_user_id=payload['userId'])
        await account.run(single_page=True)
        rows = account.response
        return {'state':'data_returned' if rows else 'no_works_returned','count':len(rows),'cursorAdvanced':bool(account.cursor),'ids':[r.get('aweme_id') for r in rows], 'responses':responses, 'cookieSource':'fresh isolated anonymous browser only', 'upstreamPatch':'DOUK_VOLUME runtime directory only; collection logic unchanged'}

with open(os.devnull,'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    try:
        result=asyncio.run(run())
    except Exception as error:
        result={'state':'failed','errorClass':type(error).__name__, 'filename':getattr(error,'filename',None), 'frames':[{'file':f.filename,'line':f.lineno,'function':f.name} for f in traceback.extract_tb(error.__traceback__)[-5:]]}
sys.stdout.write(json.dumps(result))
