"""Versioned workbench data adapter over the complete pinned upstream SDKs."""
import asyncio,contextlib,json,os,re,sys,time
import importlib,importlib.metadata
from datetime import datetime,timezone
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit,parse_qs

def timestamp(value):
    if not isinstance(value,(int,float)) or value<=0:return None
    return datetime.fromtimestamp(value,timezone.utc).isoformat()

def verify_python_runtime(runtime):
    report={'mode':runtime.get('mode','venv'),'version':sys.version.split()[0]}
    if report['mode']!='portable':return report
    if report['version']!=runtime.get('version') or Path(sys.prefix).resolve()!=Path(runtime['root']).resolve():raise ValueError('python_runtime_mismatch')
    packages=Path(runtime['packages']).resolve();sys.path.insert(0,str(packages))
    expected=runtime.get('expectedPackages')
    if not isinstance(expected,list) or not expected:raise ValueError('dependency_manifest_mismatch')
    try:
        for item in expected:
            distribution=importlib.metadata.distribution(item['name'])
            if distribution.version!=item['version'] or Path(distribution.locate_file('')).resolve()!=packages:raise ValueError('dependency_manifest_mismatch')
        if not Path(importlib.import_module('curl_cffi').__file__).resolve().is_relative_to(packages):raise ValueError('dependency_manifest_mismatch')
    except importlib.metadata.PackageNotFoundError as error:raise ValueError('dependency_manifest_mismatch') from error
    report.update(packageCount=len(expected),dependencyManifestVerified=True)
    return report

def comment_row(row,post,parent=None):
    if not isinstance(row,dict):raise ValueError('comment_structure_invalid')
    if row.get('aweme_id')!=post or not isinstance(row.get('cid'),str) or not row['cid'] or not isinstance(row.get('text'),str):
        raise ValueError('comment_identity_mismatch')
    return {'id':row['cid'],'author':row.get('user',{}).get('nickname'),'text':row['text'],'publishedAt':timestamp(row.get('create_time')),'parentId':parent,'repliesCount':row.get('reply_comment_total'),'replies':None}

def merge_douyin_replies(parent,rows,post):
    if not isinstance(rows,list):raise ValueError('comment_structure_invalid')
    replies={row['id']:row for row in parent.get('replies') or []}
    for row in rows:
        if not isinstance(row,dict) or row.get('reply_id')!=parent['id'] or row.get('cid')==parent['id']:raise ValueError('reply_identity_mismatch')
        normalized=comment_row(row,post,parent['id']);replies[normalized['id']]=normalized
    if replies:parent['replies']=list(replies.values())

def douyin_comments(rows,post):
    parents={}
    for row in rows:
        parent=comment_row(row,post)
        if parent['id'] in parents:parent['replies']=parents[parent['id']]['replies']
        children=row.get('reply_comment')
        if children is not None:merge_douyin_replies(parent,children,post)
        parents[parent['id']]=parent
    owners={}
    for parent in parents.values():
        for child in parent['replies'] or []:
            if child['id'] in parents or owners.setdefault(child['id'],parent['id'])!=parent['id']:raise ValueError('reply_identity_mismatch')
    return list(parents.values())

async def douyin_comment_pages(api,referer,max_pages,responses,post,parent=None,deadline=None):
    seen=set();cursors={api.cursor};pages=[];reason='page_limit';attempts=0
    for _ in range(max_pages):
        if deadline is not None and time.monotonic()>=deadline:reason='time_budget';break
        offset=len(responses);start=len(api.response)
        attempts+=1
        await api.run(referer=referer,single_page=True)
        received=responses[offset:]
        response=received[0] if len(received)==1 else {}
        failure=None
        if len(received)!=1:failure='response_unavailable'
        elif response.get('httpStatus')!=200:failure='http_error'
        elif type(response.get('statusCode')) is not int or response['statusCode']!=0:failure='platform_error'
        elif not response.get('hasCommentList'):failure='missing_list'
        if failure:api.response[start:]=[];reason=failure;break
        rows=api.response[start:]
        if len(rows)!=response['commentCount']:api.response[start:]=[];reason='sdk_response_incomplete';break
        if parent is None:douyin_comments(rows,post)
        else:merge_douyin_replies({'id':parent},rows,post)
        ids={row['cid'] for row in rows};added=len(ids-seen);seen.update(ids)
        more=response.get('hasMore');cursor=response.get('commentCursor')
        pages.append({'returned':len(rows),'added':added,'hasMore':more,'cursorAdvanced':type(cursor) is int and cursor not in cursors})
        if type(more) in (bool,int) and more==0:reason='end_reached';break
        if type(more) not in (bool,int) or more!=1:reason='continuation_unknown';break
        if not added:reason='no_new_items';break
        if type(cursor) is not int or cursor<0 or cursor in cursors or api.cursor!=cursor:reason='cursor_not_advanced';break
        if api.finished:reason='sdk_stopped';break
        cursors.add(cursor)
    return {'pages':pages,'stopReason':reason,'uniqueComments':len(seen),'requests':attempts}

