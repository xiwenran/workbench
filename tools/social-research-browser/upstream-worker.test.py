import importlib.util
import unittest
import sys,tempfile
from pathlib import Path
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('worker',Path(__file__).with_name('upstream-worker.py'))
worker=importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

class DouyinQueryEncoding(unittest.TestCase):
    def test_reply_headers_match_the_sdk_generated_signature_and_expiry(self):
        address='https://www.douyin.com/aweme/v1/web/comment/list/reply/?timestamp=1700000000&x-secsdk-web-signature='+'a'*32
        result=worker.signed_reply_headers({'Cookie':'synthetic','X-SecSDK-Web-Signature':'old'},address)
        self.assertEqual(result,{'Cookie':'synthetic','x-secsdk-web-signature':'a'*32,'x-secsdk-web-expire':'1700000000'})
        for other in [address.replace('www.douyin.com','unrelated.example'),address.replace('/reply/','/'),address.replace('https:','http:')]:
            self.assertEqual(worker.signed_reply_headers({'Accept':'application/json'},other),{'Accept':'application/json'})
        for invalid in [address.replace('a'*32,'invalid'),address+'&timestamp=1700000001',address.replace('1700000000','unknown')]:
            with self.assertRaisesRegex(ValueError,'websign_fields_invalid'):worker.signed_reply_headers({},invalid)

    def test_websign_keeps_spaces_literal_plus_unicode_and_repeated_values(self):
        from urllib.parse import urlencode,unquote,quote,parse_qsl
        values={'os_name':'Mac OS','browser_name':'Chrome Mobile','literal':'a+b','unicode':'中文 空格','repeated':['one two','three+four']}
        encoded=worker.align_query_encoding(values,lambda query:urlencode(query,doseq=True))
        # Pinned WebSign decodes with unquote, rather than unquote_plus.
        wire='&'.join(quote(unquote(k),safe='*-._')+'='+quote(unquote(v),safe='*-._') for k,v in (part.split('=',1) for part in encoded.split('&')))
        self.assertEqual(parse_qsl(wire),parse_qsl(urlencode(values,doseq=True)))
        self.assertIn('literal=a%2Bb',wire)
        self.assertIn('os_name=Mac%20OS',wire)

class DouyinComments(unittest.TestCase):
    def comment(self,id='parent',**extra):
        return {'cid':id,'aweme_id':'post','text':'正文','create_time':1700000000,'reply_comment_total':2}|extra

    def reply(self,id='child',parent='parent',**extra):
        return self.comment(id,reply_id=parent,**extra)

    def test_embedded_replies_from_all_parents_are_retained(self):
        rows=[self.comment(reply_comment=[self.reply()]),self.comment('other',reply_comment=[self.reply('another','other')])]
        result=worker.douyin_comments(rows,'post')
        self.assertEqual([r['replies'][0]['parentId'] for r in result],['parent','other'])
        self.assertEqual(result[0]['replies'][0]['publishedAt'],'2023-11-14T22:13:20+00:00')

    def test_repeated_pages_and_separate_reply_response_merge_by_id(self):
        parent=worker.douyin_comments([self.comment(reply_comment=[self.reply()]),self.comment(reply_comment=None),self.comment(reply_comment=[self.reply(text='新版正文'),self.reply('new')])],'post')[0]
        self.assertEqual([r['id'] for r in parent['replies']],['child','new'])
        self.assertEqual(parent['replies'][0]['text'],'新版正文')

    def test_missing_or_empty_embedded_reply_list_does_not_prove_no_replies(self):
        for extra in [{},{'reply_comment':None},{'reply_comment':[]}]:
            self.assertIsNone(worker.douyin_comments([self.comment(**extra)],'post')[0]['replies'])

    def test_wrong_parent_post_and_malformed_replies_are_rejected(self):
        for children in [[self.reply(parent='wrong')],[self.reply(aweme_id='other')],[self.reply('parent')],[None],{}]:
            with self.assertRaises(ValueError):worker.douyin_comments([self.comment(reply_comment=children)],'post')
        with self.assertRaisesRegex(ValueError,'comment_structure_invalid'):worker.douyin_comments([None],'post')

    def test_one_reply_cannot_belong_to_two_parents(self):
        main=self.comment(reply_comment=[self.reply()]);other=self.comment('other',reply_comment=[self.reply(parent='other')])
        for rows in [[main,other],[main,self.comment('other'),other]]:
            with self.assertRaisesRegex(ValueError,'reply_identity_mismatch'):worker.douyin_comments(rows,'post')

