"""第二阶段占位：店铺商品分类装修（商品分组）本地规则校验，不执行页面写入。"""
import json
from pathlib import Path


def validate_category_plan(plan_path):
    """校验本地商品分类规则表，确保符合千帆「至少 2 个有效分类」等前置约束。"""
    path = Path(plan_path).expanduser().resolve()
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('分类规则文件必须是 JSON 对象')
    categories = data.get('categories')
    if not isinstance(categories, list) or not categories:
        raise ValueError('分类规则缺少非空的 categories 列表')

    seen_names = set()
    warnings = []
    normalized = []
    valid_non_empty = 0

    for idx, item in enumerate(categories, start=1):
        if not isinstance(item, dict):
            raise ValueError(f'第 {idx} 个分类项格式无效')
        name = str(item.get('name') or '').strip()
        if not name:
            raise ValueError(f'第 {idx} 个分类缺少名称 name')
        if len(name) > 5:
            raise ValueError(f'分类「{name}」名称超过千帆 5 字限制')
        if name in seen_names:
            raise ValueError(f'分类名称重复：{name}')
        seen_names.add(name)

        products = item.get('products')
        if not isinstance(products, list):
            raise ValueError(f'分类「{name}」缺少 products 列表')
        clean_products = []
        seen_products = set()
        for prod in products:
            if isinstance(prod, str):
                key = prod.strip()
                entry = {'match': key}
            elif isinstance(prod, dict) and (prod.get('product_id') or prod.get('title')):
                key = str(prod.get('product_id') or prod.get('title')).strip()
                entry = {k: str(v).strip() for k, v in prod.items() if k in ('product_id', 'title') and v}
            else:
                raise ValueError(f'分类「{name}」包含无效商品条目')
            if not key or key in seen_products:
                raise ValueError(f'分类「{name}」存在空值或重复商品：{key}')
            seen_products.add(key)
            clean_products.append(entry)

        if clean_products:
            valid_non_empty += 1
        else:
            warnings.append(f'分类「{name}」当前有效商品数为 0，千帆店铺页不会展示空分类')
        normalized.append({'name': name, 'products': clean_products})

    if valid_non_empty < 2:
        warnings.append('千帆要求至少添加 2 个分类且均有有效商品，买家侧才可见')

    return {
        'status': 'planned',
        'phase': 'phase_2_not_enabled_for_live_write',
        'category_count': len(normalized),
        'valid_non_empty_categories': valid_non_empty,
        'warnings': warnings,
        'categories': normalized,
    }
