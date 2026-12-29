"""离线单元测试与本地模拟 DOM 验证（零外网请求、不连接比特浏览器）。"""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

PACKAGE_DIR = Path(__file__).resolve().parents[1]
RUNTIME_DIR = PACKAGE_DIR / 'runtime'
SCRIPTS_DIR = PACKAGE_DIR / 'scripts'
sys.path.insert(0, str(RUNTIME_DIR))
sys.path.insert(0, str(SCRIPTS_DIR))

from bit_session import assert_page_session, bit_ports, managed_ops_page, verify_shop_name
from category_plan import validate_category_plan
from datacenter_export import build_product_search_diagnostics, export_datacenter_on_page, parse_modules
from ops_control import OpsAuditLog, ReadPacer, ShopLock, canonical, copy_archive_file
from orders_export import export_orders_on_page, resolve_date_range
import shop_ops


class StaticContractTests(unittest.TestCase):
    def test_doctor_passes_when_bit_browser_reachable(self):
        buf = io.StringIO()
        reachable = {
            'url': 'http://127.0.0.1:54345',
            'host': '127.0.0.1',
            'port': 54345,
            'reachable': True,
            'detail': '本机比特浏览器端口可连通',
        }
        with patch.object(shop_ops, '_probe_bit_browser_port', return_value=reachable), contextlib.redirect_stdout(buf):
            code = shop_ops.main(['doctor'])
        payload = json.loads(buf.getvalue())
        self.assertEqual(code, 0)
        self.assertTrue(payload['ok'])
        self.assertTrue(payload['bit_browser_probe']['reachable'])

    def test_doctor_fails_nonzero_when_bit_browser_unreachable(self):
        buf = io.StringIO()
        unreachable = {
            'url': 'http://127.0.0.1:54345',
            'host': '127.0.0.1',
            'port': 54345,
            'reachable': False,
            'detail': '未探测到本机比特浏览器监听（ConnectionRefusedError）',
        }
        with patch.object(shop_ops, '_probe_bit_browser_port', return_value=unreachable), contextlib.redirect_stdout(buf):
            code = shop_ops.main(['doctor'])
        payload = json.loads(buf.getvalue())
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertFalse(payload['bit_browser_probe']['reachable'])

    def test_workdir_and_config_isolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            cfg = work / 'config.json'
            cfg.write_text(json.dumps({
                'shop_name': '示例店铺A',
                'window_id': 'win-001',
                'bit_api': 'http://127.0.0.1:54345',
            }), encoding='utf-8')
            resolved_work, resolved_cfg, data = shop_ops._validate_workdir_and_config(str(work), 'config.json')
            self.assertEqual(resolved_work, work.resolve())
            self.assertEqual(resolved_cfg, cfg.resolve())
            self.assertEqual(data['shop_name'], '示例店铺A')

            # workdir 不能在 Skill 目录内
            with self.assertRaises(ValueError):
                shop_ops._validate_workdir_and_config(str(PACKAGE_DIR / 'sub'), 'config.json')

            # config 不能跳出 workdir
            outside = Path(tmp) / 'outside.json'
            outside.write_text(cfg.read_text(encoding='utf-8'), encoding='utf-8')
            with self.assertRaises(ValueError):
                shop_ops._validate_workdir_and_config(str(work), str(outside))

    def test_bit_ports_rejects_non_local_host(self):
        with self.assertRaises(ValueError):
            bit_ports({'bit_api': 'http://example.com:54345'})
        with self.assertRaises(ValueError):
            bit_ports({'bit_api': 'https://127.0.0.1:54345'})

    def test_shop_lock_matches_uploader_scope_and_blocks_concurrency(self):
        with tempfile.TemporaryDirectory() as tmp:
            expected_key = hashlib.sha256(canonical(['示例店铺A', '__shop_control__']).encode('utf-8')).hexdigest()
            lock1 = ShopLock(tmp, '示例店铺A')
            self.assertEqual(lock1.path.name, f'{expected_key}.lock')
            with lock1:
                with self.assertRaises(RuntimeError):
                    with ShopLock(tmp, '示例店铺A'):
                        pass

    def test_audit_log_blocks_sensitive_values_and_writes_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            audit = OpsAuditLog(tmp, {'shop_name': '示例店铺A', 'window_id': 'win-1', 'command': 'orders-export'})
            audit.record('order_page_ready', stage='orders', status='ok')
            with self.assertRaises(ValueError):
                audit.record('bad_event', reason='token=secret123')
            audit.close('complete')
            self.assertTrue((audit.root / 'events.jsonl').is_file())
            self.assertTrue((audit.root / 'summary.json').is_file())
            self.assertTrue((audit.root / 'summary.md').is_file())

    def test_resolve_date_range_and_deduplicated_archive(self):
        from datetime import date
        rng = resolve_date_range(range_preset='last_month', today=date(2026, 12, 8))
        self.assertEqual(rng['start_date'], '2026-11-01')
        self.assertEqual(rng['end_date'], '2026-11-30')
        self.assertEqual(rng['archive_month'], '2026-11')

        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / 'a.csv'
            src.write_text('order_id,amount\n1,19.9\n', encoding='utf-8')
            dest = Path(tmp) / 'archive'
            first = copy_archive_file(src, dest, '示例店铺A_订单.csv')
            second = copy_archive_file(src, dest, '示例店铺A_订单.csv')
            self.assertFalse(first['deduplicated'])
            self.assertTrue(second['deduplicated'])

            # 同名不同内容不覆盖，自动带短哈希后缀
            src2 = Path(tmp) / 'b.csv'
            src2.write_text('order_id,amount\n2,29.9\n', encoding='utf-8')
            third = copy_archive_file(src2, dest, '示例店铺A_订单.csv')
            self.assertNotEqual(third['path'], first['path'])
            self.assertTrue(Path(third['path']).is_file())

    def test_product_search_diagnostics_and_category_plan(self):
        tables = [{
            'headers': ['商品名称', '商品曝光人数', '商品点击人数', '支付订单数'],
            'rows': [
                ['寒假特色作业模板', '1000', '15', '2'],
                ['面试自我介绍逐字稿', '500', '80', '1'],
                ['表现正常商品', '300', '30', '5'],
            ],
        }]
        diag = build_product_search_diagnostics(tables)
        self.assertEqual(len(diag['low_ctr_candidates']), 1)
        self.assertEqual(diag['low_ctr_candidates'][0]['item'], '寒假特色作业模板')
        self.assertEqual(len(diag['low_cvr_candidates']), 1)
        self.assertEqual(diag['low_cvr_candidates'][0]['item'], '面试自我介绍逐字稿')

        with tempfile.TemporaryDirectory() as tmp:
            plan_file = Path(tmp) / 'plan.json'
            plan_file.write_text(json.dumps({
                'categories': [
                    {'name': '寒假作业', 'products': ['P1', 'P2']},
                    {'name': '空分类', 'products': []},
                ],
            }, ensure_ascii=False), encoding='utf-8')
            res = validate_category_plan(plan_file)
            self.assertEqual(res['valid_non_empty_categories'], 1)
            self.assertTrue(any('至少添加 2 个分类' in w for w in res['warnings']))

            # 第二阶段 --mode apply 不带 --submit 必须被拦截，防止误上线
            with self.assertRaises(RuntimeError):
                shop_ops.main(['category-decorate', '--plan', str(plan_file), '--mode', 'apply'])

            # 超出千帆 5 字上限报错
            bad_plan = Path(tmp) / 'bad_plan.json'
            bad_plan.write_text(json.dumps({
                'categories': [{'name': '班会/家长会', 'products': ['P1']}],
            }, ensure_ascii=False), encoding='utf-8')
            with self.assertRaises(ValueError):
                validate_category_plan(bad_plan)

    def test_parse_modules_validation(self):
        self.assertEqual(parse_modules('overview,note_attribution'), ['overview', 'note_attribution'])
        with self.assertRaises(ValueError):
            parse_modules('overview,unknown_mod')

    def test_load_and_match_workbench_windows_registry(self):
        with tempfile.TemporaryDirectory() as tmp:
            win_file = Path(tmp) / '店铺窗口.json'
            win_file.write_text(json.dumps({
                'schemaVersion': 1,
                'bitBrowserUrl': 'http://127.0.0.1:54354',
                'windows': [
                    {'windowName': '示例窗口A', 'qianfanShopName': '示例店铺A', 'windowSequence': 7, 'windowId': 'win-demo-007'},
                    {'windowName': '示例店铺B', 'windowSequence': 1, 'windowId': 'win-demo-001'},
                ],
            }, ensure_ascii=False), encoding='utf-8')

            # 未传 --shop-name 时自动优先读取 qianfanShopName
            cfg_auto = shop_ops._resolve_config_from_windows(str(win_file), '示例窗口A')
            self.assertEqual(cfg_auto['window_id'], 'win-demo-007')
            self.assertEqual(cfg_auto['bit_api'], 'http://127.0.0.1:54354')
            self.assertEqual(cfg_auto['shop_name'], '示例店铺A')

            # 也可直接按 qianfanShopName 匹配窗口，并用 --shop-name 覆盖
            cfg_by_qf = shop_ops._resolve_config_from_windows(str(win_file), '示例店铺A', shop_name_override='自定义覆写店')
            self.assertEqual(cfg_by_qf['window_id'], 'win-demo-007')
            self.assertEqual(cfg_by_qf['shop_name'], '自定义覆写店')

            # 按序号匹配默认回退窗口名
            cfg_by_seq = shop_ops._resolve_config_from_windows(str(win_file), '1')
            self.assertEqual(cfg_by_seq['window_id'], 'win-demo-001')
            self.assertEqual(cfg_by_seq['shop_name'], '示例店铺B')

            # list-windows 子命令正常返回 0
            self.assertEqual(shop_ops.main(['list-windows', '--windows-file', str(win_file)]), 0)

            # 未命中窗口报错
            with self.assertRaises(ValueError):
                shop_ops._resolve_config_from_windows(str(win_file), '不存在的店')

            # 同时传 --config 和 --window 报错
            parser = shop_ops.build_parser()
            bad_args = parser.parse_args([
                'orders-export',
                '--workdir', str(Path(tmp) / 'w'),
                '--config', 'config.json',
                '--window', '示例窗口A',
            ])
            with self.assertRaises(ValueError):
                shop_ops._resolve_runtime_target(bad_args)


