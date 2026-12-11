import asyncio
import copy
from contextlib import asynccontextmanager
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from batch import run_batch, freeze_manifest, validate_manifest, RequestPool
from netdisk import RemoteFailure, payload
from share_flow import FeishuStore
from test_share_flow import Store
from test_registry_batch import BatchStore


class Client:
    def __init__(self):
        self.calls, self.shares = [], []
        self.active = self.peak = 0
        self.account = 'account'
        self.unknown = self.rate = False
        self.uncertain_reply = False

    async def call(self, name, arguments):
        self.calls.append((name, arguments))
        self.active += 1; self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(.002)
            if name == 'user_info': return {'errno': 0, 'uk': self.account}
            if name == 'file_meta':
                oid = str(arguments['fsids'][0])
                return {'errno': 0, 'list': [{'fsid': int(oid), 'path': '/资料/' + oid, 'isdir': 1}]}
            if name == 'file_sharelink_set':
                oid = json.loads(arguments['fsid_list'])[0]; self.shares.append(oid)
                if self.unknown: raise TimeoutError('private SDK URL must not escape')
                if self.rate: raise RemoteFailure({'errno': 20012, 'request_id': 'rate-id'})
                if self.uncertain_reply:
                    from types import SimpleNamespace
                    return payload(SimpleNamespace(isError=False, structuredContent={'success': False}, content=[]))
                return {'errno': 0, 'request_id': oid, 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=' + oid,
                        'pwd': arguments['pwd'], 'period': arguments['period'], 'share_id': int(oid)}}
            raise AssertionError(name)
        finally:
            self.active -= 1


class Factory:
    def __init__(self): self.client = Client(); self.connections = 0

    @asynccontextmanager
    async def __call__(self):
        self.connections += 1
        yield self.client


def manifest(count=8):
    return {'account_id': 'account', 'concurrency': 4, 'items': [
        {'task_id': 'task-' + str(i), 'object_id': str(i + 1), 'path': '/资料/' + str(i + 1),
         'object_type': '文件夹'} for i in range(count)]}


class BatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name); self.factory = Factory()

    async def execute(self, value, **kwargs):
        digest = freeze_manifest(value, self.directory)
        return await run_batch(value, self.directory, True, self.factory, expected_sha256=digest, **kwargs)

    async def test_shared_total_pool_and_single_connection(self):
        rows = await self.execute(manifest(12))
        self.assertEqual(self.factory.connections, 1)
        self.assertEqual(sum(n == 'user_info' for n, _ in self.factory.client.calls), 1)
        self.assertLessEqual(self.factory.client.peak, 4)
        self.assertGreater(self.factory.client.peak, 1)
        self.assertEqual(len(self.factory.client.shares), 12)
        self.assertTrue(all(r['status'] == 'success' for r in rows))
        self.assertTrue(all(r['link'] == f"https://pan.baidu.com/s/1{r['object_id']}?pwd=6666" for r in rows))
        self.assertTrue(all(r['created'] for r in rows))
        resumed = await self.execute(manifest(12))
        self.assertTrue(all(r['created'] is False for r in resumed))
        # 验证普通批次恢复历史已落盘的带 from 参数回执也能平滑转为自动填充短链
        legacy_file = next(self.directory.glob('share-*.json'))
        saved = json.loads(legacy_file.read_text(encoding='utf-8'))
        saved['response']['data']['link'] += '&from=legacy'
        legacy_file.write_text(json.dumps(saved, ensure_ascii=False), encoding='utf-8')
        resumed_legacy = await self.execute(manifest(12))
        self.assertTrue(all(r['link'] == f"https://pan.baidu.com/s/1{r['object_id']}?pwd=6666" for r in resumed_legacy))

    async def test_duplicate_object_is_shared_once(self):
        value = manifest(1); duplicate = copy.deepcopy(value['items'][0]); duplicate['task_id'] = 'alias'
        value['items'].append(duplicate)
        rows = await self.execute(value)
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]['response'], rows[1]['response'])

    async def test_unknown_write_is_not_retried_even_on_resume(self):
        value = manifest(1); self.factory.client.unknown = True
        first = await self.execute(value)
        second = await self.execute(value)
        self.assertEqual(first[0]['status'], 'unknown'); self.assertEqual(second[0]['status'], 'unknown')
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertEqual(self.factory.connections, 1)

    async def test_registration_failure_recovers_without_baidu_connection(self):
        store = Store(); update = store.update
        store.update = lambda *a: (_ for _ in ()).throw(RuntimeError('Feishu temporarily unavailable'))
        value = manifest(1)
        first = await self.execute(value, store=store)
        self.assertEqual(first[0]['status'], 'registration-pending')
        store.update = update
        second = await self.execute(value, store=store)
        self.assertEqual(second[0]['status'], 'registered')
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertEqual(self.factory.connections, 1)
        self.assertEqual(store.writes.count('create'), 1)

    async def test_account_mismatch_never_shares(self):
        self.factory.client.account = 'someone-else'
        with self.assertRaises(ValueError): await self.execute(manifest())
        self.assertEqual(self.factory.client.shares, [])

    async def test_manifest_changed_after_plan_never_executes(self):
        value = manifest(1); digest = freeze_manifest(value, self.directory)
        value['items'][0]['object_id'] = '999'
        with self.assertRaises(ValueError):
            await run_batch(value, self.directory, True, self.factory, expected_sha256=digest)
        self.assertEqual(self.factory.connections, 0)

    async def test_rate_limit_is_explicit_failure_and_not_automatically_retried(self):
        self.factory.client.rate = True
        rows = await self.execute(manifest(1))
        self.assertEqual(rows[0]['status'], 'rate-limited')
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertEqual(rows[0]['errno'], 20012)

    async def test_existing_external_registry_blocks_creation(self):
        store = Store(); store.rows = [{'record_id': 'existing', 'fields': {'网盘账号标识': 'account', '网盘对象ID': '1'}}]
        rows = await self.execute(manifest(1), store=store)
        self.assertEqual(rows[0]['status'], 'existing-requires-verification')
        self.assertEqual(self.factory.connections, 0)

    async def test_register_only_imports_mcp_results_without_connection(self):
        value = manifest(1)
        await self.execute(value)
        # 模拟MCP把共享ledger放在另一目录，登记端只有manifest/results交接。
        for path in self.directory.glob('share-*.json'): path.rename(path.with_suffix('.backup'))
        rows = await self.execute(value, store=BatchStore(), register_only=True)
        self.assertEqual(rows[0]['status'], 'registered')
        self.assertEqual(rows[0]['link'], 'https://pan.baidu.com/s/11?pwd=6666')
        self.assertEqual(self.factory.connections, 1)

    async def test_register_only_never_creates_missing_share(self):
        rows = await self.execute(manifest(1), store=Store(), register_only=True)
        self.assertEqual(rows[0]['status'], 'not-shared')
        self.assertEqual(self.factory.connections, 0)

    async def test_success_false_without_numeric_error_stays_unknown_on_resume(self):
        self.factory.client.uncertain_reply = True
        first = await self.execute(manifest(1))
        second = await self.execute(manifest(1))
        self.assertEqual(first[0]['status'], 'unknown'); self.assertEqual(second[0]['status'], 'unknown')
        self.assertEqual(self.factory.client.shares, ['1'])

    def test_standalone_registry_does_not_require_product_tables(self):
        store = FeishuStore({'base_id': 'base', 'share_table': 'shares', 'state_dir': self.temp.name})
        self.assertEqual(store.config['share_table'], 'shares')

    def test_different_parameters_for_same_folder_block(self):
        value = manifest(1); item = copy.deepcopy(value['items'][0]); item.update(task_id='second', period_days=7)
        value['items'].append(item)
        with self.assertRaises(ValueError): validate_manifest(value)

    def test_explicit_official_error_parses_without_exposing_original_message(self):
        from types import SimpleNamespace
        result = SimpleNamespace(isError=True, content=[SimpleNamespace(text='系统繁忙: (response.body:{"errno":20012,"request_id":"r"})')])
        with self.assertRaises(RemoteFailure) as ctx: payload(result)
        self.assertEqual(ctx.exception.code, 20012)
        result.content[0].text = 'approval timeout'
        with self.assertRaises(RuntimeError) as ctx: payload(result)
        self.assertNotIsInstance(ctx.exception, RemoteFailure)
        for value in ({'success': False}, {'errno': False, 'success': False}, {'error_code': True}):
            result = SimpleNamespace(isError=False, structuredContent=value, content=[])
            with self.assertRaises(RuntimeError) as ctx: payload(result)
            self.assertNotIsInstance(ctx.exception, RemoteFailure)

    async def test_pool_slow_down_changes_remaining_limit(self):
        pool = RequestPool(4)
        await pool.slow_down(None)
        self.assertEqual(pool.limit, 1)


if __name__ == '__main__': unittest.main()
