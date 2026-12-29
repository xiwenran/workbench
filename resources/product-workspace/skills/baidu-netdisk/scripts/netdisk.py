"""百度官方 MCP 客户端。凭据只从进程环境读取，不写配置或输出。"""
import argparse
import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
import json
import logging
import os
import re
from pathlib import Path
import shutil
import sys
from urllib.parse import urlencode, urlsplit, parse_qs

READ_TOOLS = {'user_info', 'get_quota', 'file_list', 'file_meta', 'file_keyword_search', 'file_semantics_search'}
ENDPOINT = 'https://mcp-pan.baidu.com/sse'
MIN_TOKEN_LENGTH = 16


class RemoteFailure(RuntimeError):
    """仅明确的服务端失败；超时、非JSON和断线均不归到这里。"""
    def __init__(self, value):
        self.code = value.get('errno', value.get('error_code'))
        self.request_id = value.get('request_id')
        self.retry_after = value.get('retry_after')
        super().__init__('官方接口明确返回失败')


def failure_code(value):
    return next((value[k] for k in ('errno', 'error_code') if type(value.get(k)) is int and value[k] != 0), None)


def payload(result):
    if result.isError:
        for c in result.content:
            text = getattr(c, 'text', '')
            candidates = [text]
            match = re.search(r'response\.body:\s*(\{)', text)
            if match:
                candidates.append(text[match.start(1):])
            for candidate in candidates:
                try:
                    value, _ = json.JSONDecoder().raw_decode(candidate)
                except (ValueError, TypeError):
                    continue
                if isinstance(value, dict) and failure_code(value) is not None:
                    value = {**value, 'errno': failure_code(value)}
                    raise RemoteFailure(value)
        raise RuntimeError('百度接口返回错误，未确认的写操作应先核对登记')
    value = getattr(result, 'structuredContent', None)
    if value is None:
        texts = [c.text for c in result.content if getattr(c, 'type', None) == 'text']
        if len(texts) != 1:
            raise ValueError('官方返回不是唯一 JSON 结果')
        value = json.loads(texts[0])
    if not isinstance(value, dict):
        raise ValueError('官方返回结构不是对象')
    if failure_code(value) is not None:
        raise RemoteFailure({**value, 'errno': failure_code(value)})
    if (value.get('success') is False or any(k in value and (type(value[k]) is not int or value[k] != 0)
                                              for k in ('errno', 'error_code'))):
        raise RuntimeError('官方响应没有明确成功或明确业务失败，结果待核对')
    return value


class OfficialClient:
    def __init__(self, session, tools):
        self.session, self.tools = session, tools

    async def call(self, name, arguments):
        if name not in READ_TOOLS | {'file_sharelink_set'} or name not in self.tools:
            raise ValueError('工具未开放或官方未返回该工具')
        from jsonschema.validators import validator_for
        schema = self.tools[name].inputSchema
        try:
            validator_for(schema)(schema).validate(arguments)
        except Exception as error:
            raise ValueError('参数与官方实时 schema 不匹配；分享有效期不支持时停止，不降级') from error
        return payload(await self.session.call_tool(name, arguments=arguments))


@asynccontextmanager
async def connect(token=None):
    # SDK 异常可能包含带凭据的 URL，因此禁用其日志，最外层只返回固定错误。
    logging.disable(logging.CRITICAL)
    token = access_token(token)
    from mcp import ClientSession
    from mcp.client.sse import sse_client
    async with sse_client(ENDPOINT + '?' + urlencode({'access_token': token}), timeout=15, sse_read_timeout=60) as streams:
        async with ClientSession(*streams, read_timeout_seconds=timedelta(seconds=60)) as session:
            await session.initialize()
            tools, cursor = {}, None
            while True:
                page = await session.list_tools(cursor=cursor)
                for tool in page.tools:
                    if tool.name in tools:
                        raise ValueError('官方工具重名')
                    tools[tool.name] = tool
                cursor = page.nextCursor
                if not cursor:
                    break
            yield OfficialClient(session, tools)


def access_token(value=None):
    value = value if value is not None else os.environ.get('BAIDU_NETDISK_ACCESS_TOKEN', '')
    if not isinstance(value, str) or not value.strip():
        raise PermissionError('尚未配置百度官方授权；不要把凭据发进聊天')
    value = value.strip()
    if '://' in value:
        parsed = urlsplit(value)
        if parsed.scheme != 'https' or parsed.hostname != 'openapi.baidu.com' or parsed.username or parsed.password:
            raise ValueError('只接受百度官方成功返回网址或纯Token')
        params = parse_qs(parsed.fragment or parsed.query)
        values = params.get('access_token', [])
        if len(values) != 1 or not values[0]: raise ValueError('返回网址缺少唯一access_token')
        value = values[0]
    if any(c.isspace() for c in value): raise ValueError('授权值格式不完整')
    return value