class CommentPagination(unittest.IsolatedAsyncioTestCase):
    def row(self,id,parent=None):
        return {'cid':id,'aweme_id':'post','text':id,**({'reply_id':parent} if parent else {})}

    def api(self,pages,responses):
        class FakeAPI:
            cursor=0;finished=False
            def __init__(self):self.response=[];self.requested=[]
            async def run(self,**kwargs):
                self.requested.append(self.cursor)
                rows,cursor,more,extra=pages[len(self.requested)-1]
                self.response.extend(rows);self.cursor=cursor;self.finished=more==0
                responses.append({'httpStatus':200,'statusCode':0,'hasCommentList':True,'commentCount':len(rows),'commentCursor':cursor,'hasMore':more}|extra)
        return FakeAPI()

    async def test_reply_follows_returned_cursor_and_deduplicates_page_progress(self):
        responses=[];api=self.api([([self.row('a','p')],3,1,{}),([self.row('a','p'),self.row('b','p')],8,0,{})],responses)
        result=await worker.douyin_comment_pages(api,'referer',3,responses,'post','p')
        self.assertEqual(api.requested,[0,3]);self.assertEqual(result['stopReason'],'end_reached')
        self.assertEqual([p['added'] for p in result['pages']],[1,1]);self.assertEqual(result['uniqueComments'],2)

    async def test_empty_end_differs_from_empty_continuation_and_missing_list(self):
        for more,extra,reason in [(0,{},'end_reached'),(1,{},'no_new_items'),(0,{'hasCommentList':False},'missing_list')]:
            responses=[];api=self.api([([],0,more,extra)],responses)
            result=await worker.douyin_comment_pages(api,'ref',3,responses,'post')
            self.assertEqual(result['stopReason'],reason);self.assertEqual(api.requested,[0])

    async def test_cursor_cycle_and_unknown_continuation_do_not_make_extra_requests(self):
        responses=[];api=self.api([([self.row('a')],2,1,{}),([self.row('b')],0,1,{})],responses)
        result=await worker.douyin_comment_pages(api,'ref',3,responses,'post')
        self.assertEqual(result['stopReason'],'cursor_not_advanced');self.assertEqual(api.requested,[0,2])
        for value in [None,'1',2]:
            responses=[];api=self.api([([self.row('a')],2,value,{})],responses)
            result=await worker.douyin_comment_pages(api,'ref',3,responses,'post')
            self.assertEqual(result['stopReason'],'continuation_unknown');self.assertEqual(api.requested,[0])

    async def test_http_platform_and_sdk_failures_discard_only_unaccepted_page(self):
        for extra,reason in [({'httpStatus':429},'http_error'),({'statusCode':1},'platform_error'),({'statusCode':False},'platform_error'),({'hasCommentList':False},'missing_list'),({'commentCount':4},'sdk_response_incomplete')]:
            responses=[];api=self.api([([self.row('a')],2,1,{}),([self.row('bad')],4,1,extra)],responses)
            result=await worker.douyin_comment_pages(api,'ref',3,responses,'post')
            self.assertEqual(result['stopReason'],reason);self.assertEqual([c['cid'] for c in api.response],['a'])
            self.assertEqual(result['requests'],2)

    async def test_limit_and_deadline_are_reported_as_incomplete(self):
        responses=[];api=self.api([([self.row('a')],2,1,{})],responses)
        result=await worker.douyin_comment_pages(api,'ref',1,responses,'post')
        self.assertEqual(result['stopReason'],'page_limit')
        result=await worker.douyin_comment_pages(api,'ref',3,responses,'post',deadline=0)
        self.assertEqual(result['stopReason'],'time_budget');self.assertEqual(result['requests'],0)
        self.assertEqual(api.requested,[0])

    async def test_reply_identity_is_validated_before_next_page(self):
        responses=[];api=self.api([([self.row('a','other')],2,1,{})],responses)
        with self.assertRaisesRegex(ValueError,'reply_identity_mismatch'):
            await worker.douyin_comment_pages(api,'ref',3,responses,'post','p')
        self.assertEqual(api.requested,[0])

    async def test_deadline_after_first_page_preserves_data_without_next_request(self):
        responses=[];api=self.api([([self.row('a')],2,1,{})],responses)
        with patch.object(worker.time,'monotonic',side_effect=[10,21]):
            result=await worker.douyin_comment_pages(api,'ref',3,responses,'post',deadline=20)
        self.assertEqual(result['stopReason'],'time_budget');self.assertEqual(result['requests'],1)
        self.assertEqual([r['cid'] for r in api.response],['a']);self.assertEqual(api.requested,[0])

    async def test_missing_transport_receipt_does_not_accept_rows_or_retry(self):
        responses=[];api=self.api([([self.row('bad')],2,1,{})],responses)
        original=api.run
        async def no_receipt(**kwargs):
            await original(**kwargs);responses.clear()
        api.run=no_receipt
        result=await worker.douyin_comment_pages(api,'ref',3,responses,'post')
        self.assertEqual(result['stopReason'],'response_unavailable');self.assertEqual(api.response,[])
        self.assertEqual(api.requested,[0])

