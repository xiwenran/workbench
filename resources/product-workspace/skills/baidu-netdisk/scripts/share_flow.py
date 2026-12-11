"""以账号和对象 ID 登记分享；默认只读计划，创建结果未知不重试。"""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import shutil
import time
from urllib.parse import urlsplit, unquote, parse_qs
import uuid


def machine_id():
    return hashlib.sha256((platform.node() + ':' + str(uuid.getnode())).encode()).hexdigest()[:24]


def key_for(account, object_id, password, days):
    if not all(isinstance(v, str) and v for v in (account, object_id)):
        raise ValueError('账号和对象ID需为非空字符串')
    if not isinstance(password, str) or not re.fullmatch('[a-z0-9]{4}', password) or type(days) is not int or days < 0:
        raise ValueError('分享参数无效')
    return hashlib.sha256(json.dumps([account, object_id, password, days], separators=(',', ':')).encode()).hexdigest()


def normalize_share_url(link, password, *, allow_legacy_params=False, allow_from_param=False):
    if (not isinstance(link, str) or not isinstance(password, str)
            or not re.fullmatch(r'[A-Za-z0-9]{4}', password)
            or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in link)):
        raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
    try:
        parsed = urlsplit(link)
    except ValueError as error:
        raise ValueError('分享链接、有效期或提取码尚未核实，不交付') from error
    if (parsed.scheme != 'https' or parsed.netloc != 'pan.baidu.com'
            or parsed.username or parsed.password or parsed.fragment):
        raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
    query = parse_qs(parsed.query, keep_blank_values=True)
    if parsed.path.startswith('/s/'):
        short_id = parsed.path[3:]
        allowed = {'pwd', 'from'} if allow_from_param else {'pwd'}
        if (not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', short_id)
                or (not allow_legacy_params and not set(query) <= allowed)
                or ('pwd' in query and query['pwd'] != [password])):
            raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
        return f'https://pan.baidu.com/s/{short_id}?pwd={password}'
    if parsed.path == '/netdisk/share':
        surls = query.get('surl', [])
        allowed = {'surl', 'pwd', 'from'} if allow_from_param else {'surl', 'pwd'}
        if ((not allow_legacy_params and not set(query) <= allowed)
                or len(surls) != 1
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,255}', surls[0])
                or ('pwd' in query and query['pwd'] != [password])):
            raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
        return f'https://pan.baidu.com/s/1{surls[0]}?pwd={password}'
    raise ValueError('分享链接、有效期或提取码尚未核实，不交付')


def same_share_link(existing, canonical, password):
    if existing in (None, '', canonical):
        return True
    try:
        return normalize_share_url(existing, password, allow_legacy_params=True) == canonical
    except ValueError:
        return False


def share_result(value, password, days, *, allow_from_param=False):
    if value.get('errno', 0) != 0 or value.get('error_code', 0) != 0 or value.get('success') is False:
        raise ValueError('分享响应未确认成功')
    data = value.get('data', value)
    raw_pwd = data.get('pwd')
    if isinstance(raw_pwd, bool) or raw_pwd is None or str(raw_pwd) != password or str(data.get('period')) != str(days):
        raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
    normalized_candidates = []
    for candidate in ('link', 'short_url'):
        raw_link = data.get(candidate)
        if not isinstance(raw_link, str) or not raw_link.startswith('https://'):
            continue
        try:
            parsed = urlsplit(raw_link)
        except ValueError:
            continue
        if parsed.netloc == 'pan.baidu.com':
            query_pwds = parse_qs(parsed.query, keep_blank_values=True).get('pwd', [])
            if any(code != password for code in query_pwds):
                raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
        try:
            normalized_candidates.append(normalize_share_url(raw_link, password, allow_from_param=allow_from_param))
        except ValueError:
            continue
    if not normalized_candidates or len(set(normalized_candidates)) != 1:
        raise ValueError('分享链接、有效期或提取码尚未核实，不交付')
    return normalized_candidates[0]


def data_object(value):
    value = value.get('data', value)
    if not isinstance(value, dict):
        raise ValueError('接口数据不是对象')
    return value


