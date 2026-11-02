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
def platform_cookie(c):
    domain=c['domain'].lstrip('.')
    return domain=='douyin.com' or domain.endswith('.douyin.com')

class Quiet:
    def __getattr__(self, name):
        return lambda *args, **kwargs: None

async def run():
    from curl_cffi.requests import AsyncSession
    from src.encrypt import DouYinParams
    from src.interface.account import Account
    from src.interface.comment import Comment, Reply
    from src.interface.template import API
    from src.config import Parameter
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
                    detail['commentCount']=len(data['comments']) if isinstance(data.get('comments'),list) else None
                    more=data.get('has_more')
                    detail['hasMore']=bool(more) if type(more) in (bool,int) and more in (0,1) else None
            except ValueError:
                detail['json']=False
            responses.append(detail)
            return r
    cookie = '; '.join(f"{c['name']}={c['value']}" for c in payload['cookies'] if platform_cookie(c))
    state = Parameter.__new__(Parameter)
    state.cookie_dict={c['name']:c['value'] for c in payload['cookies'] if platform_cookie(c)}
    state.cookie_str=cookie
    state.headers=DATA_HEADERS | {'x-tt-argus':'1'}
    state.logger=Quiet()
    # Reuse upstream's initializer rather than implementing a separate signature path.
    state.set_uif_id()
    if value:=payload.get('visitorParams',{}).get('uifid') or state.headers.get('uifid'):
        API.params['uifid']=value
    API.params['msToken']=state.cookie_dict.get('msToken','')
    user_agent=payload['userAgent']
    state.headers['User-Agent']=user_agent
    import re
    if version:=re.search(r'Chrome/([\d.]+)',user_agent):
        API.params['browser_version']=version[1]
        API.params['engine_version']=version[1]
    async with AuditedSession(proxy='http://127.0.0.1:17897', verify=True, timeout=15, impersonate=IMPERSONATE) as client:
        params = SimpleNamespace(headers=state.headers, logger=Quiet(), douyin_params=DouYinParams(), console=Quiet(), max_retry=0, timeout=15, client=client, impersonate=IMPERSONATE, user_agent=user_agent, max_pages=1)
        if payload.get('cases'):
            from importlib.util import spec_from_file_location,module_from_spec
            spec=spec_from_file_location('douk_cases',Path(__file__).with_name('douk-cases.py'));module=module_from_spec(spec);spec.loader.exec_module(module)
            return await module.collect_cases(payload,params,cookie,responses)
        # Choose upstream's async client path. Its separate sync proxy branch disables TLS verification.
        # The supplied client still forces the research proxy; the OS also forbids direct connections.
        account = Account(params, cookie=cookie, proxy=None, sec_user_id=payload['userId'])
        pages=[]
        seen=set()
        for _ in range(8):
            previous=account.cursor
            await account.run(single_page=True)
            added=0
            for row in account.response:
                if row.get('author',{}).get('sec_uid')!=payload['userId']:
                    raise ValueError('Returned work author mismatch')
                identifier=row.get('aweme_id')
                if not isinstance(identifier,str) or not re.fullmatch(r'\d{10,25}',identifier):
                    raise ValueError('Returned work identity invalid')
                if identifier not in seen:
                    seen.add(identifier);added+=1
            pages.append({'receivedTotal':len(account.response),'unique':len(seen),'added':added,'cursorAdvanced':account.cursor!=previous,'finished':account.finished})
            if account.finished or not added or account.cursor==previous:break
        rows = account.response
        comment=Comment(params,cookie=cookie,proxy=None,detail_id='7700926010677579059',pages=1,count=5,reply=False)
        await comment.run(single_page=True)
        replies=[]
        parent=next((r for r in comment.response if r.get('reply_comment_total',0)>0),None)
        if parent:
            reply=Reply(params,cookie=cookie,proxy=None,detail_id='7700926010677579059',comment_id=parent['cid'],pages=1,count=3)
            await reply.run(single_page=True)
            replies=reply.response
        Path('comment-sample.json').write_text(json.dumps({'postId':'7700926010677579059','comments':[{'id':r.get('cid'),'text':r.get('text'),'createdAt':r.get('create_time'),'repliesCount':r.get('reply_comment_total')} for r in comment.response],'replyParent':parent.get('cid') if parent else None,'replies':[{'id':r.get('cid'),'text':r.get('text'),'createdAt':r.get('create_time')} for r in replies]},ensure_ascii=False,indent=2))
        unique={r['aweme_id']:r for r in rows}
        selected=unique.get('7700926010677579059')
        streams=(selected.get('video',{}).get('play_addr',{}).get('url_list') or []) if selected else []
        candidate={'id':selected['aweme_id'],'url':streams[0]} if streams else None
        Path('verified-works.json').write_text(json.dumps([{'id':r['aweme_id'],'title':r.get('desc'),'kind':r.get('aweme_type'),'author':r.get('author',{}).get('nickname'),'hasVideoAddress':bool(r.get('video',{}).get('play_addr',{}).get('url_list')),'imageCount':len(r.get('images') or [])} for r in unique.values()],ensure_ascii=False,indent=2))
        return {'state':'data_returned' if rows else 'no_works_returned','coverage':'partial','paginationPassed':any(p['added']>0 for p in pages[1:]),'count':len(unique),'pages':pages,'cursorAdvanced':bool(account.cursor),'ids':list(unique),'mediaCandidate':candidate,'comments':len(comment.response),'replies':len(replies), 'responses':responses,'uifidParameterPresent':bool(API.params['uifid']), 'cookieSource':'fresh isolated anonymous browser only', 'upstreamPatch':'DOUK_VOLUME runtime directory only; collection logic unchanged'}

with open(os.devnull,'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    try:
        result=asyncio.run(run())
    except Exception as error:
        result={'state':'failed','errorClass':type(error).__name__, 'filename':getattr(error,'filename',None), 'frames':[{'file':f.filename,'line':f.lineno,'function':f.name} for f in traceback.extract_tb(error.__traceback__)[-5:]]}
sys.stdout.write(json.dumps(result))
