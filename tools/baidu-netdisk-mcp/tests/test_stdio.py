from pathlib import Path
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError
import sys


class StdioProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_process_handshake_and_missing_credential_error(self):
        source = Path(__file__).resolve().parents[1] / 'server.py'
        parameters = StdioServerParameters(command=sys.executable, args=[str(source)], env={})
        async with stdio_client(parameters) as streams:
            async with ClientSession(*streams) as session:
                result = await session.initialize()
                self.assertEqual(result.serverInfo.name, 'baidu-netdisk-direct')
                with self.assertRaises(McpError) as caught:
                    await session.list_tools()
                self.assertIn('BAIDU_NETDISK_ACCESS_TOKEN', str(caught.exception))


if __name__ == '__main__': unittest.main()
