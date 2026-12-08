"""小红书千帆数据导出：数据总览、笔记成交归因、商品卡与搜索流量分析。"""
from datetime import datetime
import json
from pathlib import Path
import re
import time
import urllib.parse

from bit_session import (
    assert_page_session,
    dismiss_known_feature_guides,
    ensure_readonly_session,
    verify_shop_name,
    wait_for_human_verification,
)
from ops_control import atomic_json, copy_archive_file, safe_filename

DATACENTER_OVERVIEW_URL = 'https://ark.xiaohongshu.com/app-datacenter/overview'

SUPPORTED_MODULES = ('overview', 'note_attribution', 'product_search')

PRESET_LABELS = {
    'realtime': '实时',
    'last_1d': '近1日',
    'last_7d': '近7日',
    'last_30d': '近30日',
}

# 各模块在千帆数据中心的官方路由（源自千帆真实 sidebar）与菜单回退配置
MODULE_NAV_SPEC = {
    'overview': {
        'title': '数据总览',
        'views': [
            {'key': 'overview', 'label': '总览', 'path': '/app-datacenter/overview', 'nav_path': ['总览']},
        ],
    },
    'note_attribution': {
        'title': '笔记成交归因',
        'views': [
            {'key': 'note', 'label': '笔记', 'path': '/app-datacenter/note-data/goods', 'nav_path': ['笔记']},
            {'key': 'deal_analysis', 'label': '成交分析', 'path': '/app-datacenter/business-overview', 'nav_path': ['交易', '成交分析']},
        ],
    },
    'product_search': {
        'title': '商品卡与搜索流量分析',
        'views': [
            {'key': 'product_traffic', 'label': '商品流量分析', 'path': '/app-datacenter/flow-overview', 'nav_path': ['商品', '流量分析']},
            {'key': 'product_card', 'label': '商品卡', 'path': '/app-datacenter/goods-card', 'nav_path': ['商品卡']},
            {'key': 'search_overview', 'label': '搜索分析', 'path': '/app-datacenter/search-overview', 'nav_path': ['搜索', '搜索分析']},
            {'key': 'search_words', 'label': '引流搜索词', 'path': '/app-datacenter/search-overview/words', 'nav_path': ['搜索', '引流搜索词']},
        ],
    },
}


def parse_modules(raw_modules):
    if not raw_modules:
        return list(SUPPORTED_MODULES)
    items = [item.strip() for item in str(raw_modules).split(',') if item.strip()]
    unknown = [item for item in items if item not in SUPPORTED_MODULES]
    if unknown:
        raise ValueError(f'不支持的数据模块：{",".join(unknown)}；可选：{",".join(SUPPORTED_MODULES)}')
    deduped = []
    for item in items:
        if item not in deduped:
            deduped.append(item)
    return deduped


def _select_range_preset(page, range_preset):
    label = PRESET_LABELS.get(range_preset)
    if not label:
        return False
    btn = page.get_by_text(label, exact=True)
    for idx in range(min(btn.count(), 6)):
        item = btn.nth(idx)
        try:
            if item.is_visible():
                item.click(timeout=4000)
                page.wait_for_timeout(700)
                return True
        except Exception:
            continue
    return False


def _click_nav_item(page, label, *, audit=None):
    """在左侧导航栏查找并点击指定菜单项，必要时自动滚动侧边栏并清理遮挡引导。"""
    nav_scope = page.locator('aside, nav, [class*="menu"], [class*="sidebar"]')
    scopes = [nav_scope.first, page] if nav_scope.count() else [page]
    for attempt in range(2):
        for scope in scopes:
            loc = scope.get_by_text(label, exact=True)
            for idx in range(min(loc.count(), 8)):
                item = loc.nth(idx)
                try:
                    item.scroll_into_view_if_needed(timeout=2000)
                    if item.is_visible():
                        item.click(timeout=4000)
                        page.wait_for_timeout(900)
                        return True
                except Exception:
                    continue
        if attempt == 0 and dismiss_known_feature_guides(page, audit=audit, wait_ms=600, stage='datacenter') > 0:
            continue
        break
    return False


