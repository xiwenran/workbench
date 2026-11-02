"""Constrain the reviewed XHS SDK's HTTP seam before supplying visitor state."""
from urllib.parse import urlsplit,parse_qs
PROXY='http://127.0.0.1:17897'
PATHS={'/api/sns/web/v1/user_posted','/api/sns/web/v2/comment/page','/api/sns/web/v2/comment/sub/page'}

def restrict_session(session):
    original=session.request
    def request(method,url,**kwargs):
        parsed=urlsplit(url)
        if method.upper()!='GET' or parsed.scheme!='https' or parsed.netloc!='edith.xiaohongshu.com' or parsed.path not in PATHS or parsed.fragment:
            raise ValueError('SDK request outside approved read routes')
        params=parse_qs(parsed.query)
        if parsed.path.endswith('user_posted'):
            if params.get('user_id')!=['645cb6d4000000000f007be8']:raise ValueError('SDK author mismatch')
        elif params.get('note_id')!=[session.research_note_id]:raise ValueError('SDK note mismatch')
        kwargs['allow_redirects']=False
        kwargs['verify']=True
        kwargs['proxies']={'http':PROXY,'https':PROXY}
        return original(method,url,**kwargs)
    session.trust_env=False;session.verify=True;session.request=request
    return session
