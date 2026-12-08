"""小红书千帆订单导出：支持时间窗选择、二次验证人工暂停、异步生成等待与按月归档。"""
from datetime import date, datetime, timedelta
from pathlib import Path
import re
import time

from bit_session import (
    assert_page_session,
    detect_verification_challenge,
    ensure_readonly_session,
    verify_shop_name,
    wait_for_human_verification,
)
from ops_control import atomic_json, copy_archive_file, digest_file, safe_filename

ORDER_QUERY_URL = 'https://ark.xiaohongshu.com/app-order/order/query'

ALLOWED_EXPORT_EXTENSIONS = {'.xlsx', '.xls', '.csv', '.zip'}


def resolve_date_range(range_preset=None, start_date=None, end_date=None, today=None):
    """解析订单导出起止日期与归档月份 YYYY-MM。"""
    ref_today = today or date.today()
    if start_date or end_date:
        if not (start_date and end_date):
            raise ValueError('自定义时间范围必须同时提供 --start-date 和 --end-date（格式 YYYY-MM-DD）')
        start = date.fromisoformat(start_date)
        end = date.fromisoformat(end_date)
        if start > end:
            raise ValueError('开始日期不能晚于结束日期')
        preset = 'custom'
    else:
        preset = range_preset or 'last_30d'
        if preset == 'last_1d':
            start, end = ref_today - timedelta(days=1), ref_today
        elif preset == 'last_7d':
            start, end = ref_today - timedelta(days=6), ref_today
        elif preset == 'last_30d':
            start, end = ref_today - timedelta(days=29), ref_today
        elif preset == 'this_month':
            start, end = ref_today.replace(day=1), ref_today
        elif preset == 'last_month':
            first_this = ref_today.replace(day=1)
            end = first_this - timedelta(days=1)
            start = end.replace(day=1)
        elif preset == 'last_6m':
            start, end = ref_today - timedelta(days=180), ref_today
        else:
            raise ValueError(f'不支持的时间预设：{preset}')
    archive_month = end.strftime('%Y-%m')
    return {
        'preset': preset,
        'start_date': start.isoformat(),
        'end_date': end.isoformat(),
        'archive_month': archive_month,
    }


def _read_query_total(page):
    """读取订单查询页显示的「查询到 N 项」总数，用于验证时间筛选是否真正生效。"""
    return page.evaluate(
        '''() => {
            const text = (document.body && document.body.innerText) || '';
            const m = text.match(/查询到\\s*(\\d+)\\s*项/);
            return m ? parseInt(m[1], 10) : null;
        }'''
    )


def _try_fill_order_dates(page, start_date, end_date):
    """按千帆真实日期格式（YYYY-MM-DD HH:MM:SS）模拟键盘填入「下单时间」并点击查询。"""
    before_total = _read_query_total(page)
    start_val = f'{start_date} 00:00:00'
    end_val = f'{end_date} 23:59:59'

    inputs = page.locator('input')
    date_indices = page.evaluate(
        '''() => {
            const out = [];
            const all = Array.from(document.querySelectorAll('input'));
            all.forEach((el, idx) => {
                if (!el.getClientRects().length || el.disabled || el.readOnly) return;
                const val = el.value || '';
                const ph = (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '');
                if (/^\\d{4}-\\d{2}-\\d{2}/.test(val) || /开始|结束|下单时间|日期/.test(ph)) {
                    out.push(idx);
                }
            });
            return out;
        }'''
    )
    if len(date_indices) < 2:
        return {'filled': False, 'before_total': before_total, 'after_total': before_total}

    start_input = inputs.nth(date_indices[0])
    end_input = inputs.nth(date_indices[1])
    for target_inp, text_val in ((start_input, start_val), (end_input, end_val)):
        target_inp.scroll_into_view_if_needed(timeout=3000)
        target_inp.click(timeout=3000)
        page.wait_for_timeout(150)
        page.keyboard.press('Meta+a')
        page.keyboard.press('Control+a')
        page.keyboard.press('Backspace')
        target_inp.fill(text_val)
        page.keyboard.press('Enter')
        page.wait_for_timeout(200)

    # 点空白处收起日期面板，再点「查询」
    try:
        page.get_by_text('订单管理', exact=True).first.click(timeout=2000)
    except Exception:
        pass
    page.wait_for_timeout(200)

    query_btn = page.get_by_role('button', name=re.compile(r'^查询$')).first
    if query_btn.count() and query_btn.is_visible():
        query_btn.click(timeout=4000)
        page.wait_for_timeout(1800)

    after_vals = page.evaluate(
        '''([i0, i1]) => {
            const all = Array.from(document.querySelectorAll('input'));
            return [all[i0] ? all[i0].value : '', all[i1] ? all[i1].value : ''];
        }''',
        [date_indices[0], date_indices[1]],
    )
    after_total = _read_query_total(page)
    verified = after_vals[0].startswith(start_date) and after_vals[1].startswith(end_date)
    return {
        'filled': verified,
        'observed_values': after_vals,
        'before_total': before_total,
        'after_total': after_total,
    }


