"""正式规格读取回归：合成平台响应与模拟浏览器，不连接远端服务。"""
import contextlib
from copy import deepcopy
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
RUNTIME = Path(__file__).resolve().parents[1] / 'runtime'
sys.path.insert(0, str(RUNTIME))
try:
    import playwright.sync_api
except ModuleNotFoundError:
    api = types.ModuleType('playwright.sync_api')
    api.sync_playwright = Mock(side_effect=AssertionError('真实浏览器未授权'))
    api.expect = Mock(side_effect=AssertionError('真实页面未授权'))
    package = types.ModuleType('playwright')
    package.sync_api = api
    sys.modules['playwright'] = package
    sys.modules['playwright.sync_api'] = api

import sku_updates as sku
import uploader
import optimized_uploader as ui
from operation_control import ACTIVE, ProductRun, ControlStop, operation, state_file
from product_state import atomic_json, canonical
import hashlib


def render():
    return {'product': {'productDetail': {'item': {'itemId': 'product-one'}, 'skuList': [{
        'itemId': 'product-one', 'skuId': 'sku-one',
        'skuVariantInfos': [{'variantValue': '第一课'}], 'specImage': {'path': 'image/one'},
        'basePriceInfo': {'price': 199}, 'baseStockInfos': [{'stock': 3}, {'stock': 2}],
        'deliveryInfo': {'deliveryLink': 'https://example.test/one', 'deliveryContent': '说明'},
        'available': True, 'buyable': True}]}}}


class RenderTests(unittest.TestCase):
    def test_legal_empty_images_are_empty_ids(self):
        for image in ('missing', None, {}, {'path': None}, {'path': ''}):
            with self.subTest(image=image):
                data = render(); row = data['product']['productDetail']['skuList'][0]
                if image == 'missing': row.pop('specImage')
                else: row['specImage'] = image
                result = sku.platform_from_render(data, 'product-one')[0]
                self.assertEqual(result['image_id'], '')
                self.assertEqual((result['price'], result['stock'], result['platform_sku_id']), ('1.99', 5, 'sku-one'))

    def test_image_paths_are_normalized(self):
        for value in ('image/one', '/image/one', '///image/one'):
            with self.subTest(value=value):
                data = render(); data['product']['productDetail']['skuList'][0]['specImage']['path'] = value
                self.assertEqual(sku.platform_from_render(data, 'product-one')[0]['image_id'], '/image/one')

    def test_invalid_image_structures_fail_explicitly(self):
        for value in ('', [], False, 1, {'path': []}, {'path': False}, {'path': 1}, {'path': {}}):
            with self.subTest(value=value):
                data = render(); data['product']['productDetail']['skuList'][0]['specImage'] = value
                with self.assertRaisesRegex(RuntimeError, '规格图'):
                    sku.platform_from_render(data, 'product-one')

    def test_product_identity_is_required(self):
        data = render(); data['product']['productDetail']['item']['itemId'] = 'other'
        with self.assertRaisesRegex(RuntimeError, '其他商品'): sku.platform_from_render(data, 'product-one')

    def test_sku_identity_and_single_variant_are_required(self):
        for change in ({'itemId': 'other'}, {'skuVariantInfos': []}, {'skuVariantInfos': [{}, {}]}):
            with self.subTest(change=change):
                data = render(); data['product']['productDetail']['skuList'][0].update(change)
                with self.assertRaisesRegex(RuntimeError, '单规格类型'): sku.platform_from_render(data, 'product-one')

    def test_non_snapshot_still_requires_complete_bindings(self):
        read_set = Mock(side_effect=AssertionError('不应读取飞书'))
        with self.assertRaisesRegex(ValueError, '完整既有规格'):
            sku.existing_bindings({}, sku.platform_from_render(render(), 'product-one'), read_set)
        read_set.assert_not_called()

    def test_existing_binding_identity_and_completeness_remain_strict(self):
        platform = sku.platform_from_render(render(), 'product-one')
        config = {'existing_sku_records': ['record-one'], 'sku_table': 'table', 'product_record': 'record-product'}
        for row in ({'商品记录ID': 'other', '平台规格ID': 'sku-one', '规格类型': '单课PPT'},
                    {'商品记录ID': 'record-product', '平台规格ID': 'other', '规格类型': '单课PPT'},
                    {'商品记录ID': 'record-product', '平台规格ID': 'sku-one', '规格类型': []}):
            with self.subTest(row=row), self.assertRaises(ValueError):
                sku.existing_bindings(config, platform, lambda *args: {'record-one': row})

    def test_actual_snapshot_reads_and_freezes_missing_image_response(self):
        root = Path(tempfile.mkdtemp(prefix='sku-browser-regression-'))
        data = render(); detail = data['product']['productDetail']
        detail['item'].update(sellerId='seller-one', freeReturn=2, expectedPurchaseTime=0)
        detail['skuList'][0].pop('specImage')
        page = Mock()
        response = types.SimpleNamespace(value=Mock())
        response.value.json.return_value = {'success': True, 'data': json.dumps(data)}
        page.expect_response.return_value = contextlib.nullcontext(response)
        adapter = sku.ProductBrowser(object(), page, {'product_id': 'product-one'}, root)
        with patch.object(sku, 'assert_page_session') as session:
            baseline = adapter.snapshot()
        session.assert_called_once_with(page)
        page.goto.assert_called_once_with('https://ark.xiaohongshu.com/app-item/good/edit/product-one')
        self.assertEqual(baseline['existing_skus'][0]['image_id'], '')
        self.assertEqual(json.loads((root / 'server-baseline.json').read_text()), baseline)
        self.assertEqual(adapter.seller_id, 'seller-one')

    def test_snapshot_rejects_missing_or_changed_seller(self):
        for seller in (None, 'other-seller'):
            with self.subTest(seller=seller):
                root = Path(tempfile.mkdtemp(prefix='sku-seller-regression-'))
                data = render(); data['product']['productDetail']['item']['sellerId'] = seller
                page = Mock(); response = types.SimpleNamespace(value=Mock())
                response.value.json.return_value = {'success': True, 'data': data}
                page.expect_response.return_value = contextlib.nullcontext(response)
                adapter = sku.ProductBrowser(object(), page, {'product_id': 'product-one'}, root)
                adapter.seller_id = 'seller-one'
                with patch.object(sku, 'assert_page_session'), self.assertRaisesRegex(RuntimeError, '卖家身份'):
                    adapter.snapshot()
                self.assertFalse((root / 'server-baseline.json').exists())


class MainTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='sku-read-regression-'))
        self.config = {'product_id': 'product-one', 'product_record': 'record-product',
                       'shop_name': 'fixture-shop', 'window_id': 'fixture-window'}
        self.config_path = self.root / 'config.json'; atomic_json(self.config_path, self.config)
        self.run = self.root / 'promotion-integration/browser/sku-snapshot'
        self.baseline = {'product_id': 'product-one', 'freeReturn': 2, 'expectedPurchaseTime': 0,
                         'existing_skus': sku.platform_from_render(render(), 'product-one')}

    def call_main(self, mode='snapshot', extra=()):
        forbidden = Mock(side_effect=AssertionError('只读路径触发了写准备或提交'))
        adapter = Mock()
        def snapshot():
            control = ACTIVE.get()
            if mode == 'snapshot':
                self.assertEqual((control.depth, control.active_kind), (1, 'read'))
            atomic_json(self.run / 'server-baseline.json', self.baseline)
            return deepcopy(self.baseline)
        adapter.snapshot.side_effect = snapshot
        adapter.fill = adapter.commit = forbidden
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(uploader, 'ROOT', self.root))
            stack.enter_context(patch.object(ui, 'connect', return_value=types.SimpleNamespace(contexts=[object()])))
            stack.enter_context(patch('playwright.sync_api.sync_playwright', return_value=contextlib.nullcontext(object())))
            managed = stack.enter_context(patch.object(sku, 'managed_page', return_value=contextlib.nullcontext(object())))
            stack.enter_context(patch.object(sku, 'ProductBrowser', return_value=adapter))
            for module, name in ((sku, 'prepare_new_record'), (sku, 'prepare_deliveries'),
                                 (sku, 'execute'), (sku, 'plan_new_skus'),
                                 (uploader, 'record'), (uploader, 'record_set')):
                stack.enter_context(patch.object(module, name, forbidden))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            with ProductRun(self.config, self.root, 'sku', recovery=mode == 'snapshot'):
                result = sku.main(['--config', str(self.config_path), '--mode', mode, '--run', str(self.run), *extra])
            self.assertEqual(managed.call_args.kwargs.get('readonly'), mode == 'snapshot')
        forbidden.assert_not_called()
        return result

    def test_snapshot_main_needs_no_feishu_binding_and_emits_only_baseline(self):
        self.assertEqual(self.call_main(), self.baseline)
        self.assertEqual(json.loads((self.run / 'snapshot.json').read_text()), self.baseline)
        self.assertFalse(any((self.run / name).exists() for name in (
            'bindings.json', 'mapped-skus.json', 'new-sku-plan.json', 'sku-plan.json', 'result.json')))

    def test_snapshot_rejects_write_preparation_arguments_before_remote_work(self):
        for extra in (['--input', str(self.root / 'missing.json')], ['--sku-record', 'new-one', '--delivery-status', 'test'],
                      ['--delivery-status', 'ready']):
            with self.subTest(extra=extra), self.assertRaises(SystemExit) as raised:
                self.call_main(extra=extra)
            self.assertEqual(raised.exception.code, 2)

    def test_non_snapshot_main_still_requires_binding(self):
        with self.assertRaisesRegex(ValueError, '完整既有规格'): self.call_main(mode='plan')

    def test_snapshot_preserves_unknown_submission_and_control_stop(self):
        pending = {'kind': 'write', 'name': 'submit', 'run_id': 'unknown-run', 'product_record': 'record-product'}
        atomic_json(state_file(self.root, self.config), {'version': 1, 'last_steps': {}, 'products': [],
                    'pending': pending, 'safety_stop': 'task-needs-review'})
        self.run.mkdir(parents=True)
        checkpoint = self.run / 'sku-checkpoint.json'; checkpoint.write_text('{"stage":"save_attempted"}')
        self.call_main()
        state = json.loads(state_file(self.root, self.config).read_text())
        self.assertEqual(state['pending'], pending)
        self.assertEqual(state['safety_stop'], 'task-needs-review')
        self.assertEqual(checkpoint.read_text(), '{"stage":"save_attempted"}')
        with ProductRun(self.config, self.root, 'sku'):
            with self.assertRaises(ControlStop):
                with operation('write', 'submit'): self.fail('未知结果不能重提')

    def test_unknown_execute_result_confirms_without_refilling_or_resubmitting(self):
        plan = {'product_id': 'product-one', 'shop_name': 'fixture-shop', 'ready': [{'record_id': 'new'}], 'dependencies': []}
        self.run.mkdir(parents=True)
        fingerprint = hashlib.sha256(canonical(plan).encode()).hexdigest()
        atomic_json(self.run / 'sku-checkpoint.json', {'stage': 'save_attempted', 'fingerprint': fingerprint})
        adapter = Mock(); adapter.confirm.return_value = []
        with self.assertRaisesRegex(RuntimeError, 'recover'):
            sku.execute(plan, adapter, self.run, 'fill')
        adapter.fill.assert_not_called(); adapter.commit.assert_not_called()
        adapter.confirm.assert_not_called()
        self.assertEqual(json.loads((self.run / 'sku-checkpoint.json').read_text())['stage'], 'save_attempted')