async def apply_share(client, store, request, apply=False):
    account = data_object(await client.call('user_info', {})).get('uk')
    if type(account) not in (str, int) or str(account) != store.config.get('account_id'):
        raise ValueError('账号与配置不匹配，先只读确认账号')
    account = str(account)
    object_id, path = request.get('object_id'), request.get('path')
    if not isinstance(object_id, str) or not object_id.isdigit() or not isinstance(path, str) or not path.startswith('/'):
        raise ValueError('使用接口读回的对象ID与绝对路径，不根据同名文件猜配')
    password = request.get('password', store.config.get('password', '6666'))
    days = request.get('period_days', store.config.get('period_days', 0))
    key = key_for(account, object_id, password, days)
    # 按实时 schema 构造元数据入参，不把字符串 ID 转成浮点数。
    schema = client.tools['file_meta'].inputSchema
    prop = schema.get('properties', {}).get('fsids', {})
    if prop.get('type') == 'string':
        meta_args = {'fsids': json.dumps([int(object_id)])}
    elif prop.get('type') == 'array':
        meta_args = {'fsids': [int(object_id) if prop.get('items', {}).get('type') in ('integer', 'number') else object_id]}
    else:
        raise ValueError('file_meta 实时参数结构待适配，停止创建')
    rows = data_object(await client.call('file_meta', meta_args)).get('list')
    if not isinstance(rows, list) or len(rows) != 1 or str(rows[0].get('fsid')) != object_id or unquote(rows[0].get('path', '')) != path:
        raise ValueError('网盘对象身份或路径不匹配')
    kind = '文件夹' if rows[0].get('isdir') == 1 else '文件' if rows[0].get('isdir') == 0 else None
    if kind is None and rows[0].get('category') == 6:
        # category=6 也可能是「其他文件」，须由上游明确核对对象类型。
        kind = request.get('verified_object_type')
    if kind not in ('文件夹', '文件'):
        raise ValueError('官方元数据未给出明确文件/文件夹类型')
    matches = [r for r in store.records() if r['fields'].get('分享唯一键') == key]
    if len(matches) > 1:
        raise ValueError('分享登记重复，停止新建')
    if matches:
        journal = store.journal(key)
        if apply and journal and journal.get('envelope') and journal.get('status') != 'registered':
            return register_response(store, request, journal['envelope'], True)
        row = matches[0]
        return {'status': 'existing-requires-verification', 'record_id': row['record_id'],
                'message': '已有登记；不重新创建。当前官方工具尚未接入分享有效性查询，核验后再交付', 'created': False}
    share_args = {'fsid_list': json.dumps([object_id]), 'period': days, 'pwd': password}
    from jsonschema.validators import validator_for
    share_schema = client.tools['file_sharelink_set'].inputSchema
    try:
        validator_for(share_schema)(share_schema).validate(share_args)
    except Exception as error:
        raise ValueError('官方实时分享参数不支持请求值；不降级有效期或提取码') from error
    base = {'分享名称': path.rstrip('/').split('/')[-1], '分享唯一键': key, '网盘账号标识': account,
            '网盘对象ID': object_id, '网盘完整路径': path, '对象类型': kind, '提取码': password,
            '有效天数': days, '分享状态': '创建中', '请求ID': uuid.uuid4().hex}
    # 独立分享不要求商品；绑定规格时精确验证归属，不改发货字段。
    product, sku = request.get('product_record'), request.get('sku_record')
    if sku and not product:
        raise ValueError('关联规格时需明确商品记录')
    if product and not store.config.get('product_table') or sku and not store.config.get('sku_table'):
        raise ValueError('商品关联模式需配置对应商品表和规格表')
    if product:
        store.read(store.config['product_table'], product)
        base['关联商品'] = [{'id': product}]
    if sku:
        current = store.read(store.config['sku_table'], sku)
        if (not request.get('expected_sku_name') or current.get('规格名称') != request['expected_sku_name']
                or current.get('商品记录ID') != product or current.get('网盘对象ID') not in (None, '', object_id)):
            raise ValueError('规格归属或网盘对象绑定冲突')
        base['关联规格'] = [{'id': sku}]
    if not apply:
        return {'status': 'plan', 'share_key': key, 'path': path, 'password': password, 'period_days': days, 'created': False}
    if store.config.get('executor_id') != machine_id():
        raise ValueError('本机不是配置中的唯一分享执行机')
    store.validate_schema()
    with store.lock(key):
        # 重查缩小登记竞争窗口；团队仍需共用一个执行配置和唯一执行机。
        if any(r['fields'].get('分享唯一键') == key for r in store.records()):
            raise ValueError('已有登记，先核验，不重建')
        if store.journal(key) is not None:
            raise ValueError('本地存在未知结果断点，先核对，不重复创建')
        store.save_journal(key, {'status': 'reserving', 'request_id': base['请求ID']})
        rid = store.create(base)
        store.save_journal(key, {'status': 'create-attempted', 'record_id': rid})
        result = await client.call('file_sharelink_set', share_args)
        envelope = {'account_id': account, 'object_id': object_id, 'path': path, 'object_type': kind, 'response': result}
        store.save_journal(key, {'status': 'response-received', 'record_id': rid,
                                'envelope': envelope})
    registered = register_response(store, request, envelope, True)
    registered.update(status='created-and-registered', created=True)
    return registered


