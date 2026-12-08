"""比特浏览器本机接管、受控标签页隔离与人工二次验证等待。"""
from contextlib import contextmanager
import json
from pathlib import Path
import sys
import time
import urllib.parse
import urllib.request

from ops_control import atomic_json

PAGE_MARKER_PREFIX = 'xhs-shop-ops:'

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


def _bit_post(config, route, body=None, timeout=15):
    """仅向本机比特浏览器 HTTP 接口发起受控 POST 请求（不走代理）。"""
    if route not in ('/browser/ports', '/browser/open'):
        raise ValueError(f'未登记的比特浏览器接口路径：{route}')
    bit_api = str(config.get('bit_api') or '').strip().rstrip('/')
    origin = urllib.parse.urlsplit(bit_api)
    if origin.scheme != 'http' or origin.hostname not in ('localhost', '127.0.0.1'):
        raise ValueError('比特浏览器接口仅允许本机 http://127.0.0.1 或 http://localhost 地址')
    payload_bytes = json.dumps(body if body is not None else {}).encode('utf-8')
    request = urllib.request.Request(
        bit_api + route,
        data=payload_bytes,
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
        payload = json.load(response)
    if not payload.get('success'):
        raise RuntimeError(f'比特浏览器本地接口 {route} 返回失败：' + str(payload.get('msg')))
    return payload.get('data')


def bit_ports(config):
    """只读查询本机比特浏览器已打开窗口的调试端口。"""
    data = _bit_post(config, '/browser/ports', body={}, timeout=15)
    if not isinstance(data, dict):
        raise RuntimeError('比特浏览器返回的窗口端口列表格式异常')
    return data


def open_bit_window(config):
    """仅发起单次 /browser/open 请求拉起指定窗口，返回本机 CDP WebSocket 地址。"""
    window_id = str(config['window_id']).strip()
    data = _bit_post(config, '/browser/open', body={'id': window_id, 'queue': True}, timeout=20)
    if not isinstance(data, dict) or not data.get('ws'):
        raise RuntimeError(f'比特浏览器未返回窗口 {window_id} 的调试地址')
    ws_url = str(data['ws'])
    if urllib.parse.urlsplit(ws_url).hostname not in ('localhost', '127.0.0.1'):
        raise RuntimeError('浏览器调试地址不是本机地址，已拒绝连接')
    return ws_url


def connect_bit_browser(playwright, config, *, auto_open=False):
    """优先复用已打开的比特窗口；仅在显式开启 auto_open 且未打开时单次启动窗口。"""
    ports = bit_ports(config)
    window_id = str(config['window_id'])
    port = ports.get(window_id)
    if port and str(port).isdigit() and (0 < int(port) < 65536):
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
            f'http://127.0.0.1:{int(port)}/json/version',
            timeout=10,
        ) as response:
            ws_url = json.load(response)['webSocketDebuggerUrl']
        if urllib.parse.urlsplit(ws_url).hostname not in ('localhost', '127.0.0.1'):
            raise RuntimeError('浏览器调试地址不是本机地址，已拒绝连接')
        return playwright.chromium.connect_over_cdp(ws_url, timeout=15000)

    if not auto_open:
        raise RuntimeError(f'指定比特浏览器窗口尚未打开：{window_id}。请先打开该店铺窗口，或传入 --auto-open 由脚本拉起')

    try:
        ws_url = open_bit_window(config)
    except Exception:
        # 与工作台经验一致：/browser/open 响应超时或异常时，补查一次现有端口，已启动则直接复用
        retry_ports = bit_ports(config)
        retry_port = retry_ports.get(window_id)
        if not retry_port or not str(retry_port).isdigit() or not (0 < int(retry_port) < 65536):
            raise
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
            f'http://127.0.0.1:{int(retry_port)}/json/version',
            timeout=10,
        ) as response:
            ws_url = json.load(response)['webSocketDebuggerUrl']
        if urllib.parse.urlsplit(ws_url).hostname not in ('localhost', '127.0.0.1'):
            raise RuntimeError('浏览器调试地址不是本机地址，已拒绝连接')
    return playwright.chromium.connect_over_cdp(ws_url, timeout=20000)


