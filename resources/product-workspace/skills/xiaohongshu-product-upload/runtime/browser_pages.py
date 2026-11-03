"""仅管理本工具自己的页面；只读页用完即关，每种表单最多保留一页。"""
from contextlib import contextmanager
import json
import sys
from pathlib import Path

from product_state import atomic_json

PREFIX = 'codex-product-tool:'


def background_page(context):
    """只在独立最小化窗口新建工具页，不改变既有窗口状态。"""
    connection = context.browser.new_browser_cdp_session()
    target = None
    try:
        with context.expect_page(timeout=10000) as opened:
            target = connection.send('Target.createTarget', {
                'url': 'about:blank', 'background': True, 'newWindow': True,
                'windowState': 'minimized'})['targetId']
        page = opened.value
        session = context.new_cdp_session(page)
        try:
            actual = session.send('Target.getTargetInfo')['targetInfo']['targetId']
        finally:
            session.detach()
        if actual != target:
            raise RuntimeError('新页面归属不符，停止操作并关闭本次工具页')
        return page
    except Exception as error:
        if target:
            try:
                connection.send('Target.closeTarget', {'targetId': target})
            except Exception as cleanup_error:
                note = '本次工具页关闭未确认：' + str(cleanup_error)
                if hasattr(error, 'add_note'): error.add_note(note)
                else: print(note, file=sys.stderr)
        raise
    finally:
        connection.detach()


def assert_page_session(page):
    """只检查页面公开状态，不读取登录凭据，不刷新或提交表单。"""
    state = page.evaluate('''() => {
        if (location.hostname === 'ark.xiaohongshu.com' &&
            /^\\/(?:login|logout)(?:\\/|$)/.test(location.pathname)) return 'login';
        const dialogs = document.querySelectorAll('.d-modal-mask,[role="dialog"]');
        for (const dialog of dialogs) {
            if (!dialog.getClientRects().length || getComputedStyle(dialog).visibility === 'hidden') continue;
            const text = dialog.textContent || '';
            if (text.includes('页面过期提醒') && text.includes('当前页面已失效')) return 'stale';
        }
        return 'ready';
    }''')
    if state == 'stale':
        raise RuntimeError('千帆页面的店铺状态已变化，当前表单已失效；请先保留未保存内容并核对该窗口的店铺，再手动刷新。本次未自动刷新或提交')
    if state == 'login':
        raise RuntimeError('千帆页面已进入登录页，请先在该店铺窗口恢复登录；本次未自动刷新或提交')
    if state != 'ready':
        raise RuntimeError('千帆页面登录状态无法确认，保留页面并停止操作')


def _marker(page):
    name = page.evaluate('() => window.name')
    if not isinstance(name, str) or not name.startswith(PREFIX):
        return None
    try:
        return json.loads(name[len(PREFIX):])
    except json.JSONDecodeError as error:
        raise RuntimeError('工具页面归属标记损坏，保留页面并停止新增') from error


def _mark(page, marker):
    page.evaluate('(value) => { window.name = value; }', PREFIX + json.dumps(marker))


def retain_for_review(page):
    marker = _marker(page)
    if marker is None:
        raise RuntimeError('不能保留归属未核实的页面')
    _mark(page, {**marker, 'review': True})


def capture_failure(page, run, error=None):
    """保留有界现场；诊断失败不能覆盖原始异常。"""
    run = Path(run); run.mkdir(parents=True, exist_ok=True)
    result = {'url': page.url, 'error': str(error) if error else None,
              **getattr(page, '_product_progress', {'step': 'unknown', 'submit_clicked': False})}
    selectors = '.d-modal-mask:visible,[role=dialog]:visible,.material-space-drawer:visible,.material-upload-drawer:visible'
    try:
        result['visible_dialogs'] = page.locator(selectors).evaluate_all(
            'es=>es.slice(0,8).map(e=>({text:(e.innerText||"").slice(0,8000),html:e.outerHTML.slice(0,16000)}))')
    except Exception as diagnostic_error:
        result['dom_error'] = str(diagnostic_error)[:1000]
    try:
        page.screenshot(path=str(run / 'failure-visible.png'), full_page=False)
    except Exception as diagnostic_error:
        result['screenshot_error'] = str(diagnostic_error)[:1000]
    atomic_json(run / 'failure-visible.json', result)


def close_review(context, role, run):
    key = str(Path(run).resolve())
    for page in list(context.pages):
        if page.is_closed():
            continue
        marker = _marker(page)
        if marker and marker['role'] == role and marker['run'] == key:
            page.close()


@contextmanager
def managed_page(context, role, run, review=False, readonly=False):
    if role not in ('product', 'promotion'):
        raise ValueError('页面用途必须为 product 或 promotion')
    if readonly and review:
        raise ValueError('只读页面不能复用待核对表单')
    key = str(Path(run).resolve())
    page = None
    for existing in list(context.pages):
        if existing.is_closed():
            continue
        marker = _marker(existing)
        if not marker or marker['role'] != role or not marker.get('review'):
            continue
        if readonly:
            continue
        if marker['run'] != key:
            raise RuntimeError('已有同类待核对页面，保留原页，不再新增重复窗口')
        if not review:
            raise RuntimeError('已有待诊断页面，先只读核对现场，禁止自动重开或重提')
        page = existing
        break
    if page is None:
        page = background_page(context)
        _mark(page, {'role': role, 'run': key, 'review': False})
    failure = None
    try:
        yield page
    except Exception as error:
        failure = error
        if not page.is_closed():
            other_review = any(p is not page and not p.is_closed() and
                               (marker := _marker(p)) and marker.get('review') and
                               marker.get('role') == role for p in context.pages)
            if not other_review:
                retain_for_review(page)
                try:
                    capture_failure(page, run, error)
                except Exception as diagnostic_error:
                    note = '现场证据写入失败，页面已保留：' + str(diagnostic_error)
                    if hasattr(error, 'add_note'): error.add_note(note)
                    else: print(note, file=sys.stderr)
        raise
    finally:
        if not page.is_closed():
            marker = _marker(page)
            if marker and marker.get('review'):
                try:
                    atomic_json(Path(run) / 'review-page.json', {'role': role, 'run': key, 'retained': True})
                except OSError as diagnostic_error:
                    if failure is None:
                        raise
                    failure.add_note('页面保留回执写入失败：' + str(diagnostic_error))
            else:
                page.close()
