"""Call the full MIT XHS SDK with signatures from this same anonymous page."""
import sys,json,contextlib,os
sys.path.insert(0,sys.argv[1])
payload=json.loads(sys.stdin.readline())
protocol=sys.stdout
def send(value):
    protocol.write(json.dumps(value,ensure_ascii=False)+'\n');protocol.flush()
def sign(uri,data=None,**unused):
    send({'type':'sign','uri':uri,'data':data})
    answer=json.loads(sys.stdin.readline()).get('signature')
    if not isinstance(answer,dict) or not answer.get('X-s') or not answer.get('X-t'):
        raise RuntimeError('Page signer unavailable')
    return {'x-s':answer['X-s'],'x-t':str(answer['X-t'])}
def run():
    from xhs import XhsClient
    from urllib.parse import urlsplit,parse_qs
    from importlib.util import spec_from_file_location,module_from_spec
    from pathlib import Path
    spec=spec_from_file_location('sdk_boundary',Path(__file__).with_name('sdk-request-boundary.py'));boundary=module_from_spec(spec);spec.loader.exec_module(boundary)
    parsed=urlsplit(payload['url']);note_id=parsed.path.rstrip('/').split('/')[-1]
    token=parse_qs(parsed.query).get('xsec_token',[''])[0]
    if len(note_id)!=24 or any(c not in '0123456789abcdef' for c in note_id):
        return {'source':'ReaJason/xhs','state':'note_not_resolved'}
    cookie='; '.join(f"{c['name']}={c['value']}" for c in payload['cookies'] if c['domain'].lstrip('.')=='xiaohongshu.com' or c['domain'].lstrip('.').endswith('.xiaohongshu.com'))
    client=XhsClient(cookie,user_agent=payload['userAgent'],timeout=12,proxies={'https':'http://127.0.0.1:17897','http':'http://127.0.0.1:17897'},sign=sign)
    client.session.research_note_id=note_id
    boundary.restrict_session(client.session)
    result={'source':'ReaJason/xhs','responses':[]}
    original=client.session.request
    def request(*args,**kwargs):
        kwargs['verify']=True
        response=original(*args,**kwargs)
        row={'httpStatus':response.status_code,'bytes':len(response.content)}
        try:
            d=response.json();row.update({'success':d.get('success'),'code':d.get('code'),'hasData':isinstance(d.get('data'),dict)})
        except ValueError:row['json']=False
        result['responses'].append(row);return response
    client.session.request=request
    result['noteId']=note_id
    try:
        page=client.get_note_comments(note_id,xsec_token=token)
        result['comments']={'responseHasList':isinstance(page.get('comments'),list),'count':len(page['comments']) if isinstance(page.get('comments'),list) else None,'hasMore':page.get('has_more'),'identityMatched':isinstance(page.get('comments'),list) and all(c.get('note_id')==note_id for c in page['comments'])}
        parent=next((c for c in page.get('comments',[]) if int(c.get('sub_comment_count') or 0)>0),None)
        if parent:
            replies=client.get_note_sub_comments(note_id,parent['id'],num=3)
            result['replies']={'responseHasList':isinstance(replies.get('comments'),list),'count':len(replies['comments']) if isinstance(replies.get('comments'),list) else None,'identityMatched':isinstance(replies.get('comments'),list) and all(c.get('note_id')==note_id and c.get('target_comment',{}).get('id')==parent['id'] for c in replies['comments'])}
    except Exception as error:result['commentErrorClass']=type(error).__name__
    # This author was returned by the complete XHS downloader for the video fixture.
    try:
        page=client.get_user_notes('645cb6d4000000000f007be8')
        result['profile']={'responseHasList':isinstance(page.get('notes'),list),'count':len(page['notes']) if isinstance(page.get('notes'),list) else None,'hasMore':page.get('has_more')}
        if page.get('has_more') is True and page.get('cursor'):
            next_page=client.get_user_notes('645cb6d4000000000f007be8',page['cursor'])
            result['profile']['nextCount']=len(next_page['notes']) if isinstance(next_page.get('notes'),list) else None
            result['profile']['paginationPassed']=isinstance(next_page.get('notes'),list) and bool({n['note_id'] for n in next_page['notes']}-{n['note_id'] for n in page.get('notes',[])})
    except Exception as error:result['profileErrorClass']=type(error).__name__
    client.session.close()
    return result
with open(os.devnull,'w') as sink,contextlib.redirect_stdout(sink),contextlib.redirect_stderr(sink):
    try:result=run()
    except Exception as error:result={'state':'failed','errorClass':type(error).__name__}
send({'type':'result','data':result})