def _create_isolated_page(context, isolate_window=False):
    """按需在后台最小化窗口创建受控页（仅 CDP 接管真实浏览器默认上下文时启用）。"""
    if not isolate_window:
        return context.new_page()
    try:
        cdp = context.browser.new_browser_cdp_session()
    except Exception:
        return context.new_page()
    target_id = None
    try:
        with context.expect_page(timeout=5000) as opened:
            target_id = cdp.send(
                'Target.createTarget',
                {'url': 'about:blank', 'background': True, 'newWindow': True, 'windowState': 'minimized'},
            )['targetId']
        page = opened.value
        session = context.new_cdp_session(page)
        try:
            actual = session.send('Target.getTargetInfo')['targetInfo']['targetId']
        finally:
            session.detach()
        if actual != target_id:
            raise RuntimeError('新建工具页归属校验不符，已停止并清理')
        return page
    except Exception:
        if target_id:
            try:
                cdp.send('Target.closeTarget', {'targetId': target_id})
            except Exception:
                pass
        return context.new_page()
    finally:
        cdp.detach()


def _mark_page(page, marker):
    page.evaluate('(val) => { window.name = val; }', PAGE_MARKER_PREFIX + json.dumps(marker, ensure_ascii=False))


def _read_page_marker(page):
    try:
        raw = page.evaluate('() => window.name')
    except Exception:
        return None
    if not isinstance(raw, str) or not raw.startswith(PAGE_MARKER_PREFIX):
        return None
    try:
        return json.loads(raw[len(PAGE_MARKER_PREFIX):])
    except json.JSONDecodeError:
        return None


def assert_page_session(page):
    """只读检查千帆登录状态与页面过期弹窗，不自动刷新或绕过登录。"""
    state = page.evaluate(
        '''() => {
            const host = location.hostname || '';
            const path = location.pathname || '';
            if (host === 'ark.xiaohongshu.com' && /^\\/(?:login|logout)(?:\\/|$)/.test(path)) {
                return { state: 'login', detail: path };
            }
            const nodes = document.querySelectorAll('.d-modal-mask,[role="dialog"],.ant-modal-wrap,.el-dialog__wrapper');
            for (const node of nodes) {
                if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') continue;
                const text = (node.innerText || node.textContent || '').trim();
                if (text.includes('页面过期提醒') && text.includes('当前页面已失效')) {
                    return { state: 'stale', detail: text.slice(0, 200) };
                }
                if (text.includes('请先登录') || text.includes('登录已过期')) {
                    return { state: 'login', detail: text.slice(0, 200) };
                }
            }
            return { state: 'ready', detail: '' };
        }'''
    )
    if state['state'] == 'login':
        raise RuntimeError('千帆页面处于未登录或登录失效状态，请先在该比特浏览器窗口重新登录后再执行')
    if state['state'] == 'stale':
        raise RuntimeError('千帆页面提示已过期失效，已停止并保留现场页面')
    if state['state'] != 'ready':
        raise RuntimeError('无法确认千帆页面状态，已停止并保留现场页面')


def close_stale_ops_pages(context):
    """只清理此前本工具遗留的 xhs-shop-ops 标记标签页，绝不触碰用户原有标签页。"""
    closed = 0
    for existing in list(context.pages):
        if existing.is_closed():
            continue
        marker = _read_page_marker(existing)
        if marker is not None:
            try:
                existing.close()
                closed += 1
            except Exception:
                pass
    return closed


def ensure_readonly_session(page, expected_shop_name, *, audit=None, stage='session', max_stale_reloads=1):
    """只读页面专用会话保障：遇到千帆「页面过期提醒」最多自动刷新 1 次并复核店铺名防串店。"""
    reloads = 0
    while True:
        try:
            assert_page_session(page)
            verify_shop_name(page, expected_shop_name)
            return {'reloaded': reloads}
        except RuntimeError as error:
            if '页面提示已过期失效' not in str(error) or reloads >= max_stale_reloads:
                raise
            reloads += 1
            if audit is not None:
                audit.record('readonly_stale_reload', stage=stage, attempt=reloads, reason_code='page_stale_modal')
            page.reload(wait_until='domcontentloaded', timeout=30000)
            page.wait_for_timeout(1500)