def xhs_page_comments(state,identifier):
    data=state.get('noteData',{}).get('data',{})
    comments=data.get('commentData')
    if comments is None:return None
    if data.get('noteData',{}).get('noteId')!=identifier:raise ValueError('comment_identity_mismatch')
    if not isinstance(comments,dict) or not isinstance(comments.get('comments'),list):raise ValueError('comment_structure_invalid')
    owners={}
    def normalize(row,parent=None):
        if not isinstance(row,dict) or not isinstance(row.get('id'),str) or not row['id'] or not isinstance(row.get('content'),str):raise ValueError('comment_structure_invalid')
        if row.get('noteId',identifier)!=identifier:raise ValueError('comment_identity_mismatch')
        if row['id']==parent or (row['id'] in owners and owners[row['id']]!=parent):raise ValueError('reply_identity_mismatch')
        owners[row['id']]=parent
        children=row.get('subComments')
        if children is not None and not isinstance(children,list):raise ValueError('comment_structure_invalid')
        return {'id':row['id'],'text':row['content'],'author':row.get('user',{}).get('nickname'),'publishedAt':timestamp(row['time']/1000) if isinstance(row.get('time'),(int,float)) else None,'parentId':parent,'repliesCount':row.get('subCommentCount'),'replies':[normalize(child,row['id']) for child in children] if children is not None else None}
    return {'comments':[normalize(row) for row in comments['comments']],'commentsHasMore':comments.get('hasMore') if isinstance(comments.get('hasMore'),bool) else None,'commentsCursor':comments.get('cursor') if isinstance(comments.get('cursor'),str) else None,'commentsTotal':comments.get('commentCount'),'commentsCoverage':'original_share_page'}

def profile_stop_reason(page):
    if not page['responseHasList']:return 'missing_list'
    more=page['hasMore']
    if type(more) in (bool,int) and more==0:return 'end_reached'
    if not page['added']:return 'no_new_items'
    if not page['cursorAdvanced']:return 'cursor_not_advanced'
    if type(more) not in (bool,int) or more!=1:return 'continuation_unknown'
    return None

async def douyin_profile_pages(account,max_pages,responses,user):
    items={};pages=[];cursors={str(account.cursor)};stop_reason='page_limit'
    for index in range(max_pages):
        previous=account.cursor;offset=len(responses);start=len(account.response)
        await account.run(single_page=True)
        received=responses[offset:];response=received[0] if len(received)==1 else {}
        failure=None
        if len(received)!=1 or not isinstance(response.get('profileRequest'),dict):failure='response_unavailable'
        elif response.get('httpStatus')!=200:failure='http_error'
        elif type(response.get('statusCode')) is not int or response['statusCode']!=0:failure='platform_error'
        elif response.get('hasWorkList') is not True:failure='missing_list'
        rows=account.response[start:]
        if failure is None and len(rows)!=response.get('workCount'):failure='sdk_response_incomplete'
        if failure:
            account.response[start:]=[]
            pages.append({'page':index+1,'responseHasList':response.get('hasWorkList') is True,'added':0,'cursorAdvanced':False,'hasMore':None,'accepted':False,'stopReason':failure})
            stop_reason=failure;break
        accepted={}
        for row in rows:
            identifier=row.get('aweme_id') if isinstance(row,dict) else None
            if not isinstance(row,dict) or row.get('author',{}).get('sec_uid')!=user or not isinstance(identifier,str) or not re.fullmatch(r'\d{10,25}',identifier):raise ValueError('profile_identity_mismatch')
            accepted[identifier]={'id':identifier,'identity':'platform_response','title':row.get('desc') or '账号作品','text':row.get('desc') or '', 'author':row.get('author',{}).get('nickname'),'url':f'https://www.douyin.com/video/{identifier}','imageCount':len(row.get('images') or []),'publishedAt':timestamp(row.get('create_time')),'likes':row.get('statistics',{}).get('digg_count'),'commentsCount':row.get('statistics',{}).get('comment_count'),'comments':[]}
        added=len(accepted.keys()-items.keys());items.update(accepted)
        cursor=response.get('responseCursor')
        valid_cursor=type(cursor) in (int,str) and re.fullmatch(r'\d+',str(cursor)) is not None
        advanced=valid_cursor and str(cursor) not in cursors and str(account.cursor)==str(cursor) and str(previous)!=str(cursor)
        pages.append({'page':index+1,'responseHasList':True,'added':added,'cursorAdvanced':bool(advanced),'hasMore':response.get('hasMore'),'accepted':True})
        reason=profile_stop_reason(pages[-1])
        if reason is not None:stop_reason=reason;break
        if account.finished:stop_reason='sdk_stopped';break
        cursors.add(str(cursor))
    return {'items':list(items.values()),'pages':pages,'coverage':'partial','paginationStopReason':stop_reason}

