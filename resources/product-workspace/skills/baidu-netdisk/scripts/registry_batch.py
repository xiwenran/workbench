"""冻结成功响应的批量飞书登记；整批预读、每记录一次完整写入、统一回验。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json

from share_flow import key_for, share_result, same_share_link, data_object


def equal(actual, expected, key):
    if key in ('分享状态', '对象类型') and isinstance(actual, list):
        actual = actual[0] if len(actual) == 1 else None
    if key in ('最近核验时间', '到期时间'):
        if expected is None: return actual is None
        try:
            return datetime.fromisoformat(actual.replace('Z', '+00:00')) == datetime.fromisoformat(expected)
        except (ValueError, AttributeError, TypeError):
            return False
    if key in ('关联商品', '关联规格', '发货分享记录'):
        actual = actual or []
    return actual == expected


def matches_fields(actual, expected):
    return all(equal(actual.get(k), v, k) for k, v in expected.items())


def register_many(store, entries, apply=False):
    """entries=[{task_id,request,envelope}]。调用方已持有本run锁，不调用百度。"""
    if not entries: return {}
    # 同一配置下整批排他；跨机器不提供事务保证。
    with store.lock('registry-batch'):
        store.validate_schema()
        shares = store.records()
        products = ({r['record_id']: r['fields'] for r in store.table_records(store.config['product_table'])}
                    if any(e['request'].get('product_record') for e in entries) and store.config.get('product_table') else {})
        skus = ({r['record_id']: r['fields'] for r in store.table_records(store.config['sku_table'])}
                if any(e['request'].get('sku_record') for e in entries) and store.config.get('sku_table') else {})
        prepared, by_key, by_sku = [], {}, {}
        now = datetime.now(timezone.utc)
        for entry in entries:
            request, envelope = entry['request'], entry['envelope']
            account, oid, path = (envelope.get(k) for k in ('account_id', 'object_id', 'path'))
            pwd = request.get('password', store.config.get('password', '6666'))
            days = request.get('period_days', store.config.get('period_days', 0))
            response = envelope.get('response')
            if (account != store.config.get('account_id') or oid != request.get('object_id')
                    or path != request.get('path') or not isinstance(path, str) or not path.startswith('/')
                    or envelope.get('object_type') not in ('文件', '文件夹')
                    or not isinstance(response, dict) or type(response.get('errno')) is not int or response['errno'] != 0):
                raise ValueError('批登记账号、对象、路径或成功响应不匹配：' + entry['task_id'])
            key = key_for(account, oid, pwd, days)
            link = share_result(response, pwd, days, allow_from_param=True)
            product, sku = request.get('product_record'), request.get('sku_record')
            if sku and not product: raise ValueError('规格缺少商品归属')
            if product and (not store.config.get('product_table') or product not in products):
                raise ValueError('商品记录不存在或商品表未配置')
            if sku:
                observed = skus.get(sku)
                if (not observed or not request.get('expected_sku_name') or observed.get('规格名称') != request['expected_sku_name']
                        or observed.get('商品记录ID') != product
                        or observed.get('网盘对象ID') not in (None, '', oid)
                        or observed.get('网盘账号标识') not in (None, '', account)
                        or observed.get('网盘完整路径') not in (None, '', path)):
                    raise ValueError('规格归属或网盘绑定冲突：' + str(sku))
                if sku in by_sku and by_sku[sku] != key: raise ValueError('同一规格有不同分享')
                by_sku[sku] = key
            data = data_object(response)
            fields = {'分享名称': request.get('expected_sku_name') or path.rstrip('/').split('/')[-1],
                      '分享唯一键': key, '网盘账号标识': account, '网盘对象ID': oid, '网盘完整路径': path,
                      '对象类型': envelope['object_type'], '分享链接': link, '提取码': pwd, '有效天数': days,
                      '分享状态': '有效', '最近核验时间': now.isoformat(timespec='milliseconds'), '备注': json.dumps(response, ensure_ascii=False),
                      '到期时间': (now + timedelta(days=days)).isoformat(timespec='milliseconds') if days else None}
            if response.get('request_id') is not None: fields['请求ID'] = str(response['request_id'])
            if data.get('share_id') is not None: fields['分享ID'] = str(data['share_id'])
            if product: fields['关联商品'] = [{'id': product}]
            if sku: fields['关联规格'] = [{'id': sku}]
            found = [row for row in shares if row['fields'].get('分享唯一键') == key or
                     (str(row['fields'].get('网盘账号标识')) == account and str(row['fields'].get('网盘对象ID')) == oid) or
                     (fields.get('分享ID') is not None and str(row['fields'].get('分享ID')) == fields['分享ID'])]
            if len(found) > 1: raise ValueError('分享登记重复：' + key)
            current = found[0] if found else None
            write_fields = fields
            verify_fields = fields
            if current:
                current_status = current['fields'].get('分享状态')
                if isinstance(current_status, list):
                    current_status = current_status[0] if len(current_status) == 1 else None
                already_registered = bool(current['fields'].get('分享链接')) and current_status != '创建中'
                skip_keys = {'最近核验时间', '备注', '分享名称', '到期时间', '请求ID', '分享链接'}
                if already_registered:
                    skip_keys.add('分享状态')
                identity = {k: v for k, v in fields.items() if k not in skip_keys}
                # 空的分享ID可由明确成功响应补齐；同源旧格式链接可平滑升级为带 ?pwd= 的标准短链，其余身份/参数和关联不能覆盖。
                if current['fields'].get('分享ID') in (None, ''): identity.pop('分享ID', None)
                if not matches_fields(current['fields'], identity) or not same_share_link(current['fields'].get('分享链接'), link, pwd):
                    raise ValueError('已有分享归属、参数或URL冲突')
                if already_registered:
                    # 已有已登记记录只补齐同源链接与空分享ID，保留原分享状态、到期时间与核验时间。
                    write_fields = {}
                    if current['fields'].get('分享链接') != link:
                        write_fields['分享链接'] = link
                    if current['fields'].get('分享ID') in (None, '') and fields.get('分享ID') is not None:
                        write_fields['分享ID'] = fields['分享ID']
                    verify_fields = {**identity, '分享链接': link}
                    if '分享ID' in fields:
                        verify_fields['分享ID'] = fields['分享ID']
                elif current['fields'].get('最近核验时间'):
                    fields['最近核验时间'] = current['fields']['最近核验时间']
            if sku and skus[sku].get('发货分享记录') not in (None, [], [{'id': current['record_id']}] if current else []):
                raise ValueError('规格关联其他分享记录')
            prior = store.journal(key)
            if not current and prior and prior.get('status') in ('registry-create-attempted', 'registration-create-attempted'):
                raise ValueError('前次创建结果未知，回读尚无记录，不重复创建')
            signature = (product, sku, oid, path, pwd, days, link)
            if key in by_key:
                if by_key[key]['signature'] != signature: raise ValueError('重复对象关联不同商品或规格')
                by_key[key]['tasks'].append(entry['task_id']); continue
            needs_write = current is None or (bool(write_fields) and not matches_fields(current['fields'], write_fields))
            item = {'key': key, 'fields': fields, 'write_fields': write_fields, 'verify_fields': verify_fields,
                    'rid': current['record_id'] if current else None,
                    'sku': sku, 'tasks': [entry['task_id']], 'signature': signature, 'envelope': envelope,
                    'needs_write': needs_write}
            by_key[key] = item; prepared.append(item)
        if not apply:
            return {task: {'status': 'registration-plan', 'created': False} for e in prepared for task in e['tasks']}

        write_errors = {}

        def _error_summary(exc):
            msg = str(exc).strip().replace('\n', ' ')
            return f'{exc.__class__.__name__}: {msg[:200]}' if msg else exc.__class__.__name__

        def write_share(item):
            if not item['needs_write']: return
            status = 'registry-update-attempted' if item['rid'] else 'registry-create-attempted'
            store.save_journal(item['key'], {'status': status, 'record_id': item['rid'], 'envelope': item['envelope']})
            args = ['--json', json.dumps(item['write_fields'], ensure_ascii=False)]
            if item['rid']: args += ['--record-id', item['rid']]
            try:
                store.cli('+record-upsert', store.config['share_table'], *args)
            except Exception as exc:
                # 写入可能已成功；记录错误供回读核对，不在此重发。
                err_text = _error_summary(exc)
                write_errors[item['key']] = err_text
                store.save_journal(item['key'], {'status': status, 'record_id': item['rid'],
                                                 'envelope': item['envelope'], 'write_error': err_text})
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(write_share, prepared))
        after = store.records()
        ready = []
        result = {}
        for item in prepared:
            found = [row for row in after if row['fields'].get('分享唯一键') == item['key']]
            if len(found) > 1: raise ValueError('分享登记重复，停止绑定')
            if len(found) != 1 or not matches_fields(found[0]['fields'], item['verify_fields']):
                entry_result = {'status': 'registration-pending', 'created': False}
                if item['key'] in write_errors:
                    entry_result['error'] = write_errors[item['key']]
                for task in item['tasks']: result[task] = dict(entry_result)
                continue
            item['rid'] = found[0]['record_id']
            item['patch'] = {'网盘账号标识': item['fields']['网盘账号标识'], '网盘对象ID': item['fields']['网盘对象ID'],
                             '网盘完整路径': item['fields']['网盘完整路径'], '发货分享记录': [{'id': item['rid']}]}
            store.save_journal(item['key'], {'status': 'registry-share-confirmed', 'record_id': item['rid'], 'envelope': item['envelope']})
            ready.append(item)

        sku_errors = {}

        def write_sku(item):
            if not item['sku'] or matches_fields(skus[item['sku']], item['patch']): return
            store.save_journal(item['key'], {'status': 'registry-sku-attempted', 'record_id': item['rid'], 'envelope': item['envelope']})
            try:
                store.cli('+record-upsert', store.config['sku_table'], '--record-id', item['sku'],
                          '--json', json.dumps(item['patch'], ensure_ascii=False))
            except Exception as exc:
                err_text = _error_summary(exc)
                sku_errors[item['key']] = err_text
                store.save_journal(item['key'], {'status': 'registry-sku-attempted', 'record_id': item['rid'],
                                                 'envelope': item['envelope'], 'write_error': err_text})
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(write_sku, ready))
        final = {row['record_id']: row['fields'] for row in store.records()}
        final_skus = ({row['record_id']: row['fields'] for row in store.table_records(store.config['sku_table'])}
                      if skus else {})
        for item in ready:
            ok = matches_fields(final.get(item['rid'], {}), item['verify_fields']) and (
                not item['sku'] or matches_fields(final_skus.get(item['sku'], {}), item['patch']))
            if ok:
                store.save_journal(item['key'], {'status': 'registered', 'record_id': item['rid'], 'envelope': item['envelope']})
            for task in item['tasks']:
                entry_result = {'status': 'registered' if ok else 'registration-pending', 'created': False,
                                'registration': {'record_id': item['rid'], 'delivery_fields_changed': False}}
                if not ok and item['key'] in sku_errors:
                    entry_result['error'] = sku_errors[item['key']]
                result[task] = entry_result
        return result