def verify_shop_name(page, expected_shop_name, timeout_ms=10000):
    """核对当前千帆页面展示的店铺名与配置一致，防止操作错店。"""
    expected = str(expected_shop_name or '').strip()
    if not expected:
        raise ValueError('配置缺少 shop_name，无法校验店铺身份')
    deadline = time.monotonic() + timeout_ms / 1000.0
    while True:
        found = page.evaluate(
            '''(target) => {
                const body = (document.body && document.body.innerText) || '';
                return body.includes(target);
            }''',
            expected,
        )
        if found:
            return True
        if time.monotonic() >= deadline:
            raise RuntimeError(f'页面未核对到预期店铺名称「{expected}」，已停止以防串店')
        time.sleep(0.3)


def detect_verification_challenge(page):
    """检测当前页面是否出现人工二次验证或风控校验弹窗。"""
    return page.evaluate(
        '''(keywords) => {
            const selectors = [
                '[role="dialog"]',
                '.d-modal',
                '.d-modal-mask',
                '.ant-modal',
                '.el-dialog',
                '[class*="verify"]',
                '[class*="captcha"]',
                '[class*="risk"]',
                '[class*="security"]'
            ];
            const seen = new Set();
            for (const selector of selectors) {
                for (const el of document.querySelectorAll(selector)) {
                    if (seen.has(el)) continue;
                    seen.add(el);
                    if (!el.getClientRects().length) continue;
                    const style = getComputedStyle(el);
                    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;
                    const text = (el.innerText || el.textContent || '').trim();
                    if (!text) continue;
                    for (const kw of keywords) {
                        if (text.includes(kw)) {
                            return { detected: true, keyword: kw, snippet: text.slice(0, 160) };
                        }
                    }
                }
            }
            return { detected: false, keyword: '', snippet: '' };
        }''',
        list(VERIFICATION_KEYWORDS),
    )


def wait_for_human_verification(
    page,
    *,
    timeout_seconds=300,
    poll_interval=1.5,
    audit=None,
    stage='verification',
    notify=None,
    clock=time.monotonic,
    sleep=time.sleep,
):
    """发现二次验证弹窗时切到前台并暂停等待人工通过；绝不尝试绕过验证。"""
    initial = detect_verification_challenge(page)
    if not initial.get('detected'):
        return {'paused': False, 'waited_seconds': 0.0, 'keyword': ''}

    started = clock()
    try:
        page.bring_to_front()
    except Exception:
        pass
    message = (
        f'[需要人工验证] 检测到「{initial["keyword"]}」弹窗，脚本已暂停。'
        f'请在比特浏览器当前窗口完成验证（最长等待 {int(timeout_seconds)} 秒），通过后脚本将自动继续...'
    )
    if notify is not None:
        notify(message)
    else:
        print(message, file=sys.stderr, flush=True)
    if audit is not None:
        audit.record('human_verification_required', stage=stage, reason_code='verification_dialog')

    deadline = started + float(timeout_seconds)
    while clock() < deadline:
        sleep(poll_interval)
        assert_page_session(page)
        current = detect_verification_challenge(page)
        if not current.get('detected'):
            waited = round(clock() - started, 2)
            done_msg = f'[人工验证已通过] 耗时 {waited} 秒，继续执行后续步骤。'
            if notify is not None:
                notify(done_msg)
            else:
                print(done_msg, file=sys.stderr, flush=True)
            if audit is not None:
                audit.record('human_verification_cleared', stage=stage, verify_waited_seconds=waited)
            return {'paused': True, 'waited_seconds': waited, 'keyword': initial['keyword']}

    raise TimeoutError(
        f'等待人工完成「{initial["keyword"]}」超时（已等待 {int(timeout_seconds)} 秒），已保留现场页面并停止'
    )


GUIDE_BLOCK_KEYWORDS = ('验证', '密码', '登录', '协议', '授权', '风险', '处罚', '违规', '冻结', '注销', '删除')