def align_browser_params(current,observed):
    return current|{key:value for key,value in observed.items() if (key in current or key in {'webid','verifyFp','fp'}) and isinstance(value,str) and value}

def align_query_encoding(query,normalize):
    # WebSign preserves literal '+': encode form spaces before that step.
    return normalize(query).replace('+','%20')

def signed_reply_headers(headers,address):
    url=urlsplit(address)
    if url.scheme!='https' or url.netloc!='www.douyin.com' or url.path!='/aweme/v1/web/comment/list/reply/':return headers
    query=parse_qs(url.query)
    signature=query.get('x-secsdk-web-signature',[]);stamp=query.get('timestamp',[])
    if not signature and not stamp:return headers
    if len(signature)!=1 or not re.fullmatch('[a-f0-9]{32}',signature[0]) or len(stamp)!=1 or not stamp[0].isdigit():raise ValueError('websign_fields_invalid')
    # The original WebSign implementation returns these companion headers.
    return {key:value for key,value in headers.items() if key.lower() not in {'x-secsdk-web-signature','x-secsdk-web-expire'}}|{'x-secsdk-web-signature':signature[0],'x-secsdk-web-expire':stamp[0]}

def align_browser_headers(current,observed):
    if observed.get('observed') is not True:return current
    headers={key:value for key,value in current.items() if key.lower()!='uifid'}
    if isinstance(observed.get('uifid'),str) and observed['uifid']:headers['uifid']=observed['uifid']
    return headers