class PreserveOnlyTests(unittest.TestCase):
    def setUp(self):
        self.platform = [dict(product_id='product-one', platform_sku_id=sid, name=name,
                              price=price, stock=stock, stock_parts=[stock], image_id='', link='https://example.test/' + sid,
                              note='existing note', available=available, buyable=available)
                         for sid, name, price, stock, available in (
                             ('bundle', '全部打包', '99.00', 13, True),
                             ('lesson', '第一课', '19.90', 7, True),
                             ('customer', '联系客服', '0.01', 1, False))]
        self.rows = {'record-' + row['platform_sku_id']: {
            '商品记录ID': 'product-record', '平台规格ID': row['platform_sku_id'],
            '规格类型': {'bundle': 'bundle', 'lesson': 'single_ppt'}.get(row['platform_sku_id'])}
            for row in self.platform}
        self.config = dict(product_record='product-record', sku_table='sku-table',
                           existing_sku_records=list(self.rows), preserve_only_sku_ids=['customer'])

    def bind(self, config=None, rows=None):
        return sku.existing_bindings(config or self.config, self.platform,
                                     lambda *args: rows if rows is not None else self.rows)

    def test_preserves_all_original_fields_and_input_order(self):
        original = deepcopy(self.platform)
        mapped = self.bind()
        self.assertEqual(self.platform, original)
        self.assertEqual([r['platform_sku_id'] for r in mapped], ['bundle', 'lesson', 'customer'])
        for before, after in zip(original, mapped):
            self.assertEqual(before, {key: after[key] for key in before})
        self.assertEqual(mapped[-1]['kind'], 'preserve_only')

    def test_unknown_type_requires_explicit_preservation(self):
        with self.assertRaisesRegex(ValueError, '规格类型'):
            self.bind({**self.config, 'preserve_only_sku_ids': []})

    def test_rejects_invalid_duplicate_and_foreign_preserve_ids(self):
        for value in (None, 'customer', [''], [{}], ['customer', 'customer'], ['foreign']):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.bind({**self.config, 'preserve_only_sku_ids': value})

    def test_preserved_record_still_requires_matching_product(self):
        rows = deepcopy(self.rows); rows['record-customer']['商品记录ID'] = 'foreign-product'
        with self.assertRaisesRegex(ValueError, '归属'):
            self.bind(rows=rows)

    def test_all_platform_skus_still_require_complete_bindings(self):
        with self.assertRaisesRegex(ValueError, '完整对应'):
            self.bind({**self.config, 'existing_sku_records': list(self.rows)[:-1]})

    def test_all_existing_items_keep_order_without_implicit_sort(self):
        import sku_order
        for kind in ('preserve_only', 'single_ppt'):
            adapter = sku.ProductBrowser(object(), Mock(), {}, Path(tempfile.mkdtemp(prefix='preserve-sku-test-')))
            adapter.guard_scope = Mock(); adapter.seller_id = 'seller-one'
            adapter.baseline = {'existing_skus': []}; adapter.ordering_records = [{'kind': kind}]
            adapter.page.get_by_placeholder.return_value.evaluate_all.return_value = []
            with patch.object(ui, 'load_material_cache', return_value={}), patch.object(ui, 'persist_material_cache'), patch.object(sku_order, 'apply_spec_order') as order:
                adapter.fill({'ready': []})
            self.assertEqual(order.call_count, 0)

    def test_new_preserve_only_sku_is_rejected(self):
        item = dict(record_id='new-record', kind='preserve_only', name='new item', price='1.00',
                    image='unused.png', link='https://example.test/new', note='note', inventory=1000)
        with self.assertRaisesRegex(ValueError, '规格类型'):
            sku.plan_new_skus([item], [], 'product-one', 'shop-one')



    def test_stock_breakdown_is_frozen_without_losing_total(self):
        item = sku.platform_from_render(render(), 'product-one')[0]
        self.assertEqual(item['stock'], 5)
        self.assertEqual(item['stock_parts'], [3, 2])

    def baseline_adapter(self):
        run = Path(tempfile.mkdtemp(prefix='preserve-baseline-regression-'))
        baseline = dict(freeReturn=2, expectedPurchaseTime=0, existing_skus=deepcopy(self.platform))
        (run / 'server-baseline.json').write_text(json.dumps(baseline))
        (run / 'sku-checkpoint.json').write_text(json.dumps({'expected_new': []}))
        adapter = sku.ProductBrowser(object(), Mock(), {'product_id': 'product-one'}, run)
        adapter.baseline = baseline
        adapter.ordering_records = [{'platform_sku_id': 'customer', 'kind': 'preserve_only'}]
        control = ProductRun({**self.config, 'shop_name': 'fixture-shop', 'window_id': 'fixture-window'}, run, 'sku', recovery=True)
        control.__enter__()
        self.addCleanup(control.__exit__, None, None, None)
        return adapter, baseline

    def test_same_total_with_changed_stock_breakdown_is_rejected(self):
        self.platform[-1].update(stock=5, stock_parts=[3, 2])
        adapter, baseline = self.baseline_adapter()
        now = deepcopy(baseline); now['existing_skus'][-1]['stock_parts'] = [4, 1]
        adapter.snapshot = Mock(return_value=now)
        with self.assertRaisesRegex(RuntimeError, '既有规格不符'):
            adapter.confirm({'ready': []})

    def test_unverifiable_customer_stock_stops_before_form_changes(self):
        self.platform[-1].update(stock=5, stock_parts=[3, 2])
        adapter, baseline = self.baseline_adapter()
        with patch.object(ui, 'set_services') as services:
            with self.assertRaisesRegex(RuntimeError, '库存明细'):
                adapter.preserve_baseline(baseline)
        services.assert_not_called()

    def test_changed_existing_order_is_rejected_after_save(self):
        adapter, baseline = self.baseline_adapter()
        now = deepcopy(baseline); now['existing_skus'][0:2] = list(reversed(now['existing_skus'][0:2]))
        adapter.snapshot = Mock(return_value=now)
        with self.assertRaisesRegex(RuntimeError, '顺序'):
            adapter.confirm({'ready': []})

    def test_unchanged_existing_order_can_be_confirmed(self):
        adapter, baseline = self.baseline_adapter()
        adapter.snapshot = Mock(return_value=deepcopy(baseline))
        self.assertEqual(adapter.confirm({'ready': []}), [])

    def test_unprojected_existing_barcode_change_is_rejected(self):
        self.platform[0]['raw'] = {'barcode': 'original-barcode', 'whcode': 'original-warehouse'}
        adapter, baseline = self.baseline_adapter()
        changed = deepcopy(baseline)
        changed['existing_skus'][0]['raw']['barcode'] = 'changed-barcode'
        adapter.snapshot = Mock(return_value=changed)
        with self.assertRaisesRegex(RuntimeError, '既有规格不符'):
            adapter.confirm({'ready': []})

    def test_unmarked_non_customer_stock_parts_are_also_preserved(self):
        self.platform[1].update(stock=7, stock_parts=[3, 4])
        adapter, baseline = self.baseline_adapter()
        with patch.object(ui, 'set_services') as services:
            with self.assertRaisesRegex(RuntimeError, '库存明细'):
                adapter.preserve_baseline(baseline)
        services.assert_not_called()

    def test_changed_existing_order_stops_before_save(self):
        adapter, baseline = self.baseline_adapter()
        adapter.page.get_by_placeholder.return_value.evaluate_all.return_value = [s['name'] for s in reversed(self.platform)]
        def row_for(page, name):
            old = next(s for s in self.platform if s['name'] == name)
            row = Mock()
            def field(placeholder, **kwargs):
                value = Mock()
                if placeholder == '请输入':
                    value.first.input_value.return_value = old['price']
                    value.nth.return_value.input_value.return_value = str(old['stock'])
                else:
                    value.input_value.return_value = old['link'] if placeholder == ui.LINK else old['note']
                return value
            row.get_by_placeholder.side_effect = field
            button=Mock();button.count.return_value=1;button.inner_text.return_value='不启用' if old['available'] else '启用'
            empty=Mock();empty.count.return_value=0
            row.locator.side_effect=lambda selector: button if selector=='.sku-enabled-btn' else empty
            return row
        with patch.object(ui, 'set_services'), patch.object(ui, 'field', return_value=types.SimpleNamespace(count=lambda: 0)), patch.object(ui, 'sku_row', side_effect=row_for), patch.object(ui, 'reset_row_search'), patch.object(ui, 'sku_box'), patch.object(ui, 'previews', return_value=[]):
            with self.assertRaisesRegex(RuntimeError, '顺序'):
                adapter.preserve_baseline(baseline)


class ChainRegressionTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='sku-chain-regression-'))
        self.config = dict(product_record='product-record', product_id='product-one',
                           shop_name='fixture-shop', window_id='fixture-window', sku_table='fixture-skus')

    def test_extra_url_spec_stops_before_commit(self):
        page = Mock()
        page.get_by_placeholder.return_value.evaluate_all.return_value = ['旧规格', '新规格', 'https://example.test/fixture']
        adapter = sku.ProductBrowser(object(), page, self.config, self.root)
        adapter.baseline = {'existing_skus': [{'name': '旧规格'}]}
        with self.assertRaisesRegex(RuntimeError, '完整规格集合'):
            adapter.assert_spec_names(['新规格'])

    def test_swapping_images_between_records_is_rejected(self):
        image = self.root / 'fixture.png'; image.write_bytes(b'fixture-one')
        rows = {'new': {'商品记录ID': 'product-record', '规格名称': '新规格',
                        '规格类型': ['单个PPT'], '商品规格价': 19.9,
                        '规格图版本': hashlib.sha256(b'other-image').hexdigest()}}
        request = [dict(record_id='new', name='新规格', kind='single_ppt', price='19.90',
                        inventory=1000, image=str(image))]
        with self.assertRaisesRegex(ValueError, '字节'):
            sku.validate_input_rows(self.config, request, rows)

    def test_screenshot_timeout_does_not_replace_saved_result(self):
        from playwright.sync_api import TimeoutError as ScreenshotTimeout
        page = Mock(); page.screenshot.side_effect = ScreenshotTimeout('fixture timeout')
        with patch('audit_log.record'):
            result = sku.capture_evidence(page, self.root)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(json.loads((self.root / 'screenshot-status.json').read_text()), result)

    def test_test_delivery_never_reaches_filling_or_submit(self):
        adapter = Mock()
        plan = dict(product_id='product-one', shop_name='fixture-shop', dependencies=[],
                    ready=[{'record_id': 'new', 'delivery_status': 'test'}])
        with self.assertRaisesRegex(RuntimeError, '就绪'):
            sku.execute(plan, adapter, self.root, 'commit')
        adapter.fill.assert_not_called(); adapter.commit.assert_not_called()

    def test_partial_fill_is_not_automatically_repeated(self):
        adapter = Mock()
        plan = dict(product_id='product-one', shop_name='fixture-shop', dependencies=[],
                    ready=[{'record_id': 'new', 'delivery_status': 'ready'}])
        atomic_json(self.root / 'sku-checkpoint.json', {'stage': 'filling',
                    'fingerprint': hashlib.sha256(canonical(plan).encode()).hexdigest()})
        with self.assertRaisesRegex(RuntimeError, '部分填写'):
            sku.execute(plan, adapter, self.root, 'fill')
        adapter.fill.assert_not_called(); adapter.commit.assert_not_called()

    def test_empty_or_unknown_checkpoint_never_starts_filling(self):
        plan = dict(product_id='product-one', shop_name='fixture-shop', dependencies=[],
                    ready=[{'record_id': 'new', 'delivery_status': 'ready'}])
        for value in ({}, {'stage': 'future-stage', 'fingerprint': 'unexpected'}):
            with self.subTest(value=value):
                atomic_json(self.root / 'sku-checkpoint.json', value)
                adapter = Mock()
                with self.assertRaisesRegex(RuntimeError, '断点'):
                    sku.execute(plan, adapter, self.root, 'fill')
                adapter.fill.assert_not_called(); adapter.commit.assert_not_called()

    def test_failed_submit_leaves_shop_pending_and_save_checkpoint(self):
        plan = dict(product_id='product-one', shop_name='fixture-shop', dependencies=[],
                    ready=[{'record_id': 'new', 'delivery_status': 'ready'}])
        adapter = Mock(); adapter.expected_new = [{'record_id': 'new'}]
        adapter.snapshot.return_value = {'existing_skus': []}
        adapter.read_form.return_value = {'saved': False}
        def fail_submit(_):
            self.assertEqual(ACTIVE.get().state['pending']['name'], 'submit_added_skus')
            self.assertEqual(json.loads((self.root / 'sku-checkpoint.json').read_text())['stage'], 'save_attempted')
            raise RuntimeError('fixture lost response')
        adapter.commit.side_effect = fail_submit
        with self.assertRaisesRegex(RuntimeError, 'lost response'):
            with ProductRun(self.config, self.root, 'sku'):
                sku.execute(plan, adapter, self.root, 'commit')
        state = json.loads(state_file(self.root, self.config).read_text())
        self.assertEqual(state['pending']['name'], 'submit_added_skus')
        self.assertEqual(json.loads((self.root / 'sku-checkpoint.json').read_text())['stage'], 'save_attempted')
        adapter.confirm.assert_not_called()

    def test_filled_form_is_verified_without_filling_again(self):
        plan = dict(product_id='product-one', shop_name='fixture-shop', dependencies=[],
                    ready=[{'record_id': 'new', 'delivery_status': 'ready'}])
        atomic_json(self.root / 'sku-checkpoint.json', {'stage': 'filled',
                    'fingerprint': hashlib.sha256(canonical(plan).encode()).hexdigest(),
                    'expected_new': [{'record_id': 'new'}]})
        adapter = Mock(); adapter.snapshot.return_value = {'existing_skus': []}
        adapter.read_form.return_value = {'saved': False}
        result = sku.execute(plan, adapter, self.root, 'fill')
        self.assertEqual(result['stage'], 'filled')
        adapter.fill.assert_not_called(); adapter.commit.assert_not_called()
        adapter.preserve_baseline.assert_called_once()

    def test_cached_baseline_never_navigates_retained_form(self):
        page = Mock()
        adapter = sku.ProductBrowser(object(), page, self.config, self.root)
        adapter.baseline = {'existing_skus': []}
        self.assertIs(adapter.snapshot(), adapter.baseline)
        page.goto.assert_not_called()
        page.expect_response.assert_not_called()

    def recover_fixture(self, stage, server_has_new):
        run = self.root / 'promotion-integration/browser/recovery'
        run.mkdir(parents=True)
        config_path = self.root / 'config.json'; atomic_json(config_path, self.config)
        data = render(); data['product']['productDetail']['item'].update(
            sellerId='fixture-seller', freeReturn=2, expectedPurchaseTime=0)
        baseline = {'product_id': 'product-one', 'freeReturn': 2, 'expectedPurchaseTime': 0,
                    'existing_skus': sku.platform_from_render(data, 'product-one')}
        new = deepcopy(data['product']['productDetail']['skuList'][0])
        new.update(skuId='new-sku', skuVariantInfos=[{'variantValue': '新规格'}],
                   specImage={'path': 'image/new'})
        new['baseStockInfos'] = [{'stock': 1000}]
        if server_has_new:
            data['product']['productDetail']['skuList'].append(new)
        plan = dict(product_id='product-one', shop_name='fixture-shop',
                    ready=[{'record_id': 'new-record'}], dependencies=[])
        expected = dict(record_id='new-record', name='新规格', image_id='/image/new',
                        price='1.99', inventory='1000', link='https://example.test/one',
                        note='说明', enabled=True)
        checkpoint = {'stage': stage, 'saved': False,
                      'fingerprint': hashlib.sha256(canonical(plan).encode()).hexdigest(),
                      'expected_new': [expected] if stage == 'save_attempted' else []}
        for filename, value in [('server-baseline.json', baseline), ('new-sku-plan.json', plan),
                                ('sku-checkpoint.json', checkpoint), ('sku-request.json',
                                 {key: self.config[key] for key in ('product_id', 'shop_name', 'window_id')})]:
            atomic_json(run / filename, value)
        pending = {'kind': 'write', 'name': 'submit_added_skus', 'run_id': 'prior-run',
                   'product_record': 'product-record'}
        atomic_json(state_file(self.root, self.config), {'version': 1, 'last_steps': {},
                    'products': [], 'pending': pending, 'safety_stop': 'task-needs-review'})
        page = Mock(); response = types.SimpleNamespace(value=Mock())
        page.evaluate.return_value = 'ready'
        response.value.json.return_value = {'success': True, 'data': data}
        page.expect_response.return_value = contextlib.nullcontext(response)
        forbidden = Mock(side_effect=AssertionError('只读恢复触发写入或新资料准备'))
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(uploader, 'ROOT', self.root))
            stack.enter_context(patch.object(ui, 'connect', return_value=types.SimpleNamespace(contexts=[object()])))
            stack.enter_context(patch('playwright.sync_api.sync_playwright', return_value=contextlib.nullcontext(object())))
            manager = stack.enter_context(patch.object(sku, 'managed_page', return_value=contextlib.nullcontext(page)))
            stack.enter_context(patch.object(sku.ProductBrowser, 'guard_scope'))
            stack.enter_context(patch.object(sku.ProductBrowser, 'fill', forbidden))
            stack.enter_context(patch.object(sku.ProductBrowser, 'commit', forbidden))
            stack.enter_context(patch.object(uploader, 'record_set', forbidden))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            with ProductRun(self.config, self.root, 'sku', recovery=True):
                result = sku.main(['--config', str(config_path), '--mode', 'recover', '--run', str(run)])
        forbidden.assert_not_called()
        self.assertTrue(manager.call_args.kwargs['readonly'])
        self.assertEqual(page.goto.call_count, 1)
        self.assertEqual(json.loads((run / 'server-baseline.json').read_text()), baseline)
        self.assertEqual(json.loads(state_file(self.root, self.config).read_text())['pending'], pending)
        return result, run, checkpoint

    def test_filled_commit_without_refresh_never_appends_again(self):
        plan=dict(product_id='product-one',shop_name='fixture-shop',dependencies=[],ready=[{'record_id':'new','delivery_status':'ready'}])
        atomic_json(self.root/'sku-checkpoint.json',{'stage':'filled','fingerprint':hashlib.sha256(canonical(plan).encode()).hexdigest(),'expected_new':[{'record_id':'new'}]})
        adapter=Mock();adapter.verify_sources.return_value=False;adapter.snapshot.return_value={'existing_skus':[]};adapter.read_form.return_value={'saved':False};adapter.confirm.return_value=[{'platform_sku_id':'new'}]
        with ProductRun(self.config,self.root,'sku'):
            result=sku.execute(plan,adapter,self.root,'commit')
        adapter.fill.assert_not_called();self.assertEqual(result['stage'],'verified')

    def test_commit_verifies_fresh_sources_before_final_fill(self):
        plan=dict(product_id='product-one',shop_name='fixture-shop',dependencies=[],ready=[{'record_id':'new','delivery_status':'ready'}])
        adapter=Mock();adapter.snapshot.return_value={'existing_skus':[]};adapter.read_form.return_value={'saved':False};adapter.confirm.return_value=[{'platform_sku_id':'new'}]
        with ProductRun(self.config,self.root,'sku'):
            result=sku.execute(plan,adapter,self.root,'commit')
        names=[call[0] for call in adapter.mock_calls]
        self.assertLess(names.index('verify_sources'),names.index('fill'))
        self.assertLess(names.index('fill'),names.index('commit'))
        self.assertEqual(result['stage'],'verified')

    def test_recover_successful_unknown_save_without_baseline_rejection(self):
        result, run, _ = self.recover_fixture('save_attempted', True)
        self.assertEqual(result['stage'], 'verified')
        self.assertTrue(result['saved'])
        self.assertEqual(result['mapping'][0]['platform_sku_id'], 'new-sku')

    def test_recover_partial_fill_does_not_discard_or_rewrite_checkpoint(self):
        result, run, checkpoint = self.recover_fixture('filling', False)
        self.assertEqual(result['stage'], 'unsubmitted')
        self.assertEqual(json.loads((run / 'sku-checkpoint.json').read_text()), checkpoint)

    def test_recover_unknown_not_saved_stops_instead_of_submitting(self):
        with self.assertRaisesRegex(RuntimeError, '无法唯一核对'):
            self.recover_fixture('save_attempted', False)

    def test_recover_partial_fill_rejects_changed_server(self):
        with self.assertRaisesRegex(RuntimeError, '服务端已变化'):
            self.recover_fixture('filling', True)


class SameEditorUploadTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='material-editor-regression-'))
        self.config = {'shop_name': 'fixture-shop', 'product_id': 'product-one'}
        self.item = {'name': 'fixture.jpg', 'sha256': 'fixture-sha', 'key': 'fixture-key', 'kind': 'sku'}
        self.cache = {'_scope': 'fixture-scope'}
        self.browser = Mock()
        self.page = Mock()
        self.box = Mock()
        self.box.evaluate.return_value = True
        self.browser.contexts = [Mock(pages=[self.page])]
        self.page.url = 'https://ark.xiaohongshu.com/app-item/good/edit/product-one'

    def run_upload(self, *, preview_values=None, upload_error=None):
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(ui, 'editor_page', return_value=self.page))
            stack.enter_context(patch.object(ui, 'expect'))
            stack.enter_context(patch.object(ui, 'operation', side_effect=lambda *a, **k: contextlib.nullcontext()))
            stack.enter_context(patch.object(ui, 'image_field', return_value=Mock()))
            stack.enter_context(patch.object(ui, 'previews', side_effect=preview_values or [[], ['/arkgoods/old'], ['/arkgoods/old'], ['/arkgoods/old'], ['/arkgoods/new'], ['/arkgoods/old'], ['/arkgoods/new']]))
            stack.enter_context(patch.object(ui, 'material_file_identity', return_value=('fixture-sha', 10, 10)))
            stack.enter_context(patch.object(ui, 'persist_material_cache'))
            self.close = stack.enter_context(patch.object(ui, 'close_upload_drawers'))
            self.upload = stack.enter_context(patch.object(ui, '_upload_missing', side_effect=upload_error))
            def resolve(*args, **kwargs):
                self.cache[self.item['name']] = {'image_id': '/arkgoods/new'}
            self.resolve = stack.enter_context(patch.object(ui, '_select_material_batch', side_effect=resolve))
            ui.upload_materials(self.browser, self.config, [self.item], self.cache, self.root, target_box=self.box)

    def test_upload_stays_in_editor_and_only_resolves_resources(self):
        self.run_upload()
        self.upload.assert_called_once_with(self.page, self.config, [self.item], self.cache, self.root, local_drawer=True)
        self.browser.contexts[0].new_page.assert_not_called()
        self.page.goto.assert_not_called()
        self.resolve.assert_called_once()
        self.assertTrue(self.resolve.call_args.kwargs['resolve_only'])
        self.assertEqual(self.close.call_count, 2)

    def test_unintended_main_image_change_stops_before_resource_selection(self):
        with self.assertRaisesRegex(RuntimeError, '主图'):
            self.run_upload(preview_values=[[], ['/arkgoods/old'], ['/arkgoods/accidental']])
        self.upload.assert_called_once()
        self.resolve.assert_not_called()

    def test_upload_failure_keeps_drawer_and_receipt_for_recovery(self):
        with self.assertRaisesRegex(RuntimeError, 'fixture upload unknown'):
            self.run_upload(upload_error=RuntimeError('fixture upload unknown'))
        self.assertEqual(self.close.call_count, 1)
        self.resolve.assert_not_called()

    def test_missing_or_ambiguous_editor_stops_before_upload(self):
        for pages in ([], [self.page, self.page]):
            with self.subTest(page_count=len(pages)):
                self.browser.contexts[0].pages = pages
                self.page.is_closed.return_value = False
                with patch.object(ui, 'material_file_identity', return_value=('fixture-sha', 10, 10)), patch.object(ui, '_upload_missing') as upload:
                    with self.assertRaisesRegex(RuntimeError, '编辑页|指定草稿'):
                        ui.upload_materials(self.browser, self.config, [self.item], self.cache, self.root, target_box=self.box)
                    upload.assert_not_called()

    def test_uploaded_but_unresolved_receipt_never_uploads_again(self):
        self.cache[self.item['name']] = {'sha256': self.item['sha256'], 'upload_state': 'uploaded',
                                       'platform_name': self.item['name']}
        with patch.object(ui, 'material_file_identity', return_value=('fixture-sha', 10, 10)), patch.object(ui, '_upload_missing') as upload:
            with self.assertRaisesRegex(RuntimeError, '禁止再次上传'):
                ui.upload_materials(self.browser, self.config, [self.item], self.cache, self.root, target_box=self.box)
            upload.assert_not_called()


class DynamicFormBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import shutil
        chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        if not Path(chrome).is_file():
            chrome = shutil.which('google-chrome') or shutil.which('chromium')
        if not chrome:
            raise unittest.SkipTest('真实控件回归缺少本机Chrome，此项未验证')
        cls.playwright = playwright.sync_api.sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(executable_path=chrome, headless=True,
                                                    args=['--disable-background-networking'])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close(); cls.playwright.stop()

    def setUp(self):
        self.page = self.browser.new_page()
        self.page.route('**/*', lambda route: route.abort())
        self.addCleanup(self.page.close)

    def test_focused_field_change_does_not_fill_another_spec(self):
        self.page.set_content('''<input id="spec" placeholder="请输入规格值">
            <textarea placeholder="发货链接" onfocus="document.getElementById('spec').focus()"></textarea>
            <script>window.model='';document.querySelector('textarea').addEventListener('input',e=>window.model=e.target.value);</script>''')
        target = self.page.get_by_placeholder('发货链接', exact=True)
        ui.fill_if_changed(target, 'https://example.test/fixture')
        self.assertEqual(target.input_value(), 'https://example.test/fixture')
        self.assertEqual(self.page.locator('#spec').input_value(), '')
        self.assertEqual(self.page.evaluate('window.model'), 'https://example.test/fixture')

    def test_disabled_field_is_not_written(self):
        self.page.set_content('<input placeholder="fixture" disabled value="original">')
        with self.assertRaises(playwright.sync_api.Error):
            ui.fill_if_changed(self.page.get_by_placeholder('fixture'), 'replacement')
        self.assertEqual(self.page.locator('input').input_value(), 'original')

    def test_new_name_never_overwrites_a_now_nonempty_input(self):
        self.page.set_content('<input placeholder="请输入规格值" value="原有规格">')
        with self.assertRaisesRegex(RuntimeError, '目标输入已变化'):
            ui.fill_if_changed(self.page.get_by_placeholder('请输入规格值'), '新规格', expected_before='')
        self.assertEqual(self.page.locator('input').input_value(), '原有规格')

    def test_spec_image_switch_opens_before_any_new_name(self):
        self.page.set_content('''<div><div class="d-switch" onclick="this.querySelector('input').checked=true;window.events.push('switch')"><input type="checkbox"></div><span>添加规格图</span></div>
            <input placeholder="请输入规格值" oninput="window.events.push('name')">
            <script>window.events=[];</script>''')
        adapter = sku.ProductBrowser(object(), self.page, {'product_record': 'fixture'}, Path(tempfile.mkdtemp(prefix='sku-image-switch-')))
        adapter.guard_scope = Mock(); adapter.seller_id = 'fixture-seller'
        adapter.baseline = {'existing_skus': []}
        with patch.object(ui, 'load_material_cache', return_value={}), patch.object(ui, 'sku_row', side_effect=RuntimeError('fixture stops before fields')):
            with self.assertRaisesRegex(RuntimeError, 'fixture stops'):
                adapter.fill({'ready': [{'record_id': 'new', 'name': '新规格'}]})
        self.assertTrue(self.page.locator('.d-switch input').is_checked())
        self.assertEqual(self.page.evaluate('window.events'), ['switch', 'name'])


    def test_no_images_closes_switch_and_fills_without_material_calls(self):
        self.page.set_content("""<div><div class="d-switch" onclick="this.querySelector('input').checked=false"><input type="checkbox" checked></div><span>添加规格图</span></div>
            <input placeholder="请输入规格值"><section><span class="d-switch-simulator"><input type="checkbox" checked></span><input placeholder="请输入"><input placeholder="请输入"><textarea placeholder="发货链接"></textarea><textarea placeholder="发货说明"></textarea></section>""")
        row=self.page.locator('section')
        self.page.locator('textarea').nth(0).evaluate('(e,p)=>e.placeholder=p',ui.LINK.pattern)
        self.page.locator('textarea').nth(1).evaluate('(e,p)=>e.placeholder=p',ui.NOTE.pattern)
        adapter=sku.ProductBrowser(object(),self.page,{'product_record':'fixture'},Path(tempfile.mkdtemp(prefix='sku-no-images-')))
        adapter.guard_scope=Mock();adapter.baseline={'existing_skus':[],'freeReturn':2}
        plan={'spec_images':False,'ready':[{'record_id':'new','name':'新规格','price':'19.90','inventory':'1000','link':'https://example.test/new','note':'提取说明'}]}
        with contextlib.ExitStack() as stack:
            callbacks=[stack.enter_context(patch.object(ui,name,side_effect=AssertionError('无图模式不能调用素材链'))) for name in
                       ('load_material_cache','persist_material_cache','manifest','probe_materials','upload_materials','sync_images')]
            stack.enter_context(patch.object(ui,'sku_row',return_value=row))
            stack.enter_context(patch.object(ui,'sku_box',return_value=row))
            stack.enter_context(patch.object(ui,'previews',return_value=[]))
            stack.enter_context(patch.object(ui,'reset_row_search'))
            adapter.fill(plan)
            self.assertFalse(self.page.locator('.d-switch input').is_checked())
            self.assertEqual(adapter.expected_new[0]['image_id'],'')
            self.assertEqual(adapter.read_form(plan)['new_skus'][0]['image_ids'],[])
            for callback in callbacks:callback.assert_not_called()
            self.page.locator('.d-switch input').evaluate('e=>e.checked=true')
            with self.assertRaises(AssertionError):adapter.assert_images_disabled()

    def test_native_enable_switch_reads_and_enables_exact_target(self):
        self.page.set_content("""<table><tbody><tr><td class="operation"><span class="d-switch-simulator" onclick="this.querySelector('input').checked=true"><input type="checkbox"></span></td></tr></tbody></table>""")
        row=self.page.locator('tr')
        self.assertFalse(sku.sku_enabled(row))
        self.assertTrue(sku.sku_enabled(row, enable=True))
        self.assertTrue(sku.sku_enabled(row))

    def test_enable_control_missing_or_ambiguous_stops(self):
        for html in ('<div></div>', '<div><span class="d-switch-simulator"><input type="checkbox"><input type="checkbox"></span></div>'):
            self.page.set_content(html)
            with self.assertRaisesRegex(RuntimeError,'启用'):sku.sku_enabled(self.page.locator('div'))

    def test_legacy_enable_button_retains_state(self):
        self.page.set_content('<div><button class="sku-enabled-btn" onclick="this.innerText=String.fromCharCode(19981,21551,29992)">启用</button></div>')
        row=self.page.locator('div')
        self.assertFalse(sku.sku_enabled(row));self.assertTrue(sku.sku_enabled(row,enable=True))

    def test_numeric_blur_waits_for_queued_model_update(self):
        self.page.set_content('''<div class="d-input-number"><input></div>
            <script>
            window.model = undefined;
            const input = document.querySelector('input');
            input.addEventListener('input', event => {
                const value = event.target.value;
                queueMicrotask(() => { window.model = value; });
            });
            input.addEventListener('blur', event => {
                event.target.value = window.model ?? '';
            });
            </script>''')
        ui.fill_if_changed(self.page.locator('input'), '19.90')
        self.assertEqual(self.page.locator('input').input_value(), '19.90')
        self.assertEqual(self.page.evaluate('window.model'), '19.90')

    def test_numeric_control_accepts_equivalent_decimal_format(self):
        self.page.set_content('<div class="d-input-number"><input onchange="this.value=String(Number(this.value))"></div>')
        field = self.page.locator('input')
        self.assertTrue(ui.fill_if_changed(field, '19.90'))
        self.assertEqual(field.input_value(), '19.9')
        self.assertFalse(ui.fill_if_changed(field, '19.90'))

    def test_numeric_control_rejects_changed_value_and_integer_rounding(self):
        for expected, actual in (('19.90', '19.8'), ('9007199254740993', '9007199254740992')):
            with self.subTest(expected=expected):
                self.page.set_content('<div class="d-input-number"><input></div>')
                self.page.locator('input').evaluate('(e,v)=>e.onchange=()=>e.value=v', actual)
                with self.assertRaisesRegex(RuntimeError, '未按预期保留'):
                    ui.fill_if_changed(self.page.locator('input'), expected)

    def test_plain_text_does_not_accept_numeric_equivalence(self):
        self.page.set_content('<input onchange="this.value=String(Number(this.value))">')
        with self.assertRaisesRegex(RuntimeError, '未按预期保留'):
            ui.fill_if_changed(self.page.locator('input'), '001')

    def test_nonfinite_numeric_values_stop_before_input_events(self):
        for value in ('NaN', 'Infinity', '-Infinity'):
            with self.subTest(value=value):
                self.page.set_content('<div class="d-input-number"><input oninput="window.writes=(window.writes||0)+1"></div>')
                self.page.locator('input').evaluate('(e,v)=>e.value=v', value)
                with self.assertRaisesRegex(ValueError, '有限值'):
                    ui.fill_if_changed(self.page.locator('input'), value)
                self.assertEqual(self.page.evaluate('window.writes||0'), 0)


    def test_native_upload_drawer_assigns_only_target_sku_and_cancel_keeps_image(self):
        from PIL import Image
        evidence = Path(tempfile.mkdtemp(prefix='native-upload-drawer-'))
        source = evidence / 'source.jpg'
        Image.new('RGB', (12, 8), (10, 20, 30)).save(source)
        item = {'path': str(source), 'name': 'fixture.jpg', 'kind': 'sku', 'key': 'sku:fixture',
                'sha256': hashlib.sha256(source.read_bytes()).hexdigest()}
        payload = {'success': True, 'data': {'total': 1, 'directoryManageables': [
            {'name': 'fixture', 'sellerId': 'fixture-seller', 'additionalData':
             {'extension': '.jpg', 'width': 12, 'height': 8, 'link': 'https://ci.xhscdn.com/arkgoods/new'}}]}}
        self.page.route('**/search_directory_manageable', lambda route: route.fulfill(
            content_type='application/json', headers={'Access-Control-Allow-Origin': '*'}, body=json.dumps(payload)))
        self.page.set_content('''<div>fixture-shop</div>
            <div id="main"><div class="upload-image"><img data-src="/arkgoods/original"></div></div>
            <div id="anchor-cell-variantValue-fixture-value"><button class="upload-anchor"
                onclick="document.querySelector('.material-space-drawer').style.display='block'">选择规格图</button></div>
            <div class="material-space-drawer" style="display:none">
                <button onclick="document.querySelector('.material-upload-drawer').style.display='block'">上传本地图片</button>
                <input placeholder="输入关键词"><button id="search">搜索</button><div id="cards"></div>
                <button onclick="this.parentElement.style.display='none'">取消</button>
                <div class="selected-banner">已选择 0 / 1 项</div>
                <button onclick="window.confirmed=true;document.querySelector('#anchor-cell-variantValue-fixture-value .upload-image img').setAttribute('data-src','/arkgoods/new');this.parentElement.style.display='none'">确认</button>
            </div>
            <div id="image-actions" style="display:none">
                <div class="trigger-opera__item" onclick="document.querySelector('.material-space-drawer').style.display='block';this.parentElement.style.display='none'"><span>替换</span></div>
                <div class="trigger-opera__item" onclick="document.querySelector('#anchor-cell-variantValue-fixture-value .upload-image').remove();document.querySelector('.upload-anchor').style.display='block';this.parentElement.style.display='none'"><span>删除</span></div>
            </div>
            <div class="material-upload-drawer" style="display:none"><h3>本地上传</h3>
                <input type="file" multiple accept=".jpg,.jpeg,.png">
                <div class="d-checkbox" onclick="const i=this.querySelector('input');i.checked=!i.checked">
                    <input type="checkbox" checked style="display:none"><span>勾选开启图片自动压缩</span></div>
                <div id="upload-status"></div><table><tbody></tbody></table>
                <button onclick="this.parentElement.style.display='none'">取消</button>
                <button onclick="window.confirmed=true">确认</button>
            </div>
            <script>
            window.confirmed=false;window.showActions=()=>document.getElementById("image-actions").style.display="block";
            document.querySelector('input[type=file]').onchange=e=>{
                if(document.querySelector('input[type=checkbox]').checked)throw Error('compression enabled before transfer');
                const file=e.target.files[0];
                document.getElementById('upload-status').textContent='本次共成功上传 1 个文件，0 个文件上传失败';
                document.querySelector('tbody').innerHTML='<tr><td>'+file.name+'</td><td>上传成功</td></tr>';
                document.getElementById('anchor-cell-variantValue-fixture-value').insertAdjacentHTML('beforeend',
                    '<div class="upload-image" style="width:32px;height:32px" onmouseenter="showActions()"><img data-src="/arkgoods/temporary-upload"></div>');
                document.querySelector('.upload-anchor').style.display='none';
            };
            document.getElementById('search').onclick=async()=>{
                await fetch('https://ark.xiaohongshu.com/search_directory_manageable',{method:'POST',
                    body:JSON.stringify({filter:{keyword:document.querySelector('input[placeholder="输入关键词"]').value}})});
                document.getElementById('cards').innerHTML='<div class="material-image-card"><span>fixture.jpg</span><img data-src="https://ci.xhscdn.com/arkgoods/new"></div>';
                document.querySelector('.material-image-card').onclick=()=>{
                    const box=document.getElementById('anchor-cell-variantValue-fixture-value');
                    if(!box.querySelector('.upload-image'))box.insertAdjacentHTML('beforeend','<div class="upload-image" style="width:32px;height:32px" onmouseenter="showActions()"><img data-src="/arkgoods/new"></div>');
                    document.querySelector('.upload-anchor').style.display='none';
                    document.querySelector('.selected-banner').textContent='已选择 1 / 1 项';
                };
            };
            </script>''')
        def cancel_space(page):
            drawer = page.locator('.material-space-drawer:visible')
            if drawer.count():
                drawer.get_by_role('button', name='取消', exact=True).click()
        cache = {'_scope': {'shop_name': 'fixture-shop'}, '_seller_id': 'fixture-seller'}
        config = {'shop_name': 'fixture-shop'}
        box = self.page.locator('#anchor-cell-variantValue-fixture-value')
        with patch.object(ui, 'editor_page', return_value=self.page), \
             patch.object(ui, 'image_field', return_value=self.page.locator('#main')), \
             patch.object(ui, 'assert_page_session', create=True), patch.object(ui, 'close_upload_drawers', side_effect=cancel_space), \
             patch.object(ui, 'persist_material_cache'), \
             patch.object(ui, 'operation', side_effect=lambda *a, **k: contextlib.nullcontext()):
            ui.upload_materials(object(), config, [item], cache, evidence, target_box=box)
            self.assertFalse(ui.sync_images(self.page, box, [item], cache, evidence))
        self.assertEqual(ui.previews(self.page.locator('#main')), ['/arkgoods/original'])
        self.assertEqual(ui.previews(box), ['/arkgoods/new'])
        self.assertEqual(cache['fixture.jpg']['upload_state'], 'resolved')
        self.assertEqual(cache['fixture.jpg']['upload_receipt']['transfer']['sha256'], item['sha256'])
        self.assertTrue(self.page.evaluate('window.confirmed'))
        self.assertFalse(self.page.locator('input[type=checkbox]').is_checked())


