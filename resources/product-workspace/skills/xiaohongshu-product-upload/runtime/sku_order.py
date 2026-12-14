"""全部打包第一、合集其次、单份在后；组内按售价稳定降序。"""
from decimal import Decimal
from pathlib import Path
import re

from product_state import atomic_json, money

PACKAGE_KINDS = {'bundle', 'collection', '全部打包', '合集'}
SINGLE_KINDS = {'single_ppt', '单个PPT', '单个 PPT'}


def order_specs(records):
    ids=set();names=set()
    for item in records:
        rid=item.get('record_id');name=item.get('name')
        if not rid or rid in ids or not name or name in names:
            raise ValueError('排序规格的记录 ID 或名称缺失、重复')
        ids.add(rid);names.add(name)
        if item.get('kind') not in PACKAGE_KINDS|SINGLE_KINDS:
            raise ValueError('排序需要明确的单份、打包或合集类型')
        money(item.get('price'))
    return sorted(records,key=lambda item:(0 if item['kind'] in {'bundle','全部打包'} else
        1 if item['kind'] in PACKAGE_KINDS else 2,-Decimal(money(item['price']))))


def _images(page,ui):
    return {row['name']:row['images'] for row in page.locator(ui.BOXES).evaluate_all('''es=>es.map(e=>({
        name:e.querySelector('input')?.value,
        images:[...e.querySelectorAll('.upload-image img')].map(i=>new URL(i.getAttribute('data-src')||i.src,location.href).pathname)
    })).filter(r=>r.name)''')}


def spec_names(page):
    return [name for name in page.get_by_placeholder('请输入规格值', exact=True).evaluate_all('es=>es.map(e=>e.value)') if name]


def ordered_names(names):
    def rank(name):
        if any(k in name for k in ('全部打包', '全科打包', '全打包', '全部期末评语打包', '6单元打包', '全部打包')):
            return 0
        if '打包' in name or '合集' in name:
            return 1
        return 2
    return sorted(names, key=rank)


def verify_spec_order(page, expected):
    target = expected.get('after') if isinstance(expected, dict) else list(expected)
    actual = spec_names(page)
    if actual != target:
        raise RuntimeError('草稿重开后规格顺序与预期不符')
    return actual


def apply_spec_order(page,records,evidence):
    import optimized_uploader as ui
    from playwright.sync_api import expect
    names=spec_names(page)
    if records and isinstance(records[0], str):
        if len(set(records))!=len(records) or len(set(names))!=len(names) or set(names)!=set(records):
            raise RuntimeError('排序资料与当前页面规格不一致，不猜测归属')
        desired=list(records)
    else:
        by_name={item['name']:item for item in records}
        if len(by_name)!=len(records) or len(set(names))!=len(names) or set(names)!=set(by_name):
            raise RuntimeError('排序资料与当前页面规格不一致，不猜测归属')
        # 同价以当前页面顺序为准，不采用飞书返回顺序。
        desired=[item['name'] for item in order_specs([by_name[name] for name in names])]
    before_images=_images(page,ui)
    modal=page.locator('.d-modal:visible').filter(has_text='调整顺序')
    if not modal.count():page.get_by_text('规格值排序',exact=True).click()
    expect(modal).to_have_count(1)
    items=modal.locator('li.sort-item')
    if set(items.all_text_contents())!=set(names):raise RuntimeError('排序弹窗成员不一致')
    moved=0
    for position,name in enumerate(desired):
        if items.nth(position).inner_text().strip()==name:continue
        source=items.filter(has_text=re.compile('^'+re.escape(name)+'$'))
        expect(source).to_have_count(1);source.scroll_into_view_if_needed()
        box=source.bounding_box()
        if box is None:raise RuntimeError('排序项不可见')
        x=box['x']+box['width']/2;y=box['y']+box['height']/2
        page.mouse.move(x,y);page.mouse.down()
        try:
            page.mouse.move(x+8,y-20,steps=12);page.wait_for_timeout(150)
            target=items.nth(position)
            if position==0:modal.locator('.d-modal-content').evaluate('(e)=>{e.scrollTop=0}')
            else:target.scroll_into_view_if_needed()
            page.wait_for_timeout(100);dest=target.bounding_box()
            if dest is None:raise RuntimeError('排序目标不可见')
            page.mouse.move(dest['x']+8,dest['y']+3,steps=35);page.wait_for_timeout(150)
        finally:page.mouse.up()
        page.wait_for_timeout(100)
        if items.nth(position).inner_text().strip()!=name:raise RuntimeError('拖动未改变实际排序，停止确认')
        moved+=1
    if [value.strip() for value in items.all_text_contents()]!=desired:
        raise RuntimeError('排序弹窗回读不符')
    modal.get_by_role('button',name='确定',exact=True).click()
    expect(modal).not_to_be_visible()
    actual=[name for name in page.get_by_placeholder('请输入规格值',exact=True).evaluate_all('es=>es.map(e=>e.value)') if name]
    if actual!=desired or _images(page,ui)!=before_images:
        raise RuntimeError('规格顺序或名称与图片关联回读不符')
    result={'before':names,'after':actual,'moved':moved,'count':len(actual),'images_unchanged':True,
            'rule':'bundle_first_then_collections_price_desc_stable','product_submitted':False}
    atomic_json(Path(evidence)/'spec-order.json',result)
    return result
