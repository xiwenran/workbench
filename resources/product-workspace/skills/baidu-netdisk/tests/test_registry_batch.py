import copy
from collections import Counter
from contextlib import nullcontext
import json
from pathlib import Path
import sys
import threading
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from registry_batch import register_many
from share_flow import FeishuStore


class BatchStore:
    def __init__(self, count=4):
        self.config = {'base_id': 'base', 'share_table': 'shares', 'product_table': 'products', 'sku_table': 'skus', 'account_id': 'account'}
        self.tables = {'shares': {}, 'products': {'product': {}}, 'skus': {
            'sku-' + str(i): {'商品记录ID': 'product', '规格名称': '规格' + str(i)} for i in range(count)}}
        self.calls = Counter(); self.states = {}; self.mutex = threading.Lock()
        self.fail_create = None

    def lock(self, key): return nullcontext()
    def validate_schema(self): self.calls['schema'] += 1
    def table_records(self, table):
        self.calls['list-' + table] += 1
        return [{'record_id': rid, 'fields': copy.deepcopy(row)} for rid, row in self.tables[table].items()]
    def records(self): return self.table_records('shares')
    def journal(self, key): return copy.deepcopy(self.states.get(key))
    def save_journal(self, key, value): self.states[key] = copy.deepcopy(value)
    def cli(self, action, table, *args):
        assert action == '+record-upsert'
        fields = json.loads(args[args.index('--json') + 1])
        with self.mutex:
            creating = '--record-id' not in args
            self.calls['write-' + table] += 1
            if creating and self.fail_create == 'before': raise TimeoutError('unknown before visibility')
            rid = args[args.index('--record-id') + 1] if not creating else 'share-' + str(len(self.tables[table]) + 1)
            self.tables[table].setdefault(rid, {}).update(fields)
            if creating and self.fail_create == 'after': raise TimeoutError('response lost after successful write')
            return {'record_id_list': [rid]}


def entries(count=4, associated=True):
    values = []
    for i in range(count):
        request = {'object_id': str(i + 1), 'path': '/资料/' + str(i + 1), 'password': '6666', 'period_days': 0}
        if associated: request.update(product_record='product', sku_record='sku-' + str(i), expected_sku_name='规格' + str(i))
        envelope = {'account_id': 'account', 'object_id': request['object_id'], 'path': request['path'], 'object_type': '文件夹',
                    'response': {'errno': 0, 'request_id': str(i), 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=' + str(i),
                                'pwd': '6666', 'period': 0, 'share_id': i + 100}}}
        values.append({'task_id': 'task-' + str(i), 'request': request, 'envelope': envelope})
    return values