class PageComments(unittest.TestCase):
    def state(self,rows):
        return {'noteData':{'data':{'noteData':{'noteId':'note'},'commentData':{'comments':rows,'hasMore':True,'cursor':'next','commentCount':9}}}}

    def test_embedded_replies_keep_parent_and_milliseconds(self):
        row={'id':'main','content':'正文','time':1700000000000,'subCommentCount':1,'subComments':[{'id':'reply','content':'回复','noteId':'note'}]}
        result=worker.xhs_page_comments(self.state([row]),'note')
        self.assertEqual(result['comments'][0]['replies'][0]['parentId'],'main')
        self.assertEqual(result['comments'][0]['publishedAt'],'2023-11-14T22:13:20+00:00')
        self.assertTrue(result['commentsHasMore'])
        self.assertEqual(result['commentsCoverage'],'original_share_page')

    def test_missing_differs_from_empty_and_unknown_replies(self):
        self.assertIsNone(worker.xhs_page_comments({},'note'))
        self.assertEqual(worker.xhs_page_comments(self.state([]),'note')['comments'],[])
        result=worker.xhs_page_comments(self.state([{'id':'a','content':'text','subCommentCount':3}]),'note')
        self.assertIsNone(result['comments'][0]['replies'])

    def test_mismatched_page_or_child_is_rejected(self):
        for state in [self.state([]),self.state([{'id':'a','content':'text','subComments':[{'id':'b','content':'reply','noteId':'other'}]}])]:
            with self.assertRaisesRegex(ValueError,'comment_identity_mismatch'):
                worker.xhs_page_comments(state,'other' if not state['noteData']['data']['commentData']['comments'] else 'note')

    def test_malformed_comment_is_not_silently_omitted(self):
        with self.assertRaisesRegex(ValueError,'comment_structure_invalid'):
            worker.xhs_page_comments(self.state([{'id':'missing-content'}]),'note')

    def test_reply_cannot_belong_to_multiple_parents(self):
        rows=[{'id':parent,'content':'正文','subComments':[{'id':'shared','content':'回复'}]} for parent in ['a','b']]
        with self.assertRaisesRegex(ValueError,'reply_identity_mismatch'):
            worker.xhs_page_comments(self.state(rows),'note')

    def test_reply_cannot_reuse_a_main_comment_id_in_either_order(self):
        rows=[{'id':'main','content':'正文'}, {'id':'other','content':'正文','subComments':[{'id':'main','content':'回复'}]}]
        for ordered in [rows,list(reversed(rows))]:
            with self.subTest(order=ordered[0]['id']),self.assertRaisesRegex(ValueError,'reply_identity_mismatch'):
                worker.xhs_page_comments(self.state(ordered),'note')

    def test_reply_cannot_reuse_its_parent_id(self):
        row={'id':'same','content':'正文','subComments':[{'id':'same','content':'回复'}]}
        with self.assertRaisesRegex(ValueError,'reply_identity_mismatch'):
            worker.xhs_page_comments(self.state([row]),'note')

