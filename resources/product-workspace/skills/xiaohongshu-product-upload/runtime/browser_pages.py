"""仅管理本工具自己的页面；默认使用可见标签页防后台节流，遇二次验证自动切前台暂停等待。"""
from contextlib import contextmanager
import json
import sys
import time
from pathlib import Path

from audit_log import record
from product_state import atomic_json

PREFIX = 'codex-product-tool:'

VERIFICATION_KEYWORDS = (
    '安全验证',
    '短信验证',
    '手机验证',
    '身份验证',
    '扫码验证',
    '导出验证',
    '请输入验证码',
    '获取验证码',
    '向右滑动',
    '拖动滑块',
    '请完成安全验证',
    '人机验证',
)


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


def _inspect_session_state(page):
    return page.evaluate('''(keywords) => {
        if (location.hostname === 'ark.xiaohongshu.com' &&
            /^\\/(?:login|logout)(?:\\/|$)/.test(location.pathname)) return 'login';
        const selectors = [
            '.d-modal-mask',
            '.d-modal',
            '[role="dialog"]',
            '.ant-modal',
            '.el-dialog',
            '[class*="verify"]',
            '[class*="captcha"]',
            '[class*="risk"]',
            '[class*="security"]'
        ];
        const seen = new Set();
        for (const selector of selectors) {
            for (const dialog of document.querySelectorAll(selector)) {
                if (seen.has(dialog)) continue;
                seen.add(dialog);
                if (!dialog.getClientRects().length) continue;
                const style = getComputedStyle(dialog);
                if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;
                const text = (dialog.innerText || dialog.textContent || '').trim();
                if (!text) continue;
                if (text.includes('页面过期提醒') && text.includes('当前页面已失效')) return 'stale';
                if (text.includes('请先登录') || text.includes('登录已过期')) return 'login';
                for (const kw of keywords) {
                    if (text.includes(kw)) return 'verify:' + kw;
                }
            }
        }
        return 'ready';
    }''', list(VERIFICATION_KEYWORDS))


def wait_for_human_verification(
    page,
    keyword,
    *,
    timeout_seconds=300,
    poll_interval=1.5,
    notify=None,
    clock=time.monotonic,
    sleep=time.sleep,
):
    """检测到滑块/短信等二次验证弹窗时切到前台暂停等待人工处理，避免后台直接超时锁店。"""
    started = clock()
    try:
        page.bring_to_front()
    except Exception:
        pass
    msg = (
        f'[需要人工验证] 检测到「{keyword}」弹窗，商品脚本已暂停。'
        f'请在比特浏览器当前店铺窗口完成验证（最长等待 {int(timeout_seconds)} 秒），通过后将自动继续...'
    )
    if notify is not None:
        notify(msg)
    else:
        print(msg, file=sys.stderr, flush=True)
    record('human_verification_required', stage='verification', reason_code='verification_dialog')

    deadline = started + float(timeout_seconds)
    while clock() < deadline:
        sleep(poll_interval)
        state = _inspect_session_state(page)
        if state == 'ready':
            waited = round(clock() - started, 2)
            done_msg = f'[人工验证已通过] 耗时 {waited} 秒，继续执行商品步骤。'
            if notify is not None:
                notify(done_msg)
            else:
                print(done_msg, file=sys.stderr, flush=True)
            record('human_verification_cleared', stage='verification', wait_seconds=waited)
            return {'paused': True, 'waited_seconds': waited, 'keyword': keyword}
        if state == 'stale' or state == 'login' or not (isinstance(state, str) and state.startswith('verify:')):
            _raise_for_session_state(state)

    raise TimeoutError(
        f'等待人工完成「{keyword}」二次验证超时（已等待 {int(timeout_seconds)} 秒），已保留现场页面并停止'
    )


def _raise_for_session_state(state):
    if state == 'stale':
        raise RuntimeError('千帆页面的店铺状态已变化，当前表单已失效；请先保留未保存内容并核对该窗口的店铺，再手动刷新。本次未自动刷新或提交')
    if state == 'login':
        raise RuntimeError('千帆页面已进入登录页，请先在该店铺窗口恢复登录；本次未自动刷新或提交')
    if state != 'ready':
        raise RuntimeError('千帆页面登录状态无法确认，保留页面并停止操作')


def assert_page_session(page, *, verify_timeout_seconds=300, poll_interval=1.5, notify=None, clock=time.monotonic, sleep=time.sleep):
    """检查页面登录与有效状态；若遇二次验证则切前台等待人工完成，绝不刷掉未存表单或绕过验证。"""
    state = _inspect_session_state(page)
    if isinstance(state, str) and state.startswith('verify:'):
        wait_for_human_verification(
            page,
            state.split(':', 1)[1],
            timeout_seconds=verify_timeout_seconds,
            poll_interval=poll_interval,
            notify=notify,
            clock=clock,
            sleep=sleep,
        )
        return
    _raise_for_session_state(state)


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
def managed_page(context, role, run, review=False, readonly=False, isolate_window=False):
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
        page = background_page(context) if isolate_window else context.new_page()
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