def _click_nav_path(page, nav_path):
    """SPA 菜单切换：优先直接点叶子项（避免误折叠已展开的父菜单），不可见时再点父菜单展开。"""
    if not nav_path:
        return True
    leaf = nav_path[-1]
    if _click_nav_item(page, leaf):
        return True
    for parent in nav_path[:-1]:
        _click_nav_item(page, parent)
    return _click_nav_item(page, leaf)


def _extract_visible_metrics(page):
    """提取千帆数据页可见的指标卡片、统计时间和表格表头/前若干行作为结构化快照。"""
    return page.evaluate(
        '''() => {
            const text = (document.body && document.body.innerText) || '';
            const timeMatch = text.match(/统计时间[:：]\\s*([\\d\\-/:\\s至~]+)/);
            const tables = Array.from(document.querySelectorAll('table')).slice(0, 4).map(tbl => {
                const headers = Array.from(tbl.querySelectorAll('thead th, tr:first-child th'))
                    .map(th => (th.innerText || '').trim()).filter(Boolean);
                const rows = Array.from(tbl.querySelectorAll('tbody tr')).slice(0, 50).map(tr =>
                    Array.from(tr.querySelectorAll('td')).map(td => (td.innerText || '').trim())
                ).filter(r => r.length > 0);
                return { headers, rows };
            }).filter(t => t.headers.length || t.rows.length);

            const cards = [];
            const metricLabels = [
                '支付金额', '支付订单数', '退款金额', '退款率', '商品点击人数',
                '支付转化率', '商品曝光人数', '点击率', '商品笔记', '商品卡', '直播', '买手分销'
            ];
            const lines = text.split(/\\n+/).map(s => s.trim()).filter(Boolean);
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const matched = metricLabels.find(lbl => line === lbl || line.startsWith(lbl + '('));
                if (matched && i + 1 < lines.length) {
                    const nextVal = lines[i + 1];
                    if (/^[¥￥]?[\\d,]+(?:\\.\\d+)?%?$/.test(nextVal) || /^占比/.test(nextVal)) {
                        cards.push({ label: line, value: nextVal });
                    }
                }
            }
            return {
                url: location.href,
                title: document.title || '',
                stat_window: timeMatch ? timeMatch[1].trim() : null,
                cards: cards.slice(0, 30),
                tables,
            };
        }'''
    )


def _try_download_view_report(page, raw_dir, view_key, *, verify_timeout_seconds, audit, notify):
    """若当前子页存在可用的「下载数据 / 导出数据 / 导出报表」按钮则触发下载并保存原表。"""
    trigger = page.locator(
        'button:has-text("下载数据"):visible, button:has-text("导出数据"):visible, '
        'button:has-text("导出报表"):visible, button:has-text("导出"):visible, '
        '[role="button"]:has-text("下载数据"):visible'
    )
    if not trigger.count():
        return None

    # 找第一个可见且最终变为 enabled 的导出按钮（等待最多 3 秒兼容接口刚加载完的短暂 disabled）
    target_btn = None
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        for idx in range(min(trigger.count(), 6)):
            cand = trigger.nth(idx)
            try:
                if cand.is_visible() and cand.is_enabled():
                    target_btn = cand
                    break
            except Exception:
                continue
        if target_btn is not None:
            break
        page.wait_for_timeout(300)

    if target_btn is None:
        return None

    direct_downloads = []
    handler = lambda dl: direct_downloads.append(dl)
    page.on('download', handler)
    try:
        try:
            target_btn.click(timeout=4000)
        except Exception:
            try:
                target_btn.hover(timeout=3000)
            except Exception:
                return None
        page.wait_for_timeout(600)

        # 兼容「下载数据」下拉菜单项（例如「下载明细」「下载报表」「导出Excel」）
        menu_items = page.locator(
            '[role="menuitem"]:visible, .d-dropdown-item:visible, .ant-dropdown-menu-item:visible, '
            '.d-popover:visible button, .d-popover:visible li'
        )
        for idx in range(min(menu_items.count(), 8)):
            item = menu_items.nth(idx)
            try:
                label = (item.inner_text() or '').strip()
                if re.search(r'下载|导出|明细|报表|Excel|CSV', label, re.I) and item.is_enabled():
                    item.click(timeout=4000)
                    page.wait_for_timeout(600)
                    break
            except Exception:
                continue

        wait_for_human_verification(
            page,
            timeout_seconds=verify_timeout_seconds,
            audit=audit,
            stage=f'datacenter_{view_key}_verify',
            notify=notify,
        )
        page.wait_for_timeout(1200)
        if not direct_downloads:
            return None
        dl = direct_downloads[-1]
        raw_dir = Path(raw_dir)
        raw_dir.mkdir(parents=True, exist_ok=True)
        name = safe_filename(dl.suggested_filename or f'{view_key}.xlsx', fallback=f'{view_key}.xlsx')
        target = raw_dir / f'{view_key}_{name}'
        dl.save_as(str(target))
        if not target.is_file() or target.stat().st_size == 0:
            return None
        return target
    finally:
        try:
            page.remove_listener('download', handler)
        except Exception:
            pass


