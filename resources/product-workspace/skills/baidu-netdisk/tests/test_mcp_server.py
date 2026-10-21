import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import mcp_server as server
from batch import run_batch
from netdisk import access_token
from test_batch import Factory, manifest


class ServerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.env = patch.dict(os.environ, {'BAIDU_NETDISK_WORK_DIR': self.temp.name, 'BAIDU_NETDISK_CONCURRENCY': '4'})
        self.env.start(); self.addCleanup(self.env.stop)
        server._pool = None; server._objects.clear(); server._runs.clear()
        self.factory = Factory()

    async def invoke(self, value, run_id):
        planned = await server.batch_plan(value, run_id)
        self.assertEqual(planned['manifest_file'], str(Path(planned['run_directory']) / 'manifest.json'))
        return await server.batch_execute(value, run_id, planned['manifest_sha256'], True)

    async def test_multiple_batches_share_one_global_request_pool(self):
        async def execute(*args, **kwargs):
            return await run_batch(*args, client_factory=self.factory, **kwargs)
        a, b = manifest(8), manifest(8)
        for item in b['items']:
            item['object_id'] = str(int(item['object_id']) + 20); item['path'] = '/资料/' + item['object_id']
        with patch.object(server, 'run_batch', execute):
            results = await asyncio.gather(self.invoke(a, 'one'), self.invoke(b, 'two'))
        self.assertEqual(len(self.factory.client.shares), 16)
        self.assertLessEqual(self.factory.client.peak, 4)
        self.assertTrue(all(all(r['status'] == 'success' for r in result['results']) for result in results))
        self.assertTrue(all(Path(result['results_file']).is_file() for result in results))

    async def test_same_folder_across_runs_is_not_created_twice(self):
        async def execute(*args, **kwargs):
            return await run_batch(*args, client_factory=self.factory, **kwargs)
        with patch.object(server, 'run_batch', execute):
            results = await asyncio.gather(self.invoke(manifest(1), 'one'), self.invoke(manifest(1), 'two'))
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertTrue(all(r['results'][0]['status'] == 'success' for r in results))

    async def test_same_run_repeated_execute_reuses_ledger(self):
        async def execute(*args, **kwargs):
            return await run_batch(*args, client_factory=self.factory, **kwargs)
        with patch.object(server, 'run_batch', execute):
            await asyncio.gather(self.invoke(manifest(1), 'one'), self.invoke(manifest(1), 'one'))
        self.assertEqual(self.factory.client.shares, ['1'])
        self.assertEqual(self.factory.connections, 1)

    def test_official_callback_is_parsed_locally_only(self):
        self.assertEqual(access_token('https://openapi.baidu.com/oauth/2.0/login_success#access_token=example'), 'example')
        for url in ['https://evil.test/#access_token=example', 'http://openapi.baidu.com/#access_token=example',
                    'https://openapi.baidu.com/#code=example']:
            with self.assertRaises(ValueError): access_token(url)

    async def test_stdio_handshake_and_no_credential_error_are_safe(self):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        program = str(Path(__file__).resolve().parents[1] / 'scripts' / 'mcp_server.py')
        params = StdioServerParameters(command=sys.executable, args=[program],
                                       env={'BAIDU_NETDISK_ACCESS_TOKEN': '', 'BAIDU_NETDISK_WORK_DIR': self.temp.name})
        async with stdio_client(params) as streams:
            async with ClientSession(*streams) as session:
                await session.initialize()
                tools = await session.list_tools()
                self.assertEqual({t.name for t in tools.tools}, {'user_info', 'get_quota', 'file_list', 'file_meta',
                                  'file_keyword_search', 'share_file', 'batch_plan', 'batch_execute'})
                result = await session.call_tool('user_info', {})
                text = '\n'.join(c.text for c in result.content if hasattr(c, 'text'))
                self.assertIn('blocked', text)
                self.assertNotIn('access_token=', text)
                planned = await session.call_tool('batch_plan', {'manifest': manifest(1), 'run_id': 'stdio-plan'})
                data = planned.structuredContent or json.loads(planned.content[0].text)
                self.assertEqual(data['status'], 'plan')


if __name__ == '__main__': unittest.main()
