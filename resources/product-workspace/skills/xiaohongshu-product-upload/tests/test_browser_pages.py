"""后台页面归属与登录失效检查；仅使用合成浏览器对象。"""
import contextlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))
import browser_pages


class Page:
    def __init__(self, target='owned-target', marker='', session='ready'):
        self.target, self.marker, self.session = target, marker, session
        self.url, self.closed, self.brought_to_front = 'about:blank', False, False

    def is_closed(self): return self.closed
    def close(self): self.closed = True
    def bring_to_front(self): self.brought_to_front = True
    def evaluate(self, expression, value=None):
        if 'window.name =' in expression: self.marker = value
        elif 'window.name' in expression: return self.marker
        elif callable(self.session): return self.session()
        else: return self.session


class Cdp:
    def __init__(self, context, page=None): self.context, self.page = context, page
    def send(self, method, params=None):
        self.context.calls.append((method, params))
        if method == 'Target.createTarget':
            if self.context.unsupported: raise RuntimeError('unsupported protocol')
            self.context.pages.append(Page())
            return {'targetId': 'owned-target'}
        if method == 'Target.getTargetInfo': return {'targetInfo': {'targetId': self.page.target}}
        if method == 'Target.closeTarget':
            for p in self.context.pages:
                if p.target == params['targetId']: p.close()
            return {'success': True}
    def detach(self): pass


class Context:
    def __init__(self, *, allow_new_page=True):
        self.calls, self.pages, self.unsupported = [], [], False
        self.allow_new_page = allow_new_page
        self.foreign_event = None
        self.browser = self
    def new_page(self):
        if not self.allow_new_page:
            raise AssertionError('隔离窗口模式下不能回退普通新建标签')
        page = Page()
        self.pages.append(page)
        return page
    def new_browser_cdp_session(self): return Cdp(self)
    def new_cdp_session(self, page): return Cdp(self, page)
    @contextlib.contextmanager
    def expect_page(self, timeout):
        context = self
        class Pending:
            @property
            def value(self): return context.foreign_event or context.pages[-1]
        yield Pending()


class BrowserPageTests(unittest.TestCase):
    def test_default_managed_page_uses_visible_tab_and_closes_after_use(self):
        context = Context()
        with tempfile.TemporaryDirectory() as run:
            with browser_pages.managed_page(context, 'product', run) as page:
                self.assertFalse(page.closed)
                self.assertIn(browser_pages.PREFIX, page.marker)
            self.assertTrue(page.closed)
        self.assertEqual(context.calls, [])

    def test_isolated_page_is_owned_minimized_window_and_closed_after_use(self):
        context = Context(allow_new_page=False)
        with tempfile.TemporaryDirectory() as run:
            with browser_pages.managed_page(context, 'product', run, isolate_window=True) as page:
                self.assertFalse(page.closed)
                self.assertIn(browser_pages.PREFIX, page.marker)
            self.assertTrue(page.closed)
        self.assertEqual(context.calls[0], ('Target.createTarget', {
            'url': 'about:blank', 'background': True, 'newWindow': True, 'windowState': 'minimized'}))

    def test_protocol_error_does_not_fall_back_to_foreground_tab_when_isolated(self):
        context = Context(allow_new_page=False); context.unsupported = True
        with tempfile.TemporaryDirectory() as run:
            with self.assertRaisesRegex(RuntimeError, 'unsupported protocol'):
                with browser_pages.managed_page(context, 'product', run, isolate_window=True): self.fail('不能进入表单')
        self.assertEqual([m for m, _ in context.calls], ['Target.createTarget'])

    def test_review_page_is_reused_without_changing_window_state(self):
        context = Context()
        with tempfile.TemporaryDirectory() as run:
            page = Page(marker=browser_pages.PREFIX + json.dumps({'role': 'product', 'run': str(Path(run).resolve()), 'review': True}))
            context.pages.append(page)
            with browser_pages.managed_page(context, 'product', run, review=True) as actual:
                self.assertIs(actual, page)
            self.assertFalse(page.closed)
        self.assertEqual(context.calls, [])

    def test_readonly_page_preserves_existing_review_and_write_stays_blocked(self):
        context = Context()
        marker = browser_pages.PREFIX + json.dumps({'role': 'product', 'run': '/prior-failed-run', 'review': True})
        retained = Page(marker=marker); context.pages.append(retained)
        with tempfile.TemporaryDirectory() as run:
            with self.assertRaisesRegex(RuntimeError, '已有同类待核对页面'):
                with browser_pages.managed_page(context, 'product', run): self.fail('write must stop')
            with browser_pages.managed_page(context, 'product', run, readonly=True) as actual:
                self.assertIsNot(actual, retained)
            self.assertTrue(actual.closed)
            self.assertFalse(retained.closed)
            self.assertEqual(retained.marker, marker)
            with self.assertRaisesRegex(ValueError, '只读'):
                with browser_pages.managed_page(context, 'product', run, review=True, readonly=True):
                    self.fail('readonly cannot reuse a form')

    def test_failed_readonly_page_keeps_old_review_and_closes_only_new_page(self):
        context = Context()
        retained = Page(marker=browser_pages.PREFIX + json.dumps({'role': 'product', 'run': '/prior-failed-run', 'review': True}))
        context.pages.append(retained)
        with tempfile.TemporaryDirectory() as run:
            with self.assertRaisesRegex(RuntimeError, 'read failed'):
                with browser_pages.managed_page(context, 'product', run, readonly=True) as actual:
                    raise RuntimeError('read failed')
            self.assertTrue(actual.closed)
            self.assertFalse(retained.closed)

    def test_concurrent_foreign_page_event_closes_only_owned_target(self):
        context = Context(); foreign = Page(target='foreign')
        context.pages.append(foreign); context.foreign_event = foreign
        with self.assertRaisesRegex(RuntimeError, '归属不符'):
            browser_pages.background_page(context)
        self.assertFalse(foreign.closed)
        self.assertTrue(context.pages[-1].closed)

    def test_login_expiry_is_reported_without_refreshing_or_submitting(self):
        with self.assertRaisesRegex(RuntimeError, '店铺状态已变化.*表单已失效'):
            browser_pages.assert_page_session(Page(session='stale'))

    def test_valid_session_does_not_depend_on_shop_name_alone(self):
        browser_pages.assert_page_session(Page(session='ready'))

    def test_verification_challenge_brings_page_to_front_and_resumes_after_human_clears(self):
        states = iter(['verify:向右滑动', 'verify:向右滑动', 'ready'])
        page = Page(session=lambda: next(states))
        notices = []
        browser_pages.assert_page_session(
            page,
            verify_timeout_seconds=10,
            poll_interval=0.01,
            notify=notices.append,
            sleep=lambda _s: None,
        )
        self.assertTrue(page.brought_to_front)
        self.assertTrue(any('需要人工验证' in m and '向右滑动' in m for m in notices))
        self.assertTrue(any('人工验证已通过' in m for m in notices))


if __name__ == '__main__': unittest.main()