async def douyin(payload):
    sys.path.insert(0,payload['upstream'])
    from curl_cffi.requests import AsyncSession
    from src.encrypt import DouYinParams
    import src.encrypt.douyin_params as signing
    # The live reply endpoint now carries WebSign too. Reuse the pinned SDK's
    # signer; its older protected-path table omits this exact endpoint.
    signing.DOUYIN_SIGNED_PATHS=signing.DOUYIN_SIGNED_PATHS|{'/aweme/v1/web/comment/list/reply/'}
    normalize_query=signing._normalize_query
    signing._normalize_query=lambda query:align_query_encoding(query,normalize_query)
    from src.interface.account import Account
    from src.interface.detail import Detail
    from src.interface.comment import Comment,Reply
    from src.interface.template import API
    from src.extract import Extractor
    from src.config import Parameter
    from src.custom import DATA_HEADERS,IMPERSONATE,IMAGE_INDEX
    class Quiet:
        def __getattr__(self,name):return lambda *args,**kwargs:None
    responses=[]
    class Client(AsyncSession):
        async def request(self,*args,**kwargs):
            native_headers=payload.get('browserHeaders',{})
            kwargs['headers']=align_browser_headers(kwargs.get('headers') or {},native_headers)
            address=kwargs.get('url') or (args[1] if len(args)>1 else '')
            kwargs['headers']=signed_reply_headers(kwargs['headers'],str(address))
            response=await super().request(*args,**kwargs)
            row={'httpStatus':response.status_code,'bytes':len(response.content)}
            if urlsplit(str(response.url)).path=='/aweme/v1/web/comment/list/reply/':
                row['replyWebSignaturePresent']='x-secsdk-web-signature' in parse_qs(urlsplit(str(response.url)).query)
            if native_headers.get('observed') is True:row['nativeUifidHeaderMatched']=kwargs['headers'].get('uifid')==native_headers.get('uifid')
            if urlsplit(str(response.url)).path=='/aweme/v1/web/aweme/post/':
                query=parse_qs(urlsplit(str(response.url)).query)
                row['profileRequest']={k:query[k][0] for k in ['max_cursor','count','locate_query','show_live_replay_strategy','need_time_list','time_list_query','publish_video_strategy_type','from_user_page','browser_version'] if k in query}
                row['visitorCookieRefreshed']='msToken' in response.cookies
            try:
                data=response.json()
                row.update(statusCode=data.get('status_code'),hasWorkList=isinstance(data.get('aweme_list'),list),hasCommentList=isinstance(data.get('comments'),list),hasMore=data.get('has_more'))
                if row.get('hasWorkList'):
                    row['responseCursor']=data.get('max_cursor') if type(data.get('max_cursor')) in (int,str) else None
                    row['workCount']=len(data['aweme_list'])
                if row.get('hasCommentList'):
                    row['commentCount']=len(data['comments'])
                    row['commentCursor']=data.get('cursor') if type(data.get('cursor')) is int else None
                    row['embeddedReplyCount']=sum(len(c['reply_comment']) for c in data['comments'] if isinstance(c,dict) and isinstance(c.get('reply_comment'),list))
            except ValueError:row['json']=False
            responses.append(row);return response
    cookies={c['name']:c['value'] for c in payload['cookies']}
    cookie='; '.join(f'{key}={value}' for key,value in cookies.items())
    state=Parameter.__new__(Parameter);state.cookie_dict=cookies;state.cookie_str=cookie
    state.headers=DATA_HEADERS|{'x-tt-argus':'1'};state.logger=Quiet();state.set_uif_id()
    API.params['uifid']=payload.get('visitorParams',{}).get('uifid') or state.headers.get('uifid','')
    API.params['msToken']=payload.get('visitorParams',{}).get('msToken') or cookies.get('msToken','');state.headers['User-Agent']=payload['userAgent']
    if version:=re.search(r'Chrome/([\d.]+)',payload['userAgent']):
        API.params['browser_version']=version[1];API.params['engine_version']=version[1]
    browser_params=payload.get('browserParams',{})
    responses.append({'browserParameterComparison':{'observed':bool(browser_params),'differentSdkFields':[key for key,value in API.params.items() if key in browser_params and str(value)!=browser_params[key]],'missingVisitorFields':[key for key in ['webid','verifyFp','fp'] if browser_params.get(key) and not API.params.get(key)]}})
    API.params=align_browser_params(API.params,browser_params)
    async with Client(proxy='http://127.0.0.1:17897',verify=True,timeout=15,impersonate=IMPERSONATE) as client:
        params=SimpleNamespace(headers=state.headers,logger=Quiet(),douyin_params=DouYinParams(),console=Quiet(),max_retry=0,timeout=15,client=client,impersonate=IMPERSONATE,user_agent=payload['userAgent'],max_pages=payload['maxPages'],date_format='%Y-%m-%d %H:%M:%S',CLEANER=Parameter.CLEANER,download=False,original_quality=False)
        if payload['operation']=='profile':
            user=urlsplit(payload['url']).path.rstrip('/').split('/')[-1]
            account=Account(params,cookie=cookie,proxy=None,sec_user_id=user)
            data=await douyin_profile_pages(account,payload['maxPages'],responses,user)
            explanation={'missing_list':f"第 {len(data['pages'])} 页未返回作品列表，已停止续页。",'end_reached':'平台返回本次列表结束标记；完整账号覆盖仍待核验。','no_new_items':'续页没有新增作品编号，已停止续页。','cursor_not_advanced':'续页游标没有推进或出现循环，已停止续页。','continuation_unknown':'平台未返回有效的续页标记，已停止续页。','page_limit':'已达到本次页数上限，后续作品尚未读取。','response_unavailable':'本页请求回执不完整，未接受该页作品。','http_error':'本页网络响应异常，未接受该页作品。','platform_error':'本页平台状态异常，未接受该页作品。','sdk_response_incomplete':'本页作品未被完整读取，未接受该页作品。','sdk_stopped':'上游已停止续页，本次覆盖尚不完整。'}[data['paginationStopReason']]
            return {'status':'partial' if data['items'] else 'blocked','kind':'profile','data':data,'warnings':[explanation,'仅取得公开主页样本；完整分页与全部作品覆盖尚未通过，样本无新增不代表账号未更新。'],'diagnostics':responses}
        identifier=urlsplit(payload['url']).path.rstrip('/').split('/')[-1]
        detail=Detail(params,cookie=cookie,proxy=None,detail_id=identifier)
        await detail.run(referer=payload['url']);row=detail.response
        if not isinstance(row,dict) or row.get('aweme_id')!=identifier:raise ValueError('detail_not_returned')
        images=row.get('images') or [];is_images=row.get('aweme_type')==68 or bool(images)
        image_urls=[(r.get('url_list') or [None])[IMAGE_INDEX] for r in images]
        video_urls=[]
        if not is_images:
            extractor=Extractor(params)
            # The complete pinned SDK selects bitrate and URL index here.
            # Keeping its selection avoids collapsing the raw response to the
            # first generic play address. Original-quality probing is disabled.
            _,_,selected=await extractor._Extractor__extract_video_download(extractor.generate_data_object(row))
            if isinstance(selected,str) and selected:video_urls=[selected]
        if is_images and (not images or not all(isinstance(u,str) for u in image_urls)):raise ValueError('image_list_incomplete')
        if not is_images and not video_urls:raise ValueError('video_address_missing')
        if video_urls:
            selected_url=urlsplit(video_urls[0])
            responses.append({'mediaSelection':{'source':'upstream_extractor','scheme':selected_url.scheme,'host':selected_url.hostname,'route':'official_play' if selected_url.path.rstrip('/') in {'/aweme/v1/play','/aweme/v1/playwm'} else 'other'}})
        data={'id':identifier,'title':row.get('desc') or '抖音作品','text':row.get('desc') or '', 'author':{'name':row.get('author',{}).get('nickname'),'id':row.get('author',{}).get('sec_uid')},'publishedAt':timestamp(row.get('create_time')),'likesRaw':row.get('statistics',{}).get('digg_count'),'commentsCountRaw':row.get('statistics',{}).get('comment_count'),'mediaType':'normal' if is_images else 'video','images':image_urls if is_images else [],'video':None if is_images else {'streams':[{'url':video_urls[0],'codec':'unknown'}]},'comments':[]}
        if payload.get('collectComments') is not True:
            return {'status':'partial','kind':'note','data':data,'warnings':['本次读取作品正文与媒体，评论采集暂缓。'],'diagnostics':responses}
        comments=Comment(params,cookie=cookie,proxy=None,detail_id=identifier,pages=payload['maxPages'],count=20,reply=False)
        # Keep a bounded task below the outer worker timeout and return collected
        # data when the remaining parents cannot be visited in this task.
        deadline=time.monotonic()+120
        main_coverage=await douyin_comment_pages(comments,payload['url'],payload['maxPages'],responses,identifier,deadline=deadline)
        normalized=douyin_comments(comments.response,identifier)
        parents={c['cid']:c for c in comments.response};reply_coverage=[];combined=list(comments.response)
        stop_reasons={'response_unavailable','http_error','platform_error','missing_list','sdk_response_incomplete','time_budget'}
        stop=main_coverage['stopReason'] in stop_reasons
        wanted=[parent for parent in normalized if type(parent['repliesCount']) is int and parent['repliesCount']>0]
        for parent in wanted:
            if stop:break
            reply=Reply(params,cookie=cookie,proxy=None,detail_id=identifier,comment_id=parent['id'],pages=payload['maxPages'],count=3)
            coverage=await douyin_comment_pages(reply,payload['url'],payload['maxPages'],responses,identifier,parent['id'],deadline)
            reply_coverage.append({'parentId':parent['id'],**coverage})
            combined.append(parents[parent['id']]|{'reply_comment':reply.response})
            normalized=douyin_comments(combined,identifier)
            stop=coverage['stopReason'] in stop_reasons
        coverage={'main':main_coverage,'replies':reply_coverage,'replyParentsSkipped':len(wanted)-sum(c['requests']>0 for c in reply_coverage)}
        warnings=['已取得作品详情及有限公开评论，子评论与完整评论覆盖尚未通过。']
        if coverage['replyParentsSkipped']:warnings.append(f"本次有 {coverage['replyParentsSkipped']} 组回复尚未请求，已保留取得的评论；因读取时间或响应异常提前停止，具体原因保留在本次诊断。")
        return {'status':'partial','kind':'note','data':data|{'comments':normalized,'commentsCoverage':coverage},'warnings':warnings,'diagnostics':responses}

