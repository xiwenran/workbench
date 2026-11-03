"""统一入口只读配置门槛；模拟模块，不连接平台。"""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
ENTRY = Path(__file__).resolve().parents[1] / 'scripts/upload.py'
spec = importlib.util.spec_from_file_location('sku_entry_under_test', ENTRY)
entry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(entry)


class SnapshotEntryTests(unittest.TestCase):
    def run_entry(self, mode, minimal=True, dependencies=True):
        with tempfile.TemporaryDirectory(prefix='sku-entry-') as directory:
            root = Path(directory)
            config = {'shop_name': 'fixture-shop', 'window_id': 'fixture-window',
                      'product_record': 'fixture-record', 'product_id': 'fixture-product',
                      'bit_api': 'http://127.0.0.1:59999'}
            if not minimal:
                config.update(base_id='fixture-base', product_table='fixture-products',
                              sku_table='fixture-skus', source_shop='fixture-source')
            (root / 'config.json').write_text(json.dumps(config))
            called = Mock(return_value={'snapshot': True})
            runs = []
            @contextlib.contextmanager
            def product_run(*args, **kwargs):
                runs.append(kwargs)
                yield
            modules = {'sku_updates': types.SimpleNamespace(main=called),
                       'operation_control': types.SimpleNamespace(ProductRun=product_run)}
            original_path = sys.path[:]
            try:
                with patch.dict(sys.modules, modules), patch.dict(os.environ), patch.object(entry.os, 'chdir'), \
                     patch.object(entry.importlib.util, 'find_spec', side_effect=lambda name: object() if name == 'playwright' or dependencies else None), \
                     patch.object(entry.shutil, 'which', return_value='fixture-lark' if dependencies else None):
                    result = entry.main(['sku', '--workdir', str(root), '--config', 'config.json', *mode])
            finally:
                sys.path[:] = original_path
            return result, called, runs

    def test_snapshot_needs_no_feishu_or_image_creation_dependencies(self):
        result, called, runs = self.run_entry(['--mode', 'snapshot'], dependencies=False)
        self.assertEqual(result, {'snapshot': True})
        self.assertEqual(called.call_count, 1)
        self.assertTrue(runs[0]['recovery'])

    def test_equals_mode_has_same_readonly_policy(self):
        self.assertTrue(self.run_entry(['--mode=snapshot'])[2][0]['recovery'])

    def test_plan_still_requires_feishu_identity(self):
        with self.assertRaisesRegex(ValueError, 'base_id'):
            self.run_entry(['--mode', 'plan'])

    def test_final_mode_controls_permissions(self):
        with self.assertRaisesRegex(ValueError, 'base_id'):
            self.run_entry(['--mode', 'snapshot', '--mode', 'commit'])


if __name__ == '__main__':
    unittest.main()
