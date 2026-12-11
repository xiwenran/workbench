"""消费已登记的分规格分享；不创建分享，不访问百度接口。"""
import re
import time
import math
from copy import deepcopy
from hashlib import sha256
from datetime import datetime
from urllib.parse import urlsplit, parse_qs
from audit_log import record
from operation_control import operation

DEFAULT_NOTE_TEMPLATE = '提取码：{extraction_code}。打开商品提供的百度网盘链接，输入提取码即可获取资料。'


def prepare_deliveries(config, rows, read_set):
    """一次分页批量读取本轮分享，解析过程仅消费冻结缓存。"""
    if not rows: return {}
    table = config.get('share_table') or config.get('share_table_id')
    if not table:
        record('delivery_registry_rejected', stage='configuration', reason='share_table_missing')
        raise ValueError('配置缺少 share_table')
    ids = []
    for rid, sku in rows.items():
        try:
            refs = linked_ids(sku.get('发货分享记录'))
            if len(refs) != 1: raise ValueError('需要唯一发货分享记录')
            ids.extend(refs)
        except ValueError as error:
            _share_log('delivery_share_rejected', rid, None, None, None,
                       stage='share_reference', reason='validation_failed')
            raise ValueError('SKU ' + rid + '：' + str(error)) from error
    unique_ids = list(dict.fromkeys(ids))
    record('delivery_registry_read_started', count=len(unique_ids), stage='batch_read')
    with operation('read', 'share_registry_read', service='lark', count=len(unique_ids)):
        cached = deepcopy(read_set(config, table, unique_ids))
    record('delivery_registry_frozen', count=len(unique_ids), reason='same_run_only')
    frozen_config = dict(config)
    if 'delivery_note_template' not in frozen_config:
        frozen_config['delivery_note_template'] = DEFAULT_NOTE_TEMPLATE
    return resolve_deliveries(frozen_config, rows, lambda cfg, selected_table, rid: cached[rid])


def linked_ids(value):
    if not isinstance(value, list):
        raise ValueError('关联字段必须为记录列表')
    ids = [v.get('id') or v.get('record_id') if isinstance(v, dict) else v for v in value]
    if any(not isinstance(v, str) or not v for v in ids) or len(set(ids)) != len(ids):
        raise ValueError('关联记录ID缺失或重复')
    return ids