def build_product_search_diagnostics(tables):
    """基于可见表格字段筛选高曝光低点击与高点击低转化候选（缺失字段不猜测）。"""
    low_ctr = []
    low_cvr = []
    for table in tables:
        headers = table.get('headers') or []
        rows = table.get('rows') or []
        if not headers or not rows:
            continue

        def find_col(patterns):
            for idx, head in enumerate(headers):
                if any(re.search(pat, head) for pat in patterns):
                    return idx
            return None

        name_col = find_col([r'商品|标题|名称|搜索词|关键词'])
        imp_col = find_col([r'曝光'])
        clk_col = find_col([r'点击人数|点击量|点击次数|点击$'])
        pay_col = find_col([r'支付人数|支付订单|成交人数|成交订单|下单'])
        if name_col is None:
            continue

        def to_num(raw):
            cleaned = re.sub(r'[,，¥￥%\s]', '', str(raw or ''))
            try:
                return float(cleaned)
            except ValueError:
                return None

        for row in rows:
            if name_col >= len(row):
                continue
            item_name = row[name_col]
            imp = to_num(row[imp_col]) if imp_col is not None and imp_col < len(row) else None
            clk = to_num(row[clk_col]) if clk_col is not None and clk_col < len(row) else None
            pay = to_num(row[pay_col]) if pay_col is not None and pay_col < len(row) else None
            if imp is not None and clk is not None and imp >= 100 and (clk / imp) < 0.03:
                low_ctr.append({
                    'item': item_name,
                    'impressions': imp,
                    'clicks': clk,
                    'ctr': round(clk / imp, 4),
                    'suggestion': '高曝光低点击：建议排查主图与标题',
                })
            if clk is not None and pay is not None and clk >= 20 and (pay / clk) < 0.02:
                low_cvr.append({
                    'item': item_name,
                    'clicks': clk,
                    'orders': pay,
                    'cvr': round(pay / clk, 4),
                    'suggestion': '高点击低转化：建议排查详情页、规格与定价',
                })
    return {'low_ctr_candidates': low_ctr, 'low_cvr_candidates': low_cvr}


ALLOWED_API_PATH_PREFIXES = (
    '/api/edith/butterfly/',
    '/api/edith/business_data/',
    '/api/edith/long_task/',
    '/api/edith/home/get_shop_score',
    '/api/mock/',
)


def _is_datacenter_api_path(url_path):
    return any(str(url_path or '').startswith(prefix) for prefix in ALLOWED_API_PATH_PREFIXES)