GUIDE_BLOCK_KEYWORDS = ('验证', '密码', '登录', '协议', '授权', '风险', '处罚', '违规', '冻结', '注销', '删除')


def _dismiss_known_feature_guides(page, audit=None, wait_ms=1500):
    """仅关闭已识别的普通功能新手引导（例如带「跳过」与「下一步」的浮层），绝不碰安全或协议弹窗。"""
    if wait_ms > 0:
        deadline = time.monotonic() + wait_ms / 1000.0
        while time.monotonic() < deadline:
            if page.get_by_text('跳过', exact=True).count() > 0:
                break
            page.wait_for_timeout(200)
    dismissed = 0
    for _ in range(3):
        skip_btn = page.get_by_text('跳过', exact=True)
        if not skip_btn.count():
            break
        clicked = False
        for idx in range(min(skip_btn.count(), 4)):
            btn = skip_btn.nth(idx)
            try:
                container_text = btn.evaluate(
                    '''el => {
                        const pop = el.closest('[class*="guide"], [class*="popover"], [class*="tour"], [role="dialog"], .d-modal');
                        if (pop) return (pop.innerText || '').trim().slice(0, 600);
                        let cur = el.parentElement;
                        for (let i = 0; i < 6 && cur; i++) {
                            const txt = (cur.innerText || '').trim();
                            if (txt.length >= 4 && txt.length <= 600 && (txt.includes('下一步') || txt.includes('上一步') || txt.includes('知道了'))) {
                                return txt;
                            }
                            cur = cur.parentElement;
                        }
                        return '';
                    }'''
                )
            except Exception:
                continue
            if not container_text:
                continue
            if any(word in container_text for word in GUIDE_BLOCK_KEYWORDS):
                continue
            if not any(hint in container_text for hint in ('下一步', '新增', '引导', '知道了', '上一步')):
                continue
            try:
                btn.click(timeout=3000)
                page.wait_for_timeout(500)
                dismissed += 1
                clicked = True
                if audit is not None:
                    audit.record('feature_guide_dismissed', stage='orders', attempt=dismissed)
                break
            except Exception:
                continue
        if not clicked:
            break
    return dismissed


def _wait_order_page_ready(page, timeout_ms=15000):
    """等待千帆订单查询 SPA 完成业务组件挂载（「导出订单」或「查询」按钮出现）。"""
    deadline = time.monotonic() + timeout_ms / 1000.0
    while time.monotonic() < deadline:
        ready = page.evaluate(
            '''() => {
                const text = (document.body && document.body.innerText) || '';
                return text.includes('导出订单') || (text.includes('订单管理') && text.includes('查询'));
            }'''
        )
        if ready:
            page.wait_for_timeout(800)
            return True
        page.wait_for_timeout(400)
    return False


def _click_first_visible(page, selectors_or_patterns):
    for kind, target in selectors_or_patterns:
        locator = page.locator(target) if kind == 'css' else page.get_by_text(target)
        count = locator.count()
        for idx in range(min(count, 8)):
            item = locator.nth(idx)
            try:
                item.scroll_into_view_if_needed(timeout=2000)
                if item.is_visible():
                    item.click(timeout=5000)
                    return True
            except Exception:
                continue
    return False