def _delivery_identity_and_url(url, code):
    parsed = urlsplit(url)
    if (parsed.scheme not in ('https', 'http') or parsed.netloc != 'pan.baidu.com'
            or parsed.username or parsed.password or parsed.fragment
            or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in url)):
        raise ValueError('分享登记必须提供百度网盘完整纯URL')
    query = parse_qs(parsed.query, keep_blank_values=True)
    if any(value != code for value in query.get('pwd', [])):
        raise ValueError('链接内的提取码与登记提取码冲突')
    if parsed.path.startswith('/s/'):
        short_id = parsed.path[3:]
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', short_id):
            raise ValueError('分享链接缺少明确的百度分享编号')
        canonical = short_id[1:] if short_id.startswith('1') and len(short_id) > 1 else short_id
        return 'short:' + canonical, f'https://pan.baidu.com/s/{short_id}?pwd={code}'
    if parsed.path in ('/netdisk/share', '/share/init'):
        surls = query.get('surl', [])
        if len(surls) != 1 or not re.fullmatch(r'[A-Za-z0-9_-]{1,255}', surls[0]):
            raise ValueError('分享链接缺少明确的百度分享编号')
        return 'short:' + surls[0], f'https://pan.baidu.com/s/1{surls[0]}?pwd={code}'
    if parsed.path == '/share/link':
        shareids = query.get('shareid', [])
        uks = query.get('uk', [])
        if (len(shareids) != 1 or len(uks) != 1
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', shareids[0])
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', uks[0])):
            raise ValueError('分享链接缺少明确的百度分享编号')
        return f'legacy:{uks[0]}:{shareids[0]}', url
    raise ValueError('分享链接缺少明确的百度分享编号')


def resolve_deliveries(config, rows, fetch):
    """fetch 使用现有 record(config, table, id)，仅读取本轮 SKU 关联记录。"""
    from uploader import delivery_share
    result = {}; urls = {}; records = {}
    for rid, sku in rows.items():
        stage = 'configuration'; share_id = None; share = None; url = None
        try:
            table = config.get('share_table') or config.get('share_table_id')
            if not table:
                raise ValueError('配置缺少 share_table')
            if (config.get('share_table') and config.get('share_table_id')
                    and config['share_table'] != config['share_table_id']):
                raise ValueError('分享表配置冲突')
            stage = 'product_identity'
            if sku.get('商品记录ID') != config['product_record']:
                raise ValueError('规格属于其他商品')
            stage = 'share_reference'
            refs = linked_ids(sku.get('发货分享记录'))
            if len(refs) != 1:
                raise ValueError('需要唯一发货分享记录')
            share_id = refs[0]
            hit = share_id in records
            if not hit:
                records[share_id] = deepcopy(fetch(config, table, share_id))
            share = records[share_id]
            stage = 'share_status'
            status = share.get('分享状态')
            if isinstance(status, list):
                status = status[0] if len(status) == 1 else None
            if status != '有效':
                raise ValueError('分享状态不是有效')
            stage = 'share_owner'
            if linked_ids(share.get('关联商品')) != [config['product_record']]:
                raise ValueError('分享记录商品归属冲突')
            if linked_ids(share.get('关联规格')) != [rid]:
                raise ValueError('分享记录规格归属冲突')
            stage = 'netdisk_identity'
            for field in ('网盘账号标识', '网盘对象ID', '网盘完整路径'):
                expected = sku.get(field)
                if (isinstance(expected, bool) or not isinstance(expected, (str, int))
                        or not str(expected).strip() or str(share.get(field)) != str(expected)):
                    raise ValueError('分享记录与规格的' + field + '缺失或冲突')
            stage = 'expiry'
            period = share.get('有效天数')
            if isinstance(period, bool) or not isinstance(period, (int, float)) or not math.isfinite(period) or period < 0:
                raise ValueError('分享有效天数缺失或无效')
            expiry = share.get('到期时间')
            if expiry is None and period > 0:
                raise ValueError('有限期分享缺少到期时间')
            if expiry is not None:
                if isinstance(expiry, str):
                    parsed_expiry = datetime.fromisoformat(expiry.replace('Z', '+00:00'))
                    if parsed_expiry.tzinfo is None:
                        raise ValueError('分享到期时间缺少时区')
                    expiry = parsed_expiry.timestamp() * 1000
                if (isinstance(expiry, bool) or not isinstance(expiry, (int, float))
                        or not math.isfinite(expiry) or expiry <= time.time() * 1000):
                    raise ValueError('分享到期时间无效或已过期')
            stage = 'private_access'
            code = share.get('提取码')
            if not isinstance(code, str) or not re.fullmatch(r'[A-Za-z0-9]{4}', code):
                raise ValueError('分享登记缺少独立四位提取码')
            stage = 'share_url'
            url = share.get('分享链接')
            parsed = delivery_share(url, code)
            # 登记必须是纯完整 URL，防止剪贴板说明被塞进发货链接字段。
            if not url or url != parsed['delivery_url'] or urlsplit(url).hostname != 'pan.baidu.com':
                raise ValueError('分享登记必须提供百度网盘完整纯URL')
            share_identity, delivery_link = _delivery_identity_and_url(url, code)
            stage = 'unique_sku_link'
            if share_identity in urls:
                raise ValueError('与规格 ' + urls[share_identity] + ' 重复使用同一发货链接')
            stage = 'confirmed_note'
            if config.get('delivery_note_confirmed') is not True:
                raise ValueError('发货说明尚未由用户确认')
            template = config.get('delivery_note_template')
            if template is not None:
                if not isinstance(template, str) or '{extraction_code}' not in template:
                    raise ValueError('已确认模板需包含 {extraction_code}')
                note = template.format(extraction_code=code)
            else:
                note = sku.get('发货说明')
            if not isinstance(note, str) or not note.strip():
                raise ValueError('缺少已确认的规格发货说明')
            if not re.search(r'(?<![A-Za-z0-9])' + re.escape(code) + r'(?![A-Za-z0-9])', note):
                raise ValueError('发货说明未包含本规格提取码')
            # 对带明确提取码标签的旧说明，同时核对全部标签，不能只碰巧含正确码。
            note_codes = re.findall(r'(?:提取码|提取密码)\s*[:：]?\s*([A-Za-z0-9]{4})(?![A-Za-z0-9])', note)
            if any(c != code for c in note_codes):
                raise ValueError('发货说明提取码冲突')
            result[rid] = {'link': delivery_link, 'note': note}
            urls[share_identity] = rid
            _share_log('delivery_share_reused', rid, share_id, share, delivery_link,
                       stage='verified', cache='same_run_record' if hit else 'registry_record',
                       reason='identity_expiry_and_private_access_verified')
        except (ValueError, KeyError, TypeError, IndexError, RuntimeError) as exc:
            _share_log('delivery_share_rejected', rid, share_id, share, url,
                       stage=stage, reason='validation_failed')
            raise ValueError('SKU ' + rid + '：' + str(exc)) from exc
    return result


def _share_log(event, sku_id, share_id, share, url, **fields):
    # 只记录安全 ID 与链接摘要，完整路径、链接和提取码留在交付数据中。
    for key, value in (('sku_id', sku_id), ('share_record_id', share_id),
                       ('netdisk_object_id', share.get('网盘对象ID') if isinstance(share, dict) else None)):
        if isinstance(value, (str, int)) and not isinstance(value, bool) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', str(value)):
            fields[key] = str(value)
    if isinstance(url, str):
        fields['link_sha256'] = sha256(url.encode('utf-8')).hexdigest()
    record(event, **fields)
