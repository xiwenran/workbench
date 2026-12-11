from contextlib import asynccontextmanager
import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from mcp.types import CallToolResult, TextContent, Tool

SOURCE = Path(__file__).resolve().parents[1] / 'server.py'
spec = importlib.util.spec_from_file_location('baidu_direct_server', SOURCE)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
FAKE_TOKEN = 'synthetic-token-for-offline-tests'


class FakeSession:
    def __init__(self):
        self.calls = []
        self.error = None
        self.tools = [Tool(name='user_info', inputSchema={'type': 'object'}),
            Tool(name='file_meta', inputSchema={'type': 'object', 'properties': {
                'fsids': {'type': 'array', 'items': {'type': 'integer'}}}, 'required': ['fsids']}),
            Tool(name='file_sharelink_set', inputSchema={'type': 'object', 'properties': {
                'fsid_list': {'type': 'string'}, 'period': {'type': 'integer'}, 'pwd': {'type': 'string'}},
                'required': ['fsid_list', 'period', 'pwd']}),
            Tool(name='file_del', inputSchema={'type': 'object'})]

    async def list_tools(self, cursor=None):
        return SimpleNamespace(tools=self.tools, nextCursor=None)

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if self.error:
            raise self.error
        return CallToolResult(content=[TextContent(type='text', text='{"ok":true}')])

    @asynccontextmanager
    async def connect(self, token):
        yield self


class ConnectionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {bridge.TOKEN_ENV: FAKE_TOKEN})
        self.env.start(); self.addCleanup(self.env.stop)
        self.remote = FakeSession()

    async def test_catalog_only_exposes_selected_official_tools(self):
        tools = await bridge.list_official_tools(self.remote.connect)
        by_name = {t.name: t for t in tools}
        self.assertNotIn('file_del', by_name)
        self.assertTrue(by_name['user_info'].annotations.readOnlyHint)
        self.assertFalse(by_name['file_sharelink_set'].annotations.readOnlyHint)

    async def test_array_arguments_remain_arrays(self):
        values = [947673170691486]
        result = await bridge.call_official_tool('file_meta', {'fsids': values}, self.remote.connect)
        self.assertFalse(result.isError)
        self.assertEqual(self.remote.calls, [('file_meta', {'fsids': values})])

    async def test_stringified_array_does_not_reach_official_tool(self):
        result = await bridge.call_official_tool('file_meta', {'fsids': '[1]'}, self.remote.connect)
        self.assertTrue(result.isError); self.assertEqual(self.remote.calls, [])

    async def test_share_has_requested_defaults_and_does_not_mutate_input(self):
        arguments = {'fsid_list': '["123"]'}
        await bridge.call_official_tool('file_sharelink_set', arguments, self.remote.connect)
        self.assertEqual(self.remote.calls[0][1], {'fsid_list': '["123"]', 'period': 0, 'pwd': '6666'})
        self.assertEqual(arguments, {'fsid_list': '["123"]'})

    async def test_explicit_share_parameters_are_preserved(self):
        await bridge.call_official_tool('file_sharelink_set', {'fsid_list': '["123"]', 'period': 30, 'pwd': 'abcd'}, self.remote.connect)
        self.assertEqual(self.remote.calls[0][1]['period'], 30)

    async def test_unknown_write_is_not_retried_or_leaked(self):
        self.remote.error = TimeoutError('https://example.invalid/?access_token=' + FAKE_TOKEN)
        result = await bridge.call_official_tool('file_sharelink_set', {'fsid_list': '["123"]'}, self.remote.connect)
        self.assertTrue(result.isError)
        self.assertEqual(len(self.remote.calls), 1)
        self.assertIn('unknown-share-result', result.content[0].text)
        self.assertNotIn(FAKE_TOKEN, result.model_dump_json())

    async def test_other_tools_are_blocked_before_remote_call(self):
        result = await bridge.call_official_tool('file_del', {}, self.remote.connect)
        self.assertTrue(result.isError); self.assertEqual(self.remote.calls, [])

    async def test_missing_tool_is_reported_without_guessing(self):
        self.remote.tools = []
        result = await bridge.call_official_tool('user_info', {}, self.remote.connect)
        self.assertTrue(result.isError); self.assertEqual(self.remote.calls, [])
        with self.assertRaises(ValueError):
            await bridge.list_official_tools(self.remote.connect)

    def test_official_callback_url_is_accepted_only_in_local_configuration(self):
        self.assertEqual(bridge.access_token('https://openapi.baidu.com/oauth/2.0/login_success#access_token=' + FAKE_TOKEN + '&scope=netdisk'), FAKE_TOKEN)
        with self.assertRaises(bridge.ConfigurationError):
            bridge.access_token('https://example.invalid/#access_token=' + FAKE_TOKEN)

    def test_missing_credential_is_actionable(self):
        with self.assertRaises(bridge.ConfigurationError):
            bridge.access_token('')
        with self.assertRaises(bridge.ConfigurationError):
            bridge.access_token('https://openapi.baidu.com/oauth/2.0/login_success#scope=netdisk')

    def test_redaction_removes_credentials_from_nested_results(self):
        value = {'access_token': FAKE_TOKEN, 'nested': [{'text': 'url?access_token=' + FAKE_TOKEN}]}
        clean = bridge.redact(value, FAKE_TOKEN)
        self.assertNotIn(FAKE_TOKEN, str(clean))

    async def test_share_result_normalizes_mcp_link_to_autofill_short_url(self):
        import json
        async def call_tool(name, arguments):
            self.remote.calls.append((name, arguments))
            body = {'errno': 0, 'data': {'link': 'https://pan.baidu.com/netdisk/share?surl=AbC_123', 'pwd': '6666', 'period': 0}}
            return CallToolResult(content=[TextContent(type='text', text=json.dumps(body, ensure_ascii=False))], structuredContent=body)
        self.remote.call_tool = call_tool
        result = await bridge.call_official_tool('file_sharelink_set', {'fsid_list': '["123"]'}, self.remote.connect)
        self.assertFalse(result.isError)
        parsed = json.loads(result.content[0].text)
        self.assertEqual(parsed['data']['link'], 'https://pan.baidu.com/s/1AbC_123?pwd=6666')
        self.assertEqual(parsed['data']['raw_link'], 'https://pan.baidu.com/netdisk/share?surl=AbC_123')
        self.assertEqual(result.structuredContent['data']['link'], 'https://pan.baidu.com/s/1AbC_123?pwd=6666')

    async def test_share_result_does_not_override_conflicting_candidates_or_pwd(self):
        import json
        for body in [
            {'errno': 0, 'data': {'link': 'https://pan.baidu.com/s/1First', 'short_url': 'https://pan.baidu.com/s/1Second', 'pwd': '6666'}},
            {'errno': 0, 'data': {'link': 'https://pan.baidu.com/s/1First?pwd=other', 'short_url': 'https://pan.baidu.com/s/1First', 'pwd': '6666'}},
        ]:
            async def call_tool(name, arguments, payload=body):
                self.remote.calls.append((name, arguments))
                return CallToolResult(content=[TextContent(type='text', text=json.dumps(payload, ensure_ascii=False))], structuredContent=payload)
            self.remote.call_tool = call_tool
            result = await bridge.call_official_tool('file_sharelink_set', {'fsid_list': '["123"]'}, self.remote.connect)
            parsed = json.loads(result.content[0].text)
            self.assertEqual(parsed['data']['link'], body['data']['link'])
            self.assertNotIn('raw_link', parsed['data'])


if __name__ == '__main__':
    unittest.main()