class ProfileStop(unittest.TestCase):
    def page(self,**changes):
        return {'responseHasList':True,'hasMore':1,'added':18,'cursorAdvanced':True}|changes

    def test_missing_list_is_not_an_end_marker(self):
        self.assertEqual(worker.profile_stop_reason(self.page(responseHasList=False,hasMore=0)),'missing_list')
        self.assertEqual(worker.profile_stop_reason(self.page(hasMore=0,added=0)),'end_reached')

    def test_no_progress_and_unknown_continuation_stop(self):
        self.assertEqual(worker.profile_stop_reason(self.page(added=0)),'no_new_items')
        self.assertEqual(worker.profile_stop_reason(self.page(cursorAdvanced=False)),'cursor_not_advanced')
        self.assertEqual(worker.profile_stop_reason(self.page(hasMore=None)),'continuation_unknown')
        self.assertEqual(worker.profile_stop_reason(self.page(hasMore='0')),'continuation_unknown')
        self.assertIsNone(worker.profile_stop_reason(self.page()))

class ProfilePagination(unittest.IsolatedAsyncioTestCase):
    def row(self,identifier='1'*19):
        return {'aweme_id':identifier,'author':{'sec_uid':'author'},'desc':'合成作品'}

    def account(self,pages,responses):
        class FakeAccount:
            cursor=0;finished=False
            def __init__(self):self.response=[];self.requested=[]
            async def run(self,**kwargs):
                self.requested.append(self.cursor)
                rows,cursor,more,extra=pages[len(self.requested)-1]
                self.response.extend(rows);self.cursor=cursor;self.finished=more==0
                responses.append({'httpStatus':200,'statusCode':0,'profileRequest':{},'hasWorkList':True,'workCount':len(rows),'responseCursor':cursor,'hasMore':more}|extra)
        return FakeAccount()

    async def test_error_page_is_not_added_or_used_as_an_end_marker(self):
        for extra,reason in [({'httpStatus':403},'http_error'),({'statusCode':1},'platform_error'),({'statusCode':False},'platform_error'),({'statusCode':'0'},'platform_error'),({'hasWorkList':False},'missing_list'),({'workCount':4},'sdk_response_incomplete'),({'profileRequest':None},'response_unavailable')]:
            with self.subTest(reason=reason,extra=extra):
                responses=[];account=self.account([([self.row()],100,1,{}),([self.row('2'*19)],200,0,extra)],responses)
                result=await worker.douyin_profile_pages(account,3,responses,'author')
                self.assertEqual(result['paginationStopReason'],reason)
                self.assertEqual([r['id'] for r in result['items']],['1'*19])
                self.assertEqual(len(account.response),1);self.assertEqual(account.requested,[0,100])
                self.assertFalse(result['pages'][-1]['accepted'])

    async def test_good_pages_advance_and_deduplicate_without_replaying_old_rows(self):
        responses=[];account=self.account([([self.row()],100,1,{}),([self.row(),self.row('2'*19)],200,0,{})],responses)
        result=await worker.douyin_profile_pages(account,3,responses,'author')
        self.assertEqual(result['paginationStopReason'],'end_reached');self.assertEqual(len(result['items']),2)
        self.assertEqual([p['added'] for p in result['pages']],[1,1]);self.assertEqual(account.requested,[0,100])

    async def test_cycle_and_boolean_cursor_do_not_trigger_another_request(self):
        for cursor in [0,'0',True,-1,'invalid']:
            responses=[];account=self.account([([self.row()],100,1,{}),([self.row('2'*19)],cursor,1,{})],responses)
            result=await worker.douyin_profile_pages(account,3,responses,'author')
            self.assertEqual(result['paginationStopReason'],'cursor_not_advanced');self.assertEqual(account.requested,[0,100])

    async def test_empty_end_is_distinct_from_missing_and_duplicate_continuation(self):
        for rows,more,extra,reason in [([],0,{},'end_reached'),([],1,{},'no_new_items'),([],0,{'hasWorkList':False},'missing_list'),([self.row()],1,{},'no_new_items')]:
            responses=[];account=self.account([([self.row()],100,1,{}),(rows,200,more,extra)],responses)
            result=await worker.douyin_profile_pages(account,3,responses,'author')
            self.assertEqual(result['paginationStopReason'],reason);self.assertEqual(len(result['items']),1)

    async def test_ownership_is_checked_before_accepting_next_page(self):
        responses=[];account=self.account([([self.row()|{'author':{'sec_uid':'other'}}],100,1,{})],responses)
        with self.assertRaisesRegex(ValueError,'profile_identity_mismatch'):
            await worker.douyin_profile_pages(account,3,responses,'author')
        self.assertEqual(account.requested,[0])

    async def test_missing_or_multiple_receipts_do_not_accept_sdk_rows(self):
        for count in [0,2]:
            responses=[];account=self.account([([self.row()],100,1,{})],responses);original=account.run
            async def altered(**kwargs):
                await original(**kwargs)
                if count==0:responses.clear()
                else:responses.append(dict(responses[-1]))
            account.run=altered
            result=await worker.douyin_profile_pages(account,3,responses,'author')
            self.assertEqual(result['paginationStopReason'],'response_unavailable');self.assertEqual(result['items'],[]);self.assertEqual(account.response,[])