async def xhs(payload):
    if payload['operation']=='profile':return {'status':'blocked','kind':'profile','data':{'items':[]},'warnings':['当前匿名采集器尚未接入小红书主页读取；已有 SDK 对照未取得有效数据，未回退个人登录态。'],'diagnostics':[]}
    sys.path.insert(0,payload['upstream'])
    from source import XHS
    from source.expansion.converter import Converter
    class PageConverter(Converter):
        def __init__(self):self.states=[]
        def run(self,content):
            state=self._convert_object(self._extract_object(content))
            self.states.append(state)
            return self._filter_object(state)
    converter=PageConverter()
    cookie='; '.join(f"{c['name']}={c['value']}" for c in payload['cookies'])
    async with XHS(work_path=str(Path.cwd()),folder_name='media',name_format='作品ID',folder_mode=True,cookie=cookie,proxy='http://127.0.0.1:17897',proxy_download=True,timeout=15,max_retry=0,avg_delay=0.1,image_format='AUTO',record_data=False,download_record=False,script_server=False,note_format='') as client:
        client.convert=converter
        rows=[r for r in await client.extract(payload['url'],download=False,index=None,check_record=False) if r]
    if len(rows)!=1:raise ValueError('detail_not_returned')
    row=rows[0];identifier=row.get('作品ID')
    if not isinstance(identifier,str) or not re.fullmatch(r'[a-f0-9]{24}',identifier):raise ValueError('note_identity_invalid')
    requested=urlsplit(payload['url']).path.rstrip('/').split('/')[-1]
    if re.fullmatch(r'[a-f0-9]{24}',requested) and requested!=identifier:raise ValueError('note_identity_mismatch')
    addresses=row.get('下载地址') or []
    if isinstance(addresses,str):addresses=addresses.split()
    if not addresses or not all(isinstance(u,str) for u in addresses):raise ValueError('media_list_missing')
    if row.get('作品类型') not in {'视频','图文'}:raise ValueError('unsupported_media_type')
    video=row.get('作品类型')=='视频'
    page_comments=None
    for state in converter.states if payload.get('collectComments') is True else []:
        found=xhs_page_comments(state,identifier)
        if found is not None:
            if page_comments is not None:raise ValueError('comment_snapshot_ambiguous')
            page_comments=found
    warning='本次读取作品正文与媒体，评论采集暂缓。' if payload.get('collectComments') is not True else '评论仅限本次公开分享页内嵌样本，完整评论与主页尚未接入。' if page_comments is not None else '已取得公开笔记详情与媒体列表，本次页面未返回评论样本，完整主页尚未接入。'
    return {'status':'partial','kind':'note','data':{'id':identifier,'title':row.get('作品标题') or '小红书笔记','text':row.get('作品描述') or '', 'author':{'name':row.get('作者昵称'),'id':row.get('作者ID')},'publishedAt':timestamp(row.get('时间戳')),'likesRaw':row.get('点赞数量'),'commentsCountRaw':row.get('评论数量'),'mediaType':'video' if video else 'normal','images':[] if video else addresses,'video':{'streams':[{'url':addresses[0],'codec':'unknown'}]} if video else None,**(page_comments or {'comments':[]})},'warnings':[warning],'diagnostics':[{'pageStates':len(converter.states),'embeddedCommentsPresent':page_comments is not None}]}

if __name__=='__main__':
    payload=json.load(sys.stdin)
    with open(os.devnull,'w') as sink,contextlib.redirect_stdout(sink),contextlib.redirect_stderr(sink):
        try:
            runtime=verify_python_runtime(payload.get('pythonRuntime',{}))
            result=asyncio.run(xhs(payload) if payload['platform']=='xhs' else douyin(payload))
            result.setdefault('diagnostics',[]).append({'pythonRuntime':runtime})
        except Exception as error:
            import traceback
            result={'status':'failed','errorClass':type(error).__name__,'errorCode':str(error) if isinstance(error,ValueError) and re.fullmatch('[a-z_]+',str(error)) else 'upstream_failed','frames':[{'file':Path(f.filename).name,'line':f.lineno,'function':f.name} for f in traceback.extract_tb(error.__traceback__)[-5:]]}
    sys.stdout.write(json.dumps(result,ensure_ascii=False))