def _trigger_order_export(page, pacer, audit):
    """点击「导出订单」按钮并兼容下拉项与二次确认弹窗。"""
    _dismiss_known_feature_guides(page, audit=audit)
    pacer.wait(audit=audit, stage='click_export_orders')
    clicked = _click_first_visible(
        page,
        [
            ('text', re.compile(r'^导出订单$')),
            ('text', re.compile(r'导出订单')),
            ('css', 'button:has-text("导出订单")'),
        ],
    )
    if not clicked:
        raise RuntimeError('未在订单查询页找到「导出订单」按钮，请检查页面结构或权限')
    page.wait_for_timeout(600)

    # 兼容下拉菜单选项（千帆真实文案：「按查询结果导出」）
    _click_first_visible(
        page,
        [
            ('text', re.compile(r'^按查询结果导出$')),
            ('text', re.compile(r'按查询结果导出|按订单导出|导出全部订单|导出当前查询|立即导出')),
            ('css', '[role="menuitem"]:has-text("导出")'),
        ],
    )

    # 等待千帆接口返回后弹出常规提示弹窗（如「为保护消费者信息安全」），最长等 6 秒，出现即点确定
    confirm_deadline = time.monotonic() + 6.0
    confirmed = False
    while time.monotonic() < confirm_deadline and not confirmed:
        if detect_verification_challenge(page).get('detected'):
            break
        for modal_sel in ('.d-modal', '[role="dialog"]'):
            modals = page.locator(modal_sel)
            for idx in range(min(modals.count(), 4)):
                modal = modals.nth(idx)
                try:
                    if not modal.is_visible():
                        continue
                    mtxt = (modal.inner_text() or '').strip()
                    if not mtxt or '页面过期提醒' in mtxt or '正在努力导出中' in mtxt:
                        continue
                    for btn_label in ('确认导出', '开始导出', '确定'):
                        btn = modal.get_by_role('button', name=btn_label).first
                        if btn.count() and btn.is_visible() and btn.is_enabled():
                            btn.click(timeout=5000)
                            confirmed = True
                            break
                    if confirmed:
                        break
                except Exception:
                    continue
            if confirmed:
                break
        if not confirmed:
            page.wait_for_timeout(300)
    if confirmed:
        page.wait_for_timeout(800)


def _save_playwright_download(download, raw_dir):
    raw_dir = Path(raw_dir)
    raw_dir.mkdir(parents=True, exist_ok=True)
    suggested = safe_filename(download.suggested_filename or 'orders_export.xlsx', fallback='orders_export.xlsx')
    suffix = Path(suggested).suffix.lower() or '.xlsx'
    if suffix not in ALLOWED_EXPORT_EXTENSIONS:
        suggested = f'{Path(suggested).stem}.xlsx'
    target = raw_dir / suggested
    download.save_as(str(target))
    if not target.is_file() or target.stat().st_size == 0:
        raise RuntimeError('下载的订单文件为空，已判定失败')
    return target


def _snapshot_browser_downloads(window_sequence=None):
    """记录比特浏览器默认下载目录快照，用于检测异步导出到 100% 后自动落盘的新文件。"""
    dirs = []
    if window_sequence is not None:
        dirs.append(Path('~/Downloads').expanduser() / str(window_sequence))
    dirs.append(Path('~/Downloads').expanduser())
    seen = {}
    for d in dirs:
        if not d.is_dir():
            continue
        for item in d.iterdir():
            if item.is_file() and item.suffix.lower() in ALLOWED_EXPORT_EXTENSIONS:
                try:
                    st = item.stat()
                    seen[str(item)] = (st.st_mtime_ns, st.st_size)
                except OSError:
                    continue
    return dirs, seen


