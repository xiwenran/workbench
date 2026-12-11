"""一次MCP连接的有界批处理；成功结果交接与登记恢复均不重新分享。"""
import argparse
import asyncio
from contextlib import asynccontextmanager
import json
import hashlib
from pathlib import Path
from urllib.parse import quote, unquote
import uuid

from netdisk import connect, RemoteFailure
from share_flow import key_for, share_result, data_object, register_response, FeishuStore


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)


class RequestPool:
    def __init__(self, limit):
        self.limit, self.running = limit, 0
        self.condition = asyncio.Condition()

    @asynccontextmanager
    async def slot(self):
        async with self.condition:
            await self.condition.wait_for(lambda: self.running < self.limit)
            self.running += 1
        try:
            yield
        finally:
            async with self.condition:
                self.running -= 1
                self.condition.notify_all()

    async def slow_down(self, delay):
        async with self.condition:
            self.limit = 1
        if isinstance(delay, (float, int)) and not isinstance(delay, bool) and 0 < delay <= 86400:
            await asyncio.sleep(delay)


def validate_manifest(manifest):
    account, items = manifest.get('account_id'), manifest.get('items')
    limit = manifest.get('concurrency', 4)
    if not isinstance(account, str) or not account or not isinstance(items, list) or not items:
        raise ValueError('manifest需要明确账号和非空items')
    if type(limit) is not int or not 1 <= limit <= 16:
        raise ValueError('concurrency须为1至16的整数；这不是官方额度')
    ids, objects = set(), {}
    for item in items:
        task, oid, path = item.get('task_id'), item.get('object_id'), item.get('path')
        password = item.get('password', manifest.get('password', '6666'))
        days = item.get('period_days', manifest.get('period_days', 0))
        if (not isinstance(task, str) or not task or task in ids or not isinstance(oid, str)
                or not oid.isdigit() or not isinstance(path, str) or not path.startswith('/')
                or item.get('account_id', account) != account or item.get('object_type') not in ('文件夹', '文件')):
            raise ValueError('任务ID、账号、对象ID、路径或类型不明确')
        key_for(account, oid, password, days)
        identity = (path, password, days, item['object_type'])
        if oid in objects and objects[oid] != identity:
            raise ValueError('同一对象出现不同路径或分享参数，先核对')
        ids.add(task); objects[oid] = identity
    return account, items, limit


def freeze_manifest(manifest, directory):
    validate_manifest(manifest)
    encoded = json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    digest = hashlib.sha256(encoded.encode()).hexdigest()
    path = Path(directory) / 'manifest.json'
    if path.exists() and json.loads(path.read_text(encoding='utf-8')) != manifest:
        raise ValueError('运行目录已冻结另一份任务清单，请使用新run_id')
    if not path.exists(): save(path, manifest)
    return digest


