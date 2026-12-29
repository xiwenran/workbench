"""仅合成输入、假时钟与模拟页面，不连接平台、飞书或网盘。"""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
RUNTIME = Path(__file__).resolve().parents[1] / 'runtime'
sys.path.insert(0, str(RUNTIME))
from audit_log import AuditLog, record, ACTIVE, public_event
from operation_control import ProductRun, operation, ControlStop, control_status, acknowledge_stop


class Clock:
    def __init__(self): self.value = 10000; self.waits = []
    def now(self): return self.value
    def sleep(self, seconds): self.waits.append(seconds); self.value += seconds


class ControlTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='product-controls-'))
        self.config = {'shop_name': 'fixture-shop', 'window_id': 'fixture-window', 'product_record': 'product-one'}
        self.clock = Clock()

    def run_control(self, config=None, **kw):
        return ProductRun(config or self.config, self.root, 'test', clock=self.clock.now, sleep=self.clock.sleep, **kw)

    def test_remote_step_requires_unified_entry_and_same_shop_lock(self):
        with self.assertRaisesRegex(RuntimeError, '统一入口'):
            with operation('read', 'fixture_read'): self.fail('must not execute')
        with self.run_control():
            with self.assertRaisesRegex(RuntimeError, '占用'):
                with self.run_control(): self.fail('must not enter second shop task')

    def test_request_intervals_nested_phases_and_durable_logs(self):
        with self.run_control() as run:
            for index in range(2):
                with operation('read', 'fixture_read', count=index): pass
            with operation('write', 'fixture_save'):
                with operation('read', 'fixture_verify', recovery=True): pass
            with operation('write', 'fixture_save'): pass
        self.assertEqual(self.clock.waits, [2, 2, 30])
        events = [json.loads(line) for line in run.audit.path.read_text().splitlines()]
        self.assertEqual([row['sequence'] for row in events], list(range(1, len(events) + 1)))
        self.assertEqual(sum(row['event'] == 'operation_intent' for row in events), 5)
        self.assertEqual(json.loads((run.audit.root / 'summary.json').read_text())['status'], 'complete')
        self.assertEqual(run.audit.path.stat().st_mode & 0o777, 0o600)

    def test_budget_persists_between_commands_and_cooldown_cannot_be_reset_by_retry(self):
        for i in range(3):
            with self.run_control({**self.config, 'product_record': 'product-' + str(i)}):
                with operation('read', 'fixture_read'): pass
        with self.run_control({**self.config, 'product_record': 'product-four'}):
            with self.assertRaises(ControlStop):
                with operation('read', 'fixture_read'): self.fail('budget must stop new step')
        first = control_status(self.root, self.config)['state']['blocked_until']
        self.clock.value += 1
        with self.run_control():
            with self.assertRaises(ControlStop):
                with operation('read', 'fixture_read'): self.fail('still cooling down')
        self.assertEqual(control_status(self.root, self.config)['state']['blocked_until'], first)
        self.clock.value = first
        with self.run_control():
            with operation('read', 'fixture_read'): pass

    def test_continuous_limit_stops_new_steps_but_allows_readonly_recovery(self):
        with self.run_control():
            with operation('read', 'fixture_read'):
                self.clock.value += 1201
            with self.assertRaises(ControlStop):
                with operation('upload', 'fixture_upload'): self.fail('new upload must stop')
            with operation('read', 'fixture_after_save', recovery=True): pass
            with self.assertRaises(ValueError):
                with operation('write', 'fixture_write', recovery=True): self.fail('recovery is readonly')

    def test_unknown_mutation_and_safety_stop_need_explicit_acknowledgement(self):
        with self.run_control():
            with self.assertRaises(RuntimeError):
                with operation('upload', 'fixture_upload'): raise RuntimeError('验证码')
        status = control_status(self.root, self.config)
        self.assertEqual(status['state']['pending']['kind'], 'upload')
        self.assertEqual(status['state']['safety_stop'], 'platform-review-required')
        with self.run_control():
            with self.assertRaises(ControlStop):
                with operation('write', 'fixture_write'): self.fail('unknown mutation must block')
            with operation('read', 'fixture_read', recovery=True): pass
        checkpoint = self.root / 'original-checkpoint.json'; checkpoint.write_text('{"stage":"save_attempted"}')
        with self.assertRaises(ValueError): acknowledge_stop(self.root, self.config, 'wrong', '已核对')
        current = control_status(self.root, self.config)
        acknowledge_stop(self.root, self.config, current['digest'], '已在平台核对原结果')
        self.assertNotIn('pending', control_status(self.root, self.config)['state'])
        self.assertEqual(json.loads(checkpoint.read_text())['stage'], 'save_attempted')

    def test_malformed_policy_and_control_state_are_not_treated_as_empty(self):
        for value in [0, -1, True, float('nan')]:
            with self.assertRaises(ValueError): self.run_control({**self.config, 'operation_policy': {'read_interval_seconds': value}})
        from operation_control import state_file
        target = state_file(self.root, self.config);target.parent.mkdir(parents=True)
        target.write_text('{broken')
        with self.assertRaises(ValueError):
            with self.run_control(): self.fail('bad state must stop')

    def test_policy_overrides_can_only_tighten_and_mutations_share_spacing(self):
        for key, value in [('read_interval_seconds', .01), ('write_interval_seconds', 1),
                           ('upload_interval_seconds', 1), ('cooldown_seconds', 1),
                           ('max_continuous_seconds', 1201), ('max_products_per_window', 4)]:
            with self.assertRaisesRegex(ValueError, '只能收紧'):
                self.run_control({**self.config, 'operation_policy': {key: value}})
        with self.run_control():
            with operation('upload', 'fixture_upload'): pass
            with operation('write', 'fixture_write'): pass
            with operation('upload', 'fixture_upload'): pass
        self.assertEqual(self.clock.waits, [30, 30])

    def test_run_recovery_cannot_upload_or_modify_platform_but_may_write_verified_result(self):
        with self.run_control(recovery=True):
            for kind in ('write', 'upload'):
                with self.assertRaises(ControlStop):
                    with operation(kind, 'fixture_mutation'): self.fail('resume cannot mutate platform')
            with operation('read', 'fixture_verify'): pass
            with self.assertRaises(ControlStop):
                with operation('writeback', 'lark_result_writeback'): self.fail('resume did not authorize result writeback')
        with self.run_control(recovery=True, allow_result_writeback=True):
            with operation('writeback', 'lark_result_writeback'): pass
        with self.run_control(recovery=True, allow_result_writeback=True) as run:
            run.state['safety_stop'] = 'platform-review-required';run.save()
            with self.assertRaises(ControlStop):
                with operation('writeback', 'lark_result_writeback'): self.fail('writeback cannot bypass a safety pause')

    def test_each_nested_remote_page_obeys_read_interval(self):
        with self.run_control():
            with operation('read', 'share_registry_batch'):
                with operation('read', 'lark_page_one'): pass
                with operation('read', 'lark_page_two'): pass
        self.assertEqual(self.clock.waits, [2, 2])

    def test_directory_sync_failure_blocks_mutation_before_side_effect(self):
        import operation_control
        calls = []
        def fail_pending_sync(directory):
            state = control_status_data()
            if state.get('pending'): raise OSError('fixture sync failure')
        def control_status_data():
            file = operation_control.state_file(self.root, self.config)
            return json.loads(file.read_text()) if file.exists() else {}
        with self.run_control():
            with patch.object(operation_control, 'sync_directory', side_effect=fail_pending_sync):
                with self.assertRaises(OSError):
                    with operation('write', 'fixture_write'): calls.append('side-effect')
        self.assertEqual(calls, [])
        self.assertEqual(control_status(self.root, self.config)['state']['pending']['kind'], 'write')

    def test_unified_cli_actually_installs_control_and_audit(self):
        import importlib.util
        from types import SimpleNamespace
        entry = RUNTIME.parent / 'scripts' / 'upload.py'
        spec = importlib.util.spec_from_file_location('product_cli_fixture', entry)
        cli = importlib.util.module_from_spec(spec);spec.loader.exec_module(cli)
        config = {**self.config, 'base_id': 'base', 'product_table': 'products', 'sku_table': 'skus',
                  'source_shop': 'shop', 'bit_api': 'http://127.0.0.1:54345'}
        config_path = self.root / 'config.json';config_path.write_text(json.dumps(config))
        calls = []
        def fake_main():
            with operation('upload', 'fixture_upload', count=1): calls.append('simulated')
            return {'fixture': True}
        old_directory = Path.cwd();old_argv = list(sys.argv)
        try:
            with patch.dict(sys.modules, {'optimized_uploader': SimpleNamespace(_legacy_main=fake_main)}), \
                    patch.dict(os.environ), patch.object(cli.shutil, 'which', return_value='/fixture/lark'), \
                    patch.object(cli.importlib.util, 'find_spec', return_value=object()):
                result = cli.main(['create', '--workdir', str(self.root), '--config', str(config_path)])
        finally:
            os.chdir(old_directory);sys.argv = old_argv
        self.assertEqual(result, {'fixture': True});self.assertEqual(calls, ['simulated'])
        events = [json.loads(line) for file in (self.root / 'runs' / 'audit').glob('*/events.jsonl') for line in file.read_text().splitlines()]
        self.assertTrue(any(row['event'] == 'operation_intent' and row['kind'] == 'upload' for row in events))

    def test_doctor_probes_bit_api_and_fails_when_unreachable(self):
        import importlib.util
        entry = RUNTIME.parent / 'scripts' / 'upload.py'
        spec = importlib.util.spec_from_file_location('product_cli_doctor_fixture', entry)
        cli = importlib.util.module_from_spec(spec); spec.loader.exec_module(cli)
        ok_probe = {'url': 'http://127.0.0.1:54345', 'host': '127.0.0.1', 'port': 54345, 'reachable': True, 'detail': 'ok'}
        bad_probe = {'url': 'http://127.0.0.1:54345', 'host': '127.0.0.1', 'port': 54345, 'reachable': False, 'detail': 'refused'}
        buf_ok = io.StringIO()
        with patch.object(cli, '_probe_bit_browser_port', return_value=ok_probe), \
                patch.object(cli.importlib.util, 'find_spec', return_value=object()), \
                contextlib.redirect_stdout(buf_ok):
            code_ok = cli.main(['doctor'])
        data_ok = json.loads(buf_ok.getvalue())
        self.assertEqual(code_ok, 0)
        self.assertTrue(data_ok['ok'])
        self.assertTrue(data_ok['bit_browser_probe']['reachable'])
        buf_bad = io.StringIO()
        with patch.object(cli, '_probe_bit_browser_port', return_value=bad_probe), \
                patch.object(cli.importlib.util, 'find_spec', return_value=object()), \
                contextlib.redirect_stdout(buf_bad):
            code_bad = cli.main(['doctor'])
        data_bad = json.loads(buf_bad.getvalue())
        self.assertEqual(code_bad, 1)
        self.assertFalse(data_bad['ok'])
        self.assertFalse(data_bad['bit_browser_probe']['reachable'])