def _find_new_browser_download(dirs, before_snapshot, min_mtime):
    """查找在本次导出触发之后新落盘且已写完的非空导出表格。"""
    for d in dirs:
        if not d.is_dir():
            continue
        # 若目录内仍有 .crdownload 临时文件说明正在写入，继续等
        if any(p.name.endswith('.crdownload') for p in d.iterdir() if p.is_file()):
            continue
        candidates = []
        for item in d.iterdir():
            if not item.is_file() or item.suffix.lower() not in ALLOWED_EXPORT_EXTENSIONS:
                continue
            try:
                st = item.stat()
            except OSError:
                continue
            if st.st_size <= 0:
                continue
            prev = before_snapshot.get(str(item))
            if prev is None and st.st_mtime >= min_mtime:
                candidates.append((st.st_mtime, item))
            elif prev is not None and (st.st_mtime_ns, st.st_size) != prev and st.st_mtime >= min_mtime:
                candidates.append((st.st_mtime, item))
        if candidates:
            candidates.sort(key=lambda pair: pair[0], reverse=True)
            return candidates[0][1]
    return None


def _wait_and_download_async_export(
    page,
    raw_dir,
    *,
    direct_downloads=None,
    browser_download_watch=None,
    download_timeout_seconds=180,
    verify_timeout_seconds=300,
    audit=None,
    notify=None,
    clock=time.monotonic,
    sleep=time.sleep,
):
    """等待千帆异步导出进度到 100% 自动下载，或在导出记录中点击下载。"""
    deadline = clock() + float(download_timeout_seconds)
    opened_history = False
    while clock() < deadline:
        # 1. 优先检查 Playwright 捕获到的自动下载（例如「导出进度」到 100% 自动触发）
        if direct_downloads:
            return _save_playwright_download(direct_downloads[-1], raw_dir), 'progress_auto_download'

        # 2. 兜底检查比特浏览器默认下载目录新落盘的表格文件
        if browser_download_watch is not None:
            dirs, before_snap, min_mtime = browser_download_watch
            found = _find_new_browser_download(dirs, before_snap, min_mtime)
            if found is not None:
                return found, 'bitbrowser_downloads_dir'

        assert_page_session(page)
        wait_for_human_verification(
            page,
            timeout_seconds=verify_timeout_seconds,
            audit=audit,
            stage='orders_async_wait',
            notify=notify,
        )

        # 若「导出进度」弹窗正在跑，直接静待其走完 100% 触发自动下载，不去误点关闭
        in_progress = page.evaluate(
            '''() => {
                const txt = (document.body && document.body.innerText) || '';
                return txt.includes('正在努力导出中') || txt.includes('导出进度');
            }'''
        )
        if in_progress:
            sleep(1.5)
            continue

        # 3. 兼容需要人工点开「查看导出记录 / 下载中心」的异步模式
        if not opened_history:
            if _click_first_visible(
                page,
                [
                    ('text', re.compile(r'查看导出记录|前往下载中心|下载中心|导出记录|导出历史')),
                ],
            ):
                opened_history = True
                page.wait_for_timeout(600)

        download_loc = page.locator(
            'button:has-text("下载"):visible, a:has-text("下载"):visible, [role="button"]:has-text("下载"):visible'
        )
        for idx in range(min(download_loc.count(), 10)):
            candidate = download_loc.nth(idx)
            try:
                label = (candidate.inner_text() or '').strip()
            except Exception:
                continue
            if not re.fullmatch(r'(?:点击)?下载(?:文件|表格|订单)?', label):
                continue
            try:
                with page.expect_download(timeout=20000) as dl_info:
                    candidate.click(timeout=5000)
                return _save_playwright_download(dl_info.value, raw_dir), 'async_center'
            except Exception:
                continue

        _click_first_visible(
            page,
            [('css', '.d-modal-mask:visible button:has-text("刷新"), .d-drawer:visible button:has-text("刷新"), [role="dialog"]:visible button:has-text("刷新")')],
        )
        sleep(1.5)

    raise TimeoutError(f'等待订单导出文件生成并下载超时（{int(download_timeout_seconds)} 秒），已保留现场页面')