def _navigate_to_view(page, view, *, use_direct_routes=True):
    """优先使用千帆官方路由直达（避免误折叠已展开菜单），不可用时回退左侧导航点击。"""
    target_path = view.get('path')
    if use_direct_routes and target_path:
        target_url = f'https://ark.xiaohongshu.com{target_path}'
        current = urllib.parse.urlsplit(page.url)
        if current.path != target_path:
            page.goto(target_url, wait_until='domcontentloaded', timeout=30000)
            page.wait_for_timeout(2000)
        return True
    return _click_nav_path(page, view['nav_path'])


def _wait_view_content_ready(page, timeout_ms=10000):
    """等待千帆数据视图脱离初始壳页与骨架屏，出现真实数字指标或表格后再采集。"""
    deadline = time.monotonic() + timeout_ms / 1000.0
    while time.monotonic() < deadline:
        ready = page.evaluate(
            '''() => {
                const title = (document.title || '').trim();
                const text = (document.body && document.body.innerText) || '';
                const hasNumber = /[¥￥]\\s*\\d|\\d+(?:\\.\\d+)?%/.test(text);
                const hasTableRows = document.querySelectorAll('table tbody tr').length > 0;
                const hasEmpty = /暂无数据|暂无记录/.test(text);
                if (title && title !== '小红书千帆PC端' && (hasNumber || hasTableRows || hasEmpty)) return true;
                if (/统计时间[:：]/.test(text) && (hasNumber || hasTableRows)) return true;
                return false;
            }'''
        )
        if ready:
            page.wait_for_timeout(1000)
            return True
        page.wait_for_timeout(400)
    return False