class RecoveryEntryTests(unittest.TestCase):
    def test_recover_uses_readonly_control_even_with_writeback_flags(self):
        from test_sku_entry import SnapshotEntryTests
        helper = SnapshotEntryTests()
        _, called, runs = helper.run_entry(['--mode', 'recover', '--apply', '--writeback'], minimal=False)
        self.assertEqual(called.call_count, 1)
        self.assertTrue(runs[0]['recovery'])
        self.assertFalse(runs[0]['allow_result_writeback'])

    def test_last_mode_cannot_keep_readonly_permissions_for_commit(self):
        from test_sku_entry import SnapshotEntryTests
        helper = SnapshotEntryTests()
        _, _, runs = helper.run_entry(['--mode', 'recover', '--mode=commit'], minimal=False)
        self.assertFalse(runs[0]['recovery'])



class NoSpecImageTests(unittest.TestCase):
    def test_explicit_boolean_mode_and_legacy_default(self):
        self.assertTrue(sku.spec_images_enabled({}))
        self.assertFalse(sku.spec_images_enabled({'spec_images':False}))
        for value in ('false',0,None,[]):
            with self.assertRaises(ValueError):sku.spec_images_enabled({'spec_images':value})

    def test_only_spec_image_can_change_under_explicit_disable(self):
        original=sku.platform_from_render(render(),'product-one')[0]
        current=deepcopy(original);current['image_id']='';current['raw']['specImage']=None
        self.assertTrue(sku.existing_sku_matches(current,original,False))
        self.assertFalse(sku.existing_sku_matches(current,original,True))
        for key,value in [('platform_sku_id','other'),('price','99.00'),('stock_parts',[4,1]),('link','https://example.test/other'),('available',False)]:
            changed=deepcopy(current);changed[key]=value
            self.assertFalse(sku.existing_sku_matches(changed,original,False),key)
        for key in ('baseStockInfos','deliveryInfo','buyable','skuVariantInfos'):
            changed=deepcopy(current);changed['raw'][key]=None
            self.assertFalse(sku.existing_sku_matches(changed,original,False),key)
        current['image_id']='/still-present'
        self.assertFalse(sku.existing_sku_matches(current,original,False))

    def test_mode_change_cannot_reuse_filled_checkpoint(self):
        root=Path(tempfile.mkdtemp(prefix='sku-mode-'))
        plan={'product_id':'one','shop_name':'fixture','ready':[],'dependencies':[]}
        atomic_json(root/'sku-checkpoint.json',{'stage':'filled','fingerprint':hashlib.sha256(canonical(plan).encode()).hexdigest()})
        adapter=Mock()
        with self.assertRaisesRegex(RuntimeError,'断点与输入不符'):
            sku.execute({**plan,'spec_images':False},adapter,root,'commit')
        adapter.fill.assert_not_called();adapter.commit.assert_not_called()

    def test_no_image_mapping_keeps_new_fields_strict(self):
        current=sku.platform_from_render(render(),'product-one')[0];current['image_id']=''
        item={'record_id':'new','name':current['name'],'image_id':'','price':current['price'],'inventory':str(current['stock']),'link':current['link'],'note':current['note'],'enabled':True}
        self.assertEqual(sku.bind_platform_skus([item],[current],'product-one')[0]['platform_sku_id'],'sku-one')
        current['stock']=99
        with self.assertRaisesRegex(RuntimeError,'库存'):sku.bind_platform_skus([item],[current],'product-one')

if __name__ == '__main__': unittest.main()
