"""可选本地MCP入口：一次本机配置，单条与批量共用进程凭据和请求池。"""
import asyncio
import json
import logging
import os
from pathlib import Path
import re

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from batch import run_batch, freeze_manifest, RequestPool
from netdisk import connect, RemoteFailure

logging.disable(logging.CRITICAL)
mcp = FastMCP('baidu-netdisk')
_pool = None
_objects = {}
_runs = {}


def pool():
    global _pool
    if _pool is None:
        count = int(os.environ.get('BAIDU_NETDISK_CONCURRENCY', '4'))
        if not 1 <= count <= 16: raise ValueError('并发配置应在1至16之间')
        _pool = RequestPool(count)
    return _pool


def location(run_id):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}', run_id):
        raise ValueError('run_id只使用字母、数字、短横线与下划线')
    root_value = os.environ.get('BAIDU_NETDISK_WORK_DIR')
    if not root_value: raise ValueError('先在本机配置BAIDU_NETDISK_WORK_DIR')
    if not Path(root_value).expanduser().is_absolute(): raise ValueError('工作目录须使用本机绝对路径')
    root = Path(root_value).expanduser().resolve()
    target = (root / 'runs' / run_id).resolve()
    if root not in target.parents: raise ValueError('运行目录不在工作目录内')
    return root, target


def failure(error):
    if isinstance(error, RemoteFailure):
        return {'status': 'remote-failure', 'errno': error.code, 'request_id': error.request_id}
    return {'status': 'blocked', 'message': '本机配置、授权、任务或断点尚未确认；不回显原始异常，请核对任务状态'}


async def read(name, arguments):
    try:
        async with pool().slot():
            async with connect() as client:
                return await client.call(name, arguments)
    except Exception as error:
        if isinstance(error, RemoteFailure) and error.code in (20012, 429):
            await pool().slow_down(error.retry_after)
        return failure(error)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def user_info() -> dict:
    """读取当前已授权账号；不输出凭据。"""
    return await read('user_info', {})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def get_quota() -> dict:
    """读取当前网盘容量。"""
    return await read('get_quota', {})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def file_list(dir: str = '/', page: int | None = None) -> dict:
    """读取指定目录，dir按官方约定URL编码，分页从1开始。"""
    return await read('file_list', {'dir': dir, **({'page': page} if page is not None else {})})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def file_meta(fsids: list[int]) -> dict:
    """读取文件ID数组对应的元数据。"""
    return await read('file_meta', {'fsids': fsids})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def file_keyword_search(key: str, dir: str = '/', page: str | None = None, num: str = '50') -> dict:
    """按文件名关键词搜索。"""
    return await read('file_keyword_search', {'key': key, 'dir': dir, 'num': num, **({'page': page} if page is not None else {})})


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
async def batch_plan(manifest: dict, run_id: str) -> dict:
    """只冻结本地任务清单并返回SHA256；不创建分享、不写飞书。"""
    try:
        _, target = location(run_id)
        async with _runs.setdefault(run_id, asyncio.Lock()):
            digest = freeze_manifest(manifest, target)
        return {'status': 'plan', 'run_id': run_id, 'manifest_sha256': digest,
                'run_directory': str(target), 'manifest_file': str(target / 'manifest.json'),
                'account_id': manifest['account_id'], 'tasks': len(manifest['items']),
                'concurrency': manifest.get('concurrency', 4), 'requires_user_authorization': True}
    except Exception as error:
        return failure(error)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False))
async def batch_execute(manifest: dict, run_id: str, expected_manifest_sha256: str, apply: bool = False) -> dict:
    """执行已授权且匹配冻结SHA的分享清单；未知提交停止重发；仅返回交接结果，不写飞书。"""
    try:
        root, target = location(run_id)
        if not apply: return await batch_plan(manifest, run_id)
        async with _runs.setdefault(run_id, asyncio.Lock()):
            rows = await run_batch(manifest, target, True, expected_sha256=expected_manifest_sha256,
                                   shared_pool=pool(), object_locks=_objects, ledger_directory=root / 'ledger')
        return {'version': 1, 'run_id': run_id, 'account_id': manifest['account_id'],
                'run_directory': str(target), 'results_file': str(target / 'results.json'),
                'manifest_sha256': expected_manifest_sha256, 'results': rows}
    except Exception as error:
        return failure(error)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False))
async def share_file(account_id: str, object_id: str, path: str, object_type: str, run_id: str,
                     password: str = '6666', period_days: int = 0) -> dict:
    """为明确授权的单个对象分享；与批工具共用账号对象断点，默认提取码6666、period0。"""
    manifest = {'account_id': account_id, 'items': [{'task_id': 'single', 'object_id': object_id,
                'path': path, 'object_type': object_type, 'password': password, 'period_days': period_days}]}
    planned = await batch_plan(manifest, run_id)
    if planned.get('status') != 'plan': return planned
    return await batch_execute(manifest, run_id, planned['manifest_sha256'], True)


if __name__ == '__main__':
    mcp.run(transport='stdio')