MOCK_ORDERS_HTML = '''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单查询</title></head>
<body>
  <header><span>小红书千帆</span><span id="shop">示例店铺A</span></header>
  <main>
    <input placeholder="下单时间开始日期" value="2026-11-01" />
    <input placeholder="下单时间结束日期" value="2026-12-08" />
    <button id="queryBtn" type="button">查询</button>
    <button id="exportBtn" type="button">导出订单</button>
    <div id="verifyModal" role="dialog" style="display:none">
      <h3>安全验证</h3>
      <p>请输入验证码完成导出验证</p>
      <button id="humanPassBtn" type="button">人工通过验证</button>
    </div>
    <div id="historyArea" style="display:none">
      <button id="openHistoryBtn" type="button">查看导出记录</button>
      <div id="historyDrawer" role="dialog" style="display:none">
        <span id="exportStatus">导出生成中...</span>
        <a id="downloadLink" style="display:none" download="orders_demo.csv">下载</a>
      </div>
    </div>
  </main>
  <script>
    document.getElementById('exportBtn').addEventListener('click', () => {
      document.getElementById('verifyModal').style.display = 'block';
    });
    document.getElementById('humanPassBtn').addEventListener('click', () => {
      document.getElementById('verifyModal').style.display = 'none';
      document.getElementById('historyArea').style.display = 'block';
    });
    document.getElementById('openHistoryBtn').addEventListener('click', () => {
      document.getElementById('historyDrawer').style.display = 'block';
      setTimeout(() => {
        document.getElementById('exportStatus').innerText = '已生成';
        const blob = new Blob(['订单号,商品,实付\\nORD001,寒假作业,19.90\\n'], { type: 'text/csv;charset=utf-8' });
        const link = document.getElementById('downloadLink');
        link.href = URL.createObjectURL(blob);
        link.style.display = 'inline-block';
      }, 400);
    });
  </script>
</body></html>'''


