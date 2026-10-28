"""Codex STDIO 与百度官方 SSE MCP 的兼容连接器；不处理登录或保存凭据。"""
import argparse
import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
import json
import logging
import os
from urllib.parse import parse_qs, quote, quote_plus, urlencode, urlsplit

from jsonschema.validators import validator_for
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, TextContent, ToolAnnotations

ENDPOINT = 'https://mcp-pan.baidu.com/sse'
TOKEN_ENV = 'BAIDU_NETDISK_ACCESS_TOKEN'
READ_TOOLS = {'user_info', 'file_list', 'file_meta', 'file_keyword_search', 'get_quota'}
ALLOWED_TOOLS = READ_TOOLS | {'file_sharelink_set'}
INSTRUCTIONS = ('连接百度官方 MCP。先只读核对账号与资料目录。创建分享前核对文件夹、商品规格和既有分享登记；'
                '默认永久有效（period=0）、提取码6666。完整URL和实际提取码分开保存。'
                '分享提交结果未知时先核对，不重复创建；凭据只在本机配置，不输出到聊天或文件。')


class ConfigurationError(ValueError):
    pass


def access_token(value=None):
    value = (os.environ.get(TOKEN_ENV, '') if value is None else value).strip()
    # 本机配置允许填纯Token或百度官方授权返回的完整网址，二者都不回显。
    if value.startswith('openapi.baidu.com/'):
        value = 'https://' + value
    if '://' in value:
        url = urlsplit(value)
        if url.scheme != 'https' or url.hostname != 'openapi.baidu.com':
            raise ConfigurationError('请在MCP环境变量中填访问凭据，或百度官方授权成功后的返回网址。')
        values = parse_qs(url.fragment or url.query).get('access_token', [])
        value = values[0] if len(values) == 1 else ''
    if len(value) < 16 or any(c.isspace() for c in value):
        raise ConfigurationError('未配置有效访问凭据。请在Codex的MCP环境变量中填写 ' + TOKEN_ENV + '，不要发到聊天。')
    return value


def redact(value, token):
    if isinstance(value, str):
        for secret in {token, quote(token, safe=''), quote_plus(token)}:
            value = value.replace(secret, '[REDACTED]')
        return value
    if isinstance(value, list):
        return [redact(v, token) for v in value]
    if isinstance(value, dict):
        return {k: '[REDACTED]' if k.lower() in ('access_token', 'refresh_token', 'client_secret', 'secretkey')
                else redact(v, token) for k, v in value.items()}
    return value


def failure(error, *, write_attempted=False):
    if write_attempted:
        message = '分享调用结果未确认。先核对百度后台和既有登记，不重复创建分享。'
    elif isinstance(error, ConfigurationError):
        message = str(error)
    elif isinstance(error, ValueError):
        message = str(error)
    else:
        # SDK异常可能带含凭据的URL，仅报告类型和HTTP状态，不输出原异常文本。
        message = '百度官方连接未完成；检查本机授权、网络及代理，保留现有分享记录。'
    response = getattr(error, 'response', None)
    payload = {'status': 'unknown-share-result' if write_attempted else 'blocked', 'message': message,
               'error_type': type(error).__name__}
    if response is not None:
        payload['http_status'] = response.status_code
    return CallToolResult(isError=True, content=[TextContent(type='text', text=json.dumps(payload, ensure_ascii=False))])


@asynccontextmanager
async def remote(token):
    url = ENDPOINT + '?' + urlencode({'access_token': token})
    async with sse_client(url, timeout=15, sse_read_timeout=60) as streams:
        async with ClientSession(*streams, read_timeout_seconds=timedelta(seconds=60)) as session:
            await session.initialize()
            yield session


async def catalog(session):
    tools, seen_cursors = {}, set()
    cursor = None
    while True:
        result = await session.list_tools(cursor=cursor)
        for tool in result.tools:
            if tool.name in tools:
                raise ValueError('百度返回重复工具名称，停止使用本轮工具清单。')
            tools[tool.name] = tool
        cursor = result.nextCursor
        if not cursor:
            break
        if cursor in seen_cursors:
            raise ValueError('百度工具分页游标重复，停止读取。')
        seen_cursors.add(cursor)
    return {name: tool for name, tool in tools.items() if name in ALLOWED_TOOLS}


async def list_official_tools(remote_factory=remote):
    token = access_token()
    async with remote_factory(token) as session:
        tools = await catalog(session)
        if not tools:
            raise ValueError('百度未返回可用工具；授权可能未生效，不能将空工具清单当作连接成功。')
        output = []
        for name, tool in tools.items():
            data = redact(tool.model_dump(exclude_none=True), token)
            data['annotations'] = ToolAnnotations(readOnlyHint=name in READ_TOOLS,
                destructiveHint=False, idempotentHint=name in READ_TOOLS, openWorldHint=True).model_dump()
            output.append(type(tool).model_validate(data))
        return output


async def call_official_tool(name, arguments, remote_factory=remote):
    if name not in ALLOWED_TOOLS:
        return failure(ValueError('此连接器只开放账号、目录、文件元数据、关键词搜索、容量及创建分享工具。'))
    write_attempted = False
    token = None
    try:
        token = access_token()
        if not isinstance(arguments, dict):
            raise ValueError('工具参数需为对象；数组字段保持JSON数组，不改成单个数字或字符串。')
        arguments = dict(arguments)
        if name == 'file_sharelink_set':
            arguments.setdefault('period', 0)
            arguments.setdefault('pwd', '6666')
        async with remote_factory(token) as session:
            tools = await catalog(session)
            if name not in tools:
                raise ValueError('百度未向当前应用开放此工具。')
            schema = tools[name].inputSchema
            try:
                validator_for(schema)(schema).validate(arguments)
            except Exception as error:
                raise ValueError('参数与百度实时工具结构不符；请核对字段类型，不自动改动有效期或提取码。') from error
            write_attempted = name == 'file_sharelink_set'
            result = await session.call_tool(name, arguments=arguments)
            return CallToolResult.model_validate(redact(result.model_dump(exclude_none=True), token))
    except Exception as error:
        result = failure(error, write_attempted=write_attempted)
        return CallToolResult.model_validate(redact(result.model_dump(exclude_none=True), token)) if token else result


server = Server('baidu-netdisk-direct', instructions=INSTRUCTIONS)


@server.list_tools()
async def list_tools():
    try:
        return await list_official_tools()
    except Exception as error:
        if isinstance(error, ConfigurationError):
            raise ValueError(str(error)) from None
        raise ValueError('未取得百度官方工具清单；请检查该应用的授权与本机网络。') from None


@server.call_tool()
async def call_tool(name, arguments):
    return await call_official_tool(name, arguments)


async def serve():
    async with stdio_server() as streams:
        await server.run(*streams, server.create_initialization_options())


def main():
    logging.disable(logging.CRITICAL)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='只检查配置是否存在，不联网、不显示凭据')
    args = parser.parse_args()
    if args.check:
        try:
            access_token()
            status = 'configured-not-yet-verified'
        except ConfigurationError:
            status = 'credential-required'
        print(json.dumps({'status': status, 'credential_displayed': False, 'endpoint': ENDPOINT}, ensure_ascii=False))
        return
    asyncio.run(serve())


if __name__ == '__main__':
    main()