async def run_batch(manifest, directory, apply=False, client_factory=connect, store=None, expected_sha256=None,
                    shared_pool=None, object_locks=None, ledger_directory=None, register_only=False):
    account, items, limit = validate_manifest(manifest)
    directory = Path(directory)
    # 同一运行目录排他，两个进程不能同时占用断点；锁不含凭据。
    lock_store = FeishuStore({'base_id': 'unused', 'share_table': 'unused', 'product_table': 'unused',
                             'sku_table': 'unused', 'state_dir': str(directory)})
    with lock_store.lock('batch-run'):
        if apply:
            frozen = directory / 'manifest.json'
            actual = hashlib.sha256(json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            if (not expected_sha256 or actual != expected_sha256 or not frozen.exists()
                    or json.loads(frozen.read_text(encoding='utf-8')) != manifest):
                raise ValueError('执行需匹配已经冻结的manifest及其SHA256')
        else:
            freeze_manifest(manifest, directory)
        return await _run(manifest, directory, account, items, RequestPool(limit), apply, client_factory, store,
                          shared_pool, object_locks, Path(ledger_directory) if ledger_directory else directory, register_only)


async def _run(manifest, directory, account, items, pool, apply, client_factory, store, shared_pool, object_locks, ledger_directory, register_only):
    results, locks = {}, object_locks if object_locks is not None else {}
    registration_lock = asyncio.Lock()
    imported = {}
    if register_only:
        if store is None: raise ValueError('仅登记需要registry-config')
        result_path = directory / 'results.json'
        if result_path.exists():
            previous = json.loads(result_path.read_text(encoding='utf-8'))
            expected = hashlib.sha256(json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            if previous.get('manifest_sha256') != expected or previous.get('account_id') != account:
                raise ValueError('交接结果不属于当前冻结清单和账号')
            imported = {row['task_id']: row for row in previous['results']}
    registry = await asyncio.to_thread(store.records) if store and not register_only else []
    if store and store.config.get('account_id') != account:
        raise ValueError('飞书登记配置与批任务账号不一致')

    def parameters(item):
        return item.get('password', manifest.get('password', '6666')), item.get('period_days', manifest.get('period_days', 0))

    def receipt(item, status, **extra):
        pwd, days = parameters(item)
        value = {'task_id': item['task_id'], 'account_id': account, 'object_id': item['object_id'],
                 'path': item['path'], 'object_type': item['object_type'], 'password': pwd,
                 'period_days': days, 'status': status,
                 **{k: item[k] for k in ('product_record', 'sku_record', 'expected_sku_name') if k in item}, **extra}
        results[item['task_id']] = value
        save(directory / 'results.json', {'version': 1, 'run_id': directory.name,
             'manifest_sha256': hashlib.sha256(json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest(),
             'account_id': account, 'results': list(results.values())})
        return value

    def state(item):
        pwd, days = parameters(item)
        key = key_for(account, item['object_id'], pwd, days)
        object_key = hashlib.sha256(json.dumps([account, item['object_id']], separators=(',', ':')).encode()).hexdigest()
        path = ledger_directory / ('share-' + object_key + '.json')
        value = json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
        if value and (value.get('account_id') != account or value.get('object_id') != item['object_id']
                      or value.get('path') != item['path'] or value.get('object_type') != item['object_type']
                      or value.get('password') != pwd or value.get('period_days') != days):
            raise ValueError('本地断点归属与当前任务不符')
        return key, path, value

    async def register(item, envelope, created=False):
        pwd, days = parameters(item)
        link = share_result(envelope['response'], pwd, days, allow_from_param=not created)
        if not store or not apply:
            return receipt(item, 'success', link=link, response=envelope['response'], created=created)
        request = {**item, 'password': pwd, 'period_days': days}
        try:
            async with registration_lock:
                registered = await asyncio.to_thread(register_response, store, request, envelope, True)
            return receipt(item, 'registered', link=link, response=envelope['response'], registration=registered, created=created)
        except Exception:
            return receipt(item, 'registration-pending', link=link, response=envelope['response'], created=created)

    if register_only:
        from registry_batch import register_many
        entries = []
        for item in items:
            _, _, prior = state(item)
            if not (prior and prior.get('response')): prior = imported.get(item['task_id'])
            if not (prior and prior.get('response')):
                receipt(item, 'not-shared', created=False, message='没有成功响应；仅登记模式不会创建分享')
                continue
            pwd, days = parameters(item)
            if any(prior.get(k) != value for k, value in (
                ('account_id', account), ('object_id', item['object_id']), ('path', item['path']),
                ('object_type', item['object_type']), ('password', pwd), ('period_days', days))):
                raise ValueError('交接结果对象归属或参数不匹配')
            entries.append({'task_id': item['task_id'], 'request': {**item, 'password': pwd, 'period_days': days}, 'envelope': prior})
        registered = await asyncio.to_thread(register_many, store, entries, apply)
        for entry in entries:
            item = next(i for i in items if i['task_id'] == entry['task_id'])
            value = registered[entry['task_id']]
            pwd, days = parameters(item)
            link = share_result(entry['envelope']['response'], pwd, days, allow_from_param=True)
            receipt(item, value['status'], link=link, response=entry['envelope']['response'],
                    **{k: v for k, v in value.items() if k != 'status'})
        return list(results.values())

    pending = []
    for item in items:
        key, _, prior = state(item)
        if register_only and not (prior and prior.get('response')):
            prior = imported.get(item['task_id'])
            if prior and prior.get('response'):
                pwd, days = parameters(item)
                if any(prior.get(k) != value for k, value in (
                    ('account_id', account), ('object_id', item['object_id']), ('path', item['path']),
                    ('object_type', item['object_type']), ('password', pwd), ('period_days', days))):
                    raise ValueError('交接结果的对象归属或参数不匹配')
        if prior and prior.get('response'):
            await register(item, prior)
            continue
        if prior and prior.get('status') == 'attempted':
            receipt(item, 'unknown', message='已发出过请求但未确认结果，停止重发')
            continue
        if register_only:
            receipt(item, 'not-shared', message='没有明确成功响应；仅登记模式不会创建分享')
            continue
        matches = [r for r in registry if r['fields'].get('分享唯一键') == key or (
            str(r['fields'].get('网盘账号标识')) == account and str(r['fields'].get('网盘对象ID')) == item['object_id'])]
        if matches:
            receipt(item, 'existing-requires-verification' if len(matches) == 1 else 'conflict',
                    share_records=[r['record_id'] for r in matches])
            continue
        pending.append(item)

    if not pending:
        return list(results.values())
    async with client_factory() as client:
        async def call(name, arguments):
            async def perform():
                try:
                    return await client.call(name, arguments)
                except RemoteFailure as error:
                    if error.code in (20012, 429):
                        if shared_pool is not None: await shared_pool.slow_down(None)
                        await pool.slow_down(error.retry_after)
                    raise
            async with pool.slot():
                if shared_pool is not None:
                    async with shared_pool.slot(): return await perform()
                return await perform()

        info = data_object(await call('user_info', {}))
        if str(info.get('uk')) != account:
            raise ValueError('实际百度账号与manifest不符，未创建分享')

        async def process(item):
            lock = locks.setdefault((account, item['object_id']), asyncio.Lock())
            async with lock:
                key, path, prior = state(item)
                if prior and prior.get('response'):
                    return await register(item, prior)
                if prior and prior.get('status') == 'attempted':
                    return receipt(item, 'unknown')
                attempted = False
                pwd, days = parameters(item)
                envelope = {'account_id': account, 'object_id': item['object_id'], 'path': item['path'],
                            'object_type': item['object_type'], 'password': pwd, 'period_days': days}
                try:
                    meta = data_object(await call('file_meta', {'fsids': [int(item['object_id'])]})).get('list')
                    if (not isinstance(meta, list) or len(meta) != 1 or str(meta[0].get('fsid')) != item['object_id']
                            or unquote(meta[0].get('path', '')) != item['path']):
                        raise ValueError('对象元数据不匹配')
                    node = meta[0]
                    if item['object_type'] == '文件夹':
                        if node.get('isdir') != 1:
                            if node.get('category') != 6: raise ValueError('对象不是已核对的文件夹')
                            children = data_object(await call('file_list', {'dir': quote(item['path'], safe='')})).get('list')
                            if not isinstance(children, list) or not children or any(
                                not unquote(c.get('path', '')).startswith(item['path'].rstrip('/') + '/') for c in children):
                                raise ValueError('分类不明或空目录，需额外核对目录类型')
                    elif node.get('isdir') == 1 or (node.get('isdir') is None and node.get('category') == 6):
                        raise ValueError('文件类型不明确')
                    if not apply:
                        return receipt(item, 'plan')
                    pwd, days = parameters(item)
                    save(path, {**envelope, 'status': 'attempted'})
                    attempted = True
                    response = await call('file_sharelink_set', {'fsid_list': json.dumps([item['object_id']]), 'period': days, 'pwd': pwd})
                    if not isinstance(response, dict) or response.get('errno') != 0:
                        raise RuntimeError('分享结果未确认')
                    envelope.update(status='response-received', response=response)
                    save(path, envelope)
                    share_result(response, pwd, days)
                    envelope.update(status='success', response=response)
                    save(path, envelope)
                    return await register(item, envelope, created=True)
                except RemoteFailure as error:
                    value = {**envelope, 'status': 'rate-limited' if error.code in (20012, 429) else 'failed',
                             'errno': error.code, 'request_id': error.request_id}
                    if attempted: save(path, value)
                    return receipt(item, value['status'], errno=error.code, request_id=error.request_id)
                except Exception:
                    return receipt(item, 'unknown' if attempted else 'blocked', message='核对或接口未确认；不自动重复创建')

        # 分享调用可并发，飞书登记在请求完成后串行执行。
        await asyncio.gather(*(process(item) for item in pending))
    return list(results.values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', required=True); parser.add_argument('--run-dir', required=True)
    parser.add_argument('--apply', action='store_true'); parser.add_argument('--registry-config')
    parser.add_argument('--expected-manifest-sha256')
    parser.add_argument('--register-only', action='store_true')
    args = parser.parse_args()
    try:
        manifest = json.loads(Path(args.manifest).read_text(encoding='utf-8'))
        store = None
        if args.registry_config:
            location = Path(args.registry_config).resolve()
            config = json.loads(location.read_text(encoding='utf-8'))
            config['state_dir'] = str((location.parent / config['state_dir']).resolve())
            store = FeishuStore(config)
        rows = asyncio.run(run_batch(manifest, args.run_dir, args.apply, store=store,
                         expected_sha256=args.expected_manifest_sha256, register_only=args.register_only))
        print(json.dumps({'tasks': len(rows), 'manifest_sha256': freeze_manifest(manifest, args.run_dir), 'statuses': {s: sum(r['status'] == s for r in rows) for s in sorted({r['status'] for r in rows})}}, ensure_ascii=False))
        return 0 if all(r['status'] in ('success', 'registered', 'plan') for r in rows) else 2
    except Exception:
        print(json.dumps({'status': 'blocked', 'message': '配置、授权或断点未确认，请核对本机状态；未输出原始异常以保护凭据'}, ensure_ascii=False))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