def dismiss_known_feature_guides(page, audit=None, wait_ms=1500, stage='page'):
    """仅关闭已识别的普通功能新手引导（例如带「跳过」「知道了」的 guide/tour 浮层），绝不碰安全或协议弹窗。"""
    guide_btn_texts = ('跳过', '知道了', '我知道了')

    def _has_guide_button():
        for label in guide_btn_texts:
            if page.get_by_text(label, exact=True).count() > 0:
                return True
        return False

    if wait_ms > 0:
        deadline = time.monotonic() + wait_ms / 1000.0
        while time.monotonic() < deadline:
            if _has_guide_button():
                break
            page.wait_for_timeout(200)
    dismissed = 0
    for _ in range(5):
        clicked = False
        for label in guide_btn_texts:
            skip_btn = page.get_by_text(label, exact=True)
            if not skip_btn.count():
                continue
            for idx in range(min(skip_btn.count(), 4)):
                btn = skip_btn.nth(idx)
                try:
                    meta = btn.evaluate(
                        '''el => {
                            const guide = el.closest('[class*="guide"], [class*="tour"]');
                            const pop = guide || el.closest('[class*="popover"], [role="dialog"], .d-modal');
                            if (pop) return { inGuide: Boolean(guide), text: (pop.innerText || '').trim().slice(0, 600) };
                            let cur = el.parentElement;
                            for (let i = 0; i < 6 && cur; i++) {
                                const txt = (cur.innerText || '').trim();
                                if (txt.length >= 4 && txt.length <= 600 && (txt.includes('下一步') || txt.includes('上一步') || txt.includes('知道了'))) {
                                    return { inGuide: false, text: txt };
                                }
                                cur = cur.parentElement;
                            }
                            return { inGuide: false, text: '' };
                        }'''
                    )
                except Exception:
                    continue
                container_text = (meta or {}).get('text') or ''
                in_guide = bool((meta or {}).get('inGuide'))
                if not container_text:
                    continue
                if any(word in container_text for word in GUIDE_BLOCK_KEYWORDS):
                    continue
                if label != '跳过' and not in_guide:
                    continue
                if not in_guide and not any(hint in container_text for hint in ('下一步', '新增', '引导', '知道了', '上一步')):
                    continue
                try:
                    try:
                        btn.click(timeout=3000)
                    except Exception:
                        btn.click(timeout=3000, force=True)
                    dismissed += 1
                    clicked = True
                    if audit is not None:
                        audit.record('feature_guide_dismissed', stage=stage, attempt=dismissed, button=label)
                    page.wait_for_timeout(400)
                    next_deadline = time.monotonic() + 1.0
                    while time.monotonic() < next_deadline:
                        if _has_guide_button():
                            break
                        page.wait_for_timeout(200)
                    break
                except Exception:
                    continue
            if clicked:
                break
        if not clicked:
            break
    return dismissed


def capture_failure(page, run_dir, error):
    """失败时保留截图与可见弹窗快照，便于排查。"""
    out = Path(run_dir)
    out.mkdir(parents=True, exist_ok=True)
    info = {
        'url': page.url,
        'error': str(error),
    }
    try:
        info['visible_dialogs'] = page.locator(
            '[role="dialog"]:visible,.d-modal-mask:visible,.ant-modal:visible'
        ).evaluate_all('els => els.slice(0, 6).map(e => (e.innerText || "").slice(0, 2000))')
    except Exception as diag_err:
        info['dialog_error'] = str(diag_err)[:300]
    try:
        page.screenshot(path=str(out / 'failure-visible.png'), full_page=False)
    except Exception as shot_err:
        info['screenshot_error'] = str(shot_err)[:300]
    atomic_json(out / 'failure-visible.json', info)


@contextmanager
def managed_ops_page(context, role, run_dir, keep_on_error=True, isolate_window=False):
    """受控创建并回收工具标签页；正常结束自动关闭，异常时留证保留现场。"""
    page = _create_isolated_page(context, isolate_window=isolate_window)
    page.set_default_timeout(15000)
    marker = {'role': role, 'run_dir': str(Path(run_dir).resolve()), 'retain': False}
    try:
        _mark_page(page, marker)
    except Exception:
        pass
    try:
        yield page
    except Exception as error:
        if keep_on_error and not page.is_closed():
            try:
                _mark_page(page, {**marker, 'retain': True})
            except Exception:
                pass
            try:
                capture_failure(page, run_dir, error)
            except Exception:
                pass
        raise
    finally:
        if not page.is_closed():
            current = _read_page_marker(page)
            if not (current and current.get('retain')):
                try:
                    page.close()
                except Exception:
                    pass