def register_response(store, request, envelope, apply=False):
    """登记已成功的原生 MCP 响应；此函数不持有百度客户端，不能创建分享。"""
    account, object_id, path = envelope.get('account_id'), envelope.get('object_id'), envelope.get('path')
    if (account != store.config.get('account_id') or object_id != request.get('object_id')
            or path != request.get('path') or not isinstance(path, str) or not path.startswith('/')
            or envelope.get('object_type') not in ('文件夹', '文件')):
        raise ValueError('成功响应的账号、对象ID、路径或对象类型与冻结请求不符')
    password = request.get('password', store.config.get('password', '6666'))
    days = request.get('period_days', store.config.get('period_days', 0))
    key = key_for(account, object_id, password, days)
    response = envelope.get('response')
    if not isinstance(response, dict) or response.get('errno') != 0:
        raise ValueError('导入需要明确 errno=0 的官方成功响应')
    link = share_result(response, password, days, allow_from_param=True)
    product, sku = request.get('product_record'), request.get('sku_record')
    if sku and not product:
        raise ValueError('关联规格需要商品记录')
    if product and not store.config.get('product_table') or sku and not store.config.get('sku_table'):
        raise ValueError('商品关联模式需配置对应商品表和规格表')
    if product:
        store.read(store.config['product_table'], product)
    if sku:
        observed = store.read(store.config['sku_table'], sku)
        if (not request.get('expected_sku_name') or observed.get('规格名称') != request['expected_sku_name']
                or observed.get('商品记录ID') != product or observed.get('网盘对象ID') not in (None, '', object_id)):
            raise ValueError('规格归属或网盘对象绑定冲突')
    def find_matches():
        rows = store.records()
        matches = [r for r in rows if r['fields'].get('分享唯一键') == key or
               (r['fields'].get('网盘账号标识') == account and r['fields'].get('网盘对象ID') == object_id)]
        if len(matches) > 1:
            raise ValueError('分享登记重复，先核对')
        if matches:
            current = matches[0]['fields']
            if (not same_share_link(current.get('分享链接'), link, password) or current.get('分享唯一键') != key
                or (current.get('关联商品') or []) != ([{'id': product}] if product else [])
                or (current.get('关联规格') or []) != ([{'id': sku}] if sku else [])):
                raise ValueError('已有分享或商品规格关联冲突，停止覆盖')
        return matches
    matches = find_matches()
    if not apply:
        return {'status': 'registration-plan', 'created': False, 'link': link, 'share_key': key}
    store.validate_schema()
    with store.lock(key):
        matches = find_matches()
        # 先持久保存官方成功响应；飞书失败后仅重跑本登记模式。
        journal = store.journal(key)
        if not matches and journal and journal.get('status') == 'registration-create-attempted':
            raise ValueError('飞书创建结果未知，先回读，不重复登记')
        store.save_journal(key, {'status': 'response-received', 'envelope': envelope})
        existing = matches[0]['fields'] if matches else None
        existing_status = existing.get('分享状态') if existing else None
        if isinstance(existing_status, list):
            existing_status = existing_status[0] if len(existing_status) == 1 else None
        already_registered = existing is not None and bool(existing.get('分享链接')) and existing_status != '创建中'
        rid = matches[0]['record_id'] if matches else None
        if already_registered:
            # 已有已登记记录仅做同源链接升级与空分享ID补齐，绝不改写原分享状态、到期时间或核验时间。
            patch = {}
            if existing.get('分享链接') != link:
                patch['分享链接'] = link
            if existing.get('分享ID') in (None, '') and data_object(response).get('share_id') is not None:
                patch['分享ID'] = str(data_object(response)['share_id'])
            if patch:
                store.save_journal(key, {'status': 'registration-update', 'record_id': rid, 'envelope': envelope})
                store.update(rid, patch)
        else:
            fields = {'分享名称': request.get('expected_sku_name') or path.rstrip('/').split('/')[-1],
                      '分享唯一键': key, '网盘账号标识': account, '网盘对象ID': object_id, '网盘完整路径': path,
                      '对象类型': envelope['object_type'], '分享链接': link, '提取码': password,
                      '有效天数': days, '分享状态': '有效', '最近核验时间': datetime.now(timezone.utc).isoformat(),
                      '备注': json.dumps(response, ensure_ascii=False), '到期时间': None}
            if days:
                fields['到期时间'] = (datetime.now(timezone.utc) + timedelta(days=days)).isoformat()
            if response.get('request_id') is not None: fields['请求ID'] = str(response['request_id'])
            if data_object(response).get('share_id') is not None: fields['分享ID'] = str(data_object(response)['share_id'])
            if product: fields['关联商品'] = [{'id': product}]
            if sku: fields['关联规格'] = [{'id': sku}]
            if rid is None:
                store.save_journal(key, {'status': 'registration-create-attempted', 'envelope': envelope})
                rid = store.create(fields)
            store.save_journal(key, {'status': 'registration-update', 'record_id': rid, 'envelope': envelope})
            store.update(rid, fields)
        if sku:
            store.update_sku(sku, {'网盘账号标识': account, '网盘对象ID': object_id, '网盘完整路径': path,
                                   '发货分享记录': [{'id': rid}]})
        store.save_journal(key, {'status': 'registered', 'record_id': rid, 'envelope': envelope})
        return {'status': 'registered-existing-response', 'record_id': rid, 'link': link,
                'password': password, 'period_days': days, 'created': False, 'delivery_fields_changed': False}