def export_datacenter_on_page(
    page,
    config,
    run_dir,
    *,
    modules,
    range_preset='last_7d',
    archive_base_dir,
    pacer,
    audit,
    overview_url=DATACENTER_OVERVIEW_URL,
    verify_timeout_seconds=300,
    use_direct_routes=False,
    notify=None,
):
    """在已隔离的千帆页面上拉取指定的数据中心模块并归档。"""
    run_dir = Path(run_dir)
    raw_dir = run_dir / 'datacenter-raw'
    json_dir = run_dir / 'datacenter-api-json'
    raw_dir.mkdir(parents=True, exist_ok=True)
    json_dir.mkdir(parents=True, exist_ok=True)

    captured_api = []
    pending_responses = []
    current_view_ref = {'key': 'init'}

    def on_response(response):
        # 回调内只轻量登记白名单业务数据响应引用，绝不读取聊天/流式/埋点连接
        try:
            parsed = urllib.parse.urlsplit(response.url)
            if parsed.scheme not in ('http', 'https'):
                return
            if not parsed.hostname or not parsed.hostname.endswith('xiaohongshu.com'):
                return
            if not _is_datacenter_api_path(parsed.path):
                return
            if response.status >= 400:
                return
            if len(pending_responses) + len(captured_api) >= 120:
                return
            pending_responses.append((current_view_ref['key'], parsed.path, response))
        except Exception:
            return

    def flush_captured_responses():
        while pending_responses:
            view_key, url_path, resp = pending_responses.pop(0)
            try:
                ctype = (resp.headers or {}).get('content-type', '')
                if 'application/json' not in ctype.lower():
                    continue
                body = resp.json()
            except Exception:
                continue
            idx = len(captured_api) + 1
            out_file = json_dir / f'{idx:03d}_{view_key}.json'
            atomic_json(out_file, {'view': view_key, 'url_path': url_path, 'data': body})
            captured_api.append({'view': view_key, 'url_path': url_path, 'file': str(out_file)})

    page.on('response', on_response)
    try:
        pacer.wait(audit=audit, stage='open_datacenter_overview')
        page.goto(overview_url, wait_until='domcontentloaded', timeout=30000)
        page.wait_for_timeout(1200)
        ensure_readonly_session(page, config['shop_name'], audit=audit, stage='open_datacenter_overview')
        _wait_view_content_ready(page)
        dismiss_known_feature_guides(page, audit=audit, stage='datacenter')
        flush_captured_responses()

        today_str = datetime.now().strftime('%Y-%m-%d')
        archive_dir = Path(archive_base_dir).expanduser() / today_str / safe_filename(config['shop_name'])
        module_results = {}

        for module_name in modules:
            spec = MODULE_NAV_SPEC[module_name]
            views_out = []
            all_tables = []

            for view in spec['views']:
                view_key = view['key']
                # 切页前先排空并丢弃上一页未读引用，避免读已销毁文档的响应 body 卡死
                pending_responses.clear()
                current_view_ref['key'] = view_key
                pacer.wait(audit=audit, stage=f'nav_{view_key}')

                nav_ok = True
                if view_key != 'overview':
                    nav_ok = _navigate_to_view(page, view, use_direct_routes=use_direct_routes)
                ensure_readonly_session(page, config['shop_name'], audit=audit, stage=f'view_{view_key}')
                wait_for_human_verification(
                    page,
                    timeout_seconds=verify_timeout_seconds,
                    audit=audit,
                    stage=f'view_{view_key}',
                    notify=notify,
                )

                if nav_ok:
                    dismiss_known_feature_guides(page, audit=audit, wait_ms=600, stage=f'view_{view_key}')
                preset_applied = _select_range_preset(page, range_preset) if nav_ok else False
                if nav_ok:
                    _wait_view_content_ready(page)
                flush_captured_responses()
                snapshot = _extract_visible_metrics(page) if nav_ok else {'skipped': True, 'reason': 'nav_not_found'}
                if isinstance(snapshot, dict) and snapshot.get('tables'):
                    all_tables.extend(snapshot['tables'])

                downloaded_file = None
                archived_file = None
                if nav_ok:
                    downloaded_file = _try_download_view_report(
                        page,
                        raw_dir,
                        view_key,
                        verify_timeout_seconds=verify_timeout_seconds,
                        audit=audit,
                        notify=notify,
                    )
                    if downloaded_file is not None:
                        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
                        ext = downloaded_file.suffix.lower() or '.xlsx'
                        arch_name = f'{safe_filename(config["shop_name"])}_{view_key}_{range_preset}_{stamp}{ext}'
                        archived_file = copy_archive_file(downloaded_file, archive_dir, arch_name)

                view_record = {
                    'view': view_key,
                    'label': view['label'],
                    'nav_found': nav_ok,
                    'range_preset': range_preset,
                    'preset_applied': preset_applied,
                    'snapshot': snapshot,
                    'downloaded_file': str(downloaded_file) if downloaded_file else None,
                    'archived_file': archived_file,
                }
                views_out.append(view_record)
                audit.record(
                    'datacenter_view_collected',
                    module=module_name,
                    stage=view_key,
                    status='complete' if nav_ok else 'nav_not_found',
                    range_preset=range_preset,
                    count=len(snapshot.get('cards', [])) if isinstance(snapshot, dict) else 0,
                )

            mod_summary = {'title': spec['title'], 'views': views_out}
            if module_name == 'product_search':
                mod_summary['diagnostics'] = build_product_search_diagnostics(all_tables)
            module_results[module_name] = mod_summary

        receipt = {
            'status': 'complete',
            'shop_name': config['shop_name'],
            'window_id': config['window_id'],
            'range_preset': range_preset,
            'collected_at': datetime.now().isoformat(timespec='seconds'),
            'modules': module_results,
            'captured_api_count': len(captured_api),
            'captured_api_files': captured_api,
            'archive_dir': str(archive_dir.resolve()),
        }
        summary_path = run_dir / 'datacenter-summary.json'
        atomic_json(summary_path, receipt)
        archived_summary = copy_archive_file(
            summary_path,
            archive_dir,
            f'{safe_filename(config["shop_name"])}_千帆数据汇总_{range_preset}_{datetime.now().strftime("%Y%m%d-%H%M%S")}.json',
        )
        receipt['archived_summary'] = archived_summary
        atomic_json(summary_path, receipt)
        return receipt
    finally:
        try:
            page.remove_listener('response', on_response)
        except Exception:
            pass