class RegistryBatchTests(unittest.TestCase):
    def test_millisecond_service_time_is_confirmed_on_first_write(self):
        class FixedClock(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 11, 4, 1, 2, 3, 123456, tzinfo=timezone.utc)
        class MillisecondStore(BatchStore):
            def records(self):
                rows = super().records()
                for row in rows:
                    for key in ('最近核验时间', '到期时间'):
                        if row['fields'].get(key):
                            row['fields'][key] = datetime.fromisoformat(row['fields'][key]).isoformat(timespec='milliseconds')
                return rows
        store = MillisecondStore(1)
        with patch('registry_batch.datetime', FixedClock):
            result = register_many(store, entries(1), True)
        self.assertEqual(result['task-0']['status'], 'registered')
        self.assertEqual(store.calls['write-shares'], 1)
        self.assertEqual(store.calls['write-skus'], 1)

    def test_fixed_read_counts_and_once_per_record_write(self):
        for count in (1, 12):
            store = BatchStore(count)
            result = register_many(store, entries(count), True)
            self.assertTrue(all(r['status'] == 'registered' for r in result.values()))
            self.assertEqual(store.calls['schema'], 1)
            self.assertEqual(store.calls['list-shares'], 3)
            self.assertEqual(store.calls['list-skus'], 2)
            self.assertEqual(store.calls['list-products'], 1)
            self.assertEqual(store.calls['write-shares'], count)
            self.assertEqual(store.calls['write-skus'], count)
            before = store.calls.copy()
            register_many(store, entries(count), True)
            self.assertEqual(store.calls['write-shares'], before['write-shares'])
            self.assertEqual(store.calls['write-skus'], before['write-skus'])

    def test_lost_create_response_recovers_from_uniform_read_without_duplicate(self):
        store = BatchStore(2); store.fail_create = 'after'
        result = register_many(store, entries(2), True)
        self.assertTrue(all(r['status'] == 'registered' for r in result.values()))
        self.assertEqual(store.calls['write-shares'], 2)
        store.fail_create = None
        register_many(store, entries(2), True)
        self.assertEqual(store.calls['write-shares'], 2)

    def test_unknown_creation_without_record_never_retries_create(self):
        store = BatchStore(1); store.fail_create = 'before'
        result = register_many(store, entries(1), True)
        self.assertEqual(result['task-0']['status'], 'registration-pending')
        store.fail_create = None
        with self.assertRaisesRegex(ValueError, '未知'): register_many(store, entries(1), True)
        self.assertEqual(store.calls['write-shares'], 1)

    def test_conflicting_last_item_prevents_all_writes(self):
        store = BatchStore(4); store.tables['skus']['sku-3']['商品记录ID'] = 'other'
        with self.assertRaises(ValueError): register_many(store, entries(4), True)
        self.assertEqual(store.calls['write-shares'], 0)
        self.assertEqual(store.calls['write-skus'], 0)

    def test_standalone_registration_reads_no_product_or_sku_tables(self):
        store = BatchStore(1); store.config.pop('product_table'); store.config.pop('sku_table')
        result = register_many(store, entries(1, False), True)
        self.assertEqual(result['task-0']['status'], 'registered')
        self.assertEqual(store.tables['shares']['share-1']['分享链接'], 'https://pan.baidu.com/s/10?pwd=6666')
        self.assertEqual(store.calls['list-products'], 0); self.assertEqual(store.calls['list-skus'], 0)

    def test_batch_registration_upgrades_legacy_same_surl_link_and_rejects_mismatch(self):
        store = BatchStore(1)
        limited = entries(1)
        limited[0]['request']['period_days'] = 7
        limited[0]['envelope']['response']['data']['period'] = 7
        register_many(store, limited, True)
        past_expiry = '2025-01-01T00:00:00.000+00:00'
        store.tables['shares']['share-1']['分享链接'] = 'https://pan.baidu.com/netdisk/share?surl=0'
        store.tables['shares']['share-1']['分享状态'] = '失效'
        store.tables['shares']['share-1']['到期时间'] = past_expiry
        result = register_many(store, limited, True)
        self.assertEqual(result['task-0']['status'], 'registered')
        self.assertEqual(store.tables['shares']['share-1']['分享链接'], 'https://pan.baidu.com/s/10?pwd=6666')
        self.assertEqual(store.tables['shares']['share-1']['分享状态'], '失效')
        self.assertEqual(store.tables['shares']['share-1']['到期时间'], past_expiry)
        store.tables['shares']['share-1']['分享链接'] = 'https://pan.baidu.com/netdisk/share?surl=999'
        with self.assertRaises(ValueError):
            register_many(store, limited, True)

    def test_windows_cli_keeps_path_and_decodes_utf8(self):
        with tempfile.TemporaryDirectory() as directory:
            store = FeishuStore({'base_id': 'base', 'share_table': 'shares', 'state_dir': directory})
            with patch('share_flow.os.name', 'nt'), patch.dict('os.environ', {'PATH': 'C:\\Tools;C:\\Windows'}), \
                 patch('share_flow.shutil.which', return_value='C:\\Tools\\lark-cli.cmd'), \
                 patch('share_flow.subprocess.run', return_value=SimpleNamespace(returncode=0, stdout='{"ok":true,"data":{}}')) as command:
                store.cli('+record-list', 'shares')
                self.assertEqual(command.call_args.kwargs['encoding'], 'utf-8')
                self.assertEqual(command.call_args.kwargs['env']['PATH'], 'C:\\Tools;C:\\Windows')
                self.assertEqual(command.call_args.args[0][0], 'C:\\Tools\\lark-cli.cmd')


if __name__ == '__main__': unittest.main()