class AuditTests(unittest.TestCase):
    def test_unknown_fields_dropped_and_sensitive_values_rejected(self):
        fields = public_event('fixture', {'count': 1, 'headers': {'sensitive': 'fixture'}, 'delivery_url': 'https://pan.baidu.com/s/fixture', 'extraction_code': '6666'})
        self.assertEqual(fields, {'event': 'fixture', 'count': 1})
        with self.assertRaises(ValueError): public_event('fixture', {'reason': 'https://pan.baidu.com/s/fixture'})
        with self.assertRaises(ValueError): public_event('fixture', {'count': float('inf')})
        with self.assertRaises(ValueError): public_event('fixture', {'sha256': {'arbitrary': 'raw'}})

    def test_runs_do_not_overwrite_and_each_event_is_persisted_before_return(self):
        root = Path(tempfile.mkdtemp(prefix='product-audit-'))
        a = AuditLog(root / 'runs' / 'audit', {'product_record': 'fixture'});b = AuditLog(root / 'runs' / 'audit', {'product_record': 'fixture'})
        self.assertNotEqual(a.path, b.path)
        token = ACTIVE.set(a)
        try:
            record('fixture_reused', asset_id='resource-id', sha256='a' * 64)
            self.assertIn('fixture_reused', a.path.read_text())
        finally: ACTIVE.reset(token);a.close('complete');b.close('complete')



