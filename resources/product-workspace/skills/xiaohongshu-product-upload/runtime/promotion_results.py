"""已核验单品特价结果的通用回写；无私人Base或表配置。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
import json
import time
from product_state import atomic_json, money


def write_verified_promotion(config, plan, result, run, run_cli=None):
    from uploader import lark
    call = (lambda args: run_cli(args[1:])) if run_cli else lark
    def invoke(args):
        response = call(args)
        return response['data'] if isinstance(response.get('data'), dict) else response
    for key in ('base_id', 'sku_table', 'product_record', 'shop_name'):
        if not config.get(key): raise ValueError('特价回写缺少配置：' + key)
    identity = config.get('identity', 'bot')
    product_id = config.get('product_id') or config.get('submitted_product_id')
    confirmed = result.get('confirmation', {})
    if (result.get('stage') != 'verified' or confirmed.get('verified') is not True
            or plan.get('product_id') != product_id or plan.get('shop_name') != config['shop_name']
            or (plan.get('activity_id') and confirmed.get('activity_id') != plan['activity_id'])):
        raise ValueError('特价未核验或归属不符，不回写成功')
    fields = []; offset = 0
    while True:
        page = invoke(['base', '+field-list', '--base-token', config['base_id'], '--table-id', config['sku_table'],
                       '--limit', '100', '--offset', str(offset), '--as', identity])
        items = page['items']; fields.extend(items)
        if not page.get('has_more') and len(items) < 100: break
        if not items: raise RuntimeError('字段分页为空')
        offset += len(items)
    types = {f['field_name']: f['type'] for f in fields}
    if any(types.get(k) != v for k, v in {'已核验促销价':'number', '特价核验时间':'datetime', '执行状态':'select', '处理结果':'text'}.items()):
        raise ValueError('飞书特价回写字段未配置')
    def read_rows():
        rows = {}; offset = 0
        while True:
            page = invoke(['base', '+record-list', '--base-token', config['base_id'], '--table-id', config['sku_table'],
                           '--limit', '200', '--offset', str(offset), '--as', identity])
            ids = page['record_id_list']; values = page['data']; names = page['fields']
            if len(ids) != len(values) or any(len(v) != len(names) for v in values): raise ValueError('列式记录结构不符')
            for rid, value in zip(ids, values):
                if rid in rows: raise ValueError('记录ID重复')
                rows[rid] = dict(zip(names, value))
            if not page.get('has_more'): return rows
            if not ids: raise RuntimeError('记录分页为空')
            offset += len(ids)
    prices = {}
    for row in confirmed.get('joined', []):
        sid = row.get('platform_sku_id')
        if not sid or sid in prices or row.get('product_id') != product_id or row.get('activity_id') != confirmed.get('activity_id'):
            raise ValueError('回读规格身份重复或不符')
        prices[sid] = money(row['promo_price'])
    rows = read_rows(); operations = {}; timestamp = datetime.now(timezone.utc).isoformat()
    for change in plan.get('changes', []):
        rid, sid = change.get('record_id'), change.get('platform_sku_id')
        if not rid or rid in operations or rid not in plan.get('targets', []) or prices.get(sid) != money(change['promo_price']):
            raise ValueError('目标规格或核验价格不符')
        source = rows[rid]
        if source.get('商品记录ID') != config['product_record'] or source.get('平台规格ID') != sid:
            raise ValueError('飞书规格归属或平台ID不符')
        note = '单品特价提交并回读核验成功；促销价：' + prices[sid] + '元；活动ID：' + confirmed['activity_id']
        previous = source.get('处理结果') or ''
        operations[rid] = {'已核验促销价':float(prices[sid]), '特价核验时间':timestamp,
                           '执行状态':'已提交', '处理结果':previous if note in previous else previous + '\n' + note}
    def matches(row, payload):
        state = row.get('执行状态')
        if isinstance(state, list): state = state[0] if len(state) == 1 else None
        return state == '已提交' and all(row.get(k) == payload[k] for k in ('已核验促销价', '处理结果'))
    def write(item):
        rid, payload = item
        if matches(rows[rid], payload): return
        response = invoke(['base', '+record-upsert', '--base-token', config['base_id'], '--table-id', config['sku_table'],
                           '--record-id', rid, '--json', json.dumps(payload, ensure_ascii=False), '--as', identity])
        atomic_json(Path(run) / ('feishu-promotion-' + rid + '.json'), response)
    with ThreadPoolExecutor(max_workers=2) as pool: list(pool.map(write, operations.items()))
    for delay in (0, .5, 1, 2):
        if delay: time.sleep(delay)
        observed = read_rows()
        if all(matches(observed[rid], payload) for rid, payload in operations.items()):
            return {'verified_skus_written':len(operations)}
    raise RuntimeError('活动成功但飞书回写未确认；保留活动断点，不重复提交活动')
