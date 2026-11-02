"""Bounded public detail/comment checks using the complete upstream API classes."""
from pathlib import Path
import json
import re

async def collect_cases(payload,params,cookie,responses):
    from src.interface.detail import Detail
    from src.interface.comment import Comment, Reply
    from src.interface.account import Account
    cases=[]
    candidates=[]
    for url in payload['cases']:
        identifier=url.rstrip('/').split('/')[-1]
        report={'id':identifier,'detailMatched':False}
        start=len(responses)
        detail=Detail(params,cookie=cookie,proxy=None,detail_id=identifier)
        await detail.run(referer=url)
        row=detail.response
        if isinstance(row,dict) and row.get('aweme_id')==identifier:
            report.update({'detailMatched':True,'title':row.get('desc'),'author':row.get('author',{}).get('nickname'),'authorId':row.get('author',{}).get('sec_uid')})
            streams=row.get('video',{}).get('play_addr',{}).get('url_list') or []
            report['videoAddressPresent']=bool(streams)
            if streams:candidates.append({'id':identifier,'url':streams[0]})
            comment=Comment(params,cookie=cookie,proxy=None,detail_id=identifier,pages=1,count=5,reply=False)
            await comment.run(referer=url,single_page=True)
            report['comments']=len(comment.response)
            parent=next((r for r in comment.response if r.get('reply_comment_total',0)>0),None)
            if parent:
                reply=Reply(params,cookie=cookie,proxy=None,detail_id=identifier,comment_id=parent['cid'],pages=1,count=3)
                await reply.run(referer=url,single_page=True)
                report['replies']=len(reply.response)
            else:report['replyProbe']='no_parent_with_replies_in_sample'
        else:report['state']='detail_not_returned'
        report['responses']=responses[start:]
        cases.append(report)
        Path('case-results.json').write_text(json.dumps(cases,ensure_ascii=False,indent=2))
    profile=None
    author=next((r['authorId'] for r in cases if r.get('authorId') and re.fullmatch(r'MS4wLjAB[A-Za-z0-9_-]+',r['authorId'])),None)
    if author:
        account=Account(params,cookie=cookie,proxy=None,sec_user_id=author)
        pages=[];seen=set()
        for _ in range(2):
            before=account.cursor
            await account.run(single_page=True)
            previous=len(seen)
            for row in account.response:
                if row.get('author',{}).get('sec_uid')!=author:raise ValueError('Fixture profile author mismatch')
                seen.add(row['aweme_id'])
            pages.append({'unique':len(seen),'added':len(seen)-previous,'cursorAdvanced':account.cursor!=before})
            if account.finished or not pages[-1]['added']:break
        profile={'authorId':author,'pages':pages,'paginationPassed':len(pages)>1 and pages[1]['added']>0}
    return {'state':'case_results','allCasesSucceeded':all(r['detailMatched'] for r in cases),'cases':cases,'profile':profile,'mediaCandidates':candidates}
