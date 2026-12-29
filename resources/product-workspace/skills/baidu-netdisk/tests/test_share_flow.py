import copy
from contextlib import nullcontext
import sys
from pathlib import Path
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from share_flow import apply_share, key_for, machine_id, share_result, register_response
from urllib.parse import quote
from netdisk import OfficialClient


class Client:
    def __init__(self):
        self.calls = []
        self.fail = False
        self.reply = {'errno': 0, 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=example&pwd=6666', 'pwd': '6666', 'period': 0, 'share_id': 123}}
        self.meta = {'fsid': 123456789012345678, 'path': '/资料/专题', 'isdir': 1}
        self.tools = {
            'file_meta': SimpleNamespace(inputSchema={'properties': {'fsids': {'type': 'array', 'items': {'type': 'integer'}}}}),
            'file_sharelink_set': SimpleNamespace(inputSchema={
                'type': 'object', 'properties': {'fsid_list': {'type': 'string'}, 'period': {'type': 'integer'}, 'pwd': {'type': 'string'}},
                'required': ['fsid_list', 'period', 'pwd'], 'additionalProperties': False})}

    async def call(self, name, args):
        self.calls.append((name, args))
        if name == 'user_info': return {'uk': 'account'}
        if name == 'file_meta': return {'list': [self.meta]}
        if self.fail: raise TimeoutError('unknown response')
        return self.reply


class Store:
    def __init__(self):
        self.config = {'account_id': 'account', 'executor_id': machine_id(), 'product_table': 'products', 'sku_table': 'skus'}
        self.rows, self.writes, self.state = [], [], {}
        self.sku = {'商品记录ID': 'product', '规格名称': '专题'}

    def records(self): return copy.deepcopy(self.rows)
    def read(self, table, rid): return self.sku if table == 'skus' else {}
    def validate_schema(self): pass
    def lock(self, key): return nullcontext()
    def journal(self, key): return self.state.get(key)
    def save_journal(self, key, value): self.state[key] = value
    def create(self, fields):
        self.rows.append({'record_id': 'share', 'fields': dict(fields)}); self.writes.append('create'); return 'share'
    def update(self, rid, fields): self.rows[0]['fields'].update(fields); self.writes.append('update')
    def update_sku(self, rid, fields): self.sku.update(fields); self.writes.append('sku')


class ShareFlowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client, self.store = Client(), Store()
        self.request = {'object_id': '123456789012345678', 'path': '/资料/专题'}

    async def test_plan_reads_but_never_creates(self):
        result = await apply_share(self.client, self.store, self.request)
        self.assertEqual(result['status'], 'plan'); self.assertEqual(self.store.writes, [])
        self.assertFalse(any(n == 'file_sharelink_set' for n, _ in self.client.calls))

    async def test_create_sends_exact_defaults_and_string_id(self):
        result = await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(result['status'], 'created-and-registered')
        self.assertEqual(self.client.calls[-1], ('file_sharelink_set', {
            'fsid_list': '["123456789012345678"]', 'period': 0, 'pwd': '6666'}))
        self.assertEqual(self.store.rows[0]['fields']['分享状态'], '有效')
        self.assertIsNone(self.store.rows[0]['fields']['到期时间'])

    async def test_existing_record_never_creates_duplicate(self):
        await apply_share(self.client, self.store, self.request, True)
        result = await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(result['status'], 'existing-requires-verification')
        self.assertEqual(self.store.writes.count('create'), 1)
        self.assertEqual(sum(n == 'file_sharelink_set' for n, _ in self.client.calls), 1)

    async def test_unsupported_year_never_downgrades(self):
        self.request['period_days'] = 365
        self.client.tools['file_sharelink_set'].inputSchema['properties']['period']['enum'] = [0, 1, 7, 30]
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])

    async def test_unknown_share_result_cannot_repeat(self):
        self.client.fail = True
        with self.assertRaises(TimeoutError): await apply_share(self.client, self.store, self.request, True)
        self.client.fail = False
        result = await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(result['status'], 'existing-requires-verification')
        self.assertEqual(self.store.writes, ['create'])

    async def test_changed_period_is_not_registered_as_valid(self):
        self.client.reply['data']['period'] = 7
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.rows[0]['fields']['分享状态'], '创建中')

    async def test_wrong_account_blocks_before_reservation(self):
        self.store.config['account_id'] = 'other'
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])

    async def test_wrong_object_path_blocks(self):
        self.request['path'] = '/同名/专题'
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])

    async def test_wrong_sku_ownership_blocks(self):
        self.request.update(product_record='wrong', sku_record='sku', expected_sku_name='专题')
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])

    async def test_sku_association_preserves_delivery_fields(self):
        self.request.update(product_record='product', sku_record='sku', expected_sku_name='专题')
        self.store.sku.update({'发货链接': 'old', '发货说明': 'original'})
        await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.sku['发货链接'], 'old')
        self.assertEqual(self.store.sku['发货说明'], 'original')
        self.assertEqual(self.store.sku['发货分享记录'], [{'id': 'share'}])

    async def test_wrong_executor_cannot_create(self):
        self.store.config['executor_id'] = 'other-machine'
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])

    async def test_dangerous_tool_not_exposed(self):
        client = OfficialClient(None, {})
        with self.assertRaises(ValueError): await client.call('file_del', {})

    def test_identity_key_uses_id_not_name(self):
        self.assertNotEqual(key_for('account', '1', '6666', 365), key_for('account', '2', '6666', 365))
        self.assertNotEqual(key_for('account', '1', '6666', 365), key_for('other', '1', '6666', 365))

    def test_only_baidu_https_share_link_accepted(self):
        with self.assertRaises(ValueError): share_result({'link': 'https://example.com/s/a', 'pwd': '6666', 'period': 365}, '6666', 365)

    async def test_real_meta_number_array_and_encoded_path(self):
        self.client.tools['file_meta'].inputSchema['properties']['fsids']['items']['type'] = 'number'
        self.client.meta = {'fsid': 123456789012345678, 'path': quote('/资料/专题', safe=''), 'category': 6}
        self.request['verified_object_type'] = '文件夹'
        await apply_share(self.client, self.store, self.request, True)
        self.assertIn(('file_meta', {'fsids': [123456789012345678]}), self.client.calls)

    def envelope(self):
        return {'account_id': 'account', 'object_id': self.request['object_id'], 'path': self.request['path'],
                'object_type': '文件夹', 'response': copy.deepcopy(self.client.reply)}

    def test_import_response_needs_no_baidu_client_and_normalizes_autofill_url(self):
        result = register_response(self.store, self.request, self.envelope(), True)
        self.assertFalse(result['created'])
        self.assertEqual(result['link'], 'https://pan.baidu.com/s/1example?pwd=6666')
        self.assertEqual(self.store.rows[0]['fields']['分享链接'], 'https://pan.baidu.com/s/1example?pwd=6666')
        self.assertEqual(self.client.calls, [])
        register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(self.store.writes.count('create'), 1)

    def test_register_upgrades_legacy_same_surl_link_to_autofill_short_url(self):
        register_response(self.store, self.request, self.envelope(), True)
        self.store.rows[0]['fields']['分享链接'] = 'https://pan.baidu.com/netdisk/share?surl=example&from=legacy'
        self.store.rows[0]['fields']['分享状态'] = '失效'
        self.store.rows[0]['fields']['到期时间'] = '2025-01-01T00:00:00+00:00'
        result = register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(result['link'], 'https://pan.baidu.com/s/1example?pwd=6666')
        self.assertEqual(self.store.rows[0]['fields']['分享链接'], 'https://pan.baidu.com/s/1example?pwd=6666')
        self.assertEqual(self.store.rows[0]['fields']['分享状态'], '失效')
        self.assertEqual(self.store.rows[0]['fields']['到期时间'], '2025-01-01T00:00:00+00:00')
        self.store.rows[0]['fields']['分享链接'] = 'https://pan.baidu.com/netdisk/share?surl=other'
        with self.assertRaises(ValueError):
            register_response(self.store, self.request, self.envelope(), True)

    def test_register_failure_recovers_without_create_share(self):
        update = self.store.update
        self.store.update = lambda *a: (_ for _ in ()).throw(RuntimeError('temporary Feishu failure'))
        with self.assertRaises(RuntimeError): register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(self.store.writes, ['create'])
        self.store.update = update
        register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(self.store.writes.count('create'), 1)
        self.assertEqual(self.client.calls, [])

    async def test_direct_share_registration_failure_recovers_without_reshare(self):
        update = self.store.update
        self.store.update = lambda *a: (_ for _ in ()).throw(RuntimeError('temporary Feishu failure'))
        with self.assertRaises(RuntimeError): await apply_share(self.client, self.store, self.request, True)
        self.store.update = update
        await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(sum(n == 'file_sharelink_set' for n, _ in self.client.calls), 1)

    def test_unknown_registration_create_is_not_repeated(self):
        self.store.create = lambda *a: (_ for _ in ()).throw(TimeoutError('create unknown'))
        with self.assertRaises(TimeoutError): register_response(self.store, self.request, self.envelope(), True)
        with self.assertRaisesRegex(ValueError, '未知'): register_response(self.store, self.request, self.envelope(), True)

    def test_standalone_null_associations_allow_registration_recovery(self):
        register_response(self.store, self.request, self.envelope(), True)
        self.store.rows[0]['fields'].update({'关联商品': None, '关联规格': None})
        result = register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(result['status'], 'registered-existing-response')
        self.assertEqual(self.store.writes.count('create'), 1)

    def test_stale_empty_read_is_rechecked_after_acquiring_lock(self):
        from contextlib import contextmanager
        original_lock = self.store.lock
        @contextmanager
        def lock(key):
            self.store.lock = original_lock
            register_response(self.store, self.request, self.envelope(), True)
            yield
        self.store.lock = lock
        register_response(self.store, self.request, self.envelope(), True)
        self.assertEqual(self.store.writes.count('create'), 1)

    async def test_invalid_category6_object_type_blocks_before_share(self):
        self.client.meta = {'fsid': 123456789012345678, 'path': '/资料/专题', 'category': 6}
        self.request['verified_object_type'] = 'unknown'
        with self.assertRaises(ValueError): await apply_share(self.client, self.store, self.request, True)
        self.assertEqual(self.store.writes, [])
        self.assertFalse(any(n == 'file_sharelink_set' for n, _ in self.client.calls))

    def test_import_wrong_identity_and_error_response_block(self):
        for field, value in [('account_id', 'other'), ('object_id', 'wrong'), ('path', '/wrong')]:
            envelope = self.envelope(); envelope[field] = value
            with self.assertRaises(ValueError): register_response(self.store, self.request, envelope, True)
        envelope = self.envelope(); envelope['response']['errno'] = 13998
        with self.assertRaises(ValueError): register_response(self.store, self.request, envelope, True)
        self.assertEqual(self.store.writes, [])

    def test_short_link_bare_id_and_malformed_url_not_accepted(self):
        for link in [
            'example',
            'https://pan.baidu.com/netdisk/share',
            'https://pan.baidu.com:443/netdisk/share?surl=abc',
            'https://pan.baidu.com/netdisk/share?surl=' + 'a' * 256,
            'https://pan.baidu.com/netdisk/share?surl=abc&pwd=other',
            'https://pan.baidu.com/netdisk/share?surl=abc&from=extra',
            'https://pan.baidu.com/s/1abc?pwd=other',
            'https://pan.baidu.com/s/1abc?from=extra',
            'https://evil.test/s/a',
            'https://pan.baidu.com/s/a\n提取码6666',
        ]:
            with self.assertRaises(ValueError): share_result({'errno': 0, 'data': {'link': link, 'pwd': '6666', 'period': 0}}, '6666', 0)
        self.assertEqual(share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/s/a?pwd=6666', 'pwd': '6666', 'period': 0}}, '6666', 0), 'https://pan.baidu.com/s/a?pwd=6666')
        self.assertEqual(share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/s/1a', 'pwd': 6666, 'period': 0}}, '6666', 0), 'https://pan.baidu.com/s/1a?pwd=6666')
        self.assertEqual(share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=AbC_123', 'pwd': '6666', 'period': 0}}, '6666', 0), 'https://pan.baidu.com/s/1AbC_123?pwd=6666')
        self.assertEqual(share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/unsupported/path', 'short_url': 'https://pan.baidu.com/s/1AbC_123', 'pwd': '6666', 'period': 0}}, '6666', 0), 'https://pan.baidu.com/s/1AbC_123?pwd=6666')
        self.assertEqual(share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=AbC_123&from=legacy', 'pwd': '6666', 'period': 0}}, '6666', 0, allow_from_param=True), 'https://pan.baidu.com/s/1AbC_123?pwd=6666')
        with self.assertRaises(ValueError):
            share_result({'errno': 0, 'data': {'link': 'https://pan.baidu.com/s/1First', 'short_url': 'https://pan.baidu.com/s/1Second', 'pwd': '6666', 'period': 0}}, '6666', 0)


class NetdiskDoctorTests(unittest.TestCase):
    def _run_doctor(self, env_updates, lark_found=True):
        import contextlib, io, json, os
        from unittest.mock import patch
        import netdisk
        buf = io.StringIO()
        with patch.dict(os.environ, env_updates, clear=False), \
             patch.object(netdisk, '_lark_cli_available', return_value=lark_found), \
             patch.object(sys, 'argv', ['netdisk.py', 'doctor']), \
             contextlib.redirect_stdout(buf):
            code = netdisk.main()
        return code, json.loads(buf.getvalue()), buf.getvalue()

    def test_doctor_rejects_missing_and_short_tokens_and_reports_lark(self):
        code, data, _ = self._run_doctor({'BAIDU_NETDISK_ACCESS_TOKEN': ''}, lark_found=False)
        self.assertEqual(code, 2)
        self.assertEqual(data['status'], 'authorization-required')
        self.assertFalse(data['token_format_ok'])
        self.assertFalse(data['lark_cli_installed'])
        self.assertIn('lark-cli', data['lark_cli_note'])

        code, data, raw = self._run_doctor({'BAIDU_NETDISK_ACCESS_TOKEN': 'short_tok'}, lark_found=True)
        self.assertEqual(code, 2)
        self.assertEqual(data['status'], 'invalid-credential-format')
        self.assertFalse(data['token_format_ok'])
        self.assertNotIn('short_tok', raw)
        self.assertTrue(data['lark_cli_installed'])

        valid_token = '121.valid_example_token_0123456789abcdef'
        code, data, raw = self._run_doctor({'BAIDU_NETDISK_ACCESS_TOKEN': valid_token}, lark_found=True)
        self.assertEqual(code, 0)
        self.assertEqual(data['status'], 'credential-present-not-yet-verified')
        self.assertTrue(data['token_format_ok'])
        self.assertNotIn(valid_token, raw)


if __name__ == '__main__': unittest.main()