MOCK_DATACENTER_HTML = '''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>数据总览</title></head>
<body>
  <header><span>小红书千帆数据</span><span>示例店铺A</span></header>
  <aside>
    <button type="button" data-view="overview">总览</button>
    <button type="button" data-view="note">笔记</button>
    <button type="button" data-view="trade">交易</button>
    <button type="button" data-view="deal_analysis">成交分析</button>
    <button type="button" data-view="product">商品</button>
    <button type="button" data-view="product_traffic">流量分析</button>
    <button type="button" data-view="product_card">商品卡</button>
    <button type="button" data-view="search_traffic">搜索</button>
  </aside>
  <main>
    <div>
      <span>统计时间：2026-11-30 至 2026-12-08</span>
      <button type="button">近1日</button>
      <button type="button">近7日</button>
      <button type="button">近30日</button>
      <button id="dlBtn" type="button">下载数据</button>
    </div>
    <section id="content"></section>
  </main>
  <script>
    let currentView = 'overview';
    const views = {
      overview: `
        <div><div>支付金额</div><div>¥101.5</div></div>
        <div><div>支付订单数</div><div>5</div></div>
        <div><div>商品卡</div><div>占比 100%</div></div>
      `,
      note: `
        <table><thead><tr><th>笔记标题</th><th>引导支付金额</th><th>引导订单数</th></tr></thead>
        <tbody><tr><td>寒假特色作业分享</td><td>88.0</td><td>4</td></tr></tbody></table>
      `,
      deal_analysis: `
        <table><thead><tr><th>渠道</th><th>支付金额</th><th>支付订单数</th></tr></thead>
        <tbody><tr><td>商品笔记</td><td>88.0</td><td>4</td></tr><tr><td>商品卡</td><td>101.5</td><td>5</td></tr></tbody></table>
      `,
      product_traffic: `
        <table><thead><tr><th>商品名称</th><th>商品曝光人数</th><th>商品点击人数</th><th>支付订单数</th></tr></thead>
        <tbody>
          <tr><td>寒假语文作业</td><td>1200</td><td>20</td><td>2</td></tr>
          <tr><td>面试自我介绍模板</td><td>400</td><td>60</td><td>0</td></tr>
        </tbody></table>
      `,
      product_card: `<div><div>商品卡</div><div>¥101.5</div></div>`,
      search_traffic: `
        <table><thead><tr><th>搜索词</th><th>商品曝光人数</th><th>商品点击人数</th><th>支付订单数</th></tr></thead>
        <tbody><tr><td>寒假特色作业</td><td>500</td><td>45</td><td>3</td></tr></tbody></table>
      `,
    };
    function render(v) {
      currentView = v;
      document.getElementById('content').innerHTML = views[v] || '';
      fetch('https://ark.xiaohongshu.com/api/mock/datacenter?view=' + v).catch(() => {});
    }
    document.querySelectorAll('aside button').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-view');
        if (views[v]) render(v);
      });
    });
    document.getElementById('dlBtn').addEventListener('click', () => {
      const a = document.createElement('a');
      const blob = new Blob(['view,value\\n' + currentView + ',101.5\\n'], { type: 'text/csv;charset=utf-8' });
      a.href = URL.createObjectURL(blob);
      a.download = currentView + '_report.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    render('overview');
  </script>
</body></html>'''


class OfflinePlaywrightFlowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright
        cls._pw_cm = sync_playwright()
        cls.pw = cls._pw_cm.start()
        try:
            cls.browser = cls.pw.chromium.launch(headless=True)
        except Exception:
            cls.browser = cls.pw.chromium.launch(channel='chrome', headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def test_orders_export_pauses_for_human_verify_and_waits_async_download(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            archive_root = Path(tmp) / 'orders-archive'
            run_dir = work / 'runs' / 'orders' / 'test-run'
            config = {'shop_name': '示例店铺A', 'window_id': 'win-7', 'bit_api': 'http://127.0.0.1:54345'}
            audit = OpsAuditLog(work, {'shop_name': '示例店铺A', 'window_id': 'win-7', 'command': 'orders-export'})
            pacer = ReadPacer(interval_seconds=2.0, sleep=lambda _s: None)

            context = self.browser.new_context(accept_downloads=True)
            context.route(
                'https://ark.xiaohongshu.com/**',
                lambda route: route.fulfill(status=200, content_type='text/html; charset=utf-8', body=MOCK_ORDERS_HTML),
            )
            notifications = []
            try:
                with managed_ops_page(context, 'orders-export', run_dir) as page:
                    def simulate_human_pass(msg):
                        notifications.append(msg)
                        if '需要人工验证' in msg:
                            # 模拟人工点击通过验证弹窗
                            page.locator('#humanPassBtn').click()

                    receipt = export_orders_on_page(
                        page,
                        config,
                        run_dir,
                        date_range={'preset': 'last_30d', 'start_date': '2026-11-09', 'end_date': '2026-12-08', 'archive_month': '2026-12'},
                        archive_base_dir=archive_root,
                        pacer=pacer,
                        audit=audit,
                        verify_timeout_seconds=15,
                        download_timeout_seconds=15,
                        notify=simulate_human_pass,
                    )
            finally:
                audit.close('complete')
                context.close()

            self.assertEqual(receipt['status'], 'complete')
            self.assertTrue(receipt['human_verification']['paused'])
            self.assertEqual(receipt['download_mode'], 'async_center')
            self.assertTrue(Path(receipt['archive_file']).is_file())
            self.assertIn('ORD001', Path(receipt['archive_file']).read_text(encoding='utf-8'))
            self.assertTrue(any('需要人工验证' in n for n in notifications))

    def test_datacenter_export_collects_three_modules_downloads_and_diagnostics(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            archive_root = work / 'exports' / 'datacenter'
            run_dir = work / 'runs' / 'datacenter' / 'test-dc'
            config = {'shop_name': '示例店铺A', 'window_id': 'win-7', 'bit_api': 'http://127.0.0.1:54345'}
            audit = OpsAuditLog(work, {'shop_name': '示例店铺A', 'window_id': 'win-7', 'command': 'datacenter-export'})
            pacer = ReadPacer(interval_seconds=2.0, sleep=lambda _s: None)

            context = self.browser.new_context(accept_downloads=True)

            def handle_route(route):
                if '/api/mock/datacenter' in route.request.url:
                    route.fulfill(
                        status=200,
                        content_type='application/json; charset=utf-8',
                        body=json.dumps({'ok': True, 'url': route.request.url}),
                    )
                else:
                    route.fulfill(
                        status=200,
                        content_type='text/html; charset=utf-8',
                        body=MOCK_DATACENTER_HTML,
                    )

            context.route('https://ark.xiaohongshu.com/**', handle_route)
            try:
                with managed_ops_page(context, 'datacenter-export', run_dir) as page:
                    receipt = export_datacenter_on_page(
                        page,
                        config,
                        run_dir,
                        modules=['overview', 'note_attribution', 'product_search'],
                        range_preset='last_7d',
                        archive_base_dir=archive_root,
                        pacer=pacer,
                        audit=audit,
                        verify_timeout_seconds=10,
                        use_direct_routes=False,
                    )
            finally:
                audit.close('complete')
                context.close()

            self.assertEqual(receipt['status'], 'complete')
            self.assertGreaterEqual(receipt['captured_api_count'], 4)
            self.assertIn('overview', receipt['modules'])
            self.assertIn('note_attribution', receipt['modules'])
            self.assertIn('product_search', receipt['modules'])

            # 校验商品卡与搜索流量自动诊断结果
            diag = receipt['modules']['product_search']['diagnostics']
            self.assertEqual(diag['low_ctr_candidates'][0]['item'], '寒假语文作业')
            self.assertEqual(diag['low_cvr_candidates'][0]['item'], '面试自我介绍模板')

            # 校验原表下载与汇总归档文件存在
            self.assertTrue(Path(receipt['archived_summary']['path']).is_file())
            overview_view = receipt['modules']['overview']['views'][0]
            self.assertTrue(Path(overview_view['archived_file']['path']).is_file())

    def test_login_redirect_stops_and_captures_failure_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / 'failed-run'
            context = self.browser.new_context()
            context.route(
                'https://ark.xiaohongshu.com/**',
                lambda route: route.fulfill(
                    status=200,
                    content_type='text/html; charset=utf-8',
                    body='<html><body><div>请先登录小红书千帆</div></body></html>',
                ),
            )
            try:
                with self.assertRaises(RuntimeError):
                    with managed_ops_page(context, 'orders-export', run_dir) as page:
                        page.goto('https://ark.xiaohongshu.com/login')
                        assert_page_session(page)
                self.assertTrue((run_dir / 'failure-visible.json').is_file())
                self.assertTrue((run_dir / 'failure-visible.png').is_file())
            finally:
                context.close()


if __name__ == '__main__':
    unittest.main()