class BrowserParams(unittest.TestCase):
    def test_only_observed_sdk_fields_and_natural_visitor_values_are_copied(self):
        original={'browser_name':'Chrome','msToken':'cookie-value','screen_width':'1536'}
        observed={'browser_name':'Mozilla','screen_width':'1280','webid':'natural-id','verifyFp':'natural-fp','fp':'natural-fp','msToken':'','a_bogus':'native-signature','sec_user_id':'other-target','max_cursor':'unrequested-page'}
        result=worker.align_browser_params(original,observed)
        self.assertEqual(result,{'browser_name':'Mozilla','msToken':'cookie-value','screen_width':'1280','webid':'natural-id','verifyFp':'natural-fp','fp':'natural-fp'})
        self.assertEqual(original['browser_name'],'Chrome')

    def test_missing_values_are_not_invented(self):
        self.assertEqual(worker.align_browser_params({'msToken':''},{}),{'msToken':''})
        self.assertEqual(worker.align_browser_params({}, {'webid':None,'verifyFp':123}),{})

class BrowserHeaders(unittest.TestCase):
    def test_only_observed_uifid_is_aligned_after_sdk_cookie_initialization(self):
        current={'Cookie':'visitor-only','UIFID':'old','User-Agent':'browser'}
        result=worker.align_browser_headers(current,{'observed':True,'uifid':'natural-header','Cookie':'other','Authorization':'ignored'})
        self.assertEqual(result,{'Cookie':'visitor-only','User-Agent':'browser','uifid':'natural-header'})
        self.assertEqual(current['UIFID'],'old')

    def test_absent_native_header_differs_from_missing_snapshot(self):
        current={'uifid':'cookie-derived'}
        self.assertEqual(worker.align_browser_headers(current,{}),current)
        self.assertEqual(worker.align_browser_headers(current,{'observed':True,'uifid':None}),{})

class PythonRuntime(unittest.TestCase):
    def test_wrong_python_version_rejected_before_loading_sdk(self):
        with self.assertRaisesRegex(ValueError,'python_runtime_mismatch'):
            worker.verify_python_runtime({'mode':'portable','root':sys.prefix,'version':'0.0.0'})

    def test_missing_dependency_rejected_without_old_environment_fallback(self):
        previous=list(sys.path)
        try:
            with tempfile.TemporaryDirectory() as folder:
                with self.assertRaisesRegex(ValueError,'dependency_manifest_mismatch'):
                    worker.verify_python_runtime({'mode':'portable','root':sys.prefix,'version':sys.version.split()[0],'packages':folder,'expectedPackages':[{'name':'synthetic-missing-distribution-998877','version':'1.0'}]})
        finally:sys.path[:]=previous

