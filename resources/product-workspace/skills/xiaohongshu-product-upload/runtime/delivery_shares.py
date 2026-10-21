"""消费已登记的分规格分享；不创建分享，不访问百度接口。"""
import re
import time
import math
from datetime import datetime
from urllib.parse import urlsplit

DEFAULT_NOTE_TEMPLATE = '提取码：{extraction_code}。打开商品提供的百度网盘链接，输入提取码即可获取资料。'


def prepare_deliveries(config, rows, read_set):
    """一次分页批量读取本轮分享，解析过程仅消费冻结缓存。"""
    if not rows: return {}
    table = config.get('share_table') or config.get('share_table_id')
    if not table: raise ValueError('配置缺少 share_table')
    ids = []
    for rid, sku in rows.items():
        try:
            refs = linked_ids(sku.get('发货分享记录'))
            if len(refs) != 1: raise ValueError('需要唯一发货分享记录')
            ids.extend(refs)
        except ValueError as error:
            raise ValueError('SKU ' + rid + '：' + str(error)) from error
    cached = read_set(config, table, list(dict.fromkeys(ids)))
    frozen_config = dict(config)
    if 'delivery_note_template' not in frozen_config:
        frozen_config['delivery_note_template'] = DEFAULT_NOTE_TEMPLATE
        frozen_config['delivery_note_confirmed'] = True
    return resolve_deliveries(frozen_config, rows, lambda cfg, selected_table, rid: cached[rid])


def linked_ids(value):
    if not isinstance(value, list):
        raise ValueError('关联字段必须为记录列表')
    ids = [v.get('id') or v.get('record_id') if isinstance(v, dict) else v for v in value]
    if any(not isinstance(v, str) or not v for v in ids) or len(set(ids)) != len(ids):
        raise ValueError('关联记录ID缺失或重复')
    return ids


def resolve_deliveries(config, rows, fetch):
    """fetch 使用现有 record(config, table, id)，仅读取本轮 SKU 关联记录。"""
    from uploader import delivery_share
    result = {}; urls = {}
    for rid, sku in rows.items():
        try:
            table = config.get('share_table') or config.get('share_table_id')
            if not table:
                raise ValueError('配置缺少 share_table')
            if (config.get('share_table') and config.get('share_table_id')
                    and config['share_table'] != config['share_table_id']):
                raise ValueError('分享表配置冲突')
            if sku.get('商品记录ID') != config['product_record']:
                raise ValueError('规格属于其他商品')
            refs = linked_ids(sku.get('发货分享记录'))
            if len(refs) != 1:
                raise ValueError('需要唯一发货分享记录')
            share = fetch(config, table, refs[0])
            status = share.get('分享状态')
            if isinstance(status, list):
                status = status[0] if len(status) == 1 else None
            if status != '有效':
                raise ValueError('分享状态不是有效')
            if linked_ids(share.get('关联商品')) != [config['product_record']]:
                raise ValueError('分享记录商品归属冲突')
            if linked_ids(share.get('关联规格')) != [rid]:
                raise ValueError('分享记录规格归属冲突')
            for field in ('网盘账号标识', '网盘对象ID', '网盘完整路径'):
                expected = sku.get(field)
                if (isinstance(expected, bool) or not isinstance(expected, (str, int))
                        or not str(expected).strip() or str(share.get(field)) != str(expected)):
                    raise ValueError('分享记录与规格的' + field + '缺失或冲突')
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
            code = share.get('提取码')
            if not isinstance(code, str) or not re.fullmatch(r'[A-Za-z0-9]{4}', code):
                raise ValueError('分享登记缺少独立四位提取码')
            url = share.get('分享链接')
            parsed = delivery_share(url, code)
            # 登记必须是纯完整 URL，防止剪贴板说明被塞进发货链接字段。
            if not url or url != parsed['delivery_url'] or urlsplit(url).hostname != 'pan.baidu.com':
                raise ValueError('分享登记必须提供百度网盘完整纯URL')
            if url in urls:
                raise ValueError('与规格 ' + urls[url] + ' 重复使用同一发货链接')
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
            result[rid] = {'link': url, 'note': note}
            urls[url] = rid
        except (ValueError, KeyError, TypeError, IndexError, RuntimeError) as exc:
            raise ValueError('SKU ' + rid + '：' + str(exc)) from exc
    return result