# 已冻结的发货与基础上传回归
"""合成分享与普通上传控制测试；可将测试类汇入唯一测试文件。"""
import contextlib
import copy
import hashlib
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
import delivery_shares
import uploader


class DeliveryReuseTests(unittest.TestCase):
    def fixture(self):
        config = {'share_table': 'table-fixture', 'product_record': 'product-fixture',
                  'delivery_note_confirmed': True,
                  'delivery_note_template': '提取码：{extraction_code}'}
        identity = {'网盘账号标识': 'account-fixture', '网盘对象ID': '123456', '网盘完整路径': '/fixture/private-material'}
        rows = {'sku-one': {'商品记录ID': 'product-fixture', '发货分享记录': ['share-one'], **identity}}
        shares = {'share-one': {'分享状态': '有效', '关联商品': ['product-fixture'], '关联规格': ['sku-one'],
                  '有效天数': 0, '提取码': 'aB12', '分享链接': 'https://pan.baidu.com/s/fixture-only', **identity}}
        return config, rows, shares

    def test_batch_frozen_reuse_logs_only_identity_and_hash(self):
        config, rows, shares = self.fixture()
        events = []; calls = []; operations = []
        @contextlib.contextmanager
        def controlled(kind, name, **fields):
            operations.append((kind, name, fields)); yield
        def read_set(cfg, table, ids):
            calls.append((table, ids)); return shares
        with patch.object(delivery_shares, 'operation', controlled), patch.object(delivery_shares, 'record', lambda event, **fields: events.append({'event': event, **fields})):
            result = delivery_shares.prepare_deliveries(config, rows, read_set)
        self.assertEqual(calls, [('table-fixture', ['share-one'])])
        self.assertEqual(operations[0][:2], ('read', 'share_registry_read'))
        self.assertEqual(result['sku-one']['link'], 'https://pan.baidu.com/s/fixture-only?pwd=aB12')
        reused = next(event for event in events if event['event'] == 'delivery_share_reused')
        self.assertEqual(len(reused['link_sha256']), 64)
        text = json.dumps(events, ensure_ascii=False)
        for private in ('https://', 'aB12', '/fixture/private-material', 'account-fixture'):
            self.assertNotIn(private, text)

    def test_same_run_record_dedup_never_reuses_across_skus(self):
        config, rows, shares = self.fixture()
        rows['sku-two'] = copy.deepcopy(rows['sku-one'])
        calls = []
        def fetch(cfg, table, rid):
            calls.append(rid); return shares[rid]
        with self.assertRaisesRegex(ValueError, '规格归属冲突'):
            delivery_shares.resolve_deliveries(config, rows, fetch)
        self.assertEqual(calls, ['share-one'])

    def test_legacy_mcp_url_normalizes_and_deduplicates_against_short_url(self):
        config, rows, shares = self.fixture()
        shares['share-one']['分享链接'] = 'https://pan.baidu.com/netdisk/share?surl=ExampleABC'
        result = delivery_shares.resolve_deliveries(config, rows, lambda cfg, table, rid: shares[rid])
        self.assertEqual(result['sku-one']['link'], 'https://pan.baidu.com/s/1ExampleABC?pwd=aB12')
        rows['sku-two'] = {**rows['sku-one'], '发货分享记录': ['share-two']}
        shares['share-two'] = {**shares['share-one'], '关联规格': ['sku-two'],
                               '分享链接': 'https://pan.baidu.com/s/1ExampleABC?pwd=aB12'}
        with self.assertRaisesRegex(ValueError, '重复使用同一发货链接'):
            delivery_shares.resolve_deliveries(config, rows, lambda cfg, table, rid: shares[rid])

    def test_expiry_identity_and_private_code_still_rejected(self):
        for changes, message in (({'到期时间': 1}, '过期'), ({'网盘对象ID': 'other-object'}, '冲突'),
                                 ({'提取码': ''}, '提取码'), ({'关联商品': ['other-product']}, '归属冲突')):
            with self.subTest(changes=list(changes)):
                config, rows, shares = self.fixture()
                shares['share-one'].update(changes)
                events = []
                with patch.object(delivery_shares, 'record', lambda event, **fields: events.append((event, fields))):
                    with self.assertRaisesRegex(ValueError, message):
                        delivery_shares.resolve_deliveries(config, rows, lambda cfg, table, rid: shares[rid])
                self.assertEqual(events[-1][0], 'delivery_share_rejected')
                self.assertEqual(events[-1][1]['reason'], 'validation_failed')
                self.assertNotIn('aB12', json.dumps(events))

    def test_fresh_call_rereads_registry_instead_of_persistent_share_cache(self):
        config, rows, shares = self.fixture()
        calls = []
        def fetch(cfg, table, rid):
            calls.append(rid); return shares[rid]
        delivery_shares.resolve_deliveries(config, rows, fetch)
        shares['share-one']['分享状态'] = '已失效'
        with self.assertRaisesRegex(ValueError, '不是有效'):
            delivery_shares.resolve_deliveries(config, rows, fetch)
        self.assertEqual(calls, ['share-one', 'share-one'])

    def test_stdout_and_audit_use_identical_narrow_allowlist(self):
        captured = []
        def audit(event, **fields):
            captured.append({'event': event, **fields}); return captured[-1]
        output = io.StringIO()
        with patch.object(uploader, 'audit_record', audit), contextlib.redirect_stdout(output):
            uploader.log('fixture_event', record_id='rec-one', count=2, stage='verified',
                         title='private-title', names=['private-name'], price='12.00',
                         pending={'link': 'https://pan.baidu.com/s/private'}, reason='https://private')
        self.assertEqual(json.loads(output.getvalue()), captured[0])
        self.assertEqual(captured[0], {'event': 'fixture_event', 'record_id': 'rec-one', 'count': 2, 'stage': 'verified'})

    def test_remote_actions_failclosed_before_cli_or_browser(self):
        with patch.object(uploader.shutil, 'which', side_effect=AssertionError('must not inspect executable')):
            with self.assertRaisesRegex(RuntimeError, '统一入口'):
                uploader.lark(['base', '+record-get'])
        with self.assertRaisesRegex(RuntimeError, '统一入口'):
            uploader.bit_json({}, '/browser/ports')
        with self.assertRaisesRegex(RuntimeError, '统一入口'):
            uploader.ensure_specs(None, {})

    def test_regular_image_reuse_skips_upload_and_miss_is_upload_controlled(self):
        image = b'synthetic-image-bytes'
        signature = hashlib.sha256(hashlib.sha256(image).hexdigest().encode()).hexdigest()
        operations = []
        @contextlib.contextmanager
        def controlled(kind, name, **fields):
            operations.append((kind, name, fields)); yield
        state = {'main': {'signature': signature, 'images': ['/fixture-image']}}
        with patch.object(uploader, 'preview_ids', return_value=['/fixture-image']), patch.object(Path, 'read_bytes', return_value=image), patch.object(uploader, '_upload_into') as upload, patch.object(uploader, 'operation', controlled), patch.object(uploader, 'log'):
            uploader.upload_into(None, None, ['fixture-only.png'], state, 'main')
            upload.assert_not_called()
            self.assertEqual(operations, [])
            uploader.upload_into(None, None, ['fixture-only.png'], {}, 'main')
            upload.assert_called_once()
        self.assertEqual(operations, [('upload', 'image_upload', {'count': 1, 'sha256': signature})])

    def test_local_form_and_modal_steps_do_not_consume_write_budget(self):
        class EmptyMasks:
            def count(self): return 0
        class Page:
            def locator(self, selector): return EmptyMasks()
        token = uploader.ACTIVE_CONTROL.set(object())
        try:
            with patch.object(uploader, 'operation', side_effect=AssertionError('local must not gate')), patch.object(uploader, 'log') as log:
                uploader.settle_upload_modal(Page())
            self.assertEqual([call.args[0] for call in log.call_args_list], ['local_step_started', 'local_step_complete'])
            self.assertEqual(log.call_args_list[-1].kwargs['stage'], 'upload_notification_close')
        finally:
            uploader.ACTIVE_CONTROL.reset(token)

    def test_only_exact_processing_result_upsert_is_writeback(self):
        cases = [
            (['--json', json.dumps({'处理结果': 'synthetic-verified-result'})], 'writeback'),
            (['--json', json.dumps({'处理结果': 'result', '促销价': 1})], 'write'),
            (['--json', json.dumps({'执行状态': '完成'})], 'write'),
            (['--json', '{}'], 'write'),
            (['--json', '[]'], 'write'),
            (['--json', 'null'], 'write'),
            (['--json', '{broken'], 'write'),
            (['--json'], 'write'),
            ([], 'write'),
            (['--json', '{"处理结果":"one"}', '--json', '{"促销价":1}'], 'write'),
        ]
        operations = []
        @contextlib.contextmanager
        def controlled(kind, name, **fields):
            operations.append((kind, name)); yield
        with patch.object(uploader, 'operation', controlled), patch.object(uploader, '_lark', return_value={'fixture': True}) as request:
            for flags, expected in cases:
                with self.subTest(flags=flags):
                    uploader.lark(['base', '+record-upsert', '--record-id', 'fixture-record', *flags])
                    self.assertEqual(operations[-1], (expected, 'lark_request'))
            uploader.lark(['api', 'POST', '/fixture', '--json', '{"处理结果":"result"}'])
            self.assertEqual(operations[-1], ('write', 'lark_request'))
        self.assertEqual(request.call_count, len(cases) + 1)

    def test_default_delivery_note_requires_real_explicit_confirmation(self):
        config, rows, shares = self.fixture()
        config.pop('delivery_note_template')
        @contextlib.contextmanager
        def controlled(*args, **kwargs): yield
        with patch.object(delivery_shares, 'operation', controlled):
            for missing in (None, False, 'true', 1):
                with self.subTest(confirmation=missing):
                    candidate = dict(config)
                    if missing is None:
                        candidate.pop('delivery_note_confirmed')
                    else:
                        candidate['delivery_note_confirmed'] = missing
                    with self.assertRaisesRegex(ValueError, '尚未由用户确认'):
                        delivery_shares.prepare_deliveries(candidate, rows, lambda *args: shares)
            result = delivery_shares.prepare_deliveries(config, rows, lambda *args: shares)
        self.assertEqual(result['sku-one']['note'], delivery_shares.DEFAULT_NOTE_TEMPLATE.format(extraction_code='aB12'))
        self.assertNotIn('delivery_note_template', config)