class DeferredComments(unittest.IsolatedAsyncioTestCase):
    async def test_douyin_media_returns_without_constructing_comment_clients(self):
        from types import ModuleType
        modules={}
        def module(name,**values):
            value=ModuleType(name);value.__dict__.update(values);value.__path__=[];modules[name]=value
            if '.' in name:
                parent,child=name.rsplit('.',1)
                if parent not in modules:module(parent)
                setattr(modules[parent],child,value)
            return value
        class Session:
            def __init__(self,**options):pass
            async def __aenter__(self):return self
            async def __aexit__(self,*args):pass
            async def request(self,*args,**kwargs):raise AssertionError('unexpected network request')
        class Parameter:
            CLEANER=None
            def set_uif_id(self):pass
        class Detail:
            def __init__(self,*args,**kwargs):
                self.response={'aweme_id':'1234567890123456789','desc':'完整正文','images':[{'url_list':['https://p3.douyinpic.com/image.jpg']}],'author':{'nickname':'作者'},'statistics':{'comment_count':9}}
            async def run(self,**options):pass
        class ForbiddenComment:
            def __init__(self,*args,**kwargs):raise AssertionError('comment request must be deferred')
        module('curl_cffi.requests',AsyncSession=Session)
        module('src.encrypt',DouYinParams=lambda:None)
        module('src.encrypt.douyin_params',DOUYIN_SIGNED_PATHS=set(),_normalize_query=lambda x:x)
        module('src.interface.account',Account=object)
        module('src.interface.detail',Detail=Detail)
        module('src.interface.comment',Comment=ForbiddenComment,Reply=ForbiddenComment)
        module('src.interface.template',API=type('API',(),{'params':{}}))
        module('src.extract',Extractor=object)
        module('src.config',Parameter=Parameter)
        module('src.custom',DATA_HEADERS={},IMPERSONATE='',IMAGE_INDEX=0)
        previous=list(sys.path)
        try:
            with patch.dict(sys.modules,modules):
                result=await worker.douyin({'upstream':'/unused','url':'https://www.douyin.com/video/1234567890123456789','operation':'detail','cookies':[],'userAgent':'synthetic','maxPages':3})
        finally:sys.path[:]=previous
        self.assertEqual(result['data']['text'],'完整正文')
        self.assertEqual(result['data']['images'],['https://p3.douyinpic.com/image.jpg'])
        self.assertEqual(result['data']['commentsCountRaw'],9)
        self.assertEqual(result['data']['comments'],[])
        self.assertNotIn('commentsCoverage',result['data'])

    async def test_xhs_ignores_broken_embedded_comments_when_media_is_available(self):
        from types import ModuleType
        identifier='a'*24
        source=ModuleType('source');source.__path__=[]
        expansion=ModuleType('source.expansion');expansion.__path__=[]
        converter=ModuleType('source.expansion.converter');converter.Converter=object
        class XHS:
            def __init__(self,**options):pass
            async def __aenter__(self):return self
            async def __aexit__(self,*args):pass
            async def extract(self,*args,**kwargs):
                self.convert.states.append({'invalid':'comment data'})
                return [{'作品ID':identifier,'作品描述':'完整正文','作品类型':'图文','下载地址':['https://sns-img.xhscdn.com/image.jpg']}]
        source.XHS=XHS
        previous=list(sys.path)
        try:
            with patch.dict(sys.modules,{'source':source,'source.expansion':expansion,'source.expansion.converter':converter}),patch.object(worker,'xhs_page_comments',side_effect=AssertionError('comments must be deferred')):
                result=await worker.xhs({'upstream':'/unused','url':'https://www.xiaohongshu.com/explore/'+identifier,'operation':'detail','cookies':[]})
        finally:sys.path[:]=previous
        self.assertEqual(result['data']['text'],'完整正文')
        self.assertEqual(result['data']['images'],['https://sns-img.xhscdn.com/image.jpg'])
        self.assertEqual(result['data']['comments'],[])
        self.assertEqual(result['warnings'],['本次读取作品正文与媒体，评论采集暂缓。'])

if __name__=='__main__':unittest.main()