def _lark_cli_available():
    env_path = os.environ.get('PATH', '')
    if os.name != 'nt':
        extras = [str(Path.home() / '.local' / 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
        parts = [p for p in env_path.split(os.pathsep) if p]
        for item in reversed(extras):
            if item not in parts:
                parts.insert(0, item)
        search_path = os.pathsep.join(parts)
    else:
        search_path = env_path or None
    return shutil.which('lark-cli', path=search_path) is not None


async def run(args):
    if args.command == 'doctor':
        from share_flow import machine_id
        raw_token = os.environ.get('BAIDU_NETDISK_ACCESS_TOKEN', '')
        token_format_ok = False
        token_issue = None
        if not isinstance(raw_token, str) or not raw_token.strip():
            status = 'authorization-required'
            token_issue = '未配置环境变量 BAIDU_NETDISK_ACCESS_TOKEN'
        else:
            try:
                parsed_token = access_token(raw_token)
                if len(parsed_token) < MIN_TOKEN_LENGTH:
                    status = 'invalid-credential-format'
                    token_issue = f'BAIDU_NETDISK_ACCESS_TOKEN 长度不足（至少 {MIN_TOKEN_LENGTH} 位，请填入完整官方 Token 或回调网址）'
                else:
                    status = 'credential-present-not-yet-verified'
                    token_format_ok = True
            except (PermissionError, ValueError) as error:
                status = 'invalid-credential-format'
                token_issue = str(error)
        lark_ok = _lark_cli_available()
        report = {
            'status': status,
            'token_format_ok': token_format_ok,
            'endpoint': ENDPOINT,
            'credential_in_output': False,
            'executor_id': machine_id(),
            'lark_cli_installed': lark_ok,
            'lark_cli_note': (
                '已检测到本机 lark-cli，可用于飞书分享登记'
                if lark_ok
                else '未检测到本机 lark-cli（可选：仅启用飞书分享登记或商品关联时需要）'
            ),
        }
        if token_issue:
            report['token_issue'] = token_issue
        return report
    if args.command == 'register':
        from share_flow import register_response, FeishuStore
        config = json.loads(Path(args.config).read_text(encoding='utf-8'))
        config['state_dir'] = str((Path(args.config).resolve().parent / config['state_dir']).resolve())
        return register_response(FeishuStore(config), json.loads(Path(args.request).read_text(encoding='utf-8')),
                                 json.loads(Path(args.response).read_text(encoding='utf-8')), args.apply)
    async with connect() as client:
        if args.command == 'schema':
            return {k: v.inputSchema for k, v in client.tools.items() if k in READ_TOOLS | {'file_sharelink_set'}}
        if args.command == 'read':
            if args.tool not in READ_TOOLS:
                raise ValueError('read 只允许目录、元数据、搜索和账号查询')
            return await client.call(args.tool, json.loads(args.arguments))
        from share_flow import apply_share, FeishuStore
        request = json.loads(Path(args.request).read_text(encoding='utf-8'))
        config = json.loads(Path(args.config).read_text(encoding='utf-8'))
        config['state_dir'] = str((Path(args.config).resolve().parent / config['state_dir']).resolve())
        return await apply_share(client, FeishuStore(config), request, args.apply)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('command', choices=['doctor', 'schema', 'read', 'share', 'register'])
    p.add_argument('--tool'); p.add_argument('--arguments', default='{}')
    p.add_argument('--config'); p.add_argument('--request'); p.add_argument('--response'); p.add_argument('--apply', action='store_true')
    args = p.parse_args()
    if args.command in ('share', 'register') and (not args.config or not args.request):
        p.error('share/register 需要 --config 和 --request')
    if args.command == 'register' and not args.response:
        p.error('register 需要 --response 成功响应及归属证据文件')
    try:
        result = asyncio.run(run(args))
        token = os.environ.get('BAIDU_NETDISK_ACCESS_TOKEN')
        output = json.dumps(result, ensure_ascii=False)
        if token:
            output = output.replace(token, '[REDACTED]')
        print(output)
        return 2 if result.get('status') in ('authorization-required', 'invalid-credential-format') else 0
    except PermissionError:
        print(json.dumps({'status': 'authorization-required', 'message': '请在本机配置百度官方授权，凭据不发到聊天'}, ensure_ascii=False))
    except (ValueError, RuntimeError) as error:
        print(json.dumps({'status': 'blocked', 'message': str(error)}, ensure_ascii=False))
    except Exception:
        print(json.dumps({'status': 'blocked', 'message': '接口或登记未确认。检查工具结构、授权与断点，不重复创建分享；详细异常未输出以保护凭据。'}, ensure_ascii=False))
    return 2


if __name__ == '__main__':
    sys.exit(main())