def export_orders_on_page(
    page,
    config,
    run_dir,
    *,
    date_range,
    archive_base_dir,
    pacer,
    audit,
    target_url=ORDER_QUERY_URL,
    verify_timeout_seconds=300,
    download_timeout_seconds=180,
    notify=None,
):
    """在已隔离的千帆页面上执行完整订单导出与归档流程。"""
    run_dir = Path(run_dir)
    raw_dir = run_dir / 'orders-raw'
    raw_dir.mkdir(parents=True, exist_ok=True)

    pacer.wait(audit=audit, stage='open_order_query')
    page.goto(target_url, wait_until='domcontentloaded', timeout=30000)
    page.wait_for_timeout(1200)
    ensure_readonly_session(page, config['shop_name'], audit=audit, stage='open_order_query')
    _wait_order_page_ready(page)
    _dismiss_known_feature_guides(page, audit=audit)
    audit.record('order_page_ready', stage='orders', shop_name=config['shop_name'])

    date_apply = _try_fill_order_dates(page, date_range['start_date'], date_range['end_date'])
    dates_filled = bool(date_apply.get('filled'))
    audit.record(
        'order_date_range_applied',
        stage='orders',
        range_preset=date_range['preset'],
        start_date=date_range['start_date'],
        end_date=date_range['end_date'],
        count=date_apply.get('after_total'),
        status='filled' if dates_filled else 'default_page_range',
    )

    # 监听点击导出后是否立即触发浏览器下载，并记录下载目录基线
    direct_downloads = []
    dl_handler = lambda dl: direct_downloads.append(dl)
    page.on('download', dl_handler)
    dl_dirs, dl_before = _snapshot_browser_downloads(config.get('window_sequence'))
    export_started_wall = time.time() - 1.0
    try:
        _trigger_order_export(page, pacer, audit)

        # 关键步骤：遇到安全验证 / 短信验证 / 滑块，自动切前台并暂停等待人工通过
        verify_result = wait_for_human_verification(
            page,
            timeout_seconds=verify_timeout_seconds,
            audit=audit,
            stage='orders_export_verify',
            notify=notify,
        )

        # 人工过完验证后稍等片刻，看是否直接触发下载或需等待导出进度到 100% / 异步下载中心
        page.wait_for_timeout(1200)
        if direct_downloads:
            saved_file = _save_playwright_download(direct_downloads[-1], raw_dir)
            download_mode = 'direct'
        else:
            saved_file, download_mode = _wait_and_download_async_export(
                page,
                raw_dir,
                direct_downloads=direct_downloads,
                browser_download_watch=(dl_dirs, dl_before, export_started_wall),
                download_timeout_seconds=download_timeout_seconds,
                verify_timeout_seconds=verify_timeout_seconds,
                audit=audit,
                notify=notify,
            )
    finally:
        try:
            page.remove_listener('download', dl_handler)
        except Exception:
            pass

    ext = saved_file.suffix.lower() or '.xlsx'
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    archive_name = (
        f'{safe_filename(config["shop_name"])}_订单_'
        f'{date_range["start_date"]}_{date_range["end_date"]}_{stamp}{ext}'
    )
    month_dir = Path(archive_base_dir).expanduser() / date_range['archive_month']
    archived = copy_archive_file(saved_file, month_dir, archive_name)

    receipt = {
        'status': 'complete',
        'shop_name': config['shop_name'],
        'window_id': config['window_id'],
        'date_range': date_range,
        'date_filter_result': date_apply,
        'dates_filled_automatically': dates_filled,
        'human_verification': verify_result,
        'download_mode': download_mode,
        'raw_file': str(saved_file),
        'archive_file': archived['path'],
        'sha256': archived['sha256'],
        'bytes': archived['bytes'],
        'deduplicated': archived['deduplicated'],
    }
    atomic_json(run_dir / 'orders-export-receipt.json', receipt)
    audit.record(
        'orders_exported',
        stage='orders',
        status='complete',
        archive_month=date_range['archive_month'],
        file_name=Path(archived['path']).name,
        bytes=archived['bytes'],
        sha256=archived['sha256'],
        download_mode=download_mode,
    )
    return receipt