# 已冻结的素材、回读与真实受控调用回归
"""Isolated, network-free tests; root can merge this snippet into its shared suite."""
import ast
from contextlib import contextmanager
from copy import deepcopy
import hashlib
import json
import io
import os
from pathlib import Path
import re
import tempfile
import time
import sys
import stat
import uuid
from types import SimpleNamespace
import unittest
import urllib.parse
import urllib.request
from unittest.mock import patch, MagicMock
from PIL import Image

ASSET_RUNTIME = RUNTIME

def asset_functions(file, names, namespace=None):
    tree = ast.parse((ASSET_RUNTIME / file).read_text(encoding='utf-8'))
    selected = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names]
    if {node.name for node in selected} != set(names):
        raise AssertionError('missing requested source functions')
    result = dict(hashlib=hashlib, json=json, Path=Path, re=re, time=time, deepcopy=deepcopy, io=io, os=os, stat=stat, uuid=uuid)
    result.update(namespace or {})
    # Source uses urllib.parse; no network modules are loaded or invoked.
    import urllib
    result['urllib'] = urllib
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(ASSET_RUNTIME / file), 'exec'), result)
    return result

class AssetReuseControlTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='product-assets-offline-'))
        self.first = self.root / 'old.png'; Image.new('RGB', (12, 8), (31, 62, 93)).save(self.first)
        self.second = self.root / 'renamed.png'; self.second.write_bytes(self.first.read_bytes())
        self.digest = hashlib.sha256(self.first.read_bytes()).hexdigest()
        historical=self.root/'historical-transfer.png';historical.write_bytes(self.first.read_bytes());historical.chmod(0o400)
        info=historical.stat()
        self.transfer={'sha256':self.digest,'width':12,'height':8,'bytes':info.st_size,'dev':info.st_dev,'ino':info.st_ino}
        self.item = {'name':'current_main_0.png','key':'main:0','kind':'main','path':str(self.second),'sha256':self.digest}
        self.cache = {'_seller_id':'seller-fixture', 'old_main_0.png': self.entry()}
        self.events=[]; self.audit=[]; self.block_write=False; self.block_read=False; self.block_upload=False; self.pending=False
        @contextmanager
        def operation(kind,name,recovery=False,**fields):
            self.events.append((kind,name,recovery))
            if kind=='write' and self.block_write or kind=='upload' and self.block_upload or kind=='read' and self.block_read and not recovery:
                raise RuntimeError('fixture budget reached')
            if kind in ('write','upload'):self.pending=True
            try:yield
            except BaseException:raise
            else:
                if kind in ('write','upload'):self.pending=False
        self.gate=operation
        names=['MaterialNotFound','material_file_identity','material_candidate','cached_material','verified_material',
               'image_id','platform_name_pattern','_select_material_batch','distinct_resource_batches','spec_bindings',
               'invalidate_persisted_product','read_persisted_product','guarded_editor','parsed_product',
               'trusted_upload_receipt','trusted_resource_evidence','fetch_resource_fingerprint','stage_material_file','transfer_fingerprint','observe_product_reads']
        self.ui=asset_functions('optimized_uploader.py',names,{'operation':operation,'audit_record':lambda event,**fields:self.audit.append((event,fields)),
              'assert_page_session':lambda page:None,
              'close_upload_drawers':lambda p:None,'write_json':lambda *a:None,'log':lambda *a,**k:None})
    def entry(self,resource='/arkgoods/fixture-one'):
        # Historical completion fixture binds an actual independent byte snapshot.
        return {'sha256':self.digest,'key':'main:old','image_id':resource,'seller_id':'seller-fixture',
                'width':12,'height':8,'platform_name':'old_main_0.png','upload_state':'resolved',
                'upload_receipt':{'schema_version':1,'result':'completed','batch_id':'f'*32,'seller_id':'seller-fixture',
                                  'platform_name':'old_main_0.png','transfer':dict(self.transfer)}}
    def test_renamed_same_bytes_and_size_reuses_prior_resource(self):
        result=self.ui['cached_material'](self.item,self.cache)
        self.assertEqual(result['image_id'],'/arkgoods/fixture-one')
        self.assertEqual(result['platform_name'],'old_main_0.png')
        self.assertNotIn(self.item['name'],self.cache)
    def test_unresolved_or_conflicting_history_never_becomes_miss(self):
        for state in ('started','uploaded'):
            cache={'_seller_id':'seller-fixture','prior.png':{'sha256':self.digest,'upload_state':state}}
            with self.assertRaisesRegex(RuntimeError,'尚未解析'):
                self.ui['cached_material'](self.item,cache)
            self.assertEqual(self.ui['material_candidate'](self.item,cache,True)['platform_name'],'prior.png')
        for broken in ({'image_id':'/arkgoods/other'}, {'seller_id':'another-seller'}, {'width':13}):
            cache={**self.cache,'second-alias.png':{**self.entry(),**broken}}
            with self.assertRaises(RuntimeError): self.ui['cached_material'](self.item,cache)
        self.second.write_bytes(b'changed-local-data')
        with self.assertRaisesRegex(RuntimeError,'SHA变化'):self.ui['cached_material'](self.item,self.cache)
    def test_scope_never_crosses_shop_or_window(self):
        functions=asset_functions('optimized_uploader.py',['material_scope','load_material_cache'],{'ROOT':self.root})
        a={'shop_name':'fixture-shop','window_id':'window-one','seller_id':'seller-fixture'}
        b={**a,'window_id':'window-two'}; c={**a,'shop_name':'another-shop'}
        (self.root/'runs').mkdir();(self.root/'runs/material-index.json').write_text(json.dumps({functions['material_scope'](a):self.cache}))
        self.assertIsNotNone(self.ui['cached_material'](self.item,functions['load_material_cache'](a)))
        for config in (b,c):self.assertIsNone(self.ui['cached_material'](self.item,functions['load_material_cache'](config)))
    def test_real_search_uses_old_platform_name_even_for_resolved_cache(self):
        owner=self
        payload={'success':True,'data':{'total':1,'directoryManageables':[{'name':'old_main_0','sellerId':'seller-fixture','additionalData':{'extension':'.png','width':12,'height':8,'link':'https://fixture.invalid/arkgoods/fixture-one'}}]}}
        class Locator:
            def __init__(self,page,role='generic'):self.page=page;self.role=role
            def evaluate(self,expression):return False
            def locator(self,selector):return Locator(self.page,'card' if selector=='.material-image-card' else 'image' if selector=='img' else 'generic')
            def filter(self,**kw):return self
            def count(self):return 1
            def get_by_placeholder(self,*a,**kw):return self
            def fill(self,value):self.page.keyword=value
            def get_by_role(self,*a,**kw):return Locator(self.page,kw.get('name','generic'))
            def click(self):
                if self.role=='搜索':self.page.searches+=1
                if self.role=='card':self.page.card_clicks+=1
            def get_attribute(self,key):return 'https://fixture.invalid/arkgoods/fixture-one' if key=='data-src' else None
        class Assertion:
            def to_be_visible(self,**kw):pass
            def not_to_be_visible(self,**kw):pass
            def to_have_count(self,*a,**kw):pass
            def to_contain_text(self,*a,**kw):pass
        class ResponseContext:
            def __init__(self,page,predicate):
                response=SimpleNamespace(url='https://fixture.invalid/search_directory_manageable',request=SimpleNamespace(post_data=json.dumps({'filter':{'keyword':page.keyword}})))
                owner.assertTrue(predicate(response));self.value=SimpleNamespace(json=lambda:deepcopy(payload))
            def __enter__(self):return self
            def __exit__(self,*a):pass
        page=SimpleNamespace(keyword='',searches=0,card_clicks=0)
        page.locator=lambda selector:Locator(page)
        page.get_by_text=lambda pattern:pattern
        page.expect_response=lambda predicate,**kw:ResponseContext(page,predicate)
        self.ui['expect']=lambda locator:Assertion()
        result=self.ui['_select_material_batch'](page,Locator(page),[self.item],self.cache,self.root,resolve_only=True)
        self.assertEqual(page.keyword,'old_main_0');self.assertEqual(page.searches,1);self.assertEqual(page.card_clicks,0)
        self.assertEqual(result[self.item['key']],'/arkgoods/fixture-one')
        self.assertEqual(self.cache[self.item['name']]['upload_state'],'resolved')
        self.assertIn(('read','search_material',False),self.events)
        self.assertEqual(self.audit[-1][1]['image_id'],'/arkgoods/fixture-one')
        self.assertEqual(self.audit[-1][1]['reason_code'],'content-alias')
    def test_same_image_across_skus_separates_picker_rounds(self):
        items=[{**self.item,'name':'sku-'+str(i)+'.png','kind':'sku','key':'sku:'+str(i),'owner':str(i)} for i in range(2)]
        groups=self.ui['distinct_resource_batches'](items,self.cache)
        self.assertEqual([len(group) for group in groups],[1,1])
        self.assertEqual(self.ui['spec_bindings']([items[1]],{items[1]['key']:'/arkgoods/fixture-one'},[
            {'id':'named-prior','name':'first SKU','images':['/arkgoods/fixture-one']},
            {'id':'new-blank','name':'','images':['/arkgoods/fixture-one']}]),{items[1]['key']:'new-blank'})
    def test_read_cache_is_page_local_cloned_and_fresh_bypasses_it(self):
        config={'shop_name':'fixture-shop','window_id':'fixture-window','product_id':'a'*24,'seller_id':'seller-fixture'}
        calls=[];payload={'success':True,'data':{'product':{'productDetail':{'item':{'itemId':'a'*24,'sellerId':'seller-fixture','images':[{'path':'arkgoods/fixture-one'}]}}}}}
        def fetch(*a,**kw):calls.append(1);return SimpleNamespace(ok=True,json=lambda:deepcopy(payload),dispose=lambda:None)
        page=SimpleNamespace(url='https://ark.xiaohongshu.com/app-item/good/edit/'+'a'*24,
            _product_read_request=SimpleNamespace(url='https://ark.xiaohongshu.com/product/publish_render',method='GET'),context=SimpleNamespace(request=SimpleNamespace(fetch=fetch)))
        result=self.ui['read_persisted_product'](page,config);result['main'].append('/arkgoods/mutated')
        self.assertEqual(self.ui['read_persisted_product'](page,config)['main'],['/arkgoods/fixture-one']);self.assertEqual(len(calls),1)
        self.ui['read_persisted_product'](page,config,fresh=True);self.assertEqual(len(calls),2)
        self.ui['invalidate_persisted_product'](page);self.ui['read_persisted_product'](page,config);self.assertEqual(len(calls),3)
        with self.assertRaises(RuntimeError):self.ui['read_persisted_product'](page,{**config,'seller_id':'different-seller'})
        self.assertIsNone(page._product_persisted_cache)
        reasons=[fields.get('reason_code') for event,fields in self.audit if event=='product_read_cache']
        self.assertIn('cache-valid',reasons);self.assertIn('fresh-required',reasons);self.assertIn('identity-changed',reasons)
    def test_identical_new_batch_uploads_one_file_then_resolves_alias(self):
        namespace=asset_functions('optimized_uploader.py',['upload_materials'],dict(self.ui))
        cache={'_seller_id':'seller-fixture','_scope':{'shop_name':'fixture','window_id':'fixture-window'}}
        first={**self.item,'kind':'main'};second={**self.item,'name':'new_sku.png','key':'sku:two','kind':'sku'}
        uploaded=[];resolved=[]
        def upload(page,config,items,*args):
            uploaded.extend(items)
            for item in items:
                entry=self.entry();entry['platform_name']=item['name'];entry['upload_receipt']['platform_name']=item['name'];cache[item['name']]=entry
        def select(page,opener,items,*args,**kwargs):resolved.extend(items)
        namespace.update(_upload_missing=upload,_select_material_batch=select,persist_material_cache=lambda *a:None,
            image_field=lambda *a:SimpleNamespace(locator=lambda *a:SimpleNamespace(last=object())))
        config={'product_id':'a'*24};editor=SimpleNamespace(url='https://ark.xiaohongshu.com/app-item/good/edit/'+'a'*24,is_closed=lambda:False)
        browser=SimpleNamespace(contexts=[SimpleNamespace(pages=[editor])])
        @contextmanager
        def managed(*a):yield SimpleNamespace(goto=lambda url:None)
        with patch.dict(sys.modules,{'browser_pages':SimpleNamespace(managed_page=managed)}):
            namespace['upload_materials'](browser,config,[first,second],cache,self.root)
        self.assertEqual(len(uploaded),1);self.assertEqual(len(resolved),1)
        self.assertEqual(cache[first['name']]['image_id'],cache[second['name']]['image_id'])
        self.assertEqual(cache[second['name']]['platform_name'],first['name'])
    def test_write_budget_is_checked_before_save_attempted_checkpoint(self):
        def atomic(file,value):Path(file).parent.mkdir(parents=True,exist_ok=True);Path(file).write_text(json.dumps(value))
        namespace=asset_functions('product_updates.py',['execute_update'],{'operation':self.gate,'atomic_json':atomic,
            'fingerprints':lambda data,sections:{s:'fixture-fingerprint' for s in sections},
            'plan_changes':lambda *a:{'changes':[{'section':'price'}],'expected':{'price':'2.00'},'source_versions':{}},'audit_record':lambda *a,**k:None,'normalize_readback':lambda value,sections:value})
        calls=[]
        adapter=SimpleNamespace(read=lambda sections:{'price':'1.00'},expected_values=lambda *a:{'price':'2.00'},preflight=lambda sections:None,
            apply=lambda *a:{'price':'2.00'},save=lambda:calls.append('save'),reopen=lambda:calls.append('reopen'))
        self.block_write=True
        with self.assertRaisesRegex(RuntimeError,'budget'):namespace['execute_update']({'source_versions':{}},['price'],adapter,self.root/'run',apply=True)
        self.assertEqual(calls,[])
        self.assertEqual(json.loads((self.root/'run/checkpoint.json').read_text())['stage'],'editing')
    def test_transfer_copy_survives_source_rewrite_before_browser_input(self):
        staged,fingerprint=self.ui['stage_material_file'](self.item,self.root/'staging')
        original=self.second.read_bytes()
        Image.new('RGB',(12,8),(0,0,0)).save(self.second)
        self.assertNotEqual(Path(staged).stat().st_ino,self.second.stat().st_ino)
        self.assertEqual(Path(staged).stat().st_nlink,1)
        self.assertEqual(Path(staged).stat().st_mode & 0o222,0)
        self.assertEqual(Path(staged).read_bytes(),original)
        self.assertEqual(self.ui['transfer_fingerprint'](staged),fingerprint)
    def test_upload_argument_uses_validated_copy_when_source_changes(self):
        namespace=asset_functions('optimized_uploader.py',['_upload_missing'],dict(self.ui))
        namespace.update(expect=lambda node:MagicMock(),persist_material_cache=lambda *a:None)
        original=self.second.read_bytes();inputs=[];cache={'_seller_id':'seller-fixture'}
        def batches(files, max_count=50):
            self.assertEqual(max_count, 50)
            Image.new('RGB',(12,8),(0,0,0)).save(self.second)
            yield files
        namespace['file_batches']=batches
        page=MagicMock();dialog=MagicMock();page.get_by_role.return_value.filter.return_value=dialog;dialog.count.return_value=1
        checkbox=MagicMock();checkbox.count.return_value=0
        row=MagicMock();row.filter.return_value=row;row.count.return_value=0
        file_input=MagicMock()
        def set_files(files):
            inputs.extend(files)
            self.assertEqual(cache[self.item['name']]['upload_state'],'started')
            for file in files:
                self.assertNotEqual(Path(file),self.second)
                self.assertEqual(Path(file).read_bytes(),original)
                self.assertEqual(Path(file).stat().st_nlink,1)
                self.assertNotEqual(Path(file).stat().st_ino,self.second.stat().st_ino)
        file_input.set_input_files.side_effect=set_files
        dialog.locator.side_effect=lambda selector:checkbox if selector=='input[type=checkbox]' else file_input if selector=='input[type=file]' else row
        namespace['_upload_missing'](page,{'shop_name':'fixture-shop'},[self.item],cache,self.root)
        self.assertEqual(len(inputs),1)
        self.assertTrue(self.ui['trusted_upload_receipt'](cache[self.item['name']],self.digest,(12,8),'seller-fixture',self.item['name']))
        self.assertEqual(cache[self.item['name']]['upload_state'],'uploaded')
    def test_byte_migration_requires_exact_sha_and_official_anonymous_response(self):
        target='https://ci.xhscdn.com/arkgoods/fixture-one'
        original=self.second.read_bytes();legacy={'_seller_id':'seller-fixture','old_main_0.png':self.entry()}
        del legacy['old_main_0.png']['upload_receipt']
        self.assertIsNone(self.ui['cached_material'](self.item,legacy))
        payload={'success':True,'data':{'total':1,'directoryManageables':[{'name':'old_main_0','sellerId':'seller-fixture',
            'additionalData':{'extension':'.png','width':12,'height':8,'link':target}}]}}
        class Response(io.BytesIO):
            status=200
            def __init__(self,data,url=target):super().__init__(data);self.headers={'Content-Length':str(len(data))};self.url=url
            def geturl(self):return self.url
        requests=[]
        def open_request(request,**kw):
            requests.append(request)
            self.assertEqual(request.header_items(),[])
            return Response(original)
        with patch('urllib.request.build_opener',return_value=SimpleNamespace(open=open_request)) as builder:
            resolved=self.ui['verified_material'](payload,self.item,legacy,'/arkgoods/fixture-one',platform_name='old_main_0.png')
            self.assertEqual(resolved['resource_bytes_verified']['sha256'],self.digest)
            self.assertNotIn('upload_receipt',resolved)
            handlers=builder.call_args.args
            self.assertEqual(handlers[0].proxies,{})
            self.assertIsNone(handlers[1].redirect_request(None,None,None,None,None,None))
            self.ui['fetch_resource_fingerprint'](target+'?inspection=discard#fragment')
            self.assertEqual(requests[-1].full_url,target)
        different=io.BytesIO();Image.new('RGB',(12,8),(0,0,0)).save(different,format='PNG')
        with patch('urllib.request.build_opener',return_value=SimpleNamespace(open=lambda *a,**k:Response(different.getvalue()))):
            with self.assertRaisesRegex(RuntimeError,'SHA或尺寸不符'):
                self.ui['verified_material'](payload,self.item,legacy,'/arkgoods/fixture-one',platform_name='old_main_0.png')
        for invalid in ('https://other.invalid/arkgoods/fixture-one','http://ci.xhscdn.com/arkgoods/fixture-one',
                        'https://ci.xhscdn.com:444/arkgoods/fixture-one','https://ci.xhscdn.com.evil.invalid/arkgoods/fixture-one'):
            with patch('urllib.request.build_opener') as builder:
                with self.assertRaises(RuntimeError):self.ui['fetch_resource_fingerprint'](invalid)
                builder.assert_not_called()
        with patch('urllib.request.build_opener',return_value=SimpleNamespace(open=lambda *a,**k:Response(original,'https://another.xhscdn.com/arkgoods/fixture-one'))):
            with self.assertRaises(RuntimeError):self.ui['fetch_resource_fingerprint'](target)
    def test_write_pending_survives_failed_post_save_readback(self):
        def atomic(file,value):Path(file).parent.mkdir(parents=True,exist_ok=True);Path(file).write_text(json.dumps(value))
        namespace=asset_functions('product_updates.py',['execute_update'],{'operation':self.gate,'atomic_json':atomic,
            'fingerprints':lambda data,sections:{s:'fixture-fingerprint' for s in sections},
            'plan_changes':lambda *a:{'changes':[{'section':'price'}],'expected':{'price':'2.00'},'source_versions':{}},
            'audit_record':lambda *a,**k:None,'normalize_readback':lambda value,sections:value})
        calls=[]
        def save():self.assertTrue(self.pending);calls.append('save');self.block_read=True
        def reopen():self.assertTrue(self.pending);calls.append('reopen')
        adapter=SimpleNamespace(read=lambda sections:{'price':'1.00'},expected_values=lambda *a:{'price':'2.00'},
            preflight=lambda sections:None,apply=lambda *a:{'price':'2.00'},save=save,reopen=reopen)
        with self.assertRaisesRegex(RuntimeError,'结果不符'):
            namespace['execute_update']({'source_versions':{}},['price'],adapter,self.root/'failed-readback',apply=True)
        self.assertEqual(calls,['save','reopen']);self.assertTrue(self.pending)
        self.assertEqual(json.loads((self.root/'failed-readback/checkpoint.json').read_text())['stage'],'save_attempted')
    def test_draft_write_pending_includes_reopen(self):
        namespace=asset_functions('optimized_uploader.py',['save_draft'],dict(self.ui))
        namespace['_save_draft']=lambda *a:time.monotonic()
        def reopen(*a):self.assertTrue(self.pending);raise RuntimeError('fixture readback failure')
        namespace['reopen_saved_draft']=reopen
        with self.assertRaisesRegex(RuntimeError,'readback failure'):
            namespace['save_draft'](SimpleNamespace(),{},None,{},[],{},self.root,{})
        self.assertTrue(self.pending)
    def test_fresh_field_guard_uses_original_bindings_and_independent_page(self):
        original={'main':['/arkgoods/original'],'detail':['/arkgoods/original-detail'],
                  'rows':[{'name':'original SKU','price':'1.00','link':'original-link','note':'original-note'}]}
        server=deepcopy(original);pages=[]
        config={'shop_name':'fixture-shop','window_id':'fixture-window','product_id':'a'*24,
                'sku_records':['record-one'],'product_table':'fixture-table','product_record':'fixture-record','source_shop':'fixture-source'}
        class Field:
            def __init__(self,value):self.value=value
            @property
            def first(self):return self
            def input_value(self):return self.value
        class Row:
            def __init__(self,value):self.value=value
            def get_by_placeholder(self,label,**kw):
                key={'请输入规格值':'name','请输入':'price','link-field':'link','note-field':'note'}[label]
                return Field(self.value[key])
        class Visible:
            def to_be_visible(self,**kw):pass
        class Page:
            def __init__(self):
                self.state=deepcopy(server);self.url='https://ark.xiaohongshu.com/app-item/good/edit/'+'a'*24;self.goto_calls=0;self.listeners=[]
                self.request=SimpleNamespace(url='https://ark.xiaohongshu.com/product/publish_render',method='GET')
                self._product_read_request=self.request
                self.context=SimpleNamespace(request=SimpleNamespace(fetch=lambda *a,**k:SimpleNamespace(ok=True,json=self.payload,dispose=lambda:None)))
            def payload(self):return {'success':True,'data':{'product':{'productDetail':{'item':{'itemId':'a'*24,'sellerId':self.state.get('seller','seller-fixture'),'images':[{'path':p.lstrip('/')} for p in self.state['main']]}}}}}
            def on(self,event,callback):self.listeners.append(callback)
            def goto(self,url):
                self.goto_calls+=1;self.url=url
                for callback in self.listeners:callback(SimpleNamespace(url=self.request.url,request=self.request,json=self.payload))
            def get_by_text(self,*a,**k):return Field('visible')
            def get_by_placeholder(self,*a,**k):return Field('visible')
        def row(page,name):
            matches=[r for r in page.state['rows'] if r['name']==name]
            if len(matches)!=1:raise RuntimeError('fixture row binding not unique')
            return Row(matches[0])
        ui=SimpleNamespace(**self.ui)
        ui.load_material_cache=lambda config:{'_seller_id':'seller-fixture'}
        ui.sku_row=row;ui.sku_box=row;ui.TITLE='fixture-title';ui.LINK='link-field';ui.NOTE='note-field'
        ui.image_field=lambda page,section:SimpleNamespace(page=page,section=section)
        ui.previews=lambda area:list(area.page.state[area.section]);ui.reset_row_search=lambda page:None
        def atomic(file,value):Path(file).write_text(json.dumps(value))
        namespace=asset_functions('product_updates.py',['BrowserAdapter'],{'ui':ui,'expect':lambda *a:Visible(),'operation':self.gate,
            'atomic_json':atomic,'normalize_readback':lambda value,sections:value,'money':lambda value:str(value),
            'record':lambda *a:{'店铺':'fixture-source'}})
        browser=SimpleNamespace(contexts=[SimpleNamespace()]);page=Page()
        adapter=namespace['BrowserAdapter'](browser,page,config,self.root,bindings={'record-one':'original SKU'})
        sections=['price','delivery','name','detail'];baseline=adapter.read(sections)
        adapter.bindings['record-one']='edited SKU';page.state['rows'][0]['name']='edited SKU'
        @contextmanager
        def managed(*a):
            fresh=Page();pages.append(fresh);yield fresh
        with patch.dict(sys.modules,{'browser_pages':SimpleNamespace(managed_page=managed)}):
            adapter.before_commit({'source_versions':{}},sections,baseline)
            for section in ('price','delivery','name','detail','seller'):
                server.clear();server.update(deepcopy(original))
                if section=='price':server['rows'][0]['price']='9.00'
                elif section=='delivery':server['rows'][0]['note']='changed note'
                elif section=='name':server['rows'][0]['name']='changed name'
                elif section=='detail':server['detail']=['/arkgoods/changed-detail']
                else:server['seller']='another-seller'
                with self.assertRaises(RuntimeError):adapter.before_commit({'source_versions':{}},sections,baseline)
        self.assertEqual(adapter._baseline_bindings,{'record-one':'original SKU'})
        self.assertEqual(json.loads((self.root/'bindings-before.json').read_text()),{'record-one':'original SKU'})
        self.assertEqual(page.goto_calls,0);self.assertEqual(page.state['rows'][0]['name'],'edited SKU')
        self.assertTrue(all(p.goto_calls==1 for p in pages))
        self.assertIn(('read','read_fresh_product_fields',False),self.events)



if __name__ == '__main__':
    unittest.main()
