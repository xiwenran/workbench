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
        with self.assertRaisesRegex(RuntimeError, '保存结果未知'):
            sku.execute(plan, adapter, self.run, 'fill')
        adapter.fill.assert_not_called(); adapter.commit.assert_not_called()
        self.assertEqual(json.loads((self.run / 'sku-checkpoint.json').read_text())['stage'], 'save_attempted')


if __name__ == '__main__': unittest.main()
