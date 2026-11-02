import unittest
from importlib.util import spec_from_file_location,module_from_spec
from pathlib import Path
from types import SimpleNamespace
spec=spec_from_file_location('boundary',Path(__file__).with_name('sdk-request-boundary.py'))
boundary=module_from_spec(spec);spec.loader.exec_module(boundary)

class RequestBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.calls=[]
        self.session=SimpleNamespace(request=lambda *args,**kwargs:self.calls.append((args,kwargs)),research_note_id='6a9d189b000000002502cb8f')
        boundary.restrict_session(self.session)

    def test_outside_routes_never_reach_transport(self):
        for method,url in [
            ('POST','https://edith.xiaohongshu.com/api/sns/web/v2/comment/page'),
            ('GET','https://example.com/api/sns/web/v2/comment/page'),
            ('GET','https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=other'),
            ('GET','https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=other'),
            ('GET','https://edith.xiaohongshu.com'+'@'+'evil.example/api/sns/web/v2/comment/page'),
        ]:
            with self.subTest(url=url),self.assertRaises(ValueError):self.session.request(method,url)
        self.assertEqual(self.calls,[])

    def test_callers_cannot_disable_proxy_tls_or_follow_redirects(self):
        self.session.request('GET','https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id='+self.session.research_note_id,verify=False,allow_redirects=True,proxies={})
        options=self.calls[0][1]
        self.assertIs(options['verify'],True)
        self.assertIs(options['allow_redirects'],False)
        self.assertEqual(options['proxies'],{'http':boundary.PROXY,'https':boundary.PROXY})
        self.assertIs(self.session.trust_env,False)

if __name__=='__main__':unittest.main()