class FeishuStore:
    def __init__(self, config):
        self.config = config
        if not all(config.get(k) for k in ('base_id', 'share_table', 'state_dir')):
            raise ValueError('飞书登记配置未补齐')
        self.root = Path(config['state_dir']).expanduser().resolve()

    def validate_schema(self):
        groups = [(self.config['share_table'], {
                '分享名称': 'text', '分享唯一键': 'text', '网盘账号标识': 'text', '网盘对象ID': 'text',
                '网盘完整路径': 'text', '对象类型': 'select', '提取码': 'text', '有效天数': 'number',
                '分享状态': 'select', '请求ID': 'text', '分享ID': 'text', '备注': 'text', '分享链接': 'text', '分享创建时间': 'datetime',
                '最近核验时间': 'datetime', '到期时间': 'datetime'})]
        if self.config.get('product_table'): groups[0][1]['关联商品'] = 'link'
        if self.config.get('sku_table'):
            groups[0][1]['关联规格'] = 'link'
            groups.append((self.config['sku_table'], {'网盘账号标识': 'text', '网盘对象ID': 'text',
                           '网盘完整路径': 'text', '发货分享记录': 'link'}))
        for table, required in groups:
            data = self.cli('+field-list', table, '--offset', '0', '--limit', '100')
            fields = data.get('items')
            if not isinstance(fields, list) or len(fields) >= 100:
                raise ValueError('字段结构未完整核实')
            actual = {v.get('field_name', v.get('name')): v['type'] for v in fields}
            if any(actual.get(name) != kind for name, kind in required.items()):
                raise ValueError('飞书分享登记字段缺失或类型不匹配')

    def cli(self, action, table, *args):
        env = dict(os.environ)
        if os.name != 'nt':
            env['PATH'] = os.pathsep.join(['/opt/homebrew/bin', '/usr/local/bin', env.get('PATH', '')])
        executable = shutil.which('lark-cli', path=env.get('PATH'))
        if not executable: raise RuntimeError('未找到本机lark-cli')
        p = subprocess.run([executable, 'base', action, '--base-token', self.config['base_id'],
                            '--table-id', table, *args, '--as', self.config.get('identity', 'bot')],
                           capture_output=True, text=True, encoding='utf-8', timeout=120, env=env)
        if p.returncode:
            raise RuntimeError('飞书操作未确认，先回读登记')
        result = json.loads(p.stdout)
        if result.get('ok') is False or result.get('code', 0) != 0:
            raise RuntimeError('飞书返回失败')
        return result.get('data', result)

    def records(self):
        return self.table_records(self.config['share_table'])

    def table_records(self, table):
        rows, offset = [], 0
        while True:
            data = self.cli('+record-list', table, '--offset', str(offset), '--limit', '100')
            if all(k in data for k in ('fields', 'record_id_list', 'data')):
                if len(data['record_id_list']) != len(data['data']) or any(len(v) != len(data['fields']) for v in data['data']):
                    raise ValueError('分享登记记录结构不完整')
                page = [{'record_id': rid, 'fields': dict(zip(data['fields'], row))} for rid, row in zip(data['record_id_list'], data['data'])]
            else:
                page = data.get('items')
            if not isinstance(page, list):
                raise ValueError('分享登记列表结构未知')
            rows.extend(page)
            if len(page) < 100 and not data.get('has_more'):
                return rows
            if not page:
                raise ValueError('登记分页为空但尚未结束')
            offset += len(page)

    def read(self, table, rid):
        record = self.cli('+record-get', table, '--record-id', rid).get('record')
        if not isinstance(record, dict):
            raise ValueError('登记记录不存在或结构未知')
        if 'fields' in record:
            if record.get('record_id') != rid:
                raise ValueError('登记记录身份不符')
            return record['fields']
        return record

    def create(self, fields):
        self.cli('+record-upsert', self.config['share_table'], '--json', json.dumps(fields, ensure_ascii=False))
        for delay in (0, .5, 1, 2):
            if delay:
                time.sleep(delay)
            found = [r for r in self.records() if r['fields'].get('分享唯一键') == fields['分享唯一键']]
            if len(found) == 1:
                return found[0]['record_id']
            if len(found) > 1:
                break
        raise RuntimeError('登记创建结果未知，不重复创建')

    def update_record(self, table, rid, fields):
        self.cli('+record-upsert', table, '--record-id', rid, '--json', json.dumps(fields, ensure_ascii=False))
        for delay in (0, .5, 1, 2):
            if delay:
                time.sleep(delay)
            observed = self.read(table, rid)
            def matches(key, expected):
                actual = observed.get(key)
                if key in ('分享创建时间', '最近核验时间', '到期时间'):
                    if expected is None: return actual is None
                    return isinstance(actual, str) and datetime.fromisoformat(actual.replace('Z', '+00:00')) == datetime.fromisoformat(expected)
                if isinstance(expected, list) and all(isinstance(v, dict) and 'id' in v for v in expected):
                    return isinstance(actual, list) and [v.get('id') for v in actual] == [v['id'] for v in expected]
                return actual == expected or (isinstance(actual, list) and actual == [expected])
            if all(matches(k, v) for k, v in fields.items()):
                return
        raise RuntimeError('回写尚未确认，先读登记，不重复分享')

    def update(self, rid, fields):
        self.update_record(self.config['share_table'], rid, fields)

    def update_sku(self, rid, fields):
        self.update_record(self.config['sku_table'], rid, fields)

    def journal(self, key):
        path = self.root / (key + '.json')
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else None

    def save_journal(self, key, value):
        self.root.mkdir(parents=True, exist_ok=True)
        target = self.root / (key + '.json')
        temporary = target.with_suffix('.' + uuid.uuid4().hex + '.tmp')
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
        temporary.replace(target)

    def lock(self, key):
        from contextlib import contextmanager
        @contextmanager
        def held():
            self.root.mkdir(parents=True, exist_ok=True)
            with (self.root / (key + '.lock')).open('a+b') as stream:
                if os.name == 'nt':
                    import msvcrt
                    stream.seek(0); stream.write(b'0'); stream.flush(); stream.seek(0)
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    yield
                finally:
                    if os.name == 'nt':
                        stream.seek(0); msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        return held()
