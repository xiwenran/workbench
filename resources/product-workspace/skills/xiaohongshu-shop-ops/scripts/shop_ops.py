"""小红书千帆店铺运营统一 CLI 入口（只读导出优先，数据隔离在显式 --workdir）。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import urllib.parse
import uuid

sys.dont_write_bytecode = True

PACKAGE_DIR = Path(__file__).resolve().parents[1]
RUNTIME_DIR = PACKAGE_DIR / 'runtime'
RUNTIME_MODULES = ('ops_control', 'bit_session', 'orders_export', 'datacenter_export', 'category_plan', 'category_decorate')
DEFAULT_WINDOWS_FILE = Path('~/Documents/内容工作台/业务资料/商品管理/店铺窗口.json')


def _validate_workdir(workdir_arg):
    if not workdir_arg:
        raise ValueError('必须显式提供 --workdir')
    work = Path(workdir_arg).expanduser().resolve()
    if work == PACKAGE_DIR or work.is_relative_to(PACKAGE_DIR):
        raise ValueError('工作目录 --workdir 必须位于 Skill 目录之外')
    work.mkdir(parents=True, exist_ok=True)
    return work


def _load_windows_registry(windows_file_arg=None, workdir=None):
    candidates = []
    if windows_file_arg:
        candidates.append(Path(windows_file_arg).expanduser().resolve())
    else:
        env_path = os.environ.get('XHS_SHOP_WINDOWS_FILE', '').strip()
        if env_path:
            candidates.append(Path(env_path).expanduser().resolve())
        if workdir is not None:
            candidates.append((Path(workdir).expanduser().resolve() / '店铺窗口.json'))
        candidates.append(DEFAULT_WINDOWS_FILE.expanduser().resolve())

    path = next((p for p in candidates if p.is_file()), None)
    if path is None:
        tried = '、'.join(str(p) for p in candidates)
        raise FileNotFoundError(f'未找到店铺窗口清单（已尝试：{tried}），请通过 --windows-file 指定或改用 --config')
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or not isinstance(data.get('windows'), list):
        raise ValueError('店铺窗口文件格式无效：缺少 windows 列表')
    bit_api = str(data.get('bitBrowserUrl') or '').strip()
    if not bit_api:
        raise ValueError('店铺窗口文件缺少 bitBrowserUrl')
    return {'path': str(path), 'bit_api': bit_api, 'windows': data['windows']}


def _resolve_config_from_windows(windows_file_arg, window_query, shop_name_override=None, workdir=None):
    registry = _load_windows_registry(windows_file_arg, workdir=workdir)
    query = str(window_query or '').strip()
    if not query:
        raise ValueError('使用工作台店铺窗口文件时必须提供 --window（窗口名称、序号或窗口 ID）')
    matches = []
    for item in registry['windows']:
        if not isinstance(item, dict):
            continue
        name = str(item.get('windowName') or '').strip()
        qf_name = str(item.get('qianfanShopName') or '').strip()
        seq = str(item.get('windowSequence')) if item.get('windowSequence') is not None else ''
        wid = str(item.get('windowId') or '').strip()
        if query in (name, qf_name, seq, wid) and query:
            matches.append(item)
    if not matches:
        raise ValueError(f'在店铺窗口文件中未找到「{query}」，可先运行 list-windows 查看已登记窗口')
    if len(matches) > 1:
        raise ValueError(f'「{query}」匹配到多个窗口，请改用更精确的名称或 windowId')
    hit = matches[0]
    wid = str(hit.get('windowId') or '').strip()
    if not wid:
        raise ValueError(f'窗口「{query}」缺少有效 windowId')
    resolved_shop = str(
        shop_name_override
        or hit.get('qianfanShopName')
        or hit.get('shopName')
        or hit.get('windowName')
        or ''
    ).strip()
    if not resolved_shop:
        raise ValueError(f'窗口「{query}」缺少有效店铺名，请用 --shop-name 指定')
    return {
        'shop_name': resolved_shop,
        'window_name': str(hit.get('windowName') or '').strip(),
        'window_sequence': hit.get('windowSequence'),
        'window_id': wid,
        'bit_api': registry['bit_api'],
        'windows_source': registry['path'],
    }


def _validate_workdir_and_config(workdir_arg, config_arg):
    if not workdir_arg or not config_arg:
        raise ValueError('必须显式提供 --workdir 和 --config')
    work = _validate_workdir(workdir_arg)
    cfg_path = Path(config_arg).expanduser()
    if not cfg_path.is_absolute():
        cfg_path = work / cfg_path
    cfg_path = cfg_path.resolve()
    if not cfg_path.is_relative_to(work):
        raise ValueError('配置文件 --config 必须位于本次 --workdir 目录内')
    config = json.loads(cfg_path.read_text(encoding='utf-8'))
    if not isinstance(config, dict):
        raise ValueError('配置文件内容必须是 JSON 对象')
    for key in ('shop_name', 'window_id', 'bit_api'):
        val = config.get(key)
        if not isinstance(val, str) or not val.strip() or 'YOUR_' in val:
            raise ValueError(f'请先在配置文件中填写有效字段：{key}')
    return work, cfg_path, config


def _resolve_runtime_target(args):
    """支持传统 --config 或直接读取工作台 店铺窗口.json（--window）。"""
    if args.config and args.window:
        raise ValueError('--config 与 --window 不能同时指定，请二选一')
    if args.config:
        work, _cfg_path, config = _validate_workdir_and_config(args.workdir, args.config)
        if args.shop_name:
            config['shop_name'] = args.shop_name.strip()
        return work, config
    if args.window:
        work = _validate_workdir(args.workdir)
        config = _resolve_config_from_windows(
            args.windows_file,
            args.window,
            shop_name_override=args.shop_name,
            workdir=work,
        )
        return work, config
    raise ValueError('请提供 --config（单店配置文件），或提供 --window（直接从工作台 店铺窗口.json 读取）')


def _probe_bit_browser_port(bit_api_url='http://127.0.0.1:54345'):
    parsed = urllib.parse.urlsplit(bit_api_url)
    host = parsed.hostname or '127.0.0.1'
    port = parsed.port or 54345
    try:
        with socket.create_connection((host, port), timeout=1.0):
            return {
                'url': f'http://{host}:{port}',
                'host': host,
                'port': port,
                'reachable': True,
                'detail': '本机比特浏览器端口可连通',
            }
    except OSError as exc:
        return {
            'url': f'http://{host}:{port}',
            'host': host,
            'port': port,
            'reachable': False,
            'detail': f'未探测到本机比特浏览器监听（{exc.__class__.__name__}），请确认比特浏览器已启动且端口配置一致',
        }


def _run_doctor():
    missing = [f'{name}.py' for name in RUNTIME_MODULES if not (RUNTIME_DIR / f'{name}.py').is_file()]
    python_ok = sys.version_info >= (3, 10)
    playwright_ok = importlib.util.find_spec('playwright') is not None
    lock_ok = os.name in ('posix', 'nt')
    bit_api = os.environ.get('BIT_BROWSER_URL', 'http://127.0.0.1:54345').strip() or 'http://127.0.0.1:54345'
    bit_probe = _probe_bit_browser_port(bit_api)
    next_steps = []
    if not python_ok:
        next_steps.append('当前 python3 版本低于 3.10（macOS 系统默认通常为 3.9），请改用 Python 3.10+ 或使用 uv run python scripts/shop_ops.py doctor 执行')
    if not playwright_ok:
        next_steps.append('当前 Python 环境未安装 playwright，请运行 uv run python scripts/shop_ops.py doctor 或在虚拟环境执行 pip install -r requirements.txt')
    if not bit_probe['reachable']:
        next_steps.append(f'本机比特浏览器接口 {bit_probe["url"]} 未连通，执行导出前请先启动比特浏览器并确认端口')
    next_steps.extend([
        '在外部工作目录准备店铺 config.json，或直接使用工作台 店铺窗口.json（--window）',
        '确认目标店铺比特浏览器窗口已打开（或加 --auto-open）且无同店商品上架任务在运行',
        '先使用单个店铺试跑 orders-export 或 datacenter-export',
    ])
    static_ok = python_ok and playwright_ok and not missing and lock_ok
    ok = static_ok and bool(bit_probe['reachable'])
    result = {
        'ok': ok,
        'python_3_10_or_later': python_ok,
        'python_version': '.'.join(map(str, sys.version_info[:3])),
        'python_executable': sys.executable,
        'playwright_installed': playwright_ok,
        'runtime_missing': missing,
        'posix_lock_supported': os.name == 'posix',
        'durable_control_supported': lock_ok,
        'bit_browser_probe': bit_probe,
        'real_connections_checked': False,
        'next_steps': next_steps,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if not static_ok:
        return 2
    return 0 if ok else 1


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)

    sub.add_parser('doctor', help='检查本机 Python、Playwright 与模块完整性（不连接浏览器）')

    lw = sub.add_parser('list-windows', help='只读列出工作台 店铺窗口.json 中已登记的店铺与窗口 ID')
    lw.add_argument('--windows-file', help='工作台店铺窗口清单路径（默认读取内容工作台 商品管理/店铺窗口.json）')

    def add_target_args(cmd_parser):
        cmd_parser.add_argument('--workdir', required=True, help='外部运行目录，不可在 Skill 目录内')
        cmd_parser.add_argument('--config', help='位于工作目录内的单店配置文件（与 --window 二选一）')
        cmd_parser.add_argument('--window', help='直接按工作台 店铺窗口.json 匹配窗口（可填备注名、序号或 windowId）')
        cmd_parser.add_argument('--windows-file', help='自定义 店铺窗口.json 路径（省略则读取内容工作台默认路径）')
        cmd_parser.add_argument('--shop-name', help='覆盖页面校验用的千帆右上角显示店名（例如「示例店铺A」）')
        cmd_parser.add_argument('--auto-open', action='store_true', help='窗口未打开时允许脚本调用比特本机 /browser/open 拉起一次')

    orders = sub.add_parser('orders-export', help='导出千帆订单（支持二次验证暂停与异步下载等待）')
    add_target_args(orders)
    orders.add_argument(
        '--range',
        dest='range_preset',
        choices=['last_1d', 'last_7d', 'last_30d', 'this_month', 'last_month', 'last_6m'],
        help='快捷时间范围',
    )
    orders.add_argument('--start-date', help='自定义开始日期 YYYY-MM-DD')
    orders.add_argument('--end-date', help='自定义结束日期 YYYY-MM-DD')
    orders.add_argument('--archive-dir', help='订单归档根目录（默认取配置 archive_orders_dir 或 ~/Downloads/小红书订单）')
    orders.add_argument('--verify-timeout', type=int, help='等待人工通过二次验证的最大秒数')
    orders.add_argument('--download-timeout', type=int, help='等待异步导出并下载的最大秒数')

    dc = sub.add_parser('datacenter-export', help='拉取千帆数据（总览、笔记成交归因、商品卡与搜索流量）')
    add_target_args(dc)
    dc.add_argument(
        '--modules',
        default='overview,note_attribution,product_search',
        help='逗号分隔模块列表：overview,note_attribution,product_search',
    )
    dc.add_argument(
        '--range',
        dest='range_preset',
        default='last_7d',
        choices=['realtime', 'last_1d', 'last_7d', 'last_30d'],
        help='数据时间窗预设',
    )
    dc.add_argument('--archive-dir', help='千帆数据归档根目录')
    dc.add_argument('--verify-timeout', type=int, help='等待人工通过二次验证的最大秒数')

    cat = sub.add_parser('category-decorate', help='第二阶段：店铺商品分类分组（支持 plan 校验、draft 填完停提交前预览、apply 提交上线）')
    cat.add_argument('--plan', required=True, help='本地分类规则 JSON 路径')
    cat.add_argument('--mode', default='plan', choices=['plan', 'draft', 'apply'], help='plan=本地校验；draft=页面填好停提交前截图核对；apply=核对并提交上线（须同时带 --submit）')
    cat.add_argument('--submit', action='store_true', help='仅在 --mode apply 时显式授权点击底部「提交」上线')
    cat.add_argument('--keep-page', action='store_true', help='draft 模式下保留当前编辑标签页方便人工直接检查和微调')
    cat.add_argument('--workdir', help='外部运行目录（draft/apply 必填）')
    cat.add_argument('--config', help='单店配置文件（与 --window 二选一）')
    cat.add_argument('--window', help='直接从工作台 店铺窗口.json 匹配窗口')
    cat.add_argument('--windows-file', help='自定义 店铺窗口.json 路径')
    cat.add_argument('--shop-name', help='覆盖页面校验用的千帆右上角显示店名')
    cat.add_argument('--auto-open', action='store_true', help='窗口未打开时允许脚本拉起一次')
    cat.add_argument('--verify-timeout', type=int, help='等待人工通过二次验证的最大秒数')

    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == 'doctor':
        return _run_doctor()

    if args.command == 'list-windows':
        registry = _load_windows_registry(args.windows_file)
        print(json.dumps(registry, ensure_ascii=False, indent=2))
        return 0

    sys.path.insert(0, str(RUNTIME_DIR))

    if args.command == 'category-decorate':
        if args.mode == 'plan':
            from category_plan import validate_category_plan
            result = validate_category_plan(args.plan)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        if args.mode == 'apply' and not args.submit:
            raise RuntimeError('线上提交分类改动必须显式同时传入 --mode apply --submit，避免误上线；若只预览请用 --mode draft')

    work, config = _resolve_runtime_target(args)

    from playwright.sync_api import sync_playwright
    from bit_session import close_stale_ops_pages, connect_bit_browser, managed_ops_page
    from ops_control import OpsAuditLog, ReadPacer, ShopLock
    from orders_export import export_orders_on_page, resolve_date_range
    from datacenter_export import export_datacenter_on_page, parse_modules
    from category_decorate import apply_category_plan_on_page

    interval = float(config.get('read_interval_seconds', 2))
    verify_timeout = int(args.verify_timeout or config.get('verify_timeout_seconds', 300))
    run_id = uuid.uuid4().hex[:12]

    with ShopLock(work, config['shop_name']):
        audit = OpsAuditLog(
            work,
            {
                'shop_name': config['shop_name'],
                'window_id': config['window_id'],
                'command': args.command,
            },
        )
        pacer = ReadPacer(interval_seconds=interval)
        status = 'stopped'
        try:
            audit.record('run_started', stage=args.command)
            if args.command == 'orders-export':
                date_range = resolve_date_range(
                    range_preset=args.range_preset,
                    start_date=args.start_date,
                    end_date=args.end_date,
                )
                download_timeout = int(args.download_timeout or config.get('download_timeout_seconds', 180))
                archive_root = args.archive_dir or config.get('archive_orders_dir') or '~/Downloads/小红书订单'
                run_dir = work / 'runs' / 'orders' / run_id
                with sync_playwright() as pw:
                    browser = connect_bit_browser(pw, config, auto_open=bool(args.auto_open))
                    context = browser.contexts[0] if browser.contexts else browser.new_context(accept_downloads=True)
                    close_stale_ops_pages(context)
                    with managed_ops_page(context, 'orders-export', run_dir, isolate_window=False) as page:
                        result = export_orders_on_page(
                            page,
                            config,
                            run_dir,
                            date_range=date_range,
                            archive_base_dir=archive_root,
                            pacer=pacer,
                            audit=audit,
                            verify_timeout_seconds=verify_timeout,
                            download_timeout_seconds=download_timeout,
                        )
            elif args.command == 'datacenter-export':
                modules = parse_modules(args.modules)
                archive_cfg = args.archive_dir or config.get('archive_datacenter_dir') or 'exports/datacenter'
                archive_path = Path(archive_cfg).expanduser()
                if not archive_path.is_absolute():
                    archive_path = work / archive_path
                run_dir = work / 'runs' / 'datacenter' / run_id
                with sync_playwright() as pw:
                    browser = connect_bit_browser(pw, config, auto_open=bool(args.auto_open))
                    context = browser.contexts[0] if browser.contexts else browser.new_context(accept_downloads=True)
                    close_stale_ops_pages(context)
                    with managed_ops_page(context, 'datacenter-export', run_dir, isolate_window=False) as page:
                        result = export_datacenter_on_page(
                            page,
                            config,
                            run_dir,
                            modules=modules,
                            range_preset=args.range_preset,
                            archive_base_dir=archive_path,
                            pacer=pacer,
                            audit=audit,
                            verify_timeout_seconds=verify_timeout,
                        )
            elif args.command == 'category-decorate':
                run_dir = work / 'runs' / 'category' / run_id
                do_submit = bool(args.mode == 'apply' and args.submit)
                with sync_playwright() as pw:
                    browser = connect_bit_browser(pw, config, auto_open=bool(args.auto_open))
                    context = browser.contexts[0] if browser.contexts else browser.new_context(accept_downloads=True)
                    close_stale_ops_pages(context)
                    with managed_ops_page(context, 'category-decorate', run_dir, isolate_window=False) as page:
                        result = apply_category_plan_on_page(
                            page,
                            config,
                            run_dir,
                            plan_path=args.plan,
                            submit=do_submit,
                            pacer=pacer,
                            audit=audit,
                            verify_timeout_seconds=verify_timeout,
                        )
                        if args.keep_page and not do_submit:
                            from bit_session import _mark_page
                            _mark_page(page, {'role': 'category-decorate', 'run_dir': str(run_dir.resolve()), 'retain': True})
            else:
                raise ValueError(f'未知命令：{args.command}')

            status = 'complete'
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        finally:
            audit.close(status)


if __name__ == '__main__':
    raise SystemExit(main())
