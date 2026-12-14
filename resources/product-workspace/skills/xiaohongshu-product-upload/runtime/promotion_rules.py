"""显式规格类型与增量特价计划；只产生数据，不操作营销页面。"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from product_state import money

DEFAULTS = {'single_ppt': {'price': '19.90', 'promo_price': '12.90'},
            'bundle': {'price': '99.90', 'promo_price': '49.90'}}
KINDS = {'single_ppt': 'single_ppt', '单个PPT': 'single_ppt',
         'bundle': 'bundle', '全部打包': 'bundle'}
ACTIONS = {None: 'none', '': 'none', 'none': 'none', '不处理': 'none',
           'join': 'join', '加入': 'join', 'reprice': 'reprice', '改价': 'reprice'}


def build_pricing(skus, defaults=None):
    """实际原价必须来自规格记录；默认原价仅供显式创建新规格时使用。"""
    defaults = defaults or DEFAULTS
    result, records, platform_ids, bundles = [], set(), set(), {}
    for sku in skus:
        record_id = sku.get('record_id')
        if not isinstance(record_id, str) or not record_id or record_id in records:
            raise ValueError('规格 record_id 缺失或重复')
        records.add(record_id)
        try: kind = KINDS[sku.get('kind')]
        except (KeyError, TypeError) as error:
            raise ValueError('规格类型必须显式为 single_ppt / bundle：' + record_id) from error
        price = money(sku.get('price'))
        override = sku.get('promo_price_override')
        if override is None or override == '': override = sku.get('promo_price')
        if override is None or override == '': override = defaults[kind]['promo_price']
        promo = money(override)
        if Decimal(promo) >= Decimal(price): raise ValueError('促销价必须低于该规格原价：' + record_id)
        action = sku.get('action')
        if action not in ACTIONS: raise ValueError('未知特价动作：' + str(action))
        product_record = sku.get('product_record') or ''
        if kind == 'bundle':
            bundles[product_record] = bundles.get(product_record, 0) + 1
            if bundles[product_record] > 1: raise ValueError('同一商品最多一个全部打包规格')
        platform_id = sku.get('platform_sku_id')
        if platform_id is not None and (not isinstance(platform_id, str) or not platform_id.strip()):
            raise ValueError('platform_sku_id 必须为非空字符串或 null')
        if platform_id:
            if platform_id in platform_ids: raise ValueError('平台规格 ID 重复')
            platform_ids.add(platform_id)
        result.append(dict(record_id=record_id, product_record=product_record, kind=kind,
                           kind_source=sku.get('kind_source') or 'explicit',
                           price=price, promo_price=promo, platform_sku_id=platform_id,
                           name=sku.get('name') or '', action=ACTIONS[action]))
    return result


def _datetime(value, timezone):
    if isinstance(value, datetime): result = value
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        result = datetime.fromtimestamp(value / 1000, timezone)
    elif isinstance(value, str):
        try: result = datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError as error: raise ValueError('活动时间必须为明确日期时间') from error
    else: raise ValueError('活动时间格式无效')
    if result.tzinfo is None: result = result.replace(tzinfo=timezone)
    return result.astimezone(timezone)


def activity_config(product, now=None):
    """既有活动不生成时间/续期改动；新活动默认日历一年、自动续期。"""
    activity_id = product.get('activity_id') or None
    if activity_id is not None and not isinstance(activity_id, str): raise ValueError('活动 ID 必须为字符串')
    if activity_id:
        return dict(operation='preserve', activity_id=activity_id,
                    start_at=product.get('start_at'), end_at=product.get('end_at'),
                    auto_renew=product.get('auto_renew'))
    if product.get('timezone') not in (None, 'Asia/Shanghai', 'UTC+08:00', '+08:00', 'CST', 'UTC+8'):
        raise ValueError('本规则使用明确UTC+8时区')
    local_timezone = timezone(timedelta(hours=8))
    start = _datetime(product['start_at'], local_timezone) if product.get('start_at') is not None else _datetime(now if now is not None else datetime.now(local_timezone), local_timezone)
    years = product.get('duration_years', 1)
    if type(years) is not int or not 1 <= years <= 2: raise ValueError('duration_years 必须为 1 或 2 年')
    try: generated_end = start.replace(year=start.year + years)
    except ValueError:
        if start.month != 2 or start.day != 29: raise
        generated_end = start.replace(year=start.year + years, day=28)
    end = _datetime(product['end_at'], local_timezone) if product.get('end_at') is not None else generated_end
    try: maximum_end = start.replace(year=start.year + 2)
    except ValueError: maximum_end = start.replace(year=start.year + 2, day=28)
    if end > maximum_end: raise ValueError('活动时长不能超过平台两年上限')
    if end <= start: raise ValueError('活动结束必须晚于开始')
    renew = product.get('auto_renew')
    if renew is None: renew = True
    if type(renew) is not bool: raise ValueError('自动续期必须为明确布尔值')
    return dict(operation='create', activity_id=None, duration_years=years,
                start_at=start.isoformat(), end_at=end.isoformat(), auto_renew=renew)


def plan_promotion(product, skus, targets=None, joined=None, now=None):
    """targets 仅缩范围；join 不改已有成员，reprice 只改明确目标。"""
    ids = [s.get('record_id') for s in skus]
    if any(not isinstance(i, str) or not i for i in ids) or len(set(ids)) != len(ids):
        raise ValueError('规格 record_id 缺失或重复')
    if targets is None: targets = [s['record_id'] for s in skus if ACTIONS.get(s.get('action'), 'invalid') != 'none']
    if not isinstance(targets, list) or any(not isinstance(i, str) for i in targets) or len(targets) != len(set(targets)) or set(targets) - set(ids):
        raise ValueError('targets 必须为已提供规格中的不重复记录 ID')
    selected = [s for s in skus if s['record_id'] in targets]
    product_record = product.get('record_id')
    for sku in selected:
        if product_record and sku.get('product_record') != product_record:
            raise ValueError('目标规格不属于该商品')
    # 只要求本轮被选中的记录有完整类型；未选旧记录不因缺类型而被改写。
    pricing = build_pricing(selected, product.get('defaults'))
    bundle_owners = {}
    for sku in skus:
        if KINDS.get(sku.get('kind')) == 'bundle':
            owner = sku.get('product_record') or product_record or ''
            bundle_owners[owner] = bundle_owners.get(owner, 0) + 1
            if bundle_owners[owner] > 1: raise ValueError('同一商品最多一个全部打包规格')
    activity = activity_config(product, now)
    activity_id, product_id = activity['activity_id'], product.get('product_id')
    dependencies, changes, preserved = [], [], []
    actionable = [s for s in pricing if s['action'] != 'none']
    if not actionable: activity['operation'] = 'none'
    if actionable and not product_id: dependencies.append(dict(code='missing_product_id'))
    if actionable and activity_id and joined is None: dependencies.append(dict(code='membership_not_read'))
    membership = {}
    for item in joined or []:
        key = (item.get('activity_id'), item.get('product_id'), item.get('platform_sku_id'))
        if None in key or any(not isinstance(v, str) or not v for v in key): raise ValueError('活动成员必须含稳定三元身份')
        if key in membership: raise ValueError('活动成员稳定身份重复')
        membership[key] = item
    for sku in pricing:
        if sku['action'] == 'none':
            preserved.append(dict(record_id=sku['record_id'], reason='no_instruction')); continue
        if not sku['platform_sku_id']:
            dependencies.append(dict(code='missing_platform_sku_id', record_id=sku['record_id'])); continue
        identity = (activity_id, product_id, sku['platform_sku_id'])
        existing = membership.get(identity)
        if sku['action'] == 'join' and existing is not None:
            preserved.append(dict(record_id=sku['record_id'], reason='already_joined_preserve')); continue
        if sku['action'] == 'reprice' and existing is None:
            dependencies.append(dict(code='reprice_member_not_found', record_id=sku['record_id'])); continue
        if not product_id or (activity_id and joined is None): continue
        if sku['action'] == 'reprice' and money(existing.get('promo_price')) == sku['promo_price']:
            preserved.append(dict(record_id=sku['record_id'], reason='same_price')); continue
        changes.append(dict(operation=sku['action'], activity_id=activity_id, product_id=product_id,
                            platform_sku_id=sku['platform_sku_id'], record_id=sku['record_id'],
                            kind=sku['kind'], price=sku['price'], promo_price=sku['promo_price']))
    # 依赖不齐时保留候选变化供审阅，执行端必须检查 status。
    return dict(status='blocked' if dependencies else 'planned', activity_id=activity_id,
                activity_name=product.get('activity_name'),
                product_id=product_id, targets=list(targets), changes=changes,
                dependencies=dependencies, activity=activity, pricing=pricing, preserved=preserved,
                ready_skus=[s for s in actionable if s['platform_sku_id']],
                pending_targets=[s['record_id'] for s in actionable if s['platform_sku_id']] if not activity_id else [])
