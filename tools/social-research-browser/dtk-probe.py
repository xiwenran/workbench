"""Bounded native calls to the complete Apache-2.0 DTK project; no pool or server."""
import sys,json,asyncio,contextlib,os,re
sys.path.insert(0,str(__import__('pathlib').Path(sys.argv[1])/'src'))
payload=json.loads(sys.stdin.readline())
protocol=sys.stdout
async def run():
    from dtk.core.types import Platform,BrowserFamily
    from dtk.platforms.douyin.adapter import ADAPTER
    from dtk.platforms.douyin.endpoints import COMMENTS,COMMENT_REPLIES,AUTHOR_POSTS
    from dtk.signing.native.signer import NativeSigner
    from dtk.signing.base import RequestSpec as SignSpec,SigningSession,StaticFingerprint
    from dtk.transport.base import Fingerprint,TransportIdentity,RequestSpec
    from dtk.transport.wreq_transport import WreqTransport
    cookie={c['name']:c['value'] for c in payload['cookies'] if c['domain'].lstrip('.')=='douyin.com' or c['domain'].lstrip('.').endswith('.douyin.com')}
    version=re.search(r'Chrome/(\d+)',payload['userAgent'])
    fingerprint=Fingerprint(browser_family=BrowserFamily.CHROME,browser_major=int(version[1]),user_agent=payload['userAgent'],**payload['fingerprint'])
    identity=TransportIdentity(id='isolated-probe',platform=Platform.DOUYIN,fingerprint=fingerprint,proxy_url='http://127.0.0.1:17897',cookies=cookie)
    profile=ADAPTER.profile_for(fingerprint)
    signer=NativeSigner(Platform.DOUYIN,fill_ms_token=False)
    session=SigningSession(cookies=cookie,proxy_url=identity.proxy_url,identity_id=identity.id)
    import wreq
    from datetime import timedelta
    from urllib.parse import urlsplit
    allowed={'/aweme/v1/web/comment/list/','/aweme/v1/web/comment/list/reply/','/aweme/v1/web/aweme/post/'}
    class ResearchClient:
        def __init__(self,options):
            self.client=wreq.Client(emulation=options.emulation,cookie_store=False,proxies=[wreq.Proxy.all('http://127.0.0.1:17897')],tls_verify=True,tls_verify_hostname=True,redirect=wreq.redirect.Policy.none(),connect_timeout=timedelta(seconds=10))
        async def request(self,method,url,**kwargs):
            target=urlsplit(url)
            if method!=wreq.Method.GET or target.scheme!='https' or target.netloc!='www.douyin.com' or target.path not in allowed:raise ValueError('SDK request outside approved read routes')
            return await self.client.request(method,url,**kwargs)
        def close(self):self.client.close()
    transport=WreqTransport(default_timeout=15,max_clients=1,client_factory=ResearchClient)
    responses=[]
    async def fetch(endpoint,**params):
        request=ADAPTER.build_request(endpoint,profile=profile,**params)
        query=dict(request.get('params') or {})
        if cookie.get('msToken'):query['msToken']=cookie['msToken']
        signed=await signer.sign(SignSpec(method=request['method'],url=request['url'],params=query),StaticFingerprint.of(fingerprint),session)
        target=request['url']+'?'+signed.query
        if urlsplit(target).netloc!='www.douyin.com' or request['method']!='GET':raise ValueError('SDK request outside read-only Douyin route')
        raw=await transport.request(identity,RequestSpec(url=target,method='GET',headers={**request.get('headers',{}),**signed.headers},endpoint=endpoint))
        row={'endpoint':endpoint,'httpStatus':raw.status,'bytes':len(raw.body)};responses.append(row)
        try:
            data=raw.json();row['statusCode']=data.get('status_code');row['hasList']=isinstance(data.get('comments') if endpoint!=AUTHOR_POSTS else data.get('aweme_list'),list)
        except ValueError:return None
        return data
    result={'source':'Evil0ctal/Douyin_TikTok_Download_API','responses':responses,'fabricatedVisitorDisabled':True}
    try:
        post='7692693299932548371'
        data=await fetch(COMMENTS,aweme_id=post,count=5)
        if isinstance(data,dict) and isinstance(data.get('comments'),list):
            comments=data['comments'];result['comments']={'count':len(comments),'identityMatched':all(c.get('aweme_id')==post for c in comments),'hasMore':data.get('has_more')}
            parent=next((c for c in comments if c.get('reply_comment_total',0)>0),None)
            if parent:
                data=await fetch(COMMENT_REPLIES,item_id=post,comment_id=parent['cid'],count=3)
                rows=data.get('comments') if isinstance(data,dict) else None
                result['replies']={'count':len(rows) if isinstance(rows,list) else None,'parentId':parent['cid'],'identityMatched':isinstance(rows,list) and all(c.get('aweme_id')==post and c.get('reply_id')==parent['cid'] for c in rows)}
        user='MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg'
        pages=[];cursor=None;seen=set()
        for index in range(2):
            data=await fetch(AUTHOR_POSTS,sec_user_id=user,cursor=cursor,count=20)
            page={'page':index+1};pages.append(page)
            if not isinstance(data,dict) or not isinstance(data.get('aweme_list'),list):page['state']='missing_list';break
            rows=data['aweme_list']
            if any(r.get('author',{}).get('sec_uid')!=user for r in rows):page['state']='author_mismatch';break
            ids={r['aweme_id'] for r in rows};page['added']=len(ids-seen);page['count']=len(rows);seen.update(ids)
            next_cursor=data.get('max_cursor');page['hasMore']=data.get('has_more');page['cursorAdvanced']=str(next_cursor)!=str(cursor)
            if not data.get('has_more') or not page['cursorAdvanced'] or not page['added']:break
            cursor=str(next_cursor);await asyncio.sleep(2)
        result['profile']={'pages':pages,'unique':len(seen),'paginationPassed':len(pages)>1 and pages[1].get('added',0)>0}
    except Exception as error:result['errorClass']=type(error).__name__
    finally:await transport.close()
    return result
with open(os.devnull,'w') as sink,contextlib.redirect_stdout(sink),contextlib.redirect_stderr(sink):
    try:result=asyncio.run(run())
    except Exception as error:result={'state':'failed','errorClass':type(error).__name__}
protocol.write(json.dumps({'type':'result','data':result})+'\n');protocol.flush()
